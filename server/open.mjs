// 에이전트 작업 폴더를 내 PC 의 탐색기 / VS Code / PowerShell 로 연다.
// 경로는 요청에서 받지 않고 서버가 기록한 에이전트의 worktree 만 사용한다(그리고 관리 폴더 안인지 다시 확인).
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileP = promisify(execFile);
const httpError = (status, message) => Object.assign(new Error(message), { status });
const winQuote = (a) => (/[\s&|<>^()%!]/.test(a) ? `"${a.replace(/"/g, '')}"` : a);
export const OPEN_TARGETS = ['explorer', 'vscode', 'terminal'];

export function createOpener({ config }) {
  const worktreesDir = path.resolve(config.dataDir, 'worktrees');

  async function hasCommand(name) {
    try { await execFileP(process.platform === 'win32' ? 'where' : 'which', [name], { windowsHide: true }); return true; } catch { return false; }
  }

  /** 실제로 실행하지 않고 "무엇을 실행할지" 만 계산 — 테스트와 실제 실행이 같은 코드를 쓰도록 분리 */
  async function plan(wt, target) {
    const win = process.platform === 'win32';
    if (target === 'explorer') {
      if (win) return { cmd: 'explorer.exe', args: [wt], opts: {} };
      return { cmd: process.platform === 'darwin' ? 'open' : 'xdg-open', args: [wt], opts: {} };
    }
    if (target === 'vscode') {
      if (!(await hasCommand('code'))) {
        throw httpError(409, "VS Code 의 'code' 명령을 찾을 수 없습니다. VS Code 에서 명령 팔레트(Ctrl+Shift+P) → 'Shell Command: Install code command in PATH' 를 실행한 뒤 서버를 다시 시작하세요. (경로 복사 버튼으로 직접 여는 방법도 있습니다)");
      }
      // Windows 의 code 는 code.cmd 라서 shell 이 필요하다. 경로는 서버가 만든 값이지만 공백이 있을 수 있어 따옴표 처리.
      return win ? { cmd: `code ${winQuote(wt)}`, args: [], opts: { shell: true } } : { cmd: 'code', args: [wt], opts: {} };
    }
    if (target === 'terminal') {
      if (!win) throw httpError(400, '터미널 열기는 Windows 에서만 지원합니다. 경로 복사를 이용해 주세요.');
      return { cmd: 'cmd.exe', args: ['/c', 'start', 'powershell.exe', '-NoExit'], opts: { cwd: wt } };
    }
    throw httpError(400, `알 수 없는 대상입니다. (${OPEN_TARGETS.join(', ')})`);
  }

  async function open(a, target) {
    if (!OPEN_TARGETS.includes(target)) throw httpError(400, `알 수 없는 대상입니다. (${OPEN_TARGETS.join(', ')})`);
    if (!a.worktree || !fs.existsSync(a.worktree)) throw httpError(409, '작업 폴더가 없습니다. (이미 머지/폐기/정리되었습니다)');
    const wt = path.resolve(a.worktree);
    if (path.dirname(wt) !== worktreesDir) throw httpError(400, '관리 대상 작업 폴더가 아닙니다.');
    const p = await plan(wt, target);
    if (config.openDryRun) return { ok: true, dryRun: true, cmd: p.cmd, args: p.args, cwd: p.opts.cwd ?? null };
    await new Promise((resolve, reject) => {
      const child = spawn(p.cmd, p.args, { detached: true, stdio: 'ignore', windowsHide: false, ...p.opts });
      child.once('error', (e) => reject(httpError(500, `실행하지 못했습니다: ${e.message}`)));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return { ok: true };
  }

  return { open };
}
