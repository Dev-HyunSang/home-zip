// 국토교통부 보도자료 목록·상세·HWPX 첨부를 읽는 순수 함수들. 네트워크는 scripts/policy.ts가 맡는다.
// ponytail: 정규식 HTML 파싱이라 국토부 게시판 마크업이 바뀌면 깨진다. 깨지면 test 픽스처부터 갱신

export const MOLIT_BASE = "https://www.molit.go.kr/USR/NEWS/m_71/";

export type PressItem = { id: string; title: string; field: string; date: string };

const decode = (s: string) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const text = (html: string) => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// 사이트에 올라가는 글의 출처 링크 형태. 기존 content/policy/*.md 와 같은 모양으로 맞춘다.
export const pressUrl = (id: string) => `${MOLIT_BASE}dtl.jsp?lcmspage=1&id=${id}`;

// 등록일 범위(YYYY-MM-DD)로 한 페이지 100건씩. 범위를 안 주면 사이트 기본값(최근 1년)이다.
export const pressListUrl = (page: number, from: string, to: string) =>
  `${MOLIT_BASE}lst.jsp?lcmspage=${page}&psize=100&search_regdate_s=${from}&search_regdate_e=${to}` +
  "&search_gubun=1&search_gubun1=all&srch_usr_titl=Y&lst_gbn=T";

export function parsePressList(html: string): PressItem[] {
  const rows = html.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
  const items: PressItem[] = [];
  for (const row of rows) {
    const id = row.match(/dtl\.jsp\?[^"]*?id=(\d+)/)?.[1];
    const title = row.match(/<td class="bd_title">\s*<a[^>]*>([\s\S]*?)<\/a>/)?.[1];
    const field = row.match(/<td class="bd_field">([\s\S]*?)<\/td>/)?.[1];
    const date = row.match(/<td class="bd_date">([\s\S]*?)<\/td>/)?.[1];
    if (id && title && date) items.push({ id, title: text(title), field: text(field ?? ""), date: text(date) });
  }
  return items;
}

// 주택·청약·대출과 관련 있는 보도자료만 고른다. 분야가 "주택토지"면 무조건, 아니면 제목 키워드로.
const HOUSING = /주택|청약|분양|임대|전세|월세|주담대|대출|LTV|DSR|재건축|재개발|정비사업|공급|부동산|집값|토지거래/;
export const isHousing = (p: PressItem) => p.field === "주택토지" || HOUSING.test(p.title);

// 지난 정책을 몰아서 가져올 때(--major) 쓰는 거름망. 제도가 바뀌는 발표만 남기고
// 매달 반복되는 통계·피해자 결정 건수, 장·차관 동정, 단속 결과 같은 소식은 뺀다.
const MAJOR = /대책|방안|개편|개정|제도|시행|규제|청약|대출|LTV|DSR|세제|전세사기|공급 확대|입법예고/;
const MINOR = /통계|동향|현황|적발|점검|간담회|방문|협약|MOU|포럼|행사|시상|채용|동정|추가 결정|버스/;
export const isMajorPolicy = (p: PressItem) => isHousing(p) && MAJOR.test(p.title) && !MINOR.test(p.title);

// 상세 페이지의 HWPX 첨부 다운로드 경로. 없으면(PDF·HWP만 있는 글) undefined
export function findHwpxPath(html: string): string | undefined {
  const href = html.match(/href="(\/portal\/common\/download\/DownloadMltm2\.jsp\?[^"]+?\.hwpx)"/)?.[1];
  return href && decode(href);
}

// HWPX의 Contents/sectionN.xml 에서 문단 단위로 글자만 뽑는다.
export function hwpxSectionText(xml: string): string {
  return (xml.match(/<hp:p\b[\s\S]*?<\/hp:p>/g) ?? [])
    .map((p) => decode((p.match(/<hp:t\b[^>]*>([\s\S]*?)<\/hp:t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, "")).join("")))
    .filter((s) => s.trim())
    .join("\n");
}

// LLM 요약에 나온 숫자가 원문에 실제로 있는지 본다. 원문에 없는 숫자 = 검수 1순위.
// 쉼표·공백 차이는 무시한다. 한 자리 숫자는 순번·목록 번호와 섞여서 제외.
export function unsupportedNumbers(summary: string, source: string): string[] {
  const norm = (s: string) => s.replace(/(\d),(\d)/g, "$1$2");
  const src = norm(source);
  const nums = norm(summary).match(/\d+(?:\.\d+)?/g) ?? [];
  return [...new Set(nums.filter((n) => n.length > 1 && !src.includes(n)))];
}
