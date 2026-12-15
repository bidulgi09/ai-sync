// ai-sync 확장: 사이트별 화면 선택자. 사이트가 화면을 바꾸면 여기만 고친다.
// 각 목록은 앞에서부터 시도하고, 맞는 게 없으면 다음 것, 끝까지 없으면 GENERIC(모든 사이트 공통)으로 간다.
//   input   : 채팅 입력창
//   answers : AI 답변 하나하나를 감싸는 요소(블록을 여기서만 찾음). 못 찾으면 페이지 전체에서 찾는다.
//   code    : 답변 안의 코드 블록
(function (g) {
  const SITES = [
    {
      id: "chatgpt",
      name: "ChatGPT",
      test: (l) => /(^|\.)chatgpt\.com$/.test(l.hostname) || l.hostname === "chat.openai.com",
      input: [
        '#prompt-textarea[contenteditable="true"]',
        "div#prompt-textarea",
        "textarea#prompt-textarea",
        'form [contenteditable="true"].ProseMirror',
        'form [contenteditable="true"]',
        "form textarea",
      ],
      answers: ['[data-message-author-role="assistant"]', 'article[data-testid^="conversation-turn"]'],
      code: ["pre code", "pre"],
    },
    {
      id: "gemini",
      name: "Gemini",
      test: (l) => l.hostname === "gemini.google.com",
      input: [
        'rich-textarea .ql-editor[contenteditable="true"]',
        '.ql-editor[contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        "rich-textarea textarea",
      ],
      answers: ["model-response", "message-content", ".model-response-text"],
      code: ["code-block pre code", "code-block code", "pre code", "pre"],
    },
    {
      id: "copilot",
      name: "GitHub Copilot",
      test: (l) => l.hostname === "github.com",
      input: [
        "textarea#copilot-chat-textarea",
        'textarea[data-testid*="chat-input"]',
        'textarea[placeholder*="Copilot"]',
        'textarea[placeholder*="Ask"]',
        'textarea[aria-label*="Copilot"]',
        "form textarea",
      ],
      answers: ['[data-testid*="assistant-message"]', '[class*="AssistantMessage"]', '[class*="ChatMessage-module__assistant"]', ".markdown-body"],
      code: ["pre code", "pre"],
    },
    {
      // grok.com: 실제 화면에서 확인하지 못한 추정 선택자. 안 맞으면 GENERIC과 페이지 전체 검색으로 넘어간다.
      id: "grok",
      name: "Grok",
      test: (l) => /(^|\.)grok\.com$/.test(l.hostname),
      input: [
        '.query-bar [contenteditable="true"]',
        'div.tiptap.ProseMirror[contenteditable="true"]',
        'textarea[aria-label*="Grok"]',
        'form [contenteditable="true"]',
        "form textarea",
      ],
      answers: ['[data-testid="assistant-message"]', ".items-start .message-bubble", ".response-content-markdown"],
      code: ["pre code", "pre"],
    },
    {
      // X 안의 Grok(x.com/i/grok). 이것도 추정 선택자다.
      id: "grok-x",
      name: "Grok (X)",
      test: (l) => (l.hostname === "x.com" || l.hostname === "twitter.com") && l.pathname.startsWith("/i/grok"),
      input: ['textarea[placeholder*="Grok"]', 'textarea[placeholder*="Ask"]', "main textarea"],
      answers: [],
      code: ["pre code", "pre"],
    },
  ];

  const GENERIC = {
    id: "generic",
    name: "이 페이지",
    test: () => true,
    input: ['[contenteditable="true"][role="textbox"]', "textarea:not([readonly]):not([disabled])", '[contenteditable="true"]'],
    answers: [],
    code: ["pre code", "pre"],
  };

  const detect = (loc) => SITES.find((s) => s.test(loc)) || GENERIC;

  const OWN = "#ai-sync-ext";
  function visible(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  }
  const editable = (el) =>
    !!el &&
    !el.closest(OWN) &&
    ((el.tagName === "TEXTAREA" && !el.readOnly && !el.disabled) || el.isContentEditable);

  // lastFocused: 사용자가 마지막으로 누른 입력칸(있으면 그걸 먼저 쓴다)
  function findInput(site, lastFocused) {
    if (lastFocused && lastFocused.isConnected && editable(lastFocused) && visible(lastFocused)) return lastFocused;
    for (const sel of [...site.input, ...GENERIC.input]) {
      let els;
      try {
        els = [...document.querySelectorAll(sel)];
      } catch {
        continue;
      }
      els = els.filter((e) => editable(e) && visible(e));
      if (els.length) return els[els.length - 1];
    }
    return null;
  }

  function answerScopes(site) {
    for (const sel of site.answers) {
      try {
        const els = document.querySelectorAll(sel);
        if (els.length) return [...els];
      } catch {}
    }
    return [document];
  }

  g.AiSyncSites = { SITES, GENERIC, detect, findInput, answerScopes, editable };
})(globalThis);
