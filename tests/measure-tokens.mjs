// 토큰 측정(개발용, 선택). gpt-tokenizer 패키지가 필요하다. 결과는 README "토큰" 절 참고.
import { encode as o200 } from "gpt-tokenizer/encoding/o200k_base";
import { encode as cl100 } from "gpt-tokenizer/encoding/cl100k_base";
import { buildHandoff } from "../shared/handoff.mjs";
import { readFileSync } from "node:fs";

const long = JSON.parse(readFileSync(new URL("./long-example.json", import.meta.url), "utf8"));
const code = readFileSync(new URL("../shared/github.mjs", import.meta.url), "utf8"); // 실제 코드 파일 하나(약 190줄)

// 예전 방식 재현: 섹션 8개 고정, 긴 제목, 빈 섹션은 '- 없음', 섹션 사이 빈 줄
const OLD = [["summary","현재 상태 요약"],["decisions","결정 사항"],["next_steps","다음 단계"],["open_questions","열린 질문"],["files","관련 파일"],["prefs","사용자 선호"],["refs","참고 자료"],["context","추가 맥락"]];
function oldFormat(b, date) {
  const L = ["---",`source: ${b.source}`,`project: ${b.project}`,`updated: ${date.toISOString()}`,"---",""];
  for (const [k,t] of OLD) { L.push(`## ${t}`,""); const v=b[k];
    if (Array.isArray(v)) L.push(...(v.length? v.map(x=>`- ${x}`):["- 없음"])); else L.push(v||"없음"); L.push(""); }
  return L.join("\n");
}
const d = new Date("2026-12-15T09:00:00Z");
const tok = (s) => ({ o200k: o200(s).length, cl100k: cl100(s).length, chars: s.length });
const pct = (a,b) => `${Math.round((1-b/a)*100)}%`;
const show = (label, a, b) => { const A=tok(a), B=tok(b); console.log(`${label}\n  전: ${A.o200k} (cl100k ${A.cl100k}, ${A.chars}자)\n  후: ${B.o200k} (cl100k ${B.cl100k}, ${B.chars}자)\n  절감 o200k ${pct(A.o200k,B.o200k)}, cl100k ${pct(A.cl100k,B.cl100k)}`); };

const newMd = buildHandoff(long, d);
show("1) 긴 실제 예시, 모든 섹션 채움: 고정 형식 vs 지금 형식", oldFormat(long,d), newMd);

const sparse = { source: long.source, project: long.project, summary: long.summary, next_steps: long.next_steps.slice(0,3) };
show("2) 짧은 예시(상태+다음 3개): 고정 형식 vs 지금 형식", oldFormat(sparse,d), buildHandoff(sparse,d));

const json = JSON.stringify({ found: true, path: "sync/handoff/ai-sync.md", content: newMd });
show("3) 가져오기 응답: JSON vs format=md", json, newMd);

const inlineB = { ...long, context: long.context + "\n\n```js\n" + code + "\n```" };
show("4) 코드 파일 하나(190줄) 본문을 핸드오프에 넣기 vs files/ 경로 한 줄", oldFormat(inlineB,d), newMd);
