// ai-sync 공통 규칙: 핸드오프 형식, 경로 규칙, 민감정보 차단.
// 서버(worker.js)와 스킬 스크립트(sync.mjs)가 같은 파일을 쓴다.
// 스킬 폴더 안의 scripts/handoff.mjs는 이 파일의 복사본이다. 고친 뒤에는 `node tools/build.mjs`로 복사한다.

export const ROOT = "sync/";
export const SOURCES = ["claude", "gpt", "gemini", "copilot", "grok"];
const PATH_RE = /^[\p{L}\p{N}._\- \/]+$/u;
const MAX_HANDOFF = 60_000; // 핸드오프는 요약이다. 긴 코드·문서는 files/에 따로 저장하고 경로만 적는다.

export class SyncError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 앞뒤 슬래시와 sync/ 접두사를 떼어 sync/ 기준 상대 경로로 만든다.
// "handoff/", "/handoff", "sync/handoff/" 모두 "handoff"가 되고, "sync", "sync/", "/"는 ""(루트)가 된다.
export function stripPath(p) {
  let path = String(p).trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const rootName = ROOT.replace(/\/$/, "");
  if (path === rootName) return "";
  if (path.startsWith(ROOT)) path = path.slice(ROOT.length);
  return path;
}

// 외부에서 받은 경로를 sync/ 아래로 강제하고, 상위 경로 접근을 막는다.
export function normalizePath(p) {
  if (typeof p !== "string" || !p.trim()) throw new SyncError(400, "path가 필요합니다");
  const path = stripPath(p);
  if (!path) throw new SyncError(400, "path가 필요합니다");
  if (!PATH_RE.test(path) || path.split("/").some((s) => s === ".." || s === "." || s === "")) {
    throw new SyncError(400, "허용되지 않는 경로입니다");
  }
  if (path.length > 200) throw new SyncError(400, "경로가 너무 깁니다");
  return ROOT + path;
}

export function sanitizeProject(p) {
  const s = String(p || "default").trim().replace(/[^\p{L}\p{N}_-]/gu, "-").slice(0, 60);
  return s || "default";
}

export const handoffPath = (project) => `${ROOT}handoff/${sanitizeProject(project)}.md`;
export const logPath = (project, source, date = new Date()) =>
  `${ROOT}log/${sanitizeProject(project)}/${date.toISOString().replace(/[:.]/g, "-")}-${source}.md`;

// 이력 파일 이름(2026-12-15T11-48-00-123Z-claude.md)에서 저장 시각과 source를 읽는다. 형식이 다르면 null.
export function parseLogName(path) {
  const m = /(?:^|\/)(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-([a-z]+)\.md$/.exec(String(path || ""));
  return m ? { path, time: `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`, source: m[6] } : null;
}

// 핸드오프를 불러오는 웹 페이지 주소. 키는 넣지 않는다(페이지가 이 브라우저에 기억한 키를 쓴다).
export const pageUrl = (origin, project) =>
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

export function findSecret(text) {
  if (typeof text !== "string" || !text) return null;
  for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) return label;
  const cards = text.match(/\b(?:\d[ -]?){13,19}\b/g) || [];
  for (const c of cards) {
    const digits = c.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return "카드번호";
  }
  return null;
}

export function assertNoSecret(text) {
  const hit = findSecret(text);
  if (hit) throw new SyncError(422, `민감정보로 보이는 값(${hit})이 있어 저장하지 않았습니다. 빼고 다시 보내세요`);
}

// ---- 핸드오프 형식 ----
// 토큰 절약 원칙: 빈 섹션은 아예 쓰지 않는다, 섹션 이름은 짧게, 빈 줄을 넣지 않는다.
// 데이터 보존 원칙: 섹션은 고정이고, 받는 쪽이 이 파일 하나로 작업을 이어갈 수 있어야 한다.
export const SECTIONS = [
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

export function validateHandoff(body) {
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

export function buildHandoff(body, date = new Date()) {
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

export function parseUpdated(md) {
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

export function checkBase(currentMd, baseUpdated, chainSource = null) {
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

export function parseBlock(raw) {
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
