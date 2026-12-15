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

import { ROOT, SOURCES, SyncError, normalizePath, sanitizeProject, handoffPath, parseBlock, SECTIONS } from "../shared/handoff.mjs";
import { createGithub } from "../shared/github.mjs";
import { PAGE_HTML } from "./page.mjs";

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
