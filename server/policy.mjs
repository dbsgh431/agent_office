// 에이전트의 도구 호출을 allow / ask(사람 승인) / deny 로 분류하는 정책 엔진.
//
// ⚠ 이것은 "안전장치(guardrail)"이지 샌드박스가 아닙니다.
//   셸 명령 문자열을 정규식/토큰으로 분석하는 방식은 우회될 수 있습니다.
//   그래서 (1) 알려진 안전한 명령만 allow 하고 (2) 애매하면 ask, (3) 위험하면 deny 하는
//   보수적인 구조로 만들었고, 근본적인 격리가 필요하면 Docker/별도 OS 계정으로 옮겨야 합니다.

import fs from 'node:fs';
import path from 'node:path';

const allow = (reason = '') => ({ decision: 'allow', reason });
const ask = (reason) => ({ decision: 'ask', reason });
const deny = (reason) => ({ decision: 'deny', reason });

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);
const META_TOOLS = new Set([
  'TodoWrite', 'Task', 'Agent', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput',
  'ExitPlanMode', 'BashOutput', 'KillShell', 'TaskStop', 'ToolSearch', 'ListAgents', 'ReportFindings',
]);
// 참고: EnterWorktree/ExitWorktree(작업 위치 이탈 가능), CronCreate(예약 실행), Skill, Workflow, SendMessage 등은
// 의도적으로 META 에 넣지 않아 "분류되지 않은 도구"로 승인(ask) 대상이 됩니다.

// 시크릿/자격 증명으로 보이는 경로 (.env.example 같은 샘플은 제외)
const SECRET_RE = new RegExp(
  '(^|[\\\\/])(\\.ssh|\\.aws|\\.gnupg|\\.kube|\\.docker|\\.azure)([\\\\/]|$)' +
  '|(^|[\\\\/])(\\.env(\\.(?!example|sample|template)[^\\\\/]*)?|\\.npmrc|\\.pypirc|\\.git-credentials|\\.netrc' +
  '|id_rsa[^\\\\/]*|id_ed25519[^\\\\/]*|credentials(\\.json)?|secrets?\\.(json|ya?ml)|[^\\\\/]*\\.(pem|key|pfx|p12))$',
  'i',
);
// 에이전트가 쓰면 안 되는 곳: .git(훅 실행 가능), .claude(자기 설정/훅 변조)
const PROTECTED_RE = /(^|[\\/])(\.git|\.claude)([\\/]|$)/i;
const SENSITIVE_ENV_RE = /(\$env:|\benv:|printenv|ANTHROPIC_API_KEY|OFFICE_TOKEN|OFFICE_URL)/i;

// ───────────────────────── 경로 유틸 ─────────────────────────

/** 존재하지 않는 경로도 가장 가까운 존재하는 상위 디렉터리를 realpath 해서 정규화합니다. */
function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInside(root, target) {
  const rel = path.relative(realish(root), realish(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

const resolveIn = (worktree, p) => path.resolve(worktree, String(p));

function pathLike(tok) {
  if (/^(~|[A-Za-z]:[\\/]|\\\\)/.test(tok)) return true;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(tok)) return true;
  // '/s', '/b' 처럼 윈도우 스위치로 보이는 짧은 토큰은 경로로 보지 않음
  if (tok.startsWith('/')) return !(tok.length <= 3 && !tok.slice(1).includes('/'));
  return false;
}

function checkFilePath(p, ctx, write) {
  if (!p) return allow();
  const abs = resolveIn(ctx.worktree, p);
  const inWt = isInside(ctx.worktree, abs);
  const probe = inWt ? path.relative(ctx.worktree, abs) : abs;
  if (SECRET_RE.test(probe)) return deny('시크릿/자격 증명 파일은 접근할 수 없습니다.');
  if (!write) return inWt ? allow() : ask('worktree 밖의 경로를 읽으려 합니다.');
  if (PROTECTED_RE.test(probe)) return deny('.git / .claude 경로에는 쓸 수 없습니다.');
  if (!inWt) return deny('worktree 밖에는 쓸 수 없습니다.');
  const wp = ctx.role.writePaths;
  if (Array.isArray(wp)) {
    const ok = wp.some((sub) => isInside(path.join(ctx.worktree, sub), abs));
    if (!ok) return deny(`이 역할은 ${wp.length ? wp.join(', ') : '어떤 경로에도'} 쓸 수 없는 범위입니다.`);
  }
  return allow();
}

// ───────────────────────── Bash ─────────────────────────

const NEVER_VERBS = new Set([
  'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'wsl', 'sudo', 'su', 'runas', 'start',
  'invoke-expression', 'iex', 'eval', 'exec', 'source', 'format', 'diskpart', 'shutdown', 'reboot',
  'reg', 'regedit', 'schtasks', 'sc', 'net', 'netsh', 'icacls', 'takeown', 'chmod', 'chown',
  'ssh', 'scp', 'nc', 'ncat', 'telnet', 'ftp', 'env', 'printenv', 'taskkill', 'kill', 'pkill',
  'docker', 'kubectl', 'mklink', 'ln', 'certutil', 'bitsadmin', 'mshta', 'rundll32', 'wmic',
]);
const NETWORK_VERBS = new Set(['wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
const RM_VERBS = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri']);
const READ_VERBS = new Set([
  'ls', 'dir', 'pwd', 'cd', 'echo', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'rg', 'findstr',
  'sort', 'uniq', 'diff', 'which', 'where', 'tree', 'stat', 'file', 'get-content', 'get-childitem',
  'select-string', 'true', 'false', 'date', 'test', 'basename', 'dirname', 'printf', 'sleep', 'jq',
]);
const FILE_WRITE_VERBS = new Set(['mkdir', 'md', 'touch', 'cp', 'copy', 'mv', 'move', 'ren', 'rename']);
const NPM_LIKE = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const GIT_READ = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'shortlog', 'describe', 'grep',
  'cat-file', 'ls-tree', 'rev-list',
]);
const GIT_LOCAL_WRITE = new Set([
  'add', 'commit', 'checkout', 'switch', 'restore', 'branch', 'stash', 'mv', 'rm', 'tag', 'apply',
]);
const GIT_ASK = new Set([
  'clean', 'config', 'remote', 'fetch', 'pull', 'clone', 'merge', 'rebase', 'cherry-pick', 'revert',
  'submodule', 'worktree', 'gc', 'filter-branch', 'reflog', 'credential', 'archive', 'bisect',
]);

const GRADLE_TASKS = new Set([
  'test', 'build', 'check', 'assemble', 'classes', 'testclasses', 'compilejava', 'compiletestjava',
  'clean', 'tasks', 'dependencies', 'javadoc', 'spotlesscheck', 'spotlessapply', 'jar', 'bootjar',
]);
const MAVEN_PHASES = new Set([
  'validate', 'compile', 'test', 'package', 'verify', 'clean', 'test-compile', 'dependency:tree',
]);

function tokenize(seg) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(seg))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function verbOf(tok) {
  const norm = tok.replace(/\\/g, '/');
  return path.posix.basename(norm).toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '');
}

// 결과: { decision, reason, writes }  (writes: 파일 시스템을 바꿀 수 있는 명령인가 — 읽기 전용 역할 차단용)
const R = (r, writes) => ({ ...r, writes });

function evalGit(tokens, ctx) {
  let i = 1;
  while (tokens[i]?.startsWith('-')) {
    // `git -C <폴더> ...`: 작업 폴더 안의 하위 폴더(풀스택 작업의 backend/ frontend/ 등)를 가리킬 때만 허용한다
    if (tokens[i] === '-C' && tokens[i + 1] && tokens[i + 2] && !tokens[i + 1].startsWith('-') && !tokens[i + 1].startsWith('~') && !/[$`%]/.test(tokens[i + 1])
        && ctx?.worktree && isInside(ctx.worktree, resolveIn(ctx.worktree, tokens[i + 1]))) { i += 2; continue; }
    if (/^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path)/.test(tokens[i])) {
      return R(ask('git 이 다른 저장소/설정을 가리킬 수 있는 옵션을 사용합니다.'), true);
    }
    i++;
  }
  const sub = tokens[i];
  const args = tokens.slice(i + 1);
  if (!sub) return R(allow(), false);
  if (GIT_READ.has(sub)) return R(allow(), false);
  if (sub === 'push') {
    if (args.some((a) => /^(--force.*|-f|--mirror|--delete|-d|--prune)$/.test(a) || a.startsWith('+'))) {
      return R(deny('force push / 원격 삭제는 허용되지 않습니다.'), true);
    }
    return R(ask('원격 저장소로 push 하려 합니다.'), true);
  }
  if (sub === 'reset') {
    return R(args.includes('--hard') ? ask('git reset --hard 는 작업 내용을 지울 수 있습니다.') : allow(), true);
  }
  if (GIT_LOCAL_WRITE.has(sub)) return R(allow(), true);
  if (GIT_ASK.has(sub)) return R(ask(`git ${sub} 는 승인이 필요합니다.`), true);
  return R(ask(`알 수 없는 git 하위 명령: ${sub}`), true);
}

function evalNpmLike(verb, tokens, ctx) {
  const args = tokens.slice(1);
  const pos = args.filter((a) => !a.startsWith('-'));
  const sub = pos[0];
  if (!sub) {
    // `yarn` 단독 = install, `npm` 단독 = 도움말
    return verb === 'yarn' ? R(allow(), true) : R(allow(), false);
  }
  if (['publish', 'login', 'logout', 'adduser', 'token', 'owner', 'access', 'unpublish', 'deprecate', 'team', 'org'].includes(sub)) {
    return R(deny(`${verb} ${sub} 는 허용되지 않습니다.`), true);
  }
  if (['run', 'run-script', 'rum', 'urn'].includes(sub)) {
    const script = pos[1] ?? '';
    if (/^(dev|start|serve|watch|preview|deploy|publish|release|prod)/i.test(script)) {
      return R(ask(`장시간 실행/배포성 스크립트(${script})입니다.`), true);
    }
    return R(allow(), true);
  }
  if (['test', 't', 'tst', 'ci', 'clean-install'].includes(sub)) return R(allow(), true);
  if (['install', 'i'].includes(sub)) {
    return pos.length > 1 ? R(ask(`의존성 추가: ${pos.slice(1).join(' ')}`), true) : R(allow(), true);
  }
  if (['ls', 'list', 'outdated', 'why', 'explain'].includes(sub)) return R(allow(), false);
  if (sub === 'exec' || sub === 'x') return evalNpx(['npx', ...args.slice(args.indexOf(sub) + 1).filter((a) => a !== '--')], ctx);
  if (verb === 'yarn' && LOCAL_TOOLS[sub]) return evalTool(sub, args.slice(args.indexOf(sub) + 1)); // yarn vitest run
  if (sub === 'audit') return R(pos[1] === 'fix' ? ask('npm audit fix 는 의존성을 바꿉니다.') : allow(), pos[1] === 'fix');
  return R(ask(`${verb} ${sub} 는 승인이 필요합니다.`), true);
}

function evalGradleMaven(verb, tokens) {
  const isGradle = verb === 'gradlew' || verb === 'gradle';
  const flagAsk = isGradle
    ? new Set(['-I', '--init-script', '-c', '--settings-file', '-g', '--gradle-user-home', '-b', '--build-file', '-p', '--project-dir'])
    : new Set(['-f', '--file', '-s', '--settings', '-gs', '--global-settings']);
  const tasks = [];
  const args = tokens.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (flagAsk.has(a)) return R(ask(`${verb} 의 ${a} 옵션은 승인이 필요합니다.`), true);
    if (a === '-x' || a === '--exclude-task') { i++; continue; }
    if (a.startsWith('-')) continue;
    tasks.push(a);
  }
  const allowed = isGradle ? GRADLE_TASKS : MAVEN_PHASES;
  for (const t of tasks) {
    const name = (isGradle ? t.replace(/^.*:/, '') : t).toLowerCase();
    if (!allowed.has(name)) return R(ask(`${verb} ${t} 는 승인이 필요합니다.`), true);
  }
  return R(allow(), tasks.length > 0);
}

// ───────────────────────── 작업 폴더 안의 코드 실행 ─────────────────────────
// npm run <script> 는 이미 허용한다(에이전트가 package.json 을 고칠 수 있으니, 작업 폴더의 코드를 실행하는 것은 이미 믿는 범위).
// 그래서 같은 수준인 "작업 폴더 안의 파일 실행·테스트 실행·로컬에 설치된 도구"는 묻지 않는다.
// 계속 묻는 것: 인라인 코드(-e, -c — 명령만 보고 판단할 수 없음), 내려받기(로컬에 없는 npx 패키지), 의존성 추가,
// 배포·외부 서비스 도구, 끝나지 않는 개발 서버·감시 모드, 외부 네트워크.

const watchy = (args) => args.some((a) => /^(--watch(all)?|-w|--ui|watch|dev|serve|preview|start)$/i.test(a));

/** node: 버전·문법 검사·테스트 실행·작업 폴더 안 스크립트는 허용. 인라인 코드·REPL·디버거·모듈 주입은 승인 */
function evalNode(tokens) {
  const args = tokens.slice(1);
  if (!args.length) return R(ask('node REPL(또는 표준 입력으로 받은 코드) 실행입니다.'), true);
  for (const a of args) {
    if (/^(-e|--eval|-p|--print)(=|$)/.test(a) || /^-[a-zA-Z]*[ep]/.test(a) && !a.startsWith('--')) return R(ask('node 인라인 코드(-e/-p)는 내용을 확인해야 합니다.'), true);
    if (/^-[a-zA-Z]*[ri]/.test(a) && !a.startsWith('--')) return R(ask(`node ${a} 옵션(모듈 주입·대화형)은 승인이 필요합니다.`), true);
    if (/^(-i|--interactive)$/.test(a)) return R(ask('node 대화형 실행입니다.'), true);
    if (/^(-r|--require|--import|--loader|--experimental-loader|--inspect.*|--debug.*)(=|$)/.test(a)) return R(ask(`node ${a} 옵션은 승인이 필요합니다.`), true);
    if (a === '-' ) return R(ask('표준 입력으로 받은 코드 실행입니다.'), true);
    if (a === '--watch' || a.startsWith('--watch')) return R(ask('node --watch 는 끝나지 않습니다.'), true);
  }
  if (args.every((a) => /^(-v|--version|-h|--help)$/.test(a))) return R(allow(), false);
  // --test [경로...], --check 파일, 일반 스크립트 — 경로가 작업 폴더 밖이면 checkTokenPaths 가 따로 묻는다
  return R(allow(), true);
}

const PY_MODULES = new Set(['pytest', 'unittest', 'py_compile', 'compileall', 'mypy', 'ruff', 'black', 'flake8', 'pylint', 'doctest', 'isort']);
function evalPython(tokens) {
  const args = tokens.slice(1);
  if (!args.length) return R(ask('python REPL 실행입니다.'), true);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-[a-zA-Z]*c/.test(a) && !a.startsWith('--')) return R(ask('python 인라인 코드(-c)는 내용을 확인해야 합니다.'), true);
    if (/^-[a-zA-Z]+m/.test(a) && !a.startsWith('--')) return R(ask(`python ${a} 는 승인이 필요합니다.`), true); // -Im pytest 처럼 묶인 -m
    if (a === '-') return R(ask('표준 입력으로 받은 코드 실행입니다.'), true);
    if (a === '-m') {
      const mod = args[i + 1] ?? '';
      if (mod === 'pip') return evalPip(['pip', ...args.slice(i + 2)]);
      if (PY_MODULES.has(mod)) return R(allow(), true);
      return R(ask(`python -m ${mod} 는 승인이 필요합니다.`), true);
    }
    if (/^(-V|--version|-h|--help)$/.test(a)) return R(allow(), false);
    if (a.startsWith('-')) { if (a === '-X' || a === '-W') i++; continue; }
    return R(allow(), true); // 스크립트 파일 (작업 폴더 밖이면 경로 검사가 묻는다)
  }
  return R(ask('python 실행 대상을 확인할 수 없습니다.'), true);
}

function evalPip(tokens) {
  const sub = tokens.slice(1).find((a) => !a.startsWith('-')) ?? '';
  if (['list', 'show', 'freeze', 'check', '--version'].includes(sub) || tokens.includes('--version')) return R(allow(), false);
  if (sub === 'install' || sub === 'uninstall') return R(ask(`의존성 변경: pip ${tokens.slice(1).join(' ')}`), true);
  return R(ask(`pip ${sub} 는 승인이 필요합니다.`), true);
}

// 빌드 도구: 테스트·빌드·검사는 허용, 의존성 추가·배포는 승인/차단
const BUILD_CLIS = {
  go: { allow: new Set(['test', 'vet', 'build', 'fmt', 'version', 'list', 'run', 'doc']), deny: new Set() },
  cargo: { allow: new Set(['test', 'build', 'check', 'clippy', 'fmt', 'run', 'bench', 'doc', 'tree', 'metadata']), deny: new Set(['publish', 'login', 'yank', 'owner']) },
  dotnet: { allow: new Set(['build', 'test', 'run', 'format', 'restore', 'clean', '--version', '--info']), deny: new Set(['nuget']) },
  make: { allow: new Set(['test', 'tests', 'check', 'build', 'lint', 'fmt', 'format', 'typecheck', 'clean', 'all']), deny: new Set(['deploy', 'release', 'publish']) },
};
function evalBuildCli(verb, tokens) {
  const { allow: ok, deny: no } = BUILD_CLIS[verb];
  const args = tokens.slice(1);
  if (verb === 'make' && args.some((a) => a === '-f' || a.startsWith('--file') || a.startsWith('--makefile') || a.includes('='))) return R(ask('make -f / 변수 덮어쓰기(X=...)는 승인이 필요합니다.'), true);
  // 다른 프로그램을 끼워 실행시키는 옵션, 원격 패키지 실행
  if (verb === 'go' && args.some((a) => /^-(exec|toolexec|overlay)(=|$)/.test(a) || /@|^[a-z0-9-]+\.[a-z]{2,}\//i.test(a))) return R(ask('go 의 -exec/-toolexec 나 원격 패키지 실행은 승인이 필요합니다.'), true);
  if (verb === 'cargo' && args.some((a) => /^--config(=|$)|^-Z/.test(a))) return R(ask('cargo --config / -Z 는 승인이 필요합니다.'), true);
  const subs = verb === 'make' ? args.filter((a) => !a.startsWith('-') && !a.includes('=')) : [args.find((a) => !a.startsWith('-') || a === '--version' || a === '--info')].filter(Boolean);
  if (verb === 'make' && args.some((a, i) => args[i - 1] === '-C')) subs.splice(0, 1); // make -C dir target
  if (!subs.length) return R(ask(`${verb} 의 기본 동작은 승인이 필요합니다. 대상(test, build 등)을 지정하세요.`), true);
  for (const sub of subs) {
    if (no.has(sub)) return R(deny(`${verb} ${sub} 는 허용되지 않습니다.`), true);
    if (!ok.has(sub)) return R(ask(`${verb} ${sub} 는 승인이 필요합니다.`), true);
  }
  return R(allow(), true);
}

// 프로젝트에 설치해 두고 쓰는 개발 도구. 값: 하위 명령을 보고 묻는 이유(없으면 허용)를 돌려주는 함수
const sub0 = (args) => args.find((a) => !a.startsWith('-')) ?? '';
const onlySubs = (...ok) => (args) => (ok.includes(sub0(args)) ? null : `${sub0(args) || '(기본 동작)'} 은(는) 승인이 필요합니다 (허용: ${ok.join(', ')}).`);
const noWatch = (args) => (watchy(args) ? '감시 모드·개발 서버는 끝나지 않습니다.' : null);
const LOCAL_TOOLS = {
  tsc: noWatch, 'vue-tsc': noWatch, vitest: noWatch, jest: noWatch, mocha: noWatch, ava: noWatch,
  eslint: () => null, prettier: () => null, stylelint: () => null, oxlint: () => null, knip: () => null, 'svelte-check': noWatch,
  biome: onlySubs('check', 'lint', 'format', 'ci'),
  playwright: onlySubs('test'), cypress: onlySubs('run'),
  vite: onlySubs('build'), next: onlySubs('build', 'lint'), nuxt: onlySubs('build', 'typecheck', 'prepare', 'generate'),
  nuxi: onlySubs('build', 'typecheck', 'prepare', 'generate'), astro: onlySubs('check', 'build'),
  tsx: (args) => (args[0] === 'watch' || watchy(args) ? '감시 모드는 끝나지 않습니다.' : !args.some((a) => !a.startsWith('-')) ? 'tsx REPL 실행입니다.' : args.some((a) => /^(-e|--eval|-p|--print)$/.test(a)) ? '인라인 코드는 내용을 확인해야 합니다.' : null),
  pytest: () => null, mypy: () => null, ruff: (args) => (['check', 'format', ''].includes(sub0(args)) ? null : `ruff ${sub0(args)} 는 승인이 필요합니다.`), black: () => null, flake8: () => null, pylint: () => null,
};
function evalTool(name, args) {
  const why = LOCAL_TOOLS[name](args);
  return why ? R(ask(`${name}: ${why}`), true) : R(allow(), true);
}

/** 작업 폴더(또는 바로 아래 하위 폴더 — 풀스택)의 node_modules/.bin 에 설치돼 있는지 */
function localBin(ctx, name) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) return false;
  let dirs = [ctx.worktree];
  try { dirs = dirs.concat(fs.readdirSync(ctx.worktree, { withFileTypes: true }).filter((d) => d.isDirectory() && !/^(node_modules|\.git)$/.test(d.name)).slice(0, 20).map((d) => path.join(ctx.worktree, d.name))); } catch { /* 폴더 없음 */ }
  return dirs.some((d) => ['', '.cmd', '.ps1'].some((ext) => fs.existsSync(path.join(d, 'node_modules', '.bin', name + ext))));
}

/** npx: 로컬에 설치된 도구만(내려받지 않음), 그리고 그 도구의 규칙을 따른다 */
function evalNpx(tokens, ctx) {
  const args = tokens.slice(1);
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (/^(-y|--yes|-p|--package|-c|--call)(=|$)/.test(args[i])) return R(ask(`npx ${args[i]} 는 패키지를 내려받거나 인라인 명령을 실행합니다.`), true);
  }
  const name = args[i];
  if (!name) return R(ask('npx 실행 대상이 없습니다.'), true);
  if (!localBin(ctx, name.replace(/@[^/]*$/, ''))) return R(ask(`npx ${name}: 작업 폴더에 설치돼 있지 않아 내려받아 실행합니다.`), true);
  if (!LOCAL_TOOLS[name]) return R(ask(`npx ${name} 는 승인이 필요합니다(허용 목록에 없는 로컬 도구).`), true);
  return evalTool(name, args.slice(i + 1));
}

/** curl: localhost(내 개발 서버) 확인만 허용. 외부 주소·우회 옵션은 승인 */
const CURL_VALUE_FLAGS = new Set(['-H', '--header', '-X', '--request', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json',
  '-A', '--user-agent', '-e', '--referer', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '-b', '--cookie', '-u', '--user', '-F', '--form', '-o', '--output', '-T', '--upload-file', '--retry']);
const CURL_ASK_FLAGS = /^(-K|--config|-x|--proxy|--preproxy|--socks.*|--resolve|--connect-to|-L|--location|--dns-servers|--doh-url|--unix-socket|--abstract-unix-socket)(=|$)/;
const LOCAL_URL = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$|\?)/i;
function evalCurl(tokens) {
  const args = tokens.slice(1);
  const urls = [];
  let writes = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (CURL_ASK_FLAGS.test(a)) return R(ask(`curl ${a} 는 다른 주소로 연결될 수 있어 승인이 필요합니다.`), true);
    if (a === '-o' || a === '--output' || a === '-O' || a === '--remote-name' || a.startsWith('--output=')) writes = true;
    if (a === '--url') { urls.push(args[++i] ?? ''); continue; }
    if (a.startsWith('--url=')) { urls.push(a.slice(6)); continue; }
    if (CURL_VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    urls.push(a);
  }
  if (!urls.length) return R(ask('curl 대상 주소가 없습니다.'), true);
  if (!urls.every((u) => LOCAL_URL.test(u))) return R(ask('네트워크 다운로드/전송 명령입니다(localhost 가 아닌 주소).'), true);
  return R(allow(), writes);
}

function evalSegment(tokens, ctx) {
  const head = tokens[0];
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) return R(ask('환경변수를 지정하는 명령입니다.'), true);
  const hasSep = /[\\/]/.test(head);
  if (hasSep && !/^\.[\\/]/.test(head)) return R(ask('경로를 직접 지정한 실행 파일입니다.'), true);
  const verb = verbOf(head);

  if (NEVER_VERBS.has(verb)) return R(deny(`허용되지 않는 명령입니다: ${verb}`), true);
  if (NETWORK_VERBS.has(verb)) return R(ask('네트워크 다운로드/전송 명령입니다.'), true);

  if (RM_VERBS.has(verb)) {
    const risky = tokens.slice(1).some((t) => /^(-[a-zA-Z]*[rRfF][a-zA-Z]*|--recursive|--force|\/[sSqQ]|-recurse|-force)$/i.test(t));
    return R(risky ? deny('재귀/강제 삭제는 허용되지 않습니다.') : ask('파일 삭제는 승인이 필요합니다.'), true);
  }
  if (verb === 'git') return evalGit(tokens, ctx);
  if (NPM_LIKE.has(verb)) return evalNpmLike(verb, tokens, ctx);
  if (['npx', 'pnpx', 'bunx'].includes(verb)) return evalNpx(tokens, ctx);
  if (verb === 'node') return evalNode(tokens);
  if (['python', 'python3', 'py'].includes(verb)) return evalPython(tokens);
  if (verb === 'pip' || verb === 'pip3') return evalPip(tokens);
  if (verb === 'curl') return evalCurl(tokens);
  if (BUILD_CLIS[verb]) return evalBuildCli(verb, tokens);
  if (LOCAL_TOOLS[verb]) return evalTool(verb, tokens.slice(1));
  if (['gradlew', 'gradle', 'mvnw', 'mvn'].includes(verb)) return evalGradleMaven(verb, tokens);
  if (['java', 'deno', 'bun'].includes(verb)) return R(ask('임의 스크립트/프로그램 실행입니다.'), true);

  if (verb === 'find') {
    const bad = tokens.some((t) => ['-delete', '-exec', '-execdir', '-ok', '-fprint', '-fprintf'].includes(t));
    return R(bad ? ask('find 가 삭제/실행 옵션을 사용합니다.') : allow(), false);
  }
  if (verb === 'sed') {
    const inplace = tokens.some((t) => /^(-i|--in-place)/.test(t) || /^-[a-zA-Z]*i/.test(t) && !t.startsWith('--'));
    const scriptIdx = new Set();
    const why = sedUnsafe(tokens, scriptIdx);
    // 위험한 스크립트는 파일을 쓸 수 있는 명령으로 본다 (읽기 전용 역할이면 deny)
    if (why) return R(ask(why), true);
    // 안전하다고 해석된 스크립트는 파일을 건드리지 않으므로 경로 검사에서 뺀다 ('/start/,/end/p' 의 /…/ 나 '$a …' 를 경로·변수로 오인하지 않게)
    return { ...R(allow(), inplace), skipPathIdx: scriptIdx };
  }
  if (READ_VERBS.has(verb)) return R(allow(), false);
  if (FILE_WRITE_VERBS.has(verb)) return R(allow(), true);
  return R(ask(`분류되지 않은 명령입니다: ${verb}`), true);
}

// ───────────────────────── sed ─────────────────────────
// sed 스크립트는 셸 실행(e, s///e), 임의 경로 쓰기(w, W, s///w), 임의 경로 읽기(r, R)를 할 수 있다.
// 그래서 스크립트를 해석해 아래의 안전한 명령으로만 이루어졌을 때만 허용하고, 나머지(해석 못 한 것 포함)는 사람 승인.
const SED_SIMPLE_CMDS = new Set(['p', 'P', 'd', 'D', 'n', 'N', 'g', 'G', 'h', 'H', 'x', 'l', '=', 'z', 'q', 'Q', 'F']);
const SED_SHORT_FLAGS = new Set(['n', 'E', 'r', 's', 'u', 'z']);
const SED_LONG_OPTS = /^--(quiet|silent|regexp-extended|separate|unbuffered|null-data|posix|debug|in-place(=.*)?|line-length=\d+)$/;

/** 문제가 없으면 null, 있으면 사람 승인 사유 */
function sedUnsafe(tokens, scriptIdx = new Set()) {
  if (tokens.includes('--sandbox')) return null; // GNU sed 가 e/w/r 을 스스로 거부한다
  // GNU sed 는 옵션이 파일 뒤에 와도 받아들인다(`sed 's/a/b/' f -e '1e …'` 이면 앞의 것은 파일이 된다).
  // 그래서 끝까지 훑어 -e 가 하나라도 있으면 -e 들이 스크립트, 없으면 첫 번째 일반 인자가 스크립트다.
  const scripts = [], operands = []; // operands: [토큰, 인덱스]
  let sawScriptOpt = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') { for (let j = i + 1; j < tokens.length; j++) operands.push([tokens[j], j]); break; }
    if (t.startsWith('--')) {
      if (/^--(expression)=/.test(t)) { // --expression='…' 는 토큰에 따옴표가 남아 있다
        scriptIdx.add(i); scripts.push(t.slice(t.indexOf('=') + 1).replace(/^'([^']*)'$|^"([^"]*)"$/, (_, a, b) => a ?? b)); sawScriptOpt = true; continue;
      }
      if (t === '--expression') { if (tokens[i + 1] == null) return 'sed 스크립트가 없습니다.'; scriptIdx.add(i + 1); scripts.push(tokens[++i]); sawScriptOpt = true; continue; }
      if (/^--file(=|$)/.test(t)) return 'sed 가 스크립트 파일(-f)을 읽습니다. 내용을 확인할 수 없습니다.';
      if (SED_LONG_OPTS.test(t)) continue;
      return `알 수 없는 sed 옵션입니다: ${t}`;
    }
    if (t.startsWith('-') && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const f = t[k];
        if (f === 'e') { const rest = t.slice(k + 1); if (rest) { scriptIdx.add(i); scripts.push(rest); } else { if (tokens[i + 1] == null) return 'sed 스크립트가 없습니다.'; scriptIdx.add(i + 1); scripts.push(tokens[++i]); } sawScriptOpt = true; break; }
        if (f === 'f') return 'sed 가 스크립트 파일(-f)을 읽습니다. 내용을 확인할 수 없습니다.';
        if (f === 'i') break; // -i[접미사]
        if (f === 'l') { if (!t.slice(k + 1) && /^\d+$/.test(tokens[i + 1] ?? '')) i++; break; }
        if (!SED_SHORT_FLAGS.has(f)) return `알 수 없는 sed 옵션입니다: -${f}`;
      }
      continue;
    }
    operands.push([t, i]);
  }
  if (!sawScriptOpt) { if (!operands.length) return 'sed 스크립트가 없습니다.'; scriptIdx.add(operands[0][1]); scripts.push(operands[0][0]); }
  for (const s of scripts) { const why = sedScriptUnsafe(s); if (why) return why; }
  return null;
}

function sedScriptUnsafe(s) {
  let i = 0, depth = 0;
  const bad = (what) => `sed 스크립트에 ${what}이(가) 있어 자동 허용할 수 없습니다.`;
  const unknown = () => 'sed 스크립트를 해석할 수 없어 자동 허용할 수 없습니다.';
  // 구분자 d 로 끝나는 부분을 읽는다 (\ 다음 글자는 건너뜀). 끝나지 않으면 false
  const until = (d) => { while (i < s.length) { const c = s[i++]; if (c === '\\') { i++; continue; } if (c === d) return true; if (c === '\n' && d !== '\n') return false; } return false; };
  const addr = () => {
    if (/[0-9]/.test(s[i] ?? '')) { while (/[0-9~]/.test(s[i] ?? '')) i++; return true; }
    if (s[i] === '$') { i++; return true; }
    if (s[i] === '/' || s[i] === '\\') {
      let d = '/';
      if (s[i] === '\\') { d = s[i + 1]; if (!d || d === '\n' || d === '\\') return false; i++; }
      i++;
      if (!until(d)) return false;
      while (s[i] === 'I' || s[i] === 'M') i++;
      return true;
    }
    return true; // 주소 없음
  };
  while (i < s.length) {
    while (/[\s;]/.test(s[i] ?? '')) i++;
    if (i >= s.length) break;
    if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (s[i] === '}') { if (--depth < 0) return unknown(); i++; continue; }
    if (!addr()) return unknown();
    if (s[i] === ',') { i++; if (s[i] === '+' || s[i] === '~') { i++; while (/[0-9]/.test(s[i] ?? '')) i++; } else if (!addr()) return unknown(); }
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] === '!') { i++; while (s[i] === ' ' || s[i] === '\t') i++; }
    const c = s[i++];
    if (c === undefined) return unknown();
    if (c === '{') { depth++; continue; }
    if (c === 's' || c === 'y') {
      const d = s[i++];
      if (!d || d === '\n' || d === '\\') return unknown();
      if (!until(d) || !until(d)) return unknown();
      if (c === 's') {
        while (i < s.length && /[gpiImM0-9]/.test(s[i])) i++;
        if (s[i] === 'e') return bad('셸 실행(s///e)');
        if (s[i] === 'w' || s[i] === 'W') return bad('파일 쓰기(s///w)');
      }
    } else if (SED_SIMPLE_CMDS.has(c)) {
      if (c === 'q' || c === 'Q' || c === 'l') { while (s[i] === ' ') i++; while (/[0-9]/.test(s[i] ?? '')) i++; }
    } else if (c === 'a' || c === 'i' || c === 'c') {
      // 덧붙일 글자: 줄 끝까지(\ + 줄바꿈이면 다음 줄로 이어짐). 글자일 뿐이라 안전
      while (i < s.length && s[i] !== '\n') { if (s[i] === '\\') i++; i++; }
      continue;
    } else if (c === ':' || c === 'b' || c === 't' || c === 'T') {
      while (i < s.length && s[i] !== ';' && s[i] !== '\n' && s[i] !== '}') i++; // 라벨
      continue;
    } else if (c === 'e') return bad('셸 실행(e)');
    else if (c === 'w' || c === 'W') return bad('파일 쓰기(w)');
    else if (c === 'r' || c === 'R') return bad('파일 읽기(r)');
    else return unknown();
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i < s.length && s[i] !== ';' && s[i] !== '\n' && s[i] !== '}' && s[i] !== '#') return unknown();
  }
  return depth === 0 ? null : unknown();
}

/** 토큰 중 경로처럼 보이는 것을 검사합니다. 쓰기 명령이면 worktree 밖은 deny, 아니면 ask. */
function checkTokenPaths(tokens, ctx, writes) {
  const out = [];
  for (let tok of tokens.slice(1)) {
    if (/\$[A-Za-z_{(]|%[A-Za-z_]+%/.test(tok)) {
      out.push(ask('변수 확장이 포함되어 경로를 확인할 수 없습니다.'));
      continue;
    }
    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=');
      if (eq === -1) continue;
      tok = tok.slice(eq + 1);
    }
    if (SECRET_RE.test(tok)) {
      out.push(deny('시크릿/자격 증명 파일은 접근할 수 없습니다.'));
      continue;
    }
    // 상대경로(.claude/x)로 보호 디렉터리를 건드리는 쓰기도 막아야 하므로 pathLike 검사보다 먼저 확인
    if (writes && PROTECTED_RE.test(tok)) {
      out.push(deny('.git / .claude 경로에는 쓸 수 없습니다.'));
      continue;
    }
    if (!pathLike(tok)) continue;
    const abs = resolveIn(ctx.worktree, tok.replace(/^~/, '/__home__'));
    if (tok.startsWith('~') || !isInside(ctx.worktree, abs)) {
      out.push(writes ? deny('worktree 밖의 경로를 건드리는 쓰기 명령입니다.') : ask('worktree 밖의 경로를 사용합니다.'));
    } else if (writes && PROTECTED_RE.test(path.relative(ctx.worktree, abs))) {
      out.push(deny('.git / .claude 경로에는 쓸 수 없습니다.'));
    }
  }
  return out;
}

function splitRedirects(tokens) {
  const rest = [];
  const targets = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    let m;
    if ((m = /^\d*>>?$/.exec(t))) { if (tokens[i + 1]) targets.push(tokens[++i]); continue; }
    if ((m = /^\d*>>?(.+)$/.exec(t))) { targets.push(m[1]); continue; }
    if (/^<+$/.test(t)) { i++; continue; }
    rest.push(t);
  }
  return { rest, targets };
}

const RANK = { allow: 0, ask: 1, deny: 2 };
function worst(results) {
  let top = allow();
  for (const r of results) if (RANK[r.decision] > RANK[top.decision] || (RANK[r.decision] === RANK[top.decision] && !top.reason && r.reason)) top = r;
  return top;
}

// "$(cat <<'EOF' ... EOF\n)" — 따옴표로 감싼 구분자의 히어독은 본문이 확장되지 않으므로 cat 이 글자 그대로 내놓는다.
// Claude Code 가 여러 줄 커밋 메시지를 쓸 때의 기본 형식이라, 이 모양과 정확히 같을 때만 평범한 글자로 취급한다.
// (<<- 가 아니면 구분자 줄 앞에 공백을 허용하지 않는다. 본문은 처음 나오는 구분자 줄에서 끝난다 — bash 와 같다)
const SAFE_HEREDOC_SUB = /\$\(cat <<(-?)(['"])([A-Za-z_][A-Za-z0-9_]*)\2[ \t]*\r?\n((?:[^\n]*\r?\n)*?)(\t*)\3\r?\n[ \t]*\)/y;
const HEREDOC_PLACEHOLDER = 'HEREDOC_TEXT';
function safeHeredocAt(cmd, i) {
  SAFE_HEREDOC_SUB.lastIndex = i;
  const m = SAFE_HEREDOC_SUB.exec(cmd);
  if (!m) return 0;
  const [all, dash, , delim, body, tabs] = m;
  if (!dash && tabs) return 0; // <<EOF 는 들여쓴 구분자 줄로 끝나지 않는다
  // 정규식이 앞쪽 구분자 줄을 건너뛰고 뒤쪽까지 먹었다면(그 사이 명령 숨기기) 거부한다
  const ends = body.split('\n').some((l) => (dash ? l.replace(/^\t+/, '') : l).replace(/\r$/, '') === delim);
  return ends ? 0 : all.length;
}

// 히어독 연산자: 구분자를 따옴표로 감싼 경우(<<'EOF', <<"EOF")만 — 본문이 확장되지 않는 순수한 입력 데이터다.
// (<<EOF 처럼 따옴표가 없으면 본문에서 $(...) 등이 실행되므로 예전처럼 본문 줄도 명령으로 분석한다)
const QUOTED_HEREDOC_OP = /<<(-?)[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\2/y;

/**
 * 셸 명령을 따옴표를 고려해 개별 명령(segment)으로 나눈다.
 * 따옴표 안의 줄바꿈·; | & 는 글자일 뿐 명령 구분자가 아니다 (예: 여러 줄 커밋 메시지).
 * 따옴표로 감싼 구분자의 히어독 본문은 명령의 표준 입력 데이터이므로 분석 대상에서 뺀다
 * (예: git commit -F - <<'EOF' ...). 히어독을 받는 명령 자체는 그대로 검사한다.
 * 확신할 수 없는 문법(닫히지 않은 따옴표·히어독, $'...')은 error 를 돌려 사람 승인으로 보낸다.
 * @returns {{segments: string[], text: string} | {error: string}}
 */
function splitCommand(cmd) {
  const segments = [];
  let cur = '', text = '', q = null; // q: 지금 열려 있는 따옴표 (null | "'" | '"')
  const heredocs = []; // 이번 줄에서 시작된, 다음 줄부터 본문이 올 히어독 [{ delim, dash }]
  const emit = (s) => { cur += s; text += s; };
  const cut = () => { if (cur.trim()) segments.push(cur.trim()); cur = ''; text += '\n'; };
  // pos 는 줄바꿈 바로 다음 위치. 히어독 본문을 bash 와 똑같이(구분자와 정확히 같은 첫 줄까지) 건너뛴다.
  const skipBodies = (pos) => {
    for (const { delim, dash } of heredocs.splice(0)) {
      for (;;) {
        if (pos > cmd.length) return -1;
        let end = cmd.indexOf('\n', pos); if (end === -1) end = cmd.length;
        let line = cmd.slice(pos, end).replace(/\r$/, '');
        if (dash) line = line.replace(/^\t+/, '');
        pos = end + 1;
        if (line === delim) break;
      }
    }
    return pos;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") { emit(c); if (c === "'") q = null; continue; } // 작은따옴표 안에는 이스케이프가 없다
    if (c === '$') {
      if (q === null && cmd[i + 1] === "'") return { error: "$'...' 형식의 문자열은 자동 분석할 수 없습니다." };
      const len = safeHeredocAt(cmd, i);
      if (len) { emit(HEREDOC_PLACEHOLDER); i += len - 1; continue; }
      emit(c); continue;
    }
    if (c === '\\' && i + 1 < cmd.length) {
      if (q === null && cmd[i + 1] === '\n') { emit(' '); i++; continue; } // 줄 이어 쓰기
      emit(c + cmd[i + 1]); i++; continue;
    }
    if (q === '"') { emit(c); if (c === '"') q = null; continue; }
    if (c === "'" || c === '"') { q = c; emit(c); continue; }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      QUOTED_HEREDOC_OP.lastIndex = i;
      const m = QUOTED_HEREDOC_OP.exec(cmd);
      if (m) { heredocs.push({ dash: m[1] === '-', delim: m[3] }); emit(' '); i += m[0].length - 1; continue; }
    }
    if (c === '\n' && heredocs.length) {
      cut();
      const next = skipBodies(i + 1);
      if (next < 0) return { error: '히어독이 끝나지 않아 자동 분석할 수 없습니다.' };
      i = next - 1; continue;
    }
    if (c === '\n' || c === '\r' || c === ';' || c === '&' || c === '|') { cut(); continue; }
    emit(c);
  }
  if (q) return { error: '따옴표가 닫히지 않아 자동 분석할 수 없습니다.' };
  if (heredocs.length) return { error: '히어독이 끝나지 않아 자동 분석할 수 없습니다.' };
  cut();
  return { segments, text };
}

function decideBash(command, ctx) {
  if (typeof command !== 'string' || !command.trim()) return deny('빈 명령입니다.');
  const mode = ctx.role.bash || 'full';
  if (mode === 'none') return deny('이 역할은 셸 명령을 사용할 수 없습니다.');
  if (SENSITIVE_ENV_RE.test(command)) return deny('환경변수/자격 증명을 읽는 명령은 허용되지 않습니다.');

  const parsed = splitCommand(command.replace(/\d*>&\d+/g, ' '));
  if (parsed.error) return ask(parsed.error);
  const results = [];
  if (/\$\(|`|<\(|>\(/.test(parsed.text)) results.push(ask('명령 치환이 포함되어 자동 분석할 수 없습니다.'));

  const segments = parsed.segments;
  if (!segments.length) return deny('빈 명령입니다.');

  for (const seg of segments) {
    const { rest, targets } = splitRedirects(tokenize(seg));
    if (!rest.length) continue;
    const r = evalSegment(rest, ctx);
    results.push(r);
    if (r.decision !== 'deny') results.push(...checkTokenPaths(r.skipPathIdx ? rest.filter((_, i) => !r.skipPathIdx.has(i)) : rest, ctx, r.writes));
    for (const t of targets) {
      if (/^(\/dev\/null|nul)$/i.test(t)) continue;
      const w = checkFilePath(t, ctx, true);
      results.push(w);
      if (w.decision === 'allow' && mode === 'readonly') results.push(deny('읽기 전용 역할은 리다이렉트로 파일을 쓸 수 없습니다.'));
    }
    if (mode === 'readonly' && r.writes && r.decision !== 'deny') {
      results.push(deny('이 역할은 읽기 전용 명령만 사용할 수 있습니다.'));
    }
  }
  return worst(results);
}

// ───────────────────────── 공개 API ─────────────────────────

/**
 * @param {string} tool   도구 이름 (Bash, Read, Edit, ...)
 * @param {object} input  도구 입력
 * @param {{worktree:string, role?:object}} ctx
 * @returns {{decision:'allow'|'ask'|'deny', reason:string}}
 */
export function decide(tool, input, ctx) {
  input = input && typeof input === 'object' ? input : {};
  if (!ctx?.worktree) return deny('worktree 정보가 없어 판단할 수 없습니다.');
  ctx = { worktree: ctx.worktree, role: ctx.role || {} };

  if (tool === 'Bash') return decideBash(input.command, ctx);

  if (WRITE_TOOLS.has(tool)) {
    return checkFilePath(input.file_path ?? input.notebook_path ?? input.path, ctx, true);
  }
  if (READ_TOOLS.has(tool)) {
    const candidates = [input.file_path, input.path, input.notebook_path];
    if (tool === 'Glob' && typeof input.pattern === 'string' && path.isAbsolute(input.pattern)) candidates.push(input.pattern);
    return worst(candidates.filter(Boolean).map((p) => checkFilePath(p, ctx, false)));
  }
  if (WEB_TOOLS.has(tool) || META_TOOLS.has(tool)) return allow();
  if (typeof tool === 'string' && tool.startsWith('mcp__')) return ask(`MCP 도구 호출: ${tool}`);
  return ask(`분류되지 않은 도구: ${tool}`);
}

/** UI/로그용 한 줄 요약 */
export function summarize(tool, input) {
  input = input && typeof input === 'object' ? input : {};
  const s = tool === 'Bash'
    ? input.command
    : input.file_path ?? input.notebook_path ?? input.path ?? input.url ?? input.query ?? input.pattern ?? JSON.stringify(input);
  return `${tool}: ${String(s ?? '').replace(/\s+/g, ' ').slice(0, 300)}`;
}
