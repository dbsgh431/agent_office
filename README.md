# Agent Office (로컬)

내 컴퓨터에서 **Claude Code 세션 여러 개를 "에이전트"로 띄우고**, 한 화면에서 관제하며 **위험한 행동은 결재함에서 사람이 승인**하게 하는 로컬 도구입니다.
여러 에이전트를 **병렬로 돌리면서 각자의 작업 상태를 한눈에 보고, 결과를 검토해 머지/폐기까지** 하는 것이 목적입니다.

```
브라우저(대시보드) ──REST/SSE──▶ 로컬 서버(Node, SQLite) ◀──HTTP── 훅 스크립트 ◀── claude -p (에이전트 N개)
                                     │                                                  ▲
                                     └── git worktree 생성 / 프로세스 실행 ──────────────┘
```

- 에이전트 1개 = `claude -p` 프로세스 1개 + 전용 **git worktree**(`agent/<id>` 브랜치).
- 모든 도구 호출(Bash, 파일 편집, 웹 등)이 **PreToolUse 훅**을 거쳐 서버로 가고, 서버의 정책 엔진이 `allow` / `deny` / `ask(사람 승인)`을 결정합니다.
- `ask` 이면 훅 요청을 붙잡아 두고 대시보드 **결재함**에 띄웁니다. 승인/거부하면 에이전트가 이어서 진행합니다.
- 서버에 연결할 수 없으면 훅은 **거부(fail-closed)** 합니다.
- 의존성 설치 없음(`npm install` 불필요). Node 22.13+ 만 있으면 됩니다.

## 화면 구성

위쪽 **요약 바**에 실행 중(`현재/한도`) · 대기 · 승인 대기 · 확인 필요 · 누적 비용이 항상 보입니다.

- **보드 (기본 화면)**: 작업(에이전트)이 상태별 열로 나뉩니다.
  | 열 | 의미 |
  |---|---|
  | 대기 | 동시 실행 한도(기본 3명)를 넘어서 순서를 기다리는 작업. 자리가 나면 자동 시작, 언제든 취소 가능 |
  | 진행 중 | 실행 중. 지금 하는 일, 경과 시간, 비용, 도구 호출 수(🔧)와 차단된 호출 수(🚫) |
  | 승인 대기 | 사람 승인을 기다리는 중 (실제 승인은 오른쪽 **결재함**에서) |
  | 확인 필요 | 끝났지만 아직 머지/폐기하지 않은 작업. 변경 파일 수, +/− 줄 수, 커밋 수, **미커밋 파일 수**가 카드에 표시됨 |
  | 마감 | 머지됨 / 폐기됨 / 정리됨 |
- **상세 패널** (카드를 클릭): *개요*(지시 내용, 최종 응답/실패 원인, 브랜치·기준 커밋) · *변경 내용*(커밋 목록, 파일 목록, 파일별 diff) · *로그*(그 작업만의 이벤트). 하단에서 **머지 / 폐기 / 중지**.
- **오피스 탭**: 2D 평면도. 책상 = 작업 중, 자료실 = 조사 중, 결재함 앞 = 승인 대기, 휴게실 = 끝났지만 확인이 필요한 작업. 머지/폐기하면 퇴근합니다. 분위기용 보조 화면이고, 관리는 보드에서 합니다.
- **결재함 / 활동 로그** (오른쪽, 스크롤해도 따라옴): 로그 줄을 클릭하면 해당 작업의 상세가 열립니다.
- **🔔 알림**: 켜면 승인이 필요할 때(소리 포함), 작업이 끝나거나 실패했을 때 브라우저 알림을 보냅니다. 탭 제목에도 승인 대기 건수가 표시됩니다.
- **새 작업**: "여러 작업을 한 번에"를 체크하면 빈 줄로 구분한 덩어리마다 별도 에이전트로 접수합니다.

### 결과 검토 → 머지 흐름

1. 작업이 끝나면 **확인 필요** 열로 옵니다. 카드를 눌러 *변경 내용*에서 diff 를 확인합니다.
2. **머지**: 작업을 시작할 때의 브랜치(예: `main`)에 `--no-ff` 로 머지합니다.
   - 에이전트가 커밋하지 않고 남긴 파일이 있으면 목록을 보여 주고 확인을 받은 뒤 자동 커밋해서 포함합니다.
   - 저장소에 다른 브랜치가 체크아웃돼 있거나 커밋 안 된 변경이 있으면 **거부**합니다(내 작업을 덮어쓰지 않기 위해).
   - 충돌이 나면 머지를 취소(abort)해서 저장소를 원래대로 두고, 충돌 파일을 알려 줍니다. 에이전트의 브랜치/작업 폴더는 그대로 남습니다.
   - 성공하면 작업 폴더와 브랜치를 정리합니다.
3. **폐기**: 작업 폴더와 브랜치(`agent/…`)를 삭제합니다. 되돌릴 수 없습니다.

### 이어서 지시 (후속 작업)

끝난 작업의 카드/상세 패널에서 **이어서 지시**를 누르면 새 에이전트가 앞 작업의 브랜치 상태에서 시작합니다(브랜치가 이미 정리됐으면 현재 HEAD 에서).
- 역할을 바꿀 수 있습니다. 예) 개발자 작업 → 리뷰어로 이어서 지시.
- 앞 작업의 지시와 최종 응답이 "이전 작업 기록 (참고용)"으로 전달됩니다(지시문이 아닌 참고 자료로 표시).
- 앞 작업에 커밋 안 된 파일이 있으면 목록을 보여 주고, 동의하면 자동 커밋 후 이어갑니다.
- 한 작업에는 열린 후속 작업을 하나만 둘 수 있고, 후속 작업이 열려 있는 동안 앞 작업은 폐기할 수 없습니다.
- 후속 작업을 머지하면 아직 머지 전인 앞 작업도 함께 마감됩니다(변경이 이미 포함되어 있으므로).
- 이 기능은 `claude --resume` 이 아니라 **브랜치 + 요약 전달 방식**입니다(세션 저장 없이 동작).

### 승인 규칙

결재함의 승인 카드에는 버튼이 네 개 있습니다: **승인**(이번 한 번) · **이 작업 동안 허용**(작업이 끝나면 사라짐) · **항상 허용…**(`<데이터 폴더>/rules.json` 에 저장) · **거부**.
- 규칙은 정책이 *승인 요청(ask)* 으로 분류한 호출에만 적용됩니다. **정책이 거부(deny)하는 명령은 어떤 규칙으로도 허용되지 않습니다.**
- 기본은 명령 전체가 정확히 같을 때만 허용합니다. Bash 는 "항상 허용"에서 앞부분(2단어 이상, 단어 경계)만 남겨 `./gradlew test` 로 시작하는 명령을 허용할 수 있지만, `; & | < > ` $ ( )` 나 줄바꿈이 들어 있는 명령에는 적용되지 않습니다.
- 사이드바의 **저장된 승인 규칙**에서 삭제할 수 있습니다.

### 풀스택 작업 (백엔드 + 프론트를 한 작업으로)

`office.config.example.json` 을 `office.config.json` 으로 복사해서 고치세요(서버 폴더에 두거나 `OFFICE_CONFIG` 환경변수로 경로 지정). 이 파일이 있으면 `OFFICE_REPO` 는 쓰지 않습니다. 예시 파일에는 `fullstack`(백엔드+프론트) 프로젝트 하나만 들어 있습니다. 프로젝트가 하나면 새 작업 폼에 프로젝트 선택이 나오지 않고 모든 작업이 풀스택으로 돌아갑니다.

**풀스택 프로젝트는 `repos` 로 저장소를 나열합니다.**

```json
{ "id": "fullstack", "name": "풀스택",
  "repos": [
    { "dir": "backend",  "repo": "C:/work/backend" },
    { "dir": "frontend", "repo": "C:/work/frontend", "copy": [".env"], "setup": ["npm ci"] } ],
  "promptHeader": "..." }
```

- 작업 하나가 시작되면 작업 폴더 아래에 `backend/`, `frontend/` 가 **각 저장소의 worktree**로 만들어지고(브랜치 이름은 같은 `agent/<id>`), 에이전트는 그 상위 폴더에서 실행되어 두 쪽을 함께 보고 고칩니다. 최상위 폴더 자체는 git 저장소가 아니라서, 커밋은 저장소마다 따로(`git -C backend commit`) 합니다. 이 안내는 에이전트 프롬프트에 자동으로 들어갑니다.
- **변경 보기**의 파일 경로 앞에 `backend/…`, `frontend/…` 가 붙고, 커밋 목록에도 저장소 이름이 표시됩니다.
- **머지는 전부 하거나 전부 안 합니다.** 먼저 모든 저장소의 상태(기준 브랜치 체크아웃, 커밋 안 된 변경)와 충돌 가능성(`git merge-tree`, git 2.38 이상)을 점검하고, 하나라도 문제가 있으면 아무것도 머지하지 않습니다. 점검 뒤 실제 머지 중에 한 저장소가 실패하면, 먼저 머지된 저장소도 머지 직전 상태로 되돌립니다. 에이전트가 안 건드린 저장소는 머지 없이 정리만 합니다.
- 폐기·정리·이어서 지시도 모든 저장소에 함께 적용됩니다. 작업 폴더 최상위(저장소 밖)에 만든 파일은 결과에 포함되지 않습니다.
- `dir` 는 저장소가 둘 이상일 때 필수입니다(영문/숫자/`._-`). 저장소가 하나인 프로젝트는 `"repo": "..."` 를 프로젝트에 바로 쓰면 되고, 예전과 똑같이 동작합니다.

**프로젝트·저장소 설정 항목**

| 항목 | 설명 |
|---|---|
| `id` / `name` | 영문 소문자·숫자·하이픈 id, 화면에 보이는 이름 |
| `repo` | 저장소 경로. Windows 에서는 `C:/work/backend` 처럼 슬래시를 쓰세요(역슬래시는 `\\` 로) |
| `copy` | 작업 폴더에 복사할 파일/폴더(저장소 기준 상대 경로). `.env` 처럼 git 에 없는 설정용. `..`·절대경로·`.git` 은 거부 |
| `setup` | 작업 폴더를 만든 직후 순서대로 실행할 명령(예: `npm ci`). 하나라도 실패하면 에이전트를 시작하지 않고 실패로 표시. 명령당 10분 제한, 준비 중에도 **중지** 가능 |
| `promptHeader` | 이 프로젝트의 에이전트 프롬프트에 붙는 "프로젝트 지침". 저장소 안의 `CLAUDE.md` 와 함께 쓰면 좋습니다 |
| `templates` | 새 작업 폼의 템플릿(이름, 역할, 프로젝트(선택), 본문) |

- 저장소가 여러 개일 때 `copy`/`setup` 은 `repos` 안의 저장소마다 따로 씁니다.
- `copy` 한 파일은 해당 저장소의 `.git/info/exclude` 에 등록되어, 자동 커밋·변경 목록에 들어가지 않습니다(`.gitignore` 에 없어도).
- `setup` 이 만드는 산출물(`node_modules`, `build` 등)은 **`.gitignore` 에 있어야** 합니다. 없으면 "커밋 안 된 파일"로 보입니다.
- `setup`/`copy` 는 **내가 직접 쓴 설정 파일**의 명령이라 승인 단계 없이 실행됩니다. 에이전트가 정하는 값이 아닙니다. 다만 `npm ci` 처럼 저장소 안의 스크립트를 실행하는 명령은 저장소 내용을 신뢰할 때만 쓰세요.
- Windows 에서 `setup` 은 cmd 로 실행됩니다. Gradle 은 `./gradlew` 가 아니라 `gradlew.bat ...` 로 쓰세요.

### 모델 선택 (Claude / Codex)

설정 파일에 `models` 를 쓰면 새 작업 창에서 모델을 고를 수 있습니다. 없으면 Claude Code 의 기본 모델 하나만 씁니다.

```json
"models": [
  { "id": "opus",   "label": "Claude Opus",   "engine": "claude", "model": "opus" },
  { "id": "sonnet", "label": "Claude Sonnet", "engine": "claude", "model": "sonnet" },
  { "id": "codex",  "label": "Codex",         "engine": "codex" }
],
"defaultModel": "opus",
"roleModels": { "writer": "sonnet" }
```

| 키 | 설명 |
|---|---|
| `engine` | `claude`(Claude Code, `claude -p --model …`) 또는 `codex`(OpenAI Codex CLI, `codex exec --json -m …`) |
| `model` | CLI 에 넘길 모델 이름. 생략하면 각 CLI 의 기본 모델 |
| `defaultModel` / `roleModels` | 전체 기본값과 역할별 기본값. 새 작업 창에서 작업마다 바꿀 수 있고, 이어서 지시는 앞 작업의 모델을 이어받습니다 |

**Codex 는 결재함을 거치지 않습니다.** Claude Code 와 달리 도구 호출 전에 훅을 부르지 않기 때문에, 오피스의 승인 정책 대신 Codex 샌드박스(`--sandbox workspace-write`: 작업 폴더 밖 쓰기·네트워크 차단)에 의존합니다. 그래서:

- 셸 전체 권한 역할(`bash: "full"`, 예: 개발자)에서만 고를 수 있습니다.
- Codex 에이전트는 커밋하지 않고 파일만 바꿉니다. 머지할 때 오피스가 "커밋하고 진행"으로 커밋합니다.
- 작업당 비용 상한(`OFFICE_MAX_BUDGET_USD`)이 적용되지 않고, 비용 대신 토큰 수가 기록됩니다.
- 설치: `npm i -g @openai/codex` 후 터미널에서 `codex` 를 한 번 실행해 로그인하세요. Windows 에서 Codex 샌드박스가 실제로 작업 폴더 밖 쓰기를 막는지는 설치한 버전에서 한 번 확인하는 것이 좋습니다.

### 충돌 예상 경고

같은 프로젝트에서 아직 머지하지 않은 서로 다른 작업이 **같은 파일**을 건드리면 카드와 상세 패널에 `⚠ 충돌 예상`이 표시되고, 머지 확인창에도 나옵니다. 또 작업을 시작한 뒤 기준 브랜치(예: `main`)에 다른 작업이 머지되어 같은 파일이 바뀐 경우도 알려 줍니다. 이어서 지시로 이어진 작업끼리는 겹침으로 보지 않습니다. 경고는 참고용이며, 실제 충돌 여부는 머지할 때 git 이 판단합니다(충돌하면 머지는 취소되고 저장소는 그대로입니다).

### 작업 폴더 열기

상세 패널 개요의 **탐색기 / VS Code / PowerShell / 경로 복사** 버튼으로 에이전트의 작업 폴더를 바로 엽니다(Windows 전용 동작, 경로는 서버의 DB 에 있는 worktree 만 허용). VS Code 는 `code` 명령이 PATH 에 있어야 합니다.

## 준비물 (Windows)

1. **Node.js 22.13 이상** — `node -v` 로 확인 (내장 `node:sqlite` 사용, 실행 시 "ExperimentalWarning" 경고는 정상입니다)
2. **Git for Windows** — worktree 생성에 필요합니다. (Claude Code 쪽에서는 선택 사항이지만, 있으면 Bash 도구를 쓸 수 있습니다. 이 도구의 정책 엔진은 Bash 도구 기준이라 에이전트의 PowerShell 도구는 꺼 둡니다)
3. **Claude Code 설치 + 로그인** — 서버가 에이전트를 `claude` 명령으로 실행하므로 **먼저 설치**해야 합니다. 시작할 때 `claude --version` 으로 점검하고, 안 되면 화면 상단에 경고가 뜹니다.
   ```powershell
   irm https://claude.ai/install.ps1 | iex      # 설치 (또는: winget install Anthropic.ClaudeCode)
   # ↑ 설치 후 PowerShell 창을 "새로" 열어야 PATH 가 적용됩니다
   claude --version                              # 버전이 출력되어야 합니다
   claude                                        # 최초 1회: 브라우저로 로그인 (Pro/Max/Team/Enterprise/Console 계정 필요)
   ```
   로그인은 `claude` 를 한 번 대화형으로 실행해 끝내 두세요. 에이전트는 로그인 화면을 처리할 수 없습니다. 설치 방법과 문제 해결: https://code.claude.com/docs/en/setup
   **서버는 `claude --version` 이 되는 그 PowerShell 창에서 실행하세요.**
4. 에이전트가 일할 **git 저장소**(커밋이 1개 이상). 처음에는 **진짜 프로젝트 말고 연습용 저장소**로 시험하세요

## 실행

PowerShell:

```powershell
cd agent-office
$env:OFFICE_REPO = "C:\work\scratch-repo"     # 에이전트가 일할 git 저장소
node server/index.mjs
```

브라우저에서 `http://127.0.0.1:4317` 을 엽니다. 역할을 고르고 할 일을 적어 **투입**하면 됩니다.

| 환경변수 | 기본값 | 설명 |
|---|---|---|
| `OFFICE_REPO` | (설정 파일이 없으면 필수) | 작업 대상 git 저장소 경로 (저장소가 하나일 때) |
| `OFFICE_CONFIG` | `./office.config.json` | 여러 저장소/준비 명령/템플릿을 정의한 설정 파일 경로 |
| `PORT` | `4317` | 대시보드 포트 |
| `OFFICE_DATA` | `./data` | SQLite, worktree, 에이전트별 설정이 저장되는 곳 |
| `OFFICE_MAX_AGENTS` | `3` | 동시 실행 상한 (넘치는 작업은 대기열에서 순서대로 시작) |
| `OFFICE_MAX_BUDGET_USD` | `2` | 에이전트 1개당 비용 상한 (`claude --max-budget-usd`) |
| `OFFICE_APPROVAL_TIMEOUT_MS` | `600000` | 승인 대기 시간. 넘기면 자동 거부 |
| `OFFICE_CLAUDE_BIN` | `claude` | claude 실행 파일 경로 (PATH 에 없을 때) |
| `OFFICE_CODEX_BIN` | `codex` | codex 실행 파일 경로 (설정에 Codex 모델이 있을 때) |
| `OFFICE_OPEN_DRY_RUN` | (꺼짐) | `1` 이면 폴더 열기를 실제로 실행하지 않고 성공만 응답 (테스트용) |

## 역할

`config/roles.json` 에서 수정/추가합니다. 현재 4개:

| 역할 | 셸 | 쓰기 가능 범위 |
|---|---|---|
| 개발자 | 전체(정책 적용) | worktree 전체 (`.git`, `.claude` 제외) |
| 리뷰어 | 읽기 전용(`git diff/log`, `grep` 등) | `docs/reviews` |
| 리서처 | 없음 | `docs/research` |
| 테크 라이터 | 읽기 전용 | `docs` |

## 정책 요약 (`server/policy.mjs`)

| | 예시 |
|---|---|
| **자동 허용** | 파일 읽기(worktree 안), 자기 worktree 안 편집, `git status/diff/add/commit`, `npm test`·`npm run build`·`npm ci`, `./gradlew test/build`, 웹 검색/조회 |
| **승인 필요** | 의존성 추가(`npm i <pkg>`), `git push/merge/reset --hard`, `npx`, `node script.js`, `curl`, `npm run dev`, 파일 삭제, worktree 밖 읽기, MCP/알 수 없는 도구 |
| **항상 거부** | `rm -rf`, `git push --force`, 중첩 셸(`powershell`, `bash -c`), `ssh`/`docker`/`sudo`, 환경변수·API 키 읽기, `.env`/`.ssh`/키 파일, worktree 밖 쓰기, `.git`/`.claude` 쓰기 |

거부된 이유는 에이전트에게 그대로 전달됩니다(우회하지 말고 보고하도록 안내).

## 보안 — 꼭 읽어 주세요

- **이 정책은 샌드박스가 아니라 안전장치입니다.** 에이전트는 내 Windows 계정 권한으로 돌아가고, 셸 명령 분석은 우회될 수 있습니다. 그래서 알려진 안전한 명령만 자동 허용하고 애매하면 승인을 받게 했지만, `npm test` 같은 허용 명령도 결국 프로젝트의 스크립트를 실행합니다. **중요한 파일/키가 있는 저장소에 바로 쓰지 말고**, 필요하면 나중에 Docker 나 별도 Windows 사용자 계정으로 격리를 강화하세요.
- 서버는 `127.0.0.1` 에만 열리고, 매 실행마다 **랜덤 토큰**과 **Host/Origin 검사**로 보호됩니다. 방문한 다른 웹사이트가 localhost API 를 몰래 호출해 승인 버튼을 누르는 것을 막기 위한 장치입니다. `host` 를 `0.0.0.0` 으로 바꾸지 마세요.
- 에이전트 프로세스에는 **허용 목록에 있는 환경변수만** 전달됩니다(PATH, USERPROFILE, ANTHROPIC_API_KEY 등). 내 셸에 있는 다른 토큰/키는 전달되지 않습니다.
- 에이전트가 읽는 웹 페이지/이슈/파일 안의 지시문(프롬프트 인젝션)은 역할 프롬프트에서 "데이터로만 취급"하도록 안내하지만, 최종 방어선은 **승인 단계**입니다. 승인창의 명령을 읽고 누르세요.
- 사용자 수준 Claude Code 설정(`~/.claude/settings.json`)의 훅/권한은 그대로 함께 적용됩니다.

## 검증 상태

| 항목 | 상태 |
|---|---|
| 정책 엔진 단위 테스트, 서버 E2E(가짜 `claude`로 훅→승인→응답→완료→정리), 훅 fail-closed, 토큰/Host/Origin 거부, **대기열, 변경 조회·diff, 머지/충돌 중단/폐기, 이어서 지시, 승인 규칙, 폴더 열기, 풀스택(다중 저장소) 작업/설정 파일/준비 명령/충돌 경고** — `npm test` 57개 | ✅ 리눅스에서 통과 |
| 대시보드 (헤드리스 Chrome 으로 투입→대기열→승인 카드→완료→변경/diff 보기→이어서 지시→항상 허용 규칙 저장/삭제→머지까지 조작, 콘솔 오류·CSP 위반 없음, 라이트/다크) | ✅ 리눅스에서 확인 |
| 설치된 실제 `claude` CLI(2.1.x)가 서버가 쓰는 인자·설정 파일을 오류 없이 받는지 | ✅ 확인 (`system init` 출력까지) |
| **Windows 에서의 실행** (`claude.cmd` 실행용 shell 인용, `taskkill` 로 프로세스 트리 종료, 경로 비교, Git Bash 에서의 훅 명령 실행, 탐색기/VS Code/PowerShell 열기) | ⚠ 코드는 있지만 **Windows 에서 실행해 보지 못함** |
| **실제 모델 호출 상태에서의 훅 동작** (실제 Claude 가 보내는 훅 JSON/승인 흐름) | ⚠ 이 환경에는 네트워크/인증이 없어 **실제 호출은 못 해 봄** |

처음 실행했을 때 문제가 생기면 대시보드 활동 로그의 `exit` 이벤트(종료 코드, stderr 일부)부터 확인하세요. 승인 없이 계속 거부되기만 한다면 로그의 `deny` 이벤트 이유를 보면 어느 규칙에 걸렸는지 알 수 있습니다.

## 파일 구성

```
server/index.mjs     HTTP/SSE 서버, 훅 처리, 승인 대기
server/policy.mjs    allow / ask / deny 규칙 (여기를 가장 많이 다듬게 됩니다)
server/runner.mjs    대기열, worktree 생성, claude 실행/중지, 환경변수 정리
server/review.mjs    변경 조회/diff, 머지(충돌 시 abort)/폐기, 이어서 지시 준비
server/rules.mjs     저장된 승인 규칙 (task / always)
server/open.mjs      작업 폴더 열기 (탐색기/VS Code/PowerShell)
server/projects.mjs  office.config.json 로더·검증 (프로젝트, repos, setup, copy, 템플릿, 모델)
server/codex.mjs     Codex CLI(codex exec --json) 이벤트 해석
server/workspace.mjs 작업이 다루는 저장소 목록·작업 폴더 위치 계산
office.config.example.json  설정 파일 예시
server/db.mjs        SQLite 스키마 (agents, events, approvals)
hooks/office-hook.mjs  Claude Code 훅 → 서버 중계 (의존성 없음)
web/index.html       대시보드
config/roles.json    역할 정의
test/                단위/E2E 테스트 (가짜 claude 포함)
```

## 다음 단계 (후보)

1. **작업 연결**: 개발 작업이 끝나면 리뷰어를 자동으로 이어 붙이기, 일일 비용 상한, 재시작 복구, 일일 요약
2. 대시보드를 Nuxt 4 로 이식 (서버 API 는 그대로 사용 가능)

## API (참고)

`GET /api/state` · `GET /api/events?agent=` · `GET /api/stream`(SSE) · `POST /api/agents` · `POST /api/agents/:id/stop|cleanup|merge|discard|continue|open` · `GET /api/agents/:id/changes` · `GET /api/agents/:id/diff?file=` · `POST /api/approvals/:id` (`remember`: task|always, `pattern`) · `GET /api/overlaps` · `GET /api/rules` · `DELETE /api/rules/:id`
(모두 서버 시작마다 새로 만들어지는 토큰이 필요합니다.)
