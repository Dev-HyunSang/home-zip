// 국토교통부 보도자료 중 주택 관련 글을 로컬 LLM(Ollama)으로 요약해 content/policy/_draft-<id>.md 초안을 만든다.
// 실행: npm run policy   (옵션: -- --days 30 --limit 5, 지난 주요 정책 몰아서: -- --days 365 --major --limit 40)
// 초안은 `_`로 시작해서 화면에 안 나온다. 원문과 숫자를 대조한 뒤 파일명에서 `_draft-`를 지우고 커밋.
// 이미 본 글은 data/policy-seen.json에 남아 다음 실행에서 건너뛴다 (관련 없음으로 판정된 글 포함).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseFrontmatter } from "../src/lib/content.ts";
import {
  MOLIT_BASE,
  findHwpxPath,
  hwpxSectionText,
  isHousing,
  isMajorPolicy,
  parsePressList,
  pressListUrl,
  pressUrl,
  unsupportedNumbers,
  type PressItem,
} from "../src/lib/molit.ts";
import { addDays, todayKST } from "../src/lib/status.ts";

const { values: opt } = parseArgs({
  options: {
    days: { type: "string", default: "30" }, // 최근 며칠치 보도자료를 볼지
    major: { type: "boolean", default: false }, // 제도가 바뀌는 주요 발표만 (지난 정책을 몰아서 가져올 때)
    limit: { type: "string", default: "5" }, // 한 번에 요약할 최대 건수 (27B 모델은 건당 수 분 걸린다)
  },
});

const OLLAMA = process.env.OLLAMA_URL || "http://localhost:11434";
const OLLAMA_BIN = process.env.OLLAMA_BIN || "/usr/local/bin/ollama"; // launchd는 PATH가 짧아서 절대경로
const MODEL = process.env.POLICY_MODEL || "qwen3.8:27b";
const POLICY_DIR = new URL("../content/policy/", import.meta.url);
const SEEN_FILE = new URL("../data/policy-seen.json", import.meta.url);
// 27B 모델(18GB)은 24GB 맥에서 GPU 한도에 거의 닿는다. 문맥을 크게 잡으면 Metal OOM이 난다 (32768에서 실패 확인).
// 본문 6000자 + 시스템 프롬프트 + 출력이 8192 토큰 안에 들어가도록 맞춘 값. 메모리가 넉넉하면 둘 다 올려도 된다.
const NUM_CTX = Number(process.env.POLICY_NUM_CTX || 8192);
const MAX_SOURCE_CHARS = Number(process.env.POLICY_SOURCE_CHARS || 6000); // 핵심은 앞쪽, 뒤쪽은 대부분 참고 표·연락처

// ---------- 국토부 사이트 ----------
// 첫 요청에 쿠키를 심고 같은 주소로 307 리다이렉트하는 방식이라 쿠키를 직접 들고 다닌다.
// 같은 이름의 쿠키는 새 값으로 덮어쓴다. 덧붙이기만 하면 오래된 TMOSHCooKie가 앞에 남아 리다이렉트가 반복된다.
const cookies = new Map<string, string>();
async function molit(url: string): Promise<Response> {
  for (let i = 0; i < 5; i++) {
    const res = await fetch(url, {
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (home-zip policy bot)",
        Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      },
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1));
    }
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, url).href;
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    return res;
  }
  throw new Error(`리다이렉트가 너무 많음: ${url}`);
}

async function sourceText(item: PressItem): Promise<string | undefined> {
  const html = await (await molit(pressUrl(item.id))).text();
  const hwpx = findHwpxPath(html);
  if (!hwpx) return undefined;
  const buf = Buffer.from(await (await molit(new URL(hwpx, MOLIT_BASE).href)).arrayBuffer());
  const dir = mkdtempSync(path.join(tmpdir(), "policy-"));
  try {
    const file = path.join(dir, "a.hwpx");
    writeFileSync(file, buf);
    const names = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" })
      .split("\n")
      .filter((n) => /^Contents\/section\d+\.xml$/.test(n))
      .sort();
    return names
      .map((n) => hwpxSectionText(execFileSync("unzip", ["-p", file, n], { encoding: "utf8", maxBuffer: 64 << 20 })))
      .join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- LLM ----------
type Draft = {
  relevant: boolean; // 집을 사거나 빌리려는 사람에게 의미 있는 정책인가
  category: string;
  title: string;
  effective: string; // 시행일 YYYY-MM-DD, 없으면 ""
  summary: string;
  body: string;
};

const SCHEMA = {
  type: "object",
  properties: {
    relevant: { type: "boolean" },
    category: { type: "string" },
    title: { type: "string" },
    effective: { type: "string" },
    summary: { type: "string" },
    body: { type: "string" },
  },
  required: ["relevant", "category", "title", "effective", "summary", "body"],
};

function systemPrompt(categories: string[], example: string): string {
  return `너는 청약·내 집 마련 정보 사이트의 편집자다. 국토교통부 보도자료 원문을 읽고, 집을 사거나 빌리려는 일반인이 이해하기 쉽게 요약한다.

규칙:
- 원문에 있는 사실만 쓴다. 숫자·날짜·비율·지역명은 원문 그대로 옮기고, 원문에 없는 숫자를 만들거나 계산하지 않는다.
- relevant: 청약, 주택 공급, 대출, 임대차, 세금, 재건축·재개발처럼 집을 사거나 빌리는 사람에게 영향이 있으면 true. 도시 인증, 교통, 행사, 인사 소식이면 false.
- category: 가능하면 기존 카테고리 중에서 고른다 (${categories.join(", ") || "없음"}). 맞는 게 없으면 짧게 새로 만든다.
- title: 정책 이름이 드러나는 제목. 50자 이내.
- effective: 원문에 시행일이 명시돼 있으면 YYYY-MM-DD, 없으면 빈 문자열.
- summary: 접힌 카드에 보이는 한 줄. 60자 이내, 핵심 숫자 포함.
- body: 마크다운. "~해요" 말투. 첫 문단 2~3줄로 핵심, 이어서 표(| 항목 | 내용 |)와 **굵은 소제목** + 목록. 담당자 연락처·장관 발언은 빼고, 300~800자.
- relevant가 false면 나머지는 짧게 채워도 된다.

문체 예시:
${example}`;
}

async function summarize(item: PressItem, source: string, system: string): Promise<Draft> {
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: "POST",
    body: JSON.stringify({
      model: MODEL,
      stream: true, // 비스트리밍은 응답 헤더가 끝에 와서 fetch 기본 대기시간(5분)에 걸린다
      think: false,
      keep_alive: "10m", // 건 사이에 다시 올리지 않도록 유지. 끝나면 unloadModel()로 바로 내린다
      format: SCHEMA,
      options: { temperature: 0.2, num_ctx: NUM_CTX },
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: `보도자료 제목: ${item.title}\n등록일: ${item.date}\n\n원문:\n${source.slice(0, MAX_SOURCE_CHARS)}`,
        },
      ],
    }),
  });
  if (!res.ok || !res.body) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  // 한 줄에 JSON 하나씩 오는 조각(NDJSON)을 이어 붙인다
  let content = "";
  let buf = "";
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    buf += r.value;
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const line of lines.filter((l) => l.trim())) {
      const part = JSON.parse(line) as { message?: { content: string }; error?: string };
      if (part.error) throw new Error(`Ollama: ${part.error}`);
      content += part.message?.content ?? "";
    }
  }
  return JSON.parse(content) as Draft;
}

// 27B 모델은 메모리를 18GB쯤 차지한다. Ollama 기본값(5분 유지)을 기다리지 않고 바로 내려 컴퓨터를 돌려준다.
// Ollama가 꺼져 있으면 이 스크립트가 켜고, 끝날 때 끈다. 낮에는 Ollama를 꺼 둬도 된다.
async function ollamaUp(): Promise<boolean> {
  try {
    return (await fetch(`${OLLAMA}/api/version`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}
async function startOllama(): Promise<ChildProcess | undefined> {
  if (await ollamaUp()) return undefined; // 이미 켜져 있으면 건드리지 않는다
  // OLLAMA_URL의 포트로 띄운다 (예: OLLAMA_URL=http://127.0.0.1:11435 → Ollama 앱과 따로 도는 전용 서버)
  const host = new URL(OLLAMA).host;
  console.log(`Ollama가 꺼져 있어 ${host}에서 켭니다`);
  const child = spawn(OLLAMA_BIN, ["serve"], { stdio: "ignore", env: { ...process.env, OLLAMA_HOST: host } });
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await ollamaUp()) return child;
  }
  child.kill();
  throw new Error(`Ollama를 켜지 못함 (${OLLAMA_BIN})`);
}

async function unloadModel() {
  try {
    await fetch(`${OLLAMA}/api/generate`, { method: "POST", body: JSON.stringify({ model: MODEL, keep_alive: 0 }) });
    console.log(`모델 ${MODEL} 메모리에서 내림`);
  } catch {
    // Ollama가 꺼져 있으면 내릴 것도 없다
  }
}

// ---------- 저장 ----------
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const fmtDate = (d: string) => d.replace(/^(\d{4})-0?(\d+)-0?(\d+)$/, "$1.$2.$3");

function draftFile(item: PressItem, d: Draft, source: string): string {
  const meta: [string, string][] = [
    ["category", d.category],
    ["title", d.title],
    ["effective", /^\d{4}-\d{2}-\d{2}$/.test(d.effective) ? d.effective : ""],
    ["published", item.date],
    ["summary", d.summary],
    ["source", `국토교통부 보도자료 (${fmtDate(item.date)})`],
    ["sourceUrl", pressUrl(item.id)],
    ["updated", todayKST()],
  ];
  const suspect = unsupportedNumbers(`${d.title} ${d.summary} ${d.body}`, source);
  const note = suspect.length ? `<!-- 검수: 원문에서 찾지 못한 숫자 ${suspect.join(", ")} -->\n\n` : "";
  return `---\n${meta.filter(([, v]) => v).map(([k, v]) => `${k}: ${oneLine(v)}`).join("\n")}\n---\n\n${note}${d.body.trim()}\n`;
}

// ---------- 실행 ----------
type Seen = Record<string, string>; // id → "draft" | "skip: 이유"
const seen: Seen = (() => {
  try {
    return JSON.parse(readFileSync(SEEN_FILE, "utf8"));
  } catch {
    return {};
  }
})();

const policyFiles = readdirSync(POLICY_DIR).filter((f) => f.endsWith(".md"));
const metas = policyFiles.map((f) => parseFrontmatter(readFileSync(new URL(f, POLICY_DIR), "utf8")).meta);
const known = new Set(metas.map((m) => m.sourceUrl?.match(/[?&]id=(\d+)/)?.[1]).filter(Boolean));
const categories = [...new Set(metas.map((m) => m.category).filter((c) => c && c !== "카테고리"))];
const exampleFile = policyFiles.find((f) => !f.startsWith("_"));
const example = exampleFile ? parseFrontmatter(readFileSync(new URL(exampleFile, POLICY_DIR), "utf8")).body.trim() : "";
const system = systemPrompt(categories, example);

const since = addDays(todayKST(), -Number(opt.days));
const list: PressItem[] = [];
for (let p = 1; p <= 50; p++) {
  const page = parsePressList(await (await molit(pressListUrl(p, since, todayKST()))).text());
  list.push(...page);
  if (page.length < 100) break;
}

const todo = list
  .filter((p) => p.date >= since && (opt.major ? isMajorPolicy(p) : isHousing(p)) && !known.has(p.id) && !seen[p.id])
  .slice(0, Number(opt.limit));
console.log(`보도자료 ${list.length}건 중 새 ${opt.major ? "주요 정책" : "주택 관련"} ${todo.length}건 (모델: ${MODEL})`);

if (!todo.length) process.exit(0); // 새 글이 없으면 모델을 건드리지 않는다
const ollamaChild = await startOllama();

let made = 0;
let usedModel = false;
for (const item of todo) {
  console.log(`\n▶ ${item.date} ${item.title}`);
  try {
    const source = await sourceText(item);
    if (!source) {
      console.warn("  ✗ HWPX 첨부가 없어 건너뜀 (다음 실행에서 다시 시도)");
      continue;
    }
    const t = Date.now();
    usedModel = true;
    const d = await summarize(item, source, system);
    console.log(`  요약 ${Math.round((Date.now() - t) / 1000)}초`);
    if (!d.relevant) {
      seen[item.id] = `skip: ${item.title}`;
      console.log("  – 집 구하는 사람과 관련 없어 건너뜀");
      continue;
    }
    const file = new URL(`_draft-${item.id}.md`, POLICY_DIR);
    const out = draftFile(item, d, source);
    writeFileSync(file, out);
    seen[item.id] = `draft: ${item.title}`;
    made++;
    console.log(`  ✓ ${path.relative(process.cwd(), file.pathname)}`);
    const note = out.match(/<!-- 검수: (.*) -->/)?.[1];
    if (note) console.warn(`  ⚠ ${note}`);
  } catch (e) {
    console.warn(`  ✗ ${(e as Error).message}`);
  }
}
// 건마다 오류를 잡으므로 여기까지는 항상 온다
if (usedModel) await unloadModel();
if (ollamaChild) {
  ollamaChild.kill();
  console.log("직접 켠 Ollama를 끔");
}

writeFileSync(SEEN_FILE, JSON.stringify(Object.fromEntries(Object.entries(seen).sort()), null, 2) + "\n");
console.log(`\n초안 ${made}건. content/policy/_draft-*.md 를 원문과 대조한 뒤 파일명에서 "_draft-"를 지우세요.`);
