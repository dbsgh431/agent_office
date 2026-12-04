import test from 'node:test';
import assert from 'node:assert/strict';
import { parseModels, modelAllowedFor, DEFAULT_MODELS } from '../server/projects.mjs';
import { codexEvent, newCodexState, unwrapShell } from '../server/codex.mjs';

const roles = { developer: { bash: 'full' }, reviewer: { bash: 'readonly' }, researcher: { bash: 'none' } };

test('모델 설정이 없으면 claude 기본 모델 하나', () => {
  const r = parseModels({}, { roles });
  assert.deepEqual(r.models, DEFAULT_MODELS);
  assert.equal(r.defaultModel, 'claude');
  assert.deepEqual(r.roleModels, {});
});

test('모델 목록·기본값·역할별 기본값을 읽는다', () => {
  const r = parseModels({
    models: [
      { id: 'opus', label: 'Claude Opus', engine: 'claude', model: 'opus' },
      { id: 'sonnet', engine: 'claude', model: 'claude-sonnet-5-5' },
      { id: 'codex', label: 'Codex', engine: 'codex', model: 'gpt-5-codex' },
      { id: 'cx-default', engine: 'codex' },
    ],
    defaultModel: 'opus',
    roleModels: { reviewer: 'sonnet', developer: 'codex' },
  }, { roles });
  assert.equal(r.models.length, 4);
  assert.equal(r.models[1].label, 'claude · claude-sonnet-5-5'); // label 이 없으면 엔진·모델 이름으로
  assert.equal(r.models[3].model, null); // model 이 없으면 각 CLI 의 기본 모델
  assert.equal(r.defaultModel, 'opus');
  assert.deepEqual(r.roleModels, { reviewer: 'sonnet', developer: 'codex' });
  // defaultModel 이 없으면 첫 번째
  assert.equal(parseModels({ models: [{ id: 'a', model: 'x' }] }, { roles }).defaultModel, 'a');
});

test('잘못된 모델 설정은 시작 전에 거부한다', () => {
  const bad = [
    { models: [] },
    { models: [{ id: 'A b' }] },
    { models: [{ id: 'a' }, { id: 'a' }] },
    { models: [{ id: 'a', engine: 'gemini' }] },
    { models: [{ id: 'a', model: 'opus"; rm -rf /' }] }, // 명령행 인자로 넘어가므로 안전한 글자만
    { models: [{ id: 'a', model: '-c x' }] },
    { models: [{ id: 'a' }], defaultModel: 'b' },
    { models: [{ id: 'a' }], roleModels: { nobody: 'a' } },
    { models: [{ id: 'a' }], roleModels: { developer: 'b' } },
    { models: [{ id: 'a', engine: 'codex' }], roleModels: { reviewer: 'a' } }, // 읽기 전용 역할에 Codex 금지
    { defaultModel: 'a' },
  ];
  for (const raw of bad) assert.throws(() => parseModels(raw, { roles }), /설정 파일 오류/, JSON.stringify(raw));
});

test('Codex 는 결재함을 거치지 않으므로 셸 전체 권한 역할에만 허용', () => {
  const cx = { engine: 'codex' }, cl = { engine: 'claude' };
  assert.equal(modelAllowedFor(cx, roles.developer), true);
  assert.equal(modelAllowedFor(cx, roles.reviewer), false);
  assert.equal(modelAllowedFor(cx, roles.researcher), false);
  assert.equal(modelAllowedFor(cl, roles.researcher), true);
});

test('Codex 셸 호출에서 실제 명령만 꺼낸다', () => {
  assert.equal(unwrapShell("bash -lc 'npm test'"), 'npm test');
  assert.equal(unwrapShell('/bin/bash -lc "git status"'), 'git status');
  assert.equal(unwrapShell(['bash', '-lc', 'ls -la']), 'ls -la');
  assert.equal(unwrapShell('powershell.exe -NoProfile -Command "Get-ChildItem"'), 'Get-ChildItem');
  assert.equal(unwrapShell('ls'), 'ls');
});

test('Codex JSONL 이벤트를 오피스 상태와 활동 로그로 바꾼다', () => {
  const st = newCodexState();
  const run = (o) => codexEvent(o, st);

  assert.deepEqual(run({ type: 'thread.started', thread_id: 't1' }), { patch: null, events: [] });

  let r = run({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: "bash -lc 'npm test'", status: 'in_progress' } });
  assert.deepEqual(r.patch, { status: 'working', current: 'Bash: npm test' });
  assert.deepEqual(r.events, [['exec', 'Bash', 'Bash: npm test', null]]);

  r = run({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: "bash -lc 'npm test'", exit_code: 1, aggregated_output: '1 failing' } });
  assert.equal(r.patch.status, 'thinking');
  assert.equal(r.events[0][0], 'notice');
  assert.match(r.events[0][2], /code=1/);

  r = run({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'src/a.js', kind: 'update' }, { path: 'src/b.js', kind: 'add' }] } });
  assert.equal(r.patch.current, 'Edit: src/a.js, +src/b.js');
  assert.equal(r.events[0][0], 'exec');

  r = run({ type: 'item.completed', item: { id: 'i3', type: 'reasoning', text: '테스트를 먼저 고친다' } });
  assert.deepEqual(r.patch, { status: 'thinking', thought: '테스트를 먼저 고친다' });

  run({ type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: '완료했습니다.\n- a.js 수정' } });
  r = run({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 100, output_tokens: 300 } });
  assert.equal(r.patch.turns, 1);
  assert.equal(r.patch.result, '완료했습니다.\n- a.js 수정');
  assert.equal(r.events[0][0], 'result');
  assert.match(r.events[0][2], /입력 1,200 \/ 출력 300/);
  assert.equal(st.failed, null);

  r = run({ type: 'turn.failed', error: { message: 'rate limited' } });
  assert.equal(st.failed, 'rate limited');
  assert.equal(r.events[0][0], 'failed');

  // 모르는 이벤트·깨진 값은 조용히 무시
  assert.deepEqual(run({ type: 'item.started', item: { type: 'todo_list' } }), { patch: null, events: [] });
  assert.deepEqual(run({}), { patch: null, events: [] });
});

test('OFFICE_REPO 를 직접 지정하면 기본 설정 파일(office.config.json)보다 우선한다', async () => {
  const { loadProjects } = await import('../server/projects.mjs');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-prec-'));
  const real = path.join(root, 'real-repo'), other = path.join(root, 'test-repo');
  fs.writeFileSync(path.join(root, 'office.config.json'), JSON.stringify({ projects: [{ id: 'real', name: 'Real', repo: real }] }));
  const roles = { developer: { bash: 'full' } };
  // 설정 파일만 있으면 설정 파일
  assert.equal(loadProjects({ env: {}, root, roles }).projects[0].repo, real);
  // OFFICE_REPO 를 주면 그 저장소 (테스트가 실제 저장소에서 작업·머지하던 문제의 회귀 방지)
  const p = loadProjects({ env: { OFFICE_REPO: other }, root, roles });
  assert.equal(p.source, 'OFFICE_REPO');
  assert.equal(p.projects[0].repo, path.resolve(other));
  // OFFICE_CONFIG 를 직접 주면 그 파일이 우선
  assert.equal(loadProjects({ env: { OFFICE_REPO: other, OFFICE_CONFIG: path.join(root, 'office.config.json') }, root, roles }).projects[0].repo, real);
  fs.rmSync(root, { recursive: true, force: true });
});
