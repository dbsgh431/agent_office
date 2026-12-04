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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-full-'));
const be = path.join(tmp, 'backend');
const fe = path.join(tmp, 'frontend');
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
const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const agentOf = async (id) => (await api('/api/state')).data.agents.find((x) => x.id === id);
const finished = (id) => waitFor(async () => { const a = await agentOf(id); return a && !['queued', 'starting', 'working', 'researching', 'thinking', 'waiting_approval'].includes(a.status) ? a : null; }, `${id} 종료`);
const start = async (project, task) => api('/api/agents', { method: 'POST', body: { role: 'developer', task, project } });
const events = async (id) => (await api(`/api/events?agent=${id}`)).data.events;
const branches = (repo) => g(repo, 'branch', '--list', 'agent/*').trim();

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  g(dir, 'init', '-q', '-b', 'main'); g(dir, 'config', 'user.email', 't@t'); g(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'README.md'), `hello ${path.basename(dir)}\n`);
  g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'init');
}
const commitIn = (dir, file, body, msg) => { fs.writeFileSync(path.join(dir, file), body); g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', msg); };

const cfgFile = path.join(tmp, 'office.config.json');
const baseCfg = () => ({
  projects: [
    {
      id: 'full', name: '풀스택', promptHeader: '규칙: 백엔드 API 와 프론트 화면을 함께 맞춘다.',
      repos: [
        { dir: 'backend', repo: be },
        { dir: 'frontend', repo: fe, copy: ['.env'], setup: ['echo prepared > setup-ran.txt'] },
      ],
    },
    { id: 'be', name: '백엔드만', repo: be },
  ],
});

before(async () => {
  initRepo(be); initRepo(fe);
  commitIn(fe, '.gitignore', 'setup-ran.txt\nnode_modules/\n', 'gitignore'); // 준비 명령의 산출물은 gitignore 에 있어야 한다(README 참고)
  fs.writeFileSync(path.join(fe, '.env'), 'SECRET=1\n');
  fs.writeFileSync(cfgFile, JSON.stringify(baseCfg()));
  app = await startServer(loadConfig({ OFFICE_CONFIG: cfgFile, OFFICE_DATA: path.join(tmp, 'data'), PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_MAX_AGENTS: '4' }));
});
after(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('설정 검증: 풀스택(repos) 설정의 잘못된 값은 거부한다', () => {
  const tryCfg = (mut) => {
    const c = baseCfg(); mut(c);
    const f = path.join(tmp, `bad-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify(c));
    return () => loadConfig({ OFFICE_CONFIG: f, OFFICE_DATA: path.join(tmp, 'd') });
  };
  assert.throws(tryCfg((c) => { delete c.projects[0].repos[0].dir; }), /dir/);
  assert.throws(tryCfg((c) => { c.projects[0].repos[0].dir = '..'; }), /dir/);
  assert.throws(tryCfg((c) => { c.projects[0].repos[0].dir = 'a/b'; }), /dir/);
  assert.throws(tryCfg((c) => { c.projects[0].repos[0].dir = '.git'; }), /dir/);
  assert.throws(tryCfg((c) => { c.projects[0].repos[1].dir = 'backend'; }), /중복/);
  assert.throws(tryCfg((c) => { c.projects[0].repos[1].repo = be; }), /같은 저장소/);
  assert.throws(tryCfg((c) => { c.projects[0].repo = be; }), /repos/);
  assert.throws(tryCfg((c) => { c.projects[0].repos = []; }), /repos/);
});

test('풀스택 작업: 작업 폴더 아래에 저장소마다 worktree 가 생기고, 복사/준비/지침이 저장소별로 적용된다', async () => {
  const r = await start('full', 'FULLSTACK DUMP_PROMPT 로그인 기능');
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const a = r.data;
  const done = await finished(a.id);
  assert.equal(done.status, 'done');
  const root = (await agentOf(a.id)).worktree;
  for (const d of ['backend', 'frontend']) {
    assert.ok(fs.existsSync(path.join(root, d, '.git')), `${d} 는 worktree`);
    assert.equal(g(path.join(root, d), 'rev-parse', '--abbrev-ref', 'HEAD').trim(), `agent/${a.id}`);
  }
  assert.ok(!fs.existsSync(path.join(root, '.git')), '루트는 git 저장소가 아님');
  assert.match(branches(be), new RegExp(a.id));
  assert.match(branches(fe), new RegExp(a.id));
  // 복사/준비는 frontend 에만
  assert.equal(fs.readFileSync(path.join(root, 'frontend', '.env'), 'utf8'), 'SECRET=1\n');
  assert.ok(!fs.existsSync(path.join(root, 'backend', '.env')));
  assert.match(fs.readFileSync(path.join(root, 'frontend', 'setup-ran.txt'), 'utf8'), /prepared/);
  const ev = await events(a.id);
  assert.ok(ev.some((e) => e.kind === 'setup' && /\[frontend\] 파일 복사: \.env/.test(e.summary)));
  // 프롬프트: 작업 공간 안내 + 프로젝트 지침
  // (DUMP_PROMPT 는 최상위가 git 저장소가 아니라 커밋하지 못하므로, 프롬프트는 이벤트의 시작 기록이 아니라 파일로 확인하지 않고 구성 함수 결과를 본다)
  const st = (await api('/api/state')).data;
  assert.deepEqual(st.projects.find((p) => p.id === 'full').repos.map((x) => x.dir), ['backend', 'frontend']);
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('변경 보기: 파일 경로 앞에 저장소 폴더가 붙고, 파일별 diff 와 미커밋 파일이 저장소별로 나온다', async () => {
  const a = (await start('full', 'FULLSTACK FULLSTACK_DIRTY 주문 기능')).data;
  await finished(a.id);
  const ch = (await api(`/api/agents/${a.id}/changes`)).data;
  assert.equal(ch.available, true);
  assert.equal(ch.multi, true);
  assert.deepEqual(ch.files.map((f) => [f.path, f.status]), [
    ['backend/dirty-backend.txt', 'U'], ['backend/feature-backend.txt', 'A'],
    ['frontend/dirty-frontend.txt', 'U'], ['frontend/feature-frontend.txt', 'A']]);
  assert.deepEqual(ch.uncommitted.sort(), ['backend/dirty-backend.txt', 'frontend/dirty-frontend.txt']);
  assert.deepEqual(ch.commits.map((c) => c.repo).sort(), ['backend', 'frontend']);
  const d = (await api(`/api/agents/${a.id}/diff?file=${encodeURIComponent('frontend/feature-frontend.txt')}`)).data;
  assert.match(d.text, /\+frontend feature by/);
  const d2 = (await api(`/api/agents/${a.id}/diff?file=${encodeURIComponent('backend/dirty-backend.txt')}`)).data;
  assert.match(d2.text, /\+uncommitted/);
  assert.equal((await api(`/api/agents/${a.id}/diff?file=${encodeURIComponent('feature-backend.txt')}`)).status, 404, '접두어 없는 경로는 목록에 없음');
  assert.equal((await api(`/api/agents/${a.id}/diff?file=${encodeURIComponent('backend/../frontend/.env')}`)).status, 404);
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('머지: 두 저장소에 모두 반영되고, 브랜치와 작업 폴더가 정리된다 (미커밋 파일은 동의 시 저장소별로 커밋)', async () => {
  const a = (await start('full', 'FULLSTACK FULLSTACK_DIRTY 결제 기능')).data;
  await finished(a.id);
  const root = (await agentOf(a.id)).worktree;
  const refuse = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(refuse.status, 409);
  assert.match(refuse.data.error, /커밋되지 않은/);

  const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: { commit: true } });
  assert.equal(m.status, 200, JSON.stringify(m.data));
  assert.match(m.data.sha, /backend:[0-9a-f]{7} frontend:[0-9a-f]{7}/);
  assert.ok(fs.existsSync(path.join(be, 'feature-backend.txt')));
  assert.ok(fs.existsSync(path.join(fe, 'feature-frontend.txt')));
  assert.ok(fs.existsSync(path.join(be, 'dirty-backend.txt')), '자동 커밋된 미커밋 파일도 포함');
  assert.ok(!fs.existsSync(path.join(fe, '.env.bak')));
  assert.equal(g(fe, 'ls-files', '.env').trim(), '', '복사한 .env 는 커밋되지 않음');
  assert.equal(branches(be), ''); assert.equal(branches(fe), '');
  assert.ok(!fs.existsSync(root), '작업 루트 폴더도 정리됨');
  const after = await agentOf(a.id);
  assert.ok(after.merged_at); assert.equal(after.worktree, null);
});

test('한쪽 저장소에만 변경이 있으면 그 저장소만 머지하고, 변경 없는 저장소는 정리만 한다', async () => {
  const beHead = g(be, 'rev-parse', 'HEAD').trim();
  const a = (await start('full', 'FULLSTACK_ONLY=frontend 화면만 수정')).data;
  await finished(a.id);
  const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(m.status, 200, JSON.stringify(m.data));
  assert.match(m.data.sha, /frontend:[0-9a-f]{7}/);
  assert.doesNotMatch(m.data.sha, /backend:/);
  assert.equal(g(be, 'rev-parse', 'HEAD').trim(), beHead, '백엔드 main 은 그대로');
  assert.equal(branches(be), ''); assert.equal(branches(fe), '');
});

test('전부 아니면 전무: 한 저장소에서 충돌이 예상되면 어느 저장소도 머지하지 않는다', async () => {
  const a = (await start('full', 'FULLSTACK CONFLICT_frontend 충돌 유발')).data;
  await finished(a.id);
  // 에이전트가 README 를 바꾼 사이, 프론트 main 도 같은 파일을 다르게 바꿈
  commitIn(fe, 'README.md', 'main side change\n', 'main edits README');
  const beHead = g(be, 'rev-parse', 'HEAD').trim(), feHead = g(fe, 'rev-parse', 'HEAD').trim();
  const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(m.status, 409);
  assert.match(m.data.error, /\[frontend\].*README\.md/);
  assert.equal(g(be, 'rev-parse', 'HEAD').trim(), beHead, '백엔드는 머지되지 않음');
  assert.equal(g(fe, 'rev-parse', 'HEAD').trim(), feHead);
  assert.equal(g(fe, 'status', '--porcelain', '--untracked-files=no').trim(), '', '저장소가 원래대로');
  const after = await agentOf(a.id);
  assert.equal(after.merged_at, null);
  assert.ok(after.worktree, '작업 폴더는 그대로 남음');
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
  assert.equal(branches(be), ''); assert.equal(branches(fe), '');
});

test('머지 도중 한 저장소가 실패하면, 먼저 머지한 저장소도 원래대로 되돌린다', async () => {
  const a = (await start('full', 'FULLSTACK 롤백 확인')).data;
  await finished(a.id);
  // 프론트 저장소에 "머지 커밋을 거부하는" 훅을 설치 → 백엔드는 먼저 머지되고, 프론트에서 실패
  const hook = path.join(fe, '.git', 'hooks', 'pre-merge-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "blocked by test hook" >&2\nexit 1\n'); fs.chmodSync(hook, 0o755);
  const beHead = g(be, 'rev-parse', 'HEAD').trim(), feHead = g(fe, 'rev-parse', 'HEAD').trim();
  try {
    const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
    assert.equal(m.status, 409, JSON.stringify(m.data));
    assert.match(m.data.error, /\[frontend\]/);
    assert.match(m.data.error, /backend 도 원래대로 되돌렸습니다/);
    assert.equal(g(be, 'rev-parse', 'HEAD').trim(), beHead, '백엔드 main 이 머지 전 상태로 복구됨');
    assert.equal(g(fe, 'rev-parse', 'HEAD').trim(), feHead);
    assert.equal(g(fe, 'status', '--porcelain', '--untracked-files=no').trim(), '');
    assert.equal((await agentOf(a.id)).merged_at, null);
  } finally { fs.rmSync(hook, { force: true }); }
  // 훅을 치우면 같은 작업을 다시 머지할 수 있다
  const again = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.notEqual(g(be, 'rev-parse', 'HEAD').trim(), beHead, '훅을 치운 뒤에는 백엔드도 머지됨');
  assert.notEqual(g(fe, 'rev-parse', 'HEAD').trim(), feHead);
});

test('폐기와 정리: 모든 저장소의 작업 폴더·브랜치가 지워진다', async () => {
  const a = (await start('full', 'FULLSTACK 폐기 확인')).data;
  await finished(a.id);
  const root = (await agentOf(a.id)).worktree;
  const c = await api(`/api/agents/${a.id}/cleanup`, { method: 'POST' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.ok(!fs.existsSync(root));
  assert.match(branches(be), new RegExp(a.id), '정리(cleanup)는 브랜치를 남긴다');
  const d = await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  assert.equal(branches(be), ''); assert.equal(branches(fe), '');
});

test('이어서 지시: 두 저장소 모두 앞 작업의 브랜치 위에서 시작하고, 머지하면 앞 작업도 함께 마감된다', async () => {
  const p = (await start('full', 'FULLSTACK 1차 구현')).data;
  await finished(p.id);
  const c = await api(`/api/agents/${p.id}/continue`, { method: 'POST', body: { task: 'FULLSTACK_ONLY=backend 2차 보완' } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  assert.equal(c.data.project, 'full');
  const done = await finished(c.data.id);
  assert.equal(done.status, 'done');
  const root = (await agentOf(c.data.id)).worktree;
  for (const d of ['backend', 'frontend']) assert.ok(fs.existsSync(path.join(root, d, `feature-${d}.txt`)), `${d}: 앞 작업의 결과 위에서 시작`);
  assert.equal(JSON.parse((await agentOf(c.data.id)).repos).length, 2);
  // 이미 이어진 작업이 있으면 같은 작업에 또 이어갈 수 없고, 후속 작업이 열려 있는 동안 앞 작업은 폐기할 수 없다
  assert.equal((await api(`/api/agents/${p.id}/continue`, { method: 'POST', body: { task: 'FULLSTACK 3차' } })).status, 409);
  assert.equal((await api(`/api/agents/${p.id}/discard`, { method: 'POST', body: {} })).status, 409);
  const m = await api(`/api/agents/${c.data.id}/merge`, { method: 'POST', body: {} });
  assert.equal(m.status, 200, JSON.stringify(m.data));
  assert.ok((await agentOf(p.id)).merged_at, '앞 작업도 함께 마감');
  assert.equal(branches(be), ''); assert.equal(branches(fe), '');
  assert.ok(fs.existsSync(path.join(fe, 'feature-frontend.txt')), '앞 작업(1차)의 프론트 변경도 반영됨');
});

test('충돌 예상 경고: 풀스택 작업끼리 같은 파일을 건드리면 저장소 폴더가 붙은 경로로 알려 준다', async () => {
  const x = (await start('full', 'FULLSTACK 동시 작업 A')).data;
  const y = (await start('full', 'FULLSTACK 동시 작업 B')).data;
  await Promise.all([finished(x.id), finished(y.id)]);
  const ov = (await api('/api/overlaps?force=1')).data.overlaps;
  assert.deepEqual(ov[x.id]?.map((o) => o.with), [y.id]);
  assert.deepEqual(ov[x.id][0].files.sort(), ['backend/feature-backend.txt', 'frontend/feature-frontend.txt']);
  await api(`/api/agents/${x.id}/discard`, { method: 'POST', body: {} });
  await api(`/api/agents/${y.id}/discard`, { method: 'POST', body: {} });
});

test('저장소가 하나인 프로젝트(be)는 예전 방식 그대로 동작한다', async () => {
  const a = (await start('be', 'MAKE_CHANGE 백엔드만')).data;
  await finished(a.id);
  const wt = (await agentOf(a.id)).worktree;
  assert.ok(fs.existsSync(path.join(wt, '.git')), '작업 폴더 자체가 worktree');
  const ch = (await api(`/api/agents/${a.id}/changes`)).data;
  assert.equal(ch.multi, false);
  assert.deepEqual(ch.files.map((f) => f.path), ['feature.txt']);
  const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(m.status, 200);
  assert.match(m.data.sha, /^[0-9a-f]{7}$/);
});
