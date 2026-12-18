// GitHub 저장소 읽기/쓰기. 서버(worker.js)와 명령줄 도구(sync.mjs)가 같이 쓴다.
// 읽기는 REST contents API, 쓰기는 GraphQL createCommitOnBranch로 "커밋 하나"에 묶는다.
//   핸드오프 저장 = 조회 2번(브랜치 머리, 그 커밋의 현재 핸드오프) + 커밋 1번 → 커밋 1개(최신본 + 이력 로그)
//   그 사이 브랜치가 움직이면(expectedHeadOid 불일치) 다시 조회해서 최대 3번 시도한다.
// 스킬 폴더 안의 scripts/github.mjs는 이 파일의 복사본이다.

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
  parseLogName,
  mergeBodies,
  aliasFields,
  keepOthersTasks,
  normalizeSettings,
  SETTINGS_PATH,
  MAX_FILE,
  MAX_NOTE,
  AI_NAMES,
  filePathOf,
  assertTextFile,
  linkFile,
  checkImage,
  imageMimeOf,
  fmtSize,
} from "./handoff.mjs";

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
export function bytesToB64(bytes) {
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

export function createGithub({ token, repo, branch = "main", userAgent = "ai-sync", fetchImpl }) {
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
