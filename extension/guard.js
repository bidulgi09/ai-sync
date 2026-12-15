// ai-sync 확장: "토큰 부족 전 자동 핸드오프" 판단. DOM·chrome API를 쓰지 않아 node 테스트에서도 돈다.
// 화면 스크립트(content.js), 서비스 워커(background.js), 설정 화면(options.js)이 같이 쓴다.
// AI는 남은 토큰을 정확히 볼 수 없고 확장도 마찬가지다. 여기 숫자는 모두 "어림"이다.
(function (g) {
  // 순서를 정할 수 있는 AI들. 새 대화 주소는 "다음 AI 열기"에 쓴다.
  const AIS = [
    { id: "claude", name: "Claude", newChat: "https://claude.ai/new", tool: true },
    { id: "chatgpt", name: "ChatGPT", newChat: "https://chatgpt.com/" },
    { id: "gemini", name: "Gemini", newChat: "https://gemini.google.com/app" },
    { id: "grok", name: "Grok", newChat: "https://grok.com/" },
    { id: "copilot", name: "GitHub Copilot", newChat: "https://github.com/copilot" },
  ];
  const AI_IDS = AIS.map((a) => a.id);

  // 기본값. 사이트별 한도(토큰)는 요금제·모델마다 달라서 일부러 넉넉히 작게 잡은 추정치다. 설정에서 바꾼다.
  const DEFAULTS = {
    autoSave: false, // 켜면 새로 나온 블록을 묻지 않고 저장(체크포인트 포함)
    warnPct: 70, // 이만큼 차면 "지금 넘겨 두세요" 안내
    limitPct: 90, // 이만큼 차거나 한도 문구가 보이면 limitAction
    limitAction: "save", // warn: 안내만 / save: 블록 저장 / next: 저장하고 다음 AI 열기
    detectLimitText: true, // "한도에 도달" 같은 문구를 보면 한도로 본다
    nextOrder: "claude, chatgpt, gemini, grok, copilot",
    checkpoint: "", // ""면 AI 지침의 체크포인트 줄대로. 매단계 / 큰단계 / 한도근처 / 끔
    limits: { claude: 180000, chatgpt: 32000, gemini: 32000, grok: 128000, copilot: 64000, generic: 32000 },
  };
  const ACTIONS = ["warn", "save", "next"];
  const CHECKPOINTS = ["", "매단계", "큰단계", "한도근처", "끔"];

  const num = (v, lo, hi, d) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= lo && n <= hi ? n : d;
  };

  // 저장소에서 읽은 값(없거나 이상한 값 포함)을 쓸 수 있는 설정으로 만든다.
  function normalizeSettings(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    const limits = {};
    for (const [k, d] of Object.entries(DEFAULTS.limits)) limits[k] = num(r.limits && r.limits[k], 1000, 10000000, d);
    const warnPct = num(r.warnPct, 10, 100, DEFAULTS.warnPct);
    const limitPct = Math.max(warnPct, num(r.limitPct, 10, 100, DEFAULTS.limitPct));
    return {
      autoSave: r.autoSave === true,
      warnPct,
      limitPct,
      limitAction: ACTIONS.includes(r.limitAction) ? r.limitAction : DEFAULTS.limitAction,
      detectLimitText: r.detectLimitText !== false,
      nextOrder: parseOrder(r.nextOrder).join(", "),
      checkpoint: CHECKPOINTS.includes(r.checkpoint) ? r.checkpoint : "",
      limits,
    };
  }

  // "Claude > gpt, 제미나이" 같은 글을 [claude, chatgpt, gemini, ...]로. 빠진 AI는 뒤에 기본 순서대로 붙인다.
  const ALIAS = { gpt: "chatgpt", openai: "chatgpt", 챗지피티: "chatgpt", 지피티: "chatgpt", 클로드: "claude", 제미나이: "gemini", 그록: "grok", 코파일럿: "copilot", "grok-x": "grok" };
  function parseOrder(text) {
    const src = typeof text === "string" && text.trim() ? text : DEFAULTS.nextOrder;
    const out = [];
    for (const w of src.toLowerCase().split(/[\s,>→\/|]+/)) {
      const id = ALIAS[w] || w;
      if (AI_IDS.includes(id) && !out.includes(id)) out.push(id);
    }
    for (const id of AI_IDS) if (!out.includes(id)) out.push(id);
    return out;
  }

  // 지금 사이트 다음 차례 AI. 지금 사이트가 목록에 없으면 첫째.
  function nextAi(currentId, order) {
    const list = parseOrder(order);
    const cur = ALIAS[currentId] || currentId;
    const pick = list.find((id) => id !== cur) || null;
    return pick ? AIS.find((a) => a.id === pick) : null;
  }

  // 글 길이로 토큰 어림. 한글 1글자 ≈ 1토큰, 그 밖의 글자 ≈ 0.3토큰, 공백은 셈하지 않는다.
  // (이 레포의 긴 핸드오프·코드 파일을 o200k로 잰 값에 맞춘 수치. 모델마다 다르니 ±30%쯤으로 본다.)
  function estimateTokens(text) {
    const s = String(text || "");
    let hangul = 0;
    let cjk = 0;
    let space = 0;
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (c >= 0xac00 && c <= 0xd7a3) hangul++;
      else if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x4e00 && c <= 0x9fff)) cjk++;
      else if (c === 32 || c === 10 || c === 9 || c === 13 || c === 160) space++;
    }
    const other = [...s].length - hangul - cjk - space;
    return Math.round(hangul * 1.0 + cjk * 1.2 + other * 0.3);
  }

  const siteKey = (siteId) => (siteId === "grok-x" ? "grok" : siteId in DEFAULTS.limits ? siteId : "generic");

  // 지금 대화가 어디쯤인지: ok / warn / limit
  function stageOf(tokens, siteId, settings) {
    const s = settings || normalizeSettings({});
    const limit = s.limits[siteKey(siteId)];
    const pct = Math.round((tokens / limit) * 100);
    const stage = pct >= s.limitPct ? "limit" : pct >= s.warnPct ? "warn" : "ok";
    return { tokens, limit, pct, stage };
  }

  // 한도 문구 찾기. 너무 긴 글(답변 본문 같은 것)은 보지 않는다: 답변에서 "한도"를 이야기해도 오인하지 않게.
  function matchLimitText(text, patterns) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    if (!t || t.length > 400) return null;
    for (const re of patterns || []) if (re.test(t)) return t.slice(0, 160);
    return null;
  }

  // 한도에서 무엇을 할지 정한다(화면 동작은 content.js가 한다).
  //   trigger: "estimate"(어림이 한도 %를 넘음) | "text"(한도 문구가 보임)
  //   hasBlock: 아직 저장 안 한, 다 쓰인 넘기기 블록이 화면에 있는지
  //   toolSite: Claude처럼 AI가 도구로 직접 저장하는 곳인지
  // 결과 steps(순서대로): notice(알림) / askHandoff(입력창에 '싱크 넘겨' 넣기, 블록이 나오면 then대로)
  //   save(바로 저장) / confirmSave(저장 버튼) / openNext(다음 AI 열기) / offerNext·offerSave·offerAsk(버튼만 보여 주기)
  function planAtLimit({ trigger, hasBlock, toolSite, settings }) {
    const s = settings || normalizeSettings({});
    const canSend = trigger !== "text"; // 한도 문구가 떴으면 그 대화엔 더 보낼 수 없다고 본다
    if (s.limitAction === "warn") return { steps: ["notice", hasBlock ? "offerSave" : canSend ? "offerAsk" : "offerNext"] };
    if (hasBlock && !toolSite) {
      const save = s.autoSave ? "save" : "confirmSave";
      return { steps: s.limitAction === "next" ? [save, s.autoSave ? "openNext" : "offerNext"] : [save] };
    }
    if (canSend) return { steps: ["askHandoff"], then: s.limitAction };
    // 더 보낼 수 없고 새 블록도 없다: 마지막 저장본으로 다음 AI에서 이어간다.
    return { steps: ["notice", s.limitAction === "next" && s.autoSave ? "openNext" : "offerNext"] };
  }

  // 다음 AI 입력창에 넣을 설정 한 줄(체크포인트를 지침과 다르게 쓰고 싶을 때만)
  const settingLine = (s) => (s && s.checkpoint ? `ai-sync 설정: 체크포인트=${s.checkpoint}` : "");

  g.AiSyncGuard = { AIS, DEFAULTS, ACTIONS, CHECKPOINTS, normalizeSettings, parseOrder, nextAi, estimateTokens, stageOf, matchLimitText, planAtLimit, settingLine, siteKey };
})(globalThis);
