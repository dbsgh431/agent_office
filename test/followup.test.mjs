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
let input = ''; process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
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
});`;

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
