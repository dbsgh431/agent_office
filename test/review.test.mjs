import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.mjs';
import { startServer } from '../server/index.mjs';
import { fakeClaudeBin } from './fake-engine.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = fakeClaudeBin(fs.mkdtempSync(path.join(os.tmpdir(), 'office-fakebin-'))); // Windows 에서는 .cmd 로 감싼다

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-review-'));
const repo = path.join(tmp, 'repo');
let app;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, { method = 'GET', body } = {}) {
  const r = await fetch(app.url + p, { method, headers: { 'content-type': 'application/json', 'x-office-token': app.token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`시간 초과: ${what}`); await sleep(50); }
}
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
const start = async (task, role = 'developer') => (await api('/api/agents', { method: 'POST', body: { role, task } })).data;
const finished = (id) => waitFor(async () => { const a = (await api('/api/state')).data.agents.find((x) => x.id === id); return a && !['queued', 'starting', 'working', 'researching', 'thinking', 'waiting_approval'].includes(a.status) ? a : null; }, `${id} 종료`);

before(async () => {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  // Windows 의 Git 은 기본으로 core.autocrlf=true 라 체크아웃한 파일이 CRLF 가 된다. 파일 내용을 그대로 비교하려고 끈다
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  app = await startServer(loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: path.join(tmp, 'data'), PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_MAX_AGENTS: '2' }));
});
after(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('끝난 작업의 변경 목록·커밋·diff 를 조회할 수 있고, 목록에 없는 파일은 거부한다', async () => {
  const a = await start('MAKE_CHANGE LEAVE_DIRTY');
  assert.equal(a.base_branch, 'main');
  assert.match(a.base_sha, /^[0-9a-f]{40}$/);
  const done = await finished(a.id);
  assert.equal(done.status, 'done');

  const ch = (await api(`/api/agents/${a.id}/changes`)).data;
  assert.equal(ch.available, true);
  assert.deepEqual(ch.files.map((f) => [f.path, f.status]).sort(), [['feature.txt', 'A'], ['notes.txt', 'U']]);
  assert.equal(ch.commits.length, 1);
  assert.equal(ch.commits[0].subject, 'add feature.txt');
  assert.deepEqual(ch.uncommitted, ['notes.txt']);
  assert.equal(ch.totals.files, 2);

  const d1 = (await api(`/api/agents/${a.id}/diff?file=feature.txt`)).data;
  assert.match(d1.text, /\+hello from agent/);
  const d2 = (await api(`/api/agents/${a.id}/diff?file=notes.txt`)).data;
  assert.match(d2.text, /\+not committed/);
  assert.equal((await api(`/api/agents/${a.id}/diff?file=${encodeURIComponent('../../etc/passwd')}`)).status, 404);
  assert.equal((await api(`/api/agents/${a.id}/diff?file=${encodeURIComponent('--output=x')}`)).status, 404);
  assert.equal((await api(`/api/agents/${a.id}/diff`)).status, 400);
});

test('커밋 안 된 변경이 있으면 commit:true 없이는 머지를 거부하고, 확인하면 커밋 후 머지한다(작업 폴더·브랜치 정리)', async () => {
  const a = (await api('/api/state')).data.agents.find((x) => x.task === 'MAKE_CHANGE LEAVE_DIRTY');
  const r1 = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(r1.status, 409);
  assert.match(r1.data.error, /커밋되지 않은 변경/);
  assert.equal(fs.existsSync(path.join(repo, 'feature.txt')), false);

  const r2 = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: { commit: true } });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.equal(r2.data.into, 'main');
  assert.ok(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8').startsWith('hello from agent\nsecond line\n'));
  assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'not committed\n');
  assert.match(git('log', '--format=%s', '-1'), /^Merge agent\/.+: MAKE_CHANGE LEAVE_DIRTY/);
  assert.equal(git('branch', '--list', a.branch).trim(), '');
  const after = (await api('/api/state')).data.agents.find((x) => x.id === a.id);
  assert.ok(after.merged_at && after.merge_sha && after.worktree === null);
  assert.equal(fs.existsSync(a.worktree), false);
  assert.equal((await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} })).status, 409); // 두 번 머지 불가
});

test('충돌하면 머지를 취소(abort)하고 저장소를 원래대로 둔다', async () => {
  const a = await start('EDIT_README');
  await finished(a.id);
  fs.writeFileSync(path.join(repo, 'README.md'), 'changed on main\n');
  git('commit', '-q', '-am', 'main edit');
  const head = git('rev-parse', 'HEAD').trim();
  const r = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /충돌/);
  assert.match(r.data.error, /README\.md/);
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
  assert.equal(git('status', '--porcelain', '--untracked-files=no').trim(), '');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false);
  // 브랜치와 작업 폴더는 그대로 남아 있어야 사람이 다시 처리할 수 있다
  assert.notEqual(git('branch', '--list', a.branch).trim(), '');
});

test('기준 브랜치가 아닌 곳에 체크아웃돼 있으면 머지를 거부한다', async () => {
  const a = (await api('/api/state')).data.agents.find((x) => x.task === 'EDIT_README');
  git('checkout', '-q', '-b', 'other');
  try {
    const r = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /main/);
    assert.match(r.data.error, /other/);
  } finally { git('checkout', '-q', 'main'); }
});

test('저장소에 미커밋 변경이 있으면 머지를 거부한다', async () => {
  const a = await start('MAKE_CHANGE');
  await finished(a.id);
  fs.appendFileSync(path.join(repo, 'README.md'), 'dirty\n');
  try {
    const r = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /커밋되지 않은 변경/);
  } finally { git('checkout', '--', 'README.md'); }
});

test('폐기하면 작업 폴더와 브랜치가 사라지고, 폐기된 작업은 머지할 수 없다', async () => {
  const a = (await api('/api/state')).data.agents.find((x) => x.task === 'MAKE_CHANGE');
  assert.equal((await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} })).status, 200);
  assert.equal(fs.existsSync(a.worktree), false);
  assert.equal(git('branch', '--list', a.branch).trim(), '');
  assert.equal((await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} })).status, 409);
  const ch = (await api(`/api/agents/${a.id}/changes`)).data;
  assert.equal(ch.available, false);
});

test('대기열: 한도(2)를 넘긴 작업은 queued 로 기다리다가 자리가 나면 자동으로 시작된다', async () => {
  const s1 = await start('SLOW_TASK=1500 MAKE_CHANGE');
  const s2 = await start('SLOW_TASK=1500 MAKE_CHANGE');
  const q = await start('MAKE_CHANGE');
  assert.equal(q.status, 'queued');
  assert.equal(q.worktree, null);
  const snap = (await api('/api/state')).data.agents;
  assert.equal(snap.filter((x) => x.status === 'queued').length, 1);
  await finished(s1.id); await finished(s2.id);
  const done = await finished(q.id);
  assert.equal(done.status, 'done');
  assert.ok(done.started_at >= (await finished(s1.id)).started_at);
});

test('대기 중인 작업은 취소할 수 있고, 취소하면 시작되지 않는다', async () => {
  const s1 = await start('SLOW_TASK=1500 MAKE_CHANGE');
  const s2 = await start('SLOW_TASK=1500 MAKE_CHANGE');
  const q = await start('MAKE_CHANGE');
  assert.equal(q.status, 'queued');
  assert.equal((await api(`/api/agents/${q.id}/stop`, { method: 'POST', body: {} })).status, 200);
  await finished(s1.id); await finished(s2.id);
  await sleep(300);
  const cur = (await api('/api/state')).data.agents.find((x) => x.id === q.id);
  assert.equal(cur.status, 'stopped');
  assert.equal(cur.worktree, null);
});

test('서버가 재시작되어도 대기열에 있던 작업은 대기열에 남는다', async () => {
  const dir = path.join(tmp, 'data-restart');
  const cfg = loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: dir, PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_MAX_AGENTS: '0' });
  const s1 = await startServer(cfg);
  const r = await fetch(s1.url + '/api/agents', { method: 'POST', headers: { 'content-type': 'application/json', 'x-office-token': s1.token }, body: JSON.stringify({ role: 'developer', task: 'x' }) });
  const q = await r.json();
  assert.equal(q.status, 'queued');
  await s1.close();
  const s2 = await startServer(cfg);
  try { assert.equal(s2.db.getAgent(q.id).status, 'queued'); assert.equal(s2.recovered.requeued, 1); } finally { await s2.close(); }
});

// ───────── 이어서 지시 ─────────
const cont = (id, body) => api(`/api/agents/${id}/continue`, { method: 'POST', body });
const agentOf = async (id) => (await api('/api/state')).data.agents.find((x) => x.id === id);

test('이어서 지시: 미커밋이 있으면 확인(commit:true) 후 부모 브랜치 위에서 시작하고, 앞 작업 기록이 참고 자료로 전달된다', async () => {
  const parent = await start('ADD_UNIQUE DIRTY_UNIQUE 부모 작업');
  await finished(parent.id);

  const r0 = await cont(parent.id, { task: 'DUMP_PROMPT 이어서 할 일' });
  assert.equal(r0.status, 409);
  assert.match(r0.data.error, /커밋되지 않은 변경/);

  const r1 = await cont(parent.id, { task: 'DUMP_PROMPT 이어서 할 일', commit: true });
  assert.equal(r1.status, 201, JSON.stringify(r1.data));
  const child = r1.data;
  assert.equal(child.parent_id, parent.id);
  assert.equal(child.role, 'developer'); // role 생략 시 부모의 역할
  assert.equal(child.base_branch, 'main');
  assert.match(child.name, /이어서/);
  const done = await finished(child.id);
  assert.equal(done.status, 'done');

  // 자식의 작업 폴더에는 부모의 커밋 + (자동 커밋된) 미커밋 파일이 이미 들어 있다
  assert.ok(fs.existsSync(path.join(child.worktree, `unique-${parent.id}.txt`)));
  assert.ok(fs.existsSync(path.join(child.worktree, `dirty-${parent.id}.txt`)));
  // 자식이 받은 프롬프트: 앞 작업의 지시가 "참고 자료"로, 이번 작업은 따로
  const seen = fs.readFileSync(path.join(child.worktree, `prompt-${child.id}.txt`), 'utf8');
  assert.match(seen, /이전 작업 기록 \(참고용\)/);
  assert.match(seen, /지시: ADD_UNIQUE DIRTY_UNIQUE 부모 작업/);
  assert.match(seen, /이번 작업\nDUMP_PROMPT 이어서 할 일/);
  // 검토 화면에는 "이어서 한 부분"만 보인다
  const ch = (await api(`/api/agents/${child.id}/changes`)).data;
  assert.deepEqual(ch.files.map((f) => f.path), [`prompt-${child.id}.txt`]);

  // 이어진 작업이 남아 있는 동안: 부모 폐기 불가, 같은 부모에 또 이어서 지시 불가
  const d = await api(`/api/agents/${parent.id}/discard`, { method: 'POST', body: {} });
  assert.equal(d.status, 409); assert.match(d.data.error, /이어진 작업/);
  const again = await cont(parent.id, { task: 'x', commit: true });
  assert.equal(again.status, 409); assert.match(again.data.error, /이미 이어진 작업/);

  // 자식을 머지하면 부모의 내용도 함께 들어가고, 부모도 마감된다(작업 폴더·브랜치 정리)
  const m = await api(`/api/agents/${child.id}/merge`, { method: 'POST', body: {} });
  assert.equal(m.status, 200, JSON.stringify(m.data));
  for (const f of [`unique-${parent.id}.txt`, `dirty-${parent.id}.txt`, `prompt-${child.id}.txt`]) assert.ok(fs.existsSync(path.join(repo, f)), f);
  const p2 = await agentOf(parent.id);
  assert.ok(p2.merged_at); assert.equal(p2.worktree, null);
  assert.equal(git('branch', '--list', parent.branch).trim(), '');
  assert.equal(git('branch', '--list', child.branch).trim(), '');
});

test('이어서 지시: 부모가 이미 머지됐으면(브랜치 없음) 현재 HEAD 에서 시작해도 앞 작업 내용이 들어 있다', async () => {
  const parent = await start('ADD_UNIQUE 머지된 부모');
  await finished(parent.id);
  assert.equal((await api(`/api/agents/${parent.id}/merge`, { method: 'POST', body: {} })).status, 200);
  const r = await cont(parent.id, { task: 'DUMP_PROMPT 머지 뒤에 이어서' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await finished(r.data.id);
  assert.ok(fs.existsSync(path.join(r.data.worktree, `unique-${parent.id}.txt`)));
  const ch = (await api(`/api/agents/${r.data.id}/changes`)).data;
  assert.deepEqual(ch.files.map((f) => f.path), [`prompt-${r.data.id}.txt`]);
});

test('이어서 지시: 역할을 바꿀 수 있고(리뷰어), 실행 중/폐기된 작업, 없는 작업에는 거부한다', async () => {
  const slow = await start('SLOW_TASK=1500 ADD_UNIQUE');
  const bad = await cont(slow.id, { task: 'x' });
  assert.equal(bad.status, 409); assert.match(bad.data.error, /끝난 작업/);
  await finished(slow.id);
  const rv = await cont(slow.id, { role: 'reviewer', task: 'DUMP_PROMPT 리뷰해줘', name: '리뷰어 1' });
  assert.equal(rv.status, 201, JSON.stringify(rv.data));
  assert.equal(rv.data.role, 'reviewer'); assert.equal(rv.data.name, '리뷰어 1');
  await finished(rv.data.id);

  const d = await start('ADD_UNIQUE 폐기될 작업');
  await finished(d.id);
  assert.equal((await api(`/api/agents/${d.id}/discard`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await cont(d.id, { task: 'x' })).status, 409);
  assert.equal((await cont('dev-nope', { task: 'x' })).status, 404);
  assert.equal((await cont(slow.id, { role: 'nope', task: 'x' })).status, 400);
});

// ───────── 작업 폴더 열기 ─────────
test('폴더 열기: 서버가 아는 작업 폴더만 열고, 정리된 작업/알 수 없는 대상은 거부한다', async () => {
  const dir = path.join(tmp, 'data-open');
  const s = await startServer(loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: dir, PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_OPEN_DRY_RUN: '1' }));
  const call = async (p, body) => { const r = await fetch(s.url + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-office-token': s.token }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  try {
    const a = (await call('/api/agents', { role: 'developer', task: 'ADD_UNIQUE 폴더 열기' })).data;
    await waitFor(async () => s.db.getAgent(a.id).status === 'done', '종료');
    const ex = await call(`/api/agents/${a.id}/open`, { target: 'explorer' });
    assert.equal(ex.status, 200);
    assert.equal(ex.data.dryRun, true);
    assert.ok(ex.data.args.includes(path.resolve(a.worktree))); // 요청에 경로를 실어 보내지 않았는데도 서버가 기록한 폴더를 연다
    assert.equal((await call(`/api/agents/${a.id}/open`, { target: 'bash -c evil' })).status, 400);
    assert.equal((await call(`/api/agents/${a.id}/open`, { target: 'explorer', path: '/etc' })).data.args[0], path.resolve(a.worktree)); // 다른 필드는 무시
    assert.equal((await call('/api/agents/dev-nope/open', { target: 'explorer' })).status, 404);
    s.db.updateAgent(a.id, { worktree: null });
    assert.equal((await call(`/api/agents/${a.id}/open`, { target: 'explorer' })).status, 409);
    // 관리 폴더 밖 경로가 DB 에 들어 있어도(오염) 열지 않는다
    s.db.updateAgent(a.id, { worktree: os.tmpdir() });
    assert.equal((await call(`/api/agents/${a.id}/open`, { target: 'explorer' })).status, 400);
  } finally { await s.close(); }
});
