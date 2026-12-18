// Worker 주소(/)에서 보이는 웹 페이지(폰 홈 화면에 앱처럼 깔 수 있음).
// - AI 바로가기: 누르면 최신 핸드오프를 복사하고 그 AI를 연다.
// - 최신 핸드오프 가져오기, AI가 만든 블록 저장하기
// - 이전 버전: 예전 핸드오프 보기, 지금 것과 비교, 되돌리기(새 저장으로. 이력은 지우지 않는다)
// 키는 이 브라우저(localStorage)에만 저장된다. 주소·manifest·서비스 워커에는 키가 들어가지 않는다.
// 아래 PAGE_HTML은 String.raw라서 백슬래시를 그대로 쓴다. 페이지 스크립트에 백틱과 달러+중괄호는 쓰지 않는다.

// 두 글을 줄 단위로 비교한다. [기호, 줄] 목록: " " 같음, "-" a에만, "+" b에만. 너무 길면 null.
export function lineDiff(a, b) {
  const A = String(a).split("\n");
  const B = String(b).split("\n");
  const n = A.length;
  const m = B.length;
  if (n * m > 4000000) return null;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      out.push([" ", A[i]]);
      i++;
      j++;
    } else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) out.push(["-", A[i++]]);
    else out.push(["+", B[j++]]);
  }
  while (i < n) out.push(["-", A[i++]]);
  while (j < m) out.push(["+", B[j++]]);
  return out;
}

// AI 바로가기. pull=true는 커넥터로 직접 가져오는 곳이라 본문 대신 '싱크 가져와' 한 줄을 복사한다.
// src는 핸드오프의 source 이름(분담 담당과 같음). color는 페이지에서 구분용 점 색(각 회사 로고는 쓰지 않는다).
export const SHORTCUTS = [
  { name: "Claude", src: "claude", url: "https://claude.ai/new", pull: true, color: "#d97757" },
  { name: "ChatGPT", src: "gpt", url: "https://chatgpt.com/", color: "#10a37f" },
  { name: "Copilot", src: "copilot", url: "https://github.com/copilot", color: "#8250df" },
  { name: "Gemini", src: "gemini", url: "https://gemini.google.com/app", color: "#4285f4" },
  { name: "Grok", src: "grok", url: "https://grok.com/", color: "#6b7280" },
];

// 지침 만들기: 지침 원본에 이 Worker 주소와 체크포인트를 채운다(키는 넣지 않는다). 페이지 스크립트에도 그대로 들어간다.
export function fillTemplate(t, origin, checkpoint) {
  var text = String(t.text || "");
  var addr = String(origin || "").replace(/\/+$/, "");
  text = text.replace(/^ai-sync 주소: https:\/\/여기에-내-Worker-주소$/m, "ai-sync 주소: " + addr);
  text = text.replace(/^\(한 번만 내 Worker 주소로 고쳐 둔다\. 키는 절대 적지 않는다\.[^\n]*\)$/m, "(키는 절대 적지 않는다.)");
  if (/^(매단계|큰단계|한도근처|끔)$/.test(checkpoint || "")) text = text.replace(/^체크포인트: (매단계|큰단계|한도근처|끔)$/m, "체크포인트: " + checkpoint);
  if (t.kind === "paste") text = text.replace(/^# [^\n]*\n(\n?> [^\n]*\n)*\n*/, "");
  var extra = t.extraText ? String(t.extraText).replace(/https:\/\/ai-sync\.YOUR-SUBDOMAIN\.workers\.dev/g, addr) : "";
  return { text: text, extra: extra };
}

// 압축 없는 zip(스킬 올리기용). files: [{name, data(Uint8Array)}]. 이름이 /로 끝나면 폴더.
export function zipStore(files) {
  var table = [];
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  function crc(d) {
    var x = 0xffffffff;
    for (var i = 0; i < d.length; i++) x = table[(x ^ d[i]) & 255] ^ (x >>> 8);
    return (x ^ 0xffffffff) >>> 0;
  }
  var enc = new TextEncoder();
  var parts = [];
  var central = [];
  var offset = 0;
  function u16(v) { return [v & 255, (v >>> 8) & 255]; }
  function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
  files.forEach(function (f) {
    var name = enc.encode(f.name);
    var data = f.data || new Uint8Array(0);
    var dir = /\/$/.test(f.name);
    var sum = crc(data);
    var common = [].concat(u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(sum), u32(data.length), u32(data.length), u16(name.length), u16(0));
    var local = new Uint8Array([].concat(u32(0x04034b50), common));
    parts.push(local, name, data);
    central.push(new Uint8Array([].concat(u32(0x02014b50), u16(20), common, u16(0), u16(0), u16(0), u32(dir ? 0x10 : 0), u32(offset))), name);
    offset += local.length + name.length + data.length;
  });
  var cdSize = central.reduce(function (a, b) { return a + b.length; }, 0);
  var end = new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cdSize), u32(offset), u16(0)));
  var all = parts.concat(central, [end]);
  var out = new Uint8Array(all.reduce(function (a, b) { return a + b.length; }, 0));
  var pos = 0;
  all.forEach(function (b) { out.set(b, pos); pos += b.length; });
  return out;
}

export const MANIFEST = JSON.stringify({
  name: "ai-sync",
  short_name: "ai-sync",
  description: "AI 사이 작업 핸드오프: 가져오기, 저장, 이전 버전",
  lang: "ko",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#fafafa",
  theme_color: "#2d5be3",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

// 서비스 워커: 페이지 껍데기와 아이콘만 저장해 둔다(오프라인이면 마지막 페이지를 보여 줌).
// API 응답(핸드오프 본문, 키가 붙은 요청)은 저장하지 않는다.
export const SW_JS = `const C = "ai-sync-v2";
const SHELL = ["/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const r = e.request;
  if (r.method !== "GET") return;
  const u = new URL(r.url);
  if (u.origin !== location.origin) return;
  if (r.mode === "navigate" && u.pathname === "/") {
    e.respondWith(
      fetch(r)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(C).then((c) => c.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/")),
    );
  } else if (SHELL.includes(u.pathname)) {
    e.respondWith(caches.match(u.pathname).then((m) => m || fetch(r)));
  }
});
`;

const shortcutLinks = SHORTCUTS.map(
  (s) =>
    `<a class="ai" href="${s.url}" target="_blank" rel="noopener noreferrer" data-ai="${s.name}"${s.pull ? ' data-pull="1"' : ""}><i class="dot" style="background:${s.color}"></i>${s.name}</a>`,
).join("");

export const PAGE_HTML = String.raw`<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><title>ai-sync</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#2d5be3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0f1115" media="(prefers-color-scheme: dark)">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="ai-sync">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<style>
:root{--bg:#f4f5f8;--card:#fff;--line:#e3e6ee;--text:#1b1f2a;--sub:#667085;--accent:#2d5be3;--accent-2:#e9efff;--ok:#1f8a4c;--ok-2:#e6f5ec;--bad:#c0362c;--bad-2:#fdecea;--field:#fff;--shadow:0 1px 2px rgba(16,24,40,.06),0 1px 3px rgba(16,24,40,.08);--r:14px}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a21;--line:#2a2f3a;--text:#e8eaf0;--sub:#9aa3b2;--accent:#6d8dff;--accent-2:#1d2540;--ok:#5fd08f;--ok-2:#143022;--bad:#ff8a80;--bad-2:#3a1717;--field:#11141a;--shadow:none}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:15px/1.55 system-ui,-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;background:var(--bg);color:var(--text)}
.wrap{max-width:820px;margin:0 auto;padding:0 16px;padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right))}
header.bar{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:saturate(1.4) blur(10px);-webkit-backdrop-filter:saturate(1.4) blur(10px);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}
.brand{display:flex;align-items:center;gap:10px;padding:12px 0 8px}
.logo{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,var(--accent),#8b5cf6);display:grid;place-items:center;color:#fff;font-weight:700;font-size:14px}
.brand h1{font-size:18px;margin:0;flex:1;letter-spacing:-.01em}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:999px;padding:5px 12px;font-size:13px;cursor:pointer;min-height:32px}
.chip b{font-weight:600}
nav.tabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;padding-bottom:8px}
nav.tabs::-webkit-scrollbar{display:none}
nav.tabs button{flex:none;border:0;background:transparent;color:var(--sub);padding:7px 12px;border-radius:999px;font:inherit;font-size:14px;cursor:pointer;min-height:36px}
nav.tabs button.on{background:var(--accent);color:#fff;font-weight:600}
main{padding:16px 0 120px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow);padding:16px;margin-bottom:14px}
.card h2{font-size:16px;margin:0 0 4px;letter-spacing:-.01em}
.card .lead{color:var(--sub);font-size:13.5px;margin:0 0 12px}
.hint{color:var(--sub);font-size:13px;margin:6px 0 0}
label.f{display:block;font-size:13px;color:var(--sub);margin-bottom:10px}
label.f>span{display:block;margin-bottom:4px}
input,textarea,select,button{font:inherit;color:inherit}
input[type=text],input[type=password],input:not([type]),textarea,select{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:10px;background:var(--field);color:var(--text);outline:none}
input:focus,textarea:focus,select:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-2)}
textarea{min-height:180px;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.btns{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:8px 16px;border-radius:10px;border:1px solid transparent;background:var(--accent);color:#fff;font-weight:600;cursor:pointer;text-decoration:none}
.btn.ghost{background:var(--card);color:var(--text);border-color:var(--line)}
.btn.danger{background:var(--bad)}
.btn:disabled{opacity:.45;cursor:default}
.check{display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--sub);margin:8px 0}
.check input{width:18px;height:18px;accent-color:var(--accent)}
.ais{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px}
a.ai{display:flex;align-items:center;gap:10px;min-height:52px;padding:0 14px;border-radius:12px;background:var(--field);border:1px solid var(--line);color:var(--text);font-weight:600;text-decoration:none}
a.ai:active{transform:scale(.98)}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;flex:none}
.meta{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}
.pill{font-size:12px;border-radius:999px;padding:2px 9px;background:var(--accent-2);color:var(--accent);font-weight:600}
.pill.gray{background:var(--bg);color:var(--sub)}
.pill.bad{background:var(--bad-2);color:var(--bad)}
#failBox{margin:0 0 10px;font-size:13.5px}#failBox summary{cursor:pointer;color:var(--bad);font-weight:600}#failBox ul{margin:6px 0 0;padding-left:20px}#failBox li{margin:2px 0}
input[type=file]{width:100%;padding:10px;border:1px dashed var(--line);border-radius:10px;background:var(--field);margin-bottom:10px}
.files button{display:flex;width:100%;justify-content:space-between;gap:8px;text-align:left;background:var(--field);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:9px 12px;margin:6px 0 0;cursor:pointer;font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.files small{color:var(--sub)}
.preview{margin:10px 0 0}.preview img{display:block;max-width:100%;max-height:70vh;margin:0 auto;border-radius:10px;border:1px solid var(--line);background:var(--field)}
.preview figcaption{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;color:var(--sub);font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.sum{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin:4px 0 14px}
.sum div{border:1px solid var(--line);border-radius:12px;padding:8px 10px;background:var(--field);font-size:13px}
.sum b{display:flex;align-items:center;gap:6px;font-size:14px}
.sum small{color:var(--sub)}
.task{display:grid;grid-template-columns:auto 132px 1fr auto auto;align-items:center;gap:8px;padding:8px 0;border-top:1px solid var(--line)}
.task:first-child{border-top:0}
.task select{padding:7px 8px}
.task input[type=text]{padding:7px 10px}
.task .x{border:0;background:transparent;color:var(--sub);font-size:20px;line-height:1;width:36px;height:36px;border-radius:8px;cursor:pointer}
.task .x:hover{background:var(--bad-2);color:var(--bad)}
.task .done{display:flex;align-items:center;gap:4px;font-size:12.5px;color:var(--sub);white-space:nowrap}
.task .done input{width:18px;height:18px;accent-color:var(--ok)}
.task.is-done input[type=text]{text-decoration:line-through;color:var(--sub)}
.task.is-cancel input[type=text]{text-decoration:line-through;color:var(--sub);opacity:.7}
.task.draft input[type=text]{border-style:dashed}
.task .res{grid-column:3/-1;font-size:12.5px;color:var(--ok);margin-top:-4px}
.adds{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
.adds button{display:inline-flex;align-items:center;gap:6px;border:1px dashed var(--line);background:transparent;color:var(--text);border-radius:999px;padding:6px 12px;min-height:36px;cursor:pointer;font-size:13.5px}
.adds button:hover{border-color:var(--accent);color:var(--accent)}
.roles .rrow{display:grid;grid-template-columns:110px 1fr;align-items:center;gap:10px;margin-bottom:8px}
.roles .rrow span{display:flex;align-items:center;gap:8px;font-weight:600;font-size:14px}
.seg{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
.seg button{border:1px solid var(--line);background:var(--field);color:var(--text);border-radius:999px;padding:6px 14px;min-height:36px;cursor:pointer;font-size:14px;display:inline-flex;align-items:center;gap:6px}
.seg button.on{border-color:var(--accent);background:var(--accent-2);color:var(--accent);font-weight:600}
.cps{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px;margin-bottom:12px}
.cps label{display:block;border:1px solid var(--line);border-radius:12px;padding:10px 12px;cursor:pointer;background:var(--field)}
.cps label:has(input:checked){border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-2)}
.cps input{accent-color:var(--accent);margin-right:6px}
.cps small{display:block;color:var(--sub);font-size:12.5px;margin-top:2px}
pre.box{white-space:pre-wrap;word-break:break-word;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--field);border:1px solid var(--line);border-radius:10px;padding:10px;margin:8px 0 0;max-height:46vh;overflow:auto}
.count{font-size:12.5px;color:var(--sub);text-align:right;margin-top:4px}.count.over{color:var(--bad);font-weight:600}
.hist button{display:flex;width:100%;align-items:center;gap:8px;text-align:left;background:var(--field);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:6px 0 0;cursor:pointer;min-height:44px}
.hist button.on{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-2)}
#diff div{padding:0 4px;border-radius:3px}#diff .del{background:var(--bad-2);color:var(--bad)}#diff .add{background:var(--ok-2);color:var(--ok)}#diff .same{color:var(--sub)}
#msg{position:fixed;left:50%;transform:translateX(-50%);bottom:max(16px,env(safe-area-inset-bottom));width:min(92vw,560px);z-index:9;padding:12px 14px;border-radius:12px;background:#1b1f2a;color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.25);white-space:pre-wrap;word-break:break-word;font-size:14px}
#msg:empty{display:none}
@media (prefers-color-scheme:dark){#msg{background:#e8eaf0;color:#11141a}}
[hidden]{display:none!important}
@media (max-width:560px){.grid2{grid-template-columns:1fr}.task{grid-template-columns:auto 1fr auto auto}.task select{grid-column:2/3}.task input[type=text]{grid-column:1/-1;order:5}.task .res{grid-column:1/-1;order:6}.roles .rrow{grid-template-columns:1fr}.btns .btn{flex:1}}
</style></head><body>
<header class="bar"><div class="wrap">
<div class="brand"><div class="logo">ai</div><h1>ai-sync</h1>
<button class="chip" id="projChip" title="키와 프로젝트">프로젝트 <b id="projName">default</b></button>
<button class="chip" id="install" hidden>홈 화면에 설치</button></div>
<nav class="tabs" id="tabs">
<button data-tab="home">홈</button><button data-tab="tasks">할 일 나누기</button><button data-tab="save">저장</button><button data-tab="hist">이전 버전</button><button data-tab="settings">설정</button><button data-tab="guide">지침 만들기</button>
</nav></div></header>

<div class="wrap"><main>
<section class="card" id="connect" hidden>
<h2>연결</h2><p class="lead">Worker 키와 프로젝트 이름. 이 기기에만 저장돼요.</p>
<div class="grid2"><label class="f"><span>키</span><input id="key" type="password" autocomplete="off" placeholder="SYNC_API_KEY"></label>
<label class="f"><span>프로젝트</span><input id="project" placeholder="default" autocomplete="off"></label></div>
<div class="btns"><button class="btn" id="saveKey">이 기기에 기억</button><button class="btn ghost" id="closeConnect">닫기</button></div>
<p class="hint" id="iosHint" hidden>iPhone: 아래 공유 버튼 → "홈 화면에 추가"를 누르면 앱처럼 깔려요.</p>
</section>

<div data-page="home">
<section class="card"><h2>AI 바로가기</h2><p class="lead">누르면 최신본을 복사하고 그 AI를 열어요. Claude는 커넥터로 직접 가져와서 '싱크 가져와' 한 줄만 복사해요.</p>
<div class="ais">${shortcutLinks}</div>
<label class="check"><input id="copyOnOpen" type="checkbox" checked> 열 때 복사하기</label></section>
<section class="card"><h2>최신 핸드오프</h2>
<div class="meta" id="latestMeta"></div>
<details id="failBox" hidden><summary id="failSum"></summary><ul id="failList"></ul></details>
<div class="btns"><button class="btn" id="load">새로 불러오기</button><button class="btn ghost" id="copy">복사</button></div>
<textarea id="latest" readonly placeholder="불러오면 여기에 나와요. 끝에 웹 설정(체크포인트·분담 규칙)이 붙어 있어요."></textarea></section>
</div>

<div data-page="tasks" hidden>
<section class="card"><h2>할 일 나누기</h2>
<p class="lead">AI를 추가하고 칸에 할 일을 적으면 돼요. 같은 AI를 여러 번 넣어도 돼요. 각 AI는 가져올 때 자기 칸만 하고 끝나면 표시해서 저장해요.</p>
<div class="sum" id="sum"></div>
<div id="taskList"></div>
<div class="adds" id="adds"></div>
<div class="btns"><button class="btn ghost" id="taskReload">새로 불러오기</button></div>
<p class="hint">칸에 적고 Enter(또는 다른 곳을 누르면) 바로 저장돼요. 빈 칸은 저장되지 않아요.</p></section>
</div>

<div data-page="save" hidden>
<section class="card"><h2>AI가 만든 블록 저장</h2><p class="lead">ChatGPT·Gemini·Copilot·Grok이 준 블록을 붙여넣고 저장하세요. 그 사이 다른 AI가 저장했으면 알아서 합쳐요.</p>
<textarea id="block" placeholder="---&#10;source: gemini&#10;project: default&#10;base: (가져온 핸드오프의 updated, 없었으면 none)&#10;---&#10;## 상태&#10;..."></textarea>
<label class="check"><input id="force" type="checkbox"> base 없이 저장(최신본을 확인하고 합쳤을 때만)</label>
<div class="btns"><button class="btn" id="save">저장</button></div></section>
<section class="card"><h2>파일 올리기</h2><p class="lead">ChatGPT·Gemini·Copilot·Grok이 만든 코드·문서·그림을 files/에 저장해요. 핸드오프 '파일' 목록에 경로가 들어가서 다음 AI가 찾아 쓸 수 있어요. 글 파일은 50만 자까지, 그림은 png·jpg·webp·gif 한 장 5MB까지.</p>
<input type="file" id="upFile" multiple>
<label class="f"><span>또는 내용 붙여넣기(폰에서 편해요)</span><textarea id="upText" style="min-height:110px" placeholder="AI가 준 코드를 붙여넣으세요. 첫 줄이 '# file: app.py'면 이름을 알아서 채워요."></textarea></label>
<div class="grid2"><label class="f"><span>저장 이름(파일 하나일 때)</span><input id="upName" autocomplete="off" placeholder="예: app.py 또는 src/app.py"></label>
<label class="f"><span>한 줄 설명(선택)</span><input id="upNote" maxlength="120" autocomplete="off" placeholder="예: 로그인 화면 코드"></label></div>
<label class="check"><input id="upLink" type="checkbox" checked> 핸드오프 '파일' 목록에 넣기</label>
<div class="btns"><button class="btn" id="upSave">파일 저장</button><button class="btn ghost" id="upList">올린 파일 보기</button></div>
<div class="files" id="upFiles"></div>
<figure class="preview" id="upPrev" hidden><img id="upImg" alt=""><figcaption><span id="upCap"></span><button class="btn ghost" id="upCopyPath" type="button">경로 복사</button></figcaption></figure></section>
</div>

<div data-page="hist" hidden>
<section class="card"><h2>이전 버전</h2><p class="lead">저장할 때마다 남아요. 골라서 보고, 비교하고, 되돌릴 수 있어요.</p>
<div class="btns"><button class="btn ghost" id="histLoad">목록 보기</button></div>
<div class="hist" id="histList"></div><div class="btns"><button class="btn ghost" id="histMore" hidden>더 보기</button></div></section>
<section class="card" id="view" hidden><h2 id="viewTitle"></h2>
<div class="btns"><button class="btn ghost" id="viewCopy">복사</button><button class="btn ghost" id="viewDiff">지금 것과 비교</button><button class="btn danger" id="restore">이 버전으로 되돌리기</button></div>
<p id="diffNote" class="hint" hidden>빨강: 지금 최신본에만 있는 줄 · 초록: 이 버전에만 있는 줄</p>
<pre class="box" id="diff" hidden></pre>
<textarea id="viewText" readonly></textarea></section>
</div>

<div data-page="settings" hidden>
<section class="card"><h2>설정</h2><p class="lead">여기서 바꾸면 AI가 다음에 가져올 때 바로 적용돼요. 지침을 다시 붙여넣을 필요가 없어요.</p>
<label class="f"><span>미리 저장(체크포인트)</span></label>
<div class="cps" id="cps"></div>
<label class="f"><span>AI별 잘하는 일(담당 정할 때 참고)</span></label>
<div class="roles" id="roles"></div>
<p class="hint">비워 두면 그 AI는 쓰지 않는 걸로 알려 줘요.</p>
<label class="f" style="margin-top:12px"><span>모든 AI에게 추가로 할 말(선택, 1,000자까지)</span><textarea id="extra" style="min-height:90px;font-family:inherit;font-size:14px" placeholder="예: 답은 한국어로, 코드 주석도 한국어로"></textarea></label>
<div class="btns"><button class="btn" id="setSave">설정 저장</button><button class="btn ghost" id="setDefault">기본값으로</button></div>
<label class="f"><span>AI에게 붙는 글 미리 보기</span></label><pre class="box" id="setPreview"></pre></section>
</div>

<div data-page="guide" hidden>
<section class="card"><h2>지침 만들기</h2><p class="lead">이 Worker 주소와 지금 설정을 채운 지침을 만들어요. 키는 들어가지 않아요. 처음 한 번만 붙여넣으면 이후 설정은 자동이에요.</p>
<div class="seg" id="guideSeg"></div>
<p class="hint" id="guideHow"></p>
<textarea id="guideText" readonly></textarea>
<div class="count" id="guideCount"></div>
<div class="btns"><button class="btn" id="guideCopy">복사</button><button class="btn ghost" id="guideDown" hidden>파일 받기</button></div>
<div id="guideExtraBox" hidden><label class="f"><span>Actions 스키마</span></label><textarea id="guideExtra" readonly></textarea>
<div class="btns"><button class="btn ghost" id="guideExtraCopy">스키마 복사</button></div></div></section>
</div>
</main></div>
<div id="msg" role="status"></div>
<script>
${lineDiff.toString()}
${fillTemplate.toString()}
${zipStore.toString()}
var SHORTCUTS = ${JSON.stringify(SHORTCUTS)};
var $ = function (id) { return document.getElementById(id); };
var NL = String.fromCharCode(10);
var AIS = ["claude", "gpt", "gemini", "copilot", "grok"];
var NAMES = { claude: "Claude", gpt: "ChatGPT", gemini: "Gemini", copilot: "Copilot", grok: "Grok", web: "웹" };
var COLORS = {}; SHORTCUTS.forEach(function (s) { COLORS[s.src] = s.color; });
var params = new URLSearchParams(location.search);
var latestUpdated = null, hist = [], shown = 0, sel = null, board = { tasks: [] }, drafts = [], draftId = 0, settings = null, defaults = null, templates = null, guideId = "chatgpt", msgTimer = null;
$("key").value = localStorage.getItem("aiSyncKey") || "";
$("project").value = params.get("project") || localStorage.getItem("aiSyncProject") || "";
$("copyOnOpen").checked = localStorage.getItem("aiSyncCopyOnOpen") !== "0";
function msg(t, stay) { clearTimeout(msgTimer); $("msg").textContent = t || ""; if (t && !stay) msgTimer = setTimeout(function () { $("msg").textContent = ""; }, 6000); }
function hdr(json) { var h = { authorization: "Bearer " + $("key").value.trim() }; if (json) h["content-type"] = "application/json"; return h; }
function proj() { return $("project").value.trim() || "default"; }
function hasKey() { return !!$("key").value.trim(); }
function needKey() { if (hasKey()) return false; $("connect").hidden = false; msg("키를 넣고 '이 기기에 기억'을 누르세요."); return true; }
function updOf(md) { var m = /^updated: (.+)$/m.exec(md || ""); return m ? m[1].trim() : null; }
function srcOf(md) { var m = /^source: (.+)$/m.exec(md || ""); return m ? m[1].trim() : null; }
function fmt(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString("ko-KR", { month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }); }
function pageLink() { return location.origin + "/?project=" + encodeURIComponent(proj()); }
function name(s) { return NAMES[s] || s || "담당 없음"; }
function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function dot(ai) { var d = el("i", "dot"); d.style.background = COLORS[ai] || "#9aa3b2"; return d; }
function stripSettings(t) { var i = String(t || "").indexOf(NL + "## ai-sync 설정"); return (i < 0 ? String(t || "") : t.slice(0, i)).replace(/\s+$/, "") + NL; }
async function api(path, opt) {
  var r = await fetch(path, opt || { headers: hdr() });
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error(r.status === 401 ? "키가 맞지 않아요." : (d.error || "오류 " + r.status));
  return d;
}

// ---- 탭 ----
var loaded = {};
function showTab(t) {
  if (!document.querySelector('[data-page="' + t + '"]')) t = "home";
  document.querySelectorAll("[data-page]").forEach(function (p) { p.hidden = p.dataset.page !== t; });
  document.querySelectorAll("#tabs button").forEach(function (b) { b.classList.toggle("on", b.dataset.tab === t); });
  if (location.hash.slice(1) !== t) history.replaceState(null, "", location.pathname + location.search + "#" + t);
  if (!hasKey() && t !== "guide") return;
  if (t === "tasks" && !loaded.tasks) loadTasks();
  if (t === "settings" && !loaded.settings) loadSettings();
  if (t === "guide" && !loaded.guide) loadGuide();
}
document.querySelectorAll("#tabs button").forEach(function (b) { b.onclick = function () { showTab(b.dataset.tab); }; });

// ---- 연결 ----
function setProjName() { $("projName").textContent = proj(); }
setProjName();
$("projChip").onclick = function () { $("connect").hidden = !$("connect").hidden; };
$("closeConnect").onclick = function () { $("connect").hidden = true; };
$("saveKey").onclick = function () {
  localStorage.setItem("aiSyncKey", $("key").value.trim());
  localStorage.setItem("aiSyncProject", $("project").value.trim());
  $("connect").hidden = true; loaded = {};
  msg("이 기기에 기억했어요. 공용 PC에서는 쓰지 마세요.");
  load(true); showTab(location.hash.slice(1) || "home");
};
$("project").onchange = function () {
  setProjName(); $("latest").value = ""; $("latestMeta").textContent = ""; latestUpdated = null; setFails(""); $("upFiles").textContent = "";
  $("histList").textContent = ""; $("histMore").hidden = true; $("view").hidden = true; drafts = []; loaded.tasks = false;
  if (hasKey()) { load(true); var cur = location.hash.slice(1); if (cur === "tasks") loadTasks(); }
};

// ---- 최신본 ----
async function getLatest() {
  var r = await fetch("/latest?format=md&project=" + encodeURIComponent(proj()), { headers: hdr() });
  var t = await r.text();
  if (r.status === 404) return { none: true, text: /^NONE/.test(t) ? t : "" };
  if (!r.ok) throw new Error(r.status === 401 ? "키가 맞지 않아요." : "오류 " + r.status + ": " + t);
  return { text: t };
}
// 핸드오프 본문에서 한 섹션의 목록 줄("- ...")을 꺼낸다(웹 설정 부분은 빼고).
function sectionItems(md, title) {
  var out = [], on = false;
  stripSettings(md).split(NL).forEach(function (line) {
    var h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) { on = h[1] === title; return; }
    if (on && line.trim()) out.push(line.replace(/^\s*[-*]\s+/, "").trim());
  });
  return out;
}
function setFails(md) {
  var items = md ? sectionItems(md, "안 된 것") : [];
  $("failBox").hidden = !items.length; $("failList").textContent = "";
  $("failSum").textContent = "안 된 것 " + items.length + "개 (다시 하지 않게 AI에게 넘어가요)";
  items.forEach(function (t) { $("failList").appendChild(el("li", null, t)); });
  if (items.length) $("latestMeta").appendChild(el("span", "pill bad", "안 된 것 " + items.length));
}
function setLatest(x) {
  $("latest").value = x.text || "";
  var m = $("latestMeta"); m.textContent = "";
  setFails(x.none ? "" : x.text);
  if (x.none) { latestUpdated = "none"; m.appendChild(el("span", "pill gray", "아직 저장된 핸드오프 없음")); return; }
  latestUpdated = updOf(x.text);
  var s = srcOf(x.text);
  var p = el("span", "pill"); p.textContent = fmt(latestUpdated); m.appendChild(p);
  if (s) { var q = el("span", "pill gray"); q.appendChild(dot(s)); q.appendChild(document.createTextNode(" " + name(s) + "가 저장")); q.style.display = "inline-flex"; q.style.alignItems = "center"; m.appendChild(q); }
  setFails(x.text);
}
async function load(quiet) {
  if (needKey()) return;
  if (!quiet) msg("불러오는 중...");
  try {
    var x = await getLatest(); setLatest(x);
    if (!quiet) msg(x.none ? "아직 저장된 핸드오프가 없어요. 블록의 base는 none으로 쓰세요." : "불러왔어요. 복사해서 AI에 붙여넣으세요.");
  } catch (e) { msg(e.message); }
}
function fallbackCopy(t, ok) {
  var ta = document.createElement("textarea");
  ta.value = t; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta); ta.select();
  var good = false; try { good = document.execCommand("copy"); } catch (e) {}
  ta.remove();
  msg(good ? ok : "복사하지 못했어요. 칸을 길게 눌러 복사하세요.");
}
function copyText(t, ok) {
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(function () { msg(ok); }, function () { fallbackCopy(t, ok); });
  else fallbackCopy(t, ok);
}
$("copyOnOpen").onchange = function () { localStorage.setItem("aiSyncCopyOnOpen", $("copyOnOpen").checked ? "1" : "0"); };
$("load").onclick = function () { load(false); };
$("copy").onclick = function () { if ($("latest").value) copyText($("latest").value, "복사했어요."); else msg("먼저 새로 불러오기를 누르세요."); };

// 바로가기: 링크는 그대로 열리고(앱이 깔려 있으면 앱으로), 누르는 순간 복사한다.
document.querySelectorAll("a.ai").forEach(function (a) {
  a.addEventListener("click", function () {
    if (!$("copyOnOpen").checked) return;
    var nm = a.dataset.ai;
    if (a.dataset.pull) {
      var p = proj();
      copyText("싱크 가져와" + (p !== "default" ? " (프로젝트 " + p + ")" : ""), "'싱크 가져와'를 복사했어요. " + nm + " 입력창에 붙여넣으세요.");
      return;
    }
    var t = $("latest").value;
    var ok = "최신본을 복사했어요. " + nm + " 입력창에 붙여넣으세요.";
    if (t) { copyText(t, ok); return; }
    if (hasKey() && window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      var blob = getLatest().then(function (x) {
        setLatest(x);
        if (!x.text) throw new Error("none");
        return new Blob([x.text], { type: "text/plain" });
      });
      navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(function () { msg(ok); }, function () { msg("복사하지 못했어요. 홈에서 새로 불러오기를 누른 뒤 다시 눌러 주세요."); });
      return;
    }
    msg("최신본을 아직 안 불러와서 복사하지 않았어요.");
  });
});

// ---- 블록 저장 ----
$("save").onclick = async function () {
  if (needKey()) return;
  msg("저장하는 중...", true);
  var r = await fetch("/paste?project=" + encodeURIComponent(proj()) + ($("force").checked ? "&force=1" : ""), { method: "POST", headers: Object.assign({ "content-type": "text/plain; charset=utf-8" }, hdr()), body: $("block").value });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    $("block").value = ""; loaded.tasks = false;
    await load(true);
    var extra = (d.merged ? NL + "그 사이 다른 저장이 있어서 합쳐서 저장했어요." : "") + (d.kept ? NL + "블록에 빠진 다른 AI 할 일 " + d.kept + "개는 그대로 남겨 뒀어요." : "") + (d.replaced ? NL + "다른 AI 할 일 " + d.replaced + "개는 고쳐 쓴 것으로 보고 옛 줄을 뺐어요." : "");
    msg("저장했어요. " + fmt(d.updated) + extra + NL + "불러오는 곳: " + (d.page || pageLink()), true);
  } else msg("저장 안 됨 (" + r.status + "): " + (d.error || ""), true);
};

// ---- 파일 올리기 ----
var MAX_UP = 500000, MAX_IMG = 5 * 1024 * 1024;
var IMG_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
// 첫 줄 주석 "file: app.py"(또는 "파일: ...")에서 이름을 읽는다.
function nameFromText(t) { var m = /^\s*(?:#|\/\/|--|;|<!--|\/\*|\*)?\s*(?:file|파일|filename)\s*[:：]\s*([^\s*>]+)/i.exec(String(t || "").split(NL)[0] || ""); return m ? m[1] : ""; }
$("upFile").onchange = function () { var f = $("upFile").files; if (f.length === 1 && !$("upName").value.trim()) $("upName").value = f[0].name; };
$("upText").addEventListener("input", function () { if (!$("upName").value.trim()) { var n = nameFromText($("upText").value); if (n) $("upName").value = n; } });
function extOfName(n) { var m = /\.([a-z0-9]+)$/i.exec(n || ""); return m ? m[1].toLowerCase() : ""; }
function isImgExt(e) { return e === "png" || e === "jpg" || e === "jpeg" || e === "webp" || e === "gif"; }
// 앞 바이트로 그림 종류(서버와 같은 규칙)
function sniffImg(b) {
  function at(i, a) { for (var j = 0; j < a.length; j++) if (b[i + j] !== a[j]) return false; return true; }
  if (b.length >= 8 && at(0, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (b.length >= 3 && at(0, [255, 216, 255])) return "image/jpeg";
  if (b.length >= 6 && at(0, [71, 73, 70, 56]) && (b[4] === 55 || b[4] === 57) && b[5] === 97) return "image/gif";
  if (b.length >= 12 && at(0, [82, 73, 70, 70]) && at(8, [87, 69, 66, 80])) return "image/webp";
  return null;
}
function toB64(bytes) { var s = ""; for (var i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768)); return btoa(s); }
function kb(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + "MB" : Math.max(1, Math.round(n / 1024)) + "KB"; }
// 파일 하나를 읽어 {name, content, encoding}. 그림이면 base64, 이름 확장자를 실제 종류에 맞춘다(다르면 물어봄).
async function readUp(file, nm) {
  var bytes = new Uint8Array(await file.arrayBuffer());
  var mime = sniffImg(bytes);
  if (mime) {
    if (bytes.length > MAX_IMG) throw new Error(nm + ": 그림이 너무 커요(" + kb(bytes.length) + "). 한 장 5MB까지예요");
    var want = IMG_EXT[mime], e = extOfName(nm);
    var ok = e === want || (want === "jpg" && e === "jpeg");
    if (!isImgExt(e)) nm = nm + "." + want;
    else if (!ok) {
      var fixed = nm.slice(0, nm.length - e.length) + want;
      if (!confirm(nm + "은 실제로 " + want.toUpperCase() + " 그림이에요. " + fixed + " 이름으로 올릴까요?")) throw new Error(nm + ": 이름과 그림 종류가 달라서 안 올렸어요");
      nm = fixed;
    }
    return { name: nm, content: toB64(bytes), encoding: "base64", size: bytes.length };
  }
  if (isImgExt(extOfName(nm)) || /^image\//.test(file.type || "")) throw new Error(nm + ": 그림은 png·jpg·webp·gif만 올릴 수 있어요(아이폰 HEIC·SVG는 안 돼요)");
  if (bytes.length > MAX_UP * 4) throw new Error(nm + ": 너무 커요(50만 자까지)");
  var t;
  try { t = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (err) { throw new Error(nm + ": 글(텍스트) 파일도, png·jpg·webp·gif 그림도 아니에요. zip 같은 파일은 올릴 수 없어요"); }
  if (t.indexOf(String.fromCharCode(0)) >= 0) throw new Error(nm + ": 글(텍스트) 파일이 아니에요");
  if (t.length > MAX_UP) throw new Error(nm + ": 너무 커요(50만 자까지)");
  return { name: nm, content: t };
}
async function upload(job, overwrite) {
  var body = { project: proj(), name: job.name, content: job.content, note: $("upNote").value.trim(), from: "web", link: $("upLink").checked, overwrite: !!overwrite };
  if (job.encoding) body.encoding = job.encoding;
  var r = await fetch("/file", { method: "POST", headers: hdr(true), body: JSON.stringify(body) });
  var d = await r.json().catch(function () { return {}; });
  if (r.status === 409 && !overwrite && /이미 있/.test(d.error || "")) {
    if (confirm(job.name + " 파일이 이미 있어요. 덮어쓸까요?")) return upload(job, true);
    return { skipped: true };
  }
  if (!r.ok) throw new Error(job.name + ": " + (r.status === 401 ? "키가 맞지 않아요." : r.status === 413 && !d.error ? "너무 커요." : d.error || "오류 " + r.status));
  return d;
}
$("upSave").onclick = async function () {
  if (needKey()) return;
  var files = [].slice.call($("upFile").files || []), text = $("upText").value, nm = $("upName").value.trim();
  if (!files.length && !text.trim()) { msg("파일을 고르거나 내용을 붙여넣으세요."); return; }
  if (text.trim() && !nm) { msg("붙여넣은 내용의 저장 이름을 적어 주세요(예: app.py)."); return; }
  var jobs = files.map(function (f) { return { name: files.length === 1 && nm && !text.trim() ? nm : f.name, file: f }; });
  if (text.trim()) jobs.push({ name: nm, text: text });
  var done = [], fail = [];
  msg("저장하는 중...", true);
  for (var i = 0; i < jobs.length; i++) {
    try {
      var job = jobs[i].file ? await readUp(jobs[i].file, jobs[i].name) : { name: jobs[i].name, content: jobs[i].text };
      if (jobs.length > 1) msg("저장하는 중... (" + (i + 1) + "/" + jobs.length + ") " + job.name, true);
      var d = await upload(job, false);
      if (!d.skipped) done.push(d);
    } catch (e) { fail.push(e.message); }
  }
  if (done.length) { $("upFile").value = ""; $("upText").value = ""; $("upName").value = ""; await load(true); listFiles(true); }
  var linked = done.filter(function (d) { return d.linked; }).length;
  msg((done.length ? "저장했어요: " + done.map(function (d) { return d.rel; }).join(", ") + (linked ? NL + "핸드오프 '파일' 목록에 넣었어요. AI가 다음에 가져갈 때 보여요." : NL + "아직 이 프로젝트 핸드오프가 없어 목록에는 안 넣었어요.") : "") + (fail.length ? NL + "안 됨: " + fail.join(NL) : ""), true);
};
var prevUrl = "", prevRel = "";
// 그림 보기: 키는 헤더로 보내고 받은 그림을 이 페이지 안에서만 보여 준다(주소에 키 없음).
async function showImage(rel) {
  msg("그림 불러오는 중...");
  try {
    var r = await fetch("/raw?path=" + encodeURIComponent(rel), { headers: hdr() });
    if (!r.ok) { var d = await r.json().catch(function () { return {}; }); throw new Error(d.error || "오류 " + r.status); }
    var blob = await r.blob();
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    prevUrl = URL.createObjectURL(blob); prevRel = rel;
    $("upImg").src = prevUrl; $("upImg").alt = rel;
    $("upCap").textContent = rel + " · " + kb(blob.size);
    $("upPrev").hidden = false; $("upPrev").scrollIntoView({ behavior: "smooth", block: "nearest" });
    msg("");
  } catch (e) { msg(rel + ": " + e.message); }
}
$("upCopyPath").onclick = function () { if (prevRel) copyText(prevRel, "경로를 복사했어요: " + prevRel); };
async function listFiles(quiet) {
  if (needKey()) return;
  var box = $("upFiles"); box.textContent = "";
  try {
    var d = await api("/items?prefix=" + encodeURIComponent("files/" + proj()));
    var items = (d.items || []).filter(function (i) { return i.type === "file"; });
    if (!items.length) { if (!quiet) msg("아직 올린 파일이 없어요."); return; }
    items.forEach(function (it) {
      var rel = it.path.replace(/^sync\//, "");
      var img = isImgExt(extOfName(rel));
      var b = el("button"); b.appendChild(el("span", null, rel)); b.appendChild(el("small", null, kb(it.size || 0) + (img ? " · 그림 보기" : " · 경로 복사")));
      b.onclick = img ? function () { showImage(rel); } : function () { copyText(rel, "경로를 복사했어요: " + rel); };
      box.appendChild(b);
    });
  } catch (e) { msg(e.message); }
}
$("upList").onclick = function () { listFiles(false); };

// ---- 할 일 나누기 ----
async function loadTasks() {
  if (needKey()) return;
  try { setBoard(await api("/tasks?project=" + encodeURIComponent(proj()))); loaded.tasks = true; }
  catch (e) { msg(e.message); }
}
function setBoard(d) { board = d || { tasks: [] }; renderBoard(); }
function ownerSelect(value, withNone) {
  var s = el("select"); s.setAttribute("aria-label", "담당 AI");
  AIS.forEach(function (a) { var o = el("option", null, NAMES[a]); o.value = a; s.appendChild(o); });
  if (withNone) { var o = el("option", null, "담당 없음"); o.value = "none"; s.appendChild(o); }
  s.value = value || "none";
  return s;
}
function renderBoard() {
  var tasks = board.tasks || [];
  var sum = $("sum"); sum.textContent = "";
  AIS.forEach(function (a) {
    var mine = tasks.filter(function (t) { return t.owner === a; });
    var open = mine.filter(function (t) { return t.status === "open"; }).length;
    var done = mine.filter(function (t) { return t.status === "done"; }).length;
    if (!mine.length) return;
    var c = el("div"); var b = el("b"); b.appendChild(dot(a)); b.appendChild(document.createTextNode(NAMES[a])); c.appendChild(b);
    c.appendChild(el("small", null, "남은 일 " + open + " · 끝 " + done)); sum.appendChild(c);
  });
  sum.hidden = !sum.children.length;
  if (!tasks.length && !drafts.length) drafts.push({ id: ++draftId, owner: "claude", text: "" });
  var list = $("taskList"); list.textContent = "";
  tasks.forEach(function (t) { list.appendChild(taskRow(t)); });
  drafts.forEach(function (d) { list.appendChild(draftRow(d)); });
  var adds = $("adds"); adds.textContent = "";
  adds.appendChild(el("span", "hint", "AI 추가:"));
  AIS.forEach(function (a) {
    var b = el("button"); b.type = "button"; b.appendChild(dot(a)); b.appendChild(document.createTextNode("+ " + NAMES[a]));
    b.onclick = function () { var d = { id: ++draftId, owner: a, text: "" }; drafts.push(d); renderBoard(); var inp = document.querySelector('[data-draft="' + d.id + '"]'); if (inp) inp.focus(); };
    adds.appendChild(b);
  });
}
async function taskOp(op) {
  try {
    var d = await api("/task", { method: "POST", headers: hdr(true), body: JSON.stringify(Object.assign({ project: proj() }, op)) });
    setBoard(d); latestUpdated = d.updated; $("latest").value = ""; return true;
  } catch (e) { msg(e.message, true); return false; }
}
function onEnter(inp) { inp.addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); inp.blur(); } }); }
function taskRow(t) {
  var row = el("div", "task" + (t.status === "done" ? " is-done" : t.status === "cancel" ? " is-cancel" : ""));
  row.appendChild(dot(t.owner));
  var s = ownerSelect(t.owner, !t.owner); row.appendChild(s);
  s.onchange = function () { taskOp({ op: "set", key: t.key, owner: s.value }); };
  var inp = el("input"); inp.type = "text"; inp.value = t.text; inp.maxLength = 300; row.appendChild(inp);
  onEnter(inp);
  inp.addEventListener("change", function () {
    var v = inp.value.trim();
    if (v === t.text) return;
    if (!v) { inp.value = t.text; msg("지우려면 오른쪽 ×를 누르세요."); return; }
    taskOp({ op: "set", key: t.key, text: v });
  });
  var dl = el("label", "done"); var cb = el("input"); cb.type = "checkbox"; cb.checked = t.status === "done";
  dl.appendChild(cb); dl.appendChild(document.createTextNode(t.status === "cancel" ? "취소됨" : "끝")); row.appendChild(dl);
  cb.onchange = function () { taskOp({ op: "set", key: t.key, status: cb.checked ? "done" : "open" }); };
  var x = el("button", "x", "×"); x.type = "button"; x.title = "지우기"; row.appendChild(x);
  x.onclick = function () { if (confirm("이 할 일을 지울까요?" + NL + t.text)) taskOp({ op: "remove", key: t.key }); };
  if (t.result) row.appendChild(el("div", "res", "→ " + t.result));
  return row;
}
function draftRow(d) {
  var row = el("div", "task draft");
  var dd = dot(d.owner); row.appendChild(dd);
  var s = ownerSelect(d.owner, false); row.appendChild(s);
  s.onchange = function () { d.owner = s.value; dd.style.background = COLORS[d.owner]; };
  var inp = el("input"); inp.type = "text"; inp.value = d.text; inp.maxLength = 300; inp.placeholder = "할 일을 적고 Enter"; inp.dataset.draft = d.id; row.appendChild(inp);
  onEnter(inp);
  inp.oninput = function () { d.text = inp.value; };
  inp.addEventListener("change", async function () {
    var v = inp.value.trim();
    if (!v || d.busy) return;
    d.busy = true;
    var ok = await taskOp({ op: "add", owner: d.owner, text: v });
    d.busy = false;
    if (ok) { drafts = drafts.filter(function (x) { return x !== d; }); renderBoard(); msg(NAMES[d.owner] + "에게 맡겼어요."); }
  });
  row.appendChild(el("span"));
  var x = el("button", "x", "×"); x.type = "button"; x.title = "칸 빼기"; row.appendChild(x);
  x.onclick = function () { drafts = drafts.filter(function (y) { return y !== d; }); renderBoard(); };
  return row;
}
$("taskReload").onclick = loadTasks;

// ---- 이전 버전 ----
async function loadHistory() {
  if (needKey()) return;
  msg("이전 버전 목록을 불러오는 중...");
  var d;
  try { d = await api("/history?project=" + encodeURIComponent(proj())); } catch (e) { msg(e.message); return; }
  hist = d.items || []; latestUpdated = d.updated || "none";
  shown = 0; sel = null; $("histList").textContent = ""; $("view").hidden = true;
  if (!hist.length) { $("histMore").hidden = true; msg("이전 버전이 없어요."); return; }
  more();
  msg(hist.length + "개 버전이 있어요. 하나를 누르면 내용을 볼 수 있어요.");
}
function more() {
  hist.slice(shown, shown + 30).forEach(function (it) {
    var b = el("button"); b.type = "button";
    b.appendChild(dot(it.source));
    b.appendChild(el("span", null, fmt(it.time) + " · " + name(it.source)));
    if (it.current) b.appendChild(el("span", "pill", "지금 최신"));
    b.onclick = function () { view(it, b); };
    $("histList").appendChild(b);
  });
  shown = Math.min(hist.length, shown + 30);
  $("histMore").hidden = shown >= hist.length;
}
async function view(it, btn) {
  msg("불러오는 중...");
  var d;
  try { d = await api("/item?path=" + encodeURIComponent(it.path)); } catch (e) { msg(e.message); return; }
  sel = it; sel.content = d.content;
  document.querySelectorAll("#histList button").forEach(function (x) { x.classList.toggle("on", x === btn); });
  $("viewTitle").textContent = fmt(it.time) + " · " + name(it.source) + (it.current ? " (지금 최신)" : "");
  $("viewText").value = d.content;
  $("restore").disabled = !!it.current;
  $("diff").hidden = true; $("diffNote").hidden = true;
  $("view").hidden = false; $("view").scrollIntoView({ behavior: "smooth", block: "start" });
  msg(it.current ? "지금 최신본과 같은 버전이에요." : "이 버전을 다시 쓰려면 '이 버전으로 되돌리기'를 누르세요.");
}
$("histLoad").onclick = loadHistory;
$("histMore").onclick = more;
$("viewCopy").onclick = function () { if (sel) copyText(sel.content, "이 버전을 복사했어요."); };
$("viewDiff").onclick = async function () {
  if (!sel) return;
  if (!$("latest").value) await load(true);
  if (latestUpdated === "none" || !$("latest").value) { msg("비교할 최신본이 없어요."); return; }
  var diff = lineDiff(stripSettings($("latest").value), stripSettings(sel.content));
  var box = $("diff"); box.textContent = "";
  if (!diff) { msg("너무 길어서 비교하지 못했어요."); return; }
  var changed = 0;
  diff.forEach(function (x) {
    var line = el("div", x[0] === "-" ? "del" : x[0] === "+" ? "add" : "same", x[0] + " " + x[1]);
    if (x[0] !== " ") changed++;
    box.appendChild(line);
  });
  box.hidden = false; $("diffNote").hidden = false;
  msg(changed ? "다른 줄이 " + changed + "개 있어요." : "지금 최신본과 내용이 같아요.");
};
$("restore").onclick = async function () {
  if (!sel || sel.current) return;
  if (!confirm(fmt(sel.time) + " (" + name(sel.source) + ") 버전을 다시 최신본으로 저장할까요?" + NL + "지금 최신본은 지워지지 않고 이전 버전 목록에 남아요.")) return;
  msg("되돌리는 중...", true);
  var r = await fetch("/restore", { method: "POST", headers: hdr(true), body: JSON.stringify({ project: proj(), path: sel.path, base_updated: latestUpdated || "none" }) });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    loaded.tasks = false; await loadHistory(); await load(true);
    msg("되돌렸어요. " + fmt(d.updated) + NL + "불러오는 곳: " + (d.page || pageLink()), true);
  } else if (r.status === 409) {
    await loadHistory();
    msg("그 사이 새로 저장된 게 있어요. 목록을 다시 불러왔으니 확인하고 다시 해 보세요.", true);
  } else msg("되돌리지 못했어요 (" + r.status + "): " + (d.error || ""), true);
};

// ---- 설정 ----
var CP_HELP = { "매단계": "작업 하나 끝날 때마다 저장", "큰단계": "큰 덩어리가 끝날 때마다 저장", "한도근처": "대화가 길어졌을 때만 저장", "끔": "미리 저장 안 함" };
function fillSettings(s) {
  var cps = $("cps"); cps.textContent = "";
  Object.keys(CP_HELP).forEach(function (k) {
    var l = el("label"); var r = el("input"); r.type = "radio"; r.name = "cp"; r.value = k; r.checked = s.checkpoint === k;
    l.appendChild(r); l.appendChild(document.createTextNode(k)); l.appendChild(el("small", null, CP_HELP[k])); cps.appendChild(l);
  });
  var roles = $("roles"); roles.textContent = "";
  AIS.forEach(function (a) {
    var row = el("div", "rrow"); var sp = el("span"); sp.appendChild(dot(a)); sp.appendChild(document.createTextNode(NAMES[a])); row.appendChild(sp);
    var inp = el("input"); inp.type = "text"; inp.maxLength = 120; inp.value = (s.roles || {})[a] || ""; inp.dataset.role = a; inp.placeholder = "비우면 쓰지 않음"; row.appendChild(inp);
    roles.appendChild(row);
  });
  $("extra").value = s.extra || "";
}
function readSettingsForm() {
  var cp = document.querySelector('input[name="cp"]:checked');
  var roles = {};
  document.querySelectorAll("[data-role]").forEach(function (i) { roles[i.dataset.role] = i.value.trim(); });
  return { checkpoint: cp ? cp.value : "큰단계", roles: roles, extra: $("extra").value };
}
async function loadSettings() {
  if (needKey()) return;
  try {
    var d = await api("/settings");
    settings = d.settings; defaults = d.defaults; fillSettings(settings); $("setPreview").textContent = d.preview || ""; loaded.settings = true;
    if (templates) renderGuide();
  } catch (e) { msg(e.message); }
}
$("setSave").onclick = async function () {
  if (needKey()) return;
  try {
    var d = await api("/settings", { method: "PUT", headers: hdr(true), body: JSON.stringify({ settings: readSettingsForm() }) });
    settings = d.settings; fillSettings(settings); $("setPreview").textContent = d.preview || ""; $("latest").value = "";
    if (templates) renderGuide();
    msg("저장했어요. AI가 다음에 가져올 때부터 적용돼요.");
  } catch (e) { msg(e.message, true); }
};
$("setDefault").onclick = function () { if (defaults) { fillSettings(defaults); msg("기본값을 채웠어요. '설정 저장'을 눌러야 적용돼요."); } };

// ---- 지침 만들기 ----
async function loadGuide() {
  try {
    if (!templates) templates = (await api("/templates")).templates || [];
    if (!settings && hasKey()) { try { var d = await api("/settings"); settings = d.settings; defaults = d.defaults; } catch (e) {} }
    loaded.guide = true; renderGuide();
  } catch (e) { msg(e.message); }
}
function curTemplate() { return (templates || []).filter(function (t) { return t.id === guideId; })[0] || (templates || [])[0]; }
function renderGuide() {
  var seg = $("guideSeg"); seg.textContent = "";
  (templates || []).forEach(function (t) {
    var b = el("button"); b.type = "button"; b.className = t.id === guideId ? "on" : "";
    var src = { chatgpt: "gpt", "gpt-actions": "gpt" }[t.id] || t.id;
    b.appendChild(dot(src)); b.appendChild(document.createTextNode(t.name));
    b.onclick = function () { guideId = t.id; renderGuide(); };
    seg.appendChild(b);
  });
  var t = curTemplate(); if (!t) return;
  var f = fillTemplate(t, location.origin, settings && settings.checkpoint);
  $("guideHow").textContent = t.how;
  $("guideText").value = f.text;
  var n = Array.from(f.text).length;
  var c = $("guideCount"); c.textContent = n.toLocaleString("ko-KR") + "자" + (t.limit ? " / " + t.limit.toLocaleString("ko-KR") + "자까지" : ""); c.classList.toggle("over", !!t.limit && n > t.limit);
  $("guideDown").hidden = !t.download;
  $("guideDown").textContent = t.kind === "zip" ? "스킬 zip 받기" : "파일 받기";
  $("guideExtraBox").hidden = !f.extra; $("guideExtra").value = f.extra;
}
function download(name, bytes, type) {
  var a = el("a"); a.href = URL.createObjectURL(new Blob([bytes], { type: type })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
$("guideCopy").onclick = function () { var t = curTemplate(); if (t) copyText($("guideText").value, t.name + " 지침을 복사했어요. " + t.how); };
$("guideExtraCopy").onclick = function () { copyText($("guideExtra").value, "스키마를 복사했어요."); };
$("guideDown").onclick = function () {
  var t = curTemplate(); if (!t || !t.download) return;
  var data = new TextEncoder().encode($("guideText").value);
  if (t.kind === "zip") {
    var dir = t.zipPath.split("/")[0] + "/";
    download(t.download, zipStore([{ name: dir }, { name: t.zipPath, data: data }]), "application/zip");
  } else download(t.download, data, "text/markdown");
  msg(t.download + "를 받았어요. " + t.how);
};

// ---- 홈 화면 앱 ----
var installEvt = null;
window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; $("install").hidden = false; });
$("install").onclick = async function () { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("install").hidden = true; };
var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone;
if (!standalone && /iPhone|iPad|iPod/.test(navigator.userAgent)) $("iosHint").hidden = false;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(function () {});
if (hasKey()) load(true); else { $("connect").hidden = false; msg("키를 넣고 '이 기기에 기억'을 누르세요.", true); }
showTab(location.hash.slice(1) || "home");
</script></body></html>`;
