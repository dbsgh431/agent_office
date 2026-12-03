#!/usr/bin/env node
// Claude Code 훅 → 로컬 오피스 서버 중계 스크립트 (의존성 없음, 윈도우/리눅스/맥 공통)
//
// - Claude Code 가 훅 이벤트 JSON 을 stdin 으로 넘겨줍니다.
// - PreToolUse: 서버의 판단(allow / deny / 사람 승인 후 결정)을 기다렸다가 Claude Code 형식으로 출력합니다.
//   서버에 연결할 수 없으면 fail-closed(거부)합니다.
// - 그 외 이벤트(PostToolUse, Stop, Notification): 기록만 하고 조용히 종료합니다.
//
// 필요한 환경변수(러너가 에이전트 프로세스에 주입): OFFICE_URL, OFFICE_TOKEN, AGENT_ID

import http from 'node:http';
import process from 'node:process';

const chunks = [];
for await (const c of process.stdin) chunks.push(c);

let ev = null;
try { ev = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 아래에서 처리 */ }

const { OFFICE_URL: url, OFFICE_TOKEN: token, AGENT_ID: agentId } = process.env;
const isPre = ev?.hook_event_name === 'PreToolUse';

function finish(code, text) {
  if (text) process.stdout.write(text, () => process.exit(code));
  else process.exit(code);
}

function decisionOutput(decision, reason) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision, // 'allow' | 'deny'
      permissionDecisionReason: reason,
    },
  });
}

if (!ev) {
  process.stderr.write('office-hook: 훅 입력(JSON)을 해석할 수 없습니다.\n');
  finish(2);
} else if (!url || !token || !agentId) {
  if (isPre) finish(0, decisionOutput('deny', 'office-hook: 오피스 서버 환경변수가 없어 안전을 위해 거부합니다.'));
  else finish(0);
} else {
  const body = JSON.stringify({ agentId, event: ev });
  const target = new URL('/api/hook', url);
  // fetch(undici)는 응답 헤더 대기 기본 타임아웃(5분)이 있어 장시간 승인 대기에 부적합 → http.request 사용
  const req = http.request(target, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'x-office-token': token,
    },
  }, (res) => {
    const parts = [];
    res.on('data', (d) => parts.push(d));
    res.on('end', () => {
      let out = null;
      try { out = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* ignore */ }
      if (!isPre) return finish(0);
      if (res.statusCode !== 200 || !out || !['allow', 'deny'].includes(out.decision)) {
        return finish(0, decisionOutput('deny', `office-hook: 서버 응답 오류(${res.statusCode})로 거부합니다.`));
      }
      finish(0, decisionOutput(out.decision, out.reason || ''));
    });
  });
  req.on('error', (e) => {
    if (isPre) finish(0, decisionOutput('deny', `office-hook: 오피스 서버에 연결할 수 없어 거부합니다. (${e.code || e.message})`));
    else finish(0);
  });
  if (!isPre) req.setTimeout(5000, () => req.destroy());
  req.end(body);
}
