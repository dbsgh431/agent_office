// 프로젝트(저장소) 설정 로더.
// 설정 파일(office.config.json)이 있으면 그것을 쓰고, 없으면 OFFICE_REPO 하나를 "default" 프로젝트로 취급합니다(기존 방식).
import fs from 'node:fs';
import path from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,19}$/;
const MAX_SETUP = 8;
const MAX_COPY = 20;

const bad = (file, msg) => new Error(`설정 파일 오류 (${file}): ${msg}`);

// ── 모델(실행 엔진) ──
// claude: Claude Code(claude -p). 모든 도구 호출이 정책 엔진·결재함을 거친다.
// codex : OpenAI Codex CLI(codex exec). 결재함이 아니라 Codex 자체 샌드박스(작업 폴더 밖 쓰기·네트워크 차단)에 의존한다.
export const ENGINES = new Set(['claude', 'codex']);
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/; // 명령행 인자로 넘어가므로 안전한 글자만
export const DEFAULT_MODELS = [{ id: 'claude', label: 'Claude (기본 모델)', engine: 'claude', model: null }];

/** "models" / "defaultModel" / "roleModels" 를 검사해 돌려준다. 없으면 claude 기본 모델 하나. */
export function parseModels(raw, { file = '설정', roles = {} } = {}) {
  if (raw.models == null) {
    if (raw.defaultModel != null || raw.roleModels != null) throw bad(file, '"defaultModel"/"roleModels" 를 쓰려면 "models" 목록이 필요합니다.');
    return { models: DEFAULT_MODELS, defaultModel: DEFAULT_MODELS[0].id, roleModels: {} };
  }
  if (!Array.isArray(raw.models) || !raw.models.length || raw.models.length > 12) throw bad(file, '"models" 는 1~12개의 배열이어야 합니다.');
  const ids = new Set();
  const models = raw.models.map((m, i) => {
    const where = `models[${i}]`;
    if (!m || typeof m !== 'object') throw bad(file, `${where}: 객체여야 합니다.`);
    if (typeof m.id !== 'string' || !ID_RE.test(m.id)) throw bad(file, `${where}.id: 영문 소문자/숫자/하이픈 1~20자여야 합니다.`);
    if (ids.has(m.id)) throw bad(file, `${where}.id: "${m.id}" 가 중복되었습니다.`);
    ids.add(m.id);
    const engine = m.engine ?? 'claude';
    if (!ENGINES.has(engine)) throw bad(file, `${where}.engine: "claude" 또는 "codex" 여야 합니다.`);
    if (m.model != null && (typeof m.model !== 'string' || !MODEL_RE.test(m.model))) throw bad(file, `${where}.model: 영문/숫자/._:- 로 된 60자 이하 모델 이름이어야 합니다 (예: sonnet, opus, gpt-5-codex).`);
    const label = typeof m.label === 'string' && m.label.trim() ? m.label.trim().slice(0, 40) : m.model ? `${engine} · ${m.model}` : engine;
    return { id: m.id, label, engine, model: m.model ?? null };
  });
  const defaultModel = raw.defaultModel ?? models[0].id;
  if (!ids.has(defaultModel)) throw bad(file, `defaultModel: "${defaultModel}" 는 models 에 없습니다.`);
  const roleModels = raw.roleModels ?? {};
  if (typeof roleModels !== 'object' || Array.isArray(roleModels)) throw bad(file, '"roleModels" 는 { "역할": "모델 id" } 형태여야 합니다.');
  for (const [role, id] of Object.entries(roleModels)) {
    if (!roles[role]) throw bad(file, `roleModels: 알 수 없는 역할 "${role}" 입니다.`);
    if (!ids.has(id)) throw bad(file, `roleModels.${role}: "${id}" 는 models 에 없습니다.`);
    const m = models.find((x) => x.id === id);
    if (!modelAllowedFor(m, roles[role])) throw bad(file, `roleModels.${role}: Codex 는 셸 전체 권한 역할(bash: "full")에만 쓸 수 있습니다.`);
  }
  return { models, defaultModel, roleModels: { ...roleModels } };
}

/** Codex 는 결재함(정책 엔진)을 거치지 않으므로, 원래 모든 셸 명령을 쓸 수 있는 역할에만 허용한다. */
export const modelAllowedFor = (m, role) => m.engine !== 'codex' || (role?.bash ?? 'full') === 'full';

function checkRelative(file, where, p) {
  if (typeof p !== 'string' || !p.trim() || p.length > 200) throw bad(file, `${where}: 경로가 비어 있거나 너무 깁니다.`);
  const norm = p.replace(/\\/g, '/');
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(norm) || norm.startsWith('/')) throw bad(file, `${where}: "${p}" 는 저장소 안의 상대 경로여야 합니다.`);
  const parts = norm.split('/').filter(Boolean);
  if (parts.includes('..')) throw bad(file, `${where}: "${p}" 에 ".." 를 쓸 수 없습니다.`);
  if (parts[0]?.toLowerCase() === '.git') throw bad(file, `${where}: .git 안의 파일은 복사할 수 없습니다.`);
  return parts.join('/');
}

export function loadProjects({ env, root, roles }) {
  const explicit = env.OFFICE_CONFIG ? path.resolve(env.OFFICE_CONFIG) : null;
  const file = explicit ?? path.join(root, 'office.config.json');
  // 직접 지정한 OFFICE_REPO 는 기본 설정 파일(office.config.json)보다 우선한다.
  // (그렇지 않으면 설정 파일이 있을 때 OFFICE_REPO 가 조용히 무시되어, 엉뚱한 저장소에서 작업·머지하게 된다)
  const exists = (explicit || !env.OFFICE_REPO) && fs.existsSync(file);
  if (explicit && !exists) throw new Error(`OFFICE_CONFIG 파일을 찾을 수 없습니다: ${explicit}`);

  if (!exists) {
    const repo = env.OFFICE_REPO ? path.resolve(env.OFFICE_REPO) : null;
    return {
      source: repo ? 'OFFICE_REPO' : null,
      ...parseModels({}),
      projects: repo ? [{ id: 'default', name: path.basename(repo) || '기본 저장소', repos: [{ dir: '', repo, setup: [], copy: [], verify: [], dev: null }], repo, setup: [], copy: [], promptHeader: '' }] : [],
      templates: [],
    };
  }

  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { throw bad(file, `JSON 을 읽을 수 없습니다: ${e.message}`); }
  if (!Array.isArray(raw.projects) || !raw.projects.length) throw bad(file, '"projects" 배열이 필요합니다.');
  if (raw.projects.length > 10) throw bad(file, '프로젝트는 최대 10개입니다.');

  const base = path.dirname(file);
  const seen = new Set();
  const DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,29}$/;

  /** 저장소 하나의 설정: repo / setup / copy (+ 여러 저장소일 때는 작업 폴더 안의 하위 폴더 이름 dir) */
  function parseRepo(r, where, { needDir }) {
    if (!r || typeof r !== 'object') throw bad(file, `${where}: 객체여야 합니다.`);
    if (typeof r.repo !== 'string' || !r.repo.trim()) throw bad(file, `${where}.repo: 저장소 경로가 필요합니다.`);
    let dir = '';
    if (needDir || r.dir != null) {
      if (typeof r.dir !== 'string' || !DIR_RE.test(r.dir) || r.dir.toLowerCase() === '.git') throw bad(file, `${where}.dir: 영문/숫자/._- 1~30자의 폴더 이름이어야 합니다 (예: backend).`);
      dir = r.dir;
    }
    const setup = r.setup ?? [];
    if (!Array.isArray(setup) || setup.length > MAX_SETUP || setup.some((c) => typeof c !== 'string' || !c.trim() || c.length > 300)) {
      throw bad(file, `${where}.setup: 문자열 명령의 배열(최대 ${MAX_SETUP}개, 각 300자 이하)이어야 합니다.`);
    }
    const copy = r.copy ?? [];
    if (!Array.isArray(copy) || copy.length > MAX_COPY) throw bad(file, `${where}.copy: 경로 배열(최대 ${MAX_COPY}개)이어야 합니다.`);
    return { dir, repo: path.resolve(base, r.repo), setup: setup.map((c) => c.trim()), copy: copy.map((c, j) => checkRelative(file, `${where}.copy[${j}]`, c)), ...parseChecks(r, where, (m) => bad(file, m)) };
  }

  const projects = raw.projects.map((p, i) => {
    const where = `projects[${i}]`;
    if (!p || typeof p !== 'object') throw bad(file, `${where}: 객체여야 합니다.`);
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) throw bad(file, `${where}.id: 영문 소문자/숫자/하이픈 1~20자여야 합니다.`);
    if (seen.has(p.id)) throw bad(file, `${where}.id: "${p.id}" 가 중복되었습니다.`);
    seen.add(p.id);
    const header = p.promptHeader ?? '';
    if (typeof header !== 'string' || header.length > 4000) throw bad(file, `${where}.promptHeader: 4000자 이하의 문자열이어야 합니다.`);

    let repos;
    if (p.repos != null) { // 풀스택: 한 작업이 여러 저장소를 함께 다룬다
      if (p.repo != null || p.setup != null || p.copy != null || p.verify != null || p.dev != null) throw bad(file, `${where}: "repos" 를 쓸 때는 repo/setup/copy/verify/dev 를 프로젝트에 직접 쓰지 말고 repos 안에 쓰세요.`);
      if (!Array.isArray(p.repos) || !p.repos.length || p.repos.length > 5) throw bad(file, `${where}.repos: 1~5개의 배열이어야 합니다.`);
      repos = p.repos.map((r, j) => parseRepo(r, `${where}.repos[${j}]`, { needDir: p.repos.length > 1 }));
      const dirs = new Set(repos.map((r) => r.dir));
      if (dirs.size !== repos.length) throw bad(file, `${where}.repos: dir 이름이 중복되었습니다.`);
      const paths = new Set(repos.map((r) => r.repo));
      if (paths.size !== repos.length) throw bad(file, `${where}.repos: 같은 저장소 경로가 두 번 들어 있습니다.`);
    } else {
      repos = [parseRepo(p, where, { needDir: false })];
    }
    return {
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 40) : p.id,
      repos,
      repo: repos.map((r) => r.repo).join(' + '), // 화면 표시용
      setup: repos.flatMap((r) => r.setup), // 호환/요약용
      copy: repos.flatMap((r) => r.copy),
      promptHeader: header.trim(),
    };
  });

  const templates = (raw.templates ?? []).map((t, i) => {
    const where = `templates[${i}]`;
    if (!t || typeof t.name !== 'string' || !t.name.trim() || typeof t.task !== 'string' || !t.task.trim()) throw bad(file, `${where}: name 과 task 가 필요합니다.`);
    if (t.role != null && !roles[t.role]) throw bad(file, `${where}.role: 알 수 없는 역할 "${t.role}" 입니다.`);
    if (t.project != null && !seen.has(t.project)) throw bad(file, `${where}.project: 알 수 없는 프로젝트 "${t.project}" 입니다.`);
    return { name: t.name.trim().slice(0, 40), role: t.role ?? null, project: t.project ?? null, task: t.task.slice(0, 8000) };
  });
  if (templates.length > 30) throw bad(file, '템플릿은 최대 30개입니다.');

  return { source: file, projects, templates, ...parseModels(raw, { file, roles }) };
}

/** repos[].verify(검증 명령) / repos[].dev(미리보기 개발 서버) 설정 검증 */
export function parseChecks(r, where, bad) {
  const verify = r.verify ?? [];
  if (!Array.isArray(verify) || verify.length > 8 || verify.some((c) => typeof c !== 'string' || !c.trim() || c.length > 300)) {
    throw bad(`${where}.verify: 문자열 명령의 배열(최대 8개, 각 300자 이하)이어야 합니다. 예) ["npm run lint", "npm run build"]`);
  }
  let dev = null;
  if (r.dev != null) {
    const d = typeof r.dev === 'string' ? { command: r.dev } : r.dev;
    if (!d || typeof d.command !== 'string' || !d.command.trim() || d.command.length > 300) throw bad(`${where}.dev: { "command": "npm run dev -- --port {port}" } 형식이어야 합니다.`);
    if (d.url != null && (typeof d.url !== 'string' || !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(d.url))) throw bad(`${where}.dev.url: http://localhost:{port}/... 형식이어야 합니다.`);
    dev = { command: d.command.trim(), url: d.url ?? null };
  }
  return { verify: verify.map((c) => c.trim()), dev };
}
