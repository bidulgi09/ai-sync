// Worker 주소(/)에서 보이는 웹 페이지. 터미널 없이 최신 핸드오프를 복사하고, 앱이 만든 블록을 붙여넣어 저장한다.
// 키는 이 브라우저(localStorage)에만 저장된다.
export const PAGE_HTML = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>ai-sync</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;color:#222;background:#fafafa}
h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:20px 0 6px}
input,textarea,button{font:inherit;box-sizing:border-box}input,textarea{width:100%;padding:8px;border:1px solid #bbb;border-radius:6px;background:#fff}
textarea{min-height:180px;font-family:ui-monospace,monospace;font-size:13px}
button{padding:8px 14px;margin:6px 6px 0 0;border:0;border-radius:6px;background:#2d5be3;color:#fff;cursor:pointer}
button.alt{background:#666}#msg{margin-top:10px;white-space:pre-wrap}.row{display:flex;gap:8px}.row>*{flex:1}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}input,textarea{background:#1b1b1b;color:#eee;border-color:#444}}
</style></head><body>
<h1>ai-sync</h1>
<div class="row"><label>키<input id="key" type="password" autocomplete="off" placeholder="SYNC_API_KEY"></label>
<label>프로젝트<input id="project" placeholder="default"></label></div>
<button class="alt" id="saveKey">이 브라우저에 기억</button>
<h2>1. 최신 핸드오프 가져오기</h2>
<button id="load">불러오기</button><button id="copy" class="alt">복사</button>
<textarea id="latest" readonly placeholder="불러오면 여기에 나옵니다. 복사해서 AI에 붙여넣으세요."></textarea>
<h2>2. AI가 만든 블록 저장하기</h2>
<textarea id="block" placeholder="---&#10;source: gemini&#10;project: default&#10;base: (가져온 핸드오프의 updated, 없었으면 none)&#10;---&#10;## 상태&#10;..."></textarea>
<label><input id="force" type="checkbox" style="width:auto"> base 없이 저장(최신본을 확인하고 합쳤을 때만)</label><br>
<button id="save">저장</button>
<div id="msg"></div>
<script>
const $=id=>document.getElementById(id);
$("key").value=localStorage.getItem("aiSyncKey")||"";$("project").value=localStorage.getItem("aiSyncProject")||"";
const msg=t=>$("msg").textContent=t;
const hdr=()=>({authorization:"Bearer "+$("key").value.trim()});
const proj=()=>($("project").value.trim()||"default");
$("saveKey").onclick=()=>{localStorage.setItem("aiSyncKey",$("key").value.trim());localStorage.setItem("aiSyncProject",$("project").value.trim());msg("이 브라우저에 기억했어요. 공용 PC에서는 쓰지 마세요.")};
$("load").onclick=async()=>{msg("불러오는 중...");const r=await fetch("/latest?format=md&project="+encodeURIComponent(proj()),{headers:hdr()});
 const t=await r.text();if(r.status===404){$("latest").value="";msg("아직 저장된 핸드오프가 없어요. 블록의 base는 none으로 쓰세요.");return}
 if(!r.ok){msg("오류 "+r.status+": "+t);return}$("latest").value=t;msg("불러왔어요. 복사해서 AI에 붙여넣으세요.")};
$("copy").onclick=async()=>{try{await navigator.clipboard.writeText($("latest").value);msg("복사했어요.")}catch(e){$("latest").select();msg("길게 눌러 복사하세요.")}};
$("save").onclick=async()=>{msg("저장하는 중...");const r=await fetch("/paste?project="+encodeURIComponent(proj())+($("force").checked?"&force=1":""),{method:"POST",headers:{...hdr(),"content-type":"text/plain; charset=utf-8"},body:$("block").value});
 const d=await r.json().catch(()=>({}));if(r.ok){$("block").value="";msg("저장했어요. updated: "+d.updated+"\\n다른 AI에서 이어가면 됩니다.")}else msg("저장 안 됨 ("+r.status+"): "+(d.error||""))};
</script></body></html>`;
