// ai-sync 확장: Worker 호출과 응답 해석. chrome API를 쓰지 않아 node 테스트에서도 그대로 돈다.
// 서버는 바꾸지 않는다. ai-sync 페이지와 같은 엔드포인트(/latest?format=md, POST /paste)를 쓴다.

// 사용자가 넣은 주소를 https 원점(https://이름.workers.dev)으로 바꾼다.
export function normalizeUrl(input) {
  let s = String(input || "").trim();
  if (!s) throw new Error("Worker 주소를 넣어 주세요");
  if (!/^[a-z]+:\/\//i.test(s)) s = "https://" + s;
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new Error("주소 모양이 아니에요");
  }
  if (url.protocol !== "https:") throw new Error("https 주소만 됩니다");
  return url.origin;
}

export const originPattern = (origin) => `${origin}/*`;

const auth = (key) => ({ authorization: `Bearer ${key}` });
const q = (project) => encodeURIComponent(project || "default");

async function errorOf(res) {
  const raw = await res.text().catch(() => "");
  let msg = raw;
  try {
    msg = JSON.parse(raw).error || raw;
  } catch {}
  const s = res.status;
  if (s === 401) return { ok: false, code: "auth", status: s, message: "키가 맞지 않아요. 확장 설정에서 SYNC_API_KEY를 확인하세요." };
  if (s === 403) return { ok: false, code: "readonly", status: s, message: "읽기 전용 키예요. 저장하려면 설정에 SYNC_API_KEY를 넣으세요." };
  if (s === 409) return { ok: false, code: "conflict", status: s, message: "그 사이 다른 AI가 새로 저장했어요. 최신본을 넣고 AI에게 다시 합쳐 달라고 하세요." };
  if (s === 428) return { ok: false, code: "nobase", status: s, message: "블록에 base 줄이 없어요." };
  if (s === 422) return { ok: false, code: "secret", status: s, message: msg || "민감정보로 보이는 값이 있어 저장하지 않았어요." };
  if (s === 413) return { ok: false, code: "toobig", status: s, message: msg || "블록이 너무 커요." };
  if (s === 400) return { ok: false, code: "format", status: s, message: msg || "블록 형식이 맞지 않아요." };
  if (s === 404) return { ok: false, code: "notfound", status: s, message: "Worker 주소가 맞는지 확인하세요." };
  return { ok: false, code: "server", status: s, message: `서버 오류 ${s}${msg ? ": " + msg : ""}` };
}

function netError(e) {
  return { ok: false, code: "network", message: `Worker에 연결하지 못했어요 (${e && e.message ? e.message : e})` };
}

export async function checkHealth({ url }, f = fetch) {
  try {
    const r = await f(`${url}/health`);
    if (!r.ok) return errorOf(r);
    const d = await r.json().catch(() => ({}));
    return d.ok ? { ok: true, version: d.version || "?" } : { ok: false, code: "notfound", message: "ai-sync Worker가 아닌 것 같아요." };
  } catch (e) {
    return netError(e);
  }
}

// 최신 핸드오프. 없으면 none: true (블록의 base는 none으로).
export async function fetchLatest({ url, key, project }, f = fetch) {
  try {
    const r = await f(`${url}/latest?format=md&project=${q(project)}`, { headers: auth(key) });
    if (r.status === 404) {
      const t = await r.clone().text().catch(() => "");
      // 아직 없어도 웹 설정(## ai-sync 설정)은 붙어 온다. AI에게 같이 넣어 준다.
      if (/^NONE/.test(t)) return { ok: true, none: true, project: project || "default", settings: t.replace(/^NONE\s*/, "").trim() };
    }
    if (!r.ok) return errorOf(r);
    const text = await r.text();
    const updated = /^updated: (.+)$/m.exec(text)?.[1]?.trim() || null;
    return { ok: true, none: false, text, updated, project: project || "default" };
  } catch (e) {
    return netError(e);
  }
}

// AI가 만든 블록을 그대로 저장(POST /paste). force는 base 줄 없이 저장할 때만.
export async function saveBlock({ url, key, project }, text, { force = false } = {}, f = fetch) {
  try {
    const r = await f(`${url}/paste?project=${q(project)}${force ? "&force=1" : ""}`, {
      method: "POST",
      headers: { ...auth(key), "content-type": "text/plain; charset=utf-8" },
      body: String(text || ""),
    });
    if (!r.ok) return errorOf(r);
    const d = await r.json().catch(() => ({}));
    // page: 저장 뒤 보여 줄 "불러오는 곳"(Worker 웹 페이지 주소, 키 없음). https만 받는다.
    const page = typeof d.page === "string" && /^https:\/\/[^\s]+$/.test(d.page) ? d.page : null;
    return { ok: true, updated: d.updated || null, path: d.path || null, page };
  } catch (e) {
    return netError(e);
  }
}

// 코드 블록을 files/<project>/<name>에 저장(POST /file). 서버가 핸드오프 `파일` 목록에도 경로를 넣는다.
// 같은 이름이 있으면 code "exists"(사용자가 덮어쓰기를 눌러야 overwrite로 다시 보낸다).
export const MAX_FILE = 500000;
export async function saveFile({ url, key, project }, { name, content, note = "", from = "web", overwrite = false } = {}, f = fetch) {
  if (typeof content !== "string" || !content.trim()) return { ok: false, code: "format", message: "빈 코드 블록이에요." };
  if (content.length > MAX_FILE) return { ok: false, code: "toobig", message: "코드가 너무 길어요(50만 자까지)." };
  try {
    const r = await f(`${url}/file`, {
      method: "POST",
      headers: { ...auth(key), "content-type": "application/json" },
      body: JSON.stringify({ project: project || "default", name, content, note, from, overwrite: overwrite === true }),
    });
    if (r.status === 409) {
      const d = await r.clone().json().catch(() => ({}));
      if (/이미 있/.test(d.error || "")) return { ok: false, code: "exists", status: 409, message: `${name} 파일이 이미 있어요.` };
    }
    if (r.status === 415) return { ok: false, code: "notext", status: 415, message: "글(텍스트)만 저장할 수 있어요." };
    if (!r.ok) return errorOf(r);
    const d = await r.json().catch(() => ({}));
    const page = typeof d.page === "string" && /^https:\/\/[^\s]+$/.test(d.page) ? d.page : null;
    return { ok: true, rel: d.rel || null, path: d.path || null, linked: d.linked === true, created: d.created !== false, page };
  } catch (e) {
    return netError(e);
  }
}

// 입력창에 넣을 글. AI 지침의 "싱크 가져와"와 같은 말로 시작한다.
// settingLine: 확장 설정에서 체크포인트를 골랐을 때 "ai-sync 설정: 체크포인트=큰단계" 한 줄.
// 맨 위에 붙으니 이 기기에서는 웹 설정보다 우선한다(지침: 여러 개면 맨 위 것).
export function insertTextFor(latest, settingLine = "") {
  const extra = settingLine ? `\n${settingLine}` : "";
  if (latest.none) {
    const set = latest.settings ? `\n\n${latest.settings}` : "";
    return `싱크 가져와${extra}\n(프로젝트 ${latest.project}에는 아직 저장된 핸드오프가 없어요. 넘길 때 base: none)${set}`;
  }
  return `싱크 가져와${extra}\n\n${latest.text.trimEnd()}`;
}

export function mergeTextFor(latest) {
  return `그 사이 다른 AI가 새로 저장했어. 아래 최신본과 방금 만든 블록을 합쳐서 다시 넘겨줘(base는 아래 updated).\n\n${latest.text.trimEnd()}`;
}
