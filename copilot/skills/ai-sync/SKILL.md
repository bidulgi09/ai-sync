---
name: ai-sync
description: Claude, ChatGPT, Gemini와 작업을 주고받는 동기화(핸드오프). 사용자가 "싱크", "핸드오프", "넘겨", "가져와", "이어서 해줘"라고 하거나 다른 AI가 하던 작업을 이어받거나 넘길 때 사용한다.
---

# ai-sync (GitHub Copilot용)

공유 저장소는 GitHub 레포의 `sync/` 폴더다. Copilot은 GitHub에 바로 붙을 수 있으니 Worker나 API 키 없이 GitHub로 직접 읽고 쓴다.

도구: `node <이 SKILL.md가 있는 폴더>/scripts/sync.mjs <명령>` (Node 18+). `--help`만 보고 스크립트 본문은 읽지 않는다. project를 말하지 않았으면 `default`.
연결 방식은 스크립트가 이 순서로 자동으로 고른다(`whoami`로 확인):
1. `AI_SYNC_URL`·`AI_SYNC_KEY`가 있으면 `api`(Worker 경유).
2. `AI_SYNC_REPO`가 있으면 `github`: `gh` 로그인 토큰으로 GitHub API에 바로 커밋한다. Worker도 API 키도 필요 없다.
3. 지금 열린 폴더가 동기화 레포(`sync/`가 있음)면 `local`: 파일로 직접 읽고 쓰고, 다른 AI가 보려면 `git add sync && git commit -m "sync: copilot handoff (<project>)" && git push`까지 해야 한다.
설정 오류가 나면 오류 문장을 그대로 보여주고 README의 설정 단계를 안내한 뒤 멈춘다.

## 가져오기
1. `pull <project>`. `NONE`이면 "넘어온 작업 없음" 한 줄로 알리고 끝낸다.
2. 출력의 `updated:` 값을 기억한다(넘길 때 `--base`).
3. 사용자에게는 source와 `다음` 항목만 2~3줄로 알리고, `다음` 첫 항목부터 이어서 작업한다.
4. `파일`·`출처`에 GitHub 커밋·PR·이슈 링크가 있으면 `gh pr view`, `gh issue view`, `git show`로 필요한 것만 읽는다. `files/` 경로는 `get`으로 필요한 것만 읽는다.

## 넘기기
1. 이번 대화에서 아직 `pull`하지 않았으면 먼저 한다. 핸드오프가 없으면 base는 `none`.
2. 코드 변경은 핸드오프에 옮겨 적지 않는다. 커밋했으면 `git rev-parse --short HEAD`, PR을 만들었으면 `gh pr view --json url -q .url`로 얻은 값을 `files`에 "커밋/PR 링크: 한 줄 설명"으로 적는다. GitHub를 못 읽는 AI(ChatGPT)가 코드 본문을 봐야 하면 그 파일만 `put files/<project>/<이름> --from <파일>`로 따로 저장한다(409면 사용자에게 묻고 `--overwrite`).
3. 아래 "작성 규칙"대로 최신본과 이번 작업을 합친 JSON을 작업 폴더 밖 임시 파일에 쓰고, 저장할 내용을 사용자에게 한두 줄로 알린 뒤 `push <project> --source copilot --base <updated> --json <임시파일>`. 끝나면 임시 파일을 지운다.
4. `ERROR 409`(그 사이 새 핸드오프)면 다시 `pull`해서 합친 뒤 한 번만 다시 보낸다.
5. `local` 방식이면 위 git 명령으로 커밋·푸시까지 해야 다른 AI가 본다. 푸시하기 전에 `git status`로 `sync/` 말고 다른 변경이 섞이지 않았는지 확인한다.
6. 끝나면 "다른 AI에서 '싱크 가져와'라고 하면 이어집니다" 한 줄만 말한다.

## GitHub와 함께 쓰기
- 다음 할 일이 따로 추적할 만한 코딩 작업이고 사용자가 원하면 이슈를 만들고(`gh issue create`) 그 URL을 `next_steps` 항목에 붙인다. 사용자가 말하지 않았으면 만들지 않고 제안만 한다.
- Copilot 클라우드 에이전트(github.com에서 이슈를 맡긴 경우)는 지금 레포에만 쓸 수 있고 결과가 PR로 남는다. 동기화 폴더가 같은 레포에 있으면 PR에 `sync/` 변경을 같이 넣고, PR이 병합돼야 다른 AI가 본다고 PR 설명에 적는다. 다른 레포에 있으면 핸드오프를 PR 설명 끝에 블록으로 남기고 사용자에게 알린다.

## 정확성 규칙
- 근거가 있는 것만 사실로 쓴다: 사용자의 말, 핸드오프·파일 본문, 이번에 실행한 명령·테스트 결과, GitHub에서 읽은 내용. 나머지는 "추측:"을 붙여 `open_questions`에 넣는다.
- "완료", "통과"는 실제로 실행해 결과를 본 것만 쓴다. 커밋 SHA·PR 번호·경로·오류 메시지는 명령 출력에서 복사한다.
- 다른 AI가 정한 결정을 바꿔야 하면 이유를 대고 사용자에게 먼저 묻는다.

## 작성 규칙 (토큰은 아끼고 데이터는 빠짐없이)
- 목적: 받는 AI가 이 핸드오프 하나로 대화 없이 작업을 이어가게 한다. 인사·잡담·사과·작업 과정 설명은 넣지 않는다.
- 누적 상태다. 최신본에서 아직 유효한 항목은 그대로 옮기고, 끝난 일은 summary·decisions에 반영해 지운다.
- 압축: 짧은 명사형 구절, 항목당 한 줄, 반복·수식어 금지. 이름·숫자·버전·경로·명령어·오류 메시지·URL은 원문 그대로.
- JSON 필드: summary(지금 어디까지, 1~3줄, 필수) / decisions(결정+짧은 이유) / next_steps(바로 할 일, 순서대로, 구체적으로) / open_questions(미정·추측) / files(경로·커밋·PR: 한 줄 설명) / prefs(사용자가 직접 말한 선호·규칙만) / refs(확인한 출처) / context(제약·환경·수치·오류 등 그 밖의 사실). 빈 필드는 넣지 않는다.
- 비밀번호, API 키, 토큰, 주민번호·카드번호, 건강 같은 민감 정보는 넣지 않는다(스크립트도 대표 패턴을 거부한다). `gh auth token` 값은 절대 출력하거나 저장하지 않는다.
