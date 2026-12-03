// 에이전트가 만든 결과물(브랜치)을 사람이 검토하고 반영/폐기하는 기능.
// 모든 git 호출은 execFile(셸 없음)로 하고, 파일 경로는 "변경 목록에 있는 것"만 받아서 인자 주입을 막는다.
// 풀스택 프로젝트(저장소 여러 개)에서는 저장소마다 같은 일을 하고, 머지는 "전부 하거나 전부 안 하거나" 로 처리한다.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { targetsOf, shown } from './workspace.mjs';

const execFileP = promisify(execFile);
const MAX_FILES = 500;
const MAX_DIFF_CHARS = 200_000;
const MAX_UNTRACKED_BYTES = 200_000;

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const firstLine = (s) => String(s ?? '').trim().split(/\r?\n/)[0].slice(0, 300);

export function createReview({ config, db, broadcast, isRunning }) {
  const worktreesDir = path.join(config.dataDir, 'worktrees');

  /** 이 작업이 다루는 저장소들(기준 커밋이 기록된 것만). 프로젝트 설정이 사라졌으면 409 */
  const targets = (a) => {
    const pr = config.projectFor(a);
    if (!pr) throw httpError(409, `이 작업의 프로젝트(${a.project})가 설정 파일에 없습니다. office.config.json 을 확인하세요.`);
    return targetsOf(pr, a);
  };
  const label = (ts, t) => (ts.length > 1 || t.dir ? `[${t.name}] ` : '');

  const git = (cwd, args, opts = {}) => execFileP('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], {
    maxBuffer: 16 * 1024 * 1024, timeout: 60_000, windowsHide: true, ...opts,
  });

  // 같은 저장소에 대한 git 쓰기 작업(머지/삭제)은 한 번에 하나씩 — index.lock 충돌을 막는다
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  const liveWorktree = (a) => (a.worktree && fs.existsSync(a.worktree) ? a.worktree : null);

  const TERMINAL = new Set(['done', 'failed', 'stopped', 'lost']);
  const BUSY = ['queued', 'starting', 'working', 'researching', 'thinking', 'waiting_approval'];
  /** 아직 사람이 처리(머지/폐기)하지 않았거나, 진행/대기 중인 작업 */
  const isOpen = (a) => !TERMINAL.has(a.status) || !(a.merged_at || a.discarded_at || !a.worktree);
  const openChild = (a) => db.listChildren(a.id).find(isOpen) ?? null;

  const hasBranch = async (t, a) => {
    if (!a.branch) return false;
    try { await git(t.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${a.branch}`]); return true; } catch { return false; }
  };
  const anyBranch = async (a) => { for (const t of targets(a)) if (await hasBranch(t, a)) return true; return false; };

  const titleOf = (a) => String(a.task).split(/\r?\n/)[0].replace(/\s+/g, ' ').trim().slice(0, 60) || a.id;

  /** 작업 폴더의 커밋되지 않은 변경을 커밋한다(사람이 확인했을 때만). 하나라도 커밋했으면 true */
  async function commitPending(a, { commit }) {
    const dirty = [];
    for (const t of targets(a)) {
      if (!t.wt) continue;
      const st = (await git(t.wt, ['status', '--porcelain', '--untracked-files=all'])).stdout.trim();
      if (st) dirty.push(t);
    }
    if (!dirty.length) return false;
    if (!commit) throw httpError(409, '아직 커밋되지 않은 변경이 있습니다. 확인 후 "커밋하고 진행"으로 하세요.', { code: 'UNCOMMITTED' });
    for (const t of dirty) {
      try {
        await git(t.wt, ['add', '-A']);
        await git(t.wt, ['commit', '-m', `agent(${a.id}): ${titleOf(a)}`]);
      } catch (e) {
        throw httpError(500, `자동 커밋 실패(git user.name / user.email 이 설정되어 있는지 확인하세요): ${firstLine(e.stderr || e.message)}`);
      }
    }
    return true;
  }

  const splitZ = (s) => s.split('\0').filter(Boolean);

  /** 저장소 하나의 변경: 기준 커밋(base) 대비 파일 목록, 커밋 목록, 아직 커밋되지 않은 파일 */
  async function changesOf(a, t, multi) {
    const cwd = t.wt ?? t.repo;
    const target = t.wt ? [t.base_sha] : [t.base_sha, a.branch]; // worktree 가 있으면 "작업 폴더 vs base"(커밋 + 미커밋 모두)
    const common = ['--no-ext-diff', '--no-textconv', '--no-renames'];
    const [num, ns, log] = await Promise.all([
      git(cwd, ['diff', '--numstat', '-z', ...common, ...target]),
      git(cwd, ['diff', '--name-status', '-z', ...common, ...target]),
      git(cwd, ['log', '--format=%h%x09%s', `${t.base_sha}..${t.wt ? 'HEAD' : a.branch}`]),
    ]);
    const statusOf = new Map();
    const nsParts = splitZ(ns.stdout);
    for (let i = 0; i + 1 < nsParts.length; i += 2) statusOf.set(nsParts[i + 1], nsParts[i][0]);

    const files = [];
    for (const rec of splitZ(num.stdout)) {
      const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(rec);
      if (!m) continue;
      files.push({ path: shown(t, m[3]), repo: t.dir, rel: m[3], status: statusOf.get(m[3]) ?? 'M', added: m[1] === '-' ? 0 : Number(m[1]), deleted: m[2] === '-' ? 0 : Number(m[2]), binary: m[1] === '-' });
    }
    let uncommitted = [];
    if (t.wt) {
      const st = await git(t.wt, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      uncommitted = splitZ(st.stdout).map((r) => r.slice(3));
      const known = new Set(files.map((f) => f.rel));
      for (const p of uncommitted) { // 추적되지 않는 새 파일은 diff 에 안 나오므로 따로 추가
        if (known.has(p)) continue;
        let added = 0;
        try {
          const full = path.join(t.wt, p);
          if (fs.statSync(full).size <= MAX_UNTRACKED_BYTES) added = fs.readFileSync(full, 'utf8').split('\n').length;
        } catch { /* 폴더이거나 읽을 수 없음 */ }
        files.push({ path: shown(t, p), repo: t.dir, rel: p, status: 'U', added, deleted: 0, binary: false });
      }
    }
    const commits = log.stdout.split('\n').filter(Boolean).map((l) => { const [sha, ...r] = l.split('\t'); return { sha, subject: r.join('\t'), repo: multi ? t.dir : '' }; });
    return { files, commits, uncommitted: uncommitted.map((p) => shown(t, p)) };
  }

  /** 변경 요약(모든 저장소 합산): 파일 목록, 커밋 목록, 아직 커밋되지 않은 파일 */
  async function changes(a) {
    const empty = { available: false, reason: '', files: [], commits: [], uncommitted: [], totals: { files: 0, added: 0, deleted: 0 } };
    const ts = targets(a);
    if (!ts.length || !a.branch) return { ...empty, reason: '아직 작업 공간이 만들어지지 않았습니다.' };
    const usable = [];
    for (const t of ts) if (t.wt || (await hasBranch(t, a))) usable.push(t);
    if (!usable.length) return { ...empty, reason: '브랜치와 작업 폴더가 이미 정리되었습니다.' };
    try {
      const parts = await Promise.all(usable.map((t) => changesOf(a, t, ts.length > 1)));
      const files = parts.flatMap((p) => p.files).sort((x, y) => x.path.localeCompare(y.path));
      const shownFiles = files.slice(0, MAX_FILES);
      return {
        available: true,
        reason: '',
        merged: Boolean(a.merged_at),
        multi: ts.length > 1,
        files: shownFiles,
        truncated: files.length > shownFiles.length,
        commits: parts.flatMap((p) => p.commits),
        uncommitted: parts.flatMap((p) => p.uncommitted),
        totals: { files: files.length, added: files.reduce((n, f) => n + f.added, 0), deleted: files.reduce((n, f) => n + f.deleted, 0) },
      };
    } catch (e) {
      return { ...empty, reason: `변경 내용을 읽지 못했습니다: ${firstLine(e.stderr || e.message)}` };
    }
  }

  async function fileDiff(a, file) {
    if (typeof file !== 'string' || !file) throw httpError(400, 'file 이 필요합니다.');
    const ch = await changes(a);
    const f = ch.files.find((x) => x.path === file);
    if (!f) throw httpError(404, '변경 목록에 없는 파일입니다.');
    const t = targets(a).find((x) => x.dir === f.repo);
    if (!t) throw httpError(404, '저장소를 찾을 수 없습니다.');
    const wt = t.wt;

    if (f.status === 'U') { // 추적되지 않는 새 파일: 내용을 그대로 "추가된 줄"로 보여 준다
      const full = path.resolve(wt, f.rel);
      if (!full.startsWith(path.resolve(wt) + path.sep)) throw httpError(400, '잘못된 경로입니다.');
      const st = fs.statSync(full);
      if (st.size > MAX_UNTRACKED_BYTES) return { text: `(새 파일, ${st.size} 바이트 — 너무 커서 표시하지 않습니다)`, truncated: false };
      const body = fs.readFileSync(full, 'utf8');
      if (body.includes('\0')) return { text: '(새 바이너리 파일)', truncated: false };
      return { text: `+++ ${file} (새 파일, 아직 커밋되지 않음)\n` + body.split('\n').map((l) => `+${l}`).join('\n'), truncated: false };
    }
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-U3'];
    const out = wt
      ? await git(wt, [...args, t.base_sha, '--', f.rel])
      : await git(t.repo, [...args, t.base_sha, a.branch, '--', f.rel]);
    const text = out.stdout;
    return text.length > MAX_DIFF_CHARS
      ? { text: text.slice(0, MAX_DIFF_CHARS) + '\n… (너무 길어서 여기까지만 표시합니다)', truncated: true }
      : { text: text || '(변경 내용 없음)', truncated: false };
  }

  /** 작업 폴더(들)를 지운다. 저장소가 여럿이면 하위 worktree 를 모두 지운 뒤 루트 폴더도 정리한다 */
  async function removeWorkspace(a, ts, { strict = false } = {}) {
    for (const t of ts) {
      if (!t.wt) continue;
      try { await git(t.repo, ['worktree', 'remove', '--force', t.wt]); } catch (e) {
        if (strict) throw httpError(500, `작업 폴더 삭제 실패: ${firstLine(e.stderr || e.message)}`);
      }
    }
    if (ts.some((t) => t.dir) && a.worktree && path.dirname(path.resolve(a.worktree)) === path.resolve(worktreesDir)) {
      try { fs.rmSync(a.worktree, { recursive: true, force: true }); } catch { /* 남아도 무해 */ }
      for (const t of ts) { try { await git(t.repo, ['worktree', 'prune']); } catch { /* 무시 */ } }
    }
  }

  /** 두 브랜치를 실제로 합치지 않고 충돌 여부만 본다(git 2.38+). 판단할 수 없으면 null */
  async function dryRunMerge(repo, branch) {
    try {
      await git(repo, ['merge-tree', '--write-tree', '--name-only', 'HEAD', branch]);
      return { conflict: false, files: [] };
    } catch (e) {
      if (e.code !== 1) return null; // 옵션을 모르는 옛 git 등
      const lines = String(e.stdout ?? '').split(/\r?\n/);
      const files = [];
      for (let i = 1; i < lines.length && lines[i] !== ''; i++) files.push(lines[i]);
      return { conflict: true, files };
    }
  }

  /** 에이전트 브랜치를 기준 브랜치에 --no-ff 로 머지한다. 저장소가 여럿이면 전부 성공하거나 전부 취소한다. */
  function merge(a, { commit = false } = {}) {
    return serial(async () => {
      if (isRunning(a.id) || BUSY.includes(a.status)) throw httpError(409, '실행 중이거나 대기 중인 작업은 머지할 수 없습니다. 끝난 뒤에 하세요.');
      if (a.merged_at) throw httpError(409, '이미 머지된 작업입니다.');
      if (a.discarded_at) throw httpError(409, '폐기된 작업입니다.');
      if (!a.branch || !a.base_sha) throw httpError(409, '머지할 브랜치가 없습니다.');
      const ts = targets(a);
      let anyExists = false;
      for (const t of ts) if (await hasBranch(t, a)) anyExists = true;
      if (!anyExists) throw httpError(409, `브랜치 ${a.branch} 가 없습니다.`);

      await commitPending(a, { commit });

      // 1) 머지할 저장소 고르기 + 사전 점검 (아무것도 건드리지 않는다)
      const plan = [];
      for (const t of ts) {
        if (!(await hasBranch(t, a))) continue;
        // 기준 브랜치에 아직 없는 커밋이 있는지로 판단한다. (이어서 지시로 만든 작업은 앞 작업의 커밋을 이어받으므로 "시작 지점 이후"가 아니라 "기준 브랜치 대비"로 센다)
        const baseRef = t.base_branch && t.base_branch !== 'HEAD' ? `refs/heads/${t.base_branch}` : 'HEAD';
        const ahead = (await git(t.repo, ['rev-list', '--count', `${baseRef}..${a.branch}`])).stdout.trim();
        if (ahead === '0') continue; // 이 저장소는 에이전트가 바꾸지 않음 → 머지 없이 정리만
        plan.push({ t, ahead: Number(ahead), cur: null });
      }
      if (!plan.length) throw httpError(409, '머지할 새 커밋이 없습니다. (에이전트가 파일을 바꾸지 않았습니다)');

      for (const p of plan) {
        const { t } = p, lb = label(ts, t);
        p.cur = (await git(t.repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
        if (t.base_branch && t.base_branch !== 'HEAD' && p.cur !== t.base_branch) {
          throw httpError(409, `${lb}작업 저장소에서 지금 "${p.cur}" 브랜치가 체크아웃되어 있습니다. 이 작업은 "${t.base_branch}" 에서 시작했으니, 그 브랜치로 바꾼 뒤 다시 시도하세요. (아무것도 머지하지 않았습니다)`);
        }
        const dirty = (await git(t.repo, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
        if (dirty) throw httpError(409, `${lb}작업 저장소에 커밋되지 않은 변경이 있어 머지할 수 없습니다. 먼저 커밋하거나 stash 하세요. (아무것도 머지하지 않았습니다)`);
      }
      const predicted = [];
      for (const { t } of plan) {
        const r = await dryRunMerge(t.repo, a.branch);
        if (r?.conflict) predicted.push(`${label(ts, t)}${r.files.join(', ') || '(파일 확인 불가)'}`);
      }
      if (predicted.length) {
        db.addEvent(a.id, 'merge-failed', null, `머지 취소 — 충돌 예상: ${predicted.join(' / ')}`, null);
        broadcast('agent');
        throw httpError(409, `충돌이 날 것으로 보여 머지하지 않았습니다(저장소는 원래대로). 충돌 파일: ${predicted.join(' / ')}`);
      }

      // 2) 저장소마다 머지. 중간에 실패하면 이미 머지한 저장소도 되돌린다(전부 아니면 전무)
      const merged = [];
      for (const p of plan) {
        const { t } = p;
        const pre = (await git(t.repo, ['rev-parse', 'HEAD'])).stdout.trim();
        try {
          await git(t.repo, ['merge', '--no-ff', '-m', `Merge ${a.branch}: ${titleOf(a)}`, a.branch]);
        } catch (e) {
          let files = [];
          try { files = (await git(t.repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean); } catch { /* 무시 */ }
          try { await git(t.repo, ['merge', '--abort']); } catch { /* 이미 정리됨 */ }
          const undone = [];
          for (const m of merged.reverse()) {
            try {
              const head = (await git(m.t.repo, ['rev-parse', 'HEAD'])).stdout.trim();
              if (head === m.post) { await git(m.t.repo, ['reset', '--hard', m.pre]); undone.push(m.t.name); }
            } catch { /* 되돌리기 실패는 아래 안내에 포함 */ }
          }
          const lost = merged.length - undone.length;
          db.addEvent(a.id, 'merge-failed', null, `머지 실패 ${label(ts, t)}${files.length ? `— 충돌: ${files.join(', ')}` : ''}`, firstLine(e.stdout || e.stderr || e.message));
          broadcast('agent');
          throw httpError(409, `${label(ts, t)}${files.length ? `충돌이 나서 머지를 취소했습니다. 충돌 파일: ${files.join(', ')}` : `머지에 실패해 취소했습니다: ${firstLine(e.stderr || e.stdout || e.message)}`}` +
            (undone.length ? ` 먼저 머지했던 ${undone.join(', ')} 도 원래대로 되돌렸습니다.` : '') +
            (lost > 0 ? ` ⚠ 먼저 머지한 저장소 ${lost}곳은 되돌리지 못했습니다. 직접 확인해 주세요.` : ''));
        }
        const post = (await git(t.repo, ['rev-parse', 'HEAD'])).stdout.trim();
        merged.push({ t, pre, post, cur: p.cur, sha: post.slice(0, 7) });
      }

      // 3) 정리: 작업 폴더와 브랜치 (브랜치는 머지된 것만 지우는 -d). 변경이 없던 저장소의 브랜치도 함께 정리한다.
      await removeWorkspace(a, ts);
      for (const t of ts) { try { if (await hasBranch(t, a)) await git(t.repo, ['branch', '-d', a.branch]); } catch { /* 남아도 무해 */ } }
      const multi = ts.length > 1;
      const shaText = merged.map((m) => (multi ? `${m.t.name}:${m.sha}` : m.sha)).join(' ');
      const into = [...new Set(merged.map((m) => m.cur))].join(', ');
      db.updateAgent(a.id, { merged_at: Date.now(), merge_sha: shaText, worktree: null });
      db.addEvent(a.id, 'merged', null, `머지됨 → ${into} (${shaText})`, null);
      // 이 작업이 "이어서 지시"로 만들어졌다면, 앞선 작업들의 커밋도 이미 함께 들어갔으므로 같이 마감한다
      for (let p = a.parent_id ? db.getAgent(a.parent_id) : null; p && !p.merged_at && !p.discarded_at; p = p.parent_id ? db.getAgent(p.parent_id) : null) {
        if (!TERMINAL.has(p.status)) break;
        try {
          const pts = targets(p);
          await removeWorkspace(p, pts);
          for (const t of pts) { try { if (p.branch && (await hasBranch(t, p))) await git(t.repo, ['branch', '-d', p.branch]); } catch { /* 남아도 무해 */ } }
        } catch { /* 남아도 무해 */ }
        db.updateAgent(p.id, { merged_at: Date.now(), merge_sha: shaText, worktree: null });
        db.addEvent(p.id, 'merged', null, `이어진 작업(${a.name})과 함께 머지됨 → ${into} (${shaText})`, null);
      }
      broadcast('agent');
      return { ok: true, sha: shaText, into };
    });
  }

  /** 결과를 버린다: 작업 폴더와 브랜치를 삭제 (되돌릴 수 없음) */
  function discard(a) {
    return serial(async () => {
      if (isRunning(a.id) || BUSY.includes(a.status)) throw httpError(409, '실행 중이거나 대기 중인 작업은 폐기할 수 없습니다. 먼저 중지하세요.');
      if (a.merged_at) throw httpError(409, '이미 머지된 작업입니다.');
      const child = openChild(a);
      if (child) throw httpError(409, `이어진 작업「${child.name}」이 아직 남아 있어 폐기할 수 없습니다. 그 작업을 먼저 처리하세요.`);
      const ts = targets(a);
      if (liveWorktree(a)) {
        if (path.dirname(path.resolve(a.worktree)) !== path.resolve(worktreesDir)) throw httpError(400, '관리 대상 worktree 가 아닙니다.');
        await removeWorkspace(a, ts, { strict: true });
      }
      if (a.branch && a.branch.startsWith('agent/')) {
        for (const t of ts) {
          if (!(await hasBranch(t, a))) continue;
          try { await git(t.repo, ['branch', '-D', a.branch]); } catch (e) { throw httpError(500, `${label(ts, t)}브랜치 삭제 실패: ${firstLine(e.stderr || e.message)}`); }
        }
      }
      db.updateAgent(a.id, { discarded_at: Date.now(), worktree: null });
      db.addEvent(a.id, 'discarded', null, '결과 폐기 (작업 폴더와 브랜치 삭제)', null);
      broadcast('agent');
      return { ok: true };
    });
  }

  /** "이어서 지시"를 시작해도 되는지 확인하고, 필요하면(사람이 동의했을 때) 미커밋 변경을 커밋한다 */
  function prepareContinue(parent, { commit = false } = {}) {
    return serial(async () => {
      if (!TERMINAL.has(parent.status)) throw httpError(409, '끝난 작업에만 이어서 지시할 수 있습니다.');
      if (parent.discarded_at) throw httpError(409, '폐기된 작업에는 이어서 지시할 수 없습니다.');
      const child = openChild(parent);
      if (child) throw httpError(409, `이미 이어진 작업「${child.name}」이 있습니다. 그 작업에 이어서 지시하세요.`);
      await commitPending(parent, { commit });
      return { branchExists: await anyBranch(parent) };
    });
  }

  /** 추가 지시를 받아도 되는지 확인하고, 머지·폐기와 겹치지 않게 같은 직렬화 안에서 대기열에 올린다(enqueue) */
  function prepareFollowUp(a, enqueue) {
    return serial(async () => {
      const cur = db.getAgent(a.id) ?? a; // 기다리는 사이에 머지·폐기됐을 수 있다
      if (isRunning(cur.id) || BUSY.includes(cur.status)) throw httpError(409, '실행 중이거나 대기 중인 작업입니다.');
      if (cur.merged_at) throw httpError(409, '이미 머지된 작업입니다. "새 작업으로 이어가기"를 쓰세요.');
      if (cur.discarded_at) throw httpError(409, '폐기된 작업에는 추가 지시할 수 없습니다.');
      if (!liveWorktree(cur)) throw httpError(409, '작업 폴더가 정리되어 같은 자리에서 이어갈 수 없습니다. "새 작업으로 이어가기"를 쓰세요.');
      const child = openChild(cur);
      if (child) throw httpError(409, `이 작업에서 이어진 작업「${child.name}」이 진행 중입니다. 그 작업에 지시하세요.`);
      enqueue();
    });
  }

  // ── 충돌 예상 경고 ──
  // 같은 프로젝트에서 아직 머지되지 않은 서로 다른 작업이 같은 파일을 건드리면, 나중에 머지할 때 충돌할 가능성이 높다.
  // 또한 작업을 시작한 뒤 기준 브랜치가 바뀌어(다른 작업이 머지됨) 같은 파일을 건드린 경우도 알려 준다.
  const nul = (s) => s.split('\0').filter(Boolean);
  async function changedFiles(a, t) {
    if (t.wt) {
      const tracked = nul((await git(t.wt, ['diff', '--name-only', '-z', t.base_sha])).stdout);
      const untracked = nul((await git(t.wt, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout);
      return [...tracked, ...untracked];
    }
    if (await hasBranch(t, a)) return nul((await git(t.repo, ['diff', '--name-only', '-z', t.base_sha, a.branch])).stdout);
    return null;
  }
  const isAncestor = (x, y) => { for (let p = y.parent_id ? db.getAgent(y.parent_id) : null, n = 0; p && n < 20; p = p.parent_id ? db.getAgent(p.parent_id) : null, n++) if (p.id === x.id) return true; return false; };

  let overlapCache = { at: 0, key: '', value: {} };
  async function overlaps({ force = false } = {}) {
    const open = db.listAgents().filter((a) => a.base_sha && a.branch && !a.merged_at && !a.discarded_at && a.status !== 'queued' && (liveWorktree(a) || a.worktree == null));
    // 작업 목록/상태가 그대로이고 4초 안이면 이전 계산을 재사용한다 (SSE 갱신마다 git 을 돌리지 않기 위해)
    const key = JSON.stringify(open.map((a) => [a.id, a.status, a.updated_at, a.worktree ? 1 : 0]));
    if (!force && key === overlapCache.key && Date.now() - overlapCache.at < 4000) return overlapCache.value;
    const files = new Map(); // 작업 id -> Set("저장소폴더/경로")
    const moved = new Map(); // 작업 id -> [{ branch, files }]  (기준 브랜치가 그 사이 바뀐 것과 겹치는 파일)
    for (const a of open) {
      try {
        const ts = targets(a);
        const set = new Set();
        const mv = [];
        for (const t of ts) {
          const f = await changedFiles(a, t);
          if (!f) continue;
          for (const p of f) set.add(shown(t, p));
          if (t.base_branch && t.base_branch !== 'HEAD' && f.length) {
            try {
              const changed = nul((await git(t.repo, ['diff', '--name-only', '-z', t.base_sha, `refs/heads/${t.base_branch}`])).stdout);
              const fs_ = new Set(f);
              const common = changed.filter((p) => fs_.has(p)).map((p) => shown(t, p));
              if (common.length) mv.push({ branch: t.base_branch, files: common });
            } catch { /* 기준 브랜치를 못 찾으면 건너뜀 */ }
          }
        }
        if (set.size) { files.set(a.id, set); moved.set(a.id, mv); }
      } catch { /* 이 작업만 건너뜀 */ }
    }
    const out = {};
    const push = (id, entry) => { (out[id] ??= []).push(entry); };
    const ids = [...files.keys()];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const x = db.getAgent(ids[i]), y = db.getAgent(ids[j]);
        const px = config.projectFor(x), py = config.projectFor(y);
        if (!px || px.id !== py?.id || isAncestor(x, y) || isAncestor(y, x)) continue;
        const common = [...files.get(x.id)].filter((f) => files.get(y.id).has(f));
        if (!common.length) continue;
        push(x.id, { with: y.id, name: y.name, files: common.slice(0, 6), count: common.length });
        push(y.id, { with: x.id, name: x.name, files: common.slice(0, 6), count: common.length });
      }
    }
    for (const [id, mv] of moved) {
      for (const m of mv) push(id, { with: null, name: `${m.branch} 브랜치(그 사이 다른 작업이 머지됨)`, files: m.files.slice(0, 6), count: m.files.length });
    }
    overlapCache = { at: Date.now(), key, value: out };
    return out;
  }

  const inval = (fn) => async (...args) => { try { return await fn(...args); } finally { overlapCache.at = 0; } }; // 머지/폐기 뒤에는 겹침 계산을 다시 한다
  return { changes, fileDiff, merge: inval(merge), discard: inval(discard), prepareContinue, prepareFollowUp: inval(prepareFollowUp), isOpen, overlaps };
}
