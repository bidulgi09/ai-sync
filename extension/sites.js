// ai-sync 확장: 사이트별 화면 선택자. 사이트가 화면을 바꾸면 여기만 고친다.
// 각 목록은 앞에서부터 시도하고, 맞는 게 없으면 다음 것, 끝까지 없으면 GENERIC(모든 사이트 공통)으로 간다.
//   input   : 채팅 입력창
//   answers : AI 답변 하나하나를 감싸는 요소(블록을 여기서만 찾음). 못 찾으면 페이지 전체에서 찾는다.
//   code    : 답변 안의 코드 블록
//   thread  : 대화 전체를 감싸는 곳(길이 어림용). 옆 목록(지난 대화 제목)이 섞이지 않는 곳일수록 좋다
//   limit   : "한도에 도달" 같은 문구(정규식). 짧은 알림·배너 글에서만 찾는다(guard.js matchLimitText)
// ⚠️ thread·limit은 실제 화면에서 확인하지 못한 추정이다. 문구가 바뀌면 여기만 고친다.
(function (g) {
  // 여러 사이트에 공통으로 나오는 한도 문구
  const LIMIT_COMMON = [
    /\b(you['’]ve|you have) (reached|hit) (the|your) [\w -]{0,30}limit/i,
    /\b(reached|hit) (the|its) maximum (conversation )?length/i,
    /\bmaximum length for this conversation/i,
    /\bconversation (is )?too long/i,
    /(사용량?|메시지|대화) ?한도에 (도달|이르)/,
    /한도를 (초과|모두 사용)/,
    /대화(가|의) (너무 길|최대 길이)/,
  ];

  const SITES = [
    {
      // claude.ai: Claude는 커넥터로 직접 저장하므로(tool) 블록 저장 대신 '싱크 넘겨'를 넣는다. 선택자는 추정.
      id: "claude",
      name: "Claude",
      tool: true,
      test: (l) => l.hostname === "claude.ai",
      input: ['div.ProseMirror[contenteditable="true"]', '[contenteditable="true"][role="textbox"]', "fieldset [contenteditable=\"true\"]"],
      answers: [".font-claude-response", ".font-claude-message", '[data-is-streaming="false"]'],
      code: ["pre code", "pre"],
      thread: ['[data-testid="conversation"]', "main"],
      limit: [/out of (free )?messages/i, /\busage limit/i, /message limit/i],
    },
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
      thread: ["main"],
      limit: [/usage cap/i, /limit for (gpt|o\d|this model)/i, /start a new chat to continue/i],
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
      thread: ["chat-window", "infinite-scroller", "main"],
      limit: [/limit (for|until) (today|tomorrow)/i, /daily limit/i, /try again tomorrow/i],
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
      thread: ['[class*="ChatThread"]', "main"],
      limit: [/(used|run out of|exhausted) (all )?(your )?premium requests/i, /rate limit/i, /monthly (chat )?limit/i],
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
      thread: ["main"],
      limit: [/rate limit/i, /message limit/i, /limit resets/i],
    },
    {
      // X 안의 Grok(x.com/i/grok). 이것도 추정 선택자다.
      id: "grok-x",
      name: "Grok (X)",
      test: (l) => (l.hostname === "x.com" || l.hostname === "twitter.com") && l.pathname.startsWith("/i/grok"),
      input: ['textarea[placeholder*="Grok"]', 'textarea[placeholder*="Ask"]', "main textarea"],
      answers: [],
      code: ["pre code", "pre"],
      thread: ["main"],
      limit: [/rate limit/i, /message limit/i],
    },
  ];

  const GENERIC = {
    id: "generic",
    name: "이 페이지",
    test: () => true,
    input: ['[contenteditable="true"][role="textbox"]', "textarea:not([readonly]):not([disabled])", '[contenteditable="true"]'],
    answers: [],
    code: ["pre code", "pre"],
    thread: ["main"],
    limit: [],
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

  // 이 사이트에서 찾을 한도 문구 전부
  const limitPatterns = (site) => [...(site.limit || []), ...LIMIT_COMMON];

  // 길이 어림용 대화 글. 확장 자신의 화면은 Shadow DOM이라 innerText에 섞이지 않는다.
  function threadText(site) {
    for (const sel of [...(site.thread || []), "main"]) {
      try {
        const el = document.querySelector(sel);
        if (el) return el.innerText || el.textContent || "";
      } catch {}
    }
    return document.body ? document.body.innerText || "" : "";
  }

  g.AiSyncSites = { SITES, GENERIC, LIMIT_COMMON, detect, findInput, answerScopes, editable, limitPatterns, threadText };
})(globalThis);
