// ai-sync 확장: 서비스 워커. Worker 주소와 키를 가진 유일한 곳이다(chrome.storage.local, 동기화 안 함, 기록 안 함).
// 화면 스크립트(content.js)는 여기에 "최신본 줘", "이 블록 저장해"만 요청한다.
import { fetchLatest, saveBlock, saveFile, insertTextFor, mergeTextFor } from "./api.js";
import "./guard.js"; // globalThis.AiSyncGuard (자동 핸드오프 설정·판단)

const G = globalThis.AiSyncGuard;
const CONTENT_FILES = ["block.js", "sites.js", "guard.js", "content.js"];
const SETTING_KEYS = ["autoSave", "warnPct", "limitPct", "limitAction", "detectLimitText", "nextOrder", "checkpoint", "limits"];
const handoffSettings = async () => G.normalizeSettings(await chrome.storage.local.get(SETTING_KEYS));

// "다음 AI 열기"로 연 탭: 열리면 최신본을 넣는다(2분 안에 열린 것만). 서비스 워커가 쉬어도 남게 session 저장소에 둔다.
async function takePending(tabId) {
  if (tabId == null) return false;
  const k = `pending_${tabId}`;
  const v = (await chrome.storage.session.get(k))[k];
  if (v == null) return false;
  await chrome.storage.session.remove(k);
  return Date.now() - v < 120000;
}

// 가능하면 화면 스크립트가 저장소를 직접 못 읽게 한다(키는 background·설정 화면만 다룸).
try {
  chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch?.(() => {});
} catch {}

async function settings() {
  const s = await chrome.storage.local.get(["url", "key", "project"]);
  if (!s.url || !s.key) throw Object.assign(new Error("확장 설정에서 Worker 주소와 키를 먼저 넣어 주세요."), { code: "settings" });
  const granted = await chrome.permissions.contains({ origins: [`${s.url}/*`] });
  if (!granted) throw Object.assign(new Error("Worker 주소 접근 권한이 없어요. 확장 설정에서 다시 저장해 주세요."), { code: "settings" });
  return { url: s.url, key: s.key, project: s.project || "default" };
}

const isExtensionPage = (sender) => !sender.tab && typeof sender.url === "string" && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);

async function handle(msg, sender) {
  switch (msg && msg.type) {
    case "ui": {
      const s = await chrome.storage.local.get(["project", "showButton"]);
      return {
        ok: true,
        project: s.project || "default",
        showButton: s.showButton !== false,
        settings: await handoffSettings(),
        pending: await takePending(sender.tab && sender.tab.id),
      };
    }
    case "latest": {
      const s = await settings();
      const r = await fetchLatest(s);
      if (!r.ok) return r;
      if (msg.merge && r.none) return { ok: false, message: "저장된 최신본이 없어요." };
      return { ...r, insertText: msg.merge ? mergeTextFor(r) : insertTextFor(r, G.settingLine(await handoffSettings())) };
    }
    case "askLine": {
      // 입력창에 넣을 한 줄: '싱크 넘겨' 또는 (Claude처럼 직접 가져오는 곳) '싱크 가져와'
      const { project = "default" } = await chrome.storage.local.get("project");
      const p = project && project !== "default" ? ` (프로젝트 ${project})` : "";
      const line = G.settingLine(await handoffSettings());
      return { ok: true, text: msg.kind === "pull" ? `싱크 가져와${p}${line ? "\n" + line : ""}` : `싱크 넘겨${p}` };
    }
    case "openNext": {
      if (!sender.tab) return { ok: false, message: "화면에서만 열 수 있어요." };
      const s = await handoffSettings();
      const next = G.nextAi(msg.from, s.nextOrder);
      if (!next) return { ok: false, message: "다음 AI가 없어요. 설정의 순서를 확인하세요." };
      const tab = await chrome.tabs.create({ url: next.newChat, index: sender.tab.index + 1 });
      await chrome.storage.session.set({ [`pending_${tab.id}`]: Date.now() });
      return { ok: true, name: next.name };
    }
    case "save": {
      if (!sender.tab) return { ok: false, message: "화면에서만 저장할 수 있어요." };
      const s = await settings();
      return saveBlock(s, msg.text, { force: msg.force === true });
    }
    case "saveFile": {
      // 코드 블록 저장. 사용자가 화면에서 이름을 보고 "저장"(이미 있으면 "덮어쓰기")을 눌렀을 때만 온다.
      if (!sender.tab) return { ok: false, message: "화면에서만 저장할 수 있어요." };
      const s = await settings();
      return saveFile(s, { name: String(msg.name || ""), content: msg.content, note: String(msg.note || ""), from: msg.from, overwrite: msg.overwrite === true });
    }
    case "openOptions":
      await chrome.runtime.openOptionsPage();
      return { ok: true };
    case "runInTab":
      if (!isExtensionPage(sender)) return { ok: false, message: "허용되지 않은 요청" };
      return runInTab(msg.tabId, msg.cmd);
    default:
      return { ok: false, message: "알 수 없는 요청" };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, code: e.code || "error", message: e.message || String(e) }));
  return true;
});

// 팝업 버튼이나 단축키: 지금 탭의 화면 스크립트에 명령을 보낸다. 없으면(다른 사이트, 페이지 안에서 주소만 바뀐 경우) 넣고 보낸다.
async function runInTab(tabId, cmd) {
  if (!tabId || !["insert", "save"].includes(cmd)) return { ok: false, message: "잘못된 명령" };
  try {
    await chrome.tabs.sendMessage(tabId, { type: "cmd", cmd });
    return { ok: true };
  } catch {}
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    await new Promise((r) => setTimeout(r, 300));
    await chrome.tabs.sendMessage(tabId, { type: "cmd", cmd });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: "이 탭에서는 실행할 수 없어요(크롬 설정·웹 스토어 같은 페이지는 막혀 있어요)." };
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  const cmd = command === "insert-latest" ? "insert" : command === "save-block" ? "save" : null;
  if (!cmd) return;
  const t = tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (t) await runInTab(t.id, cmd);
});

chrome.runtime.onInstalled.addListener((d) => {
  if (d.reason === "install") chrome.runtime.openOptionsPage();
});
