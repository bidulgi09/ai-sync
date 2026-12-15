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

  g.AiSyncBlock = { inspect, SOURCES };
})(globalThis);
