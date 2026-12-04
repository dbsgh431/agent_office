// 추가 지시: 끝난 작업에 같은 작업 폴더·브랜치·대화(세션)로 이어서 지시한다.
// 가짜 claude / codex 는 받은 인자와 stdin 을 기록하고 세션 id 를 낸다.
// (Windows 에서는 .mjs 를 직접 실행할 수 없으므로 .cmd 로 감싼다)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../server/config.mjs';
import { startServer } from '../server/index.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-follow-'));
const repo = path.join(tmp, 'repo');
const logFile = path.join(tmp, 'calls.jsonl');
let app;

const FAKE_SRC = `
import fs from 'node:fs';
const kind = process.argv[2]; const args = process.argv.slice(3);
if (args[0] === '--version') { console.log(kind + ' fake'); process.exit(0); }
// claude 는 stream-json 입력(한 줄에 메시지 하나, 결과가 나올 때까지 입력이 열려 있음), codex 는 stdin 끝까지
const streaming = args.includes('--input-format');
let input = '', buf = '', msgs = [];
const textOf = (l) => { try { return JSON.parse(l).message.content; } catch { return l; } };
process.stdin.on('data', (d) => {
  if (!streaming) { input += d; return; }
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = textOf(buf.slice(0, i)); buf = buf.slice(i + 1); msgs.push(m);
    console.log(JSON.stringify({ type: 'user', message: { role: 'user', content: m } })); // --replay-user-messages
    if (msgs.length === 1) { input = m; if (!/WAIT_MSG/.test(m)) run(); else setTimeout(() => { if (msgs.length === 1) run(); }, 4000); }
    else { input = msgs.join('\\n---\\n'); run(); }
  }
});
process.stdin.on('end', () => { if (!streaming) run(); else process.exit(0); });
let ran = false;
function run() {
  if (ran) return; ran = true;
  if (!streaming && /WAIT_MSG/.test(input)) setTimeout(go, 3000); else go(); // codex: 실행 중인 척 잠시 머문다
}
function go() {
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ kind, args, cwd: process.cwd(), input }) + '\\n');
  const n = fs.readdirSync('.').filter((f) => f.startsWith('note')).length + 1;
  fs.writeFileSync('note' + n + '.txt', 'run ' + n + '\\n');
  const out = (o) => console.log(JSON.stringify(o));
  if (kind === 'claude') {
    out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
    out({ type: 'result', subtype: 'success', total_cost_usd: 0.1, num_turns: 2, result: 'answer ' + n });
  } else {
    out({ type: 'thread.started', thread_id: 'th-1' });
    out({ type: 'item.completed', item: { type: 'agent_message', text: 'codex answer ' + n } });
    out({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  }
}`;

function engineBin(kind) {
  const script = path.join(tmp, 'fake-engine.mjs');
  fs.writeFileSync(script, FAKE_SRC);
  if (process.platform === 'win32') {
    const cmd = path.join(tmp, `${kind}.cmd`);
    fs.writeFileSync(cmd, `@node "${script}" ${kind} %*\r\n`);
    return cmd;
  }
  const sh = path.join(tmp, kind);
  fs.writeFileSync(sh, `#!/bin/sh\nexec node "${script}" ${kind} "$@"\n`);
  fs.chmodSync(sh, 0o755);
  return sh;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, { method = 'GET', body } = {}) {
  const r = await fetch(app.url + p, { method, headers: { 'content-type': 'application/json', 'x-office-token': app.token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const agentOf = async (id) => (await api('/api/state')).data.agents.find((x) => x.id === id);
async function finished(id) {
  for (let i = 0; i < 200; i++) {
    const a = await agentOf(id);
    if (a && ['done', 'failed', 'stopped', 'lost'].includes(a.status)) return a;
    await sleep(50);
  }
  throw new Error(`${id} 가 끝나지 않음`);
}
const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const gitIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

before(async () => {
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-q', '-b', 'main'); gitIn(repo, 'config', 'user.email', 't@t'); gitIn(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  gitIn(repo, 'add', '-A'); gitIn(repo, 'commit', '-q', '-m', 'init');
  const cfg = path.join(tmp, 'office.config.json');
  fs.writeFileSync(cfg, JSON.stringify({
    projects: [{ id: 'p', name: 'P', repo }],
    models: [{ id: 'cl', engine: 'claude', model: 'sonnet' }, { id: 'cx', engine: 'codex' }],
  }));
  app = await startServer(loadConfig({
    OFFICE_CONFIG: cfg, OFFICE_DATA: path.join(tmp, 'data'), PORT: '0',
    OFFICE_CLAUDE_BIN: engineBin('claude'), OFFICE_CODEX_BIN: engineBin('codex'),
  }));
});
after(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

for (const [model, engine, resumeArgs] of [['cl', 'claude', ['--resume', 'sess-1']], ['cx', 'codex', ['resume', 'th-1']]]) {
  test(`추가 지시는 같은 작업 폴더에서 같은 세션을 이어간다 (${engine})`, async () => {
    const before = calls().length;
    const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', model, task: '첫 작업' } })).data;
    const first = await finished(a.id);
    assert.equal(first.status, 'done');
    assert.equal(first.has_session, true);

    const r = await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '버튼 색을 바꿔 주세요' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const second = await finished(a.id);
    assert.equal(second.status, 'done');
    assert.equal(second.worktree, first.worktree); // 새 작업 폴더를 만들지 않는다
    assert.equal(second.branch, first.branch);

    const [c1, c2] = calls().slice(before);
    assert.equal(c1.kind, engine);
    assert.equal(c1.cwd, c2.cwd);
    for (const x of resumeArgs) assert.ok(!c1.args.includes(x), '첫 실행은 이어가지 않는다');
    const at = c2.args.indexOf(resumeArgs[0]);
    assert.ok(at >= 0 && c2.args[at + 1] === resumeArgs[1], `이어가기 인자: ${c2.args.join(' ')}`);
    if (engine === 'claude') assert.ok(!c2.args.includes('--no-session-persistence'));
    assert.match(c2.input, /## 추가 지시[\s\S]*버튼 색을 바꿔 주세요/);
    assert.doesNotMatch(c2.input, /당신은/); // 같은 대화이므로 역할 지시를 다시 보내지 않는다

    if (engine === 'claude') { // 비용·턴은 실행마다 누적
      assert.equal(second.turns, 4);
      assert.ok(Math.abs(second.cost_usd - 0.2) < 1e-9);
    }
    assert.match(second.result, /2/); // 최종 응답은 마지막 실행의 것
    const kinds = (await api(`/api/events?agent=${a.id}`)).data.events.map((e) => e.kind);
    assert.ok(kinds.includes('message'));
  });
}

test('추가 지시를 받을 수 없는 경우', async () => {
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', model: 'cl', task: '작업' } })).data;
  await finished(a.id);
  assert.equal((await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '' } })).status, 400);
  assert.equal((await api('/api/agents/nope-000/message', { method: 'POST', body: { text: 'x' } })).status, 404);
  // 머지한 뒤에는 같은 자리에서 이어갈 수 없다
  assert.equal((await api(`/api/agents/${a.id}/merge`, { method: 'POST', body: { commit: true } })).status, 200);
  const r = await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '또' } });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /머지/);
});

test('대화 기록이 없는 작업은 지금까지의 지시·응답을 참고 자료로 넘겨 같은 폴더에서 이어간다', async () => {
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', model: 'cl', task: '예전 작업' } })).data;
  await finished(a.id);
  app.db.updateAgent(a.id, { session_id: null }); // 세션을 남기지 않던 예전 버전의 작업
  const before = calls().length;
  assert.equal((await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '이어서 테스트도' } })).status, 200);
  await finished(a.id);
  const [c] = calls().slice(before);
  assert.ok(!c.args.includes('--resume'));
  assert.match(c.input, /당신은/); // 역할 지시부터 다시
  assert.match(c.input, /## 지금까지의 작업[\s\S]*예전 작업[\s\S]*최종 응답:\nanswer \d[\s\S]*## 추가 지시[\s\S]*이어서 테스트도/);
});

async function waitRunning(id) {
  for (let i = 0; i < 200; i++) {
    const a = await agentOf(id);
    if (a && ['thinking', 'working', 'researching'].includes(a.status)) return a;
    await sleep(25);
  }
  throw new Error(`${id} 가 시작되지 않음`);
}

test('실행 중인 Claude 에는 메시지를 바로 전달한다 (같은 프로세스, 새로 띄우지 않음)', async () => {
  const before = calls().length;
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', model: 'cl', task: 'WAIT_MSG 오래 걸리는 작업' } })).data;
  await waitRunning(a.id);
  const r = await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '방향을 바꿔서 로그인 화면부터' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.delivery, 'live');
  const done = await finished(a.id);
  assert.equal(done.status, 'done');
  const mine = calls().slice(before);
  assert.equal(mine.length, 1, '프로세스는 하나만');
  assert.match(mine[0].input, /WAIT_MSG[\s\S]*---[\s\S]*작업 중에 받음[\s\S]*방향을 바꿔서 로그인 화면부터/);
  const evs = (await api(`/api/events?agent=${a.id}`)).data.events;
  assert.ok(evs.some((e) => e.kind === 'message' && /실행 중 전달/.test(e.summary)));
});

test('실행 중인 Codex 는 끼어들 수 없으므로, 끝나면 같은 대화로 이어서 전달한다', async () => {
  const before = calls().length;
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', model: 'cx', task: 'WAIT_MSG 코덱스 작업' } })).data;
  await waitRunning(a.id);
  const r = await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '테스트도 추가해 주세요' } });
  assert.equal(r.data.delivery, 'after');
  // 첫 실행이 끝나면 대기열을 거쳐 resume 으로 다시 실행된다
  for (let i = 0; i < 300 && calls().length - before < 2; i++) await sleep(50);
  const done = await finished(a.id);
  assert.equal(done.status, 'done');
  const [c1, c2] = calls().slice(before);
  assert.ok(!c1.args.includes('resume'));
  assert.deepEqual(c2.args.slice(c2.args.indexOf('resume'), c2.args.indexOf('resume') + 2), ['resume', 'th-1']);
  assert.match(c2.input, /테스트도 추가해 주세요/);
  assert.equal(c2.cwd, c1.cwd);
});

test('지침 게시판: 첫 지시에 붙고, 이어서 지시하면 바뀐 지침만 전달된다', async () => {
  const g1 = await api('/api/guidelines', { method: 'POST', body: { title: '커밋 규칙', body: '커밋 메시지는 한국어로' } });
  assert.equal(g1.status, 201, JSON.stringify(g1.data));
  await api('/api/guidelines', { method: 'POST', body: { title: '리뷰어 전용', body: 'REVIEWER_ONLY', scope: { roles: ['reviewer'] } } });
  const start = calls().length;
  const a = (await api('/api/agents', { method: 'POST', body: { role: 'developer', model: 'cl', task: '지침 작업' } })).data;
  const first = await finished(a.id);
  const c1 = calls()[start];
  assert.match(c1.input, /## 공통 지침\n### 커밋 규칙\n커밋 메시지는 한국어로/);
  assert.doesNotMatch(c1.input, /REVIEWER_ONLY/);
  assert.deepEqual(first.applied_guidelines.map((x) => x.title), ['커밋 규칙']);

  // 바뀐 게 없으면 변경 안내도 없다
  await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '하나 더' } });
  await finished(a.id);
  assert.doesNotMatch(calls()[start + 1].input, /지침 변경|커밋 규칙/);

  await api(`/api/guidelines/${g1.data.id}`, { method: 'PUT', body: { body: '커밋 메시지는 영어로' } });
  await api(`/api/agents/${a.id}/message`, { method: 'POST', body: { text: '마지막' } });
  const third = await finished(a.id);
  const c3 = calls()[start + 2];
  assert.ok(c3.args.includes('--resume'));
  assert.match(c3.input, /## 지침 변경[\s\S]*### 바뀜: 커밋 규칙\n커밋 메시지는 영어로/);
  assert.equal(third.applied_guidelines[0].body, '커밋 메시지는 영어로');

  const pv = await api('/api/guidelines/preview?role=reviewer');
  assert.equal(pv.status, 200, JSON.stringify(pv.data));
  assert.match(pv.data.text, /REVIEWER_ONLY/);
  const ref = await api('/api/guidelines/reference');
  assert.ok(ref.data.policy.length > 5);
  const del = await api(`/api/guidelines/${g1.data.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
});

test('비용 상한은 기본으로 없다 (--max-budget-usd 를 넘기지 않음)', () => {
  const c = calls().find((x) => x.kind === 'claude');
  assert.ok(c, 'claude 실행 기록이 있어야 한다');
  assert.ok(!c.args.includes('--max-budget-usd'), c.args.join(' '));
  assert.equal(loadConfig({ OFFICE_MAX_BUDGET_USD: '3' }).maxBudgetUsd, 3);
  assert.equal(loadConfig({}).maxBudgetUsd, 0);
});
