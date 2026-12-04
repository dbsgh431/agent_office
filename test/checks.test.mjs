// 결과 확인: 검증 명령(verify)과 미리보기(dev) — 작업 폴더에서 오피스가 직접 실행한다.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../server/config.mjs';
import { startServer } from '../server/index.mjs';
import { engineBin } from './fake-engine.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-checks-'));
const repo = path.join(tmp, 'web'), plain = path.join(tmp, 'plain');
const logFile = path.join(tmp, 'calls.jsonl');
const cfgFile = path.join(tmp, 'office.config.json');
let app;
const gitIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, { method = 'GET', body } = {}) {
  const r = await fetch(app.url + p, { method, headers: { 'content-type': 'application/json', 'x-office-token': app.token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const agentOf = async (id) => (await api('/api/state')).data.agents.find((x) => x.id === id);
async function until(id, ok, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) { const a = await agentOf(id); if (a && ok(a)) return a; if (Date.now() > end) throw new Error(`시간 초과: ${what} (${JSON.stringify(a?.verify ?? a?.status)})`); await sleep(100); }
}
const portOpen = (port) => new Promise((resolve) => { const c = net.connect({ port, host: '127.0.0.1' }); c.once('connect', () => { c.destroy(); resolve(true); }); c.once('error', () => resolve(false)); });

function makeRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(dir, 'init', '-q', '-b', 'main'); gitIn(dir, 'config', 'user.email', 't@t'); gitIn(dir, 'config', 'user.name', 't');
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  gitIn(dir, 'add', '-A'); gitIn(dir, 'commit', '-q', '-m', 'init');
}

before(async () => {
  makeRepo(repo, {
    // 검증 스크립트: 작업 폴더에 BROKEN 파일이 있으면 실패
    'lint.mjs': "if (require('node:fs').existsSync('BROKEN')) { console.error('lint: BROKEN 이 있습니다'); process.exit(2); } console.log('lint ok');".replace("require('node:fs')", '(await import("node:fs"))'),
    'build.mjs': "console.log('build ok');",
    // 미리보기용 개발 서버: {port} 로 받은 포트에서 응답
    'dev.mjs': "import http from 'node:http'; const port = Number(process.argv[2] || process.env.PORT); http.createServer((q, s) => s.end('preview ' + process.cwd().split(/[\\\\/]/).pop())).listen(port, '127.0.0.1', () => console.log('listening ' + port));",
  });
  makeRepo(plain, { 'README.md': 'x\n' });
  fs.writeFileSync(cfgFile, JSON.stringify({
    projects: [
      { id: 'web', name: 'Web', repo, verify: ['node lint.mjs', 'node build.mjs'], dev: { command: 'node dev.mjs {port}' } },
      { id: 'plain', name: 'Plain', repo: plain },
    ],
    models: [{ id: 'cl', engine: 'claude' }],
  }));
  app = await startServer(loadConfig({ OFFICE_CONFIG: cfgFile, OFFICE_DATA: path.join(tmp, 'data'), PORT: '0', OFFICE_CLAUDE_BIN: engineBin(tmp, logFile, 'claude'), OFFICE_CODEX_BIN: engineBin(tmp, logFile, 'codex') }));
});
after(async () => { await app?.close(); await sleep(300); fs.rmSync(tmp, { recursive: true, force: true }); });

test('개발 작업이 끝나면 검증 명령이 자동으로 돌고, 실패하면 출력과 함께 남는다', async () => {
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', project: 'web', task: '검증 테스트' } })).data;
  const done = await until(a.id, (x) => x.verify && x.verify.status !== 'running', '자동 검증');
  assert.equal(done.verify.status, 'passed');
  assert.equal(done.verify.reason, 'auto');
  assert.deepEqual(done.verify.steps.map((s) => [s.cmd, s.status]), [['node lint.mjs', 'passed'], ['node build.mjs', 'passed']]);
  assert.match(done.verify.steps[0].tail, /lint ok/);
  assert.equal(done.can_verify, true);

  // 에이전트가 받은 지시에 같은 검증 명령이 들어 있다
  const call = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((c) => /검증 테스트/.test(c.input));
  assert.match(call.input, /## 결과 확인[\s\S]*`node lint\.mjs`[\s\S]*`node build\.mjs`[\s\S]*미리보기/);

  // 실패: 첫 명령이 실패하면 같은 저장소의 나머지는 건너뛴다
  fs.writeFileSync(path.join(done.worktree, 'BROKEN'), '');
  assert.equal((await api(`/api/agents/${a.id}/verify`, { method: 'POST', body: {} })).status, 200);
  const failed = await until(a.id, (x) => x.verify.status !== 'running' && x.verify.reason === 'manual', '수동 검증');
  assert.equal(failed.verify.status, 'failed');
  assert.deepEqual(failed.verify.steps.map((s) => s.status), ['failed', 'skipped']);
  assert.equal(failed.verify.steps[0].code, 2);
  assert.match(failed.verify.steps[0].tail, /BROKEN 이 있습니다/);
  const ev = (await api(`/api/events?agent=${a.id}`)).data.events.find((e) => e.kind === 'verify' && /실패/.test(e.summary));
  assert.match(ev.summary, /검증 실패: node lint\.mjs/);

  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('검증 명령이 없는 프로젝트는 자동 검증을 하지 않고, 수동 요청은 거부한다', async () => {
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', project: 'plain', task: '검증 없음' } })).data;
  const done = await until(a.id, (x) => x.status === 'done', '종료');
  await sleep(300);
  assert.equal((await agentOf(a.id)).verify, null);
  assert.equal(done.can_verify, false);
  const r = await api(`/api/agents/${a.id}/verify`, { method: 'POST', body: {} });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /verify/);
  assert.equal((await api(`/api/agents/${a.id}/preview`, { method: 'POST', body: {} })).status, 409);
  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
});

test('미리보기: 작업 폴더에서 개발 서버를 띄워 링크를 주고, 폐기하면 꺼진다', async () => {
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', project: 'web', task: '미리보기 테스트' } })).data;
  const done = await until(a.id, (x) => x.status === 'done' && x.verify?.status === 'passed', '종료');
  const r = await api(`/api/agents/${a.id}/preview`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ready = await until(a.id, (x) => x.previews?.[0]?.status === 'ready', '미리보기 준비');
  const p = ready.previews[0];
  assert.match(p.url, /^http:\/\/localhost:\d+\/$/);
  const body = await (await fetch(`http://127.0.0.1:${p.port}/`)).text();
  assert.equal(body, `preview ${path.basename(done.worktree)}`, '작업 폴더에서 실행된다');
  assert.equal((await api(`/api/agents/${a.id}/preview`, { method: 'POST', body: {} })).status, 409, '두 번 띄우지 않는다');

  await api(`/api/agents/${a.id}/discard`, { method: 'POST', body: {} });
  for (let i = 0; i < 50 && await portOpen(p.port); i++) await sleep(200);
  assert.equal(await portOpen(p.port), false, '폐기하면 개발 서버도 꺼진다');
  assert.deepEqual((await agentOf(a.id)).previews, []);
});

test('설정 검증: verify / dev 형식이 틀리면 시작 전에 거부한다', () => {
  const bad = (extra) => {
    const f = path.join(tmp, `bad-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify({ projects: [{ id: 'x', repo, ...extra }] }));
    return () => loadConfig({ OFFICE_CONFIG: f, OFFICE_DATA: path.join(tmp, 'd') });
  };
  assert.throws(bad({ verify: 'npm test' }), /verify/);
  assert.throws(bad({ verify: [''] }), /verify/);
  assert.throws(bad({ dev: { command: '' } }), /dev/);
  assert.throws(bad({ dev: { command: 'npm run dev', url: 'http://example.com/' } }), /dev\.url/);
  const ok = bad({ verify: ['npm run lint'], dev: 'npm run dev -- --port {port}' })();
  assert.deepEqual(ok.projects[0].repos[0].verify, ['npm run lint']);
  assert.equal(ok.projects[0].repos[0].dev.command, 'npm run dev -- --port {port}');
});
