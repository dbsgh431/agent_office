// 지침 게시판: 모든 에이전트(또는 특정 프로젝트·역할)에게 공통으로 주는 지시문.
// 지침은 "지키라고 써 둔 글"이다. 실제로 막는 것은 정책 엔진(policy.mjs)뿐이며, 그 목록은 POLICY_FACTS 로 따로 보여 준다.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const LIMITS = { title: 80, body: 4000, total: 12000 };

const httpError = (status, message) => Object.assign(new Error(message), { status });
const now = () => Date.now();
const newId = () => `gl-${crypto.randomBytes(4).toString('hex')}`;

/** 정책 엔진이 실제로 강제하는 것 (server/policy.mjs 기준). 지침으로 쓰지 않아도 지켜진다. Codex 는 결재함을 거치지 않는다. */
export const POLICY_FACTS = [
  { what: '작업 폴더(worktree) 밖에 파일 쓰기', how: 'deny' },
  { what: '.git / .claude 폴더에 쓰기', how: 'deny' },
  { what: '.env·키·자격 증명 파일 읽기, 환경변수 출력', how: 'deny' },
  { what: 'rm -rf 같은 재귀·강제 삭제', how: 'deny' },
  { what: 'force push, 원격 브랜치 삭제', how: 'deny' },
  { what: 'npm publish 등 패키지 배포·로그인', how: 'deny' },
  { what: '읽기 전용 역할의 파일 수정·셸 쓰기', how: 'deny' },
  { what: 'git push, merge, rebase 등 공유 이력 변경', how: 'ask' },
  { what: '의존성 추가·설치, 패키지 내려받아 실행', how: 'ask' },
  { what: '인라인 코드 실행(node -e, python -c), 개발 서버·감시 모드', how: 'ask' },
  { what: 'localhost 밖으로의 네트워크 요청', how: 'ask' },
  { what: '일반 파일 삭제', how: 'ask' },
];

function cleanScope(s, { projects, roles }) {
  const pick = (v, known, label) => {
    if (v == null) return [];
    if (!Array.isArray(v)) throw httpError(400, `${label} 는 배열이어야 합니다.`);
    const out = [...new Set(v.map(String))];
    for (const x of out) if (!known.has(x)) throw httpError(400, `알 수 없는 ${label === 'projects' ? '프로젝트' : '역할'}입니다: ${x}`);
    return out;
  };
  return { projects: pick(s?.projects, projects, 'projects'), roles: pick(s?.roles, roles, 'roles') };
}

/**
 * @param dataDir 저장 폴더 (guidelines.json)
 * @param projects 설정의 프로젝트 목록 — promptHeader 는 게시판의 "프로젝트 범위 글"로 옮겨진다
 * @param roles 설정의 역할 정의
 */
export function createGuidelines({ dataDir, projects = [], roles = {} }) {
  const file = path.join(dataDir, 'guidelines.json');
  const known = { projects: new Set(projects.map((p) => p.id)), roles: new Set(Object.keys(roles)) };
  let items = [];
  let imported = {}; // projectId -> 마지막으로 옮겨 온 promptHeader 문장
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j.items)) items = j.items.filter((g) => g && typeof g.id === 'string' && typeof g.body === 'string');
    if (j.imported && typeof j.imported === 'object') imported = j.imported;
  } catch { /* 파일이 없거나 깨졌으면 빈 게시판 */ }
  const save = () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, imported, items }, null, 2));
  };

  // 설정 파일의 promptHeader 를 게시판 글로 옮긴다. 설정의 문장이 바뀌면 옮겨 온 글도 따라 바뀐다(지웠다면 새로 만든다).
  let changed = false;
  for (const p of projects) {
    const h = p.promptHeader || '';
    if (!h || imported[p.id] === h) continue;
    const g = items.find((x) => x.fromConfig === p.id);
    if (g) Object.assign(g, { body: h.slice(0, LIMITS.body), updatedAt: now() });
    else items.push({ id: newId(), title: `${p.name} 프로젝트 지침`, body: h.slice(0, LIMITS.body), enabled: true, scope: { projects: [p.id], roles: [] }, fromConfig: p.id, createdAt: now(), updatedAt: now() });
    imported[p.id] = h;
    changed = true;
  }
  if (changed) save();

  const totalEnabled = (list) => list.filter((g) => g.enabled).reduce((n, g) => n + g.title.length + g.body.length, 0);
  function check(list) {
    const t = totalEnabled(list);
    if (t > LIMITS.total) throw httpError(400, `켜진 지침이 너무 깁니다 (${t}자 / 최대 ${LIMITS.total}자). 모든 작업의 지시문에 붙으므로 줄이거나 끄세요.`);
  }
  function clean(b, base) {
    const title = String(b.title ?? base?.title ?? '').trim();
    const body = String(b.body ?? base?.body ?? '').trim();
    if (!title) throw httpError(400, '제목을 입력하세요.');
    if (title.length > LIMITS.title) throw httpError(400, `제목은 ${LIMITS.title}자 이하여야 합니다.`);
    if (!body) throw httpError(400, '내용을 입력하세요.');
    if (body.length > LIMITS.body) throw httpError(400, `내용은 ${LIMITS.body}자 이하여야 합니다.`);
    return {
      title, body,
      enabled: b.enabled == null ? (base?.enabled ?? true) : Boolean(b.enabled),
      scope: b.scope === undefined ? (base?.scope ?? { projects: [], roles: [] }) : cleanScope(b.scope, known),
    };
  }
  const find = (id) => {
    const g = items.find((x) => x.id === id);
    if (!g) throw httpError(404, '없는 지침입니다.');
    return g;
  };
  const copy = (g) => ({ ...g, scope: { projects: [...(g.scope?.projects ?? [])], roles: [...(g.scope?.roles ?? [])] } });
  const fits = (g, project, role) => g.enabled
    && (!g.scope?.projects?.length || g.scope.projects.includes(project))
    && (!g.scope?.roles?.length || g.scope.roles.includes(role));

  return {
    list: () => items.map(copy),
    totals: () => ({ enabled: totalEnabled(items), ...LIMITS }),
    add(b) {
      const g = { id: newId(), ...clean(b ?? {}), createdAt: now(), updatedAt: now() };
      check([...items, g]);
      items.push(g); save();
      return copy(g);
    },
    update(id, b) {
      const g = find(id);
      const next = { ...g, ...clean(b ?? {}, g), updatedAt: now() };
      check(items.map((x) => (x.id === id ? next : x)));
      Object.assign(g, next); save();
      return copy(g);
    },
    remove(id) { find(id); items = items.filter((x) => x.id !== id); save(); },
    /** dir: -1(위로) | 1(아래로) */
    move(id, dir) {
      const i = items.indexOf(find(id)), j = i + (dir < 0 ? -1 : 1);
      if (j < 0 || j >= items.length) return;
      [items[i], items[j]] = [items[j], items[i]]; save();
    },
    /** 이 프로젝트·역할의 작업에 붙는 지침 (게시판 순서대로) — 작업 기록에 남길 스냅숏 형태 */
    applicable({ project, role }) {
      return items.filter((g) => fits(g, project, role)).map((g) => ({ id: g.id, title: g.title, body: g.body, project: Boolean(g.scope?.projects?.length), updatedAt: g.updatedAt }));
    },
  };
}

/** 지시문에 넣을 문장. 프로젝트 범위 글은 "프로젝트 지침", 나머지는 "공통 지침" 아래에 둔다. */
export function renderGuidelines(picked, projectName) {
  const sec = (title, list) => (list.length ? `\n\n## ${title}\n${list.map((g) => `### ${g.title}\n${g.body}`).join('\n\n')}` : '');
  return sec('공통 지침', picked.filter((g) => !g.project)) + sec(`프로젝트 지침${projectName ? ` (${projectName})` : ''}`, picked.filter((g) => g.project));
}

/** 작업을 시작한 뒤 바뀐 지침만 골라, 이어서 지시할 때 붙일 문장을 만든다. 바뀐 게 없으면 '' */
export function guidelineChanges(before, after) {
  const old = new Map((before ?? []).map((g) => [g.id, g]));
  const cur = new Map(after.map((g) => [g.id, g]));
  const upd = after.filter((g) => !old.has(g.id) || old.get(g.id).body !== g.body || old.get(g.id).title !== g.title);
  const gone = [...old.values()].filter((g) => !cur.has(g.id));
  if (!upd.length && !gone.length) return '';
  const parts = [
    ...upd.map((g) => `### ${old.has(g.id) ? '바뀜' : '새로 추가'}: ${g.title}\n${g.body}`),
    ...gone.map((g) => `### 없어짐: ${g.title}\n이 지침은 더 이상 따르지 않아도 됩니다.`),
  ];
  return `\n\n## 지침 변경\n이 작업을 시작한 뒤 지침 게시판이 바뀌었습니다. 아래 내용이 앞서 받은 지침보다 우선합니다.\n${parts.join('\n\n')}`;
}

/** 저장소의 CLAUDE.md / AGENTS.md (에이전트 CLI 가 작업 폴더에서 스스로 읽는 파일). 읽기 전용 표시용 */
export function repoInstructionFiles(projects) {
  const out = [];
  for (const p of projects) for (const r of p.repos) for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    try {
      const text = fs.readFileSync(path.join(r.repo, name), 'utf8');
      out.push({ project: p.id, dir: r.dir, file: name, reader: name === 'CLAUDE.md' ? 'Claude' : 'Codex', text: text.slice(0, 20000), truncated: text.length > 20000 });
    } catch { /* 없음 */ }
  }
  return out;
}
