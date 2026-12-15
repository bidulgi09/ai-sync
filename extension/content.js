// ai-sync 확장: AI 채팅 화면에서 도는 스크립트.
// - "최신본 넣기": Worker에서 최신 핸드오프를 받아 입력창에 넣는다(보내기는 사용자가 누름).
// - "블록 저장": AI 답변의 코드 블록 중 넘기기 블록(source 있음, updated 없음)을 찾아, 미리보기 후 사용자가 누르면 저장한다.
// 키는 이 스크립트에 오지 않는다. Worker 호출은 모두 background.js가 한다.
(() => {
  if (globalThis.__aiSyncContent) return;
  globalThis.__aiSyncContent = true;

  const B = globalThis.AiSyncBlock;
  const S = globalThis.AiSyncSites;
  const site = S.detect(location);
  const saved = new Set(); // 이 페이지에서 저장한 블록 글
  let lastFocused = null;
  let uiPrefs = { showButton: true, project: "default" };

  document.addEventListener(
    "focusin",
    (e) => {
      const el = e.composedPath ? e.composedPath()[0] : e.target;
      if (el instanceof Element && S.editable(el)) lastFocused = el;
    },
    true,
  );

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) resolve({ ok: false, message: "확장과 연결이 끊겼어요. 페이지를 새로고침하세요." });
          else resolve(res || { ok: false, message: "응답이 없어요." });
        });
      } catch {
        resolve({ ok: false, message: "확장을 다시 불러왔어요. 페이지를 새로고침하세요." });
      }
    });
  }

  // ---------- 화면(Shadow DOM이라 사이트 CSS와 섞이지 않음) ----------
  let host, root, bar, panel, badge, saveBtn;
  function ui() {
    if (root) return root;
    host = document.createElement("div");
    host.id = "ai-sync-ext";
    host.style.cssText = "position:fixed;right:14px;bottom:140px;z-index:2147483647;";
    root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host{all:initial}*{box-sizing:border-box;font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
      .wrap{display:flex;flex-direction:column;align-items:flex-end;gap:6px}
      .bar{display:flex;gap:4px;background:#1f2330;border-radius:999px;padding:4px;box-shadow:0 2px 10px rgba(0,0,0,.25)}
      button{border:0;border-radius:999px;padding:6px 11px;background:#2d5be3;color:#fff;cursor:pointer}
      button.ghost{background:transparent;color:#bbb;padding:6px 8px}button.alt{background:#555}
      button.hot{background:#1a9b5a}button:disabled{opacity:.5;cursor:default}
      .badge{display:inline-block;min-width:16px;margin-left:5px;padding:0 4px;border-radius:8px;background:#fff;color:#1a9b5a;font-weight:600;text-align:center}
      .panel{max-width:340px;background:#fff;color:#222;border-radius:10px;padding:10px 12px;box-shadow:0 4px 18px rgba(0,0,0,.25);white-space:pre-wrap;word-break:break-word}
      .panel.err{border-left:4px solid #d33}.panel.ok{border-left:4px solid #1a9b5a}.panel.warn{border-left:4px solid #e0a100}
      .actions{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
      textarea{width:300px;height:120px;font:12px ui-monospace,monospace;margin-top:6px}
      @media (prefers-color-scheme:dark){.panel{background:#23262f;color:#eee}}
    </style>
    <div class="wrap"><div class="panel" id="panel" hidden></div>
    <div class="bar" id="bar"><button id="ins" title="최신 핸드오프를 입력창에 넣기 (Alt+Shift+I)">최신본 넣기</button>
    <button id="sav" class="alt" title="AI가 만든 블록 저장 (Alt+Shift+S)">블록 저장<span class="badge" id="badge" hidden></span></button>
    <button id="hide" class="ghost" title="이 페이지에서 숨기기">×</button></div></div>`;
    (document.body || document.documentElement).appendChild(host);
    bar = root.getElementById("bar");
    panel = root.getElementById("panel");
    badge = root.getElementById("badge");
    saveBtn = root.getElementById("sav");
    root.getElementById("ins").onclick = () => insertLatest();
    saveBtn.onclick = () => openSave();
    root.getElementById("hide").onclick = () => {
      bar.hidden = true;
      hidePanel();
    };
    bar.hidden = !uiPrefs.showButton;
    return root;
  }

  let panelTimer = 0;
  function hidePanel() {
    if (panel) panel.hidden = true;
  }
  // actions: [{label, fn, cls}]
  function show(text, kind = "", actions = [], extra = null) {
    ui();
    clearTimeout(panelTimer);
    panel.className = "panel " + kind;
    panel.textContent = text;
    if (extra) panel.appendChild(extra);
    const all = [...actions, { label: "닫기", cls: "ghost", fn: hidePanel }];
    const row = document.createElement("div");
    row.className = "actions";
    for (const a of all) {
      const b = document.createElement("button");
      b.textContent = a.label;
      if (a.cls) b.className = a.cls;
      b.onclick = () => {
        hidePanel();
        a.fn();
      };
      row.appendChild(b);
    }
    panel.appendChild(row);
    panel.hidden = false;
    if (!actions.length && kind !== "err") panelTimer = setTimeout(hidePanel, 7000);
  }

  // ---------- 입력창에 넣기 ----------
  const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
  const lenOf = (el) => (el.tagName === "TEXTAREA" || el.tagName === "INPUT" ? el.value : el.innerText || el.textContent || "").length;

  function caretToEnd(el) {
    const sel = getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  async function insertText(text) {
    const el = S.findInput(site, lastFocused);
    if (el) {
      el.focus();
      const before = lenOf(el);
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        // React 입력창은 value를 바로 바꾸면 무시하므로 원래 setter로 넣고 input 이벤트를 보낸다.
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const sep = el.value && !el.value.endsWith("\n") ? "\n\n" : "";
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, el.value + sep + text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        await tick();
        if (lenOf(el) > before) return "inserted";
      } else {
        caretToEnd(el);
        // ProseMirror(ChatGPT)·Quill(Gemini)은 insertText를 자기 입력으로 받아들인다.
        document.execCommand("insertText", false, text);
        await tick();
        if (lenOf(el) >= before + Math.min(10, text.length)) return "inserted";
        // 안 되면 붙여넣기 이벤트로 한 번 더
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        await tick(150);
        if (lenOf(el) > before) return "inserted";
      }
    }
    try {
      await navigator.clipboard.writeText(text);
      return "copied";
    } catch {
      return "failed";
    }
  }

  async function putIntoChat(text, okMsg) {
    const how = await insertText(text);
    if (how === "inserted") show(okMsg, "ok");
    else if (how === "copied") show(`${site.name} 입력창을 찾지 못해 클립보드에 복사했어요. 입력창에 붙여넣기(Ctrl+V) 하세요.`, "warn");
    else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.readOnly = true;
      show("입력창에 넣지 못했어요. 아래 글을 복사해 붙여넣으세요.", "err", [], ta);
      ta.select();
    }
  }

  async function insertLatest() {
    show("최신본 불러오는 중...");
    const r = await send({ type: "latest" });
    if (!r.ok) return show(r.message, "err", r.code === "settings" ? [{ label: "설정 열기", fn: () => send({ type: "openOptions" }) }] : []);
    const msg = r.none
      ? `프로젝트 ${r.project}에는 아직 핸드오프가 없어요. 안내 문장을 넣었어요.`
      : `최신본(${r.project}, ${r.updated || "시각 모름"})을 넣었어요. 보내기를 누르세요.`;
    await putIntoChat(r.insertText, msg);
  }

  // ---------- AI 답변에서 넘기기 블록 찾기 ----------
  let prev = new Map(); // 요소 -> 지난번 글(글이 바뀌지 않아야 AI가 다 쓴 것으로 본다)
  function codeText(el) {
    const c = el.tagName === "PRE" ? el.querySelector("code") || el : el;
    return c.innerText || c.textContent || "";
  }
  function scanBlocks() {
    const pres = new Set();
    for (const scope of S.answerScopes(site))
      for (const sel of site.code) {
        let found;
        try {
          found = scope.querySelectorAll(sel);
        } catch {
          continue;
        }
        found.forEach((e) => pres.add(e.closest("pre") || e));
      }
    const blocks = [];
    const now = new Map();
    for (const el of pres) {
      if (host && host.contains(el)) continue;
      const text = codeText(el);
      if (!text.includes("source:")) continue;
      const info = B.inspect(text);
      if (!info || !info.outgoing) continue;
      now.set(el, info.text);
      blocks.push({ el, info, stable: prev.get(el) === info.text });
    }
    prev = now;
    blocks.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return blocks;
  }

  function refreshBadge() {
    const blocks = scanBlocks().filter((b) => b.stable && !saved.has(b.info.text));
    if (!root) return;
    badge.hidden = !blocks.length;
    badge.textContent = String(blocks.length);
    saveBtn.className = blocks.length ? "hot" : "alt";
  }

  let scanTimer = 0;
  let firstChange = 0;
  const observer = new MutationObserver(() => {
    const t = Date.now();
    if (!firstChange) firstChange = t;
    clearTimeout(scanTimer);
    // 답변이 흘러나오는 동안은 기다렸다가, 조용해지면(또는 4초마다) 다시 본다
    scanTimer = setTimeout(run, t - firstChange > 4000 ? 0 : 1200);
    function run() {
      firstChange = 0;
      refreshBadge();
      setTimeout(refreshBadge, 1300); // 글이 그대로면 이번엔 stable
    }
  });

  // ---------- 저장 ----------
  async function openSave() {
    scanBlocks();
    await tick(900);
    const blocks = scanBlocks();
    if (!blocks.length) {
      return show(
        `${site.name} 답변에서 넘기기 블록을 못 찾았어요. AI에게 "싱크 넘겨"라고 하면 코드 블록으로 만들어 줘요. 화면이 달라 못 찾는 거라면 블록을 복사해 ai-sync 페이지 2번 칸에 붙여넣어도 돼요.`,
        "warn",
      );
    }
    const last = blocks[blocks.length - 1];
    if (!last.stable) return show("AI가 아직 블록을 쓰는 중이에요. 다 쓰면 다시 눌러 주세요.", "warn");
    const i = last.info;
    const project = i.project === "default" ? uiPrefs.project || "default" : i.project;
    const again = saved.has(i.text) ? "\n이미 저장한 블록이에요." : "";
    const base = i.base == null ? "없음(경고)" : i.base;
    show(
      `이 블록을 저장할까요?\n보낸 AI: ${i.source}\n프로젝트: ${project}\nbase: ${base}\n섹션: ${i.sections.join(", ") || "없음"}${i.status ? `\n상태: ${i.status.slice(0, 80)}` : ""}${again}`,
      "",
      [{ label: "저장", fn: () => doSave(i.text, false) }],
    );
  }

  async function doSave(text, force) {
    show("저장하는 중...");
    const r = await send({ type: "save", text, force });
    if (r.ok) {
      saved.add(text);
      refreshBadge();
      return show(`저장했어요 (updated ${r.updated}). 다른 AI에서 "최신본 넣기"로 이어가면 돼요.`, "ok");
    }
    if (r.code === "conflict") {
      return show(r.message, "warn", [{ label: "최신본 넣고 다시 합치기", fn: () => insertMerge() }]);
    }
    if (r.code === "nobase") {
      return show(
        "블록에 base 줄이 없어요. base가 없으면 그 사이 다른 AI가 저장한 내용을 덮어쓸 수 있어요. 최신본을 확인하고 합친 블록일 때만 저장하세요.",
        "warn",
        [{ label: "base 없이 저장", fn: () => doSave(text, true) }],
      );
    }
    show(r.message, "err", r.code === "settings" ? [{ label: "설정 열기", fn: () => send({ type: "openOptions" }) }] : []);
  }

  async function insertMerge() {
    const r = await send({ type: "latest", merge: true });
    if (!r.ok) return show(r.message, "err");
    await putIntoChat(r.insertText, "최신본과 합쳐 달라는 말을 넣었어요. 보내고, 새 블록이 나오면 다시 저장하세요.");
  }

  // ---------- 팝업·단축키에서 오는 명령 ----------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !msg || msg.type !== "cmd") return;
    if (msg.cmd === "insert") insertLatest();
    else if (msg.cmd === "save") openSave();
    sendResponse({ ok: true });
  });

  (async () => {
    const r = await send({ type: "ui" });
    if (r && r.ok) uiPrefs = r;
    // 확장이 원래 붙는 사이트(ChatGPT·Gemini·Copilot·Grok)에서만 버튼을 늘 보인다. 팝업으로 불러온 다른 사이트는 결과 창만.
    if (site.id === "generic") uiPrefs.showButton = false;
    ui();
    refreshBadge();
    observer.observe(document.body || document.documentElement, { subtree: true, childList: true, characterData: true });
  })();
})();
