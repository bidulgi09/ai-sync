// ai-sync 확장: AI 채팅 화면에서 도는 스크립트.
// - "최신본 넣기": Worker에서 최신 핸드오프를 받아 입력창에 넣는다(보내기는 사용자가 누름).
// - "블록 저장": AI 답변의 코드 블록 중 넘기기 블록(source 있음, updated 없음)을 찾아, 미리보기 후 사용자가 누르면 저장한다.
// - 자동 핸드오프: 대화 길이를 어림해 경고하고, 한도(추정 %나 한도 문구)에서 설정대로 저장·다음 AI 열기.
//   판단은 guard.js, 사이트별 화면·문구는 sites.js. 저장은 설정에서 "자동 저장"을 켜야만 묻지 않고 한다.
// 키는 이 스크립트에 오지 않는다. Worker 호출은 모두 background.js가 한다.
(() => {
  if (globalThis.__aiSyncContent) return;
  globalThis.__aiSyncContent = true;

  const B = globalThis.AiSyncBlock;
  const S = globalThis.AiSyncSites;
  const G = globalThis.AiSyncGuard;
  const site = S.detect(location);
  const saved = new Set(); // 이 페이지에서 저장한 블록 글
  let lastFocused = null;
  let uiPrefs = { showButton: true, project: "default" };
  let settings = G.normalizeSettings({});
  const fmtK = (n) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));

  // 자동 핸드오프 상태(대화가 바뀌면 resetConversation으로 처음부터)
  let pageHref = location.href;
  let loadAt = Date.now();
  let warned = false; // 경고 지점 안내를 이 대화에서 했는지
  let limitHandled = false; // 한도 처리를 이 대화에서 했는지
  let pendingAfterBlock = null; // '싱크 넘겨'를 넣은 뒤 블록이 나오면 할 일(warn/save/next)
  const handled = new Set(); // 자동 처리(자동 저장·대기 중 처리)를 이미 본 블록 글
  const seenAt = new Map(); // 블록 요소 -> 처음 본 시각
  const grew = new WeakSet(); // 보는 동안 글이 늘어난 블록(AI가 지금 쓰는 중이던 것)
  function resetConversation() {
    pageHref = location.href;
    loadAt = Date.now();
    warned = limitHandled = false;
    pendingAfterBlock = null;
    seenAt.clear();
  }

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
  let host, root, bar, panel, badge, saveBtn, meter;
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
      .meter{color:#bbb;font-size:11px;padding:0 6px 0 8px;align-self:center;white-space:nowrap}
      .meter.warn{color:#f0b429}.meter.limit{color:#ff6b6b}
      .badge{display:inline-block;min-width:16px;margin-left:5px;padding:0 4px;border-radius:8px;background:#fff;color:#1a9b5a;font-weight:600;text-align:center}
      .panel{max-width:340px;background:#fff;color:#222;border-radius:10px;padding:10px 12px;box-shadow:0 4px 18px rgba(0,0,0,.25);white-space:pre-wrap;word-break:break-word}
      .panel.err{border-left:4px solid #d33}.panel.ok{border-left:4px solid #1a9b5a}.panel.warn{border-left:4px solid #e0a100}
      .actions{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
      textarea{width:300px;height:120px;font:12px ui-monospace,monospace;margin-top:6px}
      .form{display:flex;flex-direction:column;gap:4px;margin-top:6px}
      .form input,.form select{width:300px;padding:4px 6px;border:1px solid #bbb;border-radius:6px;background:#fff;color:#222}
      .peek{max-height:90px;overflow:auto;font:11px ui-monospace,monospace;background:rgba(127,127,127,.12);border-radius:6px;padding:4px 6px;white-space:pre}
      @media (prefers-color-scheme:dark){.panel{background:#23262f;color:#eee}}
    </style>
    <div class="wrap"><div class="panel" id="panel" hidden></div>
    <div class="bar" id="bar"><span class="meter" id="meter" title="대화 길이 어림(토큰)"></span><button id="ins" title="최신 핸드오프를 입력창에 넣기 (Alt+Shift+I)">최신본 넣기</button>
    <button id="sav" class="alt" title="AI가 만든 블록 저장 (Alt+Shift+S)">블록 저장<span class="badge" id="badge" hidden></span></button>
    <button id="fil" class="alt" title="답변의 코드 블록을 ai-sync files/에 저장">파일 저장</button>
    <button id="hide" class="ghost" title="이 페이지에서 숨기기">×</button></div></div>`;
    (document.body || document.documentElement).appendChild(host);
    bar = root.getElementById("bar");
    panel = root.getElementById("panel");
    badge = root.getElementById("badge");
    saveBtn = root.getElementById("sav");
    meter = root.getElementById("meter");
    root.getElementById("ins").onclick = () => insertLatest();
    saveBtn.onclick = () => openSave();
    root.getElementById("fil").onclick = () => openFileSave();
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
    if (site.tool) {
      // Claude는 커넥터로 직접 가져온다. 본문 대신 한 줄만 넣는다.
      const r = await send({ type: "askLine", kind: "pull" });
      return putIntoChat(r.text || "싱크 가져와", "'싱크 가져와'를 넣었어요. 보내기를 누르세요.");
    }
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
  let rawPrev = new Map(); // 코드 블록 요소 -> 지난번 글 길이(아직 블록 모양이 아니어도). 늘었으면 AI가 쓰는 중이던 것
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
    const rawNow = new Map();
    for (const el of pres) {
      if (host && host.contains(el)) continue;
      const text = codeText(el);
      rawNow.set(el, text.length);
      if (rawPrev.has(el) && rawPrev.get(el) !== text.length) grew.add(el);
      if (!text.includes("source:")) continue;
      const info = B.inspect(text);
      if (!info || !info.outgoing) continue;
      now.set(el, info.text);
      if (prev.has(el) && prev.get(el) !== info.text) grew.add(el);
      if (!seenAt.has(el)) seenAt.set(el, Date.now());
      blocks.push({ el, info, stable: prev.get(el) === info.text });
    }
    prev = now;
    rawPrev = rawNow;
    blocks.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return blocks;
  }

  function refreshBadge() {
    if (location.href !== pageHref) resetConversation();
    const all = scanBlocks();
    const blocks = all.filter((b) => b.stable && !saved.has(b.info.text));
    if (!root) return;
    badge.hidden = !blocks.length;
    badge.textContent = String(blocks.length);
    saveBtn.className = blocks.length ? "hot" : "alt";
    handleNewBlock(all);
    checkLength(blocks);
  }

  // ---------- 자동 핸드오프 ----------
  // 방금 AI가 새로 만든 블록인지: 보는 동안 글이 늘었거나(쓰는 중이었음), 페이지를 연 뒤 한참 뒤에 나타난 맨 끝 블록.
  // 페이지를 열 때 함께 그려진 예전 블록은 자동으로 저장하지 않는다(새 내용을 예전 것으로 덮지 않게).
  function freshOf(all) {
    const last = all[all.length - 1];
    if (!last || !last.stable || saved.has(last.info.text) || handled.has(last.info.text)) return null;
    const late = (seenAt.get(last.el) || 0) - loadAt > 6000;
    return grew.has(last.el) || late ? last : null;
  }

  function handleNewBlock(all) {
    const b = freshOf(all);
    if (!b) return;
    handled.add(b.info.text);
    if (pendingAfterBlock) {
      const then = pendingAfterBlock;
      pendingAfterBlock = null;
      const plan = G.planAtLimit({ trigger: "estimate", hasBlock: true, toolSite: false, settings: { ...settings, limitAction: then } });
      return runPlan(plan, { why: "넘기기 블록이 나왔어요.", block: b });
    }
    if (settings.autoSave && b.info.base != null) doSave(b.info.text, false, { label: "체크포인트(새 블록)를 자동 저장했어요" });
  }

  function lengthNow() {
    return G.stageOf(G.estimateTokens(S.threadText(site)), site.id, settings);
  }

  function checkLength(unsaved) {
    if (site.id === "generic") return;
    const st = lengthNow();
    if (meter) {
      meter.textContent = `≈${fmtK(st.tokens)} · ${st.pct}%`;
      meter.className = "meter " + st.stage;
      meter.title = `대화 길이 어림 ${st.tokens.toLocaleString()}토큰 / 이 사이트 한도 추정 ${st.limit.toLocaleString()}토큰 (설정에서 바꿔요)`;
    }
    if (st.stage === "limit") return onLimit("estimate", st);
    if (st.stage === "warn" && !warned) {
      warned = true;
      const actions = [];
      const last = unsaved[unsaved.length - 1];
      if (last) actions.push({ label: "블록 저장", fn: () => doSave(last.info.text, false) });
      actions.push({ label: "'싱크 넘겨' 넣기", fn: () => askHandoff(null) });
      show(`대화가 길어졌어요(어림 약 ${fmtK(st.tokens)}토큰, 한도 추정의 ${st.pct}%). 지금 넘겨 두면 갑자기 끊겨도 안전해요.`, "warn", actions);
    }
  }

  // 한도 문구 찾기: 새로 붙은 짧은 알림·배너 글만 본다. 대화 본문(답변·내 메시지·코드·입력창) 안의 글은 건너뛴다.
  const CONVO = '[data-message-author-role], article, pre, code, textarea, [contenteditable="true"], user-query, model-response, message-content';
  function inConversation(el) {
    if (el.closest(CONVO)) return true;
    for (const sel of site.answers) {
      try {
        if (el.closest(sel)) return true;
      } catch {}
    }
    return false;
  }
  function checkLimitText(nodes) {
    if (!settings.detectLimitText || limitHandled || site.id === "generic") return;
    const patterns = S.limitPatterns(site);
    for (const n of nodes) {
      const el = n.nodeType === 1 ? n : n.parentElement;
      if (!el || !el.isConnected || (host && host.contains(el)) || inConversation(el)) continue;
      const hit = G.matchLimitText(el.innerText || el.textContent || "", patterns);
      if (hit) return onLimit("text", { text: hit });
    }
  }

  function onLimit(trigger, detail) {
    if (limitHandled) return;
    limitHandled = true;
    // 대화 맨 끝 블록만 쓴다. 그보다 앞의 블록이나 페이지를 열 때부터 있던 블록은 지금 작업이 빠져 있을 수 있어서 새로 받는다.
    const all = scanBlocks();
    const last = all[all.length - 1];
    const recent = last && last.stable && !saved.has(last.info.text) && (grew.has(last.el) || (seenAt.get(last.el) || 0) - loadAt > 6000);
    const block = recent ? last : null;
    const plan = G.planAtLimit({ trigger, hasBlock: !!block, toolSite: !!site.tool, settings });
    const why =
      trigger === "text"
        ? `${site.name}에 한도 문구가 떴어요: "${detail.text}"`
        : `대화가 한도에 가까워요(어림 약 ${fmtK(detail.tokens)}토큰, 한도 추정의 ${detail.pct}%).`;
    runPlan(plan, { why, block, trigger });
  }

  async function runPlan(plan, { why, block, trigger }) {
    const st = plan.steps;
    const next = G.nextAi(site.id, settings.nextOrder);
    const lines = [why];
    const actions = [];
    const nextBtn = next && { label: `${next.name} 열기`, fn: () => openNext() };
    if (st.includes("save") && block) {
      const ok = await doSave(block.info.text, false, { quiet: true });
      if (!ok) return; // 충돌·base 없음은 doSave가 안내한다
      lines.push("마지막 넘기기 블록을 저장했어요.");
      if (st.includes("openNext") && next) {
        lines.push(`${next.name}을(를) 새 탭으로 열고 최신본을 넣을게요.`);
        openNext();
      } else if (nextBtn) actions.push(nextBtn);
      return show(lines.join("\n"), "ok", actions);
    }
    if (st.includes("confirmSave") && block) {
      lines.push("화면의 마지막 넘기기 블록을 저장할까요?");
      actions.push({ label: "저장", fn: () => doSave(block.info.text, false) });
      if (st.includes("offerNext") && next)
        actions.push({ label: `저장하고 ${next.name} 열기`, fn: async () => (await doSave(block.info.text, false)) && openNext() });
      return show(lines.join("\n"), "warn", actions);
    }
    if (st.includes("askHandoff")) return askHandoff(plan.then, why);
    // 안내만(또는 더 보낼 수 없음)
    if (st.includes("offerSave") && block) actions.push({ label: "블록 저장", fn: () => doSave(block.info.text, false) });
    if (st.includes("offerAsk")) actions.push({ label: "'싱크 넘겨' 넣기", fn: () => askHandoff(null) });
    if (trigger === "text" && !block) lines.push("이 대화에서 아직 저장 안 한 블록은 없어요. 마지막 저장본으로 다음 AI에서 이어갈 수 있어요.");
    if (st.includes("openNext") && next) {
      lines.push(`${next.name}을(를) 새 탭으로 열고 최신본을 넣을게요.`);
      openNext();
    } else if (nextBtn && (st.includes("offerNext") || trigger === "text")) actions.push(nextBtn);
    show(lines.join("\n"), "warn", actions);
  }

  // 입력창에 '싱크 넘겨'를 넣는다(보내기는 사용자가). 쓰던 글이 있으면 건드리지 않고 버튼만 보여 준다.
  async function askHandoff(then, why = "") {
    const el = S.findInput(site, lastFocused);
    if (el && lenOf(el) > 0) {
      return show(`${why ? why + "\n" : ""}입력창에 쓰던 글이 있어서 그대로 뒀어요.`, "warn", [{ label: "'싱크 넘겨' 넣기", fn: () => insertAsk(then) }]);
    }
    return insertAsk(then, why);
  }
  async function insertAsk(then, why = "") {
    const r = await send({ type: "askLine", kind: "push" });
    pendingAfterBlock = site.tool ? null : then || "warn";
    const how = await insertText(r.text || "싱크 넘겨");
    const next = G.nextAi(site.id, settings.nextOrder);
    const head = why ? why + "\n" : "";
    if (how !== "inserted") return show(`${head}입력창을 찾지 못했어요. AI에게 "싱크 넘겨"라고 보내 주세요.`, "warn");
    if (site.tool) {
      return show(`${head}입력창에 '싱크 넘겨'를 넣었어요. 보내면 ${site.name}가 직접 저장해요. 저장이 끝나면 다음 AI를 여세요.`, "warn", next ? [{ label: `${next.name} 열기`, fn: () => openNext() }] : []);
    }
    const after =
      pendingAfterBlock === "next"
        ? settings.autoSave ? "바로 저장하고 다음 AI를 열게요" : "저장 버튼을 띄울게요"
        : pendingAfterBlock === "save" && settings.autoSave ? "바로 저장할게요" : "저장 버튼을 띄울게요";
    show(`${head}입력창에 '싱크 넘겨'를 넣었어요. 보내면 AI가 블록을 만들고, 블록이 나오면 ${after}.`, "warn");
  }

  async function openNext() {
    const r = await send({ type: "openNext", from: site.id });
    if (!r.ok) show(r.message || "다음 AI를 열지 못했어요.", "err");
    return r.ok;
  }

  let scanTimer = 0;
  let firstChange = 0;
  let added = [];
  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      if (added.length > 60) break;
      if (rec.type === "childList") rec.addedNodes.forEach((n) => added.length <= 60 && added.push(n));
    }
    const t = Date.now();
    if (!firstChange) firstChange = t;
    clearTimeout(scanTimer);
    // 답변이 흘러나오는 동안은 기다렸다가, 조용해지면(또는 4초마다) 다시 본다
    scanTimer = setTimeout(run, t - firstChange > 4000 ? 0 : 1200);
    function run() {
      firstChange = 0;
      const nodes = added;
      added = [];
      checkLimitText(nodes);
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

  // ---------- 코드 블록을 files/에 저장 ----------
  // 넘기기 블록이 아닌 코드 블록만. 사용자가 이름을 보고 "저장"을 눌러야 저장하고, 보내기는 절대 누르지 않는다.
  function codeBlocks() {
    const pres = new Set();
    for (const scope of S.answerScopes(site))
      for (const sel of site.code) {
        try {
          scope.querySelectorAll(sel).forEach((e) => pres.add(e.closest("pre") || e));
        } catch {}
      }
    const out = [];
    for (const el of pres) {
      if (host && host.contains(el)) continue;
      const text = codeText(el).replace(/\n$/, "");
      if (!text.trim() || B.inspect(text)) continue;
      const code = el.tagName === "PRE" ? el.querySelector("code") || el : el;
      const lang = B.langOf(code.className) || B.langOf(el.className) || (el.getAttribute("data-language") || "").toLowerCase();
      out.push({ el, text, lang });
    }
    out.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return out;
  }

  async function openFileSave() {
    const first = codeBlocks().map((b) => b.text);
    await tick(900);
    const all = codeBlocks();
    if (!all.length) return show(`${site.name} 답변에서 코드 블록을 못 찾았어요. 코드를 복사해 ai-sync 페이지 저장 탭의 "파일 올리기"에 붙여넣어도 돼요.`, "warn");
    const blocks = all.slice(-8); // 최근 것만
    const last = blocks[blocks.length - 1];
    if (!first.includes(last.text)) return show("AI가 아직 코드를 쓰는 중이에요. 다 쓰면 다시 눌러 주세요.", "warn");
    const form = document.createElement("div");
    form.className = "form";
    let pick = null;
    if (blocks.length > 1) {
      pick = document.createElement("select");
      blocks.forEach((b, i) => {
        const o = document.createElement("option");
        o.value = String(i);
        const line = b.text.split("\n").find((x) => x.trim()) || "";
        o.textContent = `${i + 1}. ${b.lang || "코드"} · ${b.text.split("\n").length}줄 · ${line.trim().slice(0, 30)}`;
        pick.appendChild(o);
      });
      pick.value = String(blocks.length - 1);
      form.appendChild(pick);
    }
    const peek = document.createElement("div");
    peek.className = "peek";
    const name = document.createElement("input");
    name.placeholder = "파일 이름 (예: app.py, src/main.rs)";
    name.maxLength = 120;
    const note = document.createElement("input");
    note.placeholder = "설명 한 줄 (핸드오프 파일 목록에 들어가요)";
    note.maxLength = 120;
    const cur = () => blocks[pick ? Number(pick.value) : blocks.length - 1];
    const fill = () => {
      const b = cur();
      const i = blocks.indexOf(b);
      name.value = B.guessFileName(b.text, b.lang, i + 1);
      peek.textContent = b.text.split("\n").slice(0, 6).join("\n");
    };
    if (pick) pick.onchange = fill;
    fill();
    form.append(peek, name, note);
    show(
      `이 코드를 ai-sync에 파일로 저장할까요?\n프로젝트: ${uiPrefs.project || "default"} · files/ 아래`,
      "",
      [{ label: "저장", fn: () => doFileSave({ name: name.value.trim(), content: cur().text, note: note.value.trim() }, false) }],
      form,
    );
  }

  async function doFileSave(f, overwrite) {
    if (!B.okName(f.name)) return show("파일 이름에 쓸 수 없는 글자가 있어요. 글자·숫자·. _ - / 만 써 주세요.", "warn");
    show("파일 저장하는 중...");
    const r = await send({ type: "saveFile", ...f, from: B.sourceOfSite(site.id), overwrite });
    if (r.ok) {
      const rel = r.rel || f.name;
      const linked = r.linked ? "\n핸드오프 `파일` 목록에도 넣었어요." : "\n(아직 핸드오프가 없어 목록엔 안 넣었어요.)";
      return show(`저장했어요: ${rel}${linked}`, "ok", [
        { label: "경로를 입력창에 넣기", fn: () => putIntoChat(`${rel}: ${f.note || "올린 파일"}`, "경로를 넣었어요. 보내기는 직접 누르세요.") },
      ]);
    }
    if (r.code === "exists") return show(`${f.name} 파일이 이미 있어요. 덮어쓸까요?`, "warn", [{ label: "덮어쓰기", cls: "alt", fn: () => doFileSave(f, true) }]);
    show(r.message || "저장하지 못했어요.", "err", r.code === "settings" ? [{ label: "설정 열기", fn: () => send({ type: "openOptions" }) }] : []);
  }

  // 저장하면 true. quiet면 성공 안내를 부른 쪽이 한다.
  async function doSave(text, force, { quiet = false, label = "저장했어요" } = {}) {
    if (!quiet) show("저장하는 중...");
    const r = await send({ type: "save", text, force });
    if (r.ok) {
      saved.add(text);
      handled.add(text);
      refreshBadge();
      if (!quiet) {
        const where = r.page ? `\n불러오는 곳: ${r.page}` : "";
        const open = r.page ? [{ label: "불러오는 곳 열기", fn: () => window.open(r.page, "_blank", "noopener") }] : [];
        show(`${label} (updated ${r.updated}). 다른 AI에서 "최신본 넣기"로 이어가면 돼요.${where}`, "ok", open);
      }
      return true;
    }
    if (r.code === "conflict") {
      show(r.message, "warn", [{ label: "최신본 넣고 다시 합치기", fn: () => insertMerge() }]);
    } else if (r.code === "nobase") {
      show(
        "블록에 base 줄이 없어요. base가 없으면 그 사이 다른 AI가 저장한 내용을 덮어쓸 수 있어요. 최신본을 확인하고 합친 블록일 때만 저장하세요.",
        "warn",
        [{ label: "base 없이 저장", fn: () => doSave(text, true) }],
      );
    } else {
      show(r.message, "err", r.code === "settings" ? [{ label: "설정 열기", fn: () => send({ type: "openOptions" }) }] : []);
    }
    return false;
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

  // 다음 AI로 열린 탭이면 입력창이 생길 때까지 기다렸다가 최신본을 넣는다(보내기는 사용자가).
  async function insertWhenReady() {
    for (let i = 0; i < 40; i++) {
      if (S.findInput(site, null)) return insertLatest();
      await tick(500);
    }
    show(`${site.name} 입력창을 찾지 못했어요. 로그인했는지 보고 "최신본 넣기"를 눌러 주세요.`, "warn");
  }

  (async () => {
    const r = await send({ type: "ui" });
    if (r && r.ok) {
      uiPrefs = r;
      settings = G.normalizeSettings(r.settings);
    }
    // 확장이 원래 붙는 사이트(ChatGPT·Gemini·Copilot·Grok)에서만 버튼을 늘 보인다. 팝업으로 불러온 다른 사이트는 결과 창만.
    if (site.id === "generic") uiPrefs.showButton = false;
    ui();
    refreshBadge();
    observer.observe(document.body || document.documentElement, { subtree: true, childList: true, characterData: true });
    if (r && r.pending && site.id !== "generic") insertWhenReady();
  })();
})();
