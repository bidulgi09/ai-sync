// 실행: node tests/test.mjs  (네트워크 없이 GitHub API를 메모리로 흉내 낸다)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizePath,
  buildHandoff,
  findSecret,
  checkBase,
  parseUpdated,
  sanitizeProject,
  parseBlock,
  SOURCES,
} from "../shared/handoff.mjs";
import workerSrc from "../server/worker.js";
import workerBundle from "../server/worker.bundle.js";
import { run } from "../shared/sync.mjs";
import { check as checkCopies } from "../tools/build.mjs";
import { execFileSync } from "node:child_process";
import vm from "node:vm";
import * as ext from "../extension/api.js";

let passed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}\n`, e);
    process.exitCode = 1;
  }
}

// ---------- 공통 규칙 ----------
await t("경로 정규화", () => {
  assert.equal(normalizePath("handoff/a.md"), "sync/handoff/a.md");
  assert.equal(normalizePath("/sync/files/x/y.py"), "sync/files/x/y.py");
  assert.equal(normalizePath("files/"), "sync/files");
  for (const bad of ["../x", "files/../../x", "a//b", "sync/", "", "a\\b"]) {
    assert.throws(() => normalizePath(bad), bad);
  }
});

await t("핸드오프는 빈 섹션을 쓰지 않는다", () => {
  const md = buildHandoff({ source: "gemini", project: "ai sync!", summary: "  A 끝남 ", decisions: [], next_steps: ["B", ""] });
  assert.match(md, /^---\nsource: gemini\nproject: ai-sync-\nupdated: .+\n---\n## 상태\nA 끝남\n## 다음\n- B\n$/);
  assert.doesNotMatch(md, /결정|없음/);
});

await t("모든 섹션이 순서대로 들어간다", () => {
  const md = buildHandoff({
    source: "copilot",
    summary: "s",
    decisions: ["d"],
    next_steps: ["n"],
    open_questions: ["q"],
    files: ["files/p/a.js: 진입점"],
    prefs: ["존댓말"],
    refs: ["https://example.com/doc"],
    context: "line1\nline2",
  });
  const order = ["상태", "결정", "다음", "질문", "파일", "선호", "출처", "맥락"].map((h) => md.indexOf(`## ${h}`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i > 0));
  assert.match(md, /## 맥락\nline1\nline2\n$/);
});

await t("잘못된 입력 거부", () => {
  assert.throws(() => buildHandoff({ source: "bard", summary: "x" }), /source/);
  assert.throws(() => buildHandoff({ source: "gpt", summary: "" }), /summary/);
  assert.throws(() => buildHandoff({ source: "gpt", summary: "x", decisions: "a" }), /배열/);
});

await t("민감정보 차단", () => {
  assert.equal(findSecret("token ghp_" + "a".repeat(36)), "GitHub 토큰");
  assert.equal(findSecret("sk-ant-" + "b".repeat(30)), "OpenAI/Anthropic 키");
  assert.equal(findSecret("주민 900101-1234567"), "주민등록번호");
  assert.equal(findSecret("카드 4111 1111 1111 1111"), "카드번호");
  assert.equal(findSecret("커밋 2026-12-15T08:40:00Z, 전화 010-1234-5678, 숫자 1234567890123"), null);
  assert.throws(() => buildHandoff({ source: "gpt", summary: "키는 AKIAABCDEFGHIJKLMNOP" }), /AWS/);
  assert.throws(() => buildHandoff({ source: "grok", summary: "키는 xai-" + "a1".repeat(30) }), /xAI/);
  assert.match(buildHandoff({ source: "grok", summary: "그록" }), /^source: grok$/m);
});

await t("덮어쓰기 보호(base_updated)", () => {
  const md = buildHandoff({ source: "gpt", summary: "x" });
  const u = parseUpdated(md);
  checkBase(md, u);
  checkBase(md, undefined);
  checkBase(null, "none");
  assert.throws(() => checkBase(md, "none"), /새 핸드오프/);
  assert.throws(() => checkBase(md, "2000-01-01T00:00:00.000Z"), /새 핸드오프/);
  assert.equal(sanitizeProject(""), "default");
});

await t("블록 읽기(parseBlock)", () => {
  const b = parseBlock("안내 문장\n```\n---\nsource: gpt\nproject: x\nbase: none\n---\n## 상태\n한 줄\n둘째 줄\n## 다음\n- a\n  이어짐\n- b\n## 모름\n기타\n```\n");
  assert.deepEqual(b, { source: "gpt", project: "x", base_updated: "none", summary: "한 줄\n둘째 줄", next_steps: ["a / 이어짐", "b"], context: "[모름]\n기타" });
  const md = buildHandoff(b);
  assert.deepEqual(parseBlock(md.replace(/updated: .+/, "base: none")).next_steps, ["a / 이어짐", "b"]);
  assert.throws(() => parseBlock("그냥 글"), /---/);
});

// ---------- 가짜 GitHub(REST 읽기 + GraphQL 커밋) + Worker ----------
const files = new Map();
let headN = 0;
let head = "h0";
const commits = [];
let interfere = 0; // >0이면 다음 커밋 직전에 다른 커밋이 끼어든 것처럼 head를 움직인다
const gqlRes = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
async function fakeGithub(url, init = {}) {
  const u = new URL(url);
  const method = init.method || "GET";
  const res = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  if (u.pathname === "/graphql") {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("createCommitOnBranch")) {
      const input = variables.input;
      if (interfere > 0) {
        interfere--;
        head = `h${++headN}`;
      }
      if (input.expectedHeadOid !== head) {
        return gqlRes({ data: null, errors: [{ type: "STALE_DATA", message: `Expected branch to point to "${input.expectedHeadOid}" but it did not.` }] });
      }
      for (const a of input.fileChanges.additions) files.set(a.path, { content: Buffer.from(a.contents, "base64").toString("utf8") });
      head = `h${++headN}`;
      commits.push({ headline: input.message.headline, paths: input.fileChanges.additions.map((a) => a.path) });
      return gqlRes({ data: { createCommitOnBranch: { commit: { oid: head, url: "x" } } } });
    }
    if (query.includes("file(path")) {
      // 실제 GitHub처럼: Commit.file(path)는 없는 파일이면 null이 아니라 오류를 낸다.
      const f = files.get(variables.path);
      if (!f) return gqlRes({ data: null, errors: [{ type: "NOT_FOUND", message: `Could not resolve file for path '${variables.path}'.` }] });
      return gqlRes({ data: { repository: { ref: { target: { oid: head, file: { oid: "b", object: { text: f.content, isTruncated: false, isBinary: false } } } } } } });
    }
    if (query.includes("object(expression")) {
      const [oid, ...rest] = variables.expr.split(":");
      const f = oid === head ? files.get(rest.join(":")) : undefined;
      return gqlRes({ data: { repository: { object: f ? { text: f.content, isTruncated: false, isBinary: false } : null } } });
    }
    return gqlRes({ data: { repository: { ref: { target: { oid: head } } } } });
  }
  const path = decodeURIComponent(u.pathname.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, ""));
  if (method === "GET") {
    if (files.has(path)) {
      const f = files.get(path);
      return res({ path, sha: "s", size: f.content.length, content: Buffer.from(f.content).toString("base64") });
    }
    const children = [...files.keys()].filter((k) => k.startsWith(path + "/"));
    if (!children.length) return res({ message: "Not Found" }, 404);
    const names = new Set(children.map((k) => k.slice(path.length + 1).split("/")[0]));
    return res(
      [...names].map((n) => ({
        path: `${path}/${n}`,
        type: files.has(`${path}/${n}`) ? "file" : "dir",
        size: files.get(`${path}/${n}`)?.content.length || 0,
      })),
    );
  }
  return res({ message: "REST 쓰기는 쓰지 않아야 함" }, 405);
}

const env = { SYNC_API_KEY: "k", SYNC_READ_KEY: "r", SYNC_MCP_KEY: "m", GITHUB_TOKEN: "x", GITHUB_REPO: "me/sync", GITHUB_BRANCH: "main" };
const W = "https://ai-sync.test";
let worker = workerSrc;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith(W)) return worker.fetch(new Request(url, init), env);
  if (String(url).startsWith("https://api.github.com/")) return fakeGithub(url, init);
  throw new Error("unexpected fetch " + url);
};
const call = async (method, path, body, key = "k", raw = false) => {
  const r = await fetch(W + path, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": raw ? "text/plain" : "application/json" },
    body: body == null ? undefined : raw ? body : JSON.stringify(body),
  });
  const ct = r.headers.get("content-type") || "";
  return { status: r.status, data: ct.includes("json") ? await r.json() : await r.text() };
};

// 원본(worker.js)과 대시보드용 묶음(worker.bundle.js)을 똑같이 시험한다.
for (const [label, impl] of [["원본", workerSrc], ["묶음", workerBundle]]) {
  worker = impl;
  files.clear();
  commits.length = 0;

  await t(`Worker(${label}): 인증·페이지`, async () => {
    assert.equal((await call("GET", "/latest", null, "bad")).status, 401);
    assert.equal((await call("GET", "/health", null, "bad")).status, 200);
    const page = await fetch(W + "/");
    assert.match(await page.text(), /<title>ai-sync<\/title>/);
    assert.equal((await call("POST", "/handoff", { source: "gpt", summary: "x" }, "r")).status, 403);
  });

  await t(`Worker(${label}): 핸드오프 저장은 커밋 하나, 충돌은 409`, async () => {
    assert.deepEqual((await call("GET", "/latest?project=p1")).data, { found: false });
    const r1 = await call("POST", "/handoff", { source: "gemini", project: "p1", summary: "첫 작업", base_updated: "none" });
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.equal(commits.length, 1);
    assert.equal(commits[0].paths.length, 2); // 최신본 + 이력 로그가 한 커밋에
    const first = r1.data.updated;
    const md = await call("GET", "/latest?project=p1&format=md", null, "r");
    assert.equal(parseUpdated(md.data), first);
    const stale = await call("POST", "/handoff", { source: "copilot", project: "p1", summary: "x", base_updated: "none" });
    assert.equal(stale.status, 409);
    assert.equal(commits.length, 1);
    // 다른 파일 커밋이 끼어들어도(head만 바뀜) 다시 조회해서 저장한다
    interfere = 1;
    const ok = await call("POST", "/handoff", { source: "copilot", project: "p1", summary: "이어서", base_updated: first });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(commits.length, 2);
    assert.equal([...files.keys()].filter((k) => k.startsWith("sync/log/p1/")).length, 2);
    assert.equal((await call("POST", "/handoff", { source: "bard", summary: "x" })).status, 400);
    assert.equal((await call("POST", "/handoff", { source: "gpt", summary: "ghp_" + "a".repeat(36) })).status, 422);
    interfere = 5;
    assert.equal((await call("POST", "/handoff", { source: "gpt", project: "p9", summary: "x" })).status, 409);
    interfere = 0;
  });

  await t(`Worker(${label}): 붙여넣은 블록 저장`, async () => {
    const cur = (await call("GET", "/latest?project=p1&format=md")).data;
    const block = "```\n---\nsource: gemini\nproject: p1\nbase: none\n---\n## 상태\n붙여넣기\n```";
    assert.equal((await call("POST", "/paste", block, "k", true)).status, 409); // base가 오래됨
    assert.equal((await call("POST", "/paste", block.replace("base: none\n", ""), "k", true)).status, 428);
    const good = block.replace("base: none", `base: ${parseUpdated(cur)}`);
    const r = await call("POST", "/paste", good, "k", true);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match((await call("GET", "/latest?project=p1&format=md")).data, /source: gemini\n[\s\S]*## 상태\n붙여넣기/);
    assert.equal((await call("POST", "/paste", good, "r", true)).status, 403);
  });

  await t(`Worker(${label}): 묶어 내보내기(/export)`, async () => {
    await new Promise((r) => setTimeout(r, 5)); // 같은 밀리초에 저장되면 순서가 정해지지 않는다
    await call("POST", "/handoff", { source: "gpt", project: "p2", summary: "둘째" });
    const ex = await call("GET", "/export", null, "r");
    assert.equal(ex.status, 200);
    assert.ok(ex.data.indexOf("project: p2") < ex.data.indexOf("project: p1"), "최근 것이 먼저");
  });

  await t(`Worker(${label}): 파일 쓰기는 덮어쓰기 확인 필요`, async () => {
    assert.equal((await call("PUT", "/item", { path: "files/p1/a.txt", content: "v1" })).status, 200);
    assert.equal((await call("PUT", "/item", { path: "files/p1/a.txt", content: "v2" })).status, 409);
    assert.equal((await call("PUT", "/item", { path: "files/p1/a.txt", content: "v2", overwrite: true })).status, 200);
    assert.equal((await call("GET", "/item?path=files/p1/a.txt")).data.content, "v2");
    assert.equal((await call("PUT", "/item", { path: "handoff/p1.md", content: "x", overwrite: true })).status, 400);
    const ls = await call("GET", "/items?prefix=files/p1/");
    assert.deepEqual(ls.data.items.map((i) => i.path), ["sync/files/p1/a.txt"]);
  });

  await t(`Worker(${label}): Claude 커넥터(MCP)`, async () => {
    const rpc = async (method, params, path = "/mcp/m", id = 1) =>
      (await fetch(W + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }));
    assert.equal((await rpc("tools/list", {}, "/mcp/k")).status, 404); // SYNC_MCP_KEY가 있으면 그 키만 (401이면 Claude가 OAuth 로그인을 시도함)
    assert.equal((await fetch(W + "/.well-known/oauth-protected-resource/mcp/m")).status, 404); // OAuth 탐색에 401을 주지 않음
    const init = await (await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json();
    assert.equal(init.result.protocolVersion, "2025-06-18");
    const note = await fetch(W + "/mcp/m", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assert.equal(note.status, 202);
    const tools = await (await rpc("tools/list", {})).json();
    assert.deepEqual(tools.result.tools.map((x) => x.name), ["sync_pull", "sync_push", "sync_list", "sync_get", "sync_put"]);
    const pull = await (await rpc("tools/call", { name: "sync_pull", arguments: { project: "p1" } })).json();
    const u = parseUpdated(pull.result.content[0].text);
    const push = await (await rpc("tools/call", { name: "sync_push", arguments: { project: "p1", base_updated: u, summary: "클로드", next_steps: ["a"] } })).json();
    assert.match(push.result.content[0].text, /^OK updated=/);
    const again = await (await rpc("tools/call", { name: "sync_push", arguments: { project: "p1", base_updated: u, summary: "x" } })).json();
    assert.equal(again.result.isError, true);
    assert.match(again.result.content[0].text, /409/);
    // Grok도 같은 커넥터 주소를 쓰고 source만 grok으로 보낸다
    const pushTool = tools.result.tools.find((x) => x.name === "sync_push");
    assert.deepEqual(pushTool.inputSchema.properties.source.enum, SOURCES);
    const u2 = /updated=(\S+)/.exec(push.result.content[0].text)[1];
    const g = await (await rpc("tools/call", { name: "sync_push", arguments: { source: "grok", project: "p1", base_updated: u2, summary: "그록" } })).json();
    assert.match(g.result.content[0].text, /^OK updated=/, JSON.stringify(g));
    const latest = await (await rpc("tools/call", { name: "sync_pull", arguments: { project: "p1" } })).json();
    assert.match(latest.result.content[0].text, /^source: grok$/m);
  });
}

// ---------- CLI ----------
async function cli(argv, cfg, stdinText = "") {
  let out = "";
  let code;
  try {
    code = await run(argv, { cfg, stdin: () => stdinText, out: (s) => (out += s) });
  } catch (e) {
    return { code: e.status, out: e.message };
  }
  return { code, out };
}

await t("CLI api 방식", async () => {
  const cfg = { url: W, key: "k", branch: "main" };
  assert.equal((await cli(["whoami"], cfg)).out, "backend=api\n");
  const p = await cli(["pull", "p1"], cfg);
  assert.equal(p.code, 0);
  const u = parseUpdated(p.out);
  const push = await cli(["push", "p1", "--source", "claude", "--base", u], cfg, JSON.stringify({ summary: "클로드가 이어받음" }));
  assert.match(push.out, /^OK updated=/);
  assert.equal((await cli(["push", "p1", "--source", "claude", "--base", u], cfg, '{"summary":"x"}')).code, 409);
  assert.equal((await cli(["pull", "nope"], cfg)).code, 3);
  assert.equal((await cli(["put", "files/p1/a.txt"], cfg, "v3")).code, 409);
  assert.match((await cli(["put", "files/p1/a.txt", "--overwrite"], cfg, "v3")).out, /updated/);
  assert.equal((await cli(["get", "files/p1/a.txt"], cfg)).out, "v3");
});

await t("CLI github 방식(Worker 없이)", async () => {
  process.env.GH_TOKEN = "fake";
  const cfg = { repo: "me/sync", branch: "main" };
  assert.equal((await cli(["whoami"], cfg)).out, "backend=github\n");
  const p = await cli(["pull", "p1"], cfg);
  assert.match(p.out, /source: claude/); // api로 쓴 것을 github 방식으로 읽는다
  const before = commits.length;
  const r = await cli(["push", "p1", "--source", "copilot", "--base", parseUpdated(p.out)], cfg, '{"summary":"코파일럿"}');
  assert.match(r.out, /^OK/, r.out);
  assert.equal(commits.length, before + 1); // Worker 없이도 커밋 하나
  assert.match((await cli(["ls", "log/p1"], cfg)).out, /copilot\.md/);
});

await t("CLI local 방식(클론한 동기화 레포)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aisync-"));
  try {
    const cfg = { dir, backend: "local" };
    assert.equal((await cli(["pull"], cfg)).code, 3);
    const r = await cli(["push", "--source", "copilot", "--base", "none"], cfg, '{"summary":"로컬","files":["files/default/x.md: 메모"]}');
    assert.match(r.out, /git add/);
    assert.ok(existsSync(join(dir, "sync/handoff/default.md")));
    assert.match(readFileSync(join(dir, "sync/handoff/default.md"), "utf8"), /## 파일\n- files\/default\/x\.md: 메모/);
    assert.equal((await cli(["put", "../etc/passwd"], cfg, "x")).code, 400);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await t("CLI dry-run은 저장하지 않는다", async () => {
  const before = files.size;
  const r = await cli(["push", "p1", "--source", "gemini", "--dry-run"], { url: W, key: "k" }, '{"summary":"미리보기"}');
  assert.match(r.out, /## 상태\n미리보기/);
  assert.equal(files.size, before);
});

await t("스킬 폴더 복사본이 최신", () => {
  assert.deepEqual(checkCopies(), []);
});

await t("스킬 폴더 스크립트가 혼자 실행된다(local)", () => {
  const dir = mkdtempSync(join(tmpdir(), "aisync-skill-"));
  try {
    for (const skill of ["gemini", "copilot"]) {
      const script = new URL(`../${skill}/skills/ai-sync/scripts/sync.mjs`, import.meta.url).pathname;
      const env = { ...process.env, AI_SYNC_BACKEND: "local", AI_SYNC_DIR: dir, AI_SYNC_CONFIG: join(dir, "none.json") };
      const base = skill === "gemini" ? "none" : parseUpdated(readFileSync(join(dir, "sync/handoff/default.md"), "utf8"));
      const out = execFileSync("node", [script, "push", "--source", skill, "--base", base], {
        env,
        input: JSON.stringify({ summary: `${skill} 테스트` }),
        encoding: "utf8",
      });
      assert.match(out, /^OK/);
      assert.match(execFileSync("node", [script, "pull"], { env, encoding: "utf8" }), new RegExp(`source: ${skill}`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 크롬 확장(extension/) ----------
const extDir = new URL("../extension/", import.meta.url);
const extCtx = vm.createContext({});
for (const f of ["block.js", "sites.js"]) vm.runInContext(readFileSync(new URL(f, extDir), "utf8"), extCtx);
const { AiSyncBlock, AiSyncSites } = extCtx;

await t("확장: manifest와 파일", () => {
  const m = JSON.parse(readFileSync(new URL("manifest.json", extDir), "utf8"));
  assert.equal(m.manifest_version, 3);
  assert.equal(m.host_permissions, undefined, "고정 호스트 권한 없음(Worker 주소는 실행 중에 하나만 요청)");
  assert.deepEqual(m.permissions.sort(), ["activeTab", "scripting", "storage"]);
  const refs = [m.background.service_worker, m.options_page, m.action.default_popup, ...m.content_scripts.flatMap((c) => c.js), ...Object.values(m.icons)];
  for (const f of refs) assert.ok(existsSync(new URL(f, extDir)), f);
  for (const f of ["popup.js", "options.js", "api.js"]) assert.ok(existsSync(new URL(f, extDir)), f);
});

await t("확장: 화면 글에서 넘기기 블록 찾기", () => {
  const chatgpt = "plaintext\nCopy code\n---\nsource: gpt\nproject: p1\nbase: 2026-12-15T01:00:00.000Z\n---\n## 상태\nA 끝\n## 다음\n- B\n```";
  const i = AiSyncBlock.inspect(chatgpt);
  assert.equal(i.source, "gpt");
  assert.equal(i.project, "p1");
  assert.equal(i.base, "2026-12-15T01:00:00.000Z");
  assert.equal(i.outgoing, true);
  assert.deepEqual([...i.sections], ["상태", "다음"]);
  assert.equal(i.status, "A 끝");
  assert.ok(i.text.startsWith("---\nsource: gpt") && i.text.endsWith("- B"));
  assert.equal(parseBlock(i.text).base_updated, "2026-12-15T01:00:00.000Z"); // 서버가 그대로 읽는다
  const latest = buildHandoff({ source: "claude", summary: "x" });
  assert.equal(AiSyncBlock.inspect(latest).outgoing, false, "가져온 최신본(updated 있음)은 저장 대상 아님");
  assert.equal(AiSyncBlock.inspect("---\nsource: bard\n---\n## 상태\nx"), null);
  assert.deepEqual([...AiSyncBlock.SOURCES], SOURCES, "확장의 출처 목록이 서버와 같다");
  assert.equal(AiSyncBlock.inspect("---\nsource: grok\nproject: g\nbase: none\n---\n## 상태\n그록 끝").source, "grok");
  assert.equal(AiSyncBlock.inspect("그냥 코드\n---\nfoo: 1"), null);
  const indented = AiSyncBlock.inspect("  ---\n  source: gemini\n  base: none\n  ---\n## 상태\n들여씀");
  assert.equal(parseBlock(indented.text).summary, "들여씀");
});

await t("확장: 사이트 구분", () => {
  const d = (href) => AiSyncSites.detect(new URL(href)).id;
  assert.equal(d("https://chatgpt.com/c/1"), "chatgpt");
  assert.equal(d("https://gemini.google.com/app/1"), "gemini");
  assert.equal(d("https://github.com/copilot/c/1"), "copilot");
  assert.equal(d("https://grok.com/chat/1"), "grok");
  assert.equal(d("https://x.com/i/grok?conversation=1"), "grok-x");
  assert.equal(d("https://x.com/home"), "generic");
  assert.equal(d("https://example.com/"), "generic");
});

await t("확장: Worker와 주고받기(가져오기·저장·충돌)", async () => {
  assert.equal(ext.normalizeUrl("ai-sync.me.workers.dev/x"), "https://ai-sync.me.workers.dev");
  assert.throws(() => ext.normalizeUrl("http://ai-sync.me.workers.dev"), /https/);
  const s = { url: W, key: "k", project: "extp" };
  assert.deepEqual(await ext.checkHealth(s), { ok: true, version: "1.3.0" });
  const none = await ext.fetchLatest(s);
  assert.equal(none.none, true);
  assert.match(ext.insertTextFor(none), /base: none/);
  const blk = (base) => `---\nsource: gemini\nproject: default\n${base}---\n## 상태\n확장 저장\n`;
  const saved = await ext.saveBlock(s, blk("base: none\n"));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const l = await ext.fetchLatest(s);
  assert.equal(l.updated, saved.updated);
  assert.match(l.text, /project: extp/, "블록이 default면 설정의 프로젝트로");
  assert.match(ext.insertTextFor(l), /^싱크 가져와\n\n---\nsource: gemini/);
  assert.equal((await ext.saveBlock(s, blk("base: none\n"))).code, "conflict");
  assert.equal((await ext.saveBlock(s, blk(""))).code, "nobase");
  assert.equal((await ext.saveBlock(s, blk(""), { force: true })).ok, true);
  assert.equal((await ext.saveBlock({ ...s, key: "bad" }, blk(""))).code, "auth");
  assert.equal((await ext.saveBlock({ ...s, key: "r" }, blk(""))).code, "readonly");
  const cur = (await ext.fetchLatest(s)).updated;
  assert.equal((await ext.saveBlock(s, blk(`base: ${cur}\n`).replace("확장 저장", "ghp_" + "a".repeat(36)))).code, "secret");
  assert.equal((await ext.fetchLatest({ ...s, url: "https://nowhere.test" })).code, "network");
});

console.log(process.exitCode ? "일부 실패" : `통과 ${passed}개`);
