// 1) shared/의 공통 파일을 각 스킬 폴더의 scripts/로 복사한다.
// 2) server/worker.js와 그 의존 파일을 한 파일(server/worker.bundle.js)로 묶는다.
//    Cloudflare 대시보드 코드 편집기에 그대로 붙여넣는 용도(터미널·wrangler 없이 배포).
// shared/나 server/를 고친 뒤 실행: node tools/build.mjs   (--check: 최신인지 확인만)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = ["sync.mjs", "handoff.mjs", "github.mjs"];
export const TARGETS = ["gemini/skills/ai-sync/scripts", "copilot/skills/ai-sync/scripts"];
const BUNDLE_PARTS = ["shared/handoff.mjs", "shared/github.mjs", "server/icons.mjs", "server/page.mjs", "server/worker.js"];
export const BUNDLE = "server/worker.bundle.js";

// 아주 단순한 묶기: import 문을 지우고, 이름 붙은 export를 일반 선언으로 바꾼다(export default만 남김).
// 파일끼리 최상위 이름이 겹치지 않아야 한다(겹치면 실행 시 오류가 나서 테스트가 잡는다).
export function bundle() {
  const parts = BUNDLE_PARTS.map((f) => {
    let src = readFileSync(join(root, f), "utf8");
    src = src.replace(/^import\s+[\s\S]*?\s+from\s+["'][^"']+["'];?[ \t]*$/gm, "");
    src = src.replace(/^export\s+\{[^}]*\};?[ \t]*$/gm, "");
    src = src.replace(/^export\s+(?!default\b)/gm, "");
    return `// ---- ${f} ----\n${src.trim()}\n`;
  });
  return (
    "// 자동 생성 파일(node tools/build.mjs). 직접 고치지 말고 shared/, server/를 고친 뒤 다시 만든다.\n" +
    "// Cloudflare 대시보드 > Worker > 코드 편집에 이 파일 내용을 통째로 붙여넣고 배포한다.\n\n" +
    parts.join("\n")
  );
}

export function check() {
  const stale = [];
  for (const t of TARGETS)
    for (const f of FILES) {
      const dst = join(root, t, f);
      if (!existsSync(dst) || readFileSync(dst, "utf8") !== readFileSync(join(root, "shared", f), "utf8")) stale.push(`${t}/${f}`);
    }
  const b = join(root, BUNDLE);
  if (!existsSync(b) || readFileSync(b, "utf8") !== bundle()) stale.push(BUNDLE);
  return stale;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const stale = check();
    console.log(stale.length ? `오래된 파일: ${stale.join(", ")}` : "모두 최신");
    process.exit(stale.length ? 1 : 0);
  }
  for (const t of TARGETS) {
    mkdirSync(join(root, t), { recursive: true });
    for (const f of FILES) writeFileSync(join(root, t, f), readFileSync(join(root, "shared", f)));
  }
  writeFileSync(join(root, BUNDLE), bundle());
  console.log(`복사함: ${TARGETS.join(", ")}\n묶음: ${BUNDLE}`);
}
