import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { openDb } from './db.mjs';
import { decide, summarize } from './policy.mjs';
import { createRunner, httpError, toolStatus } from './runner.mjs';
import { createReview } from './review.mjs';
import { createRules } from './rules.mjs';
import { createGuidelines, POLICY_FACTS, repoInstructionFiles } from './guidelines.mjs';
import { createOpener } from './open.mjs';
import { createChecks } from './checks.mjs';

const MAX_BODY = 24 * 1024 * 1024; // 이미지 첨부(최대 4개 × 5MB, base64)를 받을 수 있게

export async function startServer(config) {
  const db = openDb(config.dataDir);
  db.cancelStaleApprovals();
  const rules = createRules(config.dataDir);
  const guidelines = createGuidelines({ dataDir: config.dataDir, projects: config.projects, roles: config.roles });

  // 서버 시작마다 새로 만드는 토큰. 대시보드 HTML 에 심어 주고, 훅 스크립트에는 환경변수로 전달합니다.
  // 브라우저의 다른 사이트가 localhost API 를 몰래 호출(CSRF/DNS rebinding)하는 것을 막기 위한 장치입니다.
  const token = crypto.randomBytes(24).toString('hex');
  const sse = new Set();
  const pending = new Map(); // approvalId -> { agentId, finish, timer }
  let baseUrl = '';
  let closed = false;
  let allowedHosts = new Set();
  let allowedOrigins = new Set();

  const broadcast = (type) => {
    const msg = `data: ${JSON.stringify({ type })}\n\n`;
    for (const res of sse) res.write(msg);
  };

  function cancelApprovals(agentId) {
    rules.clearTask(agentId); // "이 작업 동안 허용" 규칙은 작업이 끝나면 사라진다
    for (const p of [...pending.values()]) if (p.agentId === agentId) p.finish('deny', 'cancelled', '에이전트가 종료되어 취소됨');
  }

  const runner = createRunner({ config, db, broadcast, getUrl: () => baseUrl, token, cancelApprovals, getReview: () => review, guidelines, onFinished: (id) => checks.onAgentDone(id) });
  const checks = createChecks({ config, db, broadcast });
  const opener = createOpener({ config });
  const review = createReview({ config, db, broadcast, isRunning: (id) => runner.isRunning(id) });
  // 이전 실행에서 끊긴 작업 정리: 대기열 복원, 이어갈 수 있는 작업은 이어서 실행 대기 (실제 실행은 엔진 점검 뒤 drain)
  const recovered = await runner.recover();

  // ───────── 승인 요청 (훅 요청을 붙잡아 두었다가 사람이 결정하면 응답) ─────────
  function requestApproval(agent, tool, input, summary, detail, why, res) {
    const id = `ap-${crypto.randomBytes(4).toString('hex')}`;
    db.insertApproval({ id, agent_id: agent.id, tool, summary, detail, reason: why });
    db.updateAgent(agent.id, { status: 'waiting_approval', current: `승인 대기 — ${summary}` });
    db.addEvent(agent.id, 'ask', tool, summary, why);
    broadcast('approval');
    broadcast('agent');

    return new Promise((resolve) => {
      const finish = (decision, status, note) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        db.resolveApproval(id, status, note);
        const cur = db.getAgent(agent.id);
        if (cur?.status === 'waiting_approval') {
          db.updateAgent(agent.id, { status: toolStatus(tool), current: summary });
        }
        db.addEvent(agent.id, decision === 'allow' ? 'approved' : 'rejected', tool, summary, note);
        broadcast('approval');
        broadcast('agent');
        resolve({ decision, reason: note });
      };
      const timer = setTimeout(() => finish('deny', 'timeout', '승인 대기 시간이 지나 거부되었습니다.'), config.approvalTimeoutMs);
      pending.set(id, { agentId: agent.id, tool, input, finish, timer });
      res.on('close', () => finish('deny', 'cancelled', '요청이 취소되었습니다.')); // 이미 결정됐다면 no-op
    });
  }

  async function handleHook(body, res) {
    const agent = db.getAgent(String(body?.agentId ?? ''));
    const ev = body?.event;
    if (!agent || !ev || typeof ev !== 'object') throw httpError(400, '잘못된 훅 요청입니다.');
    const kind = ev.hook_event_name;

    if (kind === 'PreToolUse') {
      const tool = String(ev.tool_name ?? '');
      const input = ev.tool_input ?? {};
      const summary = summarize(tool, input);
      const detail = JSON.stringify(input);
      if (!runner.isRunning(agent.id)) return { decision: 'deny', reason: '실행 중인 에이전트가 아닙니다.' };
      if (!agent.worktree) return { decision: 'deny', reason: 'worktree 가 없습니다.' };

      const r = decide(tool, input, { worktree: agent.worktree, role: config.roles[agent.role] });
      if (r.decision === 'allow') {
        db.addEvent(agent.id, 'allow', tool, summary, null);
        db.updateAgent(agent.id, { status: toolStatus(tool), current: summary });
        broadcast('agent');
        return { decision: 'allow', reason: '' };
      }
      if (r.decision === 'deny') {
        db.addEvent(agent.id, 'deny', tool, summary, r.reason);
        broadcast('agent');
        return { decision: 'deny', reason: `정책에 의해 거부됨: ${r.reason} 우회하지 말고 이 제약을 결과에 보고하세요.` };
      }
      const hit = r.decision === 'ask' ? rules.match(agent.id, tool, input) : null; // deny 는 규칙으로 풀 수 없다
      if (hit) {
        db.addEvent(agent.id, 'allow', tool, summary, `저장된 규칙으로 자동 허용 (${hit.scope === 'task' ? '이 작업 동안' : '항상'}): ${hit.value}${hit.kind === 'prefix' ? ' …' : ''}`);
        db.updateAgent(agent.id, { status: toolStatus(tool), current: summary });
        broadcast('agent');
        return { decision: 'allow', reason: '저장된 승인 규칙' };
      }
      const out = await requestApproval(agent, tool, input, summary, detail, r.reason, res);
      return out.decision === 'allow'
        ? { decision: 'allow', reason: '사람이 승인함' }
        : { decision: 'deny', reason: `사람이 거부함: ${out.reason}` };
    }

    if (kind === 'PostToolUse') {
      if (agent.status === 'working' || agent.status === 'researching') db.updateAgent(agent.id, { status: 'thinking' });
      broadcast('agent');
    } else if (kind === 'Notification') {
      db.addEvent(agent.id, 'notice', null, String(ev.message ?? '').slice(0, 300), null);
      broadcast('event');
    } else if (kind === 'Stop') {
      db.addEvent(agent.id, 'stop', null, '응답 종료', null);
      broadcast('event');
    }
    return { ok: true };
  }

  // ───────── HTTP ─────────
  const json = (res, status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (d) => {
      size += d.length;
      if (size > MAX_BODY) { reject(httpError(413, '요청이 너무 큽니다.')); req.destroy(); return; }
      parts.push(d);
    });
    req.on('end', () => {
      if (!parts.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { reject(httpError(400, 'JSON 형식이 아닙니다.')); }
    });
    req.on('error', reject);
  });

  const tokenOk = (req, url) => {
    const given = Buffer.from(String(req.headers['x-office-token'] ?? url.searchParams.get('token') ?? ''));
    const real = Buffer.from(token);
    return given.length === real.length && crypto.timingSafeEqual(given, real);
  };

  function stateSnapshot() {
    return {
      projects: config.projects.map((p) => ({ id: p.id, name: p.name, repo: p.repo, repos: p.repos.map((r) => ({ dir: r.dir, repo: r.repo, verify: r.verify, dev: r.dev?.command ?? null })), setup: p.setup.length, copy: p.copy.length, hasHeader: Boolean(p.promptHeader) })),
      templates: config.templates,
      claude: runner.claudeInfo(), // { ok, version } | { ok:false, error } | null(점검 중)
      engines: runner.engines(), // 엔진별 같은 형식 (claude, codex)
      models: config.models, defaultModel: config.defaultModel, roleModels: config.roleModels,
      maxAgents: config.maxAgents,
      maxBudgetUsd: config.maxBudgetUsd,
      now: Date.now(),
      roles: Object.fromEntries(Object.entries(config.roles).map(([k, v]) => [k, { label: v.label, description: v.description, bash: v.bash, writePaths: v.writePaths ?? null, prompt: v.prompt }])),
      agents: (() => { const st = db.agentStats(); return db.listAgents().map(({ context, session_id, followup, guidelines: gl, early_msgs, verify: vf, attachments, ...a }) => ({ ...a, pending_images: (() => { try { return (JSON.parse(attachments ?? '[]') ?? []).length; } catch { return 0; } })(), verify: (() => { try { return JSON.parse(vf ?? 'null'); } catch { return null; } })(), can_verify: checks.hasVerify(a), can_preview: checks.hasDev(a), previews: checks.previewOf(a.id), applied_guidelines: (() => { try { return JSON.parse(gl ?? 'null'); } catch { return null; } })(), has_context: Boolean(context), has_session: Boolean(session_id), followup_pending: followup != null, tools: st[a.id]?.tools ?? 0, blocked: st[a.id]?.blocked ?? 0 })); })(),
      approvals: db.listPendingApprovals(),
      rules: rules.list(),
      guidelines: guidelines.list(), guidelineTotals: guidelines.totals(),
      recentApprovals: db.listRecentApprovals(10),
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // DNS rebinding 방어: Host 가 우리가 바인딩한 주소가 아니면 거부
      if (!allowedHosts.has(String(req.headers.host ?? '').toLowerCase())) return json(res, 403, { error: 'bad host' });
      if (req.headers.origin && !allowedOrigins.has(req.headers.origin)) return json(res, 403, { error: 'bad origin' });

      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(path.join(config.root, 'web', 'index.html'), 'utf8').replace('__OFFICE_TOKEN__', token);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
        return res.end(html);
      }

      let m0;
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      if (!tokenOk(req, url)) return json(res, 401, { error: 'unauthorized' });

      if (req.method === 'GET' && url.pathname === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write('data: {"type":"hello"}\n\n');
        sse.add(res);
        const ka = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clearInterval(ka); sse.delete(res); });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return json(res, 200, stateSnapshot());
      }
      if (req.method === 'GET' && url.pathname === '/api/overlaps') {
        return json(res, 200, { overlaps: await review.overlaps({ force: url.searchParams.get('force') === '1' }) });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const agentId = url.searchParams.get('agent') || null;
        return json(res, 200, { events: db.listEvents({ agentId, limit: 200 }) });
      }
      if (req.method === 'POST' && url.pathname === '/api/hook') {
        return json(res, 200, await handleHook(await readBody(req), res));
      }
      if (req.method === 'POST' && url.pathname === '/api/agents') {
        const b = await readBody(req);
        return json(res, 201, await runner.startAgent({ role: b.role, task: b.task, name: b.name, project: b.project, model: b.model || null, images: b.images ?? null }));
      }
      if (req.method === 'POST' && (m0 = /^\/api\/agents\/([\w-]+)\/continue$/.exec(url.pathname))) {
        const b = await readBody(req);
        return json(res, 201, await runner.startAgent({ role: b.role, task: b.task, name: b.name, parentId: m0[1], commit: b.commit === true, model: b.model || null, images: b.images ?? null }));
      }

      if (req.method === 'POST' && (m0 = /^\/api\/agents\/([\w-]+)\/message$/.exec(url.pathname))) {
        const b = await readBody(req);
        return json(res, 200, await runner.sendMessage(m0[1], b.text, b.images ?? null));
      }

      let m;
      // 결과 확인: 검증 명령 실행/취소, 미리보기(개발 서버) 시작/종료
      if (req.method === 'POST' && (m = /^\/api\/agents\/([\w-]+)\/(verify|verify-cancel|preview|preview-stop)$/.exec(url.pathname))) {
        if (m[2] === 'verify' && runner.isRunning(m[1])) throw httpError(409, '실행 중인 작업은 끝난 뒤에 검증하세요.');
        const out = m[2] === 'verify' ? await checks.verify(m[1])
          : m[2] === 'verify-cancel' ? { ok: checks.cancelVerify(m[1]) }
          : m[2] === 'preview' ? await checks.startPreview(m[1])
          : { ok: checks.stopPreview(m[1]) };
        return json(res, 200, out);
      }
      if (req.method === 'POST' && (m =/^\/api\/agents\/([\w-]+)\/(stop|cleanup)$/.exec(url.pathname))) {
        if (m[2] === 'cleanup') checks.release(m[1]);
        if (m[2] === 'stop') runner.stop(m[1]); else await runner.cleanup(m[1]);
        return json(res, 200, { ok: true });
      }
      if ((m = /^\/api\/agents\/([\w-]+)\/(changes|diff)$/.exec(url.pathname)) && req.method === 'GET') {
        const a = db.getAgent(m[1]);
        if (!a) throw httpError(404, '에이전트를 찾을 수 없습니다.');
        return json(res, 200, m[2] === 'changes' ? await review.changes(a) : await review.fileDiff(a, url.searchParams.get('file')));
      }
      if (req.method === 'POST' && (m = /^\/api\/agents\/([\w-]+)\/open$/.exec(url.pathname))) {
        const a = db.getAgent(m[1]);
        if (!a) throw httpError(404, '에이전트를 찾을 수 없습니다.');
        const b = await readBody(req);
        return json(res, 200, await opener.open(a, b.target));
      }
      if (req.method === 'POST' && (m = /^\/api\/agents\/([\w-]+)\/(merge|discard)$/.exec(url.pathname))) {
        const a = db.getAgent(m[1]);
        if (!a) throw httpError(404, '에이전트를 찾을 수 없습니다.');
        const b = await readBody(req);
        checks.release(a.id); // 작업 폴더를 지우기 전에 그 폴더에서 도는 개발 서버·검증을 끝낸다
        return json(res, 200, m[2] === 'merge' ? await review.merge(a, { commit: b.commit === true }) : await review.discard(a));
      }
      // ── 지침 게시판 ──
      if (req.method === 'GET' && url.pathname === '/api/guidelines/reference') {
        // 읽기 전용 참고 자료: 정책이 강제하는 것, 저장소의 CLAUDE.md / AGENTS.md
        return json(res, 200, { policy: POLICY_FACTS, files: repoInstructionFiles(config.projects) });
      }
      if (req.method === 'GET' && url.pathname === '/api/guidelines/preview') {
        return json(res, 200, runner.promptPreview({ project: url.searchParams.get('project'), role: url.searchParams.get('role'), model: url.searchParams.get('model') }));
      }
      if (req.method === 'POST' && url.pathname === '/api/guidelines') {
        const g = guidelines.add(await readBody(req)); broadcast('guidelines');
        return json(res, 201, g);
      }
      if ((m = /^\/api\/guidelines\/([\w-]+)(\/move)?$/.exec(url.pathname)) && (req.method === 'PUT' || req.method === 'DELETE' || req.method === 'POST')) {
        const b = req.method === 'DELETE' ? {} : await readBody(req);
        let out = { ok: true };
        if (m[2] && req.method === 'POST') guidelines.move(m[1], Number(b.dir) < 0 ? -1 : 1);
        else if (!m[2] && req.method === 'PUT') out = guidelines.update(m[1], b);
        else if (!m[2] && req.method === 'DELETE') guidelines.remove(m[1]);
        else throw httpError(404, 'not found');
        broadcast('guidelines');
        return json(res, 200, out);
      }
      if (req.method === 'GET' && url.pathname === '/api/rules') return json(res, 200, { rules: rules.list() });
      if (req.method === 'DELETE' && (m = /^\/api\/rules\/([\w-]+)$/.exec(url.pathname))) {
        rules.remove(m[1]); broadcast('approval');
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && (m = /^\/api\/approvals\/([\w-]+)$/.exec(url.pathname))) {
        const b = await readBody(req);
        const p = pending.get(m[1]);
        if (!p) throw httpError(404, '이미 처리되었거나 없는 승인 요청입니다.');
        if (b.decision === 'allow') {
          // 규칙 저장이 실패하면(잘못된 패턴 등) 승인하지 않고 오류를 돌려준다
          const rule = b.remember ? rules.add({ scope: b.remember, agentId: p.agentId, tool: p.tool, input: p.input, pattern: typeof b.pattern === 'string' ? b.pattern : undefined }) : null;
          p.finish('allow', 'allowed', rule ? `사람이 승인함 (${rule.scope === 'always' ? '규칙 저장' : '이 작업 동안 허용'})` : '사람이 승인함');
        }
        else if (b.decision === 'deny') p.finish('deny', 'denied', String(b.note || '사람이 거부함').slice(0, 200));
        else throw httpError(400, "decision 은 'allow' 또는 'deny' 여야 합니다.");
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.message || '서버 오류' });
      else res.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const port = server.address().port;
  baseUrl = `http://${config.host}:${port}`;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  // 시작할 때 claude 가 실행되는지 점검해서 화면과 콘솔에 바로 알린다
  runner.checkEngines().then(() => {
    const x = runner.engines().codex;
    if (x && !x.ok) console.warn(`
  ⚠ Codex CLI(codex)를 실행할 수 없습니다: ${x.error}
    설정의 Codex 모델은 설치(npm i -g @openai/codex)·로그인 전까지 쓸 수 없습니다.
`);
    return runner.claudeStatus();
  }).then((c) => {
    if (!c.ok) console.warn(`\n  ⚠ Claude Code(claude)를 실행할 수 없습니다: ${c.error}\n    설치 후 새 PowerShell 창에서 'claude --version' 확인 → 그 창에서 서버를 다시 실행하세요.\n`);
    broadcast('agent');
    if (!closed) return runner.drain(); // 복구한 대기열을 실행
  }).catch((e) => { if (!closed) console.warn(`  ⚠ 대기열 시작 실패: ${e.message}`); }).then(() => broadcast('agent'));

  const r = recovered;
  if (r.requeued + r.resumed + r.restarted + r.lost) console.log(`  재시작 복구 → 대기열 복원 ${r.requeued} · 이어서 실행 ${r.resumed} · 처음부터 다시 ${r.restarted} · 연결 끊김 ${r.lost}`);

  return {
    url: baseUrl,
    recovered,
    token,
    db,
    config,
    async close() {
      closed = true;
      runner.shutdown();
      checks.shutdown();
      for (const p of [...pending.values()]) p.finish('deny', 'cancelled', '서버 종료');
      for (const r of sse) r.end();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await new Promise((r) => setTimeout(r, 100));
      db.close();
    },
  };
}

// 직접 실행했을 때만 서버를 시작합니다. (테스트에서는 import 해서 사용)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const app = await startServer(config);
  console.log(`\n  Agent Office  →  ${app.url}`);
  if (!config.projects.length) console.log('  작업 저장소  →  (설정 안 됨: OFFICE_REPO 환경변수 또는 office.config.json 을 설정하세요)');
  for (const p of config.projects) console.log(`  작업 저장소  →  [${p.id}] ${p.repos.map((r) => (r.dir ? `${r.dir}=${r.repo}` : r.repo)).join('  +  ')}${p.setup.length ? `  (준비 명령 ${p.setup.length}개)` : ''}`);
  console.log(`  데이터 폴더  →  ${config.dataDir}\n`);
  // 저장소 경로 점검: 잘못된 경로는 작업을 시작할 때가 아니라 지금 알려 줍니다.
  for (const p of config.projects) for (const r of p.repos) {
    const label = `[${p.id}]${r.dir ? ` ${r.dir}` : ''}`;
    if (!fs.existsSync(r.repo)) console.log(`  ⚠ 경고 ${label}: 저장소 폴더가 없습니다 → ${r.repo}\n     office.config.json 의 "repo" 경로를 실제 폴더로 고치세요.`);
    else if (!fs.existsSync(path.join(r.repo, '.git'))) console.log(`  ⚠ 경고 ${label}: git 저장소가 아닙니다(.git 없음) → ${r.repo}`);
    else for (const c of r.copy) if (!fs.existsSync(path.join(r.repo, c))) console.log(`  ⚠ 경고 ${label}: 복사할 파일이 없습니다 → ${c}  (없으면 작업 시작이 실패합니다. 필요 없으면 "copy" 에서 빼세요)`);
  }
  console.log('');
  const bye = async () => { await app.close(); process.exit(0); };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
}
