// 에이전트가 만든 결과물(브랜치)을 사람이 검토하고 반영/폐기하는 기능.
// 모든 git 호출은 execFile(셸 없음)로 하고, 파일 경로는 "변경 목록에 있는 것"만 받아서 인자 주입을 막는다.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileP = promisify(execFile);
const MAX_FILES = 500;
const MAX_DIFF_CHARS = 200_000;
const MAX_UNTRACKED_BYTES = 200_000;

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const firstLine = (s) => String(s ?? '').trim().split(/\r?\n/)[0].slice(0, 300);

export function createReview({ config, db, broadcast, isRunning }) {
  const worktreesDir = path.join(config.dataDir, 'worktrees');
  const repoOf = (a) => {
    const pr = config.projectFor(a);
    if (!pr) throw httpError(409, `이 작업의 프로젝트(${a.project})가 설정 파일에 없습니다. office.config.json 을 확인하세요.`);
    return pr.repo;
  };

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
  /** 아직 사람이 처리(머지/폐기)하지 않았거나, 진행/대기 중인 작업 */
  const isOpen = (a) => !TERMINAL.has(a.status) || !(a.merged_at || a.discarded_at || !a.worktree);
  const openChild = (a) => db.listChildren(a.id).find(isOpen) ?? null;

  /** 작업 폴더의 커밋되지 않은 변경을 커밋한다(사람이 확인했을 때만). 커밋했으면 true */
  async function commitPending(a, { commit }) {
    const wt = liveWorktree(a);
    if (!wt) return false;
    const st = (await git(wt, ['status', '--porcelain', '--untracked-files=all'])).stdout.trim();
    if (!st) return false;
    if (!commit) throw httpError(409, '아직 커밋되지 않은 변경이 있습니다. 확인 후 "커밋하고 진행"으로 하세요.', { code: 'UNCOMMITTED' });
    try {
      await git(wt, ['add', '-A']);
      await git(wt, ['commit', '-m', `agent(${a.id}): ${titleOf(a)}`]);
    } catch (e) {
      throw httpError(500, `자동 커밋 실패(git user.name / user.email 이 설정되어 있는지 확인하세요): ${firstLine(e.stderr || e.message)}`);
    }
    return true;
  }

  async function branchExists(a) {
    if (!a.branch) return false;
    try { await git(repoOf(a), ['rev-parse', '--verify', '--quiet', `refs/heads/${a.branch}`]); return true; } catch { return false; }
  }

  const splitZ = (s) => s.split('\0').filter(Boolean);

  /** 기준 커밋(base) 대비 변경 요약: 파일 목록, 커밋 목록, 아직 커밋되지 않은 파일 수 */
  async function changes(a) {
    const empty = { available: false, reason: '', files: [], commits: [], uncommitted: [], totals: { files: 0, added: 0, deleted: 0 } };
    if (!a.base_sha || !a.branch) return { ...empty, reason: '아직 작업 공간이 만들어지지 않았습니다.' };
    const wt = liveWorktree(a);
    if (!wt && !(await branchExists(a))) return { ...empty, reason: '브랜치와 작업 폴더가 이미 정리되었습니다.' };

    const cwd = wt ?? repoOf(a);
    const target = wt ? [a.base_sha] : [a.base_sha, a.branch]; // worktree 가 있으면 "작업 폴더 vs base"(커밋 + 미커밋 모두)
    const common = ['--no-ext-diff', '--no-textconv', '--no-renames'];
    try {
      const [num, ns, log] = await Promise.all([
        git(cwd, ['diff', '--numstat', '-z', ...common, ...target]),
        git(cwd, ['diff', '--name-status', '-z', ...common, ...target]),
        git(cwd, ['log', '--format=%h%x09%s', `${a.base_sha}..${wt ? 'HEAD' : a.branch}`]),
      ]);

      const statusOf = new Map();
      const nsParts = splitZ(ns.stdout);
      for (let i = 0; i + 1 < nsParts.length; i += 2) statusOf.set(nsParts[i + 1], nsParts[i][0]);

      const files = [];
      for (const rec of splitZ(num.stdout)) {
        const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(rec);
        if (!m) continue;
        files.push({ path: m[3], status: statusOf.get(m[3]) ?? 'M', added: m[1] === '-' ? 0 : Number(m[1]), deleted: m[2] === '-' ? 0 : Number(m[2]), binary: m[1] === '-' });
      }

      let uncommitted = [];
      if (wt) {
        const st = await git(wt, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
        uncommitted = splitZ(st.stdout).map((r) => r.slice(3));
        const known = new Set(files.map((f) => f.path));
        for (const p of uncommitted) { // 추적되지 않는 새 파일은 diff 에 안 나오므로 따로 추가
          if (known.has(p)) continue;
          let added = 0;
          try {
            const full = path.join(wt, p);
            if (fs.statSync(full).size <= MAX_UNTRACKED_BYTES) added = fs.readFileSync(full, 'utf8').split('\n').length;
          } catch { /* 폴더이거나 읽을 수 없음 */ }
          files.push({ path: p, status: 'U', added, deleted: 0, binary: false });
        }
      }

      files.sort((x, y) => x.path.localeCompare(y.path));
      const commits = log.stdout.split('\n').filter(Boolean).map((l) => { const [sha, ...r] = l.split('\t'); return { sha, subject: r.join('\t') }; });
      const shown = files.slice(0, MAX_FILES);
      return {
        available: true,
        reason: '',
        merged: Boolean(a.merged_at),
        files: shown,
        truncated: files.length > shown.length,
        commits,
        uncommitted,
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
    const wt = liveWorktree(a);

    if (f.status === 'U') { // 추적되지 않는 새 파일: 내용을 그대로 "추가된 줄"로 보여 준다
      const full = path.resolve(wt, file);
      if (!full.startsWith(path.resolve(wt) + path.sep)) throw httpError(400, '잘못된 경로입니다.');
      const st = fs.statSync(full);
      if (st.size > MAX_UNTRACKED_BYTES) return { text: `(새 파일, ${st.size} 바이트 — 너무 커서 표시하지 않습니다)`, truncated: false };
      const body = fs.readFileSync(full, 'utf8');
      if (body.includes('\0')) return { text: '(새 바이너리 파일)', truncated: false };
      return { text: `+++ ${file} (새 파일, 아직 커밋되지 않음)\n` + body.split('\n').map((l) => `+${l}`).join('\n'), truncated: false };
    }
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-U3'];
    const out = wt
      ? await git(wt, [...args, a.base_sha, '--', file])
      : await git(repoOf(a), [...args, a.base_sha, a.branch, '--', file]);
    const text = out.stdout;
    return text.length > MAX_DIFF_CHARS
      ? { text: text.slice(0, MAX_DIFF_CHARS) + '\n… (너무 길어서 여기까지만 표시합니다)', truncated: true }
      : { text: text || '(변경 내용 없음)', truncated: false };
  }

  const titleOf = (a) => String(a.task).split(/\r?\n/)[0].replace(/\s+/g, ' ').trim().slice(0, 60) || a.id;

  /** 에이전트 브랜치를 기준 브랜치에 --no-ff 로 머지한다. 충돌하면 되돌리고(abort) 충돌 파일을 알려 준다. */
  function merge(a, { commit = false } = {}) {
    return serial(async () => {
      if (isRunning(a.id) || ['queued', 'starting', 'working', 'researching', 'thinking', 'waiting_approval'].includes(a.status)) {
        throw httpError(409, '실행 중이거나 대기 중인 작업은 머지할 수 없습니다. 끝난 뒤에 하세요.');
      }
      if (a.merged_at) throw httpError(409, '이미 머지된 작업입니다.');
      if (a.discarded_at) throw httpError(409, '폐기된 작업입니다.');
      if (!a.branch || !a.base_sha) throw httpError(409, '머지할 브랜치가 없습니다.');
      if (!(await branchExists(a))) throw httpError(409, `브랜치 ${a.branch} 가 없습니다.`);

      const wt = liveWorktree(a);
      await commitPending(a, { commit });

      const ahead = (await git(repoOf(a), ['rev-list', '--count', `${a.base_sha}..${a.branch}`])).stdout.trim();
      if (ahead === '0') throw httpError(409, '머지할 새 커밋이 없습니다. (에이전트가 파일을 바꾸지 않았습니다)');

      const cur = (await git(repoOf(a), ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      if (a.base_branch && a.base_branch !== 'HEAD' && cur !== a.base_branch) {
        throw httpError(409, `작업 저장소에서 지금 "${cur}" 브랜치가 체크아웃되어 있습니다. 이 작업은 "${a.base_branch}" 에서 시작했으니, 그 브랜치로 바꾼 뒤 다시 시도하세요.`);
      }
      const dirty = (await git(repoOf(a), ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
      if (dirty) throw httpError(409, '작업 저장소에 커밋되지 않은 변경이 있어 머지할 수 없습니다. 먼저 커밋하거나 stash 하세요.');

      try {
        await git(repoOf(a), ['merge', '--no-ff', '-m', `Merge ${a.branch}: ${titleOf(a)}`, a.branch]);
      } catch (e) {
        let files = [];
        try { files = (await git(repoOf(a), ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean); } catch { /* 무시 */ }
        try { await git(repoOf(a), ['merge', '--abort']); } catch { /* 이미 정리됨 */ }
        db.addEvent(a.id, 'merge-failed', null, `머지 실패${files.length ? ` — 충돌: ${files.join(', ')}` : ''}`, firstLine(e.stdout || e.stderr || e.message));
        broadcast('agent');
        throw httpError(409, files.length
          ? `충돌이 나서 머지를 취소했습니다(저장소는 원래대로). 충돌 파일: ${files.join(', ')}`
          : `머지에 실패해 취소했습니다: ${firstLine(e.stderr || e.stdout || e.message)}`);
      }

      const sha = (await git(repoOf(a), ['rev-parse', '--short', 'HEAD'])).stdout.trim();
      // 머지가 끝났으니 작업 폴더와 브랜치는 정리한다 (브랜치는 머지된 것만 지우는 -d)
      try { if (wt) await git(repoOf(a), ['worktree', 'remove', '--force', wt]); } catch { /* 남아도 무해 */ }
      try { await git(repoOf(a), ['branch', '-d', a.branch]); } catch { /* 남아도 무해 */ }
      db.updateAgent(a.id, { merged_at: Date.now(), merge_sha: sha, worktree: null });
      db.addEvent(a.id, 'merged', null, `머지됨 → ${cur} (${sha})`, null);
      // 이 작업이 "이어서 지시"로 만들어졌다면, 앞선 작업들의 커밋도 이미 함께 들어갔으므로 같이 마감한다
      for (let p = a.parent_id ? db.getAgent(a.parent_id) : null; p && !p.merged_at && !p.discarded_at; p = p.parent_id ? db.getAgent(p.parent_id) : null) {
        if (!TERMINAL.has(p.status)) break;
        try { const pw = liveWorktree(p); if (pw) await git(repoOf(p), ['worktree', 'remove', '--force', pw]); } catch { /* 남아도 무해 */ }
        try { if (p.branch) await git(repoOf(p), ['branch', '-d', p.branch]); } catch { /* 남아도 무해 */ }
        db.updateAgent(p.id, { merged_at: Date.now(), merge_sha: sha, worktree: null });
        db.addEvent(p.id, 'merged', null, `이어진 작업(${a.name})과 함께 머지됨 → ${cur} (${sha})`, null);
      }
      broadcast('agent');
      return { ok: true, sha, into: cur };
    });
  }

  /** 결과를 버린다: 작업 폴더와 브랜치를 삭제 (되돌릴 수 없음) */
  function discard(a) {
    return serial(async () => {
      if (isRunning(a.id) || ['queued', 'starting', 'working', 'researching', 'thinking', 'waiting_approval'].includes(a.status)) {
        throw httpError(409, '실행 중이거나 대기 중인 작업은 폐기할 수 없습니다. 먼저 중지하세요.');
      }
      if (a.merged_at) throw httpError(409, '이미 머지된 작업입니다.');
      const child = openChild(a);
      if (child) throw httpError(409, `이어진 작업「${child.name}」이 아직 남아 있어 폐기할 수 없습니다. 그 작업을 먼저 처리하세요.`);
      const wt = liveWorktree(a);
      if (wt) {
        if (path.dirname(path.resolve(wt)) !== path.resolve(worktreesDir)) throw httpError(400, '관리 대상 worktree 가 아닙니다.');
        try { await git(repoOf(a), ['worktree', 'remove', '--force', wt]); } catch (e) { throw httpError(500, `작업 폴더 삭제 실패: ${firstLine(e.stderr || e.message)}`); }
      }
      if (a.branch && a.branch.startsWith('agent/') && (await branchExists(a))) {
        try { await git(repoOf(a), ['branch', '-D', a.branch]); } catch (e) { throw httpError(500, `브랜치 삭제 실패: ${firstLine(e.stderr || e.message)}`); }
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
      return { branchExists: await branchExists(parent) };
    });
  }

  // ── 충돌 예상 경고 ──
  // 같은 저장소에서 아직 머지되지 않은 서로 다른 작업이 같은 파일을 건드리면, 나중에 머지할 때 충돌할 가능성이 높다.
  // 또한 작업을 시작한 뒤 기준 브랜치가 바뀌어(다른 작업이 머지됨) 같은 파일을 건드린 경우도 알려 준다.
  const nul = (s) => s.split('\0').filter(Boolean);
  async function changedFiles(a) {
    const wt = liveWorktree(a);
    const repo = repoOf(a);
    if (wt) {
      const tracked = nul((await git(wt, ['diff', '--name-only', '-z', a.base_sha])).stdout);
      const untracked = nul((await git(wt, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout);
      return new Set([...tracked, ...untracked]);
    }
    if (await branchExists(a)) return new Set(nul((await git(repo, ['diff', '--name-only', '-z', a.base_sha, a.branch])).stdout));
    return null;
  }
  const isAncestor = (x, y) => { for (let p = y.parent_id ? db.getAgent(y.parent_id) : null, n = 0; p && n < 20; p = p.parent_id ? db.getAgent(p.parent_id) : null, n++) if (p.id === x.id) return true; return false; };

  let overlapCache = { at: 0, key: '', value: {} };
  async function overlaps({ force = false } = {}) {
    const open = db.listAgents().filter((a) => a.base_sha && a.branch && !a.merged_at && !a.discarded_at && a.status !== 'queued' && (liveWorktree(a) || a.worktree == null));
    // 작업 목록/상태가 그대로이고 4초 안이면 이전 계산을 재사용한다 (SSE 갱신마다 git 을 돌리지 않기 위해)
    const key = JSON.stringify(open.map((a) => [a.id, a.status, a.updated_at, a.worktree ? 1 : 0]));
    if (!force && key === overlapCache.key && Date.now() - overlapCache.at < 4000) return overlapCache.value;
    const files = new Map();
    for (const a of open) {
      try { const f = await changedFiles(a); if (f && f.size) files.set(a.id, f); } catch { /* 이 작업만 건너뜀 */ }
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
    for (const [id, set] of files) {
      const a = db.getAgent(id);
      if (!a.base_branch || a.base_branch === 'HEAD') continue;
      try {
        const moved = nul((await git(repoOf(a), ['diff', '--name-only', '-z', a.base_sha, `refs/heads/${a.base_branch}`])).stdout);
        const common = moved.filter((f) => set.has(f));
        if (common.length) push(id, { with: null, name: `${a.base_branch} 브랜치(그 사이 다른 작업이 머지됨)`, files: common.slice(0, 6), count: common.length });
      } catch { /* 기준 브랜치를 못 찾으면 건너뜀 */ }
    }
    overlapCache = { at: Date.now(), key, value: out };
    return out;
  }

  const inval = (fn) => async (...args) => { try { return await fn(...args); } finally { overlapCache.at = 0; } }; // 머지/폐기 뒤에는 겹침 계산을 다시 한다
  return { changes, fileDiff, merge: inval(merge), discard: inval(discard), prepareContinue, isOpen, overlaps };
}
