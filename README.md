# ai-sync

**Claude, ChatGPT, Gemini, Copilot, Grok이 하던 일을 서로 넘겨주는 도구예요.**

Claude랑 하던 걸 ChatGPT한테 "이어서 해줘" 하면, ChatGPT가 앞 내용을 다 알고 이어서 해요.
터미널(검은 창)은 **한 번도 안 써요.** 전부 웹사이트에서 클릭으로 해요.

---

## 이게 어떻게 돌아가요?

**공책 한 권을 AI 5명이 돌려 쓰는 거예요.**

- AI가 일을 끝내면 공책에 "어디까지 했고, 다음에 뭐 할지"를 적어요. → **넘기기**
- 다음 AI는 공책을 먼저 읽고 이어서 해요. → **가져오기**

## 부품은 5개예요

| 부품 | 한 줄 설명 |
|---|---|
| 🔒 **금고** (GitHub 비공개 레포) | 공책이 저장되는 곳. **꼭 비공개!** |
| 🚪 **문지기** (Cloudflare Worker) | AI와 금고 사이 심부름꾼. 비밀번호가 맞아야 문을 열어 줘요 |
| 📋 **ai-sync 페이지** | 문지기 주소로 들어가면 나오는 웹페이지. 복사·붙여넣기를 여기서 해요 |
| 📁 **Drive 거울** | Gemini가 읽을 수 있게 구글 드라이브에 공책을 5분마다 복사해 둬요 |
| 🧩 **크롬 확장** (선택) | 복사·붙여넣기를 버튼 하나로 줄여 줘요. 컴퓨터 크롬에서만 돼요 |

## AI마다 얼마나 자동이에요?

| AI | 가져오기 | 넘기기 |
|---|---|---|
| **Claude** | ✅ 자동 | ✅ 자동 |
| **Gemini** | ✅ 자동 (최대 5분 늦음) | 📋 복사해서 ai-sync 페이지에 붙여넣기 |
| **ChatGPT** | 📋 ai-sync 페이지에서 복사해서 붙여넣기 | 📋 복사해서 ai-sync 페이지에 붙여넣기 |
| **Copilot** | 📋 ai-sync 페이지에서 복사해서 붙여넣기 | 📋 복사해서 ai-sync 페이지에 붙여넣기 |
| **Grok** | ✅ 자동 (커넥터가 되면) / 📋 안 되면 붙여넣기 | ✅ 자동 (커넥터가 되면) / 📋 안 되면 붙여넣기 |

크롬 확장을 깔면 📋 부분이 버튼 한 번으로 바뀌어요 (컴퓨터만).

## 준비물

- GitHub 계정
- Cloudflare 계정 (무료)
- 쓰고 싶은 AI 계정 (Claude, ChatGPT, Google, GitHub Copilot, Grok)
- 시간 30분쯤

---

# 따라 하기

순서대로 하세요. 하나 끝나면 다음 걸로 가요.

## 1단계. 금고 만들기 (GitHub)

1. [github.com](https://github.com)에 로그인해요.
2. 오른쪽 위 **+** 를 누르고 **New repository** 를 눌러요.
3. 이름을 적어요. 예: `ai-sync-data`
4. **Private** 를 골라요. ⚠️ **Public 아니고 Private!** 공개면 아무나 내 공책을 읽어요.
5. **Add a README file** 에 체크해요.
6. **Create repository** 를 눌러요.

## 2단계. 금고 열쇠 만들기 (GitHub 토큰)

1. GitHub 오른쪽 위 내 사진 → **Settings** 를 눌러요.
2. 왼쪽 맨 아래 **Developer settings** 를 눌러요.
3. **Personal access tokens** → **Fine-grained tokens** → **Generate new token** 을 눌러요.
4. 이름은 아무거나 적어요. 예: `ai-sync`
5. **Repository access** 에서 **Only select repositories** 를 고르고, 1단계에서 만든 금고 하나만 골라요.
6. **Permissions** → **Repository permissions** → **Contents** 를 **Read and write** 로 바꿔요.
7. 맨 아래 **Generate token** 을 눌러요.
8. `github_pat_` 로 시작하는 글자가 나와요. **지금 바로 메모장에 복사해 두세요.** 다시는 안 보여줘요.

## 3단계. 비밀번호 3개 만들기

문지기가 쓸 비밀번호 3개를 만들어요. 각각 다르게요.

| 이름 | 어디에 쓰나요 |
|---|---|
| `SYNC_API_KEY` | 읽기 + 쓰기 (ai-sync 페이지, 크롬 확장) |
| `SYNC_READ_KEY` | 읽기만 (Drive 거울) |
| `SYNC_MCP_KEY` | Claude·Grok 연결용 |

⚠️ **규칙: 영어 대문자, 소문자, 숫자만 써요. 40글자 이상.**
`-` `_` `/` `+` `=` 같은 기호는 **절대 넣지 마세요.** 넣으면 Claude가 "URL이 유효하지 않음"이라고 해요.

만드는 법: 키보드로 영어와 숫자를 아무렇게나 40개 넘게 치면 돼요.
모양은 이런 식이에요 (이건 예시라서 그대로 쓰면 안 돼요): `Xk29fQm7Lp03Zt8Wb4Nc61Hv5Rd2Js9Ye7Ga0Uo3`

3개 다 메모장에 적어 두세요.

## 4단계. 문지기 만들기 (Cloudflare)

1. [dash.cloudflare.com](https://dash.cloudflare.com)에 가입하고 로그인해요.
2. 왼쪽 **Workers & Pages** → **Create application** 을 눌러요.
3. **Hello World** 를 고르고, 이름을 `ai-sync` 로 바꾸고 **Deploy** 를 눌러요.
4. **Edit code** (코드 편집)를 눌러요.
5. 이 레포의 [`server/worker.bundle.js`](server/worker.bundle.js) 를 열어요. 오른쪽 위 **복사 버튼** (네모 두 개 겹친 모양)을 눌러요.
6. Cloudflare 편집기로 돌아가서 원래 있던 코드를 **전부 지우고** (Ctrl+A → Delete) 붙여넣어요 (Ctrl+V).
7. 오른쪽 위 **Deploy** 를 눌러요.

## 5단계. 문지기에게 비밀 알려 주기

1. 만든 Worker 화면에서 **Settings** → **Variables and Secrets** → **Add** 를 눌러요.
2. 아래 6개를 하나씩 넣어요. **Type** 을 꼭 맞춰요.

| Variable name | Type | Value (값) |
|---|---|---|
| `GITHUB_REPO` | Text | `내GitHub아이디/ai-sync-data` (1단계 금고 이름) |
| `GITHUB_BRANCH` | Text | `main` |
| `GITHUB_TOKEN` | **Secret** | 2단계의 `github_pat_...` |
| `SYNC_API_KEY` | **Secret** | 3단계 비밀번호 1 |
| `SYNC_READ_KEY` | **Secret** | 3단계 비밀번호 2 |
| `SYNC_MCP_KEY` | **Secret** | 3단계 비밀번호 3 |

3. **Deploy** 를 눌러요.

## 6단계. 잘 되나 확인하기

1. Worker 화면 위쪽에 주소가 있어요. `https://ai-sync.(내이름).workers.dev` 처럼 생겼어요. 이게 **내 문지기 주소** 예요. 메모장에 적어요.
2. 브라우저 주소창에 `내 문지기 주소/health` 를 쳐요.
3. `{"ok":true,"version":"1.3.0"}` 처럼 **version 이 같이 나오면 성공!** 🎉
4. 이번엔 `내 문지기 주소` 그대로 들어가 봐요. **ai-sync 페이지** 가 나와요.
5. 맨 위 **키** 칸에 `SYNC_API_KEY` 를 넣고 **이 브라우저에 기억** 을 눌러요. (학교·PC방 컴퓨터에서는 누르지 마세요.)

## 7단계. Claude 연결하기 (자동)

1. [claude.ai](https://claude.ai) → **Customize** → **Connectors** → **Add custom connector** 를 눌러요.
2. 이렇게 넣어요.
   - **Name**: `ai-sync`
   - **URL**: `내 문지기 주소` + `/mcp/` + `SYNC_MCP_KEY 값`
     모양: `https://ai-sync.(내이름).workers.dev/mcp/(비밀번호3)`
   - **인증 (Authentication)**: ⚠️ **No sign-in** 을 골라요. (OAuth 고르면 안 돼요!)
3. **Add** 를 눌러요.
4. (선택) [`claude/ai-sync-claude-skill.zip`](claude/ai-sync-claude-skill.zip) 을 내려받아서 **Customize** → **Skills** → **+** → **Upload a skill** 로 올리면 Claude가 규칙을 더 잘 지켜요.
5. 대화창에서 **+** → **Connectors** 에서 ai-sync 를 켜요.

이제 Claude한테 "**싱크 가져와**", "**싱크 넘겨**" 라고 말하면 돼요.

## 8단계. ChatGPT 연결하기

1. [`gpt/paste-instructions.md`](gpt/paste-instructions.md) 를 열고 복사 버튼을 눌러요.
2. ChatGPT → **설정** → **맞춤 설정** (또는 프로젝트를 쓰면 **프로젝트 지침**) 에 붙여넣고 저장해요.

## 9단계. Gemini 연결하기

### 9-1. Drive 거울 만들기 (한 번만)

1. [script.google.com](https://script.google.com) → **새 프로젝트** 를 눌러요.
2. 원래 있던 코드를 전부 지우고, [`drive-mirror/Code.gs`](drive-mirror/Code.gs) 를 복사해서 붙여넣어요. 저장(💾)을 눌러요.
3. 왼쪽 **톱니바퀴 (프로젝트 설정)** → 맨 아래 **스크립트 속성 추가** 를 눌러요.
   - `AI_SYNC_URL` = 내 문지기 주소
   - `AI_SYNC_KEY` = **`SYNC_READ_KEY`** (비밀번호 2. 1번 아니에요!)
4. 왼쪽 **< >** (편집기)로 돌아와서, 위쪽 함수 고르는 곳에서 `setup` 을 고르고 **실행** 을 눌러요.
5. 권한 허용 창이 나오면 내 계정을 고르고 허용해요.
6. 내 구글 드라이브에 `ai-sync-latest.md` 파일이 생기면 성공!

### 9-2. Gemini 스킬 만들기

1. [gemini.google.com](https://gemini.google.com) → **스킬** → **새 스킬** 을 눌러요. (만 18세 이상만 돼요)
2. [`gemini/app-skill/ai-sync/SKILL.md`](gemini/app-skill/ai-sync/SKILL.md) 파일을 내려받아서 올려요.
3. 스킬에 **Google Drive 파일 추가** 로 `ai-sync-latest.md` 를 붙여요.

## 10단계. Copilot 연결하기

1. [`copilot/web-instructions.md`](copilot/web-instructions.md) 를 복사해요.
2. github.com 의 Copilot 채팅 → **Personal instructions** (개인 지침)에 붙여넣고 저장해요.

## 11단계. Grok 연결하기

Grok은 Claude처럼 **커넥터**를 붙일 수 있어요. 먼저 커넥터(자동)를 해 보고, 안 되면 붙여넣기로 써요.

### 11-1. 커넥터 붙이기 (되면 자동)

1. [grok.com](https://grok.com)에 로그인하고 주소창에 `grok.com/connectors` 를 쳐요.
2. **New Connector** → **Custom** 을 눌러요.
3. 이름은 `ai-sync`, 주소(URL)는 **7단계 Claude 커넥터 주소랑 똑같이** 넣어요.
   모양: `https://ai-sync.(내이름).workers.dev/mcp/(비밀번호3)`
4. 로그인(OAuth)이나 API 키를 물어보면 **비워 두거나 건너뛰어요.** 비밀번호는 이미 주소 안에 있어요.
5. 저장해요. 도구 5개(`sync_pull`, `sync_push`, `sync_list`, `sync_get`, `sync_put`)가 보이면 성공!

⚠️ 이 부분은 아직 아무도 직접 해 보지 않았어요. xAI 안내에는 "모든 Grok 사용자가 커넥터를 쓸 수 있다"고 되어 있지만, 내 요금제에서 **Custom** 이 되는지는 안 나와 있어요.
**Custom 이 없거나 추가가 안 되면** 11-1은 건너뛰고 11-2만 하면 돼요. 붙여넣기로 똑같이 돼요.

### 11-2. 지침 넣기 (꼭 해요)

1. [`grok/instructions.md`](grok/instructions.md) 를 열고 복사 버튼을 눌러요.
2. grok.com → **설정** → **맞춤 설정** (Customize Grok, "Grok이 어떻게 답할지" 칸) 에 붙여넣고 저장해요.
   프로젝트를 쓰면 그 프로젝트의 **지침** 에 넣어도 돼요.

이 지침 하나로 커넥터가 있으면 자동, 없으면 붙여넣기로 알아서 해요.
💡 X 앱 안의 Grok 은 커넥터가 안 될 수 있어요. 그땐 붙여넣기로 써요.

## 12단계. 크롬 확장 깔기 (선택, 컴퓨터만)

1. [`ai-sync-extension.zip`](ai-sync-extension.zip) 을 누르고 **Download** (다운로드) 버튼을 눌러요.
2. 압축을 풀어요. `ai-sync-extension` 폴더가 생겨요. **이 폴더는 지우지 마세요.** 지우면 확장도 없어져요.
3. 크롬 주소창에 `chrome://extensions` 를 쳐요.
4. 오른쪽 위 **개발자 모드** 를 켜요.
5. **압축해제된 확장 프로그램을 로드합니다** → 2번 폴더를 골라요.
6. 설정 창이 열려요. 문지기 주소, `SYNC_API_KEY`, 프로젝트 이름을 넣고 **저장하고 연결 허용** → 크롬이 물어보면 **허용** → **연결 확인**.
7. ChatGPT, Gemini, Copilot, Grok 탭을 새로고침하면 오른쪽 아래에 버튼이 생겨요.

---

# 매일 쓰는 법

## 가져오기 (앞 AI가 하던 거 이어받기)

| AI | 이렇게 해요 |
|---|---|
| **Claude** | "싱크 가져와" 라고 말해요. 끝! |
| **Gemini** | "싱크 가져와" 라고 말해요. 끝! |
| **Grok (커넥터 됨)** | "싱크 가져와" 라고 말해요. 끝! |
| **ChatGPT / Copilot / Grok (커넥터 없음)** | ① ai-sync 페이지 **1번 칸** → **불러오기** → **복사** ② AI 채팅에 붙여넣고 "싱크 가져와" |

## 넘기기 (다음 AI한테 넘겨주기)

| AI | 이렇게 해요 |
|---|---|
| **Claude** | "싱크 넘겨" 라고 말해요. 끝! |
| **Grok (커넥터 됨)** | "싱크 넘겨" 라고 말해요. 끝! |
| **ChatGPT / Gemini / Copilot / Grok (커넥터 없음)** | ① "싱크 넘겨" 라고 말해요 ② AI가 `---` 로 시작하는 **블록** 을 줘요. 복사해요 ③ ai-sync 페이지 **2번 칸** 에 붙여넣고 **저장** |

크롬 확장이 있으면: 가져오기는 **최신본 넣기** 버튼, 넘기기는 **블록 저장** 버튼.

💡 **프로젝트 이름** 을 같이 말하면 여러 작업을 따로 관리할 수 있어요. 예: "싱크 가져와 수행평가"
안 말하면 `default` 로 저장돼요.

---

# 📱 폰에서

- **Claude 앱**: 컴퓨터랑 똑같이 "싱크 가져와 / 넘겨" 하면 돼요. 커넥터는 계정에 붙어 있어서 폰에서도 돼요.
- **Gemini 앱**: 가져오기는 "싱크 가져와" 로 자동. 넘기기는 블록을 길게 눌러 복사 → 폰 브라우저로 ai-sync 페이지 → 2번 칸에 붙여넣기 → 저장.
- **Grok 앱**: 커넥터를 붙였으면 "싱크 가져와 / 넘겨" 로 될 거예요 (확인 못 함). 안 되면 아래처럼 붙여넣기.
- **ChatGPT 앱 / Copilot**: 폰 브라우저로 ai-sync 페이지를 열어서 복사·붙여넣기 해요.
- **크롬 확장은 폰에서 안 돼요.** 폰은 ai-sync 페이지로 해요.
- 💡 ai-sync 페이지를 폰 홈 화면에 추가해 두면 편해요. (크롬 메뉴 ⋮ → **홈 화면에 추가**)

---

# 🆘 막혔을 때

| 이런 일이 생겼어요 | 이렇게 해요 |
|---|---|
| Claude: "**로그인을 시작할 수 없음**" / 401 | 커넥터를 **지우고 다시 추가** 해요. 인증을 꼭 **No sign-in** 으로! 그래도 안 되면 4단계 5~7번(새 bundle 붙여넣기 + Deploy)을 다시 해요. |
| Claude: "**URL이 유효하지 않음**" | 비밀번호에 기호가 들어갔어요. **영어·숫자만** 으로 새로 만들고, 5단계에서 `SYNC_MCP_KEY` 값을 바꾸고 Deploy, 커넥터 다시 추가. |
| **404** 가 나와요 | 주소에 넣은 키가 틀렸어요. 커넥터 주소의 `/mcp/` 뒤 글자가 5단계 `SYNC_MCP_KEY` 랑 **한 글자도 안 틀리고 같은지** 봐요. 앞뒤 띄어쓰기도 확인! |
| `/health` 에 **version 이 1.3.0 이 아니에요** / ai-sync 페이지가 안 나와요 | 문지기 코드가 옛날 거예요. 4단계 5~7번을 다시 해요 (**새 `worker.bundle.js` 를 통째로** 붙여넣고 Deploy). |
| **401** (ai-sync 페이지, 크롬 확장) | 키 칸에 `SYNC_API_KEY` 를 넣었는지 봐요. `SYNC_READ_KEY` 로는 저장이 안 돼요. |
| **409** | 그 사이 다른 AI가 먼저 저장했어요. 1번 칸에서 최신본을 다시 불러와서 AI한테 주고 "합쳐서 다시 넘겨줘" 해요. |
| **428** | 블록에 `base:` 줄이 없어요. 가져오기를 먼저 하고 넘기기를 해요. |
| **422** | 블록에 비밀번호나 토큰 같은 게 들어 있어서 막았어요. 그 부분을 지우고 다시 저장해요. |
| **502** / GitHub 오류 | `GITHUB_REPO` 이름이 맞는지, `GITHUB_TOKEN` 이 그 금고에 **Contents: Read and write** 권한이 있는지 봐요. 금고에 README가 있어야 해요 (1단계 5번). |
| Gemini가 옛날 내용을 읽어요 | Drive 거울은 5분마다 바뀌어요. 5분 기다려요. 계속 그러면 9-1의 4번 (`setup` 실행)을 다시 해요. |
| Grok 커넥터 추가가 안 돼요 / **Custom** 이 없어요 | 내 요금제에서 안 되는 거예요. 11-2 지침만 넣고 붙여넣기로 써요. 추가는 됐는데 도구가 안 불리면 커넥터 주소가 7단계 Claude 주소와 **한 글자도 안 틀리고 같은지** 봐요. |
| 크롬 확장 버튼이 안 보여요 | 탭을 새로고침해요. 그래도 없으면 툴바의 확장 아이콘을 눌러서 써요. |

---

# 🔐 비밀 지키기

- **금고 레포는 꼭 비공개(Private)** 로 두세요. 공개면 내 작업 기록을 아무나 봐요.
  이미 공개로 만들었다면: 금고 레포 → **Settings** → 맨 아래 **Change visibility** → **Make private**.
- 비밀번호 3개와 `github_pat_...` 는 **아무한테도, 아무 데도** 올리지 마세요. 이 레포(공개)에도요.
- 비밀번호가 새면: 3단계처럼 새로 만들어서 5단계에서 값만 바꾸고 Deploy 하면 돼요.

---

# 더 알고 싶으면

- 자세한 설명, 왜 이렇게 만들었는지, 서버 API, 공책 형식: [`docs/자세한-설명.md`](docs/자세한-설명.md)

## 폴더 한 줄 설명

| 폴더/파일 | 뭐예요 |
|---|---|
| `server/worker.bundle.js` | **Cloudflare에 붙여넣는 파일** (4단계) |
| `server/` | 문지기 원본 코드 |
| `shared/` | 공책 형식, GitHub 저장 코드 |
| `claude/` | Claude 스킬 (`ai-sync-claude-skill.zip`) |
| `gpt/` | ChatGPT 지침 |
| `gemini/` | Gemini 스킬 |
| `copilot/` | Copilot 지침 |
| `grok/` | Grok 지침 |
| `drive-mirror/Code.gs` | Drive 거울 (9단계) |
| `extension/`, `ai-sync-extension.zip` | 크롬 확장 (12단계) |
| `tests/`, `tools/` | 개발자용 테스트·빌드 |
| `docs/` | 자세한 설명 |
