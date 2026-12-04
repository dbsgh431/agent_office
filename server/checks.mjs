// 결과 확인 도구: 검증 명령(lint·test·build)과 미리보기(개발 서버).
// - 검증: 설정의 repos[].verify 명령을 작업 폴더에서 오피스가 직접 실행한다. 에이전트의 "통과했습니다" 보고와 별개로,
//   머지 전에 사람이 믿을 수 있는 결과를 남기기 위해서다. 개발 작업이 끝나면 자동으로 한 번 돈다.
// - 미리보기: 설정의 repos[].dev 명령으로 작업 폴더마다 개발 서버를 띄우고 링크를 준다. 포트는 비어 있는 것을 골라
//   명령의 {port} 와 환경변수 PORT 로 넘긴다. 에이전트도 curl http://localhost:<port> 로 확인할 수 있다(정책상 허용).
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { buildEnv, httpError } from './runner.mjs';
import { targetsOf } from './workspace.mjs';

const TAIL = 6000;
const isWin = process.platform === 'win32';

function killTree(child) {
  if (!child?.pid) return;
  if (isWin) { execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {}); return; }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* 이미 종료 */ } }
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 종료 */ } }, 5000).unref();
}
const shell = (cmd, cwd, env) => spawn(cmd, [], { cwd, shell: true, env, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] });

/** 비어 있는 TCP 포트 하나 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const portOpen = (port) => new Promise((resolve) => {
  const c = net.connect({ port, host: '127.0.0.1' });
  c.once('connect', () => { c.destroy(); resolve(true); });
  c.once('error', () => resolve(false));
  c.setTimeout(1000, () => { c.destroy(); resolve(false); });
});
const fill = (s, port) => String(s).replaceAll('{port}', String(port));

export function createChecks({ config, db, broadcast, verifyTimeoutMs = 10 * 60 * 1000 }) {
  const verifying = new Map(); // agentId -> { child, cancelled }
  const previews = new Map(); // agentId -> [{ dir, name, port, url, status, child, tail, startedAt, exitCode }]

  const projectOf = (a) => config.projectFor(a);
  const targets = (a) => {
    const p = projectOf(a);
    if (!p) throw httpError(409, '이 작업의 프로젝트가 설정에 없습니다.');
    return targetsOf(p, a).filter((t) => t.wt);
  };
  const repoCfg = (a, dir) => projectOf(a)?.repos.find((r) => r.dir === dir) ?? null;

  /** 이 작업에 설정된 검증 명령이 있는지 (화면에서 버튼을 보여 줄지) */
  const hasVerify = (a) => Boolean(projectOf(a)?.repos.some((r) => r.verify?.length));
  const hasDev = (a) => Boolean(projectOf(a)?.repos.some((r) => r.dev));

  function runOne(cmd, cwd, state) {
    return new Promise((resolve) => {
      const started = Date.now();
      let tail = '', timedOut = false;
      const child = shell(cmd, cwd, buildEnv({ CI: '1' })); // CI=1: 감시 모드·대화형 프롬프트를 끄는 도구가 많다
      state.child = child;
      const timer = setTimeout(() => { timedOut = true; killTree(child); }, verifyTimeoutMs);
      const add = (d) => { tail = (tail + d.toString('utf8')).slice(-TAIL); };
      child.stdout.on('data', add); child.stderr.on('data', add);
      const done = (code) => { clearTimeout(timer); state.child = null; resolve({ code, ms: Date.now() - started, tail: tail.trim(), timedOut }); };
      child.on('error', (e) => { tail += e.message; done(-1); });
      child.on('close', (code) => done(code));
    });
  }

  /**
   * 검증 명령을 순서대로 실행한다. 저장소마다 하나라도 실패하면 그 저장소의 나머지 명령은 건너뛴다.
   * 결과는 agents.verify 에 JSON 으로 남는다: { status: running|passed|failed|cancelled, startedAt, finishedAt, steps: [...] }
   */
  async function verify(id, { reason = 'manual' } = {}) {
    const a = db.getAgent(id);
    if (!a) throw httpError(404, '에이전트를 찾을 수 없습니다.');
    if (verifying.has(id)) throw httpError(409, '이미 검증 중입니다.');
    const ts = targets(a);
    if (!ts.length) throw httpError(409, '작업 폴더가 없어 검증할 수 없습니다.');
    const plan = ts.flatMap((t) => (repoCfg(a, t.dir)?.verify ?? []).map((cmd) => ({ dir: t.dir, cwd: t.wt, cmd })));
    if (!plan.length) throw httpError(409, '이 프로젝트에는 검증 명령(verify)이 설정되어 있지 않습니다.');
    const state = { child: null, cancelled: false };
    verifying.set(id, state);
    const result = { status: 'running', reason, startedAt: Date.now(), finishedAt: null, steps: plan.map((p) => ({ dir: p.dir, cmd: p.cmd, status: 'pending' })) };
    const save = () => { db.updateAgent(id, { verify: JSON.stringify(result) }); broadcast('agent'); };
    save();
    db.addEvent(id, 'verify', null, `검증 시작 (${plan.length}개 명령)${reason === 'auto' ? ' — 작업이 끝나 자동 실행' : ''}`, null);
    const failedDirs = new Set();
    (async () => {
      try {
        for (let i = 0; i < plan.length; i++) {
          const p = plan[i], step = result.steps[i];
          if (state.cancelled) { step.status = 'skipped'; continue; }
          if (failedDirs.has(p.dir)) { step.status = 'skipped'; continue; }
          step.status = 'running'; save();
          const r = await runOne(p.cmd, p.cwd, state);
          Object.assign(step, { status: r.code === 0 ? 'passed' : 'failed', code: r.code, ms: r.ms, tail: r.tail, timedOut: r.timedOut || undefined });
          if (r.code !== 0) failedDirs.add(p.dir);
          save();
        }
        result.status = state.cancelled ? 'cancelled' : result.steps.some((s) => s.status === 'failed') ? 'failed' : 'passed';
      } catch (e) {
        result.status = 'failed'; result.error = e.message;
      } finally {
        result.finishedAt = Date.now();
        verifying.delete(id);
        save();
        const bad = result.steps.filter((s) => s.status === 'failed');
        db.addEvent(id, 'verify', null, result.status === 'passed' ? `검증 통과 (${plan.length}개 명령)` : result.status === 'cancelled' ? '검증 취소됨' : `검증 실패: ${bad.map((s) => `${s.dir ? `${s.dir}: ` : ''}${s.cmd}`).join(', ')}`, bad.map((s) => `$ ${s.cmd}\n${(s.tail ?? '').slice(-1500)}`).join('\n\n') || null);
      }
    })();
    return { ok: true, steps: plan.length };
  }

  function cancelVerify(id) {
    const s = verifying.get(id);
    if (!s) return false;
    s.cancelled = true; if (s.child) killTree(s.child);
    return true;
  }

  /** 개발 작업이 정상으로 끝나면 검증을 자동으로 한 번 돌린다 (설정 autoVerify=false 면 끔) */
  function onAgentDone(id) {
    const a = db.getAgent(id);
    if (!a || a.status !== 'done' || !config.autoVerify) return;
    if (config.roles[a.role]?.bash !== 'full' || !hasVerify(a)) return; // 코드를 바꾸는 역할만
    verify(id, { reason: 'auto' }).catch(() => {});
  }

  // ── 미리보기 ──
  async function startPreview(id) {
    const a = db.getAgent(id);
    if (!a) throw httpError(404, '에이전트를 찾을 수 없습니다.');
    if (previews.get(id)?.some((p) => p.status === 'starting' || p.status === 'ready')) throw httpError(409, '이미 미리보기가 실행 중입니다.');
    const ts = targets(a).filter((t) => repoCfg(a, t.dir)?.dev);
    if (!ts.length) throw httpError(409, hasDev(a) ? '작업 폴더가 없어 미리보기를 띄울 수 없습니다.' : '이 프로젝트에는 미리보기 명령(dev)이 설정되어 있지 않습니다.');
    const list = [];
    for (const t of ts) {
      const dev = repoCfg(a, t.dir).dev;
      const port = await freePort();
      const p = { dir: t.dir, name: t.dir || projectOf(a).name, port, url: fill(dev.url ?? 'http://localhost:{port}/', port), cmd: fill(dev.command, port), status: 'starting', tail: '', startedAt: Date.now(), exitCode: null };
      p.child = shell(p.cmd, t.wt, buildEnv({ PORT: String(port), BROWSER: 'none' }));
      const add = (d) => { p.tail = (p.tail + d.toString('utf8')).slice(-TAIL); };
      p.child.stdout.on('data', add); p.child.stderr.on('data', add);
      p.child.on('error', (e) => { p.tail += e.message; });
      p.child.on('close', (code) => { p.exitCode = code; if (p.status !== 'stopped') p.status = 'exited'; p.child = null; broadcast('agent'); });
      list.push(p);
      // 포트가 열리면 준비 완료 (최대 3분)
      (async () => {
        const until = Date.now() + 180_000;
        while (p.status === 'starting' && Date.now() < until) {
          if (await portOpen(port)) { p.status = 'ready'; broadcast('agent'); return; }
          await new Promise((r) => setTimeout(r, 700));
        }
        if (p.status === 'starting') { p.status = 'slow'; broadcast('agent'); } // 포트가 아직 안 열림: 다른 포트를 쓰는 설정일 수 있다
      })();
    }
    previews.set(id, list);
    db.addEvent(id, 'preview', null, `미리보기 시작: ${list.map((p) => `${p.dir ? `${p.dir} ` : ''}${p.url}`).join(', ')}`, list.map((p) => `$ ${p.cmd}`).join('\n'));
    broadcast('agent');
    return { previews: list.map(view) };
  }

  function stopPreview(id, { quiet = false } = {}) {
    const list = previews.get(id);
    if (!list) return false;
    for (const p of list) { if (p.child) { p.status = 'stopped'; killTree(p.child); } }
    previews.delete(id);
    if (!quiet) { db.addEvent(id, 'preview', null, '미리보기 종료', null); broadcast('agent'); }
    return true;
  }

  const view = ({ child, ...p }) => ({ ...p, tail: p.tail.slice(-1500) });

  return {
    verify, cancelVerify, onAgentDone, startPreview, stopPreview,
    hasVerify, hasDev,
    isVerifying: (id) => verifying.has(id),
    previewOf: (id) => (previews.get(id) ?? []).map(view),
    /** 작업 폴더를 지우기 전(머지·폐기·정리)에 그 폴더에서 도는 것들을 끝낸다 */
    release(id) { cancelVerify(id); stopPreview(id, { quiet: true }); },
    shutdown() { for (const id of [...verifying.keys()]) cancelVerify(id); for (const id of [...previews.keys()]) stopPreview(id, { quiet: true }); },
  };
}
