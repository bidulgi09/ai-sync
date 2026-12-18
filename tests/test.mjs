// 실행: node tests/test.mjs  (네트워크 없이 GitHub API를 메모리로 흉내 낸다)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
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
  parseLogName,
  pageUrl,
  SOURCES,
  parseTask,
  formatTask,
  taskBoard,
  applyTaskOp,
  mergeBodies,
  keepOthersTasks,
  renderSettings,
  withSettings,
  normalizeSettings,
  DEFAULT_SETTINGS,
  filePathOf,
  assertTextFile,
  linkFile,
  sniffImage,
  checkImage,
  textOverlap,
  MAX_IMAGE,
} from "../shared/handoff.mjs";
import { lineDiff, SHORTCUTS, PAGE_HTML, SW_JS, MANIFEST, fillTemplate, zipStore } from "../server/page.mjs";
import { TEMPLATES } from "../server/templates.mjs";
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

// ---------- 할 일 나누기(분담) ----------
await t("분담: 할 일 줄 읽기·쓰기", () => {
  assert.deepEqual(parseTask("[ ] 제미나이: 자료 찾기"), { owner: "gemini", status: "open", text: "자료 찾기", result: "" });
  assert.deepEqual(parseTask("- [x] ChatGPT: 초안 → docs/a.md"), { owner: "gpt", status: "done", text: "초안", result: "docs/a.md" });
  assert.equal(parseTask("[-] grok: 반응 보기").status, "cancel");
  assert.equal(parseTask("담당 없는 일").owner, null);
  assert.equal(formatTask({ owner: "copilot", status: "done", text: "PR", result: "#3" }), "[x] copilot: PR → #3");
  const md = buildHandoff({ source: "claude", summary: "s", tasks: ["클로드: 설계", "[x] gpt: 초안 → ok"] });
  assert.match(md, /## 분담\n- \[ \] claude: 설계\n- \[x\] gpt: 초안 → ok\n/);
  assert.deepEqual(parseBlock(md).tasks, ["[ ] claude: 설계", "[x] gpt: 초안 → ok"]);
  const b = taskBoard(parseBlock(md));
  assert.equal(b.by.claude.open, 1);
  assert.equal(b.by.gpt.done, 1);
});

await t("분담: 웹에서 추가·고치기(같은 AI 여러 칸)", () => {
  let body = { summary: "s", tasks: [] };
  body = applyTaskOp(body, { op: "add", owner: "claude", text: "구조 잡기" });
  body = applyTaskOp(body, { op: "add", owner: "claude", text: "검토" });
  body = applyTaskOp(body, { op: "add", owner: "gemini", text: "자료" });
  assert.deepEqual(body.tasks, ["[ ] claude: 구조 잡기", "[ ] claude: 검토", "[ ] gemini: 자료"]);
  assert.throws(() => applyTaskOp(body, { op: "add", owner: "gpt", text: "검토" }), /이미/);
  assert.throws(() => applyTaskOp(body, { op: "add", owner: "bard", text: "x" }), /담당/);
  body = applyTaskOp(body, { op: "set", key: "검토", text: "최종 검토", owner: "gpt" });
  body = applyTaskOp(body, { op: "set", key: "자료", status: "done" });
  assert.deepEqual(body.tasks, ["[ ] claude: 구조 잡기", "[ ] gpt: 최종 검토", "[x] gemini: 자료"]);
  body = applyTaskOp(body, { op: "remove", key: "구조 잡기" });
  assert.equal(body.tasks.length, 2);
  assert.throws(() => applyTaskOp(body, { op: "set", key: "없는 일", status: "done" }), /찾지 못/);
});

await t("분담: 동시에 저장하면 합치고 남의 몫은 지킨다", () => {
  const base = { summary: "시작", tasks: ["[ ] claude: A", "[ ] gemini: B"] };
  const theirs = { summary: "시작", tasks: ["[ ] claude: A", "[x] gemini: B → 끝"] }; // 제미나이가 먼저 저장
  const ours = { summary: "시작", tasks: ["[x] claude: A → 됨", "[ ] gemini: B"] }; // 클로드는 옛 base에서 저장
  const m = mergeBodies(base, theirs, ours);
  assert.deepEqual(m.tasks, ["[x] claude: A → 됨", "[x] gemini: B → 끝"]);
  // 블록에 다른 AI의 열린 할 일이 빠졌으면 다시 넣는다
  const kept = keepOthersTasks({ tasks: ["[ ] gpt: C", "[ ] claude: D"] }, { source: "claude", tasks: [] });
  assert.deepEqual(kept.body.tasks, ["[ ] gpt: C"]);
  assert.equal(kept.kept, 1);
});

await t("웹 설정: 정리·글로 만들기·떼어내기", () => {
  const s = normalizeSettings({ checkpoint: "매단계", roles: { grok: "" }, extra: "한국어로" });
  assert.equal(s.roles.claude, DEFAULT_SETTINGS.roles.claude);
  assert.equal(s.roles.grok, "");
  const txt = renderSettings(s);
  assert.match(txt, /^## ai-sync 설정\n/);
  assert.match(txt, /ai-sync 설정: 체크포인트=매단계/);
  assert.match(txt, /쓰지 않음\(일을 주지 않는다\): grok/);
  assert.match(txt, /claude, gpt, gemini, copilot 중 하나/, "안 쓰는 AI는 담당 목록에서 빠진다");
  assert.match(txt, /한국어로/);
  assert.throws(() => normalizeSettings({ checkpoint: "가끔" }, { strict: true }), /체크포인트/);
  assert.throws(() => normalizeSettings({ extra: "ghp_" + "a".repeat(36) }, { strict: true }));
  // 가져온 글을 그대로 블록으로 돌려줘도 설정은 핸드오프에 섞이지 않는다
  const md = buildHandoff({ source: "gpt", summary: "s" });
  const back = parseBlock(withSettings(md, s));
  assert.equal(back.summary, "s");
  assert.ok(!JSON.stringify(back).includes("ai-sync 설정"));
});

function isBin(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).includes("\u0000");
  } catch {
    return true;
  }
}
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
      for (const a of input.fileChanges.additions) {
        const bytes = Buffer.from(a.contents, "base64");
        files.set(a.path, { content: bytes.toString("utf8"), bytes, binary: isBin(bytes) });
      }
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
      // 실제 GitHub처럼: 바이너리 파일은 text가 null, isBinary true
      return gqlRes({ data: { repository: { object: f ? (f.binary ? { text: null, isTruncated: false, isBinary: true } : { text: f.content, isTruncated: false, isBinary: false }) : null } } });
    }
    return gqlRes({ data: { repository: { ref: { target: { oid: head } } } } });
  }
  const path = decodeURIComponent(u.pathname.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, ""));
  if (method === "GET") {
    if (files.has(path)) {
      const f = files.get(path);
      const bytes = f.bytes || Buffer.from(f.content);
      const raw = (init.headers?.accept || "").includes("raw");
      if (raw) return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
      // 실제 GitHub처럼: 1MB가 넘으면 content를 주지 않고 encoding none
      if (bytes.length > 1_000_000) return res({ path, sha: "s", size: bytes.length, content: "", encoding: "none" });
      return res({ path, sha: "s", size: bytes.length, content: bytes.toString("base64"), encoding: "base64" });
    }
    const children = [...files.keys()].filter((k) => k.startsWith(path + "/"));
    if (!children.length) return res({ message: "Not Found" }, 404);
    const names = new Set(children.map((k) => k.slice(path.length + 1).split("/")[0]));
    return res(
      [...names].map((n) => ({
        path: `${path}/${n}`,
        type: files.has(`${path}/${n}`) ? "file" : "dir",
        size: (files.get(`${path}/${n}`)?.bytes || Buffer.from(files.get(`${path}/${n}`)?.content || "")).length,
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

await t("안 된 것 섹션: 만들기·읽기·다른 제목·합치기", () => {
  const md = buildHandoff({ source: "gpt", project: "f", summary: "s", decisions: ["A 씀"], failed: ["pip install torch → 용량 초과"], next_steps: ["n"] });
  assert.match(md, /## 결정\n- A 씀\n## 안 된 것\n- pip install torch → 용량 초과\n## 다음/);
  assert.deepEqual(parseBlock(md).failed, ["pip install torch → 용량 초과"]);
  for (const title of ["안된것", "실패한 것", "해 봤지만 안 된 것"])
    assert.deepEqual(parseBlock(`---\nsource: gemini\nbase: none\n---\n## 상태\nx\n## ${title}\n- B → 안 됨`).failed, ["B → 안 됨"], title);
  for (const title of ["버린 것", "DISCARDED", "Failed approaches"])
    assert.deepEqual(parseBlock(`---\nsource: grok\nbase: none\n---\n## 상태\nx\n## ${title}\n- C → 느림`).failed, ["C → 느림"], title);
  assert.match(buildHandoff({ source: "grok", summary: "s", discarded: ["D → 안 됨"] }), /## 안 된 것\n- D → 안 됨/, "discarded 필드도 같은 칸");
  const base = { failed: ["a → x"] };
  const m = mergeBodies(base, { failed: ["a → x", "b → y"] }, { failed: ["a → x", "c → z"] });
  assert.deepEqual(m.failed, ["a → x", "b → y", "c → z"], "양쪽에서 더한 실패 기록이 다 남는다");
});

await t("파일 저장: 경로·내용 검사·목록 줄", () => {
  assert.deepEqual(filePathOf("p", "src/app.py"), { path: "sync/files/p/src/app.py", rel: "files/p/src/app.py" });
  assert.equal(filePathOf("p", "sync/files/p/a.txt").rel, "files/p/a.txt", "자기 프로젝트 경로는 받아 준다");
  for (const bad of ["files/other/a.txt", "", "../x", "a/../../b", "x".repeat(121)])
    assert.throws(() => filePathOf("p", bad), (e) => e.status === 400, JSON.stringify(bad));
  assert.throws(() => assertTextFile(""), (e) => e.status === 400);
  assert.throws(() => assertTextFile("a".repeat(500001)), (e) => e.status === 413);
  assert.throws(() => assertTextFile("PK\u0003\u0004\u0000\u0000"), (e) => e.status === 415);
  assertTextFile("print('안녕')\n");
  const l1 = linkFile([], "files/p/a.py", "첫 버전");
  assert.deepEqual(l1, ["files/p/a.py: 첫 버전"]);
  assert.deepEqual(linkFile(["files/p/a.py: 옛 설명", "README.md: 설명"], "files/p/a.py", "새 설명"), ["files/p/a.py: 새 설명", "README.md: 설명"]);
  assert.equal(linkFile(l1, "files/p/a.py", "첫 버전"), l1, "같으면 그대로(커밋 안 함)");
  assert.deepEqual(linkFile([], "files/p/b.txt", ""), ["files/p/b.txt: 올린 파일"]);
});


// ---------- 그림 파일 ----------
const PNG1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3, 4, 0xff, 0xd9]).toString("base64");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([20, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(12, 7)]).toString("base64");
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(10, 1)]).toString("base64");
await t("그림: 종류 알아내기·검사", () => {
  assert.equal(sniffImage(Buffer.from(PNG1, "base64")), "image/png");
  assert.equal(sniffImage(Buffer.from(JPG, "base64")), "image/jpeg");
  assert.equal(sniffImage(Buffer.from(WEBP, "base64")), "image/webp");
  assert.equal(sniffImage(Buffer.from(GIF, "base64")), "image/gif");
  assert.equal(sniffImage(Buffer.from("<svg xmlns=")), null);
  assert.equal(sniffImage(Buffer.from("PK\u0003\u0004zipzip")), null);
  const ok = checkImage("cut1.png", "data:image/png;base64," + PNG1.slice(0, 40) + "\n" + PNG1.slice(40));
  assert.equal(ok.mime, "image/png");
  assert.equal(ok.size, Buffer.from(PNG1, "base64").length);
  assert.equal(checkImage("a.jpeg", JPG).mime, "image/jpeg");
  assert.equal(checkImage("a.JPG", JPG).mime, "image/jpeg");
  assert.throws(() => checkImage("cut1.png", JPG), (e) => e.status === 415 && /JPG.*\.jpg/.test(e.message), "이름과 종류가 다르면 맞는 확장자를 알려 준다");
  assert.throws(() => checkImage("cut1", PNG1), (e) => e.status === 415);
  assert.throws(() => checkImage("a.svg", PNG1), (e) => e.status === 415);
  assert.throws(() => checkImage("a.png", Buffer.from("hello world!").toString("base64")), (e) => e.status === 415);
  assert.throws(() => checkImage("a.png", "!!!notbase64"), (e) => e.status === 400);
  assert.throws(() => checkImage("a.png", ""), (e) => e.status === 400);
  const big = Buffer.alloc(MAX_IMAGE + 1);
  Buffer.from(PNG1, "base64").copy(big);
  assert.throws(() => checkImage("a.png", big.toString("base64")), (e) => e.status === 413);
});

await t("분담: 남의 할 일을 고쳐 쓰면 옛 줄은 빠지고, 그냥 빠뜨리면 되살린다", () => {
  const old = "[ ] copilot: 5컷을 넘겨 보는 웹툰 HTML 한 파일로 만들기 (files/webtoon-relay/cut1~5.png 그림 위에 말풍선·효과음), files/에 저장";
  const nu = "[ ] copilot: 5컷을 넘겨 보는 웹툰 HTML 한 파일로 만들기 (files/webtoon-relay/cut1~5.png 그림 위에 말풍선·효과음, 그림 없으면 이모지·CSS 장면), files/에 저장";
  const cur = { tasks: ["[x] gemini: 2컷", old] };
  // 실제로 겪은 일: claude가 copilot 줄을 고쳐 쓰면 두 줄이 남았다
  let r = keepOthersTasks(cur, { source: "claude", tasks: ["[x] gemini: 2컷", nu] });
  assert.deepEqual(r.body.tasks, ["[x] gemini: 2컷", nu]);
  assert.equal(r.kept, 0);
  assert.equal(r.replaced, 1);
  // 덧붙이기만 한 고쳐 쓰기, 완료 표시와 함께 고쳐 쓰기도 같은 할 일
  r = keepOthersTasks({ tasks: ["[ ] gpt: HTML 페이지 만들기"] }, { source: "claude", tasks: ["[x] gpt: 그림 위에 HTML 페이지 만들기 → files/p/a.html"] });
  assert.equal(r.body.tasks.length, 1);
  // 그냥 빠뜨림 → 되살림(예전 그대로)
  r = keepOthersTasks(cur, { source: "claude", tasks: ["[x] gemini: 2컷"] });
  assert.deepEqual(r.body.tasks, ["[x] gemini: 2컷", old]);
  assert.equal(r.kept, 1);
  // 같은 담당의 전혀 다른 새 할 일은 고쳐 쓰기가 아니다 → 옛 줄도 남긴다
  r = keepOthersTasks(cur, { source: "claude", tasks: ["[x] gemini: 2컷", "[ ] copilot: README 영어로 번역"] });
  assert.equal(r.body.tasks.length, 3);
  assert.equal(r.replaced, 0);
  // 담당이 다른 새 줄은 짝이 아니다
  r = keepOthersTasks(cur, { source: "claude", tasks: ["[x] gemini: 2컷", nu.replace("copilot", "gpt")] });
  assert.equal(r.body.tasks.length, 3);
  // 이미 최신본에 있던 줄(다른 AI가 쓴 줄)은 짝으로 쓰지 않는다: 남이 쓴 비슷한 줄 때문에 지워지지 않게
  r = keepOthersTasks({ tasks: [old, "[ ] copilot: 웹툰 HTML 한 파일로 만들기 검토"] }, { source: "claude", tasks: ["[ ] copilot: 웹툰 HTML 한 파일로 만들기 검토"] });
  assert.equal(r.body.tasks.length, 2);
  // 옛 줄 둘 중 하나만 고쳐 썼으면 하나만 바뀐다(새 줄 하나는 옛 줄 하나만)
  r = keepOthersTasks({ tasks: ["[ ] grok: 4컷 밈 찾기", "[ ] grok: 4컷 밈 찾기 2차"] }, { source: "gpt", tasks: ["[ ] grok: 4컷 밈 찾기 (요즘 것)"] });
  assert.equal(r.body.tasks.length, 2);
  assert.equal(r.replaced, 1);
  assert.ok(textOverlap("HTML 페이지 만들기", "README 번역") < 0.5);
});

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
    const none = (await call("GET", "/latest?project=p1")).data;
    assert.equal(none.found, false);
    assert.match(none.settings, /^## ai-sync 설정\nai-sync 설정: 체크포인트=큰단계$|^## ai-sync 설정\n[\s\S]*ai-sync 설정: 체크포인트=큰단계/, "없을 때도 웹 설정은 준다");
    assert.match((await call("GET", "/latest?project=p1&format=md")).data, /^NONE\n\n## ai-sync 설정\n/);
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
    // 같은 대화의 체크포인트: 붙여넣기 AI는 새 updated를 모르니 처음 base를 다시 쓴다. 같은 AI가 그 base로 바로 앞에 저장했으면 받아 준다.
    const cp2 = good.replace("붙여넣기", "체크포인트 2");
    const latest1 = (await call("GET", "/latest?project=p1&format=md")).data;
    assert.match(latest1, new RegExp(`^prev: ${parseUpdated(cur)}$`, "m"), "저장본에 바탕(prev)이 남는다");
    const r2 = await call("POST", "/paste", cp2, "k", true);
    assert.equal(r2.status, 200, JSON.stringify(r2.data));
    assert.match((await call("GET", "/latest?project=p1&format=md")).data, /체크포인트 2/);
    // 다른 AI가 같은 base로 저장하면 이제 409 대신 이력의 base 버전으로 3방향 합치기
    const other = await call("POST", "/paste", good.replace("source: gemini", "source: gpt").replace("붙여넣기", "GPT 작업"), "k", true);
    assert.equal(other.status, 200, JSON.stringify(other.data));
    assert.equal(other.data.merged, true);
    const mergedMd = (await call("GET", "/latest?project=p1&format=md")).data;
    assert.match(mergedMd, /^source: gpt$/m);
    assert.match(mergedMd, /체크포인트 2/, "앞 사람이 바꾼 것 유지");
    assert.match(mergedMd, /GPT 작업/, "내가 바꾼 것 얹힘");
    assert.match(commits[commits.length - 1].headline, /자동 합침/);
    // base가 이력에 없거나(지어낸 시각) none인데 이미 있으면 여전히 409
    assert.equal((await call("POST", "/paste", good.replace(/base: .+/, "base: 2020-01-01T00:00:00.000Z"), "k", true)).status, 409);
    const viaTool = await call("POST", "/handoff", { source: "gemini", project: "p1", summary: "도구로", base_updated: parseUpdated(cur) });
    assert.equal(viaTool.status, 200, JSON.stringify(viaTool.data));
    assert.equal(viaTool.data.merged, true);
    assert.equal((await call("POST", "/handoff", { source: "web", project: "p1", summary: "x", base_updated: "none" })).status, 400, "web은 웹 페이지 분담 전용");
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

  await t(`Worker(${label}): 홈 화면 앱(PWA) 파일과 바로가기`, async () => {
    const page = await (await fetch(W + "/?project=p1")).text();
    assert.match(page, /<link rel="manifest" href="\/manifest.webmanifest">/);
    assert.match(page, /<link rel="apple-touch-icon" href="\/apple-touch-icon.png">/);
    assert.match(page, /serviceWorker\.register\("\/sw\.js"\)/);
    for (const s of SHORTCUTS) assert.ok(page.includes(`href="${s.url}"`), s.name);
    assert.deepEqual(SHORTCUTS.map((s) => s.name), ["Claude", "ChatGPT", "Copilot", "Gemini", "Grok"]);
    // 페이지 스크립트가 문법 오류 없이 읽힌다(String.raw 안의 글이 깨지지 않았는지)
    const script = /<script>([\s\S]*)<\/script>/.exec(page)[1];
    assert.doesNotThrow(() => new vm.Script(script));
    assert.ok(!/\$\{/.test(page), "치환 안 된 자리 표시가 없다");
    const man = await fetch(W + "/manifest.webmanifest");
    assert.match(man.headers.get("content-type"), /manifest\+json/);
    const mj = await man.json();
    assert.equal(mj.display, "standalone");
    assert.equal(mj.start_url, "/");
    for (const ic of mj.icons) {
      const r = await fetch(W + ic.src);
      assert.equal(r.status, 200, ic.src);
      assert.equal(r.headers.get("content-type"), "image/png");
      const b = new Uint8Array(await r.arrayBuffer());
      assert.deepEqual([...b.slice(1, 4)], [80, 78, 71], "PNG");
    }
    assert.equal((await fetch(W + "/apple-touch-icon.png")).status, 200);
    const sw = await fetch(W + "/sw.js");
    assert.match(sw.headers.get("content-type"), /javascript/);
    const swText = await sw.text();
    assert.doesNotThrow(() => new vm.Script(swText));
    assert.ok(!/latest|history|item|authorization/.test(swText), "API 응답은 저장하지 않는다");
    // 셋 다 고정된 글이라 서버 설정(키·레포)이 들어가지 않는다
    assert.equal(page, PAGE_HTML);
    assert.equal(swText, SW_JS);
    assert.deepEqual(mj, JSON.parse(MANIFEST));
  });

  await t(`Worker(${label}): 저장하면 불러오는 곳 링크`, async () => {
    const cur = parseUpdated((await call("GET", "/latest?project=p1&format=md")).data);
    const blk = `---\nsource: gpt\nproject: p1\nbase: ${cur}\n---\n## 상태\n링크 확인\n`;
    const r = await call("POST", "/paste", blk, "k", true);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.page, `${W}/?project=p1`);
    const h = await call("POST", "/handoff", { source: "gpt", project: "새 프로젝트", summary: "x", base_updated: "none" });
    assert.equal(h.data.page, `${W}/?project=${encodeURIComponent("새-프로젝트")}`);
    assert.equal(pageUrl("https://a.b/", "x y"), "https://a.b/?project=x-y");
  });

  await t(`Worker(${label}): 이전 버전 보기와 되돌리기`, async () => {
    await new Promise((r) => setTimeout(r, 5));
    const h = await call("GET", "/history?project=p1", null, "r");
    assert.equal(h.status, 200, JSON.stringify(h.data));
    const items = h.data.items;
    assert.ok(items.length >= 3);
    assert.ok(items.every((x, i) => i === 0 || items[i - 1].time >= x.time), "새것부터");
    assert.equal(items[0].current, true, "가장 새 이력이 지금 최신본");
    assert.ok(items.slice(1).every((x) => !x.current));
    const cur = h.data.updated;
    assert.equal(cur, parseUpdated((await call("GET", "/latest?project=p1&format=md")).data));
    assert.equal(items[0].time, cur, "이력 파일 시각 = updated");
    const old = items[items.length - 1];
    const oldMd = (await call("GET", "/item?path=" + encodeURIComponent(old.path), null, "r")).data.content;
    const oldSummary = /## 상태\n([^\n]+)/.exec(oldMd)[1];
    // 읽기 키로는 못 되돌린다
    assert.equal((await call("POST", "/restore", { project: "p1", path: old.path, base_updated: cur }, "r")).status, 403);
    // 다른 프로젝트의 파일, 이상한 경로, base 없음은 거절
    assert.equal((await call("POST", "/restore", { project: "p2", path: old.path, base_updated: cur })).status, 400);
    assert.equal((await call("POST", "/restore", { project: "p1", path: "handoff/p1.md", base_updated: cur })).status, 400);
    assert.equal((await call("POST", "/restore", { project: "p1", path: "log/p1/../../x.md", base_updated: cur })).status, 400);
    assert.equal((await call("POST", "/restore", { project: "p1", path: old.path })).status, 428);
    // 그 사이 새 저장이 있었으면(오래된 base) 409
    assert.equal((await call("POST", "/restore", { project: "p1", path: old.path, base_updated: old.time })).status, 409);
    const before = commits.length;
    const r = await call("POST", "/restore", { project: "p1", path: old.path, base_updated: cur });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.page, `${W}/?project=p1`);
    assert.equal(commits.length, before + 1, "커밋 하나");
    assert.match(commits[commits.length - 1].headline, /^sync: restore /);
    const now = (await call("GET", "/latest?project=p1&format=md")).data;
    assert.ok(now.includes(`## 상태\n${oldSummary}`), "예전 내용이 최신본으로");
    assert.match(now, new RegExp(`되돌림: ${parseUpdated(oldMd)} 버전`));
    assert.match(now, new RegExp(`^prev: ${cur}$`, "m"));
    const h2 = await call("GET", "/history?project=p1");
    assert.equal(h2.data.items.length, items.length + 1, "이력은 지우지 않고 하나 늘어남");
    assert.equal(h2.data.items[0].current, true);
    assert.deepEqual((await call("GET", "/history?project=없음")).data.items, []);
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
    assert.match(push.result.content[0].text, new RegExp(`\\n불러오는 곳: ${W}/\\?project=p1$`), "저장 뒤 대화창에 보여 줄 링크(키 없음)");
    const again = await (await rpc("tools/call", { name: "sync_push", arguments: { project: "p1", base_updated: u, summary: "x" } })).json();
    assert.match(again.result.content[0].text, /^OK updated=/, "같은 base로 또 저장하면 합쳐서 저장");
    assert.match(again.result.content[0].text, /자동으로 합침/);
    const stale = await (await rpc("tools/call", { name: "sync_push", arguments: { project: "p1", base_updated: "none", summary: "x" } })).json();
    assert.equal(stale.result.isError, true);
    assert.match(stale.result.content[0].text, /409/);
    assert.match(pull.result.content[0].text, /\n## ai-sync 설정\n[\s\S]*체크포인트=큰단계/, "가져올 때 웹 설정이 붙는다");
    // Grok도 같은 커넥터 주소를 쓰고 source만 grok으로 보낸다
    const pushTool = tools.result.tools.find((x) => x.name === "sync_push");
    assert.deepEqual(pushTool.inputSchema.properties.source.enum, SOURCES);
    const u2 = /updated=(\S+)/.exec(again.result.content[0].text)[1];
    const g = await (await rpc("tools/call", { name: "sync_push", arguments: { source: "grok", project: "p1", base_updated: u2, summary: "그록" } })).json();
    assert.match(g.result.content[0].text, /^OK updated=/, JSON.stringify(g));
    const latest = await (await rpc("tools/call", { name: "sync_pull", arguments: { project: "p1" } })).json();
    assert.match(latest.result.content[0].text, /^source: grok$/m);
  });

  await t(`Worker(${label}): 웹 설정은 웹에서만 바꾸고, 가져올 때 붙는다`, async () => {
    const g = await call("GET", "/settings", null, "r");
    assert.equal(g.status, 200);
    assert.equal(g.data.settings.checkpoint, "큰단계");
    assert.match(g.data.preview, /^## ai-sync 설정/);
    const body = { settings: { checkpoint: "매단계", roles: { ...DEFAULT_SETTINGS.roles, grok: "" }, extra: "답은 짧게" } };
    assert.equal((await call("PUT", "/settings", body, "r")).status, 403, "읽기 키로는 못 바꾼다");
    assert.equal((await call("PUT", "/settings", { settings: { checkpoint: "가끔" } })).status, 400);
    const p = await call("PUT", "/settings", body);
    assert.equal(p.status, 200, JSON.stringify(p.data));
    assert.match(p.data.preview, /체크포인트=매단계/);
    assert.match(commits[commits.length - 1].headline, /settings/);
    const md = (await call("GET", "/latest?project=p1&format=md", null, "r")).data;
    assert.match(md, /\n## ai-sync 설정\n[\s\S]*체크포인트=매단계[\s\S]*답은 짧게/);
    assert.equal((md.match(/## ai-sync 설정/g) || []).length, 1);
    assert.match((await call("GET", "/export", null, "r")).data, /체크포인트=매단계/);
    // AI 쪽 도구로는 설정 파일을 못 건드린다(지침 바꿔치기 방지)
    assert.equal((await call("PUT", "/item", { path: "settings.json", content: "{}", overwrite: true })).status, 403);
    const rpc = async (name, args) => (await (await fetch(W + "/mcp/m", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result;
    assert.equal((await rpc("sync_put", { path: "settings.json", content: "{}", overwrite: true })).isError, true);
    assert.match((await rpc("sync_pull", { project: "p1" })).content[0].text, /체크포인트=매단계/);
    assert.match((await rpc("sync_pull", { project: "없는곳" })).content[0].text, /^NONE\n\n## ai-sync 설정/);
    // 블록에 설정이 딸려 와도 핸드오프에는 안 들어간다
    const cur = parseUpdated(md);
    const blk = `---\nsource: gpt\nproject: p1\nbase: ${cur}\n---\n## 상태\n설정 딸림\n\n${renderSettings({})}`;
    assert.equal((await call("POST", "/paste", blk, "k", true)).status, 200);
    assert.ok(!files.get("sync/handoff/p1.md").content.includes("ai-sync 설정"));
    await call("PUT", "/settings", { settings: DEFAULT_SETTINGS });
  });

  await t(`Worker(${label}): 웹 분담 보드(/tasks, /task)`, async () => {
    const empty = await call("GET", "/tasks?project=bd", null, "r");
    assert.deepEqual(empty.data.tasks, []);
    assert.equal((await call("POST", "/task", { project: "bd", op: "add", owner: "claude", text: "설계" }, "r")).status, 403);
    const a = await call("POST", "/task", { project: "bd", op: "add", owner: "claude", text: "설계" });
    assert.equal(a.status, 200, JSON.stringify(a.data));
    await call("POST", "/task", { project: "bd", op: "add", owner: "claude", text: "검토" });
    await call("POST", "/task", { project: "bd", op: "add", owner: "copilot", text: "코드" });
    const done = await call("POST", "/task", { project: "bd", op: "set", key: "설계", status: "done" });
    assert.equal(done.data.by.claude.open, 1);
    assert.equal(done.data.by.claude.done, 1);
    assert.equal(done.data.by.copilot.open, 1);
    const md = (await call("GET", "/latest?project=bd&format=md")).data;
    assert.match(md, /^source: web$/m);
    assert.match(md, /## 분담\n- \[x\] claude: 설계\n- \[ \] claude: 검토\n- \[ \] copilot: 코드\n/);
    // AI가 자기 몫만 적은 블록을 저장해도 남의 열린 몫은 남는다
    const blk = `---\nsource: claude\nproject: bd\nbase: ${parseUpdated(md)}\n---\n## 상태\n검토 끝\n## 분담\n- [x] claude: 설계\n- [x] claude: 검토 → 문제 없음\n`;
    const r = await call("POST", "/paste", blk, "k", true);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.kept, 1);
    const after = await call("GET", "/tasks?project=bd");
    assert.deepEqual(after.data.tasks.map((x) => [x.owner, x.status]), [["claude", "done"], ["claude", "done"], ["copilot", "open"]]);
    assert.equal((await call("POST", "/task", { project: "bd", op: "set", key: "없음", status: "done" })).status, 404);
  });

  await t(`Worker(${label}): 파일 올리기(/file)는 파일과 핸드오프 목록을 커밋 하나로`, async () => {
    // 핸드오프가 없으면 파일만
    const solo = await call("POST", "/file", { project: "fx", name: "a.py", content: "print(1)\n" });
    assert.equal(solo.status, 200, JSON.stringify(solo.data));
    assert.equal(solo.data.linked, false);
    assert.equal(solo.data.rel, "files/fx/a.py");
    assert.equal(solo.data.page, `${W}/?project=fx`);
    assert.equal(files.get("sync/files/fx/a.py").content, "print(1)\n");
    // 핸드오프가 있으면 `파일` 목록에도 넣는다(한 커밋, 이력 로그 포함)
    const h = await call("POST", "/handoff", { source: "gpt", project: "fx", summary: "파일 시험", files: ["README.md: 설명"], base_updated: "none" });
    assert.equal(h.status, 200);
    const n = commits.length;
    const r = await call("POST", "/file", { project: "fx", name: "src/b.rs", content: "fn main() {}\n", note: "진입점", from: "gemini" });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.linked, true);
    assert.equal(commits.length, n + 1);
    assert.equal(commits[n].paths.length, 3, "파일 + 최신본 + 이력");
    const latest = (await call("GET", "/latest?project=fx&format=md&raw=1")).data;
    assert.match(latest, /## 파일\n- README\.md: 설명\n- files\/fx\/src\/b\.rs: 진입점/);
    assert.match(latest, /^source: web$/m);
    // 예전 base로 저장해도 3방향 합치기로 파일 줄이 남는다
    const old = await call("POST", "/handoff", { source: "gpt", project: "fx", summary: "이어서", files: ["README.md: 설명"], base_updated: h.data.updated });
    assert.equal(old.status, 200, JSON.stringify(old.data));
    assert.match((await call("GET", "/latest?project=fx&format=md&raw=1")).data, /files\/fx\/src\/b\.rs: 진입점/);
    // 같은 이름은 409, overwrite면 덮어쓰기(목록 줄은 하나)
    assert.equal((await call("POST", "/file", { project: "fx", name: "src/b.rs", content: "x\n" })).status, 409);
    const ow = await call("POST", "/file", { project: "fx", name: "src/b.rs", content: "fn main() { 2 }\n", note: "진입점 2", overwrite: true });
    assert.equal(ow.status, 200, JSON.stringify(ow.data));
    assert.equal(files.get("sync/files/fx/src/b.rs").content, "fn main() { 2 }\n");
    assert.equal((await call("GET", "/latest?project=fx&format=md&raw=1")).data.match(/files\/fx\/src\/b\.rs/g).length, 1);
    // 막는 것들
    assert.equal((await call("POST", "/file", { project: "fx", name: "k.txt", content: "ghp_" + "a".repeat(36) })).status, 422);
    assert.equal((await call("POST", "/file", { project: "fx", name: "k.txt", content: "ok", note: "ghp_" + "b".repeat(36) })).status, 422);
    assert.equal((await call("POST", "/file", { project: "fx", name: "bin", content: "\u0000\u0001" })).status, 415);
    assert.equal((await call("POST", "/file", { project: "fx", name: "big.txt", content: "a".repeat(500001) })).status, 413);
    assert.equal((await call("POST", "/file", { project: "fx", name: "files/other/x.txt", content: "x" })).status, 400);
    assert.equal((await call("POST", "/file", { project: "fx", name: "../x", content: "x" })).status, 400);
    assert.equal((await call("POST", "/file", { project: "fx", name: "r.txt", content: "x" }, "r")).status, 403);
    assert.ok(!files.has("sync/files/fx/k.txt") && !files.has("sync/files/fx/r.txt"));
  });


  await t(`Worker(${label}): 그림 올리기·보기(/file base64, /item, /raw, 커넥터)`, async () => {
    const h = await call("POST", "/handoff", { source: "gpt", project: "img", summary: "웹툰", files: ["files/img/cut2.png (저장 전)"], base_updated: "none" });
    assert.equal(h.status, 200);
    const n = commits.length;
    const r = await call("POST", "/file", { project: "img", name: "cut2.png", content: PNG1, encoding: "base64", note: "2컷 그림" });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.image, true);
    assert.equal(r.data.mime, "image/png");
    assert.equal(commits.length, n + 1, "그림 + 핸드오프 목록이 커밋 하나");
    assert.deepEqual(files.get("sync/files/img/cut2.png").bytes, Buffer.from(PNG1, "base64"), "바이트 그대로 저장");
    const md = (await call("GET", "/latest?project=img&format=md&raw=1")).data;
    assert.match(md, /## 파일\n- files\/img\/cut2\.png: 2컷 그림\n/, "'(저장 전)' 줄이 경로 줄로 바뀐다");
    assert.equal(md.match(/cut2\.png/g).length, 1);
    // 설명 없이 올리면 그림이라는 것과 크기
    const g = await call("POST", "/file", { project: "img", name: "pose.webp", content: WEBP, encoding: "base64" });
    assert.equal(g.status, 200, JSON.stringify(g.data));
    assert.match(g.data.note, /웹에서 올린 그림 WEBP 1KB/);
    // 이미 있는 그림: 409, overwrite면 덮어쓰기(바이너리 파일이 있어도 존재 확인이 깨지지 않는다)
    assert.equal((await call("POST", "/file", { project: "img", name: "cut2.png", content: PNG1, encoding: "base64" })).status, 409);
    const ow = await call("POST", "/file", { project: "img", name: "cut2.png", content: PNG1, encoding: "base64", overwrite: true });
    assert.equal(ow.status, 200, JSON.stringify(ow.data));
    assert.equal(ow.data.created, false);
    // 막는 것: 이름과 종류가 다름, 글을 그림 이름으로, 깨진 base64, 읽기 키
    assert.equal((await call("POST", "/file", { project: "img", name: "cut3.png", content: JPG, encoding: "base64" })).status, 415);
    assert.equal((await call("POST", "/file", { project: "img", name: "cut3.png", content: "글입니다" })).status, 415);
    assert.equal((await call("POST", "/file", { project: "img", name: "cut3.png", content: "%%%", encoding: "base64" })).status, 400);
    assert.equal((await call("POST", "/file", { project: "img", name: "cut3.png", content: PNG1, encoding: "zip" })).status, 400);
    assert.equal((await call("POST", "/file", { project: "img", name: "cut3.png", content: PNG1, encoding: "base64" }, "r")).status, 403);
    assert.ok(!files.has("sync/files/img/cut3.png"));
    // 그림에는 비밀 검사를 하지 않는다(바이트 안의 우연한 글자로 막히지 않게)
    const tok = Buffer.concat([Buffer.from(PNG1, "base64"), Buffer.from("ghp_" + "a".repeat(36))]).toString("base64");
    assert.equal((await call("POST", "/file", { project: "img", name: "odd.png", content: tok, encoding: "base64", note: "x" })).status, 200);
    // /item: 깨진 글자 대신 안내, 키 없는 /raw 경로
    const it = await call("GET", "/item?path=" + encodeURIComponent("files/img/cut2.png"), null, "r");
    assert.equal(it.status, 200);
    assert.equal(it.data.binary, true);
    assert.equal(it.data.content, null);
    assert.equal(it.data.mime, "image/png");
    assert.match(it.data.note, /그림 파일/);
    assert.equal(it.data.raw, "/raw?path=" + encodeURIComponent("sync/files/img/cut2.png"));
    // /raw: 읽기 키로 바이트 그대로, 키 없으면 401, 그림 아닌 이름은 415
    assert.equal((await call("GET", it.data.raw, null, "bad")).status, 401);
    const raw = await fetch(W + it.data.raw, { headers: { authorization: "Bearer r" } });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-type"), "image/png");
    assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), Buffer.from(PNG1, "base64"));
    assert.equal((await call("GET", "/raw?path=files/fx/a.py", null, "r")).status, 415);
    assert.equal((await call("GET", "/raw?path=files/img/none.png", null, "r")).status, 404);
    // 큰 글 파일(1MB 넘음)도 /item으로 제대로 읽힌다(GitHub가 내용을 따로 주는 경우)
    const longKo = "가나다라마바사".repeat(60000);
    assert.equal((await call("POST", "/file", { project: "img", name: "long.md", content: longKo })).status, 200);
    assert.equal((await call("GET", "/item?path=files/img/long.md")).data.content, longKo);
    // 커넥터: sync_get은 짧은 안내, as_image면 그림, sync_put은 그림 이름을 막는다
    const rpc = (method, params) => fetch(W + "/mcp/m", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
    const tools = (await rpc("tools/list", {})).result.tools;
    assert.equal(tools.find((x) => x.name === "sync_get").inputSchema.properties.as_image.type, "boolean");
    const note = await rpc("tools/call", { name: "sync_get", arguments: { path: "files/img/cut2.png" } });
    assert.equal(note.result.content.length, 1);
    assert.match(note.result.content[0].text, /^그림 파일\(image\/png, 1KB\): files\/img\/cut2\.png/);
    const pic = await rpc("tools/call", { name: "sync_get", arguments: { path: "files/img/cut2.png", as_image: true } });
    assert.equal(pic.result.content[1].type, "image");
    assert.equal(pic.result.content[1].mimeType, "image/png");
    assert.equal(pic.result.content[1].data, PNG1);
    const put = await rpc("tools/call", { name: "sync_put", arguments: { path: "files/img/x.png", content: "a" } });
    assert.equal(put.result.isError, true);
    assert.equal((await call("PUT", "/item", { path: "files/img/x.png", content: "a" })).status, 415);
    // 글 파일 sync_get은 그대로
    assert.equal((await rpc("tools/call", { name: "sync_get", arguments: { path: "files/fx/a.py" } })).result.content[0].text, "print(1)\n");
  });

  await t(`Worker(${label}): 남의 할 일 고쳐 쓰기는 두 줄로 남지 않는다`, async () => {
    const a = await call("POST", "/handoff", { source: "gpt", project: "rw", summary: "s", tasks: ["[ ] copilot: HTML 페이지 만들기", "[ ] gemini: 자료 찾기"], base_updated: "none" });
    const b = await call("POST", "/handoff", { source: "claude", project: "rw", summary: "s", tasks: ["[ ] copilot: 그림 위에 HTML 페이지 만들기"], base_updated: a.data.updated });
    assert.equal(b.status, 200, JSON.stringify(b.data));
    assert.equal(b.data.replaced, 1);
    assert.equal(b.data.kept, 1, "그냥 빠진 gemini 줄은 되살린다");
    const tasks = (await call("GET", "/tasks?project=rw")).data.tasks.map((x) => x.text);
    assert.deepEqual(tasks, ["그림 위에 HTML 페이지 만들기", "자료 찾기"]);
    // 커넥터 응답에 한 줄 안내
    const rpc = (method, params) => fetch(W + "/mcp/m", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
    const r = await rpc("tools/call", { name: "sync_push", arguments: { project: "rw", base_updated: b.data.updated, summary: "s", tasks: ["[ ] copilot: 그림 위에 HTML 페이지 한 파일로 만들기", "[ ] gemini: 자료 찾기"] } });
    assert.match(r.result.content[0].text, /고쳐 쓴 것으로 보고 옛 줄을 뺌/);
    assert.equal((await call("GET", "/tasks?project=rw")).data.tasks.length, 2);
  });

  await t(`Worker(${label}): 커넥터 sync_push에 안 된 것(failed)`, async () => {
    const rpc = (method, params) => fetch(W + "/mcp/m", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());
    const tools = await rpc("tools/list", {});
    const push = tools.result.tools.find((x) => x.name === "sync_push");
    assert.equal(push.inputSchema.properties.failed.type, "array");
    assert.match(push.inputSchema.properties.failed.description, /시도/);
    const u = parseUpdated((await rpc("tools/call", { name: "sync_pull", arguments: { project: "fx" } })).result.content[0].text);
    const r = await rpc("tools/call", { name: "sync_push", arguments: { project: "fx", base_updated: u, summary: "s", failed: ["wasm 빌드 → 메모리 부족"] } });
    assert.match(r.result.content[0].text, /^OK/);
    assert.match((await call("GET", "/latest?project=fx&format=md&raw=1")).data, /## 안 된 것\n- wasm 빌드 → 메모리 부족/);
  });

  await t(`Worker(${label}): 지침 만들기 원본(키 없음)`, async () => {
    const r = await call("GET", "/templates", null, "r");
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.templates.map((x) => x.id), ["chatgpt", "claude", "gemini", "copilot", "grok", "gpt-actions"]);
    const all = JSON.stringify(r.data);
    for (const k of ["SYNC_API_KEY=", env.GITHUB_TOKEN + "\"", "me/sync", "ai-sync.test"]) assert.ok(!all.includes(k), k);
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
  assert.match(push.out, new RegExp(`불러오는 곳: ${W}/\\?project=p1`));
  assert.equal((await cli(["push", "p1", "--source", "claude", "--base", "none"], cfg, '{"summary":"x"}')).code, 409);
  assert.match(p.out, /\n## ai-sync 설정\n/, "pull에 웹 설정이 붙는다");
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
for (const f of ["block.js", "sites.js", "guard.js"]) vm.runInContext(readFileSync(new URL(f, extDir), "utf8"), extCtx);
const { AiSyncBlock, AiSyncSites, AiSyncGuard: G } = extCtx;

await t("확장: manifest와 파일", () => {
  const m = JSON.parse(readFileSync(new URL("manifest.json", extDir), "utf8"));
  assert.equal(m.manifest_version, 3);
  assert.equal(m.host_permissions, undefined, "고정 호스트 권한 없음(Worker 주소는 실행 중에 하나만 요청)");
  assert.deepEqual(m.permissions.sort(), ["activeTab", "scripting", "storage"]);
  const refs = [m.background.service_worker, m.options_page, m.action.default_popup, ...m.content_scripts.flatMap((c) => c.js), ...Object.values(m.icons)];
  for (const f of refs) assert.ok(existsSync(new URL(f, extDir)), f);
  for (const f of ["popup.js", "options.js", "api.js"]) assert.ok(existsSync(new URL(f, extDir)), f);
  assert.deepEqual(m.content_scripts[0].js, ["block.js", "sites.js", "guard.js", "content.js"]);
  assert.ok(m.content_scripts[0].matches.includes("https://claude.ai/*"));
  assert.ok([...m.description].length <= 132, "크롬 설명은 132자까지");
  const bg = readFileSync(new URL("background.js", extDir), "utf8");
  assert.match(bg, /CONTENT_FILES = \["block.js", "sites.js", "guard.js", "content.js"\]/, "팝업·단축키로 넣는 파일도 같다");
  const opt = readFileSync(new URL("options.html", extDir), "utf8");
  assert.ok(opt.indexOf('src="guard.js"') < opt.indexOf('src="options.js"'), "설정 화면은 guard.js를 먼저 읽는다");
  for (const id of ["checkpoint", "warnPct", "limitPct", "detectLimitText", "limitAction", "autoSave", "nextOrder", "limits", "saveAuto"]) assert.match(opt, new RegExp(`id="${id}"`), id);
});

await t("자동 핸드오프: 설정 정리", () => {
  const d = G.normalizeSettings(undefined);
  assert.equal(d.autoSave, false, "기본은 저장 전에 묻기");
  assert.equal(d.limitAction, "save");
  assert.equal(d.checkpoint, "");
  assert.equal(d.nextOrder, "claude, chatgpt, gemini, grok, copilot");
  const s = G.normalizeSettings({ warnPct: 95, limitPct: 50, limitAction: "explode", checkpoint: "매단계", autoSave: "yes", limits: { chatgpt: "128000", gemini: -5 } });
  assert.equal(s.warnPct, 95);
  assert.equal(s.limitPct, 95, "한도 지점은 경고 지점보다 앞설 수 없다");
  assert.equal(s.limitAction, "save");
  assert.equal(s.checkpoint, "매단계");
  assert.equal(s.autoSave, false, "true일 때만 자동 저장");
  assert.equal(s.limits.chatgpt, 128000);
  assert.equal(s.limits.gemini, G.DEFAULTS.limits.gemini, "이상한 값은 기본값");
  assert.equal(G.settingLine(s), "ai-sync 설정: 체크포인트=매단계");
  assert.equal(G.settingLine(d), "");
  assert.match(ext.insertTextFor({ none: false, text: "---\nsource: gpt\n" }, G.settingLine(s)), /^싱크 가져와\nai-sync 설정: 체크포인트=매단계\n\n---/);
});

await t("자동 핸드오프: 다음 AI 순서", () => {
  assert.deepEqual([...G.parseOrder("지피티 > 제미나이, claude")], ["chatgpt", "gemini", "claude", "grok", "copilot"]);
  assert.equal(G.nextAi("chatgpt", "chatgpt, gemini").id, "gemini", "지금 AI는 건너뛴다");
  assert.equal(G.nextAi("gemini", "").id, "claude");
  assert.equal(G.nextAi("claude", "").id, "chatgpt");
  assert.equal(G.nextAi("grok-x", "grok, copilot").id, "copilot", "X 안의 Grok도 Grok으로 본다");
  for (const a of G.AIS) assert.ok(a.newChat.startsWith("https://"), a.id);
});

await t("자동 핸드오프: 토큰 어림과 단계", () => {
  // 이 레포의 긴 핸드오프는 o200k로 1,620토큰이었다(docs 토큰 측정). 어림이 ±15% 안이어야 한다.
  const md = buildHandoff(JSON.parse(readFileSync(new URL("./long-example.json", import.meta.url), "utf8")), new Date("2026-12-15T09:00:00Z"));
  const est = G.estimateTokens(md);
  assert.ok(Math.abs(est - 1620) / 1620 < 0.15, `어림 ${est}`);
  assert.equal(G.estimateTokens(""), 0);
  assert.equal(G.estimateTokens("가나다"), 3);
  const s = G.normalizeSettings({ limits: { chatgpt: 10000 } });
  assert.equal(G.stageOf(6000, "chatgpt", s).stage, "ok");
  assert.equal(G.stageOf(7000, "chatgpt", s).stage, "warn");
  assert.equal(G.stageOf(9000, "chatgpt", s).stage, "limit");
  assert.equal(G.stageOf(9000, "chatgpt", s).pct, 90);
  assert.equal(G.stageOf(1000, "example", s).limit, G.DEFAULTS.limits.generic);
});

await t("자동 핸드오프: 한도 문구 찾기", () => {
  const pats = (id) => AiSyncSites.limitPatterns(AiSyncSites.SITES.find((x) => x.id === id));
  for (const [id, text] of [
    ["chatgpt", "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat."],
    ["chatgpt", "You’ve hit your limit for GPT-5. Responses will use another model until it resets."],
    ["gemini", "You've reached your limit for today. Try again tomorrow."],
    ["claude", "You are out of free messages until 3 PM"],
    ["claude", "Claude hit the maximum length for this conversation."],
    ["copilot", "You have used all your premium requests for this month."],
    ["grok", "You've reached your message limit. Limit resets in 2 hours."],
    ["chatgpt", "사용량 한도에 도달했습니다. 나중에 다시 시도하세요."],
  ])
    assert.ok(G.matchLimitText(text, pats(id)), `${id}: ${text}`);
  for (const [id, text] of [
    ["copilot", "Claude Sonnet 4.5 · 1x premium requests"],
    ["chatgpt", "새 채팅"],
    ["chatgpt", "You've reached the limit ".repeat(30)],
  ])
    assert.equal(G.matchLimitText(text, pats(id)), null, `${id}: ${text.slice(0, 40)}`);
  for (const site of AiSyncSites.SITES) {
    assert.ok(Array.isArray(site.thread) && site.thread.length, `${site.id} thread`);
    assert.ok(Array.isArray(site.limit), `${site.id} limit`);
  }
  assert.equal(AiSyncSites.detect(new URL("https://claude.ai/chat/1")).id, "claude");
  assert.equal(AiSyncSites.detect(new URL("https://claude.ai/chat/1")).tool, true);
});

await t("자동 핸드오프: 한도에서 할 일", () => {
  const plan = (o, s = {}) => [...G.planAtLimit({ settings: G.normalizeSettings(s), ...o }).steps];
  // 기본(블록 저장, 묻기): 블록이 있으면 저장 버튼, 없으면 '싱크 넘겨'를 넣는다
  assert.deepEqual(plan({ trigger: "estimate", hasBlock: true }), ["confirmSave"]);
  assert.deepEqual(plan({ trigger: "estimate", hasBlock: false }), ["askHandoff"]);
  assert.equal(G.planAtLimit({ trigger: "estimate", hasBlock: false, settings: G.normalizeSettings({}) }).then, "save");
  // 자동 저장 + 다음 AI
  assert.deepEqual(plan({ trigger: "text", hasBlock: true }, { autoSave: true, limitAction: "next" }), ["save", "openNext"]);
  assert.deepEqual(plan({ trigger: "text", hasBlock: true }, { limitAction: "next" }), ["confirmSave", "offerNext"]);
  // 한도 문구가 떴고 새 블록이 없으면 보낼 수 없으니 마지막 저장본으로 다음 AI
  assert.deepEqual(plan({ trigger: "text", hasBlock: false }), ["notice", "offerNext"]);
  assert.deepEqual(plan({ trigger: "text", hasBlock: false }, { autoSave: true, limitAction: "next" }), ["notice", "openNext"]);
  // 안내만
  assert.deepEqual(plan({ trigger: "estimate", hasBlock: true }, { limitAction: "warn", autoSave: true }), ["notice", "offerSave"]);
  // Claude처럼 직접 저장하는 곳은 블록 대신 '싱크 넘겨'
  assert.deepEqual(plan({ trigger: "estimate", hasBlock: true, toolSite: true }, { autoSave: true }), ["askHandoff"]);
});

await t("이력 파일 이름, 줄 비교", () => {
  assert.deepEqual(parseLogName("sync/log/p1/2026-12-15T11-48-00-123Z-claude.md"), {
    path: "sync/log/p1/2026-12-15T11-48-00-123Z-claude.md",
    time: "2026-12-15T11:48:00.123Z",
    source: "claude",
  });
  assert.equal(parseLogName("sync/log/p1/README.md"), null);
  assert.deepEqual(lineDiff("a\nb\nc", "a\nx\nc"), [[" ", "a"], ["-", "b"], ["+", "x"], [" ", "c"]]);
  assert.deepEqual(lineDiff("a", "a"), [[" ", "a"]]);
  assert.deepEqual(lineDiff("", "z").filter((x) => x[0] !== " "), [["-", ""], ["+", "z"]]);
  assert.equal(lineDiff("x\n".repeat(3000), "y\n".repeat(3000)), null, "너무 길면 비교 안 함");
});

await t("AI 지침: 저장 뒤 불러오는 곳 링크", () => {
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const f of ["claude/skills/ai-sync/SKILL.md", "gpt/instructions.md", "gemini/skills/ai-sync/SKILL.md", "copilot/skills/ai-sync/SKILL.md", "grok/instructions.md"])
    assert.match(read(f), /불러오는 곳/, f);
  // 붙여넣기 AI는 서버 응답이 없으니 사용자가 한 번 적어 둔 주소로 링크를 만든다. 키는 적지 않는다.
  for (const f of ["gpt/paste-instructions.md", "gemini/app-skill/ai-sync/SKILL.md", "copilot/web-instructions.md", "grok/instructions.md"]) {
    const txt = read(f);
    assert.equal(txt.match(/^ai-sync 주소: https:\/\/여기에-내-Worker-주소$/gm)?.length, 1, `${f}: 고칠 주소 줄 하나`);
    assert.match(txt, /불러오는 곳: <ai-sync 주소>\/\?project=<프로젝트>/, f);
    assert.match(txt, /키는 절대 적지 않는다/, f);
  }
});

await t("AI 지침: 체크포인트 줄", () => {
  const files = [
    "claude/skills/ai-sync/SKILL.md",
    "gpt/instructions.md",
    "gpt/paste-instructions.md",
    "gemini/skills/ai-sync/SKILL.md",
    "gemini/app-skill/ai-sync/SKILL.md",
    "copilot/skills/ai-sync/SKILL.md",
    "copilot/web-instructions.md",
    "grok/instructions.md",
  ];
  for (const f of files) {
    const txt = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.equal(txt.match(/^체크포인트: (매단계|큰단계|한도근처|끔)$/gm)?.length, 1, `${f}: 고칠 줄 하나`);
    assert.match(txt, /ai-sync 설정: 체크포인트=/, `${f}: 확장이 넣는 설정 줄을 따른다`);
    assert.match(txt, /길어진 신호/, f);
  }
  const gpt = readFileSync(new URL("../gpt/paste-instructions.md", import.meta.url), "utf8");
  assert.ok([...gpt].length <= 1400, `ChatGPT 지침은 1,400자 이하(맞춤 설정 칸 1,500자에 여유): ${[...gpt].length}자`);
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
  assert.deepEqual(await ext.checkHealth(s), { ok: true, version: "1.8.0" });
  const none = await ext.fetchLatest(s);
  assert.equal(none.none, true);
  assert.match(ext.insertTextFor(none), /base: none/);
  assert.match(ext.insertTextFor(none), /\n## ai-sync 설정\n[\s\S]*체크포인트=큰단계/, "없어도 웹 설정은 넣는다");
  const blk = (base) => `---\nsource: gemini\nproject: default\n${base}---\n## 상태\n확장 저장\n`;
  const saved = await ext.saveBlock(s, blk("base: none\n"));
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.page, `${W}/?project=extp`, "저장 뒤 불러오는 곳 링크");
  const l = await ext.fetchLatest(s);
  assert.equal(l.updated, saved.updated);
  assert.match(l.text, /project: extp/, "블록이 default면 설정의 프로젝트로");
  assert.match(ext.insertTextFor(l), /^싱크 가져와\n\n---\nsource: gemini/);
  assert.equal((await ext.saveBlock(s, blk("base: none\n").replace("source: gemini", "source: gpt"))).code, "conflict", "이미 있는데 base: none이면 충돌");
  assert.equal((await ext.saveBlock(s, blk("base: none\n").replace("확장 저장", "체크포인트 2"))).ok, true, "같은 대화(같은 AI·같은 base)의 체크포인트는 저장");
  assert.equal((await ext.saveBlock(s, blk(""))).code, "nobase");
  assert.equal((await ext.saveBlock(s, blk(""), { force: true })).ok, true);
  assert.equal((await ext.saveBlock({ ...s, key: "bad" }, blk(""))).code, "auth");
  assert.equal((await ext.saveBlock({ ...s, key: "r" }, blk(""))).code, "readonly");
  const cur = (await ext.fetchLatest(s)).updated;
  assert.equal((await ext.saveBlock(s, blk(`base: ${cur}\n`).replace("확장 저장", "ghp_" + "a".repeat(36)))).code, "secret");
  assert.equal((await ext.fetchLatest({ ...s, url: "https://nowhere.test" })).code, "network");
});

await t("확장: 코드 블록 파일 저장", async () => {
  const s = { url: W, key: "k", project: "extf" };
  const r = await ext.saveFile(s, { name: "main.py", content: "print(1)\n", note: "시작", from: "gpt" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.rel, "files/extf/main.py");
  assert.equal(r.page, `${W}/?project=extf`);
  assert.equal((await ext.saveFile(s, { name: "main.py", content: "x" })).code, "exists");
  assert.equal((await ext.saveFile(s, { name: "main.py", content: "print(2)\n", overwrite: true })).ok, true);
  assert.equal((await ext.saveFile({ ...s, key: "r" }, { name: "z.py", content: "x" })).code, "readonly");
  assert.equal((await ext.saveFile(s, { name: "z.py", content: "ghp_" + "a".repeat(36) })).code, "secret");
  assert.equal((await ext.saveFile(s, { name: "z.py", content: "   " })).code, "format");
  assert.equal((await ext.saveFile(s, { name: "z.py", content: "a".repeat(500001) })).code, "toobig");
  const B = AiSyncBlock;
  assert.equal(B.langOf("hljs language-python"), "python");
  assert.equal(B.langOf("lang-rust"), "rust");
  assert.equal(B.guessFileName("# file: tools/run.py\nprint(1)", "python"), "tools/run.py");
  assert.equal(B.guessFileName("// 파일: src/app.js\nx()", ""), "src/app.js");
  assert.equal(B.guessFileName("<!-- index.html -->\n<p>", "html"), "index.html");
  assert.equal(B.guessFileName("fn main(){}", "rust", 2), "code-2.rs");
  assert.equal(B.guessFileName("#!/usr/bin/env python3\nx", ""), "code-1.py");
  assert.equal(B.guessFileName('{"a":1}', ""), "code-1.json");
  assert.equal(B.guessFileName("그냥 글", ""), "code-1.txt");
  assert.equal(B.guessFileName("# file: ../../etc/passwd\n", "sh"), "code-1.sh", "위로 가는 경로는 안 받음");
  assert.ok(B.okName("src/한글 파일.md") && !B.okName("a//b") && !B.okName("../x") && !B.okName(""));
  assert.equal(B.sourceOfSite("chatgpt"), "gpt");
  assert.equal(B.sourceOfSite("grok-x"), "grok");
  assert.equal(B.sourceOfSite("generic"), "web");
  const content = readFileSync(new URL("content.js", extDir), "utf8");
  assert.match(content, /id="fil"/, "파일 저장 버튼");
  assert.ok(!/\.click\(\)|requestSubmit|dispatchEvent\(new KeyboardEvent\("keydown", \{[^}]*Enter/.test(content), "보내기를 누르지 않는다");
});


await t("지침 만들기: 주소·체크포인트 채우기, 키 없음, 길이", () => {
  const origin = "https://ai-sync.me.workers.dev";
  for (const tpl of TEMPLATES) {
    const f = fillTemplate(tpl, origin + "/", "매단계");
    if (tpl.id !== "gpt-actions") {
      assert.ok(!f.text.includes("여기에-내-Worker-주소"), tpl.id);
      assert.match(f.text, /^체크포인트: 매단계$/m, tpl.id);
    }
    assert.ok(!/Bearer [A-Za-z0-9]|SYNC_API_KEY: |ghp_/.test(f.text + f.extra), tpl.id);
    if (tpl.kind === "paste") assert.ok(!f.text.startsWith("#"), "붙여넣기 지침은 제목 줄을 뺀다 " + tpl.id);
    if (tpl.limit) assert.ok([...f.text].length <= tpl.limit, `${tpl.id} ${[...f.text].length}자`);
  }
  assert.match(fillTemplate(TEMPLATES.find((x) => x.id === "chatgpt"), origin, "").text, new RegExp(`^ai-sync 주소: ${origin}$`, "m"));
  const ga = fillTemplate(TEMPLATES.find((x) => x.id === "gpt-actions"), origin, "끔");
  assert.match(ga.extra, new RegExp(`servers:\n  - url: ${origin}\n`));
  assert.equal(TEMPLATES.find((x) => x.id === "chatgpt").limit, 1400);
  const longOrigin = "https://ai-sync.a-very-long-cloudflare-account-name.workers.dev";
  const gf = fillTemplate(TEMPLATES.find((x) => x.id === "chatgpt"), longOrigin, "한도근처").text;
  assert.ok([...gf].length <= 1400, `긴 주소를 넣어도 ChatGPT 지침 1,400자 이하: ${[...gf].length}자`);
});

await t("지침 만들기: 스킬 zip", () => {
  const dir = mkdtempSync(join(tmpdir(), "zip-"));
  try {
    const z = zipStore([{ name: "ai-sync/" }, { name: "ai-sync/SKILL.md", data: new TextEncoder().encode("한글 skill\n") }]);
    const f = join(dir, "s.zip");
    writeFileSync(f, z);
    assert.match(execFileSync("unzip", ["-t", f]).toString(), /No errors/);
    execFileSync("unzip", ["-q", f, "-d", dir]);
    assert.equal(readFileSync(join(dir, "ai-sync/SKILL.md"), "utf8"), "한글 skill\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await t("웹 페이지: 탭과 분담·설정·지침 화면", () => {
  for (const id of ['id="upPrev"', 'id="upImg"', 'id="upCopyPath"', '"/raw?path="'] ) assert.ok(PAGE_HTML.includes(id), id);
  assert.ok(!/\/raw\?[^"]*key=/.test(PAGE_HTML), "그림 주소에 키를 넣지 않는다");
  for (const id of ['id="upFile"', 'id="upText"', 'id="upName"', 'id="upNote"', 'id="upLink"', 'id="upSave"', 'id="failBox"']) assert.ok(PAGE_HTML.includes(id), id);
  for (const id of ['data-tab="tasks"', 'data-tab="settings"', 'data-tab="guide"', 'id="taskList"', 'id="adds"', 'id="cps"', 'id="roles"', 'id="guideSeg"']) assert.ok(PAGE_HTML.includes(id), id);
  assert.ok(!/<script src=|<link rel="stylesheet"|https:\/\/cdn/.test(PAGE_HTML), "외부 파일 없음");
  assert.ok(PAGE_HTML.includes('owner: "claude", text: ""'), "처음엔 Claude 한 칸");
});

console.log(process.exitCode ? "일부 실패" : `통과 ${passed}개`);
