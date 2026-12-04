import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProjects } from './projects.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 환경변수(또는 overrides)에서 설정을 읽습니다. */
export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const roles = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'roles.json'), 'utf8'));
  const { source, projects, templates, models, defaultModel, roleModels } = loadProjects({ env, root: ROOT, roles });
  return {
    root: ROOT,
    host: '127.0.0.1', // 의도적으로 고정: 외부(LAN)에서 접근할 수 없게 합니다.
    port: Number(env.PORT ?? 4317),
    projects, templates, projectSource: source,
    projectOf: (id) => projects.find((p) => p.id === id) ?? null,
    /** 작업(에이전트)이 속한 프로젝트. 프로젝트 정보가 없던 예전 기록은 첫 번째 프로젝트로 본다 */
    projectFor: (a) => projects.find((p) => p.id === a.project) ?? (a.project ? null : projects[0] ?? null),
    dataDir: path.resolve(env.OFFICE_DATA || path.join(ROOT, 'data')),
    models, defaultModel, roleModels,
    modelOf: (id) => models.find((m) => m.id === id) ?? null,
    claudeBin: env.OFFICE_CLAUDE_BIN || 'claude',
    codexBin: env.OFFICE_CODEX_BIN || 'codex',
    // 서버가 다시 켜질 때 끊긴 작업을 자동으로 이어서 실행할지 (OFFICE_AUTO_RESUME=0 이면 "연결 끊김"으로만 표시)
    autoResume: env.OFFICE_AUTO_RESUME !== '0',
    // 개발 작업이 끝나면 설정된 검증 명령(verify)을 자동으로 실행할지
    autoVerify: env.OFFICE_AUTO_VERIFY !== '0',
    maxAgents: Number(env.OFFICE_MAX_AGENTS ?? 3),
    // 작업(실행 1회)당 비용 상한. 기본은 없음(0) — 구독 계정이면 실제 청구가 없고, 사용량 한도는 계정이 관리한다
    maxBudgetUsd: Math.max(0, Number(env.OFFICE_MAX_BUDGET_USD ?? 0) || 0),
    openDryRun: env.OFFICE_OPEN_DRY_RUN === '1', // 테스트용: 폴더 열기를 실제로 실행하지 않고 명령만 돌려줌
    approvalTimeoutMs: Number(env.OFFICE_APPROVAL_TIMEOUT_MS ?? 10 * 60 * 1000),
    roles,
  };
}
