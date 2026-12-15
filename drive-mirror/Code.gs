// ai-sync Drive 거울 (Google Apps Script, script.google.com에 붙여넣기)
// 5분마다 Worker의 /export를 받아 내 Drive의 ai-sync-latest.md에 덮어쓴다.
// Gemini 스킬(또는 Gem)에 이 Drive 파일을 붙여 두면 Gemini가 최신 핸드오프를 읽을 수 있다.
//
// 설정: 프로젝트 설정(톱니바퀴) > 스크립트 속성에
//   AI_SYNC_URL   https://ai-sync.<내-서브도메인>.workers.dev
//   AI_SYNC_KEY   SYNC_READ_KEY 값(읽기 전용 키. 쓰기 키는 넣지 않는다)
//   AI_SYNC_LIMIT (선택) 담을 프로젝트 수, 기본 3. 많을수록 Gemini가 읽는 토큰이 늘어난다
// 그다음 함수 목록에서 setup을 한 번 실행하고 권한을 허용한다.

const FILE_NAME = 'ai-sync-latest.md';

function setup() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'sync'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(5).create();
  sync();
}

function sync() {
  var props = PropertiesService.getScriptProperties();
  var url = String(props.getProperty('AI_SYNC_URL') || '').replace(/\/+$/, '');
  var key = props.getProperty('AI_SYNC_KEY');
  var limit = Number(props.getProperty('AI_SYNC_LIMIT')) || 3;
  if (!url || !key) throw new Error('스크립트 속성 AI_SYNC_URL, AI_SYNC_KEY를 먼저 넣으세요');
  var res = UrlFetchApp.fetch(url + '/export?limit=' + limit, {
    headers: { Authorization: 'Bearer ' + key },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('ai-sync 오류 ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  var text = res.getContentText('UTF-8');
  var hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8));
  if (props.getProperty('LAST_HASH') === hash) return; // 바뀐 게 없으면 Drive를 건드리지 않는다
  var file = null;
  var id = props.getProperty('FILE_ID');
  if (id) {
    try { file = DriveApp.getFileById(id); if (file.isTrashed()) file = null; } catch (e) { file = null; }
  }
  if (file) file.setContent(text);
  else props.setProperty('FILE_ID', DriveApp.createFile(FILE_NAME, text, MimeType.PLAIN_TEXT).getId());
  props.setProperty('LAST_HASH', hash);
}
