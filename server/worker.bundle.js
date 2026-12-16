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

// 이력 파일 이름(2026-12-15T11-48-00-123Z-claude.md)에서 저장 시각과 source를 읽는다. 형식이 다르면 null.
function parseLogName(path) {
  const m = /(?:^|\/)(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-([a-z]+)\.md$/.exec(String(path || ""));
  return m ? { path, time: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`, source: m[6] } : null;
}

// 핸드오프를 불러오는 웹 페이지 주소. 키는 넣지 않는다(페이지가 이 브라우저에 기억한 키를 쓴다).
const pageUrl = (origin, project) =>
  `${String(origin).replace(/\/+$/, "")}/?project=${encodeURIComponent(sanitizeProject(project))}`;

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
    // message: 커밋 제목을 바꿀 때(이전 버전 되돌리기).
    async saveHandoff(body, { chain = false, message } = {}) {
      const project = sanitizeProject(body.project);
      const date = new Date(); // 최신본의 updated와 이력 파일 이름의 시각을 같게(이전 버전 목록에서 "지금 최신" 표시)
      const md = buildHandoff({ ...body, project }, date);
      const path = handoffPath(project);
      const c = await guardedCommit(
        path,
        (snap) => checkBase(snap.text, body.base_updated, chain ? body.source : null),
        { [path]: md, [logPath(project, body.source, date)]: md },
        message || `sync: ${body.source} handoff (${project})`,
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

// ---- server/icons.mjs ----
// 홈 화면 앱(PWA) 아이콘(파란 바탕에 흰 동기화 화살표). tools/make-icons.py로 만든 PNG를 base64로 넣어 둔 것.
// Worker가 /icon-192.png, /icon-512.png, /apple-touch-icon.png로 내보낸다. 비밀 값은 없다.
const ICONS = {
  "/icon-192.png": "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",
  "/icon-512.png": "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",
  "/apple-touch-icon.png": "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAMAAAAKE/YAAAAAYFBMVEX////+///+/v/9/v/9/f/8/f/7/P/09v3e5fvK1fisvvSQqfBzkexfgupLc+c2YuQxXuMwXuMwXeMvXeMvXOMuXOMuW+MtW+MsW+MqWeMnVuIlVeIjU+IhUuEfUOEdT+ErFgBlAAAGA0lEQVR42u3c63biKhQAYIoh9wuBUEJuvP9bDsTaNjYzJ4mhyjqbH7OmXVY/kctmAyLpYUGABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEADGtCABjSgPUS/i7m8e4IWvK45b9VcWm5/Ei+NFqwWatC6H3k1Fz72Wg9K1Ey8JlowrkatqiLLkiSO5hInSZYVldKj4ie6z0LzWk19ladJhH6UKEnzqp9UzV8KzUQ/VfkVjElIyAXP5ULMD/gKz6upF+xl0KwZuyK14iAM8M+axubX1p0W3diwl0A3prcViUERsgL+hBNi/k0K00eb56NpN1gy/pf45saWPXT0yWgudZnaBoA2Fdt40lJL/kw07dssQsFG8swOUJS1PX0emk6laRkE7Srm4Uk50Sehm0bnEQox2llwiKJcN80z0EwNpjUH6EAxf5QOiv0+uu6qFK0PGW84IOFcSIDf1gcSlFZd/dtoY45RuOK5kLs2bqbHlYeFKD6uRqeaL8RWLIlsnGRLkkT2LbytuB9RH0OzVXNggXGal1Vv4lNbhr4q8zS2byRYVbPfQzdqxXwx7TvOCjlNnTIrAWqKif9VN02yyIwbX1bUajGGCJdoPib3ZmyH35zrXjLWfHtx0TAme81zO6Dje3Uy8m/xOOtad2iq03tzMAdDU0tXJ2hO22kOqoJ7darpZzw+jiVVrtB0yu/NZrrI1Mj/0UIZH5WZ8X/8XW7nxobKQVdFapqLcINmfRld8DJeNhOzlv/RqZiJrRK0jLfxJSp7Kjp9bfZJz13VtEqW4YbpYFm/JQSifZ/ND/8eiCSd7korRiFxhqY6W37IgY0kxKZX48JGK8Fds86TcA62zX+n2gmad2W0GAWMudR0+1su79Tzc82TT4iyjU+0F81MlEQWbSMqxx1xJh2N+rKcRYNbU8lH5gLNxmJhxjgq9sXGdCoijNdjv8INmvfLXmjGLE33dop8NdLCOCyddERb0cHCnGn6cFe+Ne5o4zC9E910i4o2A1Z/YAHS3H1cN3TsBM2GRUXjINr6gd61sTL6mdQxNTBsfLJd6HpKSfj9ZQ40jlsDISvo3gFaqCqyUTO+9fZYyYNFxT9Wlzv6x66abmnxLaK3Q9TBpUf90aHfCPkc/lyhZTuMH8lRctnxcf5l6LyQrznR1sHWuWX3OM3UOBg3+Qwrj6Z55sE6TPIi+mje2+eW/QGTYLyb5rgsEq08XFoRm8VZOY42GCHXubXcOn4eWbkIm0NXed4/kEds+rxQumPMBCOxVe+YW46mEBomx+GhRLMYBkntM9BhXiWbsYi1btF2pnkwp8/5Z4bbqnfMLS+xY/uR+fELbdVm9bh9en2NvXGmuhT5hpZcTWk+Mb/QslGy2hzJvMzRCSHVu3doKbefs4BDKoD+/6LfPUS/Kym8Q6tKqsYzNJvydFLcL7RNVaSdYr6hA5Q8sDX8DDQfkse2hp+FJrOanr3ccoYWLbOJLKse6LkLW4dom8bDNksYlyM9M4Ug3KGbvrxuOhC7LzSel6yZVM3eHaG/tgCMujgzLVbp8S+b0yeg81tu9povPC0BGaU500PrAv19nwTjM1O9aD5wQVvH6K8ttDOS6nMNbE/j7UHztb2ds7YvwnDr/vJO9LCCPmujyLSzgZ2PFvb8D0ZrezuPb8nZkwiNdIKOVtDnbH7u2ALYhTYfaLi6oX3CNvOBoRNtHKaL9QOaJ2zok90VvRmd31phsDwY+PDRCYLSYW+8iHY1w+smGkbnHVLBJCo77gRdTykK5+PxJlpIzz0OdKArb+2IybwpbuKyTnfnHrw6MKtuRl/PZOpO0LOPuDE3aDu3pEWlr2uN8w8TuqlpRctx/LzG5OLYpovQtF0sjJwckHWwGl9Ejq6OIp+fNV20UA8Pfft5vN7Piwx+Xhnx83KOn9egpJcXzqSfV/v8vEQpvbyuKv28GCy9vII9s/277D73SP++VmAOXv37AocPt29flXGD+/alJF/Fs69/+Y0CaEADGtCABjSgAQ1oQAMa0IAGNKABDWhAAxrQgAY0oAENaEAD2mn5A+vvW53hgssqAAAAAElFTkSuQmCC",
};

// ---- server/page.mjs ----
// Worker 주소(/)에서 보이는 웹 페이지(폰 홈 화면에 앱처럼 깔 수 있음).
// - AI 바로가기: 누르면 최신 핸드오프를 복사하고 그 AI를 연다.
// - 최신 핸드오프 가져오기, AI가 만든 블록 저장하기
// - 이전 버전: 예전 핸드오프 보기, 지금 것과 비교, 되돌리기(새 저장으로. 이력은 지우지 않는다)
// 키는 이 브라우저(localStorage)에만 저장된다. 주소·manifest·서비스 워커에는 키가 들어가지 않는다.
// 아래 PAGE_HTML은 String.raw라서 백슬래시를 그대로 쓴다. 페이지 스크립트에 백틱과 달러+중괄호는 쓰지 않는다.

// 두 글을 줄 단위로 비교한다. [기호, 줄] 목록: " " 같음, "-" a에만, "+" b에만. 너무 길면 null.
function lineDiff(a, b) {
  const A = String(a).split("\n");
  const B = String(b).split("\n");
  const n = A.length;
  const m = B.length;
  if (n * m > 4000000) return null;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      out.push([" ", A[i]]);
      i++;
      j++;
    } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) out.push(["-", A[i++]]);
    else out.push(["+", B[j++]]);
  }
  while (i < n) out.push(["-", A[i++]]);
  while (j < m) out.push(["+", B[j++]]);
  return out;
}

// AI 바로가기. pull=true는 커넥터로 직접 가져오는 곳이라 본문 대신 '싱크 가져와' 한 줄을 복사한다.
const SHORTCUTS = [
  { name: "Claude", url: "https://claude.ai/new", pull: true },
  { name: "ChatGPT", url: "https://chatgpt.com/" },
  { name: "Copilot", url: "https://github.com/copilot" },
  { name: "Gemini", url: "https://gemini.google.com/app" },
  { name: "Grok", url: "https://grok.com/" },
];

const MANIFEST = JSON.stringify({
  name: "ai-sync",
  short_name: "ai-sync",
  description: "AI 사이 작업 핸드오프: 가져오기, 저장, 이전 버전",
  lang: "ko",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#fafafa",
  theme_color: "#2d5be3",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

// 서비스 워커: 페이지 껍데기와 아이콘만 저장해 둔다(오프라인이면 마지막 페이지를 보여 줌).
// API 응답(핸드오프 본문, 키가 붙은 요청)은 저장하지 않는다.
const SW_JS = `const C = "ai-sync-v1";
const SHELL = ["/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const r = e.request;
  if (r.method !== "GET") return;
  const u = new URL(r.url);
  if (u.origin !== location.origin) return;
  if (r.mode === "navigate" && u.pathname === "/") {
    e.respondWith(
      fetch(r)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(C).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/")),
    );
  } else if (SHELL.includes(u.pathname)) {
    e.respondWith(caches.match(u.pathname).then((m) => m || fetch(r)));
  }
});
`;

const shortcutLinks = SHORTCUTS.map(
  (s) => `<a class="ai" href="${s.url}" target="_blank" rel="noopener noreferrer" data-ai="${s.name}"${s.pull ? ' data-pull="1"' : ""}>${s.name}</a>`,
).join("");

const PAGE_HTML = String.raw`<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><title>ai-sync</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#2d5be3">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="ai-sync">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right));padding-bottom:max(16px,env(safe-area-inset-bottom));color:#222;background:#fafafa}
h1{font-size:20px;margin:0}h2{font-size:16px;margin:22px 0 6px}.top{display:flex;align-items:center;gap:8px;margin-bottom:12px}.top h1{flex:1}
input,textarea,button{font:inherit;box-sizing:border-box}input,textarea{width:100%;padding:8px;border:1px solid #bbb;border-radius:6px;background:#fff;color:inherit}
textarea{min-height:170px;font-family:ui-monospace,monospace;font-size:13px}
button{min-height:40px;padding:8px 14px;margin:6px 6px 0 0;border:0;border-radius:6px;background:#2d5be3;color:#fff;cursor:pointer}
button.alt{background:#666}button.danger{background:#b3261e}button:disabled{opacity:.45;cursor:default}
.row{display:flex;gap:8px}.row>*{flex:1}.hint{font-size:13px;color:#666;margin:4px 0}
.ais{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:8px}
a.ai{display:flex;align-items:center;justify-content:center;min-height:48px;border-radius:8px;background:#fff;border:1px solid #ccd;color:#1d3fae;font-weight:600;text-decoration:none}
a.ai:active{background:#e6ecff}
#histList button{display:block;width:100%;text-align:left;background:#fff;color:#222;border:1px solid #ccd;margin:6px 0 0}
#histList button.on{border-color:#2d5be3;box-shadow:0 0 0 2px #2d5be3 inset}.tag{font-size:12px;background:#2d5be3;color:#fff;border-radius:4px;padding:1px 6px;margin-left:6px}
#diff{white-space:pre-wrap;font:12px/1.45 ui-monospace,monospace;background:#fff;border:1px solid #ccd;border-radius:6px;padding:8px;max-height:50vh;overflow:auto}
#diff .del{background:#fde7e7;color:#8a1c1c}#diff .add{background:#e5f6e8;color:#185c25}#diff .same{color:#888}
#msg{position:sticky;bottom:0;margin-top:14px;padding:10px 12px;border-radius:8px;background:#eef2ff;white-space:pre-wrap;word-break:break-all}#msg:empty{display:none}
@media (max-width:520px){.row{flex-direction:column;gap:4px}button{width:100%;margin-right:0}}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}input,textarea{background:#1b1b1b;border-color:#444}a.ai,#histList button,#diff{background:#1b1b1b;border-color:#444;color:#cfd8ff}#histList button{color:#eee}.hint{color:#aaa}#msg{background:#1d2540}#diff .del{background:#3a1717;color:#f2b8b8}#diff .add{background:#173a20;color:#b8f2c4}}
</style></head><body>
<div class="top"><h1>ai-sync</h1><button id="install" class="alt" hidden>홈 화면에 설치</button></div>
<p id="iosHint" class="hint" hidden>iPhone: 아래 공유 버튼을 누르고 "홈 화면에 추가"를 고르면 앱처럼 깔려요.</p>
<div class="row"><label>키<input id="key" type="password" autocomplete="off" placeholder="SYNC_API_KEY"></label>
<label>프로젝트<input id="project" placeholder="default" autocomplete="off"></label></div>
<button class="alt" id="saveKey">이 기기에 기억</button>

<h2>AI 바로가기</h2>
<div class="ais">${shortcutLinks}</div>
<label class="hint"><input id="copyOnOpen" type="checkbox" style="width:auto" checked> 열 때 최신본 복사(Claude는 '싱크 가져와' 한 줄)</label>

<h2>1. 최신 핸드오프 가져오기</h2>
<button id="load">불러오기</button><button id="copy" class="alt">복사</button>
<textarea id="latest" readonly placeholder="불러오면 여기에 나옵니다. 복사해서 AI에 붙여넣으세요."></textarea>

<h2>2. AI가 만든 블록 저장하기</h2>
<textarea id="block" placeholder="---&#10;source: gemini&#10;project: default&#10;base: (가져온 핸드오프의 updated, 없었으면 none)&#10;---&#10;## 상태&#10;..."></textarea>
<label><input id="force" type="checkbox" style="width:auto"> base 없이 저장(최신본을 확인하고 합쳤을 때만)</label><br>
<button id="save">저장</button>

<h2>3. 이전 버전</h2>
<button id="histLoad" class="alt">목록 보기</button>
<div id="histList"></div><button id="histMore" class="alt" hidden>더 보기</button>
<div id="view" hidden>
<h2 id="viewTitle"></h2>
<button id="viewCopy" class="alt">복사</button><button id="viewDiff" class="alt">지금 것과 비교</button><button id="restore" class="danger">이 버전으로 되돌리기</button>
<p id="diffNote" class="hint" hidden>빨강: 지금 최신본에만 있는 줄 · 초록: 이 버전에만 있는 줄</p>
<div id="diff" hidden></div>
<textarea id="viewText" readonly></textarea>
</div>
<div id="msg" role="status"></div>
<script>
${lineDiff.toString()}
var $ = function (id) { return document.getElementById(id); };
var NL = String.fromCharCode(10);
var params = new URLSearchParams(location.search);
var latestUpdated = null, hist = [], shown = 0, sel = null;
$("key").value = localStorage.getItem("aiSyncKey") || "";
$("project").value = params.get("project") || localStorage.getItem("aiSyncProject") || "";
$("copyOnOpen").checked = localStorage.getItem("aiSyncCopyOnOpen") !== "0";
function msg(t) { $("msg").textContent = t; }
function hdr() { return { authorization: "Bearer " + $("key").value.trim() }; }
function proj() { return $("project").value.trim() || "default"; }
function hasKey() { return !!$("key").value.trim(); }
function updOf(md) { var m = /^updated: (.+)$/m.exec(md || ""); return m ? m[1].trim() : null; }
function fmt(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString("ko-KR", { month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit", second: "2-digit" }); }
function pageLink() { return location.origin + "/?project=" + encodeURIComponent(proj()); }

async function getLatest() {
  var r = await fetch("/latest?format=md&project=" + encodeURIComponent(proj()), { headers: hdr() });
  var t = await r.text();
  if (r.status === 404) return { none: true };
  if (!r.ok) throw new Error(r.status === 401 ? "키가 맞지 않아요." : "오류 " + r.status + ": " + t);
  return { text: t };
}
async function load(quiet) {
  if (!hasKey()) { msg("키를 넣어 주세요."); return; }
  if (!quiet) msg("불러오는 중...");
  try {
    var x = await getLatest();
    if (x.none) { $("latest").value = ""; latestUpdated = "none"; msg("아직 저장된 핸드오프가 없어요. 블록의 base는 none으로 쓰세요."); return; }
    $("latest").value = x.text; latestUpdated = updOf(x.text);
    msg(quiet ? "최신본(" + fmt(latestUpdated) + ")을 불러왔어요. 바로가기를 누르면 복사하고 열어요." : "불러왔어요. 복사해서 AI에 붙여넣으세요.");
  } catch (e) { msg(e.message); }
}
function fallbackCopy(t, ok) {
  var ta = document.createElement("textarea");
  ta.value = t; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta); ta.select();
  var good = false; try { good = document.execCommand("copy"); } catch (e) {}
  ta.remove();
  msg(good ? ok : "복사하지 못했어요. 칸을 길게 눌러 복사하세요.");
}
function copyText(t, ok) {
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(function () { msg(ok); }, function () { fallbackCopy(t, ok); });
  else fallbackCopy(t, ok);
}

$("saveKey").onclick = function () {
  localStorage.setItem("aiSyncKey", $("key").value.trim());
  localStorage.setItem("aiSyncProject", $("project").value.trim());
  msg("이 기기에 기억했어요. 공용 PC에서는 쓰지 마세요.");
};
$("project").onchange = function () { $("latest").value = ""; latestUpdated = null; $("histList").textContent = ""; $("histMore").hidden = true; $("view").hidden = true; if (hasKey()) load(true); };
$("copyOnOpen").onchange = function () { localStorage.setItem("aiSyncCopyOnOpen", $("copyOnOpen").checked ? "1" : "0"); };
$("load").onclick = function () { load(false); };
$("copy").onclick = function () { if ($("latest").value) copyText($("latest").value, "복사했어요."); else msg("먼저 불러오기를 누르세요."); };

// 바로가기: 링크는 그대로 열리고(앱이 깔려 있으면 앱으로), 누르는 순간 복사한다.
document.querySelectorAll("a.ai").forEach(function (a) {
  a.addEventListener("click", function () {
    if (!$("copyOnOpen").checked) return;
    var name = a.dataset.ai;
    if (a.dataset.pull) {
      var p = proj();
      copyText("싱크 가져와" + (p !== "default" ? " (프로젝트 " + p + ")" : ""), "'싱크 가져와'를 복사했어요. " + name + " 입력창에 붙여넣으세요.");
      return;
    }
    var t = $("latest").value;
    var ok = "최신본을 복사했어요. " + name + " 입력창에 붙여넣으세요.";
    if (t) { copyText(t, ok); return; }
    if (hasKey() && window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      var blob = getLatest().then(function (x) {
        if (x.none) throw new Error("none");
        $("latest").value = x.text; latestUpdated = updOf(x.text);
        return new Blob([x.text], { type: "text/plain" });
      });
      navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(function () { msg(ok); }, function () { msg("복사하지 못했어요. 1번에서 불러온 뒤 다시 눌러 주세요."); });
      return;
    }
    msg("최신본을 아직 안 불러와서 복사하지 않았어요.");
  });
});

$("save").onclick = async function () {
  msg("저장하는 중...");
  var r = await fetch("/paste?project=" + encodeURIComponent(proj()) + ($("force").checked ? "&force=1" : ""), { method: "POST", headers: Object.assign({ "content-type": "text/plain; charset=utf-8" }, hdr()), body: $("block").value });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    $("block").value = "";
    await load(true);
    msg("저장했어요. updated: " + d.updated + NL + "불러오는 곳: " + (d.page || pageLink()) + NL + "다른 AI에서 이어가면 됩니다.");
  } else msg("저장 안 됨 (" + r.status + "): " + (d.error || ""));
};

// ---- 이전 버전 ----
function sourceName(s) { return { claude: "Claude", gpt: "ChatGPT", gemini: "Gemini", copilot: "Copilot", grok: "Grok" }[s] || s; }
async function loadHistory() {
  if (!hasKey()) { msg("키를 넣어 주세요."); return; }
  msg("이전 버전 목록을 불러오는 중...");
  var r = await fetch("/history?project=" + encodeURIComponent(proj()), { headers: hdr() });
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok) { msg("오류 " + r.status + ": " + (d.error || "")); return; }
  hist = d.items || []; latestUpdated = d.updated || "none";
  shown = 0; sel = null; $("histList").textContent = ""; $("view").hidden = true;
  if (!hist.length) { $("histMore").hidden = true; msg("이전 버전이 없어요."); return; }
  more();
  msg(hist.length + "개 버전이 있어요. 하나를 누르면 내용을 볼 수 있어요.");
}
function more() {
  hist.slice(shown, shown + 30).forEach(function (it) {
    var b = document.createElement("button");
    b.textContent = fmt(it.time) + " · " + sourceName(it.source);
    if (it.current) { var s = document.createElement("span"); s.className = "tag"; s.textContent = "지금 최신"; b.appendChild(s); }
    b.onclick = function () { view(it, b); };
    $("histList").appendChild(b);
  });
  shown = Math.min(hist.length, shown + 30);
  $("histMore").hidden = shown >= hist.length;
}
async function view(it, btn) {
  msg("불러오는 중...");
  var r = await fetch("/item?path=" + encodeURIComponent(it.path), { headers: hdr() });
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok) { msg("오류 " + r.status + ": " + (d.error || "")); return; }
  sel = it; sel.content = d.content;
  document.querySelectorAll("#histList button").forEach(function (x) { x.classList.toggle("on", x === btn); });
  $("viewTitle").textContent = fmt(it.time) + " · " + sourceName(it.source) + (it.current ? " (지금 최신)" : "");
  $("viewText").value = d.content;
  $("restore").disabled = !!it.current;
  $("diff").hidden = true; $("diffNote").hidden = true;
  $("view").hidden = false; $("view").scrollIntoView({ behavior: "smooth", block: "start" });
  msg(it.current ? "지금 최신본과 같은 버전이에요." : "이 버전을 다시 쓰려면 '이 버전으로 되돌리기'를 누르세요.");
}
$("histLoad").onclick = loadHistory;
$("histMore").onclick = more;
$("viewCopy").onclick = function () { if (sel) copyText(sel.content, "이 버전을 복사했어요."); };
$("viewDiff").onclick = async function () {
  if (!sel) return;
  if (!$("latest").value) await load(true);
  var cur = $("latest").value;
  if (!cur) { msg("비교할 최신본이 없어요."); return; }
  var diff = lineDiff(cur, sel.content);
  var box = $("diff"); box.textContent = "";
  if (!diff) { msg("너무 길어서 비교하지 못했어요."); return; }
  var changed = 0;
  diff.forEach(function (x) {
    var line = document.createElement("div");
    line.className = x[0] === "-" ? "del" : x[0] === "+" ? "add" : "same";
    line.textContent = x[0] + " " + x[1];
    if (x[0] !== " ") changed++;
    box.appendChild(line);
  });
  box.hidden = false; $("diffNote").hidden = false;
  msg(changed ? "다른 줄이 " + changed + "개 있어요." : "지금 최신본과 내용이 같아요.");
};
$("restore").onclick = async function () {
  if (!sel || sel.current) return;
  if (!confirm(fmt(sel.time) + " (" + sourceName(sel.source) + ") 버전을 다시 최신본으로 저장할까요?" + NL + "지금 최신본은 지워지지 않고 이전 버전 목록에 남아요.")) return;
  msg("되돌리는 중...");
  var r = await fetch("/restore", { method: "POST", headers: Object.assign({ "content-type": "application/json" }, hdr()), body: JSON.stringify({ project: proj(), path: sel.path, base_updated: latestUpdated || "none" }) });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    await loadHistory(); await load(true);
    msg("되돌렸어요. 새 updated: " + d.updated + NL + "불러오는 곳: " + (d.page || pageLink()));
  } else if (r.status === 409) {
    await loadHistory();
    msg("그 사이 새로 저장된 게 있어요. 목록을 다시 불러왔으니 확인하고 다시 해 보세요.");
  } else msg("되돌리지 못했어요 (" + r.status + "): " + (d.error || ""));
};

// ---- 홈 화면 앱 ----
var installEvt = null;
window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; $("install").hidden = false; });
$("install").onclick = async function () { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("install").hidden = true; };
var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone;
if (!standalone && /iPhone|iPad|iPod/.test(navigator.userAgent)) $("iosHint").hidden = false;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(function () {});
if (hasKey()) load(true); else msg("키를 넣고 '이 기기에 기억'을 누르세요.");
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

// 이전 버전 목록: sync/log/<project>/ 의 이력 파일(새것부터). 지금 최신본과 같은 저장이면 current.
async function historyOf(gh, project) {
  const p = sanitizeProject(project);
  const [files, latest] = await Promise.all([gh.list(`${ROOT}log/${p}`), gh.read(handoffPath(p))]);
  const updated = latest ? parseUpdated(latest.content) : null;
  const source = latest ? /^source: (.+)$/m.exec(latest.content)?.[1]?.trim() : null;
  const items = files.filter((f) => f.type === "file").map((f) => parseLogName(f.path)).filter(Boolean);
  items.sort((a, b) => b.time.localeCompare(a.time));
  // 예전 저장은 이력 파일 시각과 updated가 몇 ms 다를 수 있어 가장 새 이력 하나만 3초 안이면 같은 것으로 본다.
  if (items[0] && updated && items[0].source === source && Math.abs(Date.parse(items[0].time) - Date.parse(updated)) < 3000) items[0].current = true;
  return { project: p, updated, items };
}

// 이전 버전 되돌리기: 그 이력 파일 내용을 새 핸드오프로 다시 저장한다(커밋 하나 추가, 이력은 지우지 않음).
// base_updated는 사용자가 본 최신본의 updated. 그 사이 누가 저장했으면 409.
async function restoreVersion(gh, body) {
  const project = sanitizeProject(body?.project);
  const path = normalizePath(String(body?.path || ""));
  const info = parseLogName(path);
  if (!info || !path.startsWith(`${ROOT}log/${project}/`)) throw new SyncError(400, "이 프로젝트의 이전 버전 파일이 아닙니다");
  if (body.base_updated == null || body.base_updated === "") throw new SyncError(428, "base_updated(지금 본 최신본의 updated)가 필요합니다");
  const item = await gh.read(path);
  if (!item) throw new SyncError(404, "이전 버전 파일이 없습니다");
  const old = parseBlock(item.content);
  const oldUpdated = parseUpdated(item.content) || info.time;
  const note = `되돌림: ${oldUpdated} 버전을 다시 최신본으로(되돌리기 전 최신: ${body.base_updated})`;
  const next = { ...old, project, base_updated: String(body.base_updated), context: [old.context, note].filter(Boolean).join("\n") };
  return gh.saveHandoff(next, { message: `sync: restore ${oldUpdated} (${project})` });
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

async function callTool(gh, name, a = {}, origin = "") {
  switch (name) {
    case "sync_pull": {
      const item = await gh.read(handoffPath(a.project));
      return item ? item.content : "NONE";
    }
    case "sync_push": {
      const r = await gh.saveHandoff({ ...a, source: a.source || "claude" });
      // 저장 뒤 대화창에 보여 줄 "불러오는 곳" 링크(키 없음. 페이지가 기기에 기억한 키를 쓴다).
      return `OK updated=${r.updated} path=${r.path}\n불러오는 곳: ${pageUrl(origin, a.project)}`;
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

async function handleMcp(req, env, origin) {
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
        serverInfo: { name: "ai-sync", version: "1.5.0" },
        instructions: "Claude·ChatGPT·Gemini·Copilot·Grok 사이 작업 핸드오프 저장소. '싱크 가져와'는 sync_pull, '싱크 넘겨'는 sync_pull 후 합쳐서 sync_push(source는 부르는 AI 자신).",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      try {
        const text = await callTool(store(env), msg.params?.name, msg.params?.arguments, origin);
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
  if (p === "/health") return jsonRes({ ok: true, version: "1.5.0" });
  if (p === "/" && req.method === "GET") {
    return new Response(PAGE_HTML, {
      headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "referrer-policy": "no-referrer" },
    });
  }
  // 홈 화면 앱(PWA) 파일. 키 없이 열리고 비밀 값이 없다.
  if (req.method === "GET" && p === "/manifest.webmanifest") {
    return new Response(MANIFEST, { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "max-age=3600" } });
  }
  if (req.method === "GET" && p === "/sw.js") {
    return new Response(SW_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
  }
  if (req.method === "GET" && Object.hasOwn(ICONS, p)) {
    const bin = atob(ICONS[p]);
    return new Response(Uint8Array.from(bin, (c) => c.charCodeAt(0)), { headers: { "content-type": "image/png", "cache-control": "max-age=86400" } });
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
    return handleMcp(req, env, url.origin);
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
    const body = await req.json();
    const r = await gh.saveHandoff(body);
    return jsonRes({ ...r, page: pageUrl(url.origin, body.project) });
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
    const r = await gh.saveHandoff(body, { chain: true });
    return jsonRes({ ...r, page: pageUrl(url.origin, body.project) });
  }

  if (isRead && p === "/history") {
    return jsonRes(await historyOf(gh, url.searchParams.get("project")));
  }

  if (req.method === "POST" && p === "/restore") {
    const r = await restoreVersion(gh, await req.json());
    return jsonRes({ ...r, page: pageUrl(url.origin, r.path.slice(`${ROOT}handoff/`.length, -3)) });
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
