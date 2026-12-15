const $ = (id) => document.getElementById(id);
const msg = (t) => ($("msg").textContent = t);

chrome.storage.local.get(["project", "url"]).then((s) => {
  $("project").value = s.project || "";
  if (!s.url) msg("먼저 설정에서 Worker 주소와 키를 넣어 주세요.");
});
$("project").onchange = () => chrome.storage.local.set({ project: $("project").value.trim() || "default" });
$("opts").onclick = (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
};

async function run(cmd) {
  await chrome.storage.local.set({ project: $("project").value.trim() || "default" });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return msg("탭을 찾지 못했어요.");
  const r = await chrome.runtime.sendMessage({ type: "runInTab", tabId: tab.id, cmd });
  if (r && r.ok) window.close();
  else msg((r && r.message) || "실행하지 못했어요.");
}
$("insert").onclick = () => run("insert");
$("save").onclick = () => run("save");
