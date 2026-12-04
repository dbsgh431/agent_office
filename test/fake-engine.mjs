// 가짜 claude / codex: 받은 인자와 입력을 logFile 에 기록하고 세션 id 를 낸다. 여러 통합 테스트가 함께 쓴다.
// (Windows 에서는 .mjs 를 직접 실행할 수 없으므로 .cmd 로 감싼다)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fakeSrc = (logFile) => `
import fs from 'node:fs';
const kind = process.argv[2]; const args = process.argv.slice(3);
if (args[0] === '--version') { console.log(kind + ' fake'); process.exit(0); }
// claude 는 stream-json 입력(한 줄에 메시지 하나, 결과가 나올 때까지 입력이 열려 있음), codex 는 stdin 끝까지
const streaming = args.includes('--input-format');
let input = '', buf = '', msgs = [];
// 이미지 블록은 [image:형식 길이] 표식으로 바꿔 기록한다
const textOf = (l) => { try { const c = JSON.parse(l).message.content; return Array.isArray(c) ? c.map((b) => (b.type === 'text' ? b.text : '[image:' + b.source.media_type + ' ' + b.source.data.length + ']')).join('\\n') : c; } catch { return l; } };
process.stdin.on('data', (d) => {
  if (!streaming) { input += d; return; }
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = textOf(buf.slice(0, i)); buf = buf.slice(i + 1); msgs.push(m);
    console.log(JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: m } })); // --replay-user-messages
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

export function engineBin(tmp, logFile, kind) {
  const script = path.join(tmp, 'fake-engine.mjs');
  fs.writeFileSync(script, fakeSrc(logFile));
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


/**
 * test/fake-claude.mjs 를 claude 실행 파일처럼 쓸 수 있게 한다.
 * Windows 는 .mjs 를 직접 실행하지 못하므로(파일 연결 없음) node 로 실행하는 .cmd 를 만들어 돌려준다.
 */
export function fakeClaudeBin(dir) {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), 'fake-claude.mjs');
  if (process.platform !== 'win32') { fs.chmodSync(script, 0o755); return script; }
  fs.mkdirSync(dir, { recursive: true });
  const cmd = path.join(dir, 'fake-claude.cmd');
  fs.writeFileSync(cmd, `@node "${script}" %*\r\n`);
  return cmd;
}
