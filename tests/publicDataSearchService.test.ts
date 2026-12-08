import { describe, it, expect, vi, afterEach } from "vitest";
import { searchPublicDatasets } from "../src/services/publicDataSearchService.js";
import { normalizeDataset } from "../src/parsers/normalizeDataset.js";

const MOCK_KEY = "test+service/key=";

function respond(body: unknown, status = 200) {
  return vi.fn().mockImplementation(async () =>
    typeof body === "string"
      ? new Response(body, { status })
      : Response.json(body, { status })
  );
}

/** 검색 서비스 v2 응답 형식 */
function makeSearchBody(items: object[]) {
  return { result: { sum: items.length, dataCount: items.length, data: items } };
}

function gatewayError(errMsg: string, returnAuthMsg: string, code: string) {
  return {
    OpenAPI_ServiceResponse: {
      cmmMsgHeader: { errMsg, returnAuthMsg, returnReasonCode: code },
    },
  };
}

/** 실제 v2 응답 단건 형태 */
const API_ITEM = {
  dataName: "지연열차 승차권",
  organization: "한국철도공사",
  dataType: "API",
  dataProvisionType: "REST",
  dataDescription: "지연열차 정보",
  updateDate: "2025-12-01 09:01:38",
  detailPageUrl: "https://data.go.kr/data/15141099/openapi.do",
  keywords: "[지연열차, 환급금]",
  firstBrmName: "교통물류",
  coreData: "true",
  corpApi: "false",
};

const STD_ITEM = {
  dataName: "전국버스차고지표준데이터",
  organization: "",
  dataType: "STD",
  dataProvisionType: "다운로드",
  detailPageUrl: "https://data.go.kr/data/15155697/standard.do",
  keywords: null,
  coreData: "false",
  corpApi: "true",
};

function search(fetchFn: unknown, options = { keyword: "축제" }) {
  return searchPublicDatasets(options, MOCK_KEY, fetchFn as typeof fetch);
}

afterEach(() => vi.useRealTimers());

describe("searchPublicDatasets (검색서비스 v2, 15160586)", () => {
  it("문자열로 오는 불리언·키워드·수정일·URL을 변환한다", async () => {
    const [api, std] = await search(respond(makeSearchBody([API_ITEM, STD_ITEM])));

    expect(api).toMatchObject({
      id: "15141099",
      title: "지연열차 승차권",
      orgNm: "한국철도공사",
      serviceType: "OpenAPI",
      lastUpdtDt: "2025-12-01",
      detailUrl: "https://www.data.go.kr/data/15141099/openapi.do",
      tags: ["지연열차", "환급금"],
      coreData: true,
      corpApi: false,
    });
    expect(std).toMatchObject({ tags: [], coreData: false, corpApi: true });
    expect(normalizeDataset(std!)).toMatchObject({
      type: "STD",
      provider: "미상",
      updateCycle: "미확인",
    });
  });

  it("v2 경로에 GET으로 요청하고 목록 파라미터는 쉼표로 연결한다", async () => {
    const fetchFn = respond(makeSearchBody([]));
    await searchPublicDatasets(
      { keyword: "R&D", size: 5, page: 2, organizations: ["기상청", "국토교통부"] },
      MOCK_KEY,
      fetchFn as unknown as typeof fetch
    );

    const [rawUrl, init] = fetchFn.mock.calls[0]!;
    const url = new URL(rawUrl as string);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(url.origin + url.pathname).toBe(
      "https://apis.data.go.kr/AAAAAAA/GetSearchDataList/v2/search"
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      serviceKey: MOCK_KEY,
      keyword: "R&D",
      page: "2",
      size: "5",
      dataType: "FILE,API,STD",
      organizations: "기상청,국토교통부",
      sort: "_sort",
      sortOrder: "DESC",
    });
  });

  it.each([
    ["Decoding 키는 한 번 인코딩", "ab+c/d=", "ab%2Bc%2Fd%3D"],
    ["Encoding 키는 그대로", "ab%2Bc%2Fd%3D", "ab%2Bc%2Fd%3D"],
  ])("%s", async (_name, key, expected) => {
    const fetchFn = respond(makeSearchBody([]));
    await searchPublicDatasets({ keyword: "a" }, key, fetchFn as unknown as typeof fetch);
    expect(fetchFn.mock.calls[0]![0]).toContain(`serviceKey=${expected}&`);
  });

  it("미등록 키(403)는 상태·원인·신청 안내를 보여주고 재시도하지 않는다", async () => {
    const fetchFn = respond(
      gatewayError("SERVICE_KEY_IS_NOT_REGISTERED_ERROR", "등록되지 않은 서비스키", "30"),
      403
    );
    await expect(search(fetchFn)).rejects.toThrow(
      /HTTP 403.*SERVICE_KEY_IS_NOT_REGISTERED_ERROR.*코드 30.*15160586.*인증키/
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("HTTP 200으로 온 게이트웨이 오류는 빈 결과가 아니라 에러다", async () => {
    const fetchFn = respond(gatewayError("HTTP_ERROR", "HTTP 에러", "04"));
    await expect(search(fetchFn)).rejects.toThrow(/HTTP 200.*HTTP_ERROR.*코드 04/);
  });

  it("XML 오류 본문에서도 원인을 읽는다", async () => {
    const xml =
      "<OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>SERVICE ERROR</errMsg>" +
      "<returnAuthMsg>LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR</returnAuthMsg>" +
      "<returnReasonCode>22</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>";
    await expect(search(respond(xml))).rejects.toThrow(/LIMITED_NUMBER.*코드 22/);
  });

  it("HTTP 500은 한 번 재시도한 뒤 상태와 본문을 보여주며 키는 가린다", async () => {
    const fetchFn = respond(`Unexpected errors ${MOCK_KEY} ${encodeURIComponent(MOCK_KEY)}`, 500);
    const error: Error = await search(fetchFn).catch((e) => e);
    expect(error.message).toContain("HTTP 500 — Unexpected errors *** ***");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("500 뒤 재시도가 타임아웃돼도 HTTP 상태가 남는다", async () => {
    vi.useFakeTimers();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal!.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError"))
            )
          )
      );
    const assertion = expect(search(fetchFn)).rejects.toThrow(
      /타임아웃 \(15000ms 초과\); 이전 시도 HTTP 500/
    );
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("네트워크 장애는 cause까지 보여준다", async () => {
    const fetchFn = vi.fn().mockRejectedValue(
      new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } })
    );
    await expect(search(fetchFn)).rejects.toThrow(
      "네트워크 오류: fetch failed (ENOTFOUND)"
    );
  });

  it("빈 data 배열이면 빈 배열을 반환한다", async () => {
    await expect(search(respond(makeSearchBody([])))).resolves.toEqual([]);
  });
});
