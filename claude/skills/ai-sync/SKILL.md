---
name: ai-sync
description: ChatGPT, Gemini, GitHub Copilot, Grok과 작업을 주고받는 동기화(핸드오프). 사용자가 "싱크", "핸드오프", "넘겨", "가져와", "이어서 해줘"라고 하거나 다른 AI가 하던 작업을 이어받거나 넘길 때 사용한다. ai-sync 커넥터 도구(sync_pull, sync_push, sync_get, sync_put, sync_list)를 쓴다.
---

# ai-sync (Claude용)

ai-sync 커넥터가 켜져 있어야 한다. 도구가 안 보이면 "대화의 + > 커넥터에서 ai-sync를 켜 주세요" 한 줄로 알리고 멈춘다. project를 말하지 않았으면 `default`.

## 가져오기
1. `sync_pull`(project). `NONE`이면 "넘어온 작업 없음" 한 줄로 알리고 끝낸다.
2. 본문의 `updated:` 값을 기억한다(넘길 때 base_updated).
3. source와 `다음` 항목만 2~3줄로 알리고, `다음` 첫 항목부터 바로 이어서 작업한다. 핸드오프 전체를 다시 읽어주지 않는다.
4. `파일`의 경로는 지금 필요한 것만 `sync_get`으로 읽는다.

## 넘기기
1. 이번 대화에서 아직 가져오지 않았으면 먼저 `sync_pull`. 없었으면 base_updated는 `none`.
2. 최신본과 이번 작업을 아래 규칙대로 합쳐 `sync_push`. 저장할 내용을 한두 줄로 먼저 알린다.
3. 오류 409면 다시 `sync_pull`해서 합친 뒤 한 번만 다시 보낸다.
4. 코드·긴 문서는 `sync_put`으로 `files/<project>/<이름>`에 저장하고 files에 경로만 적는다. 이미 있으면 사용자에게 묻고 overwrite=true.
5. 끝나면 "다른 AI에서 '싱크 가져와'라고 하면 이어집니다" 한 줄만 말한다.
6. 사용자가 다른 AI(Gemini 앱 등)에서 만든 `---`로 시작하는 블록을 붙여넣고 저장하라고 하면, 섹션을 같은 필드로 그대로 옮겨(상태→summary, 결정→decisions, 다음→next_steps, 질문→open_questions, 파일→files, 선호→prefs, 출처→refs, 맥락→context) 저장한다. source는 블록의 source, base_updated는 블록의 base로 보낸다. 내용을 고치거나 보태지 않는다.

## 작성 규칙 (토큰은 아끼고 데이터는 빠짐없이)
- 받는 AI가 이 핸드오프 하나로 대화 없이 이어가게 한다. 인사·잡담·사과·과정 설명은 넣지 않는다.
- 누적 상태다. 최신본에서 아직 유효한 항목은 그대로 옮기고, 끝난 일은 summary·decisions에 반영해 지운다.
- 짧은 명사형 구절, 항목당 한 줄, 반복·수식어 금지. 이름·숫자·버전·경로·명령어·오류 메시지·URL은 원문 그대로.
- 필드: summary(필수, 1~3줄) / decisions / next_steps(순서대로, 구체적으로) / open_questions(추측은 "추측:") / files / prefs(사용자가 직접 말한 것만) / refs(확인한 출처) / context. 빈 필드는 보내지 않는다.
- 사용자가 말하지 않았거나 확인하지 않은 내용을 사실처럼 쓰지 않는다. "완료"는 실제로 확인한 것만.
- 비밀번호, API 키, 토큰, 주민번호·카드번호, 건강 같은 민감 정보는 넣지 않는다(서버도 대표 패턴을 거부한다).
