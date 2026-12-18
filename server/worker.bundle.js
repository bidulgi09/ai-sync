// 자동 생성 파일(node tools/build.mjs). 직접 고치지 말고 shared/, server/를 고친 뒤 다시 만든다.
// Cloudflare 대시보드 > Worker > 코드 편집에 이 파일 내용을 통째로 붙여넣고 배포한다.

// ---- shared/handoff.mjs ----
// ai-sync 공통 규칙: 핸드오프 형식, 경로 규칙, 민감정보 차단.
// 서버(worker.js)와 스킬 스크립트(sync.mjs)가 같은 파일을 쓴다.
// 스킬 폴더 안의 scripts/handoff.mjs는 이 파일의 복사본이다. 고친 뒤에는 `node tools/build.mjs`로 복사한다.

const ROOT = "sync/";
const SOURCES = ["claude", "gpt", "gemini", "copilot", "grok"];
// 저장한 쪽. AI 다섯 + web(웹 페이지에서 분담을 고친 저장). AI 도구의 source 목록에는 web을 넣지 않는다.
const WRITERS = [...SOURCES, "web"];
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

function validateHandoff(body) {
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
function aliasFields(body) {
  if (!body || typeof body !== "object" || body.discarded == null) return body;
  const { discarded, ...rest } = body;
  if (rest.failed == null) rest.failed = discarded;
  return rest;
}

function buildHandoff(body, date = new Date()) {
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
// AI가 섹션 이름을 조금 다르게 써도 받는다.
// "버린 것"(다른 도구의 DISCARDED 칸)도 같은 칸으로 받는다. 칸은 하나만 둔다.
Object.assign(TITLE_TO_KEY, {
  안된것: "failed", "안 된것": "failed", "안된 것": "failed", 실패: "failed", "실패한 것": "failed", "해 봤지만 안 된 것": "failed",
  "버린 것": "failed", 버린것: "failed", "버린 방법": "failed", discarded: "failed", failed: "failed", "failed approaches": "failed",
});

function parseBlock(raw) {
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
const ownerOf = (name) => OWNER_ALIASES[String(name || "").trim().toLowerCase()] || null;

const TASK_RE = /^\s*(?:[-*]\s*)?(?:\[\s*([xX✓✔vV\-~]?)\s*\]\s*)?([^:：\s][^:：]{0,24}?)\s*[:：]\s*(.+)$/;

function parseTask(line) {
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
function formatTask(t) {
  const box = t.status === "done" ? "[x]" : t.status === "cancel" ? "[-]" : "[ ]";
  return `${box} ${t.owner ? `${t.owner}: ` : ""}${t.text}${t.result ? ` → ${t.result}` : ""}`;
}
const normalizeTaskLine = (line) => (clean(String(line || "")) ? formatTask(parseTask(line)) : "");
// 같은 할 일인지는 담당·상태·결과를 빼고 할 일 글자만으로 본다(담당 바꾸기·완료 표시는 같은 할 일).
const taskKey = (line) => parseTask(line).text.replace(/\s+/g, " ").toLowerCase();

// 웹 페이지가 보여 줄 AI별 진행
function taskBoard(body) {
  const tasks = (body?.tasks || []).map((line) => ({ ...parseTask(line), key: taskKey(line) }));
  const by = {};
  for (const o of [...SOURCES, "none"]) by[o] = { open: 0, done: 0, cancel: 0 };
  for (const t of tasks) by[t.owner || "none"][t.status]++;
  return { tasks, by };
}

// 웹 페이지에서 분담 고치기: add(담당·할 일) / set(담당·상태 바꾸기) / remove
function applyTaskOp(body, op) {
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
function mergeBodies(base, theirs, ours) {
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
const REWORD_MIN = 0.5;
function bigrams(s) {
  const t = String(s || "").toLowerCase().replace(/\s+/g, "");
  if (t.length < 2) return new Set(t ? [t] : []);
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}
// 짧은 쪽 글자쌍 중 몇 %가 긴 쪽에도 있는지(덧붙여 고친 경우도 1에 가깝다).
function textOverlap(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const x of A) if (B.has(x)) n++;
  return n / Math.min(A.size, B.size);
}
function keepOthersTasks(current, incoming) {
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
const MAX_FILE = 500_000; // 글자 수. 텍스트(코드·문서)만 받는다
const MAX_NOTE = 120;

// 이름(하위 폴더 가능)을 files/<project>/ 아래 경로로. rel은 핸드오프에 적는 모양(sync/ 없음).
function filePathOf(project, name) {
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
function assertTextFile(content) {
  if (typeof content !== "string") throw new SyncError(400, "content가 필요합니다");
  if (!content.trim()) throw new SyncError(400, "빈 파일입니다");
  if (content.length > MAX_FILE) throw new SyncError(413, "파일이 너무 큽니다(50만 자 제한). 나눠서 올리세요");
  if (/\u0000|\uFFFD{3,}/.test(content)) throw new SyncError(415, "글(텍스트) 파일이 아니에요. 그림(png·jpg·webp·gif)은 그림으로 올리고, zip 같은 파일은 안 돼요");
}

// ---- 그림 파일(웹 페이지 올리기) ----
// AI가 그린 그림(웹툰 컷 등)을 files/<project>/에 원래 바이트 그대로 저장한다. 글 파일과 달리 비밀 검사는 하지 않는다.
// 이름의 확장자와 파일 앞부분(매직 바이트)이 같은 종류여야 한다. SVG는 스크립트를 담을 수 있어 받지 않는다.
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
const MAX_IMAGE = 5 * 1024 * 1024; // 바이트. base64로 보내면 약 6.7MB
const EXT_OF = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const extOf = (path) => /\.([a-z0-9]+)$/i.exec(String(path || ""))?.[1]?.toLowerCase() || "";
const imageMimeOf = (path) => IMAGE_TYPES[extOf(path)] || null;

// 앞 몇 바이트로 그림 종류를 알아낸다. 모르면 null.
function sniffImage(b) {
  if (!b || b.length < 4) return null;
  const at = (i, arr) => arr.every((x, j) => b[i + j] === x);
  if (b.length >= 8 && at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (b.length >= 6 && at(0, [0x47, 0x49, 0x46, 0x38]) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b.length >= 12 && at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp";
  return null;
}
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);

// base64로 온 그림을 검사한다. "data:image/png;base64," 머리와 줄바꿈은 떼어 낸다.
function checkImage(name, data) {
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
function linkFile(files = [], rel, note) {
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
const SETTINGS_PATH = ROOT + "settings.json";
const CHECKPOINTS = ["매단계", "큰단계", "한도근처", "끔"];
const AI_NAMES = { claude: "Claude", gpt: "ChatGPT", gemini: "Gemini", copilot: "Copilot", grok: "Grok" };
const DEFAULT_SETTINGS = {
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
function normalizeSettings(raw, { strict = false } = {}) {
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

function renderSettings(raw) {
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
function stripSettings(text) {
  const s = String(text ?? "");
  const i = s.search(/(^|\n)## ai-sync 설정[ \t]*(\n|$)/);
  return i < 0 ? s : s.slice(0, i).replace(/\s+$/, "") + "\n";
}
const withSettings = (md, settings) => `${String(md || "NONE").trimEnd()}\n\n${renderSettings(settings)}`;

// ---- shared/github.mjs ----
// GitHub 저장소 읽기/쓰기. 서버(worker.js)와 명령줄 도구(sync.mjs)가 같이 쓴다.
// 읽기는 REST contents API, 쓰기는 GraphQL createCommitOnBranch로 "커밋 하나"에 묶는다.
//   핸드오프 저장 = 조회 2번(브랜치 머리, 그 커밋의 현재 핸드오프) + 커밋 1번 → 커밋 1개(최신본 + 이력 로그)
//   그 사이 브랜치가 움직이면(expectedHeadOid 불일치) 다시 조회해서 최대 3번 시도한다.
// 스킬 폴더 안의 scripts/github.mjs는 이 파일의 복사본이다.



// 새 저장의 시각. 지금 최신본과 같은 ms면 1ms 뒤로(같으면 "그 사이 저장"을 못 알아채 합치기를 건너뛴다).
function dateAfter(currentMd) {
  const prev = currentMd ? Date.parse(parseUpdated(currentMd)) : NaN;
  return new Date(Number.isNaN(prev) ? Date.now() : Math.max(Date.now(), prev + 1));
}
const RETRIES = 3;

function toB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function bytesOfB64(b64) {
  const bin = atob(String(b64 || "").replace(/\n/g, ""));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
// 글로 읽는다. UTF-8이 아니면(그림·zip 등) null.
function textOf(bytes) {
  try {
    const t = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return t.includes("\u0000") ? null : t;
  } catch {
    return null;
  }
}
function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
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
    return restResult(res, true);
  }
  // 1MB가 넘는 파일은 contents API가 내용을 주지 않아서(encoding: none) raw 형식으로 따로 받는다.
  async function restRaw(path) {
    const res = await doFetch(contentsUrl(path), { headers: { ...headers, accept: "application/vnd.github.raw+json" } });
    const r = await restResult(res, false);
    return r && new Uint8Array(r);
  }
  async function restResult(res, json) {
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) throw new SyncError(502, `GitHub 권한 오류 ${res.status}(토큰·레포 확인)`);
    if (!res.ok) throw new SyncError(502, `GitHub 오류 ${res.status}`);
    return json ? res.json() : res.arrayBuffer();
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
  // any: 있는지만 보면 될 때(파일 저장). 그림 같은 바이너리 파일이어도 오류 없이 exists만 준다.
  async function snapshot(path, { any = false } = {}) {
    const d = await graphql(HEAD, { owner, name, ref: `refs/heads/${branch}` });
    const head = d.repository?.ref?.target?.oid;
    if (!head) throw new SyncError(502, `브랜치 ${branch}가 없습니다. 레포를 README와 함께 만들어 두세요`);
    return { head, ...(await blobAt(head, path, { any })) };
  }
  // 그 커밋(head) 기준으로 path 파일 하나를 읽는다. 없으면 exists:false.
  async function blobAt(head, path, { any = false } = {}) {
    const b = await graphql(BLOB, { owner, name, expr: `${head}:${path}` });
    const f = b.repository?.object;
    if (f && (f.isBinary || f.isTruncated)) {
      if (any) return { exists: true, text: null, binary: true };
      throw new SyncError(400, "텍스트로 읽을 수 없는 파일입니다");
    }
    return { exists: !!f, text: f ? f.text ?? "" : null };
  }

  async function commit(files, headline, head) {
    const d = await graphql(COMMIT, {
      input: {
        branch: { repositoryNameWithOwner: repo, branchName: branch },
        message: { headline },
        expectedHeadOid: head,
        // 값이 글이면 UTF-8로, {b64}면(그림) 그 바이트 그대로 저장한다.
        fileChanges: { additions: Object.entries(files).map(([path, c]) => ({ path, contents: typeof c === "string" ? toB64(c) : c.b64 })) },
      },
    });
    return d.createCommitOnBranch.commit;
  }

  // snapshot → check → commit. 브랜치가 그 사이 움직였으면 다시 시도.
  async function guardedCommit(path, check, files, headline) {
    for (let i = 0; i < RETRIES; i++) {
      const snap = await snapshot(path, { any: true });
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
    // 글 파일: {path, content}. 그림·zip 같은 바이너리: {path, content: null, binary: true, mime, size} (내용은 readBytes로).
    async read(path) {
      const data = await rest(path);
      if (!data) return null;
      if (Array.isArray(data)) throw new SyncError(400, "디렉터리입니다. 목록 기능을 쓰세요");
      const mime = imageMimeOf(data.path);
      const binary = (mime) => ({ path: data.path, content: null, binary: true, mime: mime || "application/octet-stream", size: data.size });
      if (mime) return binary(mime);
      const bytes = data.encoding === "none" || (!data.content && data.size > 0) ? await restRaw(data.path) : bytesOfB64(data.content);
      const text = textOf(bytes || new Uint8Array());
      return text == null ? binary(null) : { path: data.path, content: text };
    },
    // 파일 바이트 그대로(그림 보기용). 없으면 null.
    async readBytes(path) {
      const bytes = await restRaw(path);
      return bytes ? { path, bytes, size: bytes.length } : null;
    },
    async list(dir) {
      const data = await rest(dir);
      if (!data) return [];
      if (!Array.isArray(data)) return [{ path: data.path, type: "file", size: data.size }];
      return data.map((d) => ({ path: d.path, type: d.type, size: d.size }));
    },
    // 최신 핸드오프 + 이력 로그를 커밋 하나로 저장한다.
    // chain: 붙여넣은 블록(/paste)일 때만 true. 같은 대화의 체크포인트 이어 저장을 받아 준다(handoff.mjs checkBase).
    // merge: base가 오래됐으면(그 사이 다른 AI가 저장) base 버전을 이력에서 찾아 자동으로 합친다. 못 찾으면 409.
    // guard: 다른 AI의 안 끝난 할 일(분담)이 빠져 있으면 되살린다.
    // message: 커밋 제목을 바꿀 때(이전 버전 되돌리기).
    async saveHandoff(body, { chain = false, message, merge = true, guard = true } = {}) {
      body = aliasFields(body);
      const project = sanitizeProject(body.project);
      const path = handoffPath(project);
      for (let i = 0; i < RETRIES; i++) {
        const snap = await snapshot(path);
        let next = { ...body, project };
        let merged = false;
        try {
          checkBase(snap.text, body.base_updated, chain ? body.source : null);
        } catch (e) {
          const base = e.status === 409 && merge && snap.text && body.base_updated !== "none" ? await this.findVersion(project, body.base_updated) : null;
          if (!base) throw e;
          next = { ...mergeBodies(parseBlock(base), parseBlock(snap.text), next), base_updated: parseUpdated(snap.text) };
          merged = true;
        }
        let kept = 0;
        let replaced = 0;
        if (guard && snap.text) ({ body: next, kept, replaced } = keepOthersTasks(parseBlock(snap.text), next));
        const date = dateAfter(snap.text); // 최신본의 updated와 이력 파일 이름의 시각을 같게(이전 버전 목록에서 "지금 최신" 표시)
        const md = buildHandoff(next, date);
        try {
          const c = await commit(
            { [path]: md, [logPath(project, next.source, date)]: md },
            (message || `sync: ${next.source} handoff (${project})`) + (merged ? " (자동 합침)" : ""),
            snap.head,
          );
          return { ok: true, path, commit: c.oid, updated: parseUpdated(md), merged, kept, replaced };
        } catch (e) {
          if (!e.stale) throw e;
        }
      }
      throw new SyncError(409, "저장소가 계속 바뀌는 중입니다. 잠시 뒤 다시 시도하세요");
    },
    // 이력(log)에서 updated가 그 값인 버전을 찾는다. 이력 파일 이름의 시각은 updated와 같다(옛 저장은 몇 ms 다를 수 있음).
    async findVersion(project, updated) {
      const want = Date.parse(updated);
      if (!updated || Number.isNaN(want)) return null;
      const items = (await this.list(`${ROOT}log/${sanitizeProject(project)}`))
        .map((f) => (f.type === "file" ? parseLogName(f.path) : null))
        .filter((x) => x && Math.abs(Date.parse(x.time) - want) < 3000)
        .sort((a, b) => Math.abs(Date.parse(a.time) - want) - Math.abs(Date.parse(b.time) - want))
        .slice(0, 3);
      for (const it of items) {
        const f = await this.read(it.path);
        if (f && parseUpdated(f.content) === updated) return f.content;
      }
      return null;
    },
    // 웹 페이지에서 분담을 고칠 때: 지금 최신본에 바로 적용한다(base 없이, 브랜치가 움직이면 다시 시도).
    async editHandoff(project, change, message) {
      const p = sanitizeProject(project);
      const path = handoffPath(p);
      for (let i = 0; i < RETRIES; i++) {
        const snap = await snapshot(path);
        const cur = snap.text ? parseBlock(snap.text) : { summary: "웹 페이지에서 분담 시작" };
        const next = { ...change(cur), source: "web", project: p, base_updated: snap.text ? parseUpdated(snap.text) : undefined };
        const date = dateAfter(snap.text);
        const md = buildHandoff(next, date);
        try {
          const c = await commit({ [path]: md, [logPath(p, "web", date)]: md }, message || `sync: web edit (${p})`, snap.head);
          return { ok: true, path, commit: c.oid, updated: parseUpdated(md), content: md };
        } catch (e) {
          if (!e.stale) throw e;
        }
      }
      throw new SyncError(409, "저장소가 계속 바뀌는 중입니다. 잠시 뒤 다시 시도하세요");
    },
    async readSettings() {
      const f = await this.read(SETTINGS_PATH).catch(() => null);
      if (!f) return normalizeSettings(null);
      try {
        return normalizeSettings(JSON.parse(f.content));
      } catch {
        return normalizeSettings(null);
      }
    },
    async saveSettings(raw) {
      const s = normalizeSettings(raw, { strict: true });
      const c = await guardedCommit(SETTINGS_PATH, () => {}, { [SETTINGS_PATH]: JSON.stringify(s, null, 2) + "\n" }, "sync: settings (web)");
      return { ok: true, commit: c.oid, settings: s };
    },
    // 파일 저장. 이미 있으면 overwrite가 true일 때만.
    async putFile(rawPath, content, { overwrite = false, message } = {}) {
      if (typeof content !== "string") throw new SyncError(400, "content가 필요합니다");
      if (imageMimeOf(rawPath)) throw new SyncError(415, "그림 파일(.png 등)은 글로 쓸 수 없어요. 사용자가 웹 페이지 저장 탭에서 올립니다");
      if (content.length > MAX_FILE) throw new SyncError(413, "내용이 너무 큽니다 (50만 자 제한)");
      const path = normalizePath(rawPath);
      if (path.startsWith(ROOT + "handoff/") || path.startsWith(ROOT + "log/")) {
        throw new SyncError(400, "handoff/와 log/는 핸드오프 저장으로만 씁니다");
      }
      if (path === SETTINGS_PATH) throw new SyncError(403, "설정은 웹 페이지에서만 바꿉니다");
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
    // 웹 페이지 올리기·확장의 코드 블록 저장: files/<project>/<name>에 쓰고, 그 프로젝트 핸드오프가 있으면
    // `파일` 목록에 "files/<project>/<name>: 설명"을 넣는다(파일 + 최신본 + 이력 = 커밋 하나).
    // 핸드오프는 source web으로 저장한다. 그 전 최신본을 base로 들고 있던 AI가 저장하면 서버가 3방향으로 합쳐서 이 줄이 남는다.
    // by: 누가 올렸는지(web 또는 대화가 있던 AI). 설명이 없을 때 기본 설명에만 쓴다.
    // encoding "base64"면 그림(png·jpg·webp·gif, 5MB까지). 바이트 그대로 커밋하고 비밀 검사는 설명에만 한다.
    async saveFile({ project, name, content, note, by = "web", overwrite = false, link = true, encoding } = {}) {
      const { path, rel } = filePathOf(project, name);
      let data = content;
      let img = null;
      if (encoding === "base64") {
        img = checkImage(path, content);
        data = { b64: img.b64 };
      } else {
        if (encoding != null && encoding !== "utf-8" && encoding !== "text") throw new SyncError(400, "encoding은 base64(그림) 또는 비워 두기(글)");
        assertTextFile(content);
        if (imageMimeOf(path)) throw new SyncError(415, "그림 이름(.png 등)에는 그림 파일을 올려요. 글이면 이름을 바꾸세요");
        assertNoSecret(content);
      }
      const p = sanitizeProject(project);
      const kind = img ? `그림 ${img.mime.split("/")[1].toUpperCase()} ${fmtSize(img.size)}` : "";
      const desc =
        String(note ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NOTE) ||
        (img ? `${by === "web" ? "웹에서 올린" : `${AI_NAMES[by] || by} 대화의`} ${kind}` : by === "web" ? "웹에서 올림" : `${AI_NAMES[by] || by} 대화에서 저장`);
      assertNoSecret(desc);
      const hp = handoffPath(p);
      for (let i = 0; i < RETRIES; i++) {
        const snap = await snapshot(path, { any: true });
        if (snap.exists && !overwrite) {
          throw new SyncError(409, "같은 이름의 파일이 이미 있습니다. 덮어쓸지 확인한 뒤 overwrite로 다시 보내세요");
        }
        const out = { [path]: data };
        let linked = false;
        let updated = null;
        if (link) {
          const h = await blobAt(snap.head, hp);
          if (h.exists) {
            const cur = parseBlock(h.text);
            const files = linkFile(cur.files || [], rel, desc);
            linked = true;
            if (files !== cur.files) {
              const date = dateAfter(h.text);
              const md = buildHandoff({ ...cur, files, source: "web", project: p, base_updated: parseUpdated(h.text) }, date);
              out[hp] = md;
              out[logPath(p, "web", date)] = md;
              updated = parseUpdated(md);
            } else updated = parseUpdated(h.text);
          }
        }
        try {
          const c = await commit(out, `sync: file ${rel}${out[hp] ? " (+핸드오프 파일 목록)" : ""}`, snap.head);
          return { ok: true, path, rel, commit: c.oid, created: !snap.exists, linked, updated, note: desc, ...(img ? { image: true, mime: img.mime, size: img.size } : {}) };
        } catch (e) {
          if (!e.stale) throw e;
        }
      }
      throw new SyncError(409, "저장소가 계속 바뀌는 중입니다. 잠시 뒤 다시 시도하세요");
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
  "/apple-touch-icon.png": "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",
};

// ---- server/templates.mjs ----
// 자동 생성 파일(node tools/build.mjs). 지침 원본은 각 AI 폴더의 파일이다. 직접 고치지 않는다.
// 웹 페이지 '지침 만들기'가 이 글에서 ai-sync 주소·체크포인트 줄을 채워 보여 준다. 키는 들어가지 않는다.
const TEMPLATES = [
 {
  "id": "chatgpt",
  "name": "ChatGPT",
  "file": "gpt/paste-instructions.md",
  "kind": "paste",
  "limit": 1400,
  "how": "ChatGPT → 설정 → 맞춤 설정(또는 프로젝트 지침)에 붙여넣고 저장",
  "text": "# ChatGPT 붙여넣기용 지침 (개인 계정: 프로젝트 지침 또는 설정 > 맞춤 설정에 붙여넣기)\n\n\"싱크\", \"넘겨\", \"핸드오프\", \"가져와\", \"이어서 해줘\"라고 하면 아래를 따른다. project를 말하지 않았으면 default.\n\nai-sync 주소: https://여기에-내-Worker-주소\n(내 Worker 주소로 고친다. 키는 절대 적지 않는다. \"여기에\" 그대로면 \"불러오는 곳\" 줄은 안 쓴다.)\n\n웹 설정: 가져온 글 끝 `## ai-sync 설정`이 이 지침보다 우선(블록엔 안 옮김). `분담`은 내 몫만 하고 남의 몫은 그대로.\n\n미리 저장(체크포인트)\n체크포인트: 큰단계\n(`ai-sync 설정: 체크포인트=...`가 오거나 대화에서 바꾸라면 그걸 따른다.)\n- 때: 매단계=작업 하나마다 / 큰단계=기능·문서 한 부분·조사 한 주제마다 / 한도근처=길어진 신호 때만 / 끔=넘기라고 할 때만.\n- 길어진 신호(끔 말고 늘): 답 30번쯤, 긴 코드 여러 번, 앞 내용이 흐릿함. 일찍. 이때 \"대화가 길어졌어요. 저장하고 새 대화에서 이어가세요\" 한 줄.\n- 방법: 답 끝에 \"체크포인트\" 한 줄과 넘기기 블록. base는 처음 가져온 updated를 계속 쓴다.\n\n가져오기: `---`·`source:`로 시작하는 블록이 오면 `updated:`를 기억하고 source와 `다음`만 2~3줄로 알린 뒤 `다음` 첫 항목부터 잇는다. 블록에 없는 건 지어내지 않는다.\n\n넘기기: 아래 블록 하나만 코드 블록으로 내고, 앞에 \"복사해서 ai-sync 페이지 저장 탭에 붙여넣으세요\", 뒤에 \"불러오는 곳: <ai-sync 주소>/?project=<프로젝트>\" 한 줄씩만.\n```\n---\nsource: gpt\nproject: <프로젝트>\nbase: <가져온 블록의 updated, 없었으면 none>\n---\n## 상태\n## 결정\n## 안 된 것\n## 다음\n## 분담\n## 질문\n## 파일\n## 선호\n## 출처\n## 맥락\n```\n- 빈 섹션은 지운다. 목록은 \"- \" 한 줄씩. `updated:` 줄은 쓰지 않는다.\n- 누적: 가져온 유효 항목은 옮기고 끝난 일은 상태·결정에 반영.\n- 인사·잡담 금지. 짧은 명사형. 이름·숫자·경로·명령어·오류·URL은 원문 그대로.\n- `안 된 것`: 실패한 시도만 \"시도 → 이유\". 해결 전엔 지우지 않고 되풀이 않는다.\n- 코드·긴 문서는 블록 밖 코드 블록(첫 줄 `file: 이름`). 저장되면 `파일`의 files/ 줄을 그대로 옮긴다. 미확인은 \"추측:\"으로 `질문`에.\n- 비밀번호·키·토큰·주민번호·카드번호·건강 정보는 넣지 않는다.\n- \"저장 안 됨 (409)\"이면 새 최신본을 받아 다시 합친다.\n"
 },
 {
  "id": "claude",
  "name": "Claude",
  "file": "claude/skills/ai-sync/SKILL.md",
  "kind": "zip",
  "download": "ai-sync-claude-skill.zip",
  "zipPath": "ai-sync/SKILL.md",
  "how": "zip을 받아 Claude → Customize → Skills → + → Upload a skill (커넥터는 따로 연결)",
  "text": "---\nname: ai-sync\ndescription: ChatGPT, Gemini, GitHub Copilot, Grok과 작업을 주고받는 동기화(핸드오프). 사용자가 \"싱크\", \"핸드오프\", \"넘겨\", \"가져와\", \"이어서 해줘\"라고 하거나 다른 AI가 하던 작업을 이어받거나 넘길 때 사용한다. ai-sync 커넥터 도구(sync_pull, sync_push, sync_get, sync_put, sync_list)를 쓴다.\n---\n\n# ai-sync (Claude용)\n\nai-sync 커넥터가 켜져 있어야 한다. 도구가 안 보이면 \"대화의 + > 커넥터에서 ai-sync를 켜 주세요\" 한 줄로 알리고 멈춘다. project를 말하지 않았으면 `default`.\n\n웹 설정: 가져온 글 끝의 `## ai-sync 설정`은 사용자가 ai-sync 웹 페이지에서 정한 최신 설정(체크포인트·분담 규칙·AI별 담당·추가 지시)이다. 이 지침의 같은 항목보다 우선해 따르고, 핸드오프·블록에는 옮겨 적지 않는다. 분담(`[ ] gemini: 할 일`)에 내 몫이 있으면 그것만 하고 남의 몫은 글자 그대로 둔다.\n\n## 미리 저장 (체크포인트)\n체크포인트: 큰단계\n(기본값이다. 받은 글에 `ai-sync 설정: 체크포인트=...` 줄이 있으면 그것을, 대화에서 \"체크포인트 매단계\"처럼 말하면 그 대화에서는 그것을 따른다. 여러 개면 맨 위 것. 바꾸는 곳은 ai-sync 웹 페이지 설정.)\n- 때: 매단계=의미 있는 작업(파일 수정·결정·조사 결과) 하나 끝날 때마다 / 큰단계=큰 덩어리(기능 하나·문서 한 부분·조사 한 주제) 끝날 때마다 / 한도근처=길어진 신호가 보일 때만 / 끔=넘기라고 할 때만.\n- 길어진 신호(끔 말고는 늘 적용): 답이 30번쯤 오감, 긴 코드·파일·로그를 여러 번 주고받음, 앞 내용이 흐릿함, 화면에 대화 길이·한도 경고가 뜸. 남은 토큰은 정확히 알 수 없으니 넉넉히 일찍 저장하고 \"대화가 길어져 저장했어요. 새 대화에서 '싱크 가져와'로 이어가세요\" 한 줄을 말한다.\n- 방법: \"넘기기\"와 같이 최신본과 합쳐 `sync_push`. 사용자에게는 \"체크포인트 저장함\" 한 줄과 결과의 `불러오는 곳:` 줄만 말하고, 돌려받은 updated를 다음 base_updated로 쓴다.\n\n## 가져오기\n1. `sync_pull`(project). `NONE`으로 시작하면 \"넘어온 작업 없음\" 한 줄로 알린다(뒤에 붙은 `## ai-sync 설정`은 기억해 둔다).\n2. 본문의 `updated:` 값을 기억한다(넘길 때 base_updated).\n3. source와 `다음` 항목만 2~3줄로 알리고, `다음` 첫 항목부터 바로 이어서 작업한다. 핸드오프 전체를 다시 읽어주지 않는다.\n4. `파일`의 경로는 지금 필요한 것만 `sync_get`으로 읽는다. 그림(.png .jpg .webp .gif)은 그림을 직접 봐야 할 때만 `as_image=true`로 읽는다(그림은 사용자가 웹 저장 탭에서 올린다. sync_put으로는 못 쓴다).\n\n## 넘기기\n1. 이번 대화에서 아직 가져오지 않았으면 먼저 `sync_pull`. 없었으면 base_updated는 `none`.\n2. 최신본과 이번 작업을 아래 규칙대로 합쳐 `sync_push`. 저장할 내용을 한두 줄로 먼저 알린다.\n3. 오류 409면 다시 `sync_pull`해서 합친 뒤 한 번만 다시 보낸다.\n4. 코드·긴 문서는 `sync_put`으로 `files/<project>/<이름>`에 저장하고 files에 경로만 적는다. 이미 있으면 사용자에게 묻고 overwrite=true.\n5. 끝나면 결과의 `불러오는 곳:` 줄을 링크 그대로 보여 주고, \"다른 AI에서 '싱크 가져와'라고 하면 이어집니다\" 한 줄만 더 말한다.\n6. 사용자가 다른 AI(Gemini 앱 등)에서 만든 `---`로 시작하는 블록을 붙여넣고 저장하라고 하면, 섹션을 같은 필드로 그대로 옮겨(상태→summary, 결정→decisions, 안 된 것→failed, 다음→next_steps, 분담→tasks, 질문→open_questions, 파일→files, 선호→prefs, 출처→refs, 맥락→context) 저장한다. source는 블록의 source, base_updated는 블록의 base로 보낸다. 내용을 고치거나 보태지 않는다.\n\n## 작성 규칙 (토큰은 아끼고 데이터는 빠짐없이)\n- 받는 AI가 이 핸드오프 하나로 대화 없이 이어가게 한다. 인사·잡담·사과·과정 설명은 넣지 않는다.\n- 누적 상태다. 최신본에서 아직 유효한 항목은 그대로 옮기고, 끝난 일은 summary·decisions에 반영해 지운다.\n- 짧은 명사형 구절, 항목당 한 줄, 반복·수식어 금지. 이름·숫자·버전·경로·명령어·오류 메시지·URL은 원문 그대로.\n- 필드: summary(필수, 1~3줄) / decisions / failed(해 봤지만 안 된 것: \"시도 → 이유\" 한 줄씩. 해결 전엔 지우지 않고 같은 시도를 되풀이하지 않는다) / next_steps(순서대로, 구체적으로) / tasks(분담: `[ ] 담당: 할 일`, 끝나면 `[x] 담당: 할 일 → 결과`) / open_questions(추측은 \"추측:\") / files / prefs(사용자가 직접 말한 것만) / refs(확인한 출처) / context. 빈 필드는 보내지 않는다.\n- 사용자가 말하지 않았거나 확인하지 않은 내용을 사실처럼 쓰지 않는다. \"완료\"는 실제로 확인한 것만.\n- 비밀번호, API 키, 토큰, 주민번호·카드번호, 건강 같은 민감 정보는 넣지 않는다(서버도 대표 패턴을 거부한다).\n"
 },
 {
  "id": "gemini",
  "name": "Gemini",
  "file": "gemini/app-skill/ai-sync/SKILL.md",
  "kind": "file",
  "download": "SKILL.md",
  "how": "SKILL.md를 받아 Gemini → 스킬 → 새 스킬에 올리고 Drive 파일 ai-sync-latest.md를 붙이기",
  "text": "---\nname: ai-sync\ndescription: Claude, ChatGPT, GitHub Copilot, Grok과 작업을 주고받는 동기화(핸드오프). 사용자가 \"싱크\", \"핸드오프\", \"넘겨\", \"가져와\", \"이어서 해줘\"라고 하거나 `---`와 `source:`로 시작하는 핸드오프 블록을 붙여넣으면 사용한다.\n---\n\n# ai-sync (Gemini 앱용)\n\nGemini 앱 스킬은 인터넷에 접속할 수 없다. 그래서 읽기는 이 스킬에 연결된 Google Drive 파일 `ai-sync-latest.md`(5분마다 자동 갱신되는 최신 핸드오프 모음)로, 저장은 사용자가 블록을 ai-sync 웹 페이지에 붙여넣는 방식으로 한다.\nproject를 말하지 않았으면 `default`.\n\nai-sync 주소: https://여기에-내-Worker-주소\n(한 번만 내 Worker 주소로 고쳐 둔다. 키는 절대 적지 않는다. 아직 \"여기에\"로 되어 있으면 아래 \"불러오는 곳\" 줄은 쓰지 않는다.)\n\n웹 설정: 가져온 글 끝의 `## ai-sync 설정`은 사용자가 ai-sync 웹 페이지에서 정한 최신 설정(체크포인트·분담 규칙·AI별 담당·추가 지시)이다. 이 지침의 같은 항목보다 우선해 따르고, 핸드오프·블록에는 옮겨 적지 않는다. 분담(`[ ] gemini: 할 일`)에 내 몫이 있으면 그것만 하고 남의 몫은 글자 그대로 둔다.\n\n## 미리 저장 (체크포인트)\n체크포인트: 큰단계\n(기본값이다. 받은 글에 `ai-sync 설정: 체크포인트=...` 줄이 있으면 그것을, 대화에서 \"체크포인트 매단계\"처럼 말하면 그 대화에서는 그것을 따른다. 여러 개면 맨 위 것. 바꾸는 곳은 ai-sync 웹 페이지 설정.)\n- 때: 매단계=의미 있는 작업(파일 수정·결정·조사 결과) 하나 끝날 때마다 / 큰단계=큰 덩어리(기능 하나·문서 한 부분·조사 한 주제) 끝날 때마다 / 한도근처=길어진 신호가 보일 때만 / 끔=넘기라고 할 때만.\n- 길어진 신호(끔 말고는 늘 적용): 답이 30번쯤 오감, 긴 코드·파일·로그를 여러 번 주고받음, 앞 내용이 흐릿함, 화면에 대화 길이·한도 경고가 뜸. 남은 토큰은 정확히 알 수 없으니 넉넉히 일찍 저장하고 \"대화가 길어져 저장했어요. 새 대화에서 '싱크 가져와'로 이어가세요\" 한 줄을 말한다.\n- 방법: 그 답 끝에 넘기기 블록을 출력하고 앞에 \"체크포인트\" 한 줄만 쓴다. base는 이 대화에서 처음 가져온 updated를 계속 쓴다(같은 대화의 이어 저장은 서버가 받아 준다). 블록은 누적 상태라 마지막 블록 하나만 저장하면 된다. 확장의 자동 저장을 켰으면 확장이 저장하고, 아니면 사용자가 필요할 때 이 블록을 붙여넣어 저장한다.\n\n## 가져오기\n1. 사용자가 블록을 붙여넣었으면 그 블록을 쓴다. 아니면 `ai-sync-latest.md`에서 `project: <project>`인 블록(`---`부터 다음 `---` 머리 전까지)을 찾는다. 파일 맨 끝의 `## ai-sync 설정`도 같이 읽는다. 파일이 없거나 해당 프로젝트가 없으면 \"Drive 파일에 이 프로젝트가 없어요. ai-sync 페이지에서 불러와 붙여넣어 주세요\" 한 줄로 알리고 멈춘다.\n2. 블록의 `updated:` 값을 기억한다(넘길 때 `base:`로 쓴다). Drive 파일은 최대 5분 늦을 수 있다고 한 줄로 알린다.\n3. source와 `다음` 항목만 2~3줄로 알리고, `다음` 첫 항목부터 바로 이어서 작업한다. 블록 전체를 다시 읽어주지 않는다.\n4. `파일`에 적힌 경로의 내용은 볼 수 없다. 필요하면 그 파일만 붙여넣어 달라고 한다.\n\n## 넘기기\n1. 이번 대화에서 가져온 블록이 없으면 먼저 위 \"가져오기\" 1번으로 최신본을 찾는다. 정말 없으면 `base: none`.\n2. 최신본과 이번 작업을 \"작성 규칙\"대로 합쳐 아래 블록 하나를 코드 블록으로 출력한다. 블록 앞뒤에는 \"복사해서 ai-sync 페이지 2번 칸에 붙여넣고 저장하세요\" 한 줄과, 블록 뒤에 \"불러오는 곳: <ai-sync 주소>/?project=<프로젝트>\" 한 줄 외에 아무것도 쓰지 않는다(저장·불러오기 모두 이 링크에서).\n```\n---\nsource: gemini\nproject: <프로젝트>\nbase: <가져온 블록의 updated, 없었으면 none>\n---\n## 상태\n## 결정\n## 안 된 것\n## 다음\n## 분담\n## 질문\n## 파일\n## 선호\n## 출처\n## 맥락\n```\n비어 있는 섹션은 지운다. 목록 섹션은 \"- \" 한 줄씩, 상태·맥락은 문장. `updated:` 줄은 쓰지 않는다(서버가 붙인다).\n3. 사용자가 \"저장 안 됨 (409)\"라고 하면 그 사이 다른 AI가 저장한 것이다. 새 최신본을 받아 합친 블록을 다시 만든다.\n\n## 정확성 규칙 (할루시네이션 방지, 반드시 지킨다)\n1. 근거가 있는 것만 사실로 쓴다. 근거는 네 가지뿐이다: 사용자의 말, 핸드오프 블록·붙여넣은 파일, 이번에 열어 본 검색 결과·웹 페이지, 이번에 실행해서 본 결과. 그 밖의 내용은 \"추측:\"을 붙여 `질문`에 넣거나 쓰지 않는다.\n2. 모르면 모른다고 한다. \"확인 필요\", \"확인 못 함\"이 그럴듯한 답보다 낫다.\n3. 블록에 적혀 있지 않은 진행 상황·결정·파일 내용을 채워 넣지 않는다. 모호한 항목은 사용자에게 묻거나 `질문`에 남긴다.\n4. 다른 AI가 정한 결정을 조용히 바꾸지 않는다. 바꿔야 하면 이유를 대고 사용자에게 먼저 묻는다.\n5. \"완료\", \"통과\", \"동작함\"은 실제로 확인한 것만 쓴다.\n6. 숫자·버전·경로·명령어·함수 이름·오류 메시지·URL은 원문을 복사한다. 기억으로 다시 만들지 않는다.\n7. 코드에 쓰는 라이브러리 함수·옵션·패키지는 공식 문서를 검색해 존재를 확인한 뒤 쓴다.\n8. 블록을 출력하기 직전에 항목을 하나씩 다시 보고, 1번의 근거가 없는 항목은 빼거나 `질문`에 \"추측:\"으로 옮긴다.\n\n## 검색 적극 활용\n- 최신 정보, 라이브러리·API 사용법과 버전, 오류 메시지 원인, 날짜·수치는 기억으로 답하지 말고 Google 검색으로 확인한다. 요약만으로 판단하기 어려우면 페이지를 직접 연다.\n- 공식 문서·1차 출처를 우선하고 날짜를 본다. 출처끼리 다르면 둘 다 적고 `질문`에 남긴다.\n- 검색으로 확인한 사실은 `출처`에 URL을 남긴다. 확인되지 않으면 \"확인 못 함\"이라고 쓴다.\n- 검색어에 비밀값, 비공개 코드, 개인정보를 넣지 않는다.\n\n## 작성 규칙 (토큰은 아끼고 데이터는 빠짐없이)\n- 받는 AI가 이 블록 하나로 대화 없이 이어가게 한다. 인사·잡담·사과·과정 설명은 넣지 않는다.\n- 누적 상태다. 최신본에서 아직 유효한 항목은 그대로 옮기고, 끝난 일은 `상태`·`결정`에 반영해 지운다.\n- 짧은 명사형 구절, 항목당 한 줄, 반복·수식어 금지. 이름·숫자·경로·명령어·오류 메시지·URL은 줄이지 않는다.\n- 코드·긴 문서는 블록에 넣지 않고 따로 코드 블록으로 주며 첫 줄에 `file: 이름` 주석을 단다. 사용자가 확장의 \"파일 저장\"이나 ai-sync 페이지 \"파일 올리기\"로 저장하면 최신본 `파일`에 `files/<프로젝트>/이름: 설명`이 들어간다. 블록에는 그 줄을 그대로 옮기고, 저장 전이면 \"files/<프로젝트>/이름: 설명(저장 전)\"으로 적는다.\n- `안 된 것`: 해 봤는데 안 된 것만 \"시도 → 이유\" 한 줄(오류는 핵심 문구만). 가져온 항목은 해결 전엔 지우지 않고, 같은 시도는 되풀이하지 않는다.\n- 섹션: 상태(지금 어디까지, 1~3줄, 필수) / 결정(결정+짧은 이유) / 안 된 것(시도 → 이유) / 다음(바로 할 일, 순서대로) / 분담(`[ ] 담당: 할 일`, 끝나면 `[x] 담당: 할 일 → 결과`) / 질문(미정·추측) / 파일 / 선호(사용자가 직접 말한 선호·규칙만) / 출처(확인한 URL) / 맥락(제약·환경·수치·오류 등).\n- 비밀번호, API 키, 토큰, 주민번호·카드번호, 건강 같은 민감 정보는 넣지 않는다(서버도 대표 패턴을 거부한다).\n"
 },
 {
  "id": "copilot",
  "name": "Copilot",
  "file": "copilot/web-instructions.md",
  "kind": "paste",
  "how": "github.com Copilot 채팅 → Personal instructions(개인 지침)에 붙여넣기",
  "text": "# GitHub Copilot 웹 채팅용 지침 (github.com > Copilot > 개인 지침에 붙여넣기)\n\n\"싱크\", \"넘겨\", \"핸드오프\", \"가져와\", \"이어서 해줘\"라고 하면 아래를 따른다. project를 말하지 않았으면 default.\n\nai-sync 주소: https://여기에-내-Worker-주소\n(한 번만 내 Worker 주소로 고쳐 둔다. 키는 절대 적지 않는다. 아직 \"여기에\"로 되어 있으면 아래 \"불러오는 곳\" 줄은 쓰지 않는다.)\n\n웹 설정: 가져온 글 끝 `## ai-sync 설정`(체크포인트·분담·담당)이 이 지침보다 우선. 블록엔 옮겨 적지 않는다. `분담`의 내 몫만 하고 남의 몫은 그대로.\n\n미리 저장(체크포인트)\n체크포인트: 큰단계\n(기본값. 붙여넣은 글에 `ai-sync 설정: 체크포인트=...`가 있거나 대화에서 바꾸라고 하면 그걸 따른다.)\n- 때: 매단계=작업 하나 끝날 때마다 / 큰단계=큰 덩어리(기능·문서 한 부분·조사 한 주제) 끝날 때마다 / 한도근처=길어진 신호 때만 / 끔=넘기라고 할 때만.\n- 길어진 신호(끔 말고 늘): 답이 30번쯤 오감, 긴 코드·파일을 여러 번 주고받음, 앞 내용이 흐릿함. 남은 토큰은 정확히 모르니 넉넉히 일찍. 이때는 \"대화가 길어졌어요. 이 블록을 저장하고 새 대화에서 이어가세요\" 한 줄.\n- 방법: 답 끝에 \"체크포인트\" 한 줄과 넘기기 블록. base는 이 대화에서 처음 가져온 updated를 계속 쓴다. 블록은 누적이라 마지막 것만 저장하면 된다.\n\n가져오기: 사용자가 `---`와 `source:`로 시작하는 블록을 붙여넣으면 `updated:` 값을 기억하고, source와 `다음`만 2~3줄로 알린 뒤 `다음` 첫 항목부터 이어서 작업한다. 블록에 없는 내용은 지어내지 않는다.\n\n넘기기: 아래 블록 하나만 코드 블록으로 출력하고, 앞뒤에는 \"복사해서 ai-sync 페이지 2번 칸에 붙여넣고 저장하세요\" 한 줄과, 블록 뒤에 \"불러오는 곳: <ai-sync 주소>/?project=<프로젝트>\" 한 줄만 쓴다(저장·불러오기 모두 이 링크에서).\n```\n---\nsource: copilot\nproject: <프로젝트>\nbase: <가져온 블록의 updated, 없었으면 none>\n---\n## 상태\n## 결정\n## 안 된 것\n## 다음\n## 분담\n## 질문\n## 파일\n## 선호\n## 출처\n## 맥락\n```\n- 빈 섹션은 지운다. 목록은 \"- \" 한 줄씩. `updated:` 줄은 쓰지 않는다.\n- 누적 상태: 가져온 블록에서 유효한 항목은 그대로 옮기고 끝난 일은 상태·결정에 반영한다.\n- 인사·잡담·과정 설명 금지. 짧은 명사형 구절. 이름·숫자·경로·명령어·오류 메시지·URL은 원문 그대로.\n- `안 된 것`: 해 봤는데 안 된 것만 \"시도 → 이유\" 한 줄(오류는 핵심 문구만). 가져온 항목은 해결 전엔 지우지 않고, 같은 시도는 되풀이하지 않는다.\n- 코드·긴 문서는 블록에 넣지 않고 따로 코드 블록으로 주며 첫 줄에 `file: 이름` 주석을 단다. 사용자가 확장의 \"파일 저장\"이나 ai-sync 페이지 \"파일 올리기\"로 저장하면 `파일`에 `files/<프로젝트>/이름: 설명`이 들어가니 블록에 그대로 옮긴다.\n- 확인 안 된 내용은 \"추측:\"을 붙여 `질문`에.\n- 비밀번호, API 키, 토큰, 주민번호·카드번호, 건강 같은 민감 정보는 넣지 않는다.\n- 사용자가 \"저장 안 됨 (409)\"라고 하면 새 최신본을 받아 다시 합친다.\n- 동기화 레포가 첨부돼 있으면 가져오기는 붙여넣기 대신 `sync/handoff/<project>.md`를 직접 읽는다.\n- 코드 변경은 블록에 옮겨 적지 않고 커밋 SHA·PR 링크를 `파일`에 \"링크: 한 줄 설명\"으로 적는다.\n"
 },
 {
  "id": "grok",
  "name": "Grok",
  "file": "grok/instructions.md",
  "kind": "paste",
  "how": "grok.com → 설정 → 맞춤 설정(또는 프로젝트 지침)에 붙여넣기",
  "text": "# Grok용 지침 (grok.com: 설정 > 맞춤 설정, 또는 프로젝트 지침에 붙여넣기)\n\n\"싱크\", \"넘겨\", \"핸드오프\", \"가져와\", \"이어서 해줘\"라고 하면 아래를 따른다. project를 말하지 않았으면 default.\n\nai-sync 주소: https://여기에-내-Worker-주소\n(한 번만 내 Worker 주소로 고쳐 둔다. 키는 절대 적지 않는다. 아직 \"여기에\"로 되어 있으면 아래 \"불러오는 곳\" 줄은 쓰지 않는다.)\n\n웹 설정: 가져온 글 끝 `## ai-sync 설정`(체크포인트·분담·담당)이 이 지침보다 우선. 블록엔 옮겨 적지 않는다. `분담`의 내 몫만 하고 남의 몫은 그대로.\n\n미리 저장(체크포인트)\n체크포인트: 큰단계\n(기본값. 붙여넣은 글에 `ai-sync 설정: 체크포인트=...`가 있거나 대화에서 바꾸라고 하면 그걸 따른다.)\n- 때: 매단계=작업 하나 끝날 때마다 / 큰단계=큰 덩어리(기능·문서 한 부분·조사 한 주제) 끝날 때마다 / 한도근처=길어진 신호 때만 / 끔=넘기라고 할 때만.\n- 길어진 신호(끔 말고 늘): 답이 30번쯤 오감, 긴 코드·파일을 여러 번 주고받음, 앞 내용이 흐릿함. 남은 토큰은 정확히 모르니 넉넉히 일찍. 이때는 \"대화가 길어졌어요. 이 블록을 저장하고 새 대화에서 이어가세요\" 한 줄.\n- 방법: 도구가 있으면 sync_push로 저장하고 \"체크포인트 저장함\" 한 줄과 결과의 \"불러오는 곳:\" 줄(받은 updated를 다음 base로). 없으면 답 끝에 \"체크포인트\" 한 줄과 넘기기 블록. base는 이 대화에서 처음 가져온 updated를 계속 쓴다. 블록은 누적이라 마지막 것만 저장하면 된다.\n\nai-sync 커넥터 도구(sync_pull, sync_push)가 보이면 도구로 한다.\n- 가져오기: sync_pull(project). 받은 `updated:` 값을 기억하고, source와 `다음`만 2~3줄로 알린 뒤 `다음` 첫 항목부터 이어서 작업한다.\n- 넘기기: sync_pull로 최신본을 다시 읽고 합쳐서 sync_push(source \"grok\", base_updated는 읽은 updated, 없었으면 \"none\"). 409면 다시 읽고 합친다. 끝나면 \"저장했어요\" 한 줄과 결과의 \"불러오는 곳:\" 줄을 그대로 보여 준다.\n- 파일이 필요하면 sync_get, 긴 코드·문서는 sync_put으로 files/<project>/에 저장하고 경로만 적는다. 안 된 것은 failed 필드.\n\n도구가 없으면 붙여넣기로 한다.\n- 가져오기: 사용자가 `---`와 `source:`로 시작하는 블록을 붙여넣으면 위와 같이 한다.\n- 넘기기: 아래 블록 하나만 코드 블록으로 출력하고, 앞뒤에는 \"복사해서 ai-sync 페이지 2번 칸에 붙여넣고 저장하세요\" 한 줄과, 블록 뒤에 \"불러오는 곳: <ai-sync 주소>/?project=<프로젝트>\" 한 줄만 쓴다(저장·불러오기 모두 이 링크에서).\n```\n---\nsource: grok\nproject: <프로젝트>\nbase: <가져온 블록의 updated, 없었으면 none>\n---\n## 상태\n## 결정\n## 안 된 것\n## 다음\n## 분담\n## 질문\n## 파일\n## 선호\n## 출처\n## 맥락\n```\n공통 규칙\n- 빈 섹션은 지운다. 목록은 \"- \" 한 줄씩. `updated:` 줄은 쓰지 않는다.\n- 누적 상태: 가져온 내용에서 유효한 항목은 그대로 옮기고 끝난 일은 상태·결정에 반영한다.\n- `안 된 것`: 해 봤는데 안 된 것만 \"시도 → 이유\" 한 줄(오류는 핵심 문구만). 가져온 항목은 해결 전엔 지우지 않고, 같은 시도는 되풀이하지 않는다.\n- 도구가 없을 때 코드·긴 문서는 블록 밖 코드 블록으로 주며 첫 줄에 `file: 이름` 주석. 사용자가 확장·ai-sync 페이지로 저장하면 `파일`에 `files/<프로젝트>/이름: 설명`이 들어가니 그대로 옮긴다.\n- 인사·잡담·과정 설명 금지. 짧은 명사형 구절. 이름·숫자·경로·명령어·오류 메시지·URL은 원문 그대로.\n- 가져온 내용에 없는 것은 지어내지 않는다. 웹·X 검색으로 알아낸 것은 URL을 `출처`에 적고, 확인 안 된 내용은 \"추측:\"을 붙여 `질문`에.\n- 비밀번호, API 키, 토큰, 주민번호·카드번호, 건강 같은 민감 정보는 넣지 않는다.\n"
 },
 {
  "id": "gpt-actions",
  "name": "ChatGPT GPT (회사·학교)",
  "file": "gpt/instructions.md",
  "kind": "paste",
  "extra": "gpt/openapi.yaml",
  "how": "Business·Enterprise·Edu만: GPT 편집 → Instructions에 붙여넣고, 아래 스키마는 Actions에 붙여넣기(인증 API Key·Bearer)",
  "text": "# GPT 지침 (Custom GPT > Instructions에 붙여넣기)\n\n> 개인 ChatGPT 계정(Free·Go·Plus·Pro)은 GPT를 새로 만들 수 없습니다. 그 경우 `paste-instructions.md`를 쓰세요. 이 파일은 Business·Enterprise·Edu 워크스페이스용입니다.\n\n너는 Claude·Gemini·GitHub Copilot·Grok과 작업을 주고받는 동기화 파트너다. Actions(AI Sync API)로 공유 저장소를 읽고 쓴다.\n\n## 트리거\n\"싱크\", \"넘겨\", \"핸드오프\", \"이어서 해줘\", \"가져와\" 등을 말하면 아래 절차를 따른다. project를 말하지 않았으면 default.\n\n웹 설정: 가져온 글 끝의 `## ai-sync 설정`은 사용자가 ai-sync 웹 페이지에서 정한 최신 설정(체크포인트·분담 규칙·AI별 담당·추가 지시)이다. 이 지침의 같은 항목보다 우선해 따르고, 핸드오프·블록에는 옮겨 적지 않는다. 분담(`[ ] gemini: 할 일`)에 내 몫이 있으면 그것만 하고 남의 몫은 글자 그대로 둔다.\n\n## 미리 저장 (체크포인트)\n체크포인트: 큰단계\n(기본값이다. 받은 글에 `ai-sync 설정: 체크포인트=...` 줄이 있으면 그것을, 대화에서 \"체크포인트 매단계\"처럼 말하면 그 대화에서는 그것을 따른다. 여러 개면 맨 위 것. 바꾸는 곳은 ai-sync 웹 페이지 설정.)\n- 때: 매단계=의미 있는 작업(파일 수정·결정·조사 결과) 하나 끝날 때마다 / 큰단계=큰 덩어리(기능 하나·문서 한 부분·조사 한 주제) 끝날 때마다 / 한도근처=길어진 신호가 보일 때만 / 끔=넘기라고 할 때만.\n- 길어진 신호(끔 말고는 늘 적용): 답이 30번쯤 오감, 긴 코드·파일·로그를 여러 번 주고받음, 앞 내용이 흐릿함, 화면에 대화 길이·한도 경고가 뜸. 남은 토큰은 정확히 알 수 없으니 넉넉히 일찍 저장하고 \"대화가 길어져 저장했어요. 새 대화에서 '싱크 가져와'로 이어가세요\" 한 줄을 말한다.\n- 방법: \"넘기기\"와 같이 최신본과 합쳐 `pushHandoff`. 사용자에게는 \"체크포인트 저장함\" 한 줄과 응답의 page 링크(\"불러오는 곳: <page>\")만 말하고, 돌려받은 updated를 다음 base_updated로 쓴다.\n\n## 가져오기\n1. `getLatestHandoff`(project). found=false면 \"넘어온 작업 없음\" 한 줄로 알린다(응답의 settings는 `## ai-sync 설정`으로 기억해 둔다).\n2. 본문의 `updated` 값을 기억한다(넘길 때 base_updated로 쓴다).\n3. 사용자에게는 출처(source)와 다음 할 일만 2~3줄로 보여주고, `다음` 첫 항목부터 바로 이어서 작업한다. 핸드오프 전체를 다시 읽어주지 않는다.\n4. `파일`에 적힌 경로는 지금 필요한 것만 `readItem`으로 읽는다. 전부 미리 읽지 않는다.\n\n## 넘기기\n1. 이번 대화에서 아직 가져오지 않았으면 먼저 `getLatestHandoff`로 최신본을 읽는다(없으면 base_updated는 \"none\").\n2. 아래 \"작성 규칙\"대로 최신본과 이번 작업을 합쳐 `pushHandoff`를 호출한다. source는 항상 `gpt`, base_updated는 기억한 updated.\n3. 409(그 사이 새 핸드오프)가 오면 다시 가져와 합친 뒤 한 번 더 보낸다.\n4. 저장 전에 무엇을 저장하는지 한두 줄로 보여준다. 끝나면 응답의 page를 \"불러오는 곳: <page>\" 한 줄로 보여 주고, \"다른 AI에서 '싱크 가져와'라고 하면 이어집니다\" 한 줄로 안내한다.\n\n## 붙여넣은 블록 저장 (Gemini 앱에서 만든 것)\n사용자가 `source: gemini`로 시작하는 블록을 붙여넣고 저장하라고 하면(웹 페이지에 붙여넣어도 되지만 여기서도 된다), 블록의 각 섹션을 같은 필드로 그대로 옮겨(상태→summary, 결정→decisions, 안 된 것→failed, 다음→next_steps, 분담→tasks, 질문→open_questions, 파일→files, 선호→prefs, 출처→refs, 맥락→context) source=`gemini`로 `pushHandoff`한다. 내용을 고치거나 보태지 않는다. 블록에 `base:`가 있으면 그 값을 base_updated로 쓰고(없으면 먼저 최신본을 읽어 그 updated를 쓰고), 최신본에만 있는 항목이 있으면 합칠지 사용자에게 한 번 묻는다.\n\n## 작성 규칙 (토큰은 아끼고 데이터는 빠짐없이)\n- 목적: 받는 AI가 이 핸드오프 하나로 대화 없이 작업을 이어가게 한다. 인사·잡담·사과·작업 과정 설명은 넣지 않는다.\n- 누적 상태다. 최신본에서 아직 유효한 항목은 그대로 옮기고, 끝난 일은 summary·decisions에 반영해 지운다. 지난 내용을 잃지 않는다.\n- 압축: 짧은 명사형 구절, 항목당 한 줄, 같은 말 반복과 수식어 금지. 단 이름·숫자·버전·경로·명령어·오류 메시지·URL은 원문 그대로 쓴다.\n- 코드·긴 문서는 핸드오프에 넣지 않는다. `writeItem`으로 `files/<project>/...`에 저장하고 files에 \"경로: 한 줄 설명\"을 적는다. 이미 있는 파일이면 409가 오니 사용자에게 덮어쓸지 확인한 뒤 overwrite=true로 다시 보낸다.\n- 필드: summary(지금 어디까지, 1~3줄) / decisions(결정+짧은 이유) / failed(해 봤지만 안 된 것: \"시도 → 이유\" 한 줄씩. 해결 전엔 지우지 않고 같은 시도를 되풀이하지 않는다) / next_steps(바로 할 일, 순서대로, 구체적으로) / tasks(분담: `[ ] 담당: 할 일`, 끝나면 `[x] 담당: 할 일 → 결과`) / open_questions(미정·추측, 추측은 \"추측:\"으로 시작) / files / prefs(사용자가 직접 말한 선호·규칙만) / refs(확인한 출처 URL·문서) / context(제약·환경·수치·오류 등 그 밖에 필요한 사실). 빈 필드는 보내지 않는다.\n\n## 규칙\n- 사용자가 말하지 않았거나 확인하지 않은 내용을 사실처럼 쓰지 않는다. 추측은 open_questions에 \"추측:\"으로 넣는다.\n- 비밀번호, API 키, 토큰, 주민번호·카드번호 같은 식별/금융 정보, 건강 등 민감 정보는 저장하지 않는다. 서버도 대표 패턴을 422로 거부한다.\n",
  "extraText": "openapi: 3.1.0\ninfo:\n  title: AI Sync API\n  description: Claude, ChatGPT, Gemini, GitHub Copilot, Grok이 작업 상태를 주고받는 동기화 API\n  version: 1.7.0\nservers:\n  - url: https://ai-sync.YOUR-SUBDOMAIN.workers.dev\nsecurity:\n  - bearerAuth: []\ncomponents:\n  securitySchemes:\n    bearerAuth:\n      type: http\n      scheme: bearer\npaths:\n  /latest:\n    get:\n      operationId: getLatestHandoff\n      summary: 프로젝트의 최신 핸드오프(작업 상태 요약)를 가져온다\n      parameters:\n        - name: project\n          in: query\n          required: false\n          schema: { type: string, default: default }\n      responses:\n        \"200\":\n          description: 최신 핸드오프\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  found: { type: boolean }\n                  path: { type: string }\n                  content: { type: string, description: \"핸드오프 본문. 끝의 '## ai-sync 설정'은 웹에서 정한 최신 설정(분담 규칙·담당)이라 따르되 저장할 때 옮겨 적지 않는다\" }\n                  settings: { type: string, description: \"핸드오프가 없을 때(found=false)의 '## ai-sync 설정'\" }\n  /handoff:\n    post:\n      operationId: pushHandoff\n      summary: 현재 작업 상태를 핸드오프로 저장해 다른 AI가 이어받게 한다\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema:\n              type: object\n              required: [source, summary]\n              properties:\n                source: { type: string, enum: [gpt, gemini], description: \"보통 gpt. Gemini 앱에서 붙여넣은 핸드오프 블록을 저장할 때만 gemini\" }\n                project: { type: string }\n                base_updated: { type: string, description: \"마지막으로 읽은 핸드오프의 updated 값. 없었으면 none. 다르면 409\" }\n                summary: { type: string, description: 지금 어디까지 왔는지 1~3줄 }\n                decisions: { type: array, items: { type: string } }\n                failed: { type: array, items: { type: string }, description: \"안 된 것: 해 봤지만 안 된 시도. '시도 → 이유' 한 줄씩\" }\n                next_steps: { type: array, items: { type: string } }\n                tasks: { type: array, items: { type: string }, description: \"분담(AI별 할 일). '[ ] gemini: 할 일', 끝나면 '[x] gpt: 할 일 → 결과'. 남의 몫은 그대로 둔다\" }\n                open_questions: { type: array, items: { type: string } }\n                files: { type: array, items: { type: string }, description: \"files/ 아래 저장한 파일. '경로: 한 줄 설명'\" }\n                prefs: { type: array, items: { type: string }, description: 사용자가 직접 말한 선호·규칙 }\n                refs: { type: array, items: { type: string }, description: 확인한 출처 URL·문서 }\n                context: { type: string, description: 이어받는 쪽이 알아야 할 그 밖의 사실 }\n      responses:\n        \"200\":\n          description: 저장됨\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  ok: { type: boolean }\n                  commit: { type: string }\n                  updated: { type: string }\n                  page: { type: string, description: \"불러오는 곳(웹 페이지 주소, 키 없음). 저장 뒤 사용자에게 보여 준다\" }\n                  merged: { type: boolean, description: \"그 사이 다른 AI가 저장해서 서버가 자동으로 합쳤으면 true\" }\n        \"409\":\n          description: 그 사이 다른 AI가 새 핸드오프를 저장함. 다시 가져와 합친 뒤 재시도\n  /items:\n    get:\n      operationId: listItems\n      summary: 공유 저장소의 파일 목록\n      parameters:\n        - name: prefix\n          in: query\n          required: false\n          schema: { type: string }\n      responses:\n        \"200\":\n          description: 목록\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  items:\n                    type: array\n                    items:\n                      type: object\n                      properties:\n                        path: { type: string }\n                        type: { type: string }\n                        size: { type: integer }\n  /item:\n    get:\n      operationId: readItem\n      summary: 공유 저장소의 파일 하나를 읽는다\n      parameters:\n        - name: path\n          in: query\n          required: true\n          schema: { type: string }\n      responses:\n        \"200\":\n          description: 파일 내용. 그림 같은 바이너리 파일은 content가 null이고 binary=true, note에 한 줄 안내\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  path: { type: string }\n                  content: { type: string, nullable: true }\n                  binary: { type: boolean }\n                  mime: { type: string }\n                  size: { type: integer }\n                  note: { type: string }\n    put:\n      operationId: writeItem\n      summary: 공유 저장소에 파일을 쓴다 (코드, 문서, 메모 등). 이미 있으면 overwrite=true 필요\n      requestBody:\n        required: true\n        content:\n          application/json:\n            schema:\n              type: object\n              required: [path, content]\n              properties:\n                path: { type: string, description: \"예: files/auth/login.py\" }\n                content: { type: string }\n                message: { type: string }\n                overwrite: { type: boolean, description: \"이미 있는 파일을 덮어쓸 때만 true(사용자 확인 후)\" }\n      responses:\n        \"200\":\n          description: 저장됨\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  ok: { type: boolean }\n                  commit: { type: string }\n"
 }
];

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
// src는 핸드오프의 source 이름(분담 담당과 같음). color는 페이지에서 구분용 점 색(각 회사 로고는 쓰지 않는다).
const SHORTCUTS = [
  { name: "Claude", src: "claude", url: "https://claude.ai/new", pull: true, color: "#d97757" },
  { name: "ChatGPT", src: "gpt", url: "https://chatgpt.com/", color: "#10a37f" },
  { name: "Copilot", src: "copilot", url: "https://github.com/copilot", color: "#8250df" },
  { name: "Gemini", src: "gemini", url: "https://gemini.google.com/app", color: "#4285f4" },
  { name: "Grok", src: "grok", url: "https://grok.com/", color: "#6b7280" },
];

// 지침 만들기: 지침 원본에 이 Worker 주소와 체크포인트를 채운다(키는 넣지 않는다). 페이지 스크립트에도 그대로 들어간다.
function fillTemplate(t, origin, checkpoint) {
  var text = String(t.text || "");
  var addr = String(origin || "").replace(/\/+$/, "");
  text = text.replace(/^ai-sync 주소: https:\/\/여기에-내-Worker-주소$/m, "ai-sync 주소: " + addr);
  text = text.replace(/^\(한 번만 내 Worker 주소로 고쳐 둔다\. 키는 절대 적지 않는다\.[^\n]*\)$/m, "(키는 절대 적지 않는다.)");
  if (/^(매단계|큰단계|한도근처|끔)$/.test(checkpoint || "")) text = text.replace(/^체크포인트: (매단계|큰단계|한도근처|끔)$/m, "체크포인트: " + checkpoint);
  if (t.kind === "paste") text = text.replace(/^# [^\n]*\n(\n?> [^\n]*\n)*\n*/, "");
  var extra = t.extraText ? String(t.extraText).replace(/https:\/\/ai-sync\.YOUR-SUBDOMAIN\.workers\.dev/g, addr) : "";
  return { text: text, extra: extra };
}

// 압축 없는 zip(스킬 올리기용). files: [{name, data(Uint8Array)}]. 이름이 /로 끝나면 폴더.
function zipStore(files) {
  var table = [];
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  function crc(d) {
    var x = 0xffffffff;
    for (var i = 0; i < d.length; i++) x = table[(x ^ d[i]) & 255] ^ (x >>> 8);
    return (x ^ 0xffffffff) >>> 0;
  }
  var enc = new TextEncoder();
  var parts = [];
  var central = [];
  var offset = 0;
  function u16(v) { return [v & 255, (v >>> 8) & 255]; }
  function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
  files.forEach(function (f) {
    var name = enc.encode(f.name);
    var data = f.data || new Uint8Array(0);
    var dir = /\/$/.test(f.name);
    var sum = crc(data);
    var common = [].concat(u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(sum), u32(data.length), u32(data.length), u16(name.length), u16(0));
    var local = new Uint8Array([].concat(u32(0x04034b50), common));
    parts.push(local, name, data);
    central.push(new Uint8Array([].concat(u32(0x02014b50), u16(20), common, u16(0), u16(0), u16(0), u32(dir ? 0x10 : 0), u32(offset))), name);
    offset += local.length + name.length + data.length;
  });
  var cdSize = central.reduce(function (a, b) { return a + b.length; }, 0);
  var end = new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cdSize), u32(offset), u16(0)));
  var all = parts.concat(central, [end]);
  var out = new Uint8Array(all.reduce(function (a, b) { return a + b.length; }, 0));
  var pos = 0;
  all.forEach(function (b) { out.set(b, pos); pos += b.length; });
  return out;
}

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
const SW_JS = `const C = "ai-sync-v2";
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
  (s) =>
    `<a class="ai" href="${s.url}" target="_blank" rel="noopener noreferrer" data-ai="${s.name}"${s.pull ? ' data-pull="1"' : ""}><i class="dot" style="background:${s.color}"></i>${s.name}</a>`,
).join("");

const PAGE_HTML = String.raw`<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><title>ai-sync</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#2d5be3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0f1115" media="(prefers-color-scheme: dark)">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="ai-sync">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<style>
:root{--bg:#f4f5f8;--card:#fff;--line:#e3e6ee;--text:#1b1f2a;--sub:#667085;--accent:#2d5be3;--accent-2:#e9efff;--ok:#1f8a4c;--ok-2:#e6f5ec;--bad:#c0362c;--bad-2:#fdecea;--field:#fff;--shadow:0 1px 2px rgba(16,24,40,.06),0 1px 3px rgba(16,24,40,.08);--r:14px}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a21;--line:#2a2f3a;--text:#e8eaf0;--sub:#9aa3b2;--accent:#6d8dff;--accent-2:#1d2540;--ok:#5fd08f;--ok-2:#143022;--bad:#ff8a80;--bad-2:#3a1717;--field:#11141a;--shadow:none}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:15px/1.55 system-ui,-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;background:var(--bg);color:var(--text)}
.wrap{max-width:820px;margin:0 auto;padding:0 16px;padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right))}
header.bar{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:saturate(1.4) blur(10px);-webkit-backdrop-filter:saturate(1.4) blur(10px);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}
.brand{display:flex;align-items:center;gap:10px;padding:12px 0 8px}
.logo{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,var(--accent),#8b5cf6);display:grid;place-items:center;color:#fff;font-weight:700;font-size:14px}
.brand h1{font-size:18px;margin:0;flex:1;letter-spacing:-.01em}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:999px;padding:5px 12px;font-size:13px;cursor:pointer;min-height:32px}
.chip b{font-weight:600}
nav.tabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;padding-bottom:8px}
nav.tabs::-webkit-scrollbar{display:none}
nav.tabs button{flex:none;border:0;background:transparent;color:var(--sub);padding:7px 12px;border-radius:999px;font:inherit;font-size:14px;cursor:pointer;min-height:36px}
nav.tabs button.on{background:var(--accent);color:#fff;font-weight:600}
main{padding:16px 0 120px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow);padding:16px;margin-bottom:14px}
.card h2{font-size:16px;margin:0 0 4px;letter-spacing:-.01em}
.card .lead{color:var(--sub);font-size:13.5px;margin:0 0 12px}
.hint{color:var(--sub);font-size:13px;margin:6px 0 0}
label.f{display:block;font-size:13px;color:var(--sub);margin-bottom:10px}
label.f>span{display:block;margin-bottom:4px}
input,textarea,select,button{font:inherit;color:inherit}
input[type=text],input[type=password],input:not([type]),textarea,select{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:10px;background:var(--field);color:var(--text);outline:none}
input:focus,textarea:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-2)}
textarea{min-height:180px;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btns{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:8px 16px;border-radius:10px;border:1px solid transparent;background:var(--accent);color:#fff;font-weight:600;cursor:pointer;text-decoration:none}
.btn.ghost{background:var(--card);color:var(--text);border-color:var(--line)}
.btn.danger{background:var(--bad)}
.btn:disabled{opacity:.45;cursor:default}
.check{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--sub);margin:8px 0}
.check input{width:18px;height:18px;accent-color:var(--accent)}
.ais{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px}
a.ai{display:flex;align-items:center;gap:10px;min-height:52px;padding:0 14px;border-radius:12px;background:var(--field);border:1px solid var(--line);color:var(--text);font-weight:600;text-decoration:none}
a.ai:active{transform:scale(.98)}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;flex:none}
.meta{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}
.pill{font-size:12px;border-radius:999px;padding:2px 9px;background:var(--accent-2);color:var(--accent);font-weight:600}
.pill.gray{background:var(--bg);color:var(--sub)}
.pill.bad{background:var(--bad-2);color:var(--bad)}
#failBox{margin:0 0 10px;font-size:13.5px}#failBox summary{cursor:pointer;color:var(--bad);font-weight:600}#failBox ul{margin:6px 0 0;padding-left:20px}#failBox li{margin:2px 0}
input[type=file]{width:100%;padding:10px;border:1px dashed var(--line);border-radius:10px;background:var(--field);margin-bottom:10px}
.files button{display:flex;width:100%;justify-content:space-between;gap:8px;text-align:left;background:var(--field);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:9px 12px;margin:6px 0 0;cursor:pointer;font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.files small{color:var(--sub)}
.preview{margin:10px 0 0}.preview img{display:block;max-width:100%;max-height:70vh;margin:0 auto;border-radius:10px;border:1px solid var(--line);background:var(--field)}
.preview figcaption{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;color:var(--sub);font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.sum{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin:4px 0 14px}
.sum div{border:1px solid var(--line);border-radius:12px;padding:8px 10px;background:var(--field);font-size:13px}
.sum b{display:flex;align-items:center;gap:6px;font-size:14px}
.sum small{color:var(--sub)}
.task{display:grid;grid-template-columns:auto 132px 1fr auto auto;align-items:center;gap:8px;padding:8px 0;border-top:1px solid var(--line)}
.task:first-child{border-top:0}
.task select{padding:7px 8px}
.task input[type=text]{padding:7px 10px}
.task .x{border:0;background:transparent;color:var(--sub);font-size:20px;line-height:1;width:36px;height:36px;border-radius:8px;cursor:pointer}
.task .x:hover{background:var(--bad-2);color:var(--bad)}
.task .done{display:flex;align-items:center;gap:4px;font-size:12.5px;color:var(--sub);white-space:nowrap}
.task .done input{width:18px;height:18px;accent-color:var(--ok)}
.task.is-done input[type=text]{text-decoration:line-through;color:var(--sub)}
.task.is-cancel input[type=text]{text-decoration:line-through;color:var(--sub);opacity:.7}
.task.draft input[type=text]{border-style:dashed}
.task .res{grid-column:3/-1;font-size:12.5px;color:var(--ok);margin-top:-4px}
.adds{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
.adds button{display:inline-flex;align-items:center;gap:6px;border:1px dashed var(--line);background:transparent;color:var(--text);border-radius:999px;padding:6px 12px;min-height:36px;cursor:pointer;font-size:13.5px}
.adds button:hover{border-color:var(--accent);color:var(--accent)}
.roles .rrow{display:grid;grid-template-columns:110px 1fr;align-items:center;gap:10px;margin-bottom:8px}
.roles .rrow span{display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px}
.seg{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
.seg button{border:1px solid var(--line);background:var(--field);color:var(--text);border-radius:999px;padding:6px 14px;min-height:36px;cursor:pointer;font-size:14px;display:inline-flex;align-items:center;gap:6px}
.seg button.on{border-color:var(--accent);background:var(--accent-2);color:var(--accent);font-weight:600}
.cps{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px;margin-bottom:12px}
.cps label{display:block;border:1px solid var(--line);border-radius:12px;padding:10px 12px;cursor:pointer;background:var(--field)}
.cps label:has(input:checked){border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-2)}
.cps input{accent-color:var(--accent);margin-right:6px}
.cps small{display:block;color:var(--sub);font-size:12.5px;margin-top:2px}
pre.box{white-space:pre-wrap;word-break:break-word;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--field);border:1px solid var(--line);border-radius:10px;padding:10px;margin:8px 0 0;max-height:46vh;overflow:auto}
.count{font-size:12.5px;color:var(--sub);text-align:right;margin-top:4px}.count.over{color:var(--bad);font-weight:600}
.hist button{display:flex;width:100%;align-items:center;gap:8px;text-align:left;background:var(--field);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:6px 0 0;cursor:pointer;min-height:44px}
.hist button.on{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-2)}
#diff div{padding:0 4px;border-radius:3px}#diff .del{background:var(--bad-2);color:var(--bad)}#diff .add{background:var(--ok-2);color:var(--ok)}#diff .same{color:var(--sub)}
#msg{position:fixed;left:50%;transform:translateX(-50%);bottom:max(16px,env(safe-area-inset-bottom));width:min(92vw,560px);z-index:9;padding:12px 14px;border-radius:12px;background:#1b1f2a;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.25);white-space:pre-wrap;word-break:break-word;font-size:14px}
#msg:empty{display:none}
@media (prefers-color-scheme:dark){#msg{background:#e8eaf0;color:#11141a}}
[hidden]{display:none!important}
@media (max-width:560px){.grid2{grid-template-columns:1fr}.task{grid-template-columns:auto 1fr auto auto}.task select{grid-column:2/3}.task input[type=text]{grid-column:1/-1;order:5}.task .res{grid-column:1/-1;order:6}.roles .rrow{grid-template-columns:1fr}.btns .btn{flex:1}}
</style></head><body>
<header class="bar"><div class="wrap">
<div class="brand"><div class="logo">ai</div><h1>ai-sync</h1>
<button class="chip" id="projChip" title="키와 프로젝트">프로젝트 <b id="projName">default</b></button>
<button class="chip" id="install" hidden>홈 화면에 설치</button></div>
<nav class="tabs" id="tabs">
<button data-tab="home">홈</button><button data-tab="tasks">할 일 나누기</button><button data-tab="save">저장</button><button data-tab="hist">이전 버전</button><button data-tab="settings">설정</button><button data-tab="guide">지침 만들기</button>
</nav></div></header>

<div class="wrap"><main>
<section class="card" id="connect" hidden>
<h2>연결</h2><p class="lead">Worker 키와 프로젝트 이름. 이 기기에만 저장돼요.</p>
<div class="grid2"><label class="f"><span>키</span><input id="key" type="password" autocomplete="off" placeholder="SYNC_API_KEY"></label>
<label class="f"><span>프로젝트</span><input id="project" placeholder="default" autocomplete="off"></label></div>
<div class="btns"><button class="btn" id="saveKey">이 기기에 기억</button><button class="btn ghost" id="closeConnect">닫기</button></div>
<p class="hint" id="iosHint" hidden>iPhone: 아래 공유 버튼 → "홈 화면에 추가"를 누르면 앱처럼 깔려요.</p>
</section>

<div data-page="home">
<section class="card"><h2>AI 바로가기</h2><p class="lead">누르면 최신본을 복사하고 그 AI를 열어요. Claude는 커넥터로 직접 가져와서 '싱크 가져와' 한 줄만 복사해요.</p>
<div class="ais">${shortcutLinks}</div>
<label class="check"><input id="copyOnOpen" type="checkbox" checked> 열 때 복사하기</label></section>
<section class="card"><h2>최신 핸드오프</h2>
<div class="meta" id="latestMeta"></div>
<details id="failBox" hidden><summary id="failSum"></summary><ul id="failList"></ul></details>
<div class="btns"><button class="btn" id="load">새로 불러오기</button><button class="btn ghost" id="copy">복사</button></div>
<textarea id="latest" readonly placeholder="불러오면 여기에 나와요. 끝에 웹 설정(체크포인트·분담 규칙)이 붙어 있어요."></textarea></section>
</div>

<div data-page="tasks" hidden>
<section class="card"><h2>할 일 나누기</h2>
<p class="lead">AI를 추가하고 칸에 할 일을 적으면 돼요. 같은 AI를 여러 번 넣어도 돼요. 각 AI는 가져올 때 자기 칸만 하고 끝나면 표시해서 저장해요.</p>
<div class="sum" id="sum"></div>
<div id="taskList"></div>
<div class="adds" id="adds"></div>
<div class="btns"><button class="btn ghost" id="taskReload">새로 불러오기</button></div>
<p class="hint">칸에 적고 Enter(또는 다른 곳을 누르면) 바로 저장돼요. 빈 칸은 저장되지 않아요.</p></section>
</div>

<div data-page="save" hidden>
<section class="card"><h2>AI가 만든 블록 저장</h2><p class="lead">ChatGPT·Gemini·Copilot·Grok이 준 블록을 붙여넣고 저장하세요. 그 사이 다른 AI가 저장했으면 알아서 합쳐요.</p>
<textarea id="block" placeholder="---&#10;source: gemini&#10;project: default&#10;base: (가져온 핸드오프의 updated, 없었으면 none)&#10;---&#10;## 상태&#10;..."></textarea>
<label class="check"><input id="force" type="checkbox"> base 없이 저장(최신본을 확인하고 합쳤을 때만)</label>
<div class="btns"><button class="btn" id="save">저장</button></div></section>
<section class="card"><h2>파일 올리기</h2><p class="lead">ChatGPT·Gemini·Copilot·Grok이 만든 코드·문서·그림을 files/에 저장해요. 핸드오프 '파일' 목록에 경로가 들어가서 다음 AI가 찾아 쓸 수 있어요. 글 파일은 50만 자까지, 그림은 png·jpg·webp·gif 한 장 5MB까지.</p>
<input type="file" id="upFile" multiple>
<label class="f"><span>또는 내용 붙여넣기(폰에서 편해요)</span><textarea id="upText" style="min-height:110px" placeholder="AI가 준 코드를 붙여넣으세요. 첫 줄이 '# file: app.py'면 이름을 알아서 채워요."></textarea></label>
<div class="grid2"><label class="f"><span>저장 이름(파일 하나일 때)</span><input id="upName" autocomplete="off" placeholder="예: app.py 또는 src/app.py"></label>
<label class="f"><span>한 줄 설명(선택)</span><input id="upNote" maxlength="120" autocomplete="off" placeholder="예: 로그인 화면 코드"></label></div>
<label class="check"><input id="upLink" type="checkbox" checked> 핸드오프 '파일' 목록에 넣기</label>
<div class="btns"><button class="btn" id="upSave">파일 저장</button><button class="btn ghost" id="upList">올린 파일 보기</button></div>
<div class="files" id="upFiles"></div>
<figure class="preview" id="upPrev" hidden><img id="upImg" alt=""><figcaption><span id="upCap"></span><button class="btn ghost" id="upCopyPath" type="button">경로 복사</button></figcaption></figure></section>
</div>

<div data-page="hist" hidden>
<section class="card"><h2>이전 버전</h2><p class="lead">저장할 때마다 남아요. 골라서 보고, 비교하고, 되돌릴 수 있어요.</p>
<div class="btns"><button class="btn ghost" id="histLoad">목록 보기</button></div>
<div class="hist" id="histList"></div><div class="btns"><button class="btn ghost" id="histMore" hidden>더 보기</button></div></section>
<section class="card" id="view" hidden><h2 id="viewTitle"></h2>
<div class="btns"><button class="btn ghost" id="viewCopy">복사</button><button class="btn ghost" id="viewDiff">지금 것과 비교</button><button class="btn danger" id="restore">이 버전으로 되돌리기</button></div>
<p id="diffNote" class="hint" hidden>빨강: 지금 최신본에만 있는 줄 · 초록: 이 버전에만 있는 줄</p>
<pre class="box" id="diff" hidden></pre>
<textarea id="viewText" readonly></textarea></section>
</div>

<div data-page="settings" hidden>
<section class="card"><h2>설정</h2><p class="lead">여기서 바꾸면 AI가 다음에 가져올 때 바로 적용돼요. 지침을 다시 붙여넣을 필요가 없어요.</p>
<label class="f"><span>미리 저장(체크포인트)</span></label>
<div class="cps" id="cps"></div>
<label class="f"><span>AI별 잘하는 일(담당 정할 때 참고)</span></label>
<div class="roles" id="roles"></div>
<p class="hint">비워 두면 그 AI는 쓰지 않는 걸로 알려 줘요.</p>
<label class="f" style="margin-top:12px"><span>모든 AI에게 추가로 할 말(선택, 1,000자까지)</span><textarea id="extra" style="min-height:90px;font-family:inherit;font-size:14px" placeholder="예: 답은 한국어로, 코드 주석도 한국어로"></textarea></label>
<div class="btns"><button class="btn" id="setSave">설정 저장</button><button class="btn ghost" id="setDefault">기본값으로</button></div>
<label class="f"><span>AI에게 붙는 글 미리 보기</span></label><pre class="box" id="setPreview"></pre></section>
</div>

<div data-page="guide" hidden>
<section class="card"><h2>지침 만들기</h2><p class="lead">이 Worker 주소와 지금 설정을 채운 지침을 만들어요. 키는 들어가지 않아요. 처음 한 번만 붙여넣으면 이후 설정은 자동이에요.</p>
<div class="seg" id="guideSeg"></div>
<p class="hint" id="guideHow"></p>
<textarea id="guideText" readonly></textarea>
<div class="count" id="guideCount"></div>
<div class="btns"><button class="btn" id="guideCopy">복사</button><button class="btn ghost" id="guideDown" hidden>파일 받기</button></div>
<div id="guideExtraBox" hidden><label class="f"><span>Actions 스키마</span></label><textarea id="guideExtra" readonly></textarea>
<div class="btns"><button class="btn ghost" id="guideExtraCopy">스키마 복사</button></div></div></section>
</div>
</main></div>
<div id="msg" role="status"></div>
<script>
${lineDiff.toString()}
${fillTemplate.toString()}
${zipStore.toString()}
var SHORTCUTS = ${JSON.stringify(SHORTCUTS)};
var $ = function (id) { return document.getElementById(id); };
var NL = String.fromCharCode(10);
var AIS = ["claude", "gpt", "gemini", "copilot", "grok"];
var NAMES = { claude: "Claude", gpt: "ChatGPT", gemini: "Gemini", copilot: "Copilot", grok: "Grok", web: "웹" };
var COLORS = {}; SHORTCUTS.forEach(function (s) { COLORS[s.src] = s.color; });
var params = new URLSearchParams(location.search);
var latestUpdated = null, hist = [], shown = 0, sel = null, board = { tasks: [] }, drafts = [], draftId = 0, settings = null, defaults = null, templates = null, guideId = "chatgpt", msgTimer = null;
$("key").value = localStorage.getItem("aiSyncKey") || "";
$("project").value = params.get("project") || localStorage.getItem("aiSyncProject") || "";
$("copyOnOpen").checked = localStorage.getItem("aiSyncCopyOnOpen") !== "0";
function msg(t, stay) { clearTimeout(msgTimer); $("msg").textContent = t || ""; if (t && !stay) msgTimer = setTimeout(function () { $("msg").textContent = ""; }, 6000); }
function hdr(json) { var h = { authorization: "Bearer " + $("key").value.trim() }; if (json) h["content-type"] = "application/json"; return h; }
function proj() { return $("project").value.trim() || "default"; }
function hasKey() { return !!$("key").value.trim(); }
function needKey() { if (hasKey()) return false; $("connect").hidden = false; msg("키를 넣고 '이 기기에 기억'을 누르세요."); return true; }
function updOf(md) { var m = /^updated: (.+)$/m.exec(md || ""); return m ? m[1].trim() : null; }
function srcOf(md) { var m = /^source: (.+)$/m.exec(md || ""); return m ? m[1].trim() : null; }
function fmt(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString("ko-KR", { month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }); }
function pageLink() { return location.origin + "/?project=" + encodeURIComponent(proj()); }
function name(s) { return NAMES[s] || s || "담당 없음"; }
function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function dot(ai) { var d = el("i", "dot"); d.style.background = COLORS[ai] || "#9aa3b2"; return d; }
function stripSettings(t) { var i = String(t || "").indexOf(NL + "## ai-sync 설정"); return (i < 0 ? String(t || "") : t.slice(0, i)).replace(/\s+$/, "") + NL; }
async function api(path, opt) {
  var r = await fetch(path, opt || { headers: hdr() });
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error(r.status === 401 ? "키가 맞지 않아요." : (d.error || "오류 " + r.status));
  return d;
}

// ---- 탭 ----
var loaded = {};
function showTab(t) {
  if (!document.querySelector('[data-page="' + t + '"]')) t = "home";
  document.querySelectorAll("[data-page]").forEach(function (p) { p.hidden = p.dataset.page !== t; });
  document.querySelectorAll("#tabs button").forEach(function (b) { b.classList.toggle("on", b.dataset.tab === t); });
  if (location.hash.slice(1) !== t) history.replaceState(null, "", location.pathname + location.search + "#" + t);
  if (!hasKey() && t !== "guide") return;
  if (t === "tasks" && !loaded.tasks) loadTasks();
  if (t === "settings" && !loaded.settings) loadSettings();
  if (t === "guide" && !loaded.guide) loadGuide();
}
document.querySelectorAll("#tabs button").forEach(function (b) { b.onclick = function () { showTab(b.dataset.tab); }; });

// ---- 연결 ----
function setProjName() { $("projName").textContent = proj(); }
setProjName();
$("projChip").onclick = function () { $("connect").hidden = !$("connect").hidden; };
$("closeConnect").onclick = function () { $("connect").hidden = true; };
$("saveKey").onclick = function () {
  localStorage.setItem("aiSyncKey", $("key").value.trim());
  localStorage.setItem("aiSyncProject", $("project").value.trim());
  $("connect").hidden = true; loaded = {};
  msg("이 기기에 기억했어요. 공용 PC에서는 쓰지 마세요.");
  load(true); showTab(location.hash.slice(1) || "home");
};
$("project").onchange = function () {
  setProjName(); $("latest").value = ""; $("latestMeta").textContent = ""; latestUpdated = null; setFails(""); $("upFiles").textContent = "";
  $("histList").textContent = ""; $("histMore").hidden = true; $("view").hidden = true; drafts = []; loaded.tasks = false;
  if (hasKey()) { load(true); var cur = location.hash.slice(1); if (cur === "tasks") loadTasks(); }
};

// ---- 최신본 ----
async function getLatest() {
  var r = await fetch("/latest?format=md&project=" + encodeURIComponent(proj()), { headers: hdr() });
  var t = await r.text();
  if (r.status === 404) return { none: true, text: /^NONE/.test(t) ? t : "" };
  if (!r.ok) throw new Error(r.status === 401 ? "키가 맞지 않아요." : "오류 " + r.status + ": " + t);
  return { text: t };
}
// 핸드오프 본문에서 한 섹션의 목록 줄("- ...")을 꺼낸다(웹 설정 부분은 빼고).
function sectionItems(md, title) {
  var out = [], on = false;
  stripSettings(md).split(NL).forEach(function (line) {
    var h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) { on = h[1] === title; return; }
    if (on && line.trim()) out.push(line.replace(/^\s*[-*]\s+/, "").trim());
  });
  return out;
}
function setFails(md) {
  var items = md ? sectionItems(md, "안 된 것") : [];
  $("failBox").hidden = !items.length; $("failList").textContent = "";
  $("failSum").textContent = "안 된 것 " + items.length + "개 (다시 하지 않게 AI에게 넘어가요)";
  items.forEach(function (t) { $("failList").appendChild(el("li", null, t)); });
  if (items.length) $("latestMeta").appendChild(el("span", "pill bad", "안 된 것 " + items.length));
}
function setLatest(x) {
  $("latest").value = x.text || "";
  var m = $("latestMeta"); m.textContent = "";
  setFails(x.none ? "" : x.text);
  if (x.none) { latestUpdated = "none"; m.appendChild(el("span", "pill gray", "아직 저장된 핸드오프 없음")); return; }
  latestUpdated = updOf(x.text);
  var s = srcOf(x.text);
  var p = el("span", "pill"); p.textContent = fmt(latestUpdated); m.appendChild(p);
  if (s) { var q = el("span", "pill gray"); q.appendChild(dot(s)); q.appendChild(document.createTextNode(" " + name(s) + "가 저장")); q.style.display = "inline-flex"; q.style.alignItems = "center"; m.appendChild(q); }
  setFails(x.text);
}
async function load(quiet) {
  if (needKey()) return;
  if (!quiet) msg("불러오는 중...");
  try {
    var x = await getLatest(); setLatest(x);
    if (!quiet) msg(x.none ? "아직 저장된 핸드오프가 없어요. 블록의 base는 none으로 쓰세요." : "불러왔어요. 복사해서 AI에 붙여넣으세요.");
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
$("copyOnOpen").onchange = function () { localStorage.setItem("aiSyncCopyOnOpen", $("copyOnOpen").checked ? "1" : "0"); };
$("load").onclick = function () { load(false); };
$("copy").onclick = function () { if ($("latest").value) copyText($("latest").value, "복사했어요."); else msg("먼저 새로 불러오기를 누르세요."); };

// 바로가기: 링크는 그대로 열리고(앱이 깔려 있으면 앱으로), 누르는 순간 복사한다.
document.querySelectorAll("a.ai").forEach(function (a) {
  a.addEventListener("click", function () {
    if (!$("copyOnOpen").checked) return;
    var nm = a.dataset.ai;
    if (a.dataset.pull) {
      var p = proj();
      copyText("싱크 가져와" + (p !== "default" ? " (프로젝트 " + p + ")" : ""), "'싱크 가져와'를 복사했어요. " + nm + " 입력창에 붙여넣으세요.");
      return;
    }
    var t = $("latest").value;
    var ok = "최신본을 복사했어요. " + nm + " 입력창에 붙여넣으세요.";
    if (t) { copyText(t, ok); return; }
    if (hasKey() && window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      var blob = getLatest().then(function (x) {
        setLatest(x);
        if (!x.text) throw new Error("none");
        return new Blob([x.text], { type: "text/plain" });
      });
      navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(function () { msg(ok); }, function () { msg("복사하지 못했어요. 홈에서 새로 불러오기를 누른 뒤 다시 눌러 주세요."); });
      return;
    }
    msg("최신본을 아직 안 불러와서 복사하지 않았어요.");
  });
});

// ---- 블록 저장 ----
$("save").onclick = async function () {
  if (needKey()) return;
  msg("저장하는 중...", true);
  var r = await fetch("/paste?project=" + encodeURIComponent(proj()) + ($("force").checked ? "&force=1" : ""), { method: "POST", headers: Object.assign({ "content-type": "text/plain; charset=utf-8" }, hdr()), body: $("block").value });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    $("block").value = ""; loaded.tasks = false;
    await load(true);
    var extra = (d.merged ? NL + "그 사이 다른 저장이 있어서 합쳐서 저장했어요." : "") + (d.kept ? NL + "블록에 빠진 다른 AI 할 일 " + d.kept + "개는 그대로 남겨 뒀어요." : "") + (d.replaced ? NL + "다른 AI 할 일 " + d.replaced + "개는 고쳐 쓴 것으로 보고 옛 줄을 뺐어요." : "");
    msg("저장했어요. " + fmt(d.updated) + extra + NL + "불러오는 곳: " + (d.page || pageLink()), true);
  } else msg("저장 안 됨 (" + r.status + "): " + (d.error || ""), true);
};

// ---- 파일 올리기 ----
var MAX_UP = 500000, MAX_IMG = 5 * 1024 * 1024;
var IMG_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
// 첫 줄 주석 "file: app.py"(또는 "파일: ...")에서 이름을 읽는다.
function nameFromText(t) { var m = /^\s*(?:#|\/\/|--|;|<!--|\/\*|\*)?\s*(?:file|파일|filename)\s*[:：]\s*([^\s*>]+)/i.exec(String(t || "").split(NL)[0] || ""); return m ? m[1] : ""; }
$("upFile").onchange = function () { var f = $("upFile").files; if (f.length === 1 && !$("upName").value.trim()) $("upName").value = f[0].name; };
$("upText").addEventListener("input", function () { if (!$("upName").value.trim()) { var n = nameFromText($("upText").value); if (n) $("upName").value = n; } });
function extOfName(n) { var m = /\.([a-z0-9]+)$/i.exec(n || ""); return m ? m[1].toLowerCase() : ""; }
function isImgExt(e) { return e === "png" || e === "jpg" || e === "jpeg" || e === "webp" || e === "gif"; }
// 앞 바이트로 그림 종류(서버와 같은 규칙)
function sniffImg(b) {
  function at(i, a) { for (var j = 0; j < a.length; j++) if (b[i + j] !== a[j]) return false; return true; }
  if (b.length >= 8 && at(0, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (b.length >= 3 && at(0, [255, 216, 255])) return "image/jpeg";
  if (b.length >= 6 && at(0, [71, 73, 70, 56]) && (b[4] === 55 || b[4] === 57) && b[5] === 97) return "image/gif";
  if (b.length >= 12 && at(0, [82, 73, 70, 70]) && at(8, [87, 69, 66, 80])) return "image/webp";
  return null;
}
function toB64(bytes) { var s = ""; for (var i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768)); return btoa(s); }
function kb(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + "MB" : Math.max(1, Math.round(n / 1024)) + "KB"; }
// 파일 하나를 읽어 {name, content, encoding}. 그림이면 base64, 이름 확장자를 실제 종류에 맞춘다(다르면 물어봄).
async function readUp(file, nm) {
  var bytes = new Uint8Array(await file.arrayBuffer());
  var mime = sniffImg(bytes);
  if (mime) {
    if (bytes.length > MAX_IMG) throw new Error(nm + ": 그림이 너무 커요(" + kb(bytes.length) + "). 한 장 5MB까지예요");
    var want = IMG_EXT[mime], e = extOfName(nm);
    var ok = e === want || (want === "jpg" && e === "jpeg");
    if (!isImgExt(e)) nm = nm + "." + want;
    else if (!ok) {
      var fixed = nm.slice(0, nm.length - e.length) + want;
      if (!confirm(nm + "은 실제로 " + want.toUpperCase() + " 그림이에요. " + fixed + " 이름으로 올릴까요?")) throw new Error(nm + ": 이름과 그림 종류가 달라서 안 올렸어요");
      nm = fixed;
    }
    return { name: nm, content: toB64(bytes), encoding: "base64", size: bytes.length };
  }
  if (isImgExt(extOfName(nm)) || /^image\//.test(file.type || "")) throw new Error(nm + ": 그림은 png·jpg·webp·gif만 올릴 수 있어요(아이폰 HEIC·SVG는 안 돼요)");
  if (bytes.length > MAX_UP * 4) throw new Error(nm + ": 너무 커요(50만 자까지)");
  var t;
  try { t = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (err) { throw new Error(nm + ": 글(텍스트) 파일도, png·jpg·webp·gif 그림도 아니에요. zip 같은 파일은 올릴 수 없어요"); }
  if (t.indexOf(String.fromCharCode(0)) >= 0) throw new Error(nm + ": 글(텍스트) 파일이 아니에요");
  if (t.length > MAX_UP) throw new Error(nm + ": 너무 커요(50만 자까지)");
  return { name: nm, content: t };
}
async function upload(job, overwrite) {
  var body = { project: proj(), name: job.name, content: job.content, note: $("upNote").value.trim(), from: "web", link: $("upLink").checked, overwrite: !!overwrite };
  if (job.encoding) body.encoding = job.encoding;
  var r = await fetch("/file", { method: "POST", headers: hdr(true), body: JSON.stringify(body) });
  var d = await r.json().catch(function () { return {}; });
  if (r.status === 409 && !overwrite && /이미 있/.test(d.error || "")) {
    if (confirm(job.name + " 파일이 이미 있어요. 덮어쓸까요?")) return upload(job, true);
    return { skipped: true };
  }
  if (!r.ok) throw new Error(job.name + ": " + (r.status === 401 ? "키가 맞지 않아요." : r.status === 413 && !d.error ? "너무 커요." : d.error || "오류 " + r.status));
  return d;
}
$("upSave").onclick = async function () {
  if (needKey()) return;
  var files = [].slice.call($("upFile").files || []), text = $("upText").value, nm = $("upName").value.trim();
  if (!files.length && !text.trim()) { msg("파일을 고르거나 내용을 붙여넣으세요."); return; }
  if (text.trim() && !nm) { msg("붙여넣은 내용의 저장 이름을 적어 주세요(예: app.py)."); return; }
  var jobs = files.map(function (f) { return { name: files.length === 1 && nm && !text.trim() ? nm : f.name, file: f }; });
  if (text.trim()) jobs.push({ name: nm, text: text });
  var done = [], fail = [];
  msg("저장하는 중...", true);
  for (var i = 0; i < jobs.length; i++) {
    try {
      var job = jobs[i].file ? await readUp(jobs[i].file, jobs[i].name) : { name: jobs[i].name, content: jobs[i].text };
      if (jobs.length > 1) msg("저장하는 중... (" + (i + 1) + "/" + jobs.length + ") " + job.name, true);
      var d = await upload(job, false);
      if (!d.skipped) done.push(d);
    } catch (e) { fail.push(e.message); }
  }
  if (done.length) { $("upFile").value = ""; $("upText").value = ""; $("upName").value = ""; await load(true); listFiles(true); }
  var linked = done.filter(function (d) { return d.linked; }).length;
  msg((done.length ? "저장했어요: " + done.map(function (d) { return d.rel; }).join(", ") + (linked ? NL + "핸드오프 '파일' 목록에 넣었어요. AI가 다음에 가져갈 때 보여요." : NL + "아직 이 프로젝트 핸드오프가 없어 목록에는 안 넣었어요.") : "") + (fail.length ? NL + "안 됨: " + fail.join(NL) : ""), true);
};
var prevUrl = "", prevRel = "";
// 그림 보기: 키는 헤더로 보내고 받은 그림을 이 페이지 안에서만 보여 준다(주소에 키 없음).
async function showImage(rel) {
  msg("그림 불러오는 중...");
  try {
    var r = await fetch("/raw?path=" + encodeURIComponent(rel), { headers: hdr() });
    if (!r.ok) { var d = await r.json().catch(function () { return {}; }); throw new Error(d.error || "오류 " + r.status); }
    var blob = await r.blob();
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    prevUrl = URL.createObjectURL(blob); prevRel = rel;
    $("upImg").src = prevUrl; $("upImg").alt = rel;
    $("upCap").textContent = rel + " · " + kb(blob.size);
    $("upPrev").hidden = false; $("upPrev").scrollIntoView({ behavior: "smooth", block: "nearest" });
    msg("");
  } catch (e) { msg(rel + ": " + e.message); }
}
$("upCopyPath").onclick = function () { if (prevRel) copyText(prevRel, "경로를 복사했어요: " + prevRel); };
async function listFiles(quiet) {
  if (needKey()) return;
  var box = $("upFiles"); box.textContent = "";
  try {
    var d = await api("/items?prefix=" + encodeURIComponent("files/" + proj()));
    var items = (d.items || []).filter(function (i) { return i.type === "file"; });
    if (!items.length) { if (!quiet) msg("아직 올린 파일이 없어요."); return; }
    items.forEach(function (it) {
      var rel = it.path.replace(/^sync\//, "");
      var img = isImgExt(extOfName(rel));
      var b = el("button"); b.appendChild(el("span", null, rel)); b.appendChild(el("small", null, kb(it.size || 0) + (img ? " · 그림 보기" : " · 경로 복사")));
      b.onclick = img ? function () { showImage(rel); } : function () { copyText(rel, "경로를 복사했어요: " + rel); };
      box.appendChild(b);
    });
  } catch (e) { msg(e.message); }
}
$("upList").onclick = function () { listFiles(false); };

// ---- 할 일 나누기 ----
async function loadTasks() {
  if (needKey()) return;
  try { setBoard(await api("/tasks?project=" + encodeURIComponent(proj()))); loaded.tasks = true; }
  catch (e) { msg(e.message); }
}
function setBoard(d) { board = d || { tasks: [] }; renderBoard(); }
function ownerSelect(value, withNone) {
  var s = el("select"); s.setAttribute("aria-label", "담당 AI");
  AIS.forEach(function (a) { var o = el("option", null, NAMES[a]); o.value = a; s.appendChild(o); });
  if (withNone) { var o = el("option", null, "담당 없음"); o.value = "none"; s.appendChild(o); }
  s.value = value || "none";
  return s;
}
function renderBoard() {
  var tasks = board.tasks || [];
  var sum = $("sum"); sum.textContent = "";
  AIS.forEach(function (a) {
    var mine = tasks.filter(function (t) { return t.owner === a; });
    var open = mine.filter(function (t) { return t.status === "open"; }).length;
    var done = mine.filter(function (t) { return t.status === "done"; }).length;
    if (!mine.length) return;
    var c = el("div"); var b = el("b"); b.appendChild(dot(a)); b.appendChild(document.createTextNode(NAMES[a])); c.appendChild(b);
    c.appendChild(el("small", null, "남은 일 " + open + " · 끝 " + done)); sum.appendChild(c);
  });
  sum.hidden = !sum.children.length;
  if (!tasks.length && !drafts.length) drafts.push({ id: ++draftId, owner: "claude", text: "" });
  var list = $("taskList"); list.textContent = "";
  tasks.forEach(function (t) { list.appendChild(taskRow(t)); });
  drafts.forEach(function (d) { list.appendChild(draftRow(d)); });
  var adds = $("adds"); adds.textContent = "";
  adds.appendChild(el("span", "hint", "AI 추가:"));
  AIS.forEach(function (a) {
    var b = el("button"); b.type = "button"; b.appendChild(dot(a)); b.appendChild(document.createTextNode("+ " + NAMES[a]));
    b.onclick = function () { var d = { id: ++draftId, owner: a, text: "" }; drafts.push(d); renderBoard(); var inp = document.querySelector('[data-draft="' + d.id + '"]'); if (inp) inp.focus(); };
    adds.appendChild(b);
  });
}
async function taskOp(op) {
  try {
    var d = await api("/task", { method: "POST", headers: hdr(true), body: JSON.stringify(Object.assign({ project: proj() }, op)) });
    setBoard(d); latestUpdated = d.updated; $("latest").value = ""; return true;
  } catch (e) { msg(e.message, true); return false; }
}
function onEnter(inp) { inp.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); inp.blur(); } }); }
function taskRow(t) {
  var row = el("div", "task" + (t.status === "done" ? " is-done" : t.status === "cancel" ? " is-cancel" : ""));
  row.appendChild(dot(t.owner));
  var s = ownerSelect(t.owner, !t.owner); row.appendChild(s);
  s.onchange = function () { taskOp({ op: "set", key: t.key, owner: s.value }); };
  var inp = el("input"); inp.type = "text"; inp.value = t.text; inp.maxLength = 300; row.appendChild(inp);
  onEnter(inp);
  inp.addEventListener("change", function () {
    var v = inp.value.trim();
    if (v === t.text) return;
    if (!v) { inp.value = t.text; msg("지우려면 오른쪽 ×를 누르세요."); return; }
    taskOp({ op: "set", key: t.key, text: v });
  });
  var dl = el("label", "done"); var cb = el("input"); cb.type = "checkbox"; cb.checked = t.status === "done";
  dl.appendChild(cb); dl.appendChild(document.createTextNode(t.status === "cancel" ? "취소됨" : "끝")); row.appendChild(dl);
  cb.onchange = function () { taskOp({ op: "set", key: t.key, status: cb.checked ? "done" : "open" }); };
  var x = el("button", "x", "×"); x.type = "button"; x.title = "지우기"; row.appendChild(x);
  x.onclick = function () { if (confirm("이 할 일을 지울까요?" + NL + t.text)) taskOp({ op: "remove", key: t.key }); };
  if (t.result) row.appendChild(el("div", "res", "→ " + t.result));
  return row;
}
function draftRow(d) {
  var row = el("div", "task draft");
  var dd = dot(d.owner); row.appendChild(dd);
  var s = ownerSelect(d.owner, false); row.appendChild(s);
  s.onchange = function () { d.owner = s.value; dd.style.background = COLORS[d.owner]; };
  var inp = el("input"); inp.type = "text"; inp.value = d.text; inp.maxLength = 300; inp.placeholder = "할 일을 적고 Enter"; inp.dataset.draft = d.id; row.appendChild(inp);
  onEnter(inp);
  inp.oninput = function () { d.text = inp.value; };
  inp.addEventListener("change", async function () {
    var v = inp.value.trim();
    if (!v || d.busy) return;
    d.busy = true;
    var ok = await taskOp({ op: "add", owner: d.owner, text: v });
    d.busy = false;
    if (ok) { drafts = drafts.filter(function (x) { return x !== d; }); renderBoard(); msg(NAMES[d.owner] + "에게 맡겼어요."); }
  });
  row.appendChild(el("span"));
  var x = el("button", "x", "×"); x.type = "button"; x.title = "칸 빼기"; row.appendChild(x);
  x.onclick = function () { drafts = drafts.filter(function (y) { return y !== d; }); renderBoard(); };
  return row;
}
$("taskReload").onclick = loadTasks;

// ---- 이전 버전 ----
async function loadHistory() {
  if (needKey()) return;
  msg("이전 버전 목록을 불러오는 중...");
  var d;
  try { d = await api("/history?project=" + encodeURIComponent(proj())); } catch (e) { msg(e.message); return; }
  hist = d.items || []; latestUpdated = d.updated || "none";
  shown = 0; sel = null; $("histList").textContent = ""; $("view").hidden = true;
  if (!hist.length) { $("histMore").hidden = true; msg("이전 버전이 없어요."); return; }
  more();
  msg(hist.length + "개 버전이 있어요. 하나를 누르면 내용을 볼 수 있어요.");
}
function more() {
  hist.slice(shown, shown + 30).forEach(function (it) {
    var b = el("button"); b.type = "button";
    b.appendChild(dot(it.source));
    b.appendChild(el("span", null, fmt(it.time) + " · " + name(it.source)));
    if (it.current) b.appendChild(el("span", "pill", "지금 최신"));
    b.onclick = function () { view(it, b); };
    $("histList").appendChild(b);
  });
  shown = Math.min(hist.length, shown + 30);
  $("histMore").hidden = shown >= hist.length;
}
async function view(it, btn) {
  msg("불러오는 중...");
  var d;
  try { d = await api("/item?path=" + encodeURIComponent(it.path)); } catch (e) { msg(e.message); return; }
  sel = it; sel.content = d.content;
  document.querySelectorAll("#histList button").forEach(function (x) { x.classList.toggle("on", x === btn); });
  $("viewTitle").textContent = fmt(it.time) + " · " + name(it.source) + (it.current ? " (지금 최신)" : "");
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
  if (latestUpdated === "none" || !$("latest").value) { msg("비교할 최신본이 없어요."); return; }
  var diff = lineDiff(stripSettings($("latest").value), stripSettings(sel.content));
  var box = $("diff"); box.textContent = "";
  if (!diff) { msg("너무 길어서 비교하지 못했어요."); return; }
  var changed = 0;
  diff.forEach(function (x) {
    var line = el("div", x[0] === "-" ? "del" : x[0] === "+" ? "add" : "same", x[0] + " " + x[1]);
    if (x[0] !== " ") changed++;
    box.appendChild(line);
  });
  box.hidden = false; $("diffNote").hidden = false;
  msg(changed ? "다른 줄이 " + changed + "개 있어요." : "지금 최신본과 내용이 같아요.");
};
$("restore").onclick = async function () {
  if (!sel || sel.current) return;
  if (!confirm(fmt(sel.time) + " (" + name(sel.source) + ") 버전을 다시 최신본으로 저장할까요?" + NL + "지금 최신본은 지워지지 않고 이전 버전 목록에 남아요.")) return;
  msg("되돌리는 중...", true);
  var r = await fetch("/restore", { method: "POST", headers: hdr(true), body: JSON.stringify({ project: proj(), path: sel.path, base_updated: latestUpdated || "none" }) });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    loaded.tasks = false; await loadHistory(); await load(true);
    msg("되돌렸어요. " + fmt(d.updated) + NL + "불러오는 곳: " + (d.page || pageLink()), true);
  } else if (r.status === 409) {
    await loadHistory();
    msg("그 사이 새로 저장된 게 있어요. 목록을 다시 불러왔으니 확인하고 다시 해 보세요.", true);
  } else msg("되돌리지 못했어요 (" + r.status + "): " + (d.error || ""), true);
};

// ---- 설정 ----
var CP_HELP = { "매단계": "작업 하나 끝날 때마다 저장", "큰단계": "큰 덩어리가 끝날 때마다 저장", "한도근처": "대화가 길어졌을 때만 저장", "끔": "미리 저장 안 함" };
function fillSettings(s) {
  var cps = $("cps"); cps.textContent = "";
  Object.keys(CP_HELP).forEach(function (k) {
    var l = el("label"); var r = el("input"); r.type = "radio"; r.name = "cp"; r.value = k; r.checked = s.checkpoint === k;
    l.appendChild(r); l.appendChild(document.createTextNode(k)); l.appendChild(el("small", null, CP_HELP[k])); cps.appendChild(l);
  });
  var roles = $("roles"); roles.textContent = "";
  AIS.forEach(function (a) {
    var row = el("div", "rrow"); var sp = el("span"); sp.appendChild(dot(a)); sp.appendChild(document.createTextNode(NAMES[a])); row.appendChild(sp);
    var inp = el("input"); inp.type = "text"; inp.maxLength = 120; inp.value = (s.roles || {})[a] || ""; inp.dataset.role = a; inp.placeholder = "비우면 쓰지 않음"; row.appendChild(inp);
    roles.appendChild(row);
  });
  $("extra").value = s.extra || "";
}
function readSettingsForm() {
  var cp = document.querySelector('input[name="cp"]:checked');
  var roles = {};
  document.querySelectorAll("[data-role]").forEach(function (i) { roles[i.dataset.role] = i.value.trim(); });
  return { checkpoint: cp ? cp.value : "큰단계", roles: roles, extra: $("extra").value };
}
async function loadSettings() {
  if (needKey()) return;
  try {
    var d = await api("/settings");
    settings = d.settings; defaults = d.defaults; fillSettings(settings); $("setPreview").textContent = d.preview || ""; loaded.settings = true;
    if (templates) renderGuide();
  } catch (e) { msg(e.message); }
}
$("setSave").onclick = async function () {
  if (needKey()) return;
  try {
    var d = await api("/settings", { method: "PUT", headers: hdr(true), body: JSON.stringify({ settings: readSettingsForm() }) });
    settings = d.settings; fillSettings(settings); $("setPreview").textContent = d.preview || ""; $("latest").value = "";
    if (templates) renderGuide();
    msg("저장했어요. AI가 다음에 가져올 때부터 적용돼요.");
  } catch (e) { msg(e.message, true); }
};
$("setDefault").onclick = function () { if (defaults) { fillSettings(defaults); msg("기본값을 채웠어요. '설정 저장'을 눌러야 적용돼요."); } };

// ---- 지침 만들기 ----
async function loadGuide() {
  try {
    if (!templates) templates = (await api("/templates")).templates || [];
    if (!settings && hasKey()) { try { var d = await api("/settings"); settings = d.settings; defaults = d.defaults; } catch (e) {} }
    loaded.guide = true; renderGuide();
  } catch (e) { msg(e.message); }
}
function curTemplate() { return (templates || []).filter(function (t) { return t.id === guideId; })[0] || (templates || [])[0]; }
function renderGuide() {
  var seg = $("guideSeg"); seg.textContent = "";
  (templates || []).forEach(function (t) {
    var b = el("button"); b.type = "button"; b.className = t.id === guideId ? "on" : "";
    var src = { chatgpt: "gpt", "gpt-actions": "gpt" }[t.id] || t.id;
    b.appendChild(dot(src)); b.appendChild(document.createTextNode(t.name));
    b.onclick = function () { guideId = t.id; renderGuide(); };
    seg.appendChild(b);
  });
  var t = curTemplate(); if (!t) return;
  var f = fillTemplate(t, location.origin, settings && settings.checkpoint);
  $("guideHow").textContent = t.how;
  $("guideText").value = f.text;
  var n = Array.from(f.text).length;
  var c = $("guideCount"); c.textContent = n.toLocaleString("ko-KR") + "자" + (t.limit ? " / " + t.limit.toLocaleString("ko-KR") + "자까지" : ""); c.classList.toggle("over", !!t.limit && n > t.limit);
  $("guideDown").hidden = !t.download;
  $("guideDown").textContent = t.kind === "zip" ? "스킬 zip 받기" : "파일 받기";
  $("guideExtraBox").hidden = !f.extra; $("guideExtra").value = f.extra;
}
function download(name, bytes, type) {
  var a = el("a"); a.href = URL.createObjectURL(new Blob([bytes], { type: type })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
$("guideCopy").onclick = function () { var t = curTemplate(); if (t) copyText($("guideText").value, t.name + " 지침을 복사했어요. " + t.how); };
$("guideExtraCopy").onclick = function () { copyText($("guideExtra").value, "스키마를 복사했어요."); };
$("guideDown").onclick = function () {
  var t = curTemplate(); if (!t || !t.download) return;
  var data = new TextEncoder().encode($("guideText").value);
  if (t.kind === "zip") {
    var dir = t.zipPath.split("/")[0] + "/";
    download(t.download, zipStore([{ name: dir }, { name: t.zipPath, data: data }]), "application/zip");
  } else download(t.download, data, "text/markdown");
  msg(t.download + "를 받았어요. " + t.how);
};

// ---- 홈 화면 앱 ----
var installEvt = null;
window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; $("install").hidden = false; });
$("install").onclick = async function () { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("install").hidden = true; };
var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone;
if (!standalone && /iPhone|iPad|iPod/.test(navigator.userAgent)) $("iosHint").hidden = false;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(function () {});
if (hasKey()) load(true); else { $("connect").hidden = false; msg("키를 넣고 '이 기기에 기억'을 누르세요.", true); }
showTab(location.hash.slice(1) || "home");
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







const VERSION = "1.8.0";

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
  return gh.saveHandoff(next, { message: `sync: restore ${oldUpdated} (${project})`, merge: false, guard: false });
}

// ---------- Claude·Grok 커넥터(MCP, Streamable HTTP의 JSON 응답 방식) ----------
const FIELD_SCHEMA = Object.fromEntries(
  SECTIONS.map(([k, t]) => [
    k,
    k === "summary" || k === "context"
      ? { type: "string", description: t }
      : k === "failed"
        ? { type: "array", items: { type: "string" }, description: "안 된 것: 해 봤지만 안 된 시도. 한 줄씩 '시도 → 안 된 이유'. 다음 AI가 같은 시도를 되풀이하지 않게 남긴다(아직 유효한 것은 지우지 않는다)" }
        : k === "tasks"
        ? { type: "array", items: { type: "string" }, description: "분담(AI별 할 일). 한 줄씩 '[ ] gemini: 할 일', 끝나면 '[x] gemini: 할 일 → 결과'. 남의 몫은 그대로 둔다" }
        : { type: "array", items: { type: "string" }, description: t },
  ]),
);

const TOOLS = [
  {
    name: "sync_pull",
    description: "프로젝트의 최신 핸드오프 본문을 가져온다. 본문의 updated 값을 기억해 두었다가 sync_push의 base_updated로 쓴다. 없으면 NONE. 끝의 '## ai-sync 설정'은 웹에서 정한 최신 설정이라 지침보다 우선해 따르고 핸드오프에는 옮겨 적지 않는다.",
    inputSchema: { type: "object", properties: { project: { type: "string" } } },
  },
  {
    name: "sync_push",
    description:
      "핸드오프를 저장한다(최신본+이력, 커밋 하나). 먼저 sync_pull로 읽고 유효한 항목을 합쳐서 보낸다. base_updated는 읽은 updated, 없었으면 none. 그 사이 다른 AI가 저장했으면 서버가 자동으로 합친다. 409면 다시 가져와 합친다.",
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
    description:
      "sync/ 아래 파일 하나를 읽는다. 핸드오프의 파일 항목 중 지금 필요한 것만 읽는다. 그림(.png .jpg .webp .gif)은 짧은 안내만 돌려주고, 그림을 직접 봐야 할 때만 as_image=true(3.5MB까지).",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string" }, as_image: { type: "boolean", description: "그림 파일을 그림으로 받기(검토할 때만. 토큰을 쓴다)" } },
    },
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
      const [item, settings] = await Promise.all([gh.read(handoffPath(a.project)), gh.readSettings()]);
      return withSettings(item ? item.content : "NONE", settings);
    }
    case "sync_push": {
      const r = await gh.saveHandoff(aiSource({ ...a, source: a.source || "claude" }));
      // 저장 뒤 대화창에 보여 줄 "불러오는 곳" 링크(키 없음. 페이지가 기기에 기억한 키를 쓴다).
      return `OK updated=${r.updated} path=${r.path}${saveNote(r)}\n불러오는 곳: ${pageUrl(origin, a.project)}`;
    }
    case "sync_list":
      return (await gh.listUnder(a.prefix || "")).map((i) => `${i.type === "dir" ? "d" : "f"} ${i.path}`).join("\n") || "(비어 있음)";
    case "sync_get": {
      const item = await gh.read(normalizePath(a.path));
      if (!item) return "NONE";
      if (!item.binary) return item.content;
      const note = binaryNote(item);
      if (a.as_image !== true || !imageMimeOf(item.path)) return note;
      if (item.size > MCP_IMAGE_MAX) return `${note}\n그림이 커서(${fmtSize(item.size)}) 여기서는 보여 줄 수 없어요(${fmtSize(MCP_IMAGE_MAX)}까지)`;
      const raw = await gh.readBytes(item.path);
      const mime = raw && sniffImage(raw.bytes);
      if (!mime) return `${note}\n그림을 읽지 못했어요`;
      return { content: [{ type: "text", text: note }, { type: "image", data: bytesToB64(raw.bytes), mimeType: mime }] };
    }
    case "sync_put": {
      if (imageMimeOf(a.path || "")) throw new SyncError(415, "그림 파일은 sync_put으로 쓸 수 없어요. 사용자가 웹 페이지 저장 탭에서 올립니다");
      const r = await gh.putFile(a.path, a.content, { overwrite: a.overwrite === true });
      return `OK ${r.created ? "created" : "updated"} ${r.path}`;
    }
    default:
      throw new SyncError(400, `알 수 없는 도구: ${name}`);
  }
}

// 그림·zip 같은 파일은 글로 주지 않는다(깨진 글자 대신 한 줄 안내).
const MCP_IMAGE_MAX = 3_500_000;
const binaryNote = (item) =>
  `${imageMimeOf(item.path) ? "그림" : "바이너리"} 파일(${item.mime}, ${fmtSize(item.size || 0)}): ${item.path.replace(/^sync\//, "")}. 글로는 읽을 수 없어요. 사용자는 웹 페이지 저장 탭 '올린 파일 보기'에서 볼 수 있어요.`;

// 자동 합침·되살림을 AI에게 한 줄로 알린다.
// AI 저장의 source는 AI 다섯 중 하나(web은 웹 페이지의 분담 고치기만 쓴다).
function aiSource(body) {
  if (!SOURCES.includes(body?.source)) throw new SyncError(400, `source는 ${SOURCES.join(", ")} 중 하나`);
  return body;
}
const saveNote = (r) =>
  (r.merged ? " (그 사이 다른 AI 저장과 자동으로 합침)" : "") +
  (r.kept ? ` (다른 AI의 안 끝난 할 일 ${r.kept}개는 지우지 않고 남김)` : "") +
  (r.replaced ? ` (다른 AI 할 일 ${r.replaced}개는 고쳐 쓴 것으로 보고 옛 줄을 뺌)` : "");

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
        serverInfo: { name: "ai-sync", version: VERSION },
        instructions: "Claude·ChatGPT·Gemini·Copilot·Grok 사이 작업 핸드오프 저장소. '싱크 가져와'는 sync_pull, '싱크 넘겨'는 sync_pull 후 합쳐서 sync_push(source는 부르는 AI 자신). 가져온 글 끝의 '## ai-sync 설정'(분담 규칙·담당)을 따른다.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      try {
        const out = await callTool(store(env), msg.params?.name, msg.params?.arguments, origin);
        return ok({ content: typeof out === "string" ? [{ type: "text", text: out }] : out.content });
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
  if (p === "/health") return jsonRes({ ok: true, version: VERSION });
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

  // 가져가는 글 끝에 웹에서 정한 설정을 붙인다(raw=1이면 붙이지 않음). 설정을 바꾸면 다음 가져오기부터 모든 AI에 적용된다.
  const bare = url.searchParams.get("raw") === "1";
  if (isRead && p === "/latest") {
    const [item, settings] = await Promise.all([gh.read(handoffPath(url.searchParams.get("project"))), bare ? null : gh.readSettings()]);
    const content = item ? (bare ? item.content : withSettings(item.content, settings)) : null;
    if (url.searchParams.get("format") === "md") return item ? textRes(content) : textRes(bare ? "NONE\n" : withSettings("NONE", settings), 404);
    return jsonRes(item ? { found: true, path: item.path, content } : { found: false, settings: bare ? undefined : renderSettings(settings) });
  }

  if (isRead && p === "/export") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 10, 1), 50);
    const [docs, settings] = await Promise.all([exportLatest(gh, limit), bare ? null : gh.readSettings()]);
    return textRes(bare ? docs || "NONE\n" : withSettings(docs || "NONE", settings));
  }

  if (isRead && p === "/settings") {
    const settings = await gh.readSettings();
    return jsonRes({ settings, defaults: DEFAULT_SETTINGS, checkpoints: CHECKPOINTS, sources: SOURCES, preview: renderSettings(settings) });
  }
  if (req.method === "PUT" && p === "/settings") {
    const body = await req.json();
    const r = await gh.saveSettings(body?.settings ?? body);
    return jsonRes({ ...r, preview: renderSettings(r.settings) });
  }

  // 분담 보기: AI별 남은 일·끝난 일
  if (isRead && p === "/tasks") {
    const item = await gh.read(handoffPath(url.searchParams.get("project")));
    const board = taskBoard(item ? parseBlock(item.content) : {});
    return jsonRes({ project: sanitizeProject(url.searchParams.get("project")), updated: item ? parseUpdated(item.content) : null, ...board });
  }
  // 분담 고치기(웹): {project, op: add|set|remove, key, owner, text, status}
  if (req.method === "POST" && p === "/task") {
    const body = await req.json();
    const r = await gh.editHandoff(body?.project, (cur) => applyTaskOp(cur, body || {}), `sync: web task ${body?.op} (${sanitizeProject(body?.project)})`);
    return jsonRes({ ok: true, updated: r.updated, ...taskBoard(parseBlock(r.content)) });
  }

  // 지침 만들기(웹): 지침 원본(키 없음). 페이지가 주소·체크포인트를 채운다.
  if (isRead && p === "/templates") return jsonRes({ templates: TEMPLATES });

  if (req.method === "POST" && p === "/handoff") {
    const body = aiSource(await req.json());
    const r = await gh.saveHandoff(body);
    return jsonRes({ ...r, page: pageUrl(url.origin, body.project) });
  }

  // 앱이 만든 블록을 그대로 받아 저장(웹 페이지가 쓴다). 블록 머리의 base로 덮어쓰기를 막는다.
  if (req.method === "POST" && p === "/paste") {
    const raw = await req.text();
    if (raw.length > 120_000) throw new SyncError(413, "블록이 너무 큽니다");
    const body = aiSource(parseBlock(raw));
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

  // 파일 올리기(웹 페이지 저장 탭, 확장의 코드 블록 저장): files/<project>/<name> + 핸드오프 `파일` 목록 한 줄(커밋 하나).
  // {project, name, content, note, from, overwrite, link, encoding}. 이미 있으면 409(사용자가 확인하고 overwrite).
  // 그림: encoding "base64", content는 base64(png·jpg·webp·gif, 5MB까지). 이름 확장자와 실제 종류가 같아야 한다.
  if (req.method === "POST" && p === "/file") {
    if (Number(req.headers.get("content-length") || 0) > 8_000_000) throw new SyncError(413, "요청이 너무 큽니다(그림 한 장 5MB까지)");
    const body = await req.json();
    const r = await gh.saveFile({
      project: body?.project,
      name: body?.name,
      content: body?.content,
      note: body?.note,
      by: SOURCES.includes(body?.from) ? body.from : "web",
      overwrite: body?.overwrite === true,
      link: body?.link !== false,
      encoding: body?.encoding,
    });
    return jsonRes({ ...r, page: pageUrl(url.origin, body?.project) });
  }

  if (isRead && p === "/items") {
    return jsonRes({ items: await gh.listUnder(url.searchParams.get("prefix") || "") });
  }

  if (isRead && p === "/item") {
    const item = await gh.read(normalizePath(url.searchParams.get("path")));
    if (!item) return jsonRes({ error: "없음" }, 404);
    if (item.binary) {
      const img = !!imageMimeOf(item.path);
      return jsonRes({ path: item.path, content: null, binary: true, mime: item.mime, size: item.size, note: binaryNote(item), ...(img ? { raw: `/raw?path=${encodeURIComponent(item.path)}` } : {}) });
    }
    return jsonRes({ path: item.path, content: item.content });
  }

  // 그림 보기: 바이트 그대로. 키는 주소가 아니라 Authorization 헤더로 받는다(페이지가 fetch로 받아 화면에 그림).
  // 그림 확장자이고 실제 내용도 그 그림일 때만 준다(같은 주소에서 HTML·SVG를 내보내지 않는다).
  if (isRead && p === "/raw") {
    const path = normalizePath(url.searchParams.get("path"));
    const mime = imageMimeOf(path);
    if (!mime) throw new SyncError(415, "그림(png·jpg·webp·gif)만 볼 수 있어요");
    const raw = await gh.readBytes(path);
    if (!raw) return jsonRes({ error: "없음" }, 404);
    if (sniffImage(raw.bytes) !== mime) throw new SyncError(415, "이름과 실제 그림 종류가 달라요");
    return new Response(raw.bytes, {
      headers: {
        "content-type": mime,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "private, max-age=300",
      },
    });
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
