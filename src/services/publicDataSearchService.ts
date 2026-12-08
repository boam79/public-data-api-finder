/**
 * 공공데이터활용지원센터_검색서비스 (ID: 15160586, v2)
 *
 * 공식 Swagger: https://www.data.go.kr/data/15160586/openapi.do 페이지에 내장
 *
 * 엔드포인트: GET https://apis.data.go.kr/AAAAAAA/GetSearchDataList/v2/search
 *   (경로의 "AAAAAAA"는 자리표시자가 아니라 실제 경로의 일부)
 * 인증: serviceKey 쿼리 파라미터
 *
 * 요청 쿼리 (모두 선택, 문자열):
 *   keyword       - 검색어
 *   page / size   - 페이지(최대 90000) / 페이지당 건수(최대 10000)
 *   dataType      - "FILE" | "API" | "STD", 여러 개는 쉼표로 연결
 *   organizations - 제공기관명, 여러 개는 쉼표로 연결(OR)
 *   brm           - 분류체계
 *   gte / lte     - 수정일 범위 (YYYY-MM-DD)
 *   sort          - "_sort"(정확도) | "inqireCo"(조회) | "reqCo"(활용) | "updtDt"(수정일)
 *   sortOrder     - "DESC" | "ASC" (대문자만 인식)
 *
 * 응답: { result: { sum, dataCount, data: [...] } }
 *   불리언(coreData, corpApi)과 keywords("[a, b]")는 문자열로 온다.
 * 게이트웨이 오류: { OpenAPI_ServiceResponse: { cmmMsgHeader: {...} } }
 *   HTTP 200으로 오는 경우도 있다.
 */

import type { RawSearchItem } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { fetchWithRetry } from "../utils/retry.js";

const SEARCH_URL =
  "https://apis.data.go.kr/AAAAAAA/GetSearchDataList/v2/search";

const SERVICE_NOTICE =
  "data.go.kr에서 공공데이터활용지원센터_검색서비스(ID:15160586) 활용 신청 여부와 인증키를 확인하세요.";

/**
 * 요청당 타임아웃. 실측 정상 응답은 0.03~1.5초지만, 장애 시에는 약 10초 뒤에야
 * HTTP 500이 오기도 한다. 상태 코드가 타임아웃에 가려지지 않도록 그보다 길게 둔다.
 */
export const SEARCH_TIMEOUT_MS = 15_000;

export interface SearchOptions {
  keyword: string;
  size?: number;
  page?: number;
  /** 기본값: ["FILE","API","STD"] — 전체 타입 검색. 점수화 단계에서 API형 우대 */
  dataType?: string[];
  /** 1차 분류체계 (예: "문화관광", "교통물류", "공공행정") */
  brm?: string;
  /** 제공기관 이름 (정확한 명칭) */
  organizations?: string[];
  /** 수정일 이상 필터 (YYYY-MM-DD) */
  gte?: string;
  /** 수정일 이하 필터 (YYYY-MM-DD) */
  lte?: string;
  /** 정렬 기준: "_sort"(정확도) | "reqCo"(활용순) | "inqireCo"(조회순) | "updtDt"(수정일) */
  sort?: "_sort" | "reqCo" | "inqireCo" | "updtDt";
  /** 정렬 방향 */
  sortOrder?: "DESC" | "ASC";
}

export type FetchFn = typeof fetch;

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/** "[교통, 버스]" 형태의 문자열 → 태그 배열 */
function parseKeywords(value: unknown): string[] {
  return text(value)
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

/** 검색 서비스 응답 단건 → RawSearchItem 매핑 */
function mapItem(item: Record<string, unknown>): RawSearchItem {
  const rawType = text(item["dataType"]);
  // 응답의 URL은 www 없는 호스트라 301 리다이렉트된다
  const detailUrl = text(item["detailPageUrl"]).replace(
    /^https?:\/\/data\.go\.kr\//,
    "https://www.data.go.kr/"
  );

  return {
    // v2 응답에는 식별자 필드가 없어 상세 URL에서 추출한다
    id: detailUrl.match(/\/data\/(\d+)\//)?.[1] ?? "",
    title: text(item["dataName"]),
    orgNm: text(item["organization"]),
    serviceType: rawType === "API" ? "OpenAPI" : rawType,
    apiType: text(item["dataProvisionType"]),
    description: text(item["dataDescription"]),
    lastUpdtDt: text(item["updateDate"]).slice(0, 10),
    category: text(item["firstBrmName"]),
    detailUrl,
    tags: parseKeywords(item["keywords"]),
    coreData: text(item["coreData"]) === "true",
    corpApi: text(item["corpApi"]) === "true",
  };
}

/** 정상 응답이면 items 배열, 아니면 null */
function extractItems(body: unknown): RawSearchItem[] | null {
  const result = (body as { result?: { data?: unknown } } | null)?.result;
  if (!result || !Array.isArray(result.data)) return null;
  return (result.data as Record<string, unknown>[]).map(mapItem);
}

/** 인증키가 오류 메시지·로그에 섞여 나가지 않도록 가린다 */
function redact(message: string, serviceKey: string): string {
  const forms = [serviceKey, encodeURIComponent(serviceKey)];
  try {
    forms.push(decodeURIComponent(serviceKey));
  } catch {
    // 디코딩할 수 없는 키는 원문 형태만 가린다
  }
  return forms.reduce((m, k) => (k ? m.split(k).join("***") : m), message);
}

/** 오류 응답 본문(JSON 또는 XML)에서 원인을 뽑아낸다 */
function describeErrorBody(raw: string): { detail: string; code: string } {
  const field = (name: string) =>
    raw.match(new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`))?.[1] ??
    raw.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ??
    "";

  const code = field("returnReasonCode");
  const parts = [field("errMsg"), field("returnAuthMsg")].filter(Boolean);
  if (code) parts.push(`코드 ${code}`);

  const detail = parts.length
    ? parts.join(", ")
    : raw.replace(/\s+/g, " ").trim().slice(0, 200) || "본문 없음";
  return { detail, code };
}

function buildApiError(status: number, raw: string, serviceKey: string): Error {
  const { detail, code } = describeErrorBody(raw);
  // 20: 접근 거부, 30: 미등록 키, 31: 기한 만료
  const isKeyProblem =
    status === 401 || status === 403 || ["20", "30", "31"].includes(code);
  const message = redact(
    `공공데이터 검색 API 오류: HTTP ${status} — ${detail}` +
      (isKeyProblem ? `. ${SERVICE_NOTICE}` : ""),
    serviceKey
  );
  logger.error("검색 API 오류 응답", { message });
  return new Error(message);
}

/** fetch 실패의 실제 원인(DNS, 연결 거부 등)은 cause에 담겨 있다 */
function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause as { code?: string; message?: string } | undefined;
  const reason = cause?.code ?? cause?.message;
  return reason ? `${err.message} (${reason})` : err.message;
}

/** 공공데이터포털 검색 서비스로 키워드 검색 */
export async function searchPublicDatasets(
  options: SearchOptions,
  serviceKey: string,
  fetchFn: FetchFn = fetch
): Promise<RawSearchItem[]> {
  const {
    keyword,
    size = 20,
    page = 1,
    dataType = ["FILE", "API", "STD"],
    brm,
    organizations,
    gte,
    lte,
    sort = "_sort",
    sortOrder = "DESC",
  } = options;

  const params = new URLSearchParams({
    keyword,
    page: String(page),
    size: String(size),
    dataType: dataType.join(","),
    sort,
    sortOrder,
  });
  if (brm) params.set("brm", brm);
  if (organizations?.length) params.set("organizations", organizations.join(","));
  if (gte) params.set("gte", gte);
  if (lte) params.set("lte", lte);

  // Encoding 키(%XX 포함)는 그대로, Decoding 키는 한 번만 인코딩한다.
  // 이중 인코딩하거나 Decoding 키를 그대로 붙이면 "등록되지 않은 서비스키"(403)가 된다.
  const encodedKey = /%[0-9A-Fa-f]{2}/.test(serviceKey)
    ? serviceKey
    : encodeURIComponent(serviceKey);
  const url = `${SEARCH_URL}?serviceKey=${encodedKey}&${params}`;

  logger.info("searchPublicDatasets 호출", { keyword, size, page });

  let res: Response;
  let raw: string;
  try {
    res = await fetchWithRetry(
      url,
      { method: "GET", headers: { Accept: "application/json" } },
      { maxAttempts: 2, baseDelayMs: 500, timeoutMs: SEARCH_TIMEOUT_MS, fetchFn }
    );
    raw = await res.text();
  } catch (err) {
    const message = redact(describeNetworkError(err), serviceKey);
    logger.error("네트워크 오류", { message });
    throw new Error(`공공데이터 검색 네트워크 오류: ${message}`);
  }

  if (!res.ok) throw buildApiError(res.status, raw, serviceKey);

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw buildApiError(res.status, raw, serviceKey);
  }

  const items = extractItems(body);
  if (!items) throw buildApiError(res.status, raw, serviceKey);
  return items;
}

export function getServiceKey(): string {
  const key = process.env["PUBLIC_DATA_SERVICE_KEY"];
  if (!key) {
    throw new Error(
      "PUBLIC_DATA_SERVICE_KEY 환경변수가 설정되지 않았습니다."
    );
  }
  return key;
}
