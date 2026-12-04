// 재시작 복구: 서버가 꺼졌다 켜졌을 때 대기열·실행 중이던 작업을 어떻게 이어가는지.
// 같은 데이터 폴더로 서버를 두 번(세 번) 띄워 확인한다.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { loadConfig } from '../server/config.mjs';
import { startServer } from '../server/index.mjs';
import { engineBin } from './fake-engine.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'office-recover-'));
const repo = path.join(tmp, 'repo');
const dataDir = path.join(tmp, 'data');
const logFile = path.join(tmp, 'calls.jsonl');
const cfgFile = path.join(tmp, 'office.config.json');
const gitIn = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
let bins;
const boot = (extra = {}) => startServer(loadConfig({ OFFICE_CONFIG: cfgFile, OFFICE_DATA: dataDir, PORT: '0', OFFICE_CLAUDE_BIN: bins.claude, OFFICE_CODEX_BIN: bins.codex, ...extra }));

async function until(app, id, statuses) {
  for (let i = 0; i < 300; i++) {
    const a = app.db.getAgent(id);
    if (a && statuses.includes(a.status)) return a;
    await sleep(50);
  }
  throw new Error(`${id}: ${app.db.getAgent(id)?.status} 에서 바뀌지 않음`);
}
const post = (app, p, body) => fetch(app.url + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-office-token': app.token }, body: JSON.stringify(body) }).then((r) => r.json());

before(() => {
  fs.mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-q', '-b', 'main'); gitIn(repo, 'config', 'user.email', 't@t'); gitIn(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  gitIn(repo, 'add', '-A'); gitIn(repo, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: [{ id: 'p', name: 'P', repo }], models: [{ id: 'cl', engine: 'claude' }] }));
  bins = { claude: engineBin(tmp, logFile, 'claude'), codex: engineBin(tmp, logFile, 'codex') };
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('서버 재시작: 대기열은 남고, 끊긴 작업은 이어서, 시작 못 한 작업은 처음부터, 확인할 수 없는 프로세스는 건드리지 않는다', async () => {
  // ── 첫 번째 서버: 끝난 작업 하나를 만든 뒤, 꺼지기 직전 상태를 흉내 낸다 ──
  let app = await boot();
  const A = await post(app, '/api/agents', { role: 'developer', task: '첫 작업 A' });
  const a1 = await until(app, A.id, ['done']);
  assert.ok(a1.session_id);
  const head = gitIn(repo, 'rev-parse', 'HEAD').trim();
  const mk = (id, status, more = {}) => { app.db.insertAgent({ id, name: id, role: 'developer', task: `작업 ${id}`, status, project: 'p', model: 'cl' }); if (Object.keys(more).length) app.db.updateAgent(id, more); };
  // A: 실행 중에 끊김 (대화 기록·작업 폴더 있음) + 끊기기 전에 받아 둔 추가 지시
  app.db.updateAgent(A.id, { status: 'working', pid: null, followup: '버튼도 고쳐 주세요' });
  // Q: 대기 중
  mk('q-wait', 'queued', { early_msgs: JSON.stringify(['시작 전에 보낸 메모']) }); // 시작 전에 받은 메시지도 재시작 뒤에 전달돼야 한다
  // S: 작업 폴더만 만들고 엔진이 시작도 못 함
  const sWt = path.join(dataDir, 'worktrees', 's-start');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'agent/s-start', sWt, head);
  mk('s-start', 'starting', { worktree: sWt, branch: 'agent/s-start', base_sha: head, base_branch: 'main' });
  // L: 이전 pid 가 살아 있는데 우리 작업인지 알 수 없음 (이 테스트 프로세스 자신의 pid)
  mk('l-alive', 'working', { pid: process.pid, session_id: 'claude:x', worktree: a1.worktree });
  // K: 서버가 죽었는데 이전 실행 프로세스가 남아 있음 (명령줄에 작업 id 가 있음) → 끝내고 이어간다
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'k-orphan'], { stdio: 'ignore' });
  await sleep(300);
  const kWt = path.join(dataDir, 'worktrees', 'k-orphan'); // 실제 작업 폴더는 항상 worktrees/<작업 id>
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'agent/k-orphan', kWt, head);
  mk('k-orphan', 'working', { pid: orphan.pid, session_id: 'claude:z', worktree: kWt, branch: 'agent/k-orphan', base_sha: head, base_branch: 'main', turns: 1 });
  // M: 이미 세 번 이어갔는데 또 끊김
  mk('m-many', 'thinking', { session_id: 'claude:y', worktree: a1.worktree, recoveries: 3 });
  // 승인 대기 중이던 요청
  app.db.insertApproval({ id: 'ap-old', agent_id: A.id, tool: 'Bash', summary: 'x', detail: '{}', reason: 'r' });
  await app.close();

  // ── 두 번째 서버 ──
  const before = calls().length;
  app = await boot();
  try {
    assert.deepEqual(app.recovered, { requeued: 1, resumed: 2, restarted: 1, lost: 2 });
    assert.notEqual(orphan.exitCode ?? orphan.signalCode ?? (await new Promise((r) => { orphan.once('exit', (c, s) => r(c ?? s)); setTimeout(() => r(null), 5000); })), null, '남아 있던 이전 프로세스를 끝냈다');
    await until(app, 'k-orphan', ['done']);
    const a2 = await until(app, A.id, ['done']);
    await until(app, 'q-wait', ['done']);
    const s2 = await until(app, 's-start', ['done']);
    assert.equal(a2.worktree, a1.worktree, '같은 작업 폴더에서 이어간다');
    assert.equal(a2.recoveries, 1);
    const runs = calls().slice(before);
    const ra = runs.find((c) => c.cwd === a1.worktree && c.args.includes('--resume') && /버튼도/.test(c.input));
    assert.ok(ra, '같은 대화(--resume)로 이어서 실행');
    assert.match(ra.input, /서버가 재시작되어 작업이 중간에 끊겼습니다[\s\S]*버튼도 고쳐 주세요/);
    const rs = runs.find((c) => /작업 s-start/.test(c.input));
    assert.ok(rs && !rs.args.includes('--resume'), '시작 못 한 작업은 처음부터');
    assert.match(rs.input, /## 이번 작업\n작업 s-start/);
    assert.ok(s2.worktree && fs.existsSync(s2.worktree));
    const rq = runs.find((c) => /작업 q-wait/.test(c.input));
    assert.ok(rq, '대기열 작업이 실행됨');
    assert.match(rq.input, /## 추가 지시 \(작업 시작 전에 받음\)\n시작 전에 보낸 메모/);
    assert.equal(app.db.getAgent('q-wait').early_msgs, null);

    const l = app.db.getAgent('l-alive');
    assert.equal(l.status, 'lost');
    assert.match(app.db.listEvents({ agentId: 'l-alive' }).find((e) => e.kind === 'exit').summary, /이전 실행\(pid/);
    assert.equal(app.db.getAgent('m-many').status, 'lost');
    assert.ok(!runs.some((c) => /작업 (l-alive|m-many)/.test(c.input)));
    assert.equal(app.db.raw.prepare("SELECT status FROM approvals WHERE id='ap-old'").get().status, 'cancelled');

    // 자동 재개를 끄면 "연결 끊김"으로만 둔다
    app.db.updateAgent(A.id, { status: 'working', pid: null });
  } finally { await app.close(); }

  app = await boot({ OFFICE_AUTO_RESUME: '0' });
  try {
    assert.equal(app.recovered.resumed, 0);
    assert.equal(app.db.getAgent(A.id).status, 'lost');
  } finally { await app.close(); }
});
