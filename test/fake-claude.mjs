#!/usr/bin/env node
// 테스트용 가짜 `claude` — 실제 Claude Code 처럼 --settings 의 훅 명령을 실행해 서버와 대화합니다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code, fake)'); process.exit(0); }
const settingsPath = args[args.indexOf('--settings') + 1];
const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
const hookCmd = settings.hooks.PreToolUse[0].hooks[0].command;

// 실제 claude 처럼 --input-format stream-json 이면 한 줄짜리 JSON 메시지를 읽는다(입력은 결과가 나올 때까지 열려 있다)
async function readPrompt() {
  let buf = '';
  if (!args.includes('--input-format')) { for await (const c of process.stdin) buf += c; return buf; }
  for await (const c of process.stdin) {
    buf += c;
    const i = buf.indexOf('\n');
    if (i >= 0) { try { return JSON.parse(buf.slice(0, i)).message.content; } catch { return buf.slice(0, i); } }
  }
  return buf;
}
const prompt = await readPrompt();

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const base = { session_id: 'fake', cwd: process.cwd() };

function hook(event) {
  const r = spawnSync(hookCmd, { shell: true, input: JSON.stringify({ ...base, ...event }), encoding: 'utf8', env: process.env });
  if (!event.hook_event_name.startsWith('Pre')) return null;
  try { return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision; } catch { return `ERR:${r.stdout}|${r.stderr}`; }
}
const pre = (tool_name, tool_input) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input });

// 결과물 검토/머지 테스트용: 작업 문구에 표식이 있으면 파일을 만들고 커밋(또는 커밋 안 하고 남김)한 뒤 바로 끝낸다.
// 표식은 "이번 작업" 부분에서만 찾는다 (이어서 지시일 때 앞 작업의 문구가 섞여 들어오므로)
const T = prompt.includes('## 이번 작업') ? prompt.split('## 이번 작업').pop() : prompt;
if (/MAKE_CHANGE|LEAVE_DIRTY|EDIT_README|SLOW_TASK|ADD_UNIQUE|DIRTY_UNIQUE|DUMP_PROMPT|FULLSTACK|CONFLICT_/.test(T)) {
  const git = (...a) => spawnSync('git', a, { cwd: process.cwd(), encoding: 'utf8' });
  if (/SLOW_TASK/.test(T)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number((/SLOW_TASK=(\d+)/.exec(T) ?? [])[1] ?? 1500));
  if (/MAKE_CHANGE/.test(T)) {
    fs.writeFileSync('feature.txt', `hello from agent\nsecond line\n${process.env.AGENT_ID}\n`);
    git('add', 'feature.txt'); git('-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-m', 'add feature.txt');
  }
  if (/EDIT_README/.test(T)) {
    fs.writeFileSync('README.md', 'changed by agent\n');
    git('add', 'README.md'); git('-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-m', 'edit README');
  }
  const ID = process.env.AGENT_ID;
  // 풀스택 작업: 작업 루트 아래의 저장소(.git 파일이 있는 하위 폴더)마다 파일을 만들고 커밋한다.
  //   FULLSTACK            → 모든 저장소에 변경 커밋     FULLSTACK_ONLY=<dir> → 그 폴더에만
  //   FULLSTACK_DIRTY      → 마지막에 각 저장소에 미커밋 파일을 남김
  //   CONFLICT_<dir>       → <dir> 저장소의 README.md 를 이 작업 고유 내용으로 바꿔 커밋 (다른 작업/기준 브랜치와 충돌 유도)
  if (/FULLSTACK|CONFLICT_/.test(T)) {
    const only = (/FULLSTACK_ONLY=([\w.-]+)/.exec(T) ?? [])[1];
    const gitIn = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
    for (const d of fs.readdirSync(process.cwd())) {
      if (!fs.existsSync(`${d}/.git`)) continue;
      const c = (/CONFLICT_([\w.-]+)/.exec(T) ?? [])[1];
      if (c === d) { fs.writeFileSync(`${d}/README.md`, `conflicting change by ${ID}\n`); gitIn(d, 'add', 'README.md'); gitIn(d, '-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-m', `conflict edit ${ID}`); }
      if (/FULLSTACK(?!_)|FULLSTACK_ONLY=/.test(T) && (!only || only === d)) { fs.writeFileSync(`${d}/feature-${d}.txt`, `${d} feature by ${ID}\n`); gitIn(d, 'add', `feature-${d}.txt`); gitIn(d, '-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-m', `add feature-${d}.txt`); }
      if (/FULLSTACK_DIRTY/.test(T)) fs.writeFileSync(`${d}/dirty-${d}.txt`, 'uncommitted\n');
    }
  }
  const commitFile = (f, body, msg) => { fs.writeFileSync(f, body); git('add', f); git('-c', 'user.name=fake', '-c', 'user.email=fake@example.com', 'commit', '-m', msg); };
  if (/ADD_UNIQUE/.test(T)) commitFile(`unique-${ID}.txt`, `unique ${ID}\n`, `add unique-${ID}.txt`);
  if (/DUMP_PROMPT/.test(T)) commitFile(`prompt-${ID}.txt`, prompt, `dump prompt ${ID}`);
  if (/DIRTY_UNIQUE/.test(T)) fs.writeFileSync(`dirty-${ID}.txt`, 'uncommitted\n');
  if (/LEAVE_DIRTY/.test(T)) fs.writeFileSync('notes.txt', 'not committed\n');
  out({ type: 'result', subtype: 'success', total_cost_usd: 0.01, num_turns: 1, result: '변경 완료' });
  process.exit(0);
}

out({ type: 'system', subtype: 'init' });
out({ type: 'assistant', message: { content: [{ type: 'text', text: '작업을 시작합니다.' }] } });

// (시각 확인용) 임시 폴더에 fake-claude-step-ms 파일이 있으면 Read 직후 그만큼 멈춰서 "조사 중" 상태를 유지한다.
const stepFile = path.join(os.tmpdir(), 'fake-claude-step-ms');
const stepMs = fs.existsSync(stepFile) ? Number(fs.readFileSync(stepFile, 'utf8')) || 0 : 0;
const nap = () => { if (stepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stepMs); };

const decisions = [];
decisions.push(pre('Read', { file_path: path.join(process.cwd(), 'package.json') }));      // allow
nap();
decisions.push(pre('Bash', { command: 'rm -rf /' }));                                         // deny
decisions.push(pre('Bash', { command: 'npm install left-pad' }));                             // ask → 사람이 승인
decisions.push(pre('Bash', { command: 'git push origin HEAD' }));                             // ask → 사람이 거부
decisions.push(pre('Write', { file_path: '../escape.txt', content: 'x' }));                   // deny
hook({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {} });
hook({ hook_event_name: 'Stop' });

const report = {
  decisions,
  promptHasTask: prompt.includes('로그인 API'),
  promptHasRole: prompt.includes('개발자 에이전트'),
  hasAgentId: Boolean(process.env.AGENT_ID),
  hasOfficeUrl: Boolean(process.env.OFFICE_URL),
  leakedSecret: Boolean(process.env.SECRET_TEST_VAR),
  hasMaxBudget: args.includes('--max-budget-usd'),
  powershellToolOff: process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL === '0',
  hookCmd,
};
out({ type: 'result', subtype: 'success', total_cost_usd: 0.0123, num_turns: 3, result: JSON.stringify(report) });
