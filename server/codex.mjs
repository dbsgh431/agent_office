// OpenAI Codex CLI(`codex exec --json`) 출력 해석.
// Codex 는 Claude Code 처럼 도구 호출 전에 훅을 부르지 않으므로, 결재함 대신 Codex 자체 샌드박스에 의존한다.
// 여기서는 JSONL 이벤트를 오피스 화면용 상태 변경(patch)과 활동 로그(events)로 바꾸기만 한다(부수효과 없음).

const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** `bash -lc 'npm test'` / `powershell.exe -Command "..."` 처럼 감싼 셸 호출에서 실제 명령만 꺼낸다 */
export function unwrapShell(cmd) {
  if (Array.isArray(cmd)) cmd = cmd.join(' ');
  let s = String(cmd ?? '').trim();
  const m = /^(?:"?[^\s"]*[\\/])?(?:ba|z)?sh(?:\.exe)?"?\s+-l?c\s+([\s\S]+)$/i.exec(s)
    ?? /^(?:"?[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+([\s\S]+)$/i.exec(s);
  if (m) s = m[1].trim();
  if (/^'[\s\S]*'$/.test(s) || /^"[\s\S]*"$/.test(s)) s = s.slice(1, -1);
  return s;
}

export function newCodexState() {
  return { lastMessage: null, turns: 0, input: 0, output: 0, failed: null };
}

/**
 * @param {object} o  JSONL 한 줄을 파싱한 객체
 * @param {object} st newCodexState() 로 만든, 작업 하나 동안 이어지는 상태
 * @returns {{patch: object|null, events: Array<[kind:string, tool:string|null, summary:string, detail:string|null]>}}
 */
export function codexEvent(o, st) {
  const events = [];
  let patch = null;
  const type = String(o?.type ?? '');
  if (type.startsWith('item.')) {
    const it = o.item ?? {};
    const started = type === 'item.started', done = type === 'item.completed';
    switch (it.type) {
      case 'command_execution': {
        const cmd = clip(unwrapShell(it.command), 300);
        if (started) {
          patch = { status: 'working', current: `Bash: ${cmd}` };
          events.push(['exec', 'Bash', `Bash: ${cmd}`, null]);
        } else if (done) {
          patch = { status: 'thinking' };
          if (it.exit_code != null && Number(it.exit_code) !== 0) {
            events.push(['notice', 'Bash', `명령 실패(code=${it.exit_code}): ${cmd}`, String(it.aggregated_output ?? '').slice(-2000) || null]);
          }
        }
        break;
      }
      case 'file_change': {
        if (!done) break;
        const changes = Array.isArray(it.changes) ? it.changes : [];
        const list = changes.map((c) => `${c.kind === 'add' ? '+' : c.kind === 'delete' ? '-' : ''}${c.path}`).join(', ');
        const summary = `Edit: ${clip(list || '(파일 변경)', 300)}`;
        patch = { status: 'working', current: summary };
        events.push(['exec', 'Edit', summary, null]);
        break;
      }
      case 'web_search':
        if (started) { patch = { status: 'researching', current: `WebSearch: ${clip(it.query, 200)}` }; events.push(['exec', 'WebSearch', patch.current, null]); }
        break;
      case 'mcp_tool_call':
        if (started) { patch = { status: 'working', current: `MCP: ${clip(it.server, 40)}/${clip(it.tool, 60)}` }; events.push(['exec', 'MCP', patch.current, null]); }
        break;
      case 'agent_message':
        if (done && it.text) { st.lastMessage = String(it.text); patch = { thought: clip(it.text, 300) }; }
        break;
      case 'reasoning':
        if (done && it.text) patch = { status: 'thinking', thought: clip(it.text, 300) };
        break;
      case 'error':
        if (done) events.push(['notice', null, `Codex 경고: ${clip(it.message, 300)}`, null]);
        break;
      default:
    }
  } else if (type === 'turn.completed') {
    st.turns += 1;
    st.input += Number(o.usage?.input_tokens ?? 0);
    st.output += Number(o.usage?.output_tokens ?? 0);
    patch = { turns: st.turns, result: st.lastMessage ? st.lastMessage.slice(0, 20000) : null };
    events.push(['result', null, `결과: 완료 · 토큰 입력 ${st.input.toLocaleString('en-US')} / 출력 ${st.output.toLocaleString('en-US')}`, st.lastMessage]);
  } else if (type === 'turn.failed') {
    st.failed = clip(o.error?.message ?? '알 수 없는 오류', 300);
    events.push(['failed', null, `실패: ${st.failed}`, null]);
  } else if (type === 'error') {
    events.push(['notice', null, `Codex 오류: ${clip(o.message, 300)}`, null]);
  }
  return { patch, events };
}

/** Codex 로 실행할 때 역할 지시 뒤에 붙이는 실행 환경 안내 */
export const CODEX_NOTE = '\n\n## 실행 환경 (Codex)\n'
  + '- 이 작업은 Codex 샌드박스 안에서 실행됩니다. 작업 폴더 밖에는 쓸 수 없고 네트워크가 막혀 있을 수 있습니다.\n'
  + '- 위 규칙의 "커밋" 대신, git 커밋은 하지 말고 파일 변경만 남기세요(이 작업 폴더의 git 메타데이터는 샌드박스 밖에 있습니다). 사람이 검토한 뒤 머지할 때 커밋됩니다.\n'
  + '- 의존성 추가, 네트워크 접근처럼 사람 승인이 필요한 일은 하지 말고 결과에 요청으로 적으세요.';
