#!/usr/bin/env node
// ai-sync 명령줄 도구 (Node 18+, 설치할 패키지 없음).
// Gemini(Antigravity/Gemini CLI), GitHub Copilot, Claude Code 스킬이 이 스크립트로 핸드오프를 주고받는다.
// 스킬 폴더 안의 scripts/sync.mjs는 shared/sync.mjs의 복사본이다.
//
// 연결 방식(backend) - 위에서부터 먼저 맞는 것을 쓴다:
//   api    : AI_SYNC_URL + AI_SYNC_KEY            (Cloudflare Worker 경유, 모든 AI 공통)
//   github : AI_SYNC_REPO(owner/repo) + GitHub 토큰 (GH_TOKEN/GITHUB_TOKEN 또는 `gh auth token`) - Worker 없이 GitHub API 직접
//   local  : AI_SYNC_DIR 또는 현재 폴더에 sync/가 있을 때 - 동기화 레포를 클론한 폴더에서 파일로 직접 읽고 쓴다(커밋은 git으로)
// 설정은 환경변수나 ~/.ai-sync.json({"url","key","repo","branch","backend","dir"})에 둔다. 레포에는 절대 넣지 않는다.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  ROOT,
  SyncError,
  stripPath,
  normalizePath,
  sanitizeProject,
  handoffPath,
  logPath,
  buildHandoff,
  parseUpdated,
  checkBase,
  assertNoSecret,
  parseBlock,
  keepOthersTasks,
  normalizeSettings,
  withSettings,
  SETTINGS_PATH,
} from "./handoff.mjs";
import { createGithub } from "./github.mjs";

const HELP = `사용법: node sync.mjs <명령> [옵션]
  pull [project]                       최신 핸드오프 본문 + 끝에 웹 설정(## ai-sync 설정) 출력 (없으면 NONE으로 시작, 종료코드 3)
  push [project] --source S [--base T|none] [--dry-run] [--json FILE]
                                       핸드오프 저장. JSON은 FILE 또는 표준입력.
                                       S: claude|gpt|gemini|copilot|grok, T: pull로 읽은 updated 값
  ls [prefix]                          sync/ 아래 목록
  get <path>                           파일 하나 출력
  put <path> [--from FILE] [--overwrite] [--message M]
                                       파일 저장(기본은 새 파일만). 내용은 FILE 또는 표준입력
  whoami                               쓰는 연결 방식 확인
JSON 필드: summary(필수), decisions[], failed[](안 된 것 "시도 → 이유"), next_steps[], tasks[](분담 "[ ] gemini: 할 일"), open_questions[], files[], prefs[], refs[], context`;

// ---------- 인자/설정 ----------
function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) opt[k] = true;
      else opt[k] = argv[++i];
    } else pos.push(a);
  }
  return { pos, opt };
}

function loadConfig() {
  let file = {};
  const p = process.env.AI_SYNC_CONFIG || join(homedir(), ".ai-sync.json");
  if (existsSync(p)) {
    try {
      file = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      throw new SyncError(1, `${p}를 읽을 수 없습니다(JSON 형식 확인)`);
    }
  }
  const env = process.env;
  return {
    backend: env.AI_SYNC_BACKEND || file.backend,
    url: env.AI_SYNC_URL || file.url,
    key: env.AI_SYNC_KEY || file.key,
    repo: env.AI_SYNC_REPO || file.repo,
    branch: env.AI_SYNC_BRANCH || file.branch || "main",
    dir: env.AI_SYNC_DIR || file.dir,
  };
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// ---------- 저장소 구현 ----------
function apiStore(cfg) {
  const base = cfg.url.replace(/\/+$/, "");
  async function call(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${cfg.key}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const isJson = (res.headers.get("content-type") || "").includes("json");
    const data = isJson ? await res.json() : await res.text();
    if (!res.ok && res.status !== 404) throw new SyncError(res.status, (isJson && data.error) || `HTTP ${res.status}`);
    return { status: res.status, data };
  }
  return {
    name: "api",
    // 서버가 설정(## ai-sync 설정)을 붙여 준다. 없으면 "NONE ..."(404).
    async pull(project) {
      const r = await call("GET", `/latest?format=md&project=${encodeURIComponent(project)}`);
      return typeof r.data === "string" ? r.data : "NONE\n";
    },
    async handoff(body) {
      return (await call("POST", "/handoff", body)).data;
    },
    async list(prefix) {
      return (await call("GET", `/items?prefix=${encodeURIComponent(prefix || "")}`)).data.items;
    },
    async get(path) {
      const r = await call("GET", `/item?path=${encodeURIComponent(path)}`);
      return r.status === 404 ? null : r.data.content;
    },
    async put(path, content, { overwrite, message }) {
      return (await call("PUT", "/item", { path, content, overwrite: !!overwrite, message })).data;
    },
  };
}

function githubToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

// 파일 단위 읽기/쓰기만 다르고, 핸드오프 규칙은 api 서버와 똑같이 여기서 적용한다.
function fileStore(name, io) {
  return {
    name,
    async pull(project) {
      const item = await io.read(handoffPath(project));
      let settings = null;
      try {
        const f = await io.read(SETTINGS_PATH);
        if (f) settings = JSON.parse(f.content);
      } catch {}
      return withSettings(item ? item.content : "NONE", normalizeSettings(settings));
    },
    async handoff(body) {
      const project = sanitizeProject(body.project);
      const path = handoffPath(project);
      const existing = await io.read(path);
      checkBase(existing?.content, body.base_updated);
      const next = existing ? keepOthersTasks(parseBlock(existing.content), { ...body, project }).body : { ...body, project };
      const md = buildHandoff(next);
      const main = await io.write(path, md, `sync: ${body.source} handoff (${project})`, existing);
      await io.write(logPath(project, body.source), md, `sync: log ${body.source}`, null);
      return { ok: true, ...main, updated: parseUpdated(md) };
    },
    async list(prefix) {
      const rel = stripPath(prefix || "");
      return io.list(rel ? normalizePath(rel) : ROOT.replace(/\/$/, ""));
    },
    async get(path) {
      const item = await io.read(normalizePath(path));
      return item ? item.content : null;
    },
    async put(path, content, { overwrite, message }) {
      const p = normalizePath(path);
      if (p.startsWith(ROOT + "handoff/") || p.startsWith(ROOT + "log/")) {
        throw new SyncError(400, "handoff/와 log/는 push로만 씁니다");
      }
      if (p === SETTINGS_PATH) throw new SyncError(403, "설정은 웹 페이지에서만 바꿉니다");
      if (content.length > 500_000) throw new SyncError(413, "내용이 너무 큽니다 (500KB 제한)");
      assertNoSecret(content);
      const existing = await io.read(p);
      if (existing && !overwrite) {
        throw new SyncError(409, "이미 있는 파일입니다. 사용자에게 덮어쓸지 확인한 뒤 --overwrite로 다시 실행하세요");
      }
      return { ok: true, ...(await io.write(p, content, message, existing)) };
    },
  };
}

function githubStore(cfg) {
  const token = githubToken();
  if (!token) throw new SyncError(1, "GitHub 토큰이 없습니다. `gh auth login`을 하거나 GH_TOKEN을 설정하세요");
  // 쓰기는 커밋 하나로 묶는다(github.mjs).
  const gh = createGithub({ token, repo: cfg.repo, branch: cfg.branch, userAgent: "ai-sync-cli" });
  return {
    name: "github",
    async pull(project) {
      const [item, settings] = await Promise.all([gh.read(handoffPath(project)), gh.readSettings()]);
      return withSettings(item ? item.content : "NONE", settings);
    },
    handoff: (body) => gh.saveHandoff(body),
    list: (prefix) => gh.listUnder(prefix),
    async get(path) {
      const item = await gh.read(normalizePath(path));
      return item ? item.content : null;
    },
    put: (path, content, opts) => gh.putFile(path, content, opts),
  };
}

function localStore(dir) {
  const abs = (p) => join(dir, p);
  return fileStore("local", {
    async read(path) {
      const f = abs(path);
      if (!existsSync(f)) return null;
      if (statSync(f).isDirectory()) throw new SyncError(400, "디렉터리입니다. ls를 쓰세요");
      return { content: readFileSync(f, "utf8") };
    },
    async write(path, content, _message, existing) {
      if (existing === undefined) existing = await this.read(path);
      mkdirSync(dirname(abs(path)), { recursive: true });
      writeFileSync(abs(path), content);
      return { path, created: !existing, note: "로컬에 저장함. git add/commit/push 필요" };
    },
    async list(d) {
      const f = abs(d);
      if (!existsSync(f)) return [];
      if (!statSync(f).isDirectory()) return [{ path: d, type: "file", size: statSync(f).size }];
      return readdirSync(f).map((n) => {
        const s = statSync(join(f, n));
        return { path: `${d}/${n}`, type: s.isDirectory() ? "dir" : "file", size: s.size };
      });
    },
  });
}

export function pickStore(cfg) {
  const want = cfg.backend;
  if ((!want || want === "api") && cfg.url && cfg.key) return apiStore(cfg);
  if ((!want || want === "github") && cfg.repo) return githubStore(cfg);
  const dir = cfg.dir || (existsSync(join(process.cwd(), "sync")) ? process.cwd() : null);
  if ((!want || want === "local") && dir) return localStore(resolve(dir));
  throw new SyncError(
    1,
    "연결 설정이 없습니다. AI_SYNC_URL+AI_SYNC_KEY(api), AI_SYNC_REPO(github), AI_SYNC_DIR(local) 중 하나를 설정하세요. README 참고",
  );
}

// ---------- 명령 ----------
export async function run(argv, { cfg = loadConfig(), stdin = readStdin, out = (s) => process.stdout.write(s) } = {}) {
  const { pos, opt } = parseArgs(argv);
  const cmd = pos[0];
  if (!cmd || cmd === "help" || opt.help) {
    out(HELP + "\n");
    return 0;
  }
  if (cmd === "push" && opt["dry-run"]) {
    // 저장하지 않고 실제로 저장될 본문만 보여준다(사용자 확인용).
    const body = JSON.parse(opt.json ? readFileSync(opt.json, "utf8") : stdin());
    out(buildHandoff({ ...body, source: opt.source || body.source, project: pos[1] || body.project }));
    return 0;
  }
  const store = pickStore(cfg);
  switch (cmd) {
    case "whoami":
      out(`backend=${store.name}\n`);
      return 0;
    case "pull": {
      const md = await store.pull(sanitizeProject(pos[1]));
      out(md.endsWith("\n") ? md : md + "\n");
      return /^NONE/.test(md) ? 3 : 0;
    }
    case "push": {
      const raw = opt.json ? readFileSync(opt.json, "utf8") : stdin();
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new SyncError(400, "핸드오프 JSON을 읽을 수 없습니다");
      }
      if (opt.source) body.source = opt.source;
      if (pos[1]) body.project = pos[1];
      if (typeof opt.base === "string") body.base_updated = opt.base;
      const r = await store.handoff(body);
      const notes = [r.note, r.merged && "그 사이 다른 AI 저장과 자동으로 합침", r.kept && `다른 AI의 안 끝난 할 일 ${r.kept}개는 남김`].filter(Boolean);
      out(`OK updated=${r.updated} path=${r.path}${notes.map((n) => ` (${n})`).join("")}\n${r.page ? `불러오는 곳: ${r.page}\n` : ""}`);
      return 0;
    }
    case "ls": {
      const items = await store.list(pos[1] || "");
      out(items.map((i) => `${i.type === "dir" ? "d" : "f"} ${i.path}${i.type === "dir" ? "" : ` ${i.size}`}`).join("\n") + "\n");
      return 0;
    }
    case "get": {
      if (!pos[1]) throw new SyncError(400, "path가 필요합니다");
      const c = await store.get(pos[1]);
      if (c == null) {
        out("NONE\n");
        return 3;
      }
      out(c);
      return 0;
    }
    case "put": {
      if (!pos[1]) throw new SyncError(400, "path가 필요합니다");
      const content = typeof opt.from === "string" ? readFileSync(opt.from, "utf8") : stdin();
      const r = await store.put(pos[1], content, { overwrite: opt.overwrite === true, message: opt.message });
      out(`OK ${r.created ? "created" : "updated"} ${r.path}${r.note ? ` (${r.note})` : ""}\n`);
      return 0;
    }
    default:
      throw new SyncError(1, `알 수 없는 명령: ${cmd}\n${HELP}`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      process.stderr.write(`ERROR ${e.status || 1}: ${e.message}\n`);
      process.exit(e.status === 409 ? 4 : 1);
    });
}
