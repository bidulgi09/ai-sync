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
export const SHORTCUTS = [
  { name: "Claude", url: "https://claude.ai/new", pull: true },
  { name: "ChatGPT", url: "https://chatgpt.com/" },
  { name: "Copilot", url: "https://github.com/copilot" },
  { name: "Gemini", url: "https://gemini.google.com/app" },
  { name: "Grok", url: "https://grok.com/" },
];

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
export const SW_JS = `const C = "ai-sync-v1";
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
  (s) => `<a class="ai" href="${s.url}" target="_blank" rel="noopener noreferrer" data-ai="${s.name}"${s.pull ? ' data-pull="1"' : ""}>${s.name}</a>`,
).join("");

export const PAGE_HTML = String.raw`<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><title>ai-sync</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#2d5be3">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="ai-sync">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;padding-left:max(16px,env(safe-area-inset-left));padding-right:max(16px,env(safe-area-inset-right));padding-bottom:max(16px,env(safe-area-inset-bottom));color:#222;background:#fafafa}
h1{font-size:20px;margin:0}h2{font-size:16px;margin:22px 0 6px}.top{display:flex;align-items:center;gap:8px;margin-bottom:12px}.top h1{flex:1}
input,textarea,button{font:inherit;box-sizing:border-box}input,textarea{width:100%;padding:8px;border:1px solid #bbb;border-radius:6px;background:#fff;color:inherit}
textarea{min-height:170px;font-family:ui-monospace,monospace;font-size:13px}
button{min-height:40px;padding:8px 14px;margin:6px 6px 0 0;border:0;border-radius:6px;background:#2d5be3;color:#fff;cursor:pointer}
button.alt{background:#666}button.danger{background:#b3261e}button:disabled{opacity:.45;cursor:default}
.row{display:flex;gap:8px}.row>*{flex:1}.hint{font-size:13px;color:#666;margin:4px 0}
.ais{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:8px}
a.ai{display:flex;align-items:center;justify-content:center;min-height:48px;border-radius:8px;background:#fff;border:1px solid #ccd;color:#1d3fae;font-weight:600;text-decoration:none}
a.ai:active{background:#e6ecff}
#histList button{display:block;width:100%;text-align:left;background:#fff;color:#222;border:1px solid #ccd;margin:6px 0 0}
#histList button.on{border-color:#2d5be3;box-shadow:0 0 0 2px #2d5be3 inset}.tag{font-size:12px;background:#2d5be3;color:#fff;border-radius:4px;padding:1px 6px;margin-left:6px}
#diff{white-space:pre-wrap;font:12px/1.45 ui-monospace,monospace;background:#fff;border:1px solid #ccd;border-radius:6px;padding:8px;max-height:50vh;overflow:auto}
#diff .del{background:#fde7e7;color:#8a1c1c}#diff .add{background:#e5f6e8;color:#185c25}#diff .same{color:#888}
#msg{position:sticky;bottom:0;margin-top:14px;padding:10px 12px;border-radius:8px;background:#eef2ff;white-space:pre-wrap;word-break:break-all}#msg:empty{display:none}
@media (max-width:520px){.row{flex-direction:column;gap:4px}button{width:100%;margin-right:0}}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}input,textarea{background:#1b1b1b;border-color:#444}a.ai,#histList button,#diff{background:#1b1b1b;border-color:#444;color:#cfd8ff}#histList button{color:#eee}.hint{color:#aaa}#msg{background:#1d2540}#diff .del{background:#3a1717;color:#f2b8b8}#diff .add{background:#173a20;color:#b8f2c4}}
</style></head><body>
<div class="top"><h1>ai-sync</h1><button id="install" class="alt" hidden>홈 화면에 설치</button></div>
<p id="iosHint" class="hint" hidden>iPhone: 아래 공유 버튼을 누르고 "홈 화면에 추가"를 고르면 앱처럼 깔려요.</p>
<div class="row"><label>키<input id="key" type="password" autocomplete="off" placeholder="SYNC_API_KEY"></label>
<label>프로젝트<input id="project" placeholder="default" autocomplete="off"></label></div>
<button class="alt" id="saveKey">이 기기에 기억</button>

<h2>AI 바로가기</h2>
<div class="ais">${shortcutLinks}</div>
<label class="hint"><input id="copyOnOpen" type="checkbox" style="width:auto" checked> 열 때 최신본 복사(Claude는 '싱크 가져와' 한 줄)</label>

<h2>1. 최신 핸드오프 가져오기</h2>
<button id="load">불러오기</button><button id="copy" class="alt">복사</button>
<textarea id="latest" readonly placeholder="불러오면 여기에 나옵니다. 복사해서 AI에 붙여넣으세요."></textarea>

<h2>2. AI가 만든 블록 저장하기</h2>
<textarea id="block" placeholder="---&#10;source: gemini&#10;project: default&#10;base: (가져온 핸드오프의 updated, 없었으면 none)&#10;---&#10;## 상태&#10;..."></textarea>
<label><input id="force" type="checkbox" style="width:auto"> base 없이 저장(최신본을 확인하고 합쳤을 때만)</label><br>
<button id="save">저장</button>

<h2>3. 이전 버전</h2>
<button id="histLoad" class="alt">목록 보기</button>
<div id="histList"></div><button id="histMore" class="alt" hidden>더 보기</button>
<div id="view" hidden>
<h2 id="viewTitle"></h2>
<button id="viewCopy" class="alt">복사</button><button id="viewDiff" class="alt">지금 것과 비교</button><button id="restore" class="danger">이 버전으로 되돌리기</button>
<p id="diffNote" class="hint" hidden>빨강: 지금 최신본에만 있는 줄 · 초록: 이 버전에만 있는 줄</p>
<div id="diff" hidden></div>
<textarea id="viewText" readonly></textarea>
</div>
<div id="msg" role="status"></div>
<script>
${lineDiff.toString()}
var $ = function (id) { return document.getElementById(id); };
var NL = String.fromCharCode(10);
var params = new URLSearchParams(location.search);
var latestUpdated = null, hist = [], shown = 0, sel = null;
$("key").value = localStorage.getItem("aiSyncKey") || "";
$("project").value = params.get("project") || localStorage.getItem("aiSyncProject") || "";
$("copyOnOpen").checked = localStorage.getItem("aiSyncCopyOnOpen") !== "0";
function msg(t) { $("msg").textContent = t; }
function hdr() { return { authorization: "Bearer " + $("key").value.trim() }; }
function proj() { return $("project").value.trim() || "default"; }
function hasKey() { return !!$("key").value.trim(); }
function updOf(md) { var m = /^updated: (.+)$/m.exec(md || ""); return m ? m[1].trim() : null; }
function fmt(iso) { var d = new Date(iso); return isNaN(d) ? String(iso) : d.toLocaleString("ko-KR", { month: "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit", second: "2-digit" }); }
function pageLink() { return location.origin + "/?project=" + encodeURIComponent(proj()); }

async function getLatest() {
  var r = await fetch("/latest?format=md&project=" + encodeURIComponent(proj()), { headers: hdr() });
  var t = await r.text();
  if (r.status === 404) return { none: true };
  if (!r.ok) throw new Error(r.status === 401 ? "키가 맞지 않아요." : "오류 " + r.status + ": " + t);
  return { text: t };
}
async function load(quiet) {
  if (!hasKey()) { msg("키를 넣어 주세요."); return; }
  if (!quiet) msg("불러오는 중...");
  try {
    var x = await getLatest();
    if (x.none) { $("latest").value = ""; latestUpdated = "none"; msg("아직 저장된 핸드오프가 없어요. 블록의 base는 none으로 쓰세요."); return; }
    $("latest").value = x.text; latestUpdated = updOf(x.text);
    msg(quiet ? "최신본(" + fmt(latestUpdated) + ")을 불러왔어요. 바로가기를 누르면 복사하고 열어요." : "불러왔어요. 복사해서 AI에 붙여넣으세요.");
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

$("saveKey").onclick = function () {
  localStorage.setItem("aiSyncKey", $("key").value.trim());
  localStorage.setItem("aiSyncProject", $("project").value.trim());
  msg("이 기기에 기억했어요. 공용 PC에서는 쓰지 마세요.");
};
$("project").onchange = function () { $("latest").value = ""; latestUpdated = null; $("histList").textContent = ""; $("histMore").hidden = true; $("view").hidden = true; if (hasKey()) load(true); };
$("copyOnOpen").onchange = function () { localStorage.setItem("aiSyncCopyOnOpen", $("copyOnOpen").checked ? "1" : "0"); };
$("load").onclick = function () { load(false); };
$("copy").onclick = function () { if ($("latest").value) copyText($("latest").value, "복사했어요."); else msg("먼저 불러오기를 누르세요."); };

// 바로가기: 링크는 그대로 열리고(앱이 깔려 있으면 앱으로), 누르는 순간 복사한다.
document.querySelectorAll("a.ai").forEach(function (a) {
  a.addEventListener("click", function () {
    if (!$("copyOnOpen").checked) return;
    var name = a.dataset.ai;
    if (a.dataset.pull) {
      var p = proj();
      copyText("싱크 가져와" + (p !== "default" ? " (프로젝트 " + p + ")" : ""), "'싱크 가져와'를 복사했어요. " + name + " 입력창에 붙여넣으세요.");
      return;
    }
    var t = $("latest").value;
    var ok = "최신본을 복사했어요. " + name + " 입력창에 붙여넣으세요.";
    if (t) { copyText(t, ok); return; }
    if (hasKey() && window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      var blob = getLatest().then(function (x) {
        if (x.none) throw new Error("none");
        $("latest").value = x.text; latestUpdated = updOf(x.text);
        return new Blob([x.text], { type: "text/plain" });
      });
      navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(function () { msg(ok); }, function () { msg("복사하지 못했어요. 1번에서 불러온 뒤 다시 눌러 주세요."); });
      return;
    }
    msg("최신본을 아직 안 불러와서 복사하지 않았어요.");
  });
});

$("save").onclick = async function () {
  msg("저장하는 중...");
  var r = await fetch("/paste?project=" + encodeURIComponent(proj()) + ($("force").checked ? "&force=1" : ""), { method: "POST", headers: Object.assign({ "content-type": "text/plain; charset=utf-8" }, hdr()), body: $("block").value });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    $("block").value = "";
    await load(true);
    msg("저장했어요. updated: " + d.updated + NL + "불러오는 곳: " + (d.page || pageLink()) + NL + "다른 AI에서 이어가면 됩니다.");
  } else msg("저장 안 됨 (" + r.status + "): " + (d.error || ""));
};

// ---- 이전 버전 ----
function sourceName(s) { return { claude: "Claude", gpt: "ChatGPT", gemini: "Gemini", copilot: "Copilot", grok: "Grok" }[s] || s; }
async function loadHistory() {
  if (!hasKey()) { msg("키를 넣어 주세요."); return; }
  msg("이전 버전 목록을 불러오는 중...");
  var r = await fetch("/history?project=" + encodeURIComponent(proj()), { headers: hdr() });
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok) { msg("오류 " + r.status + ": " + (d.error || "")); return; }
  hist = d.items || []; latestUpdated = d.updated || "none";
  shown = 0; sel = null; $("histList").textContent = ""; $("view").hidden = true;
  if (!hist.length) { $("histMore").hidden = true; msg("이전 버전이 없어요."); return; }
  more();
  msg(hist.length + "개 버전이 있어요. 하나를 누르면 내용을 볼 수 있어요.");
}
function more() {
  hist.slice(shown, shown + 30).forEach(function (it) {
    var b = document.createElement("button");
    b.textContent = fmt(it.time) + " · " + sourceName(it.source);
    if (it.current) { var s = document.createElement("span"); s.className = "tag"; s.textContent = "지금 최신"; b.appendChild(s); }
    b.onclick = function () { view(it, b); };
    $("histList").appendChild(b);
  });
  shown = Math.min(hist.length, shown + 30);
  $("histMore").hidden = shown >= hist.length;
}
async function view(it, btn) {
  msg("불러오는 중...");
  var r = await fetch("/item?path=" + encodeURIComponent(it.path), { headers: hdr() });
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok) { msg("오류 " + r.status + ": " + (d.error || "")); return; }
  sel = it; sel.content = d.content;
  document.querySelectorAll("#histList button").forEach(function (x) { x.classList.toggle("on", x === btn); });
  $("viewTitle").textContent = fmt(it.time) + " · " + sourceName(it.source) + (it.current ? " (지금 최신)" : "");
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
  var cur = $("latest").value;
  if (!cur) { msg("비교할 최신본이 없어요."); return; }
  var diff = lineDiff(cur, sel.content);
  var box = $("diff"); box.textContent = "";
  if (!diff) { msg("너무 길어서 비교하지 못했어요."); return; }
  var changed = 0;
  diff.forEach(function (x) {
    var line = document.createElement("div");
    line.className = x[0] === "-" ? "del" : x[0] === "+" ? "add" : "same";
    line.textContent = x[0] + " " + x[1];
    if (x[0] !== " ") changed++;
    box.appendChild(line);
  });
  box.hidden = false; $("diffNote").hidden = false;
  msg(changed ? "다른 줄이 " + changed + "개 있어요." : "지금 최신본과 내용이 같아요.");
};
$("restore").onclick = async function () {
  if (!sel || sel.current) return;
  if (!confirm(fmt(sel.time) + " (" + sourceName(sel.source) + ") 버전을 다시 최신본으로 저장할까요?" + NL + "지금 최신본은 지워지지 않고 이전 버전 목록에 남아요.")) return;
  msg("되돌리는 중...");
  var r = await fetch("/restore", { method: "POST", headers: Object.assign({ "content-type": "application/json" }, hdr()), body: JSON.stringify({ project: proj(), path: sel.path, base_updated: latestUpdated || "none" }) });
  var d = await r.json().catch(function () { return {}; });
  if (r.ok) {
    await loadHistory(); await load(true);
    msg("되돌렸어요. 새 updated: " + d.updated + NL + "불러오는 곳: " + (d.page || pageLink()));
  } else if (r.status === 409) {
    await loadHistory();
    msg("그 사이 새로 저장된 게 있어요. 목록을 다시 불러왔으니 확인하고 다시 해 보세요.");
  } else msg("되돌리지 못했어요 (" + r.status + "): " + (d.error || ""));
};

// ---- 홈 화면 앱 ----
var installEvt = null;
window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); installEvt = e; $("install").hidden = false; });
$("install").onclick = async function () { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("install").hidden = true; };
var standalone = (window.matchMedia && matchMedia("(display-mode: standalone)").matches) || navigator.standalone;
if (!standalone && /iPhone|iPad|iPod/.test(navigator.userAgent)) $("iosHint").hidden = false;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(function () {});
if (hasKey()) load(true); else msg("키를 넣고 '이 기기에 기억'을 누르세요.");
</script></body></html>`;
