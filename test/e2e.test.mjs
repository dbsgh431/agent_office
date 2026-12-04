import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.mjs';
import { startServer } from '../server/index.mjs';
import { fakeClaudeBin } from './fake-engine.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = fakeClaudeBin(fs.mkdtempSync(path.join(os.tmpdir(), 'office-fakebin-'))); // Windows 에서는 .cmd 로 감싼다
const HOOK = path.join(here, '..', 'hooks', 'office-hook.mjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-e2e-'));
const repo = path.join(tmp, 'repo');
let app;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, { method = 'GET', body, token = app.token } = {}) {
  const r = await fetch(app.url + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { 'x-office-token': token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`시간 초과: ${what}`);
    await sleep(50);
  }
}
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });

before(async () => {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo"}\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');

  process.env.SECRET_TEST_VAR = 'should-not-leak';
  const config = loadConfig({
    OFFICE_REPO: repo, OFFICE_DATA: path.join(tmp, 'data'), PORT: '0',
    OFFICE_CLAUDE_BIN: FAKE, OFFICE_APPROVAL_TIMEOUT_MS: '30000', OFFICE_MAX_AGENTS: '2', OFFICE_MAX_BUDGET_USD: '2',
  });
  app = await startServer(config);
});
after(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('보안: 토큰 없음/잘못된 Host/잘못된 Origin 은 거부', async () => {
  assert.equal((await api('/api/state', { token: null })).status, 401);
  assert.equal((await api('/api/state', { token: 'wrong' })).status, 401);
  const rawStatus = (headers) => new Promise((resolve, reject) => {
    const u = new URL(app.url);
    http.get({ host: u.hostname, port: u.port, path: '/api/state', headers: { 'x-office-token': app.token, ...headers } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(await rawStatus({ host: 'evil.example.com' }), 403);
  assert.equal(await rawStatus({ origin: 'http://evil.example.com' }), 403);
  assert.equal(await rawStatus({}), 200);
  const page = await fetch(app.url + '/');
  const html = await page.text();
  assert.ok(html.includes(app.token), '대시보드 HTML 에 토큰이 주입되어야 함');
});

test('전체 흐름: 투입 → 정책 allow/deny → 사람 승인/거부 → 완료 → 정리', async () => {
  const created = await api('/api/agents', { method: 'POST', body: { role: 'developer', task: '로그인 API에 실패 횟수 제한 추가' } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.id;
  assert.ok(fs.existsSync(created.data.worktree), 'worktree 가 만들어져야 함');
  assert.match(created.data.branch, /^agent\/dev-/);

  // 첫 번째 승인 요청: npm install left-pad
  const ap1 = await waitFor(async () => (await api('/api/state')).data.approvals[0], '첫 승인 요청');
  assert.match(ap1.summary, /npm install left-pad/);
  const mid = (await api('/api/state')).data.agents.find((a) => a.id === id);
  assert.equal(mid.status, 'waiting_approval');
  assert.equal((await api(`/api/approvals/${ap1.id}`, { method: 'POST', body: { decision: 'allow' } })).status, 200);

  // 두 번째 승인 요청: git push → 거부
  const ap2 = await waitFor(async () => (await api('/api/state')).data.approvals.find((a) => a.id !== ap1.id), '두 번째 승인 요청');
  assert.match(ap2.summary, /git push/);
  assert.equal((await api(`/api/approvals/${ap2.id}`, { method: 'POST', body: { decision: 'deny' } })).status, 200);
  // 이미 처리된 요청을 다시 처리하면 404
  assert.equal((await api(`/api/approvals/${ap2.id}`, { method: 'POST', body: { decision: 'allow' } })).status, 404);

  const done = await waitFor(async () => {
    const a = (await api('/api/state')).data.agents.find((x) => x.id === id);
    return ['done', 'failed'].includes(a.status) ? a : null;
  }, '에이전트 종료');
  assert.equal(done.status, 'done', done.result);
  assert.equal(done.exit_code, 0);
  assert.equal(done.cost_usd, 0.0123);
  assert.equal(done.turns, 3);

  const report = JSON.parse(done.result);
  assert.deepEqual(report.decisions, ['allow', 'deny', 'allow', 'deny', 'deny']);
  assert.equal(report.promptHasTask, true);
  assert.equal(report.promptHasRole, true);
  assert.equal(report.hasAgentId && report.hasOfficeUrl, true);
  assert.equal(report.leakedSecret, false, '내 셸의 다른 환경변수가 에이전트로 새면 안 됨');
  assert.equal(report.hasMaxBudget, true);
  assert.equal(report.powershellToolOff, true, 'PowerShell 도구는 꺼야 함(정책은 Bash 기준)');
  assert.match(report.hookCmd, /^node "[^"]+office-hook\.mjs"$/, '훅 명령은 PowerShell 에서도 실행되는 형태여야 함');
  const st = (await api('/api/state')).data;
  assert.equal(st.claude.ok, true);
  assert.match(st.claude.version, /fake/);

  const { events } = (await api(`/api/events?agent=${id}`)).data;
  const kinds = events.map((e) => e.kind);
  for (const k of ['start', 'allow', 'deny', 'ask', 'approved', 'rejected', 'result', 'exit']) assert.ok(kinds.includes(k), `이벤트 ${k} 누락: ${kinds}`);
  assert.ok(events.some((e) => e.kind === 'deny' && /재귀\/강제 삭제/.test(e.detail)));

  // worktree 정리: 폴더는 사라지고 브랜치는 남는다
  assert.equal((await api(`/api/agents/${id}/cleanup`, { method: 'POST', body: {} })).status, 200);
  assert.equal(fs.existsSync(created.data.worktree), false);
  assert.ok(git('branch', '--list', created.data.branch).includes(created.data.branch));
});

test('입력 검증: 잘못된 역할/빈 작업은 400', async () => {
  assert.equal((await api('/api/agents', { method: 'POST', body: { role: 'nope', task: 'x' } })).status, 400);
  assert.equal((await api('/api/agents', { method: 'POST', body: { role: 'developer', task: '   ' } })).status, 400);
});

test('동시 실행 한도가 가득 차면 작업은 대기열에 들어가고, worktree 는 아직 만들어지지 않는다', async () => {
  const cfg = loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: path.join(tmp, 'data4'), PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_MAX_AGENTS: '0' });
  const app4 = await startServer(cfg);
  try {
    const r = await fetch(app4.url + '/api/agents', { method: 'POST', headers: { 'content-type': 'application/json', 'x-office-token': app4.token }, body: JSON.stringify({ role: 'developer', task: 'x' }) });
    assert.equal(r.status, 201);
    const a = await r.json();
    assert.equal(a.status, 'queued');
    assert.equal(a.worktree, null);
    assert.equal(fs.existsSync(path.join(tmp, 'data4', 'worktrees')), false);
  } finally { await app4.close(); }
});

test('claude 가 설치되어 있지 않으면 시작 전에 안내 메시지와 함께 400, worktree 도 만들지 않는다', async () => {
  const cfg = loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: path.join(tmp, 'data2'), PORT: '0', OFFICE_CLAUDE_BIN: path.join(tmp, 'no-such-claude') });
  const app2 = await startServer(cfg);
  try {
    const hdr = { 'content-type': 'application/json', 'x-office-token': app2.token };
    await waitFor(async () => (await (await fetch(app2.url + '/api/state', { headers: hdr })).json()).claude, '시작 시 claude 점검');
    const state = await (await fetch(app2.url + '/api/state', { headers: hdr })).json();
    assert.equal(state.claude.ok, false);
    const r = await fetch(app2.url + '/api/agents', { method: 'POST', headers: hdr, body: JSON.stringify({ role: 'researcher', task: 'x' }) });
    assert.equal(r.status, 400);
    const msg = (await r.json()).error;
    assert.match(msg, /Claude Code\(claude\)를 실행할 수 없습니다/);
    assert.match(msg, /claude --version/);
    assert.equal(app2.db.listAgents().length, 0);
    assert.equal(fs.existsSync(path.join(tmp, 'data2', 'worktrees')), false);
  } finally { await app2.close(); }
});

test('claude 가 실행 도중 실패하면(종료 코드 1) 에이전트는 failed 이고 stderr 가 기록된다', async () => {
  const bad = path.join(tmp, 'bad-claude.mjs');
  fs.writeFileSync(bad, `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit(0); }
console.error("error: unknown option '--max-budget-usd'"); process.exit(1);
`);
  fs.chmodSync(bad, 0o755);
  // Windows 는 .mjs 를 직접 실행하지 못하므로 node 로 실행하는 .cmd 로 감싼다
  const badBin = process.platform === 'win32' ? path.join(tmp, 'bad-claude.cmd') : bad;
  if (badBin !== bad) fs.writeFileSync(badBin, `@node "${bad}" %*\r\n`);
  const cfg = loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: path.join(tmp, 'data5'), PORT: '0', OFFICE_CLAUDE_BIN: badBin });
  const app5 = await startServer(cfg);
  try {
    const hdr = { 'content-type': 'application/json', 'x-office-token': app5.token };
    const r = await fetch(app5.url + '/api/agents', { method: 'POST', headers: hdr, body: JSON.stringify({ role: 'researcher', task: 'x' }) });
    const a = await r.json();
    const failed = await waitFor(() => { const row = app5.db.getAgent(a.id); return row.status === 'failed' ? row : null; }, 'failed');
    assert.equal(failed.exit_code, 1);
    const exit = app5.db.listEvents({ agentId: a.id }).find((e) => e.kind === 'exit');
    assert.match(exit.detail, /unknown option '--max-budget-usd'/);
  } finally { await app5.close(); }
});

test('훅 스크립트는 서버에 연결할 수 없으면 PreToolUse 를 거부(fail-closed)한다', () => {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }),
    env: { ...process.env, OFFICE_URL: 'http://127.0.0.1:1', OFFICE_TOKEN: 't', AGENT_ID: 'x' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const r2 = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }),
    env: { PATH: process.env.PATH }, encoding: 'utf8',
  });
  assert.equal(JSON.parse(r2.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const r3 = spawnSync(process.execPath, [HOOK], { input: 'not json', env: process.env, encoding: 'utf8' });
  assert.equal(r3.status, 2);
});

test('서버 재시작: 시작 단계에서 끊긴 작업은 처음부터 다시, 자동 재개를 끄면 lost', async () => {
  const dir = path.join(tmp, 'data3');
  const cfg = loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: dir, PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_MAX_AGENTS: '0' });
  const s1 = await startServer(cfg);
  s1.db.insertAgent({ id: 'dev-zzz', name: 'z', role: 'developer', task: 't', status: 'working', branch: 'b', worktree: null });
  s1.db.raw.exec(`UPDATE agents SET status='working' WHERE id='dev-zzz'`);
  await s1.close();
  const s2 = await startServer(cfg);
  try {
    assert.equal(s2.recovered.restarted, 1);
    assert.equal(s2.db.getAgent('dev-zzz').status, 'queued');
    s2.db.raw.exec(`UPDATE agents SET status='working' WHERE id='dev-zzz'`);
  } finally { await s2.close(); }
  const s3 = await startServer(loadConfig({ OFFICE_REPO: repo, OFFICE_DATA: dir, PORT: '0', OFFICE_CLAUDE_BIN: FAKE, OFFICE_AUTO_RESUME: '0' }));
  try { assert.equal(s3.db.getAgent('dev-zzz').status, 'lost'); } finally { await s3.close(); }
});
