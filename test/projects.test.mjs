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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-proj-'));
const apiRepo = path.join(tmp, 'backend');
const webRepo = path.join(tmp, 'frontend');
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
const gitIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const agentOf = async (id) => (await api('/api/state')).data.agents.find((x) => x.id === id);
const finished = (id) => waitFor(async () => { const a = await agentOf(id); return a && !['queued', 'starting', 'working', 'researching', 'thinking', 'waiting_approval'].includes(a.status) ? a : null; }, `${id} 종료`);
const start = async (project, task, role = 'developer') => api('/api/agents', { method: 'POST', body: { role, task, project } });
const events = async (id) => (await api(`/api/events?agent=${id}`)).data.events;

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q', '-b', 'main'); gitIn(dir, 'config', 'user.email', 't@t'); gitIn(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'README.md'), `hello ${path.basename(dir)}\n`);
  gitIn(dir, 'add', '-A'); gitIn(dir, 'commit', '-q', '-m', 'init');
}

const cfgFile = path.join(tmp, 'office.config.json');
const baseCfg = () => ({
  projects: [
    { id: 'api', name: '백엔드', repo: apiRepo, promptHeader: '규칙: Spring Boot 컨벤션을 따른다.' },
    { id: 'web', name: '프론트', repo: webRepo, copy: ['.env', 'config/local.json'], setup: ['echo prepared > setup-ran.txt'], promptHeader: '규칙: Nuxt 4 컨벤션을 따른다.' },
    { id: 'bad', name: '실패', repo: webRepo, setup: ['exit 3'] },
    { id: 'slow', name: '느림', repo: webRepo, setup: ['sleep 30'] },
  ],
  templates: [{ name: '버그 수정', role: 'developer', project: 'api', task: '다음 버그를 고쳐 주세요:\n' }],
});

before(async () => {
  initRepo(apiRepo); initRepo(webRepo);
  fs.writeFileSync(path.join(webRepo, '.env'), 'SECRET=1\n');
  fs.mkdirSync(path.join(webRepo, 'config'));
  fs.writeFileSync(path.join(webRepo, 'config', 'local.json'), '{}\n');
  fs.writeFileSync(cfgFile, JSON.stringify(baseCfg()));
  app = await startServer(loadConfig({ OFFICE_CONFIG: cfgFile, OFFICE_DATA: path.join(tmp, 'data'), PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_MAX_AGENTS: '4' }));
});
after(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('설정 파일 검증: 위험하거나 잘못된 값은 시작 전에 거부한다', () => {
  const tryCfg = (mut) => {
    const c = baseCfg(); mut(c);
    const f = path.join(tmp, `bad-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify(c));
    return () => loadConfig({ OFFICE_CONFIG: f, OFFICE_DATA: path.join(tmp, 'd') });
  };
  assert.throws(tryCfg((c) => { c.projects[1].copy = ['../secret']; }), /\.\./);
  assert.throws(tryCfg((c) => { c.projects[1].copy = ['/etc/passwd']; }), /상대 경로/);
  assert.throws(tryCfg((c) => { c.projects[1].copy = ['C:\\x\\.env']; }), /상대 경로/);
  assert.throws(tryCfg((c) => { c.projects[1].copy = ['.git/config']; }), /\.git/);
  assert.throws(tryCfg((c) => { c.projects[1].id = 'api'; }), /중복/);
  assert.throws(tryCfg((c) => { c.projects[0].id = 'Bad Id'; }), /id/);
  assert.throws(tryCfg((c) => { c.templates[0].project = 'nope'; }), /알 수 없는 프로젝트/);
  assert.throws(tryCfg((c) => { c.templates[0].role = 'nope'; }), /알 수 없는 역할/);
  assert.throws(() => loadConfig({ OFFICE_CONFIG: path.join(tmp, 'missing.json') }), /찾을 수 없/);
});

test('저장소가 둘이면 프로젝트를 골라야 하고, 선택한 저장소에서만 작업·머지된다', async () => {
  const none = await start(undefined, 'MAKE_CHANGE');
  assert.equal(none.status, 400);
  assert.match(none.data.error, /저장소에서.*선택/);
  assert.equal((await start('nope', 'MAKE_CHANGE')).status, 400);

  const r = await start('api', 'MAKE_CHANGE 백엔드 작업');
  assert.equal(r.status, 201);
  const a = r.data;
  assert.equal(a.project, 'api');
  const done = await finished(a.id);
  assert.equal(done.status, 'done');
  assert.ok(gitIn(apiRepo, 'branch', '--list', `agent/${a.id}`).includes(a.id), '백엔드 저장소에 브랜치가 생김');
  assert.equal(gitIn(webRepo, 'branch', '--list', `agent/${a.id}`).trim(), '', '프론트 저장소에는 없음');

  const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: {} });
  assert.equal(m.status, 200);
  assert.ok(fs.existsSync(path.join(apiRepo, 'feature.txt')));
  assert.ok(!fs.existsSync(path.join(webRepo, 'feature.txt')));
  assert.equal(gitIn(apiRepo, 'branch', '--list', `agent/${a.id}`).trim(), '');
});

test('프로젝트 지침(promptHeader)이 프롬프트에 들어가고, 이어서 지시는 같은 저장소에서 한다', async () => {
  const a = (await start('api', 'DUMP_PROMPT')).data;
  await finished(a.id);
  const wt = a.worktree ?? (await agentOf(a.id)).worktree;
  const dumped = fs.readFileSync(path.join(wt, `prompt-${a.id}.txt`), 'utf8');
  assert.match(dumped, /## 프로젝트 지침 \(백엔드\)\n### [^\n]+\n규칙: Spring Boot 컨벤션을 따른다\./);
  assert.doesNotMatch(dumped, /Nuxt 4 컨벤션/);

  const c = await api(`/api/agents/${a.id}/continue`, { method: 'POST', body: { task: 'ADD_UNIQUE 이어서' } });
  assert.equal(c.status, 201);
  assert.equal(c.data.project, 'api');
  await finished(c.data.id);
  await api(`/api/agents/${c.data.id}/discard`, { method: 'POST', body: {} });
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('복사 파일과 준비 명령: 워크트리에 .env 가 복사되고, 커밋 대상에는 들어가지 않는다', async () => {
  const a = (await start('web', 'MAKE_CHANGE LEAVE_DIRTY 프론트 작업')).data;
  const done = await finished(a.id);
  assert.equal(done.status, 'done');
  const wt = (await agentOf(a.id)).worktree;
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'SECRET=1\n');
  assert.equal(fs.readFileSync(path.join(wt, 'config', 'local.json'), 'utf8'), '{}\n');
  assert.match(fs.readFileSync(path.join(wt, 'setup-ran.txt'), 'utf8'), /prepared/);

  const ch = (await api(`/api/agents/${a.id}/changes`)).data;
  const names = ch.files.map((f) => f.path);
  assert.ok(names.includes('feature.txt'));
  assert.ok(names.includes('notes.txt'));
  assert.ok(!names.includes('.env'), '.env 는 변경 목록에 나오면 안 됨');
  assert.ok(!names.includes('config/local.json'));
  // 자동 커밋(머지 시) 해도 .env 는 포함되지 않는다 — setup-ran.txt 는 준비 명령의 산출물이라 포함됨
  const m = await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: { commit: true } });
  assert.equal(m.status, 200, JSON.stringify(m.data));
  const tracked = gitIn(webRepo, 'ls-files').split('\n');
  assert.ok(!tracked.includes('.env'));
  assert.ok(!tracked.includes('config/local.json'));
  const ev = await events(a.id);
  assert.ok(ev.some((e) => e.kind === 'setup' && /파일 복사/.test(e.summary)));
  assert.ok(ev.some((e) => e.kind === 'setup' && /완료: echo prepared/.test(e.summary)));
});

test('준비 명령이 실패하면 claude 를 띄우지 않고 실패로 기록한다', async () => {
  const a = (await start('bad', 'MAKE_CHANGE')).data;
  const done = await finished(a.id);
  assert.equal(done.status, 'failed');
  const ev = await events(a.id);
  assert.ok(ev.some((e) => e.kind === 'exit' && /준비 실패.*exit 3/.test(e.summary)), JSON.stringify(ev.map((e) => e.summary)));
  assert.ok(!ev.some((e) => e.kind === 'result'), 'claude 는 실행되지 않아야 함');
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('준비 중인 작업도 중지할 수 있다 (오래 걸리는 명령이 끊긴다)', async () => {
  const a = (await start('slow', 'MAKE_CHANGE')).data;
  await waitFor(async () => /준비 중/.test((await agentOf(a.id))?.current ?? ''), '준비 단계 진입');
  const t0 = Date.now();
  const s = await api(`/api/agents/${a.id}/stop`, { method: 'POST' });
  assert.equal(s.status, 200);
  const done = await finished(a.id);
  assert.equal(done.status, 'stopped');
  assert.ok(Date.now() - t0 < 10000, '30초 명령이 끝나길 기다리지 않고 끊겨야 함');
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('충돌 예상 경고: 같은 저장소에서 같은 파일을 건드린 작업끼리, 그리고 기준 브랜치가 그 사이 바뀐 경우', async () => {
  const x = (await start('api', 'EDIT_README')).data;
  const y = (await start('api', 'EDIT_README')).data;
  const z = (await start('web', 'EDIT_README')).data; // 다른 저장소 → 겹침으로 보지 않는다
  await Promise.all([finished(x.id), finished(y.id), finished(z.id)]);

  let ov = (await api('/api/overlaps?force=1')).data.overlaps;
  assert.deepEqual(ov[x.id]?.map((o) => o.with), [y.id]);
  assert.deepEqual(ov[y.id]?.map((o) => o.with), [x.id]);
  assert.deepEqual(ov[x.id][0].files, ['README.md']);
  assert.equal(ov[z.id], undefined);

  // x 를 머지하면 y 는 "기준 브랜치가 바뀜" 경고만 남는다 (x 는 이미 마감)
  assert.equal((await api(`/api/agents/${x.id}/merge`, { method: 'POST', body: {} })).status, 200);
  ov = (await api('/api/overlaps?force=1')).data.overlaps;
  assert.equal(ov[x.id], undefined);
  assert.equal(ov[y.id].length, 1);
  assert.equal(ov[y.id][0].with, null);
  assert.match(ov[y.id][0].name, /main/);
  assert.deepEqual(ov[y.id][0].files, ['README.md']);
});

test('상태 응답에 프로젝트 목록과 템플릿이 들어 있고, 경로 외 비밀은 없다', async () => {
  const st = (await api('/api/state')).data;
  assert.deepEqual(st.projects.map((p) => p.id), ['api', 'web', 'bad', 'slow']);
  assert.equal(st.projects[1].setup, 1);
  assert.equal(st.projects[1].copy, 2);
  assert.equal(st.templates.length, 1);
  assert.equal(st.templates[0].project, 'api');
  assert.ok(!JSON.stringify(st.projects).includes('prepared'), '준비 명령 내용은 노출하지 않음');
});
