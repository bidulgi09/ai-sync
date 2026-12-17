// ai-sync 확장: 화면 글에서 핸드오프 블록을 찾아 머리를 읽는다(페이지·node 공용, DOM 없음).
// AI가 넘기는 블록은 source가 있고 updated가 없다(서버가 붙임). 가져온 최신본은 updated가 있어서 저장 대상이 아니다.
(function (g) {
  const SOURCES = ["claude", "gpt", "gemini", "copilot", "grok"];

  function inspect(raw) {
    let t = String(raw || "").replace(/\r\n?/g, "\n").replace(/ /g, " ");
    const m = /(^|\n)[ \t]*---[ \t]*\n(?=[ \t]*source:)/.exec(t);
    if (!m) return null;
    t = "---\n" + t.slice(m.index + m[0].length);
    t = t.replace(/\n?[ \t]*```[ \t]*$/, "").trimEnd();
    const end = t.search(/\n[ \t]*---[ \t]*(\n|$)/);
    if (end < 0) return null;
    const head = {};
    for (const line of t.slice(4, end).split("\n")) {
      const h = /^\s*([a-z_]+):\s*(.*)$/.exec(line);
      if (h) head[h[1]] = h[2].trim();
    }
    if (!SOURCES.includes(head.source)) return null;
    const rest = t.slice(end).replace(/^\n[ \t]*---[ \t]*/, "");
    t = t.slice(0, end) + "\n---" + rest; // 닫는 줄의 들여쓰기를 지워 서버의 parseBlock과 맞춘다
    const sections = [...rest.matchAll(/^##\s+(.+?)\s*$/gm)].map((x) => x[1]);
    const status = /^##\s+상태[ \t]*\n[ \t]*([^\n#][^\n]*)/m.exec(rest)?.[1]?.trim() || "";
    return {
      text: t,
      source: head.source,
      project: head.project || "default",
      base: head.base == null ? null : head.base,
      updated: head.updated == null ? null : head.updated,
      outgoing: head.updated == null,
      sections,
      status,
    };
  }

  // ---- 코드 블록을 files/에 저장할 때 쓰는 이름 짐작(페이지·node 공용) ----
  // 사이트 화면 id -> 핸드오프 source 이름
  const SITE_SOURCE = { claude: "claude", chatgpt: "gpt", gemini: "gemini", copilot: "copilot", grok: "grok", "grok-x": "grok" };
  const sourceOfSite = (id) => SITE_SOURCE[id] || "web";
  const EXT = {
    python: "py", py: "py", javascript: "js", js: "js", jsx: "jsx", typescript: "ts", ts: "ts", tsx: "tsx", html: "html", css: "css",
    json: "json", bash: "sh", sh: "sh", shell: "sh", zsh: "sh", powershell: "ps1", ps1: "ps1", rust: "rs", rs: "rs", java: "java",
    c: "c", cpp: "cpp", "c++": "cpp", csharp: "cs", cs: "cs", "c#": "cs", go: "go", kotlin: "kt", kt: "kt", swift: "swift", sql: "sql",
    yaml: "yml", yml: "yml", markdown: "md", md: "md", toml: "toml", xml: "xml", ruby: "rb", rb: "rb", php: "php", lua: "lua",
    r: "r", dart: "dart", vue: "vue", svelte: "svelte", dockerfile: "Dockerfile", makefile: "Makefile", text: "txt", plaintext: "txt", txt: "txt",
  };
  // class="hljs language-python" / "lang-js" 같은 데서 언어 이름
  function langOf(className) {
    const m = /(?:^|\s)(?:language|lang)-([\w+#-]+)/i.exec(String(className || ""));
    return m ? m[1].toLowerCase() : "";
  }
  const SAFE = /^[\p{L}\p{N}._\- ]+(\/[\p{L}\p{N}._\- ]+)*$/u;
  const okName = (n) => !!n && n.length <= 120 && SAFE.test(n) && !n.split("/").some((x) => x === ".." || x === "." || !x.trim());
  // 1) 첫 줄 주석 "file: app.py"  2) 첫 줄이 경로만 있는 주석 "// src/app.js"  3) code-<n>.<확장자>(언어·내용으로 짐작)
  function guessFileName(text, lang = "", n = 1) {
    const first = String(text || "").replace(/^\uFEFF/, "").split("\n")[0].trim();
    const cm = /^(?:#|\/\/|--|;|<!--|\/\*+|\*|%)?\s*(?:file|filename|파일)\s*[:：]\s*([^\s*>]+)/i.exec(first);
    if (cm && okName(cm[1])) return cm[1];
    const pm = /^(?:#|\/\/|--|;|<!--|\/\*+)\s*([\w./-]+\.[A-Za-z0-9]{1,8})\s*(?:-->|\*\/)?$/.exec(first);
    if (pm && okName(pm[1]) && !/^\.\.?\//.test(pm[1])) return pm[1];
    let ext = EXT[String(lang || "").toLowerCase()];
    if (!ext) {
      const t = String(text || "").trimStart();
      if (/^#!.*python/.test(t)) ext = "py";
      else if (/^#!.*(bash|sh)\b/.test(t)) ext = "sh";
      else if (/^#!.*node/.test(t)) ext = "js";
      else if (/^<!doctype html|^<html/i.test(t)) ext = "html";
      else if (/^[{[]/.test(t)) {
        try {
          JSON.parse(t);
          ext = "json";
        } catch {}
      }
    }
    if (ext === "Dockerfile" || ext === "Makefile") return n > 1 ? `${ext}-${n}` : ext;
    return `code-${n}.${ext || "txt"}`;
  }

  g.AiSyncBlock = { inspect, SOURCES, sourceOfSite, langOf, guessFileName, okName };
})(globalThis);
