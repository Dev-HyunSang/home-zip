import { test } from "node:test";
import assert from "node:assert/strict";
import { findHwpxPath, hwpxSectionText, isHousing, parsePressList, unsupportedNumbers } from "./molit.ts";

// 국토부 보도자료 목록 실제 마크업에서 한 줄을 줄인 것
const ROW = `<tr>
  <td class="bd_num">858</td>
  <td class="bd_title">
    <a href="dtl.jsp?lcmspage=1&amp;id=95092688" class="new">
      ’26년 스마트도시 ‘인증’  경남 김해, 서울 서초 등 8개 도시 선정
    <i><img src="/images/www2019/board/bd_new.gif" alt="새글" /></i>
    </a>
  </td>
  <td class="bd_field">국토도시</td>
  <td class="bd_date">2026-12-03</td>
  <td class="bd_inquiry">478</td>
</tr>`;

test("목록 행에서 id·제목·분야·날짜를 읽는다 (헤더 행은 무시)", () => {
  const html = `<tr><th>번호</th><th>제목</th></tr>${ROW}`;
  assert.deepEqual(parsePressList(html), [
    { id: "95092688", title: "’26년 스마트도시 ‘인증’ 경남 김해, 서울 서초 등 8개 도시 선정", field: "국토도시", date: "2026-12-03" },
  ]);
});

test("주택 관련 판정: 분야 주택토지 또는 제목 키워드", () => {
  const p = { id: "1", date: "2026-12-03" };
  assert.ok(isHousing({ ...p, title: "아무 제목", field: "주택토지" }));
  assert.ok(isHousing({ ...p, title: "전세사기 피해 지원 확대", field: "일반" }));
  assert.ok(!isHousing({ ...p, title: "지방공항에서도 튀르키예 직항길 넓어진다", field: "항공" }));
});

test("상세 페이지에서 HWPX 첨부 경로를 꺼낸다", () => {
  const html = `<a href="/portal/common/download/DownloadMltm2.jsp?FilePath=/upload/a.hwpx&amp;FileName=보도.hwpx">`;
  assert.equal(findHwpxPath(html), "/portal/common/download/DownloadMltm2.jsp?FilePath=/upload/a.hwpx&FileName=보도.hwpx");
  assert.equal(findHwpxPath(`<a href="/LCMS/DWN.jsp?fileName=a.pdf">`), undefined);
});

test("HWPX 문단 텍스트를 줄 단위로 합친다", () => {
  const xml = `<hp:p id="1"><hp:run><hp:t>LTV 상한 </hp:t></hp:run><hp:run><hp:t>40%</hp:t></hp:run></hp:p><hp:p><hp:run/></hp:p><hp:p><hp:run><hp:t>A &amp; B</hp:t></hp:run></hp:p>`;
  assert.equal(hwpxSectionText(xml), "LTV 상한 40%\nA & B");
});

test("원문에 없는 숫자만 골라낸다 (쉼표 무시, 한 자리 제외)", () => {
  const src = "수도권 135만호, 연 27만호. 전세대출 한도 2억 원. 1,000세대";
  assert.deepEqual(unsupportedNumbers("135만호, 27만호, 1000세대, 3개", src), []);
  assert.deepEqual(unsupportedNumbers("LTV 50% → 40%", src), ["50", "40"]);
});
