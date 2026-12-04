import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const ACTIVE_STATUSES = ['starting', 'working', 'researching', 'thinking', 'waiting_approval'];

const AGENT_COLUMNS = new Set([
  'name', 'role', 'task', 'status', 'current', 'thought', 'branch', 'worktree', 'pid',
  'updated_at', 'cost_usd', 'turns', 'result', 'exit_code',
  'base_sha', 'base_branch', 'started_at', 'finished_at', 'merged_at', 'merge_sha', 'discarded_at',
  'parent_id', 'context', 'project', 'repos', 'model', 'session_id', 'followup', 'guidelines',
]);

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'office.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, name TEXT, role TEXT, task TEXT, status TEXT, current TEXT, thought TEXT,
      branch TEXT, worktree TEXT, pid INTEGER, created_at INTEGER, updated_at INTEGER,
      cost_usd REAL DEFAULT 0, turns INTEGER DEFAULT 0, result TEXT, exit_code INTEGER
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, ts INTEGER, kind TEXT, tool TEXT,
      summary TEXT, detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_agent ON events(agent_id, id);
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY, agent_id TEXT, ts INTEGER, tool TEXT, summary TEXT, detail TEXT,
      reason TEXT, status TEXT, decided_at INTEGER, decision_note TEXT
    );
  `);

  // 이전 버전으로 만든 DB 에는 없는 컬럼을 추가한다 (기존 데이터는 그대로 유지)
  const have = new Set(db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name));
  for (const [col, type] of [['base_sha', 'TEXT'], ['base_branch', 'TEXT'], ['started_at', 'INTEGER'], ['finished_at', 'INTEGER'],
    ['merged_at', 'INTEGER'], ['merge_sha', 'TEXT'], ['discarded_at', 'INTEGER'], ['parent_id', 'TEXT'], ['context', 'TEXT'], ['project', 'TEXT'], ['repos', 'TEXT'], ['model', 'TEXT'], ['session_id', 'TEXT'], ['followup', 'TEXT'], ['guidelines', 'TEXT']]) {
    if (!have.has(col)) db.exec(`ALTER TABLE agents ADD COLUMN ${col} ${type}`);
  }

  const q = (sql) => db.prepare(sql);
  const activeList = ACTIVE_STATUSES.map((s) => `'${s}'`).join(',');

  return {
    raw: db,

    /** 서버가 재시작되면 이전 실행의 에이전트/승인 요청은 더 이상 유효하지 않습니다. */
    markStale() {
      const now = Date.now();
      q(`UPDATE agents SET status='lost', current=NULL, pid=NULL, updated_at=?, finished_at=? WHERE status IN (${activeList})`).run(now, now);
      q(`UPDATE agents SET status='lost', current='서버가 재시작되어 대기열에서 취소됨', updated_at=?, finished_at=? WHERE status='queued'`).run(now, now);
      q(`UPDATE approvals SET status='cancelled', decided_at=?, decision_note='서버 재시작' WHERE status='pending'`).run(Date.now());
    },

    insertAgent(a) {
      const now = Date.now();
      q(`INSERT INTO agents (id,name,role,task,status,branch,worktree,parent_id,context,project,model,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(a.id, a.name, a.role, a.task, a.status, a.branch ?? null, a.worktree ?? null, a.parent_id ?? null, a.context ?? null, a.project ?? null, a.model ?? null, now, now);
    },
    deleteAgent(id) {
      q('DELETE FROM events WHERE agent_id=?').run(id);
      q('DELETE FROM agents WHERE id=?').run(id);
    },
    /** 대기열에서 가장 오래 기다린 작업 */
    nextQueued: () => q(`SELECT * FROM agents WHERE status='queued' ORDER BY created_at, rowid LIMIT 1`).get(),
    countQueued: () => q(`SELECT COUNT(*) AS n FROM agents WHERE status='queued'`).get().n,
    /** 에이전트별 도구 사용 횟수(허용/승인), 차단 횟수(정책 거부/사람 거부) */
    agentStats() {
      const rows = q(`SELECT agent_id,
          SUM(CASE WHEN kind IN ('allow','approved','exec') THEN 1 ELSE 0 END) AS tools,
          SUM(CASE WHEN kind IN ('deny','rejected') THEN 1 ELSE 0 END) AS blocked
        FROM events GROUP BY agent_id`).all();
      return Object.fromEntries(rows.map((r) => [r.agent_id, { tools: Number(r.tools), blocked: Number(r.blocked) }]));
    },
    updateAgent(id, patch) {
      const keys = Object.keys(patch).filter((k) => AGENT_COLUMNS.has(k));
      if (!keys.length) return;
      const sets = keys.map((k) => `${k}=?`).join(',');
      q(`UPDATE agents SET ${sets}, updated_at=? WHERE id=?`).run(...keys.map((k) => patch[k] ?? null), Date.now(), id);
    },
    getAgent: (id) => q('SELECT * FROM agents WHERE id=?').get(id),
    listChildren: (parentId) => q('SELECT * FROM agents WHERE parent_id=? ORDER BY created_at').all(parentId),
    listAgents: () => q('SELECT * FROM agents ORDER BY created_at DESC').all(),
    countActive: () => q(`SELECT COUNT(*) AS n FROM agents WHERE status IN (${activeList})`).get().n,

    addEvent(agentId, kind, tool, summary, detail) {
      const r = q('INSERT INTO events (agent_id,ts,kind,tool,summary,detail) VALUES (?,?,?,?,?,?)')
        .run(agentId, Date.now(), kind, tool ?? null, clip(summary, 500), clip(detail, 4000));
      return Number(r.lastInsertRowid);
    },
    listEvents({ agentId = null, limit = 150 } = {}) {
      const rows = agentId
        ? q('SELECT * FROM events WHERE agent_id=? ORDER BY id DESC LIMIT ?').all(agentId, limit)
        : q('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit);
      return rows.reverse();
    },

    insertApproval(a) {
      q(`INSERT INTO approvals (id,agent_id,ts,tool,summary,detail,reason,status) VALUES (?,?,?,?,?,?,?, 'pending')`)
        .run(a.id, a.agent_id, Date.now(), a.tool, clip(a.summary, 500), clip(a.detail, 4000), clip(a.reason, 300));
    },
    resolveApproval(id, status, note) {
      q('UPDATE approvals SET status=?, decided_at=?, decision_note=? WHERE id=?').run(status, Date.now(), clip(note, 300), id);
    },
    listPendingApprovals: () => q(`SELECT * FROM approvals WHERE status='pending' ORDER BY ts`).all(),
    listRecentApprovals: (limit = 30) => q(`SELECT * FROM approvals WHERE status!='pending' ORDER BY ts DESC LIMIT ?`).all(limit),

    close() { db.close(); },
  };
}
