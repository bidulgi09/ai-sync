// ai-sync 공통 규칙: 핸드오프 형식, 경로 규칙, 민감정보 차단.
// 서버(worker.js)와 스킬 스크립트(sync.mjs)가 같은 파일을 쓴다.
// 스킬 폴더 안의 scripts/handoff.mjs는 이 파일의 복사본이다. 고친 뒤에는 `node tools/build.mjs`로 복사한다.

export const ROOT = "sync/";
export const SOURCES = ["claude", "gpt", "gemini", "copilot", "grok"];
// 저장한 쪽. AI 다섯 + web(웹 페이지에서 분담을 고친 저장). AI 도구의 source 목록에는 web을 넣지 않는다.
export const WRITERS = [...SOURCES, "web"];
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
  ["failed", "안 된 것"], // 해 봤지만 안 된 것 "시도 → 이유 한 줄". 다음 AI가 같은 시도를 되풀이하지 않게
  ["next_steps", "다음"], // 이어받는 쪽이 바로 할 일, 순서대로
  ["tasks", "분담"], // AI별 할 일. "[ ] gemini: 할 일", 끝나면 "[x] gemini: 할 일 → 결과"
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
  if (!WRITERS.includes(body.source)) throw new SyncError(400, `source는 ${SOURCES.join(", ")} 중 하나`);
  if (typeof body.summary !== "string" || !body.summary.trim()) throw new SyncError(400, "summary가 필요합니다");
  if (body.context != null && typeof body.context !== "string") throw new SyncError(400, "context는 문자열");
  for (const k of ARRAY_FIELDS) {
    const v = body[k];
    if (v == null) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new SyncError(400, `${k}는 문자열 배열`);
  }
}

// JSON에서 discarded로 보내도 failed(안 된 것)로 받는다.
export function aliasFields(body) {
  if (!body || typeof body !== "object" || body.discarded == null) return body;
  const { discarded, ...rest } = body;
  if (rest.failed == null) rest.failed = discarded;
  return rest;
}

export function buildHandoff(body, date = new Date()) {
  body = aliasFields(body);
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
    let v = body[key];
    if (key === "tasks" && Array.isArray(v)) v = v.map(normalizeTaskLine);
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
// AI가 섹션 이름을 조금 다르게 써도 받는다.
// "버린 것"(다른 도구의 DISCARDED 칸)도 같은 칸으로 받는다. 칸은 하나만 둔다.
Object.assign(TITLE_TO_KEY, {
  안된것: "failed", "안 된것": "failed", "안된 것": "failed", 실패: "failed", "실패한 것": "failed", "해 봤지만 안 된 것": "failed",
  "버린 것": "failed", 버린것: "failed", "버린 방법": "failed", discarded: "failed", failed: "failed", "failed approaches": "failed",
});

export function parseBlock(raw) {
  let text = stripSettings(String(raw || "").replace(/\r\n?/g, "\n"));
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
      key = TITLE_TO_KEY[h[1]] || TITLE_TO_KEY[h[1].toLowerCase()] || null;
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

// ---- 분담(AI별 할 일) ----
// 한 줄 형식: "[ ] gemini: 경쟁 서비스 3곳 조사"  끝: "[x] gemini: ... → 결과"  취소: "[-] gemini: ..."
// AI가 조금 다르게 써도(체크 없이, 한글 이름, ✓, ->) 읽어서 위 형식으로 고쳐 저장한다.
const OWNER_ALIASES = {
  claude: "claude", 클로드: "claude",
  gpt: "gpt", chatgpt: "gpt", 챗gpt: "gpt", 지피티: "gpt", 챗지피티: "gpt", openai: "gpt",
  gemini: "gemini", 제미나이: "gemini", 제미니: "gemini", 잼민이: "gemini",
  copilot: "copilot", 코파일럿: "copilot", "github copilot": "copilot",
  grok: "grok", 그록: "grok",
};
export const ownerOf = (name) => OWNER_ALIASES[String(name || "").trim().toLowerCase()] || null;

const TASK_RE = /^\s*(?:[-*]\s*)?(?:\[\s*([xX✓✔vV\-~]?)\s*\]\s*)?([^:：\s][^:：]{0,24}?)\s*[:：]\s*(.+)$/;

export function parseTask(line) {
  const raw = clean(String(line || "")).replace(/\n+/g, " / ");
  const m = TASK_RE.exec(raw);
  const owner = m ? ownerOf(m[2]) : null;
  const mark = m ? m[1] || "" : "";
  const hasBox = /^\s*(?:[-*]\s*)?\[/.test(raw);
  if (!m || (!owner && !hasBox)) {
    const box = /^\s*(?:[-*]\s*)?\[\s*([xX✓✔vV\-~]?)\s*\]\s*(.+)$/.exec(raw);
    return {
      owner: null,
      status: box ? statusOf(box[1]) : "open",
      ...splitResult(box ? box[2] : raw),
    };
  }
  return { owner: owner || null, status: statusOf(mark), ...splitResult(owner ? m[3] : `${m[2]}: ${m[3]}`) };
}
function statusOf(mark) {
  if (/^[xX✓✔vV]$/.test(mark)) return "done";
  if (/^[-~]$/.test(mark)) return "cancel";
  return "open";
}
function splitResult(s) {
  const i = s.search(/\s*(→|->|=>)\s*/);
  if (i < 0) return { text: s.trim(), result: "" };
  return { text: s.slice(0, i).trim(), result: s.slice(i).replace(/^\s*(→|->|=>)\s*/, "").trim() };
}
export function formatTask(t) {
  const box = t.status === "done" ? "[x]" : t.status === "cancel" ? "[-]" : "[ ]";
  return `${box} ${t.owner ? `${t.owner}: ` : ""}${t.text}${t.result ? ` → ${t.result}` : ""}`;
}
export const normalizeTaskLine = (line) => (clean(String(line || "")) ? formatTask(parseTask(line)) : "");
// 같은 할 일인지는 담당·상태·결과를 빼고 할 일 글자만으로 본다(담당 바꾸기·완료 표시는 같은 할 일).
export const taskKey = (line) => parseTask(line).text.replace(/\s+/g, " ").toLowerCase();

// 웹 페이지가 보여 줄 AI별 진행
export function taskBoard(body) {
  const tasks = (body?.tasks || []).map((line) => ({ ...parseTask(line), key: taskKey(line) }));
  const by = {};
  for (const o of [...SOURCES, "none"]) by[o] = { open: 0, done: 0, cancel: 0 };
  for (const t of tasks) by[t.owner || "none"][t.status]++;
  return { tasks, by };
}

// 웹 페이지에서 분담 고치기: add(담당·할 일) / set(담당·상태 바꾸기) / remove
export function applyTaskOp(body, op) {
  const tasks = [...(body.tasks || [])];
  const find = () => {
    const i = tasks.findIndex((l) => taskKey(l) === String(op.key || "").trim().toLowerCase());
    if (i < 0) throw new SyncError(404, "그 할 일을 찾지 못했어요. 새로 불러온 뒤 다시 해 보세요");
    return i;
  };
  const owner = op.owner == null || op.owner === "" ? undefined : op.owner === "none" ? null : ownerOf(op.owner);
  if (owner === null && op.owner !== "none") throw new SyncError(400, "담당은 claude, gpt, gemini, copilot, grok 중 하나");
  if (op.op === "add") {
    const text = clean(String(op.text || "")).replace(/\n+/g, " ");
    if (!text) throw new SyncError(400, "할 일을 적어 주세요");
    if (text.length > 300) throw new SyncError(400, "할 일은 300자까지");
    const t = { owner: owner ?? null, status: "open", text, result: "" };
    if (tasks.some((l) => taskKey(l) === taskKey(formatTask(t)))) throw new SyncError(409, "같은 할 일이 이미 있어요");
    tasks.push(formatTask(t));
  } else if (op.op === "set") {
    const i = find();
    const t = parseTask(tasks[i]);
    if (owner !== undefined) t.owner = owner;
    if (op.text != null) {
      const text = clean(String(op.text)).replace(/\n+/g, " ");
      if (!text) throw new SyncError(400, "할 일을 적어 주세요");
      if (text.length > 300) throw new SyncError(400, "할 일은 300자까지");
      if (tasks.some((l, j) => j !== i && taskKey(l) === taskKey(formatTask({ ...t, text })))) throw new SyncError(409, "같은 할 일이 이미 있어요");
      t.text = text;
    }
    if (op.status != null) {
      if (!["open", "done", "cancel"].includes(op.status)) throw new SyncError(400, "status는 open, done, cancel");
      t.status = op.status;
    }
    tasks[i] = formatTask(t);
  } else if (op.op === "remove") {
    tasks.splice(find(), 1);
  } else throw new SyncError(400, "op는 add, set, remove 중 하나");
  return { ...body, tasks };
}

// ---- 자동 합치기 ----
// 두 AI가 같은 최신본(base)을 읽고 따로 저장하면 뒤에 저장한 쪽이 409를 받았다.
// 이제는 base 버전(이력 log에 남아 있음)을 찾아 3방향으로 합친다: base에서 "내가" 바꾼 것만 지금 최신본에 얹는다.
// 목록 섹션은 항목 단위, 분담은 할 일 단위(끝남이 열림보다 우선), 상태·맥락은 줄 단위로 합친다.
function mergeList(b = [], t = [], o = []) {
  const bs = new Set(b);
  const os = new Set(o);
  const removed = new Set(b.filter((x) => !os.has(x)));
  const out = t.filter((x) => !removed.has(x));
  for (const x of o) if (!bs.has(x) && !out.includes(x)) out.push(x);
  return out;
}
function pickTask(a, b) {
  const ta = parseTask(a);
  const tb = parseTask(b);
  const rank = { open: 0, cancel: 1, done: 2 };
  if (rank[ta.status] !== rank[tb.status]) return rank[ta.status] > rank[tb.status] ? a : b;
  if (ta.result && tb.result && ta.result !== tb.result) return formatTask({ ...tb, result: `${ta.result} / ${tb.result}` });
  return b;
}
function mergeTasks(b = [], t = [], o = []) {
  const B = new Map(b.map((l) => [taskKey(l), l]));
  const O = new Map(o.map((l) => [taskKey(l), l]));
  const out = new Map(t.map((l) => [taskKey(l), l]));
  for (const k of B.keys()) if (!O.has(k)) out.delete(k);
  for (const [k, l] of O) {
    if (B.get(k) === l) continue;
    const cur = out.get(k);
    if (cur == null || cur === B.get(k) || cur === l) out.set(k, l);
    else out.set(k, pickTask(cur, l));
  }
  return [...out.values()];
}
function mergeText(b = "", t = "", o = "") {
  if (o === b || o === t) return t;
  if (t === b) return o;
  const lines = t.split("\n");
  for (const x of o.split("\n")) if (!lines.includes(x)) lines.push(x);
  return lines.join("\n");
}
export function mergeBodies(base, theirs, ours) {
  const out = { ...ours };
  for (const [k] of SECTIONS) {
    if (k === "summary" || k === "context") out[k] = mergeText(base[k], theirs[k], ours[k]) || undefined;
    else if (k === "tasks") out[k] = mergeTasks(base[k], theirs[k], ours[k]);
    else out[k] = mergeList(base[k], theirs[k], ours[k]);
  }
  return out;
}

// 다른 AI의 안 끝난 할 일은 지우지 못한다. 저장본에 빠져 있으면 되살린다(붙여넣기 AI가 블록을 다시 쓰다 빠뜨려도 안전).
// 빼려면 [-](취소)로 바꾸거나 웹 페이지에서 지운다.
// 단, 고쳐 쓰기는 지운 것으로 보지 않는다. 옛 줄이 빠지고, 같은 담당의 새 줄(지금 최신본에 없던 줄, 즉 저장하는 AI가 쓴 줄)이
// 옛 줄과 글자가 많이 겹치면(겹침 비율 ≥ 0.5) 그 새 줄이 옛 줄을 바꾼 것으로 본다. 새 줄 하나는 옛 줄 하나만 바꾼다.
// 짝이 없는 옛 줄(그냥 빠진 줄, 담당이 다른 새 줄, 전혀 다른 새 할 일)은 예전처럼 되살린다.
export const REWORD_MIN = 0.5;
function bigrams(s) {
  const t = String(s || "").toLowerCase().replace(/\s+/g, "");
  if (t.length < 2) return new Set(t ? [t] : []);
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}
// 짧은 쪽 글자쌍 중 몇 %가 긴 쪽에도 있는지(덧붙여 고친 경우도 1에 가깝다).
export function textOverlap(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n / Math.min(A.size, B.size);
}
export function keepOthersTasks(current, incoming) {
  if (!SOURCES.includes(incoming.source)) return { body: incoming, kept: 0, replaced: 0 };
  const have = new Set((incoming.tasks || []).map(taskKey));
  const curKeys = new Set((current?.tasks || []).map(taskKey));
  const missing = (current?.tasks || []).filter((l) => {
    const t = parseTask(l);
    return t.status === "open" && t.owner && t.owner !== incoming.source && !have.has(taskKey(l));
  });
  if (!missing.length) return { body: incoming, kept: 0, replaced: 0 };
  // 저장하는 AI가 새로 쓴 줄(최신본에 없던 할 일) 중 같은 담당 줄과 짝짓기. 겹침이 큰 쌍부터.
  const fresh = (incoming.tasks || []).map(parseTask).filter((t) => t.owner && !curKeys.has(t.text.replace(/\s+/g, " ").toLowerCase()));
  const pairs = [];
  missing.forEach((l, i) => {
    const old = parseTask(l);
    fresh.forEach((t, j) => {
      if (t.owner !== old.owner) return;
      const r = textOverlap(old.text, t.text);
      if (r >= REWORD_MIN) pairs.push([r, i, j]);
    });
  });
  pairs.sort((a, b) => b[0] - a[0]);
  const usedOld = new Set();
  const usedNew = new Set();
  for (const [, i, j] of pairs) {
    if (usedOld.has(i) || usedNew.has(j)) continue;
    usedOld.add(i);
    usedNew.add(j);
  }
  const add = missing.filter((_, i) => !usedOld.has(i));
  const replaced = usedOld.size;
  if (!add.length) return { body: incoming, kept: 0, replaced };
  return { body: { ...incoming, tasks: [...(incoming.tasks || []), ...add] }, kept: add.length, replaced };
}

// ---- 파일 저장(웹 페이지 올리기, 확장의 코드 블록 저장) ----
// 붙여넣기만 하는 AI(ChatGPT·Gemini·Copilot·Grok)는 직접 파일을 못 쓴다. 사용자가 웹·확장으로 files/<project>/에 올리고,
// 서버가 핸드오프의 `파일` 목록에 "files/<project>/이름: 한 줄 설명"을 넣어(같은 커밋) 다음 AI가 경로로 찾게 한다.
export const MAX_FILE = 500_000; // 글자 수. 텍스트(코드·문서)만 받는다
export const MAX_NOTE = 120;

// 이름(하위 폴더 가능)을 files/<project>/ 아래 경로로. rel은 핸드오프에 적는 모양(sync/ 없음).
export function filePathOf(project, name) {
  const p = sanitizeProject(project);
  let n = stripPath(String(name ?? "")).split("/").map((x) => x.trim()).join("/");
  const own = `files/${p}/`;
  if (n.startsWith(own)) n = n.slice(own.length);
  else if (n === "files" || n.startsWith("files/")) throw new SyncError(400, `다른 프로젝트 경로입니다. 이름만 적거나 ${own}로 시작하세요`);
  if (!n) throw new SyncError(400, "파일 이름이 필요합니다");
  if (n.length > 120) throw new SyncError(400, "파일 이름은 120자까지");
  const path = normalizePath(own + n);
  return { path, rel: path.slice(ROOT.length) };
}

// 코드·문서 같은 글만 받는다(그림·zip 같은 바이너리는 AI가 경로로 읽을 수 없고 저장도 깨진다).
export function assertTextFile(content) {
  if (typeof content !== "string") throw new SyncError(400, "content가 필요합니다");
  if (!content.trim()) throw new SyncError(400, "빈 파일입니다");
  if (content.length > MAX_FILE) throw new SyncError(413, "파일이 너무 큽니다(50만 자 제한). 나눠서 올리세요");
  if (/\u0000|\uFFFD{3,}/.test(content)) throw new SyncError(415, "글(텍스트) 파일이 아니에요. 그림(png·jpg·webp·gif)은 그림으로 올리고, zip 같은 파일은 안 돼요");
}

// ---- 그림 파일(웹 페이지 올리기) ----
// AI가 그린 그림(웹툰 컷 등)을 files/<project>/에 원래 바이트 그대로 저장한다. 글 파일과 달리 비밀 검사는 하지 않는다.
// 이름의 확장자와 파일 앞부분(매직 바이트)이 같은 종류여야 한다. SVG는 스크립트를 담을 수 있어 받지 않는다.
export const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
export const MAX_IMAGE = 5 * 1024 * 1024; // 바이트. base64로 보내면 약 6.7MB
const EXT_OF = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
export const extOf = (path) => /\.([a-z0-9]+)$/i.exec(String(path || ""))?.[1]?.toLowerCase() || "";
export const imageMimeOf = (path) => IMAGE_TYPES[extOf(path)] || null;

// 앞 몇 바이트로 그림 종류를 알아낸다. 모르면 null.
export function sniffImage(b) {
  if (!b || b.length < 4) return null;
  const at = (i, arr) => arr.every((x, j) => b[i + j] === x);
  if (b.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (b.length >= 6 && at(0, [0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b.length >= 12 && at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp";
  return null;
}
export const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
export const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);

// base64로 온 그림을 검사한다. "data:image/png;base64," 머리와 줄바꿈은 떼어 낸다.
export function checkImage(name, data) {
  if (typeof data !== "string") throw new SyncError(400, "content(그림 base64)가 필요합니다");
  const b64 = data.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!b64) throw new SyncError(400, "빈 파일입니다");
  if (b64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new SyncError(400, "그림 데이터(base64)가 깨졌어요. 다시 올려 주세요");
  const size = (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
  if (size > MAX_IMAGE) throw new SyncError(413, `그림이 너무 커요(${fmtSize(size)}). 한 장 5MB까지예요`);
  const want = imageMimeOf(name);
  if (!want) throw new SyncError(415, "그림 이름은 .png .jpg .jpeg .webp .gif 로 끝나야 해요");
  const got = sniffImage(b64ToBytes(b64.slice(0, 16)));
  if (!got) throw new SyncError(415, "png·jpg·webp·gif 그림이 아니에요");
  if (got !== want) throw new SyncError(415, `이 그림은 실제로 ${EXT_OF[got].toUpperCase()}예요. 이름을 .${EXT_OF[got]}로 바꿔 주세요`);
  return { b64, mime: got, size };
}

// 핸드오프 `파일` 줄에서 경로 부분(앞의 sync/, 따옴표·백틱은 무시)
const pathOfLine = (line) => /^\s*[`"']?(?:sync\/)?([^\s:`"'：]+)/.exec(String(line || ""))?.[1] || "";

// 파일 목록에 "rel: 설명"을 넣는다(같은 경로 줄은 바꾼다). 바뀐 게 없으면 같은 배열.
export function linkFile(files = [], rel, note) {
  const line = `${rel}: ${oneLine(note, MAX_NOTE) || "올린 파일"}`;
  const i = files.findIndex((l) => pathOfLine(l) === rel);
  if (i >= 0 && files[i] === line) return files;
  if (i >= 0) return files.map((l, j) => (j === i ? line : l)).filter((l, j) => j === i || pathOfLine(l) !== rel);
  return [...files, line];
}

// ---- 웹에서 바꾸는 설정(sync/settings.json) ----
// AI가 가져가는 글(sync_pull, /latest, /export, 바로가기 복사, 확장) 끝에 "## ai-sync 설정"으로 붙는다.
// 그래서 웹에서 바꾸면 다음에 가져올 때부터 모든 AI에 바로 적용된다(지침을 다시 붙여넣지 않아도 됨).
// AI 도구(sync_put, PUT /item)로는 이 파일을 쓸 수 없다. 키를 가진 사용자가 웹 페이지에서만 바꾼다.
export const SETTINGS_PATH = ROOT + "settings.json";
export const CHECKPOINTS = ["매단계", "큰단계", "한도근처", "끔"];
export const AI_NAMES = { claude: "Claude", gpt: "ChatGPT", gemini: "Gemini", copilot: "Copilot", grok: "Grok" };
export const DEFAULT_SETTINGS = {
  checkpoint: "큰단계",
  roles: {
    claude: "설계·구조 잡기, 검토, 긴 글·문서",
    gpt: "초안·아이디어, 글 다듬기, 요약",
    gemini: "웹 자료조사, 사실 확인, 최신 정보",
    copilot: "코드 작성·수정, 커밋, PR",
    grok: "실시간 소식, X 반응·트렌드",
  },
  extra: "",
};
const oneLine = (s, max) => clean(String(s ?? "")).replace(/\s*\n\s*/g, " ").slice(0, max);

// strict=true(웹에서 저장할 때)면 이상한 값에 400, 아니면 조용히 기본값.
export function normalizeSettings(raw, { strict = false } = {}) {
  const s = raw && typeof raw === "object" ? raw : {};
  const bad = (m) => {
    if (strict) throw new SyncError(400, m);
  };
  let checkpoint = s.checkpoint ?? DEFAULT_SETTINGS.checkpoint;
  if (!CHECKPOINTS.includes(checkpoint)) {
    bad(`체크포인트는 ${CHECKPOINTS.join(", ")} 중 하나`);
    checkpoint = DEFAULT_SETTINGS.checkpoint;
  }
  const roles = {};
  for (const ai of SOURCES) {
    const v = s.roles && Object.hasOwn(s.roles, ai) ? s.roles[ai] : DEFAULT_SETTINGS.roles[ai];
    if (typeof v !== "string") bad(`${ai} 담당은 글자로`);
    if (typeof v === "string" && v.length > 120) bad(`${ai} 담당은 120자까지`);
    roles[ai] = oneLine(typeof v === "string" ? v : DEFAULT_SETTINGS.roles[ai], 120);
  }
  let extra = typeof s.extra === "string" ? clean(s.extra) : "";
  if (extra.length > 1000) {
    bad("추가 지시는 1,000자까지");
    extra = extra.slice(0, 1000);
  }
  const out = { checkpoint, roles, extra };
  if (strict) assertNoSecret(JSON.stringify(out));
  return out;
}

export function renderSettings(raw) {
  const s = normalizeSettings(raw);
  const used = SOURCES.filter((ai) => s.roles[ai]);
  const off = SOURCES.filter((ai) => !s.roles[ai]);
  const lines = [
    "## ai-sync 설정",
    "(웹에서 정한 최신 설정. 지침의 같은 항목보다 우선. 핸드오프·블록에는 옮겨 적지 않는다.)",
    `ai-sync 설정: 체크포인트=${s.checkpoint}`,
    "분담 규칙:",
    `- 일을 나눠 달라고 하면 \`분담\` 섹션에 한 줄씩 \`[ ] 담당: 할 일\`. 담당은 ${used.join(", ") || "claude"} 중 하나. 사용자가 정한 담당이 먼저, 없으면 아래 강점에 맞춘다.`,
    "- 가져온 `분담`에 내 몫(`[ ] 내이름:`)이 있으면 그것부터 한다. 끝나면 `[x] 내이름: 할 일 → 결과 한 줄(긴 건 파일 경로)`.",
    "- 남의 몫은 글자 그대로 둔다. 사용자가 시킬 때만 맡고 담당을 내 이름으로 바꾼다. 빼라고 하면 지우지 말고 `[-]`.",
    "- 내 몫이 없으면 남은 일을 담당별 개수로 한 줄 알린다. 끝난 줄([x], [-])은 지우지 않고, 새로 나눌 때만 결과를 상태·결정에 옮기고 지운다.",
    "담당(강점):",
    ...used.map((ai) => `- ${ai}: ${s.roles[ai]}`),
  ];
  if (off.length) lines.push(`쓰지 않음(일을 주지 않는다): ${off.join(", ")}`);
  if (s.extra) lines.push("추가 지시:", ...s.extra.split("\n").map((x) => x.trim()).filter(Boolean));
  return lines.join("\n") + "\n";
}

// 가져온 글에서 설정 부분을 떼어 낸다(블록 저장, 비교할 때).
export function stripSettings(text) {
  const s = String(text ?? "");
  const i = s.search(/(^|\n)## ai-sync 설정[ \t]*(\n|$)/);
  return i < 0 ? s : s.slice(0, i).replace(/\s+$/, "") + "\n";
}
export const withSettings = (md, settings) => `${String(md || "NONE").trimEnd()}\n\n${renderSettings(settings)}`;
