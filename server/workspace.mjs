// 작업(에이전트)이 다루는 저장소 목록과 그 작업 폴더 위치를 계산한다.
// - 저장소가 하나인 프로젝트: 작업 폴더(루트) 자체가 그 저장소의 worktree (dir 은 빈 문자열)
// - 저장소가 여럿인 프로젝트(풀스택): 작업 폴더(루트) 아래에 저장소마다 하위 폴더(dir)로 worktree 를 만든다.
//   에이전트(claude)는 루트에서 실행되므로 `backend/...`, `frontend/...` 를 함께 보고 고칠 수 있다.
import fs from 'node:fs';
import path from 'node:path';

export function parseRepos(json) {
  try { const v = JSON.parse(json ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

/** 이 작업에 실제로 참여한(기준 커밋이 기록된) 저장소들. wt 는 작업 폴더가 아직 있을 때만 값이 있다 */
export function targetsOf(project, a) {
  const saved = parseRepos(a.repos);
  const root = a.worktree || null;
  return project.repos.map((r, i) => {
    const s = saved.find((x) => x.dir === r.dir) ?? (i === 0 && !saved.length ? { base_sha: a.base_sha, base_branch: a.base_branch } : {});
    const wtPath = root ? (r.dir ? path.join(root, r.dir) : root) : null;
    return {
      dir: r.dir, name: r.dir || project.name, repo: r.repo, setup: r.setup, copy: r.copy,
      wt: wtPath && fs.existsSync(wtPath) ? wtPath : null,
      base_sha: s.base_sha ?? null, base_branch: s.base_branch ?? null,
    };
  }).filter((t) => t.base_sha);
}

/** 화면/로그에 보이는 경로: 여러 저장소면 `backend/src/...` 처럼 저장소 폴더를 앞에 붙인다 */
export const shown = (t, p) => (t.dir ? `${t.dir}/${p}` : p);
