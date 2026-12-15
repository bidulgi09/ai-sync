import { normalizeUrl, originPattern, checkHealth, fetchLatest } from "./api.js";

const $ = (id) => document.getElementById(id);
const msg = (t, cls = "") => {
  $("msg").textContent = t;
  $("msg").className = cls;
};

chrome.storage.local.get(["url", "key", "project", "showButton"]).then((s) => {
  $("url").value = s.url || "";
  $("key").value = s.key || "";
  $("project").value = s.project || "";
  $("showButton").checked = s.showButton !== false;
});

$("save").onclick = () => {
  let origin;
  try {
    origin = normalizeUrl($("url").value);
  } catch (e) {
    return msg(e.message, "err");
  }
  const key = $("key").value.trim();
  if (!key) return msg("키를 넣어 주세요.", "err");
  // 권한 요청은 버튼을 누른 그 순간에 해야 크롬이 허용 창을 띄운다(이 주소 하나만 요청).
  chrome.permissions.request({ origins: [originPattern(origin)] }).then(async (granted) => {
    if (!granted) return msg("Worker 주소 접근을 허용해야 쓸 수 있어요.", "err");
    // 예전에 허용한 다른 주소는 거둔다(필요한 주소 하나만 남김).
    const { url: old } = await chrome.storage.local.get("url");
    if (old && old !== origin) await chrome.permissions.remove({ origins: [originPattern(old)] }).catch(() => {});
    await chrome.storage.local.set({
      url: origin,
      key,
      project: $("project").value.trim() || "default",
      showButton: $("showButton").checked,
    });
    $("url").value = origin;
    msg("저장했어요. 연결 확인을 눌러 보세요.", "ok");
  });
};

$("test").onclick = async () => {
  const s = await chrome.storage.local.get(["url", "key", "project"]);
  if (!s.url || !s.key) return msg("먼저 저장해 주세요.", "err");
  msg("확인하는 중...");
  const h = await checkHealth(s);
  if (!h.ok) return msg(h.message, "err");
  const l = await fetchLatest(s);
  if (!l.ok) return msg(`Worker ${h.version}에는 닿았지만: ${l.message}`, "err");
  msg(
    l.none
      ? `연결됨 (Worker ${h.version}). 프로젝트 ${l.project}에는 아직 핸드오프가 없어요.`
      : `연결됨 (Worker ${h.version}). 프로젝트 ${l.project} 최신본 updated ${l.updated}`,
    "ok",
  );
};
