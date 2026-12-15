// 자동 생성 파일(node tools/build.mjs). 직접 고치지 말고 shared/, server/를 고친 뒤 다시 만든다.
// Cloudflare 대시보드 > Worker > 코드 편집에 이 파일 내용을 통째로 붙여넣고 배포한다.

// ---- shared/handoff.mjs ----
// ai-sync 공통 규칙: 핸드오프 형식, 경로 규칙, 민감정보 차단.
// 서버(worker.js)와 스킬 스크립트(sync.mjs)가 같은 파일을 쓴다.
// 스킬 폴더 안의 scripts/handoff.mjs는 이 파일의 복사본이다. 고친 뒤에는 `node tools/build.mjs`로 복사한다.

const ROOT = "sync/";
const SOURCES = ["claude", "gpt", "gemini", "copilot", "grok"];
const PATH_RE = /^[\p{L}\p{N}._\- \/]+$/u;
const MAX_HANDOFF = 60_000; // 핸드오프는 요약이다. 긴 코드·문서는 files/에 따로 저장하고 경로만 적는다.

class SyncError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 앞뒤 슬래시와 sync/ 접두사를 떼어 sync/ 기준 상대 경로로 만든다.
// "handoff/", "/handoff", "sync/handoff/" 모두 "handoff"가 되고, "sync", "sync/", "/"는 ""(루트)가 된다.
function stripPath(p) {
  let path = String(p).trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const rootName = ROOT.replace(/\/$/, "");
  if (path === rootName) return "";
  if (path.startsWith(ROOT)) path = path.slice(ROOT.length);
  return path;
}

// 외부에서 받은 경로를 sync/ 아래로 강제하고, 상위 경로 접근을 막는다.
function normalizePath(p) {
  if (typeof p !== "string" || !p.trim()) throw new SyncError(400, "path가 필요합니다");
  const path = stripPath(p);
  if (!path) throw new SyncError(400, "path가 필요합니다");
  if (!PATH_RE.test(path) || path.split("/").some((s) => s === ".." || s === "." || s === "")) {
    throw new SyncError(400, "허용되지 않는 경로입니다");
  }
  if (path.length > 200) throw new SyncError(400, "경로가 너무 깁니다");
  return ROOT + path;
}

function sanitizeProject(p) {
  const s = String(p || "default").trim().replace(/[^\p{L}\p{N}_-]/gu, "-").slice(0, 60);
  return s || "default";
}

const handoffPath = (project) => `${ROOT}handoff/${sanitizeProject(project)}.md`;
const logPath = (project, source, date = new Date()) =>
  `${ROOT}log/${sanitizeProject(project)}/${date.toISOString().replace(/[:.]/g, "-")}-${source}.md`;

// ---- 민감정보 차단 ----
// 저장 전에 대표적인 비밀값/식별번호 패턴을 막는다. 완벽하지 않으니 지침의 규칙이 우선이다.
function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const SECRET_PATTERNS = [
  ["GitHub 토큰", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["OpenAI/Anthropic 키", /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/],
  ["Google API 키", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["AWS 키", /\bAKIA[0-9A-Z]{16}\b/],
  ["xAI 키", /\bxai-[A-Za-z0-9]{40,}/],
  ["Slack 토큰", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["개인 키", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["주민등록번호", /\b\d{6}-[1-4]\d{6}\b/],
];

function findSecret(text) {
  if (typeof text !== "string" || !text) return null;
  for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) return label;
  const cards = text.match(/\b(?:\d[ -]?){13,19}\b/g) || [];
  for (const c of cards) {
    const digits = c.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return "카드번호";
  }
  return null;
}

function assertNoSecret(text) {
  const hit = findSecret(text);
  if (hit) throw new SyncError(422, `민감정보로 보이는 값(${hit})이 있어 저장하지 않았습니다. 빼고 다시 보내세요`);
}

// ---- 핸드오프 형식 ----
// 토큰 절약 원칙: 빈 섹션은 아예 쓰지 않는다, 섹션 이름은 짧게, 빈 줄을 넣지 않는다.
// 데이터 보존 원칙: 섹션은 고정이고, 받는 쪽이 이 파일 하나로 작업을 이어갈 수 있어야 한다.
const SECTIONS = [
  ["summary", "상태"], // 지금 어디까지 왔는지
  ["decisions", "결정"], // 확정된 결정과 그 이유
  ["next_steps", "다음"], // 이어받는 쪽이 바로 할 일, 순서대로
  ["open_questions", "질문"], // 미정 사항, 추측(추측이라고 표시)
  ["files", "파일"], // "경로: 한 줄 설명". 코드·문서 본문은 files/에 저장하고 여기엔 경로만
  ["prefs", "선호"], // 사용자가 직접 말한 선호·규칙
  ["refs", "출처"], // 확인한 근거(URL, 문서명). 검색으로 확인한 사실의 출처
  ["context", "맥락"], // 제약, 환경, 오류 메시지, 수치 등 상세
];

const ARRAY_FIELDS = SECTIONS.map(([k]) => k).filter((k) => !["summary", "context"].includes(k));

const clean = (s) => String(s).replace(/\r\n?/g, "\n").trim();

function validateHandoff(body) {
  if (!body || typeof body !== "object") throw new SyncError(400, "JSON 본문이 필요합니다");
  if (!SOURCES.includes(body.source)) throw new SyncError(400, `source는 ${SOURCES.join(", ")} 중 하나`);
  if (typeof body.summary !== "string" || !body.summary.trim()) throw new SyncError(400, "summary가 필요합니다");
  if (body.context != null && typeof body.context !== "string") throw new SyncError(400, "context는 문자열");
  for (const k of ARRAY_FIELDS) {
    const v = body[k];
    if (v == null) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new SyncError(400, `${k}는 문자열 배열`);
  }
}

function buildHandoff(body, date = new Date()) {
  validateHandoff(body);
  const lines = [
    "---",
    `source: ${body.source}`,
    `project: ${sanitizeProject(body.project)}`,
    `updated: ${date.toISOString()}`,
  ];
  // prev: 이 저장이 바탕으로 삼은 updated(체크포인트 이어 저장 판단용). 받는 AI는 updated만 쓴다.
  const prev = body.base_updated == null ? "" : String(body.base_updated).trim();
  if (prev && /^[\w:.\-]+$/.test(prev)) lines.push(`prev: ${prev}`);
  lines.push("---");
  for (const [key, title] of SECTIONS) {
    const v = body[key];
    if (Array.isArray(v)) {
      const items = v.map(clean).filter(Boolean);
      if (items.length) lines.push(`## ${title}`, ...items.map((x) => `- ${x.replace(/\n+/g, " / ")}`));
    } else if (typeof v === "string" && clean(v)) {
      lines.push(`## ${title}`, clean(v));
    }
  }
  const md = lines.join("\n") + "\n";
  if (md.length > MAX_HANDOFF) {
    throw new SyncError(413, "핸드오프가 너무 깁니다(60KB). 긴 본문은 files/에 저장하고 경로만 적으세요");
  }
  assertNoSecret(md);
  return md;
}

function parseUpdated(md) {
  const m = /^updated: (.+)$/m.exec(md || "");
  return m ? m[1].trim() : null;
}

// 덮어쓰기 보호: 보내는 쪽이 마지막으로 읽은 핸드오프의 updated(base_updated)가
// 지금 저장된 것과 다르면 그 사이 다른 AI가 새로 저장한 것이다. 먼저 가져와 합친 뒤 다시 보내야 한다.
// base_updated가 "none"이면 "기존 핸드오프가 없다고 알고 있음"을 뜻한다.
// 예외(체크포인트 이어 저장): 같은 대화가 미리 저장을 여러 번 하면, 붙여넣기 AI는 새 updated를 모르니
// 처음 가져온 값을 계속 base로 쓴다. 지금 저장본이 같은 source가 같은 base로 만든 것(prev가 같음)이면 받아 준다.
// chainSource는 붙여넣은 블록(/paste)에만 넘긴다. 도구로 저장하는 AI는 새 updated를 받으니 예외가 필요 없다.
const headOf = (md, key) => new RegExp(`^${key}: (.+)$`, "m").exec(md || "")?.[1]?.trim() ?? null;

function checkBase(currentMd, baseUpdated, chainSource = null) {
  if (baseUpdated == null || baseUpdated === "") return;
  const current = currentMd ? parseUpdated(currentMd) : null;
  const expected = baseUpdated === "none" ? null : baseUpdated;
  if (current === expected) return;
  if (chainSource && headOf(currentMd, "source") === chainSource && headOf(currentMd, "prev") === String(baseUpdated)) return;
  throw new SyncError(409, `그 사이 새 핸드오프가 저장됐습니다(updated: ${current || "없음"}). 먼저 가져와 내용을 합친 뒤 다시 저장하세요`);
}

// ---- 붙여넣은 블록 읽기 ----
// 앱(Gemini·ChatGPT·Copilot 채팅)이 만든 핸드오프 블록을 JSON 본문으로 바꾼다.
// 블록 머리에 base: <읽었던 updated>(없었으면 none)를 적으면 덮어쓰기 보호가 된다.
const TITLE_TO_KEY = Object.fromEntries(SECTIONS.map(([k, t]) => [t, k]));

function parseBlock(raw) {
  let text = String(raw || "").replace(/\r\n?/g, "\n");
  const start = text.indexOf("---\n");
  if (start < 0) throw new SyncError(400, "블록은 ---로 시작해야 합니다");
  text = text.slice(start).replace(/\n```\s*$/, "").trimEnd();
  const end = text.indexOf("\n---\n", 3);
  if (end < 0) throw new SyncError(400, "블록 머리(---)가 닫히지 않았습니다");
  const head = {};
  for (const line of text.slice(4, end).split("\n")) {
    const m = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
    if (m) head[m[1]] = m[2].trim();
  }
  const body = { source: head.source, project: head.project || "default" };
  if (head.base) body.base_updated = head.base;
  let key = null;
  const extra = [];
  for (const line of text.slice(end + 5).split("\n")) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      key = TITLE_TO_KEY[h[1]] || null;
      if (!key) extra.push(`[${h[1]}]`);
      continue;
    }
    if (!line.trim()) continue;
    if (!key) {
      extra.push(line.trim());
    } else if (key === "summary" || key === "context") {
      body[key] = body[key] ? `${body[key]}\n${line.trim()}` : line.trim();
    } else {
      const arr = (body[key] ||= []);
      const item = /^\s*[-*]\s+(.*)$/.exec(line);
      if (item) arr.push(item[1]);
      else if (arr.length) arr[arr.length - 1] += ` / ${line.trim()}`;
      else arr.push(line.trim());
    }
  }
  // 모르는 섹션도 버리지 않고 맥락 끝에 붙인다(데이터 보존).
  if (extra.length) body.context = [body.context, extra.join("\n")].filter(Boolean).join("\n");
  return body;
}

// ---- shared/github.mjs ----
// GitHub 저장소 읽기/쓰기. 서버(worker.js)와 명령줄 도구(sync.mjs)가 같이 쓴다.
// 읽기는 REST contents API, 쓰기는 GraphQL createCommitOnBranch로 "커밋 하나"에 묶는다.
//   핸드오프 저장 = 조회 2번(브랜치 머리, 그 커밋의 현재 핸드오프) + 커밋 1번 → 커밋 1개(최신본 + 이력 로그)
//   그 사이 브랜치가 움직이면(expectedHeadOid 불일치) 다시 조회해서 최대 3번 시도한다.
// 스킬 폴더 안의 scripts/github.mjs는 이 파일의 복사본이다.



const MAX_FILE = 500_000;
const RETRIES = 3;

function toB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function fromB64(b64) {
  const bin = atob(b64.replace(/\n/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

// Commit.file(path)는 파일이 없으면 null 대신 "Could not resolve file for path" 오류를 낸다(첫 저장에서 실패).
// 그래서 브랜치 머리 oid로 object(expression:"<oid>:<path>")를 따로 읽는다. 없으면 null이다.
const HEAD = `query($owner:String!,$name:String!,$ref:String!){
repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{oid}}}}`;
const BLOB = `query($owner:String!,$name:String!,$expr:String!){
repository(owner:$owner,name:$name){object(expression:$expr){...on Blob{text isTruncated isBinary}}}}`;

const COMMIT = `mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid url}}}`;

function createGithub({ token, repo, branch = "main", userAgent = "ai-sync", fetchImpl }) {
  if (!token) throw new SyncError(500, "GitHub 토큰이 설정되지 않았습니다");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) throw new SyncError(500, "레포 이름은 owner/repo 형식이어야 합니다");
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const [owner, name] = repo.split("/");
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": userAgent,
    "x-github-api-version": "2022-11-28",
  };
  const contentsUrl = (path) =>
    `https://api.github.com/repos/${owner}/${name}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`;

  async function rest(path) {
    const res = await doFetch(contentsUrl(path), { headers });
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) throw new SyncError(502, `GitHub 권한 오류 ${res.status}(토큰·레포 확인)`);
    if (!res.ok) throw new SyncError(502, `GitHub 오류 ${res.status}`);
    return res.json();
  }

  async function graphql(query, variables) {
    const res = await doFetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401 || res.status === 403) throw new SyncError(502, `GitHub 권한 오류 ${res.status}(토큰·레포 확인)`);
    if (!res.ok) throw new SyncError(502, `GitHub 오류 ${res.status}`);
    const data = await res.json();
    if (data.errors?.length) {
      const msg = data.errors.map((e) => e.message).join("; ");
      const e = new SyncError(502, `GitHub 오류: ${msg}`);
      e.stale = data.errors.some((x) => x.type === "STALE_DATA" || /expected branch to point|expectedHeadOid/i.test(x.message || ""));
      throw e;
    }
    return data.data;
  }

  // 브랜치 머리와 path 파일을 한 번에 읽는다(같은 커밋 기준이라 서로 어긋나지 않는다).
  // 브랜치 머리 oid를 먼저 읽고, 그 커밋 기준으로 path 파일을 읽는다(같은 커밋이라 서로 어긋나지 않는다).
  async function snapshot(path) {
    const d = await graphql(HEAD, { owner, name, ref: `refs/heads/${branch}` });
    const head = d.repository?.ref?.target?.oid;
    if (!head) throw new SyncError(502, `브랜치 ${branch}가 없습니다. 레포를 README와 함께 만들어 두세요`);
    const b = await graphql(BLOB, { owner, name, expr: `${head}:${path}` });
    const f = b.repository?.object;
    if (f && (f.isBinary || f.isTruncated)) throw new SyncError(400, "텍스트로 읽을 수 없는 파일입니다");
    return { head, exists: !!f, text: f ? f.text ?? "" : null };
  }

  async function commit(files, headline, head) {
    const d = await graphql(COMMIT, {
      input: {
        branch: { repositoryNameWithOwner: repo, branchName: branch },
        message: { headline },
        expectedHeadOid: head,
        fileChanges: { additions: Object.entries(files).map(([path, c]) => ({ path, contents: toB64(c) })) },
      },
    });
    return d.createCommitOnBranch.commit;
  }

  // snapshot → check → commit. 브랜치가 그 사이 움직였으면 다시 시도.
  async function guardedCommit(path, check, files, headline) {
    for (let i = 0; i < RETRIES; i++) {
      const snap = await snapshot(path);
      check(snap);
      try {
        return await commit(files, headline, snap.head);
      } catch (e) {
        if (!e.stale) throw e;
      }
    }
    throw new SyncError(409, "저장소가 계속 바뀌는 중입니다. 잠시 뒤 다시 시도하세요");
  }

  return {
    name: "github",
    async read(path) {
      const data = await rest(path);
      if (!data) return null;
      if (Array.isArray(data)) throw new SyncError(400, "디렉터리입니다. 목록 기능을 쓰세요");
      return { path: data.path, content: fromB64(data.content || "") };
    },
    async list(dir) {
      const data = await rest(dir);
      if (!data) return [];
      if (!Array.isArray(data)) return [{ path: data.path, type: "file", size: data.size }];
      return data.map((d) => ({ path: d.path, type: d.type, size: d.size }));
    },
    // 최신 핸드오프 + 이력 로그를 커밋 하나로 저장한다.
    // chain: 붙여넣은 블록(/paste)일 때만 true. 같은 대화의 체크포인트 이어 저장을 받아 준다(handoff.mjs checkBase).
    async saveHandoff(body, { chain = false } = {}) {
      const project = sanitizeProject(body.project);
      const md = buildHandoff({ ...body, project });
      const path = handoffPath(project);
      const c = await guardedCommit(
        path,
        (snap) => checkBase(snap.text, body.base_updated, chain ? body.source : null),
        { [path]: md, [logPath(project, body.source)]: md },
        `sync: ${body.source} handoff (${project})`,
      );
      return { ok: true, path, commit: c.oid, updated: parseUpdated(md) };
    },
    // 파일 저장. 이미 있으면 overwrite가 true일 때만.
    async putFile(rawPath, content, { overwrite = false, message } = {}) {
      if (typeof content !== "string") throw new SyncError(400, "content가 필요합니다");
      if (content.length > MAX_FILE) throw new SyncError(413, "내용이 너무 큽니다 (500KB 제한)");
      const path = normalizePath(rawPath);
      if (path.startsWith(ROOT + "handoff/") || path.startsWith(ROOT + "log/")) {
        throw new SyncError(400, "handoff/와 log/는 핸드오프 저장으로만 씁니다");
      }
      assertNoSecret(content);
      let created = true;
      const c = await guardedCommit(
        path,
        (snap) => {
          created = !snap.exists;
          if (snap.exists && !overwrite) {
            throw new SyncError(409, "이미 있는 파일입니다. 사용자에게 덮어쓸지 확인한 뒤 overwrite로 다시 보내세요");
          }
        },
        { [path]: content },
        message || `sync: file ${path}`,
      );
      return { ok: true, path, commit: c.oid, created };
    },
    async listUnder(prefix) {
      const rel = stripPath(prefix || "");
      return this.list(rel ? normalizePath(rel) : ROOT.replace(/\/$/, ""));
    },
  };
}

// ---- server/page.mjs ----
// Worker 주소(/)에서 보이는 웹 페이지. 터미널 없이 최신 핸드오프를 복사하고, 앱이 만든 블록을 붙여넣어 저장한다.
// 키는 이 브라우저(localStorage)에만 저장된다.
const PAGE_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>ai-sync</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;color:#222;background:#fafafa}
h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:20px 0 6px}
input,textarea,button{font:inherit;box-sizing:border-box}input,textarea{width:100%;padding:8px;border:1px solid #bbb;border-radius:6px;background:#fff}
textarea{min-height:180px;font-family:ui-monospace,monospace;font-size:13px}
button{padding:8px 14px;margin:6px 6px 0 0;border:0;border-radius:6px;background:#2d5be3;color:#fff;cursor:pointer}
button.alt{background:#666}#msg{margin-top:10px;white-space:pre-wrap}.row{display:flex;gap:8px}.row>*{flex:1}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}input,textarea{background:#1b1b1b;color:#eee;border-color:#444}}
</style></head><body>
<h1>ai-sync</h1>
<div class="row"><label>키<input id="key" type="password" autocomplete="off" placeholder="SYNC_API_KEY"></label>
<label>프로젝트<input id="project" placeholder="default"></label></div>
<button class="alt" id="saveKey">이 브라우저에 기억</button>
<h2>1. 최신 핸드오프 가져오기</h2>
<button id="load">불러오기</button><button id="copy" class="alt">복사</button>
<textarea id="latest" readonly placeholder="불러오면 여기에 나옵니다. 복사해서 AI에 붙여넣으세요."></textarea>
<h2>2. AI가 만든 블록 저장하기</h2>
<textarea id="block" placeholder="---&#10;source: gemini&#10;project: default&#10;base: (가져온 핸드오프의 updated, 없었으면 none)&#10;---&#10;## 상태&#10;..."></textarea>
<label><input id="force" type="checkbox" style="width:auto"> base 없이 저장(최신본을 확인하고 합쳤을 때만)</label><br>
<button id="save">저장</button>
<div id="msg"></div>
<script>
const $=id=>document.getElementById(id);
$("key").value=localStorage.getItem("aiSyncKey")||"";$("project").value=localStorage.getItem("aiSyncProject")||"";
const msg=t=>$("msg").textContent=t;
const hdr=()=>({authorization:"Bearer "+$("key").value.trim()});
const proj=()=>($("project").value.trim()||"default");
$("saveKey").onclick=()=>{localStorage.setItem("aiSyncKey",$("key").value.trim());localStorage.setItem("aiSyncProject",$("project").value.trim());msg("이 브라우저에 기억했어요. 공용 PC에서는 쓰지 마세요.")};
$("load").onclick=async()=>{msg("불러오는 중...");const r=await fetch("/latest?format=md&project="+encodeURIComponent(proj()),{headers:hdr()});
 const t=await r.text();if(r.status===404){$("latest").value="";msg("아직 저장된 핸드오프가 없어요. 블록의 base는 none으로 쓰세요.");return}
 if(!r.ok){msg("오류 "+r.status+": "+t);return}$("latest").value=t;msg("불러왔어요. 복사해서 AI에 붙여넣으세요.")};
$("copy").onclick=async()=>{try{await navigator.clipboard.writeText($("latest").value);msg("복사했어요.")}catch(e){$("latest").select();msg("길게 눌러 복사하세요.")}};
$("save").onclick=async()=>{msg("저장하는 중...");const r=await fetch("/paste?project="+encodeURIComponent(proj())+($("force").checked?"&force=1":""),{method:"POST",headers:{...hdr(),"content-type":"text/plain; charset=utf-8"},body:$("block").value});
 const d=await r.json().catch(()=>({}));if(r.ok){$("block").value="";msg("저장했어요. updated: "+d.updated+"\\n다른 AI에서 이어가면 됩니다.")}else msg("저장 안 됨 ("+r.status+"): "+(d.error||""))};
</script></body></html>`;

// ---- server/worker.js ----
// AI 동기화 API (Cloudflare Worker) - Claude, ChatGPT, Gemini, GitHub Copilot, Grok 공용
// 저장소: GitHub 레포의 sync/ 디렉터리. 쓰기는 항상 커밋 하나(shared/github.mjs).
//
// 대시보드 Settings > Variables and Secrets에 넣는 값:
//   GITHUB_REPO     (텍스트) owner/repo
//   GITHUB_BRANCH   (텍스트, 선택) 기본 main
//   SYNC_API_KEY    (비밀) 읽기·쓰기 키
//   GITHUB_TOKEN    (비밀) 대상 레포 Contents 읽기/쓰기 fine-grained 토큰
//   SYNC_READ_KEY   (비밀, 선택) 읽기 전용 키. Google Drive 거울(Apps Script)용
//   SYNC_MCP_KEY    (비밀, 선택) Claude·Grok 커넥터 주소(/mcp/<키>)에 쓰는 키. 없으면 SYNC_API_KEY
//
// 터미널 없이 배포할 때는 이 파일 대신 worker.bundle.js(한 파일로 묶은 것)를 대시보드에 붙여넣는다.





const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const textRes = (body, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/markdown; charset=utf-8" } });

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const store = (env) =>
  createGithub({ token: env.GITHUB_TOKEN, repo: env.GITHUB_REPO, branch: env.GITHUB_BRANCH || "main", userAgent: "ai-sync-worker" });

// 최근 핸드오프 여러 개를 한 텍스트로(Google Drive 거울용).
async function exportLatest(gh, limit) {
  const items = (await gh.list(ROOT + "handoff")).filter((i) => i.type === "file" && i.path.endsWith(".md"));
  const docs = (await Promise.all(items.map((i) => gh.read(i.path)))).filter(Boolean).map((d) => d.content);
  const updated = (md) => /^updated: (.+)$/m.exec(md)?.[1] || "";
  docs.sort((a, b) => updated(b).localeCompare(updated(a)));
  return docs.slice(0, limit).join("\n");
}

// ---------- Claude·Grok 커넥터(MCP, Streamable HTTP의 JSON 응답 방식) ----------
const FIELD_SCHEMA = Object.fromEntries(
  SECTIONS.map(([k, t]) => [
    k,
    k === "summary" || k === "context"
      ? { type: "string", description: t }
      : { type: "array", items: { type: "string" }, description: t },
  ]),
);

const TOOLS = [
  {
    name: "sync_pull",
    description: "프로젝트의 최신 핸드오프 본문을 가져온다. 본문의 updated 값을 기억해 두었다가 sync_push의 base_updated로 쓴다. 없으면 NONE.",
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
  },
  {
    name: "sync_push",
    description:
      "핸드오프를 저장한다(최신본+이력, 커밋 하나). 먼저 sync_pull로 읽고 유효한 항목을 합쳐서 보낸다. base_updated는 읽은 updated, 없었으면 none. 409면 다시 가져와 합친다.",
    inputSchema: {
      type: "object",
      required: ["summary", "base_updated"],
      properties: {
        source: { type: "string", enum: SOURCES, description: "이 도구를 부르는 AI 자신(Claude는 claude, Grok은 grok). 사용자가 붙여넣은 다른 AI의 블록을 저장할 때만 그 블록의 source" },
        project: { type: "string" },
        base_updated: { type: "string" },
        ...FIELD_SCHEMA,
      },
    },
  },
  {
    name: "sync_list",
    description: "sync/ 아래 목록. prefix 예: files/myproj",
    inputSchema: { type: "object", properties: { prefix: { type: "string" } } },
  },
  {
    name: "sync_get",
    description: "sync/ 아래 파일 하나를 읽는다. 핸드오프의 파일 항목 중 지금 필요한 것만 읽는다.",
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } } },
  },
  {
    name: "sync_put",
    description: "files/<project>/... 에 코드·긴 문서를 저장한다. 이미 있으면 사용자에게 확인한 뒤 overwrite=true.",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: { path: { type: "string" }, content: { type: "string" }, overwrite: { type: "boolean" } },
    },
  },
];

async function callTool(gh, name, a = {}) {
  switch (name) {
    case "sync_pull": {
      const item = await gh.read(handoffPath(a.project));
      return item ? item.content : "NONE";
    }
    case "sync_push": {
      const r = await gh.saveHandoff({ ...a, source: a.source || "claude" });
      return `OK updated=${r.updated} path=${r.path}`;
    }
    case "sync_list":
      return (await gh.listUnder(a.prefix || "")).map((i) => `${i.type === "dir" ? "d" : "f"} ${i.path}`).join("\n") || "(비어 있음)";
    case "sync_get": {
      const item = await gh.read(normalizePath(a.path));
      return item ? item.content : "NONE";
    }
    case "sync_put": {
      const r = await gh.putFile(a.path, a.content, { overwrite: a.overwrite === true });
      return `OK ${r.created ? "created" : "updated"} ${r.path}`;
    }
    default:
      throw new SyncError(400, `알 수 없는 도구: ${name}`);
  }
}

const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

async function handleMcp(req, env) {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  let msg;
  try {
    msg = await req.json();
  } catch {
    // Claude는 커넥터를 추가하기 전에 빈 요청으로 주소를 확인한다. 400을 주면 "HTTP 400" 경고가 뜨므로 200으로 JSON-RPC 오류만 돌려준다.
    return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (msg.id === undefined) return new Response(null, { status: 202 }); // 알림
  const ok = (result) => jsonRes({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize": {
      const want = msg.params?.protocolVersion;
      return ok({
        protocolVersion: MCP_VERSIONS.includes(want) ? want : MCP_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "ai-sync", version: "1.4.0" },
        instructions: "Claude·ChatGPT·Gemini·Copilot·Grok 사이 작업 핸드오프 저장소. '싱크 가져와'는 sync_pull, '싱크 넘겨'는 sync_pull 후 합쳐서 sync_push(source는 부르는 AI 자신).",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      try {
        const text = await callTool(store(env), msg.params?.name, msg.params?.arguments);
        return ok({ content: [{ type: "text", text }] });
      } catch (e) {
        const text = e instanceof SyncError ? `오류 ${e.status}: ${e.message}` : "서버 오류";
        return ok({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return jsonRes({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
}

// ---------- HTTP API ----------
function authLevel(req, env) {
  const auth = req.headers.get("authorization") || "";
  if (env.SYNC_API_KEY && safeEqual(auth, `Bearer ${env.SYNC_API_KEY}`)) return "write";
  if (env.SYNC_READ_KEY && safeEqual(auth, `Bearer ${env.SYNC_READ_KEY}`)) return "read";
  return null;
}

async function handle(req, env) {
  const url = new URL(req.url);
  const p = url.pathname;
  if (p === "/health") return jsonRes({ ok: true, version: "1.4.0" });
  if (p === "/" && req.method === "GET") {
    return new Response(PAGE_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "referrer-policy": "no-referrer" },
    });
  }

  // Claude(그리고 같은 방식의 Grok) 커넥터는 401을 받으면 OAuth 로그인을 시작하려다 "로그인을 시작할 수 없음"으로 실패한다.
  // 이 서버는 OAuth를 쓰지 않으므로 OAuth 탐색 경로와 커넥터 키 오류에는 401 대신 404를 돌려준다.
  if (p.startsWith("/.well-known/")) return jsonRes({ error: "없음" }, 404);

  if (p === "/mcp" || p.startsWith("/mcp/")) {
    const mcpKey = env.SYNC_MCP_KEY || env.SYNC_API_KEY;
    const pathKey = p.startsWith("/mcp/") ? decodeURIComponent(p.slice(5)) : "";
    const headerOk = safeEqual(req.headers.get("authorization") || "", `Bearer ${mcpKey}`);
    if (!mcpKey || !(safeEqual(pathKey, mcpKey) || (p === "/mcp" && headerOk))) {
      return jsonRes({ error: "커넥터 주소의 키가 맞지 않습니다" }, 404);
    }
    return handleMcp(req, env);
  }

  const level = authLevel(req, env);
  if (!level) throw new SyncError(401, "인증 실패");
  const isRead = req.method === "GET";
  if (!isRead && level !== "write") throw new SyncError(403, "읽기 전용 키입니다");
  const gh = store(env);

  if (isRead && p === "/latest") {
    const item = await gh.read(handoffPath(url.searchParams.get("project")));
    if (url.searchParams.get("format") === "md") return item ? textRes(item.content) : textRes("NONE\n", 404);
    return jsonRes(item ? { found: true, path: item.path, content: item.content } : { found: false });
  }

  if (isRead && p === "/export") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 10, 1), 50);
    return textRes((await exportLatest(gh, limit)) || "NONE\n");
  }

  if (req.method === "POST" && p === "/handoff") {
    return jsonRes(await gh.saveHandoff(await req.json()));
  }

  // 앱이 만든 블록을 그대로 받아 저장(웹 페이지가 쓴다). 블록 머리의 base로 덮어쓰기를 막는다.
  if (req.method === "POST" && p === "/paste") {
    const raw = await req.text();
    if (raw.length > 120_000) throw new SyncError(413, "블록이 너무 큽니다");
    const body = parseBlock(raw);
    if (!body.project || body.project === "default") body.project = sanitizeProject(url.searchParams.get("project"));
    if (body.base_updated == null && url.searchParams.get("force") !== "1") {
      throw new SyncError(428, "블록에 base가 없습니다. 최신본을 가져와 합친 블록이면 'base 없이 저장'을 체크하세요");
    }
    return jsonRes(await gh.saveHandoff(body, { chain: true }));
  }

  if (isRead && p === "/items") {
    return jsonRes({ items: await gh.listUnder(url.searchParams.get("prefix") || "") });
  }

  if (isRead && p === "/item") {
    const item = await gh.read(normalizePath(url.searchParams.get("path")));
    return item ? jsonRes({ path: item.path, content: item.content }) : jsonRes({ error: "없음" }, 404);
  }

  if (req.method === "PUT" && p === "/item") {
    const body = await req.json();
    return jsonRes(await gh.putFile(body.path, body.content, { overwrite: body.overwrite === true, message: body.message }));
  }

  throw new SyncError(404, "알 수 없는 경로");
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      if (e instanceof SyncError) return jsonRes({ error: e.message }, e.status);
      return jsonRes({ error: "서버 오류" }, 500);
    }
  },
};
