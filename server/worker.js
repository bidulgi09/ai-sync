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

import {
  ROOT,
  SOURCES,
  SyncError,
  normalizePath,
  sanitizeProject,
  handoffPath,
  parseBlock,
  parseUpdated,
  parseLogName,
  pageUrl,
  SECTIONS,
  withSettings,
  renderSettings,
  normalizeSettings,
  DEFAULT_SETTINGS,
  CHECKPOINTS,
  taskBoard,
  applyTaskOp,
  imageMimeOf,
  sniffImage,
  fmtSize,
} from "../shared/handoff.mjs";
import { createGithub, bytesToB64 } from "../shared/github.mjs";
import { PAGE_HTML, MANIFEST, SW_JS } from "./page.mjs";
import { ICONS } from "./icons.mjs";
import { TEMPLATES } from "./templates.mjs";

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
