/**
 * app-saving (KR) 2-Tier Curation & RADAR Worker
 * - 네이버 API 허브 전용: 블로그(search/v1/blog) + 웹문서(search/v1/webkr) 병행 수집
 * - Supabase 테이블: saving_posts (공개 읽기), saving_radar (비공개, Service Role 전용)
 * - 1~13번 규칙 유지:
 *   TIER_1 / TIER_2 자동 분기, is_pinned 고정글 보호, 하루 게시 상한(8건),
 *   7일 경과 noindex,follow 및 사이트맵 제외, RADAR 14일/30일 집계 및 텔레그램 1회 알림,
 *   쿠팡 파트너스 간편 링크 상수 분리, 2단계 선택적 Gemini 요약
 * - 관리자 페이지(admin.html) 이메일·비밀번호 로그인 및 내부 관리 API
 */

const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_Mk7cEHmeyPsTmhhYitHs_Q_LPexoRKz";
const DEFAULT_WEBAPP_BASE_URL = "https://jubjub.tapifykit.com";

// 하루 자동 게시 상한 (5~10건)
const MAX_DAILY_AUTO_POSTS = 8;

// 한 번의 수집 배치에서 동일 mallName 상품 최대 허용 건수 (특정 쇼핑몰 도배 방지)
const MAX_PER_MALL_PER_BATCH = 2;

// 상시 추천·제휴 링크 분리 상수 (나중에 발급받은 URL 1~2줄만 교체하면 전체 TIER_2 특가 핫딜 글에 일괄 반영)
const COUPANG_PARTNERS_SIMPLE_URL = "https://link.coupang.com/a/REPLACE_ME";
const BENEFIT_TIP_URL_1 = COUPANG_PARTNERS_SIMPLE_URL;
const BENEFIT_TIP_URL_2 = "";

// 국내 제휴 도메인 규칙표 (1순위: cleanUrl 호스트네임 매칭)
// 예: "example.co.kr": (cleanUrl) => `https://partner.example.co.kr/?url=${encodeURIComponent(cleanUrl)}`
const AFFILIATE_RULES = {};

// 국내 쇼핑몰 이름(mallName) 기준 제휴 규칙표 (2순위: 네이버 쇼핑 리다이렉트 URL 대응)
// 예: "11번가": (cleanUrl) => `https://partner.example.co.kr/?url=${encodeURIComponent(cleanUrl)}`
const AFFILIATE_MALL_RULES = {};

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "ref", "ref_", "affid", "fbclid", "gclid", "n_media", "n_query",
]);

// 타인 추천 코드·링크 감지 정규식 (비공개 RADAR로 보내 14일 내 3회 이상 시 텔레그램 알림)
const REFERRAL_KEYWORD_REGEX = /(추천인|추천코드|초대코드|referral\s*code|invite\s*code|referral\s*link|invite\s*link)/i;

// 저단가(퀴즈·단순 출석·소액 포인트) 제외 필터
const LOW_VALUE_REGEX = /(퀴즈|정답|만보기|출석체크|출석\s*이벤트|돈버는\s*퀴즈|캐시워크|토스\s*행운퀴즈|1원|10원|50원|100원|오퀴즈|타임스프레드)/i;

// 후기·가이드성 잡글 제외 필터 (실제 핫딜이 아닌 정보성 블로그 글 차단)
const EXCLUDE_REGEX = /(단점|사는\s*법|사는법|후기|내돈내산|솔직|비교정리|총정리)/i;

// 허용 메인 카테고리
const ALLOWED_CATEGORIES = [
  "즉시 지급(포인트·쿠폰)",
  "추첨 이벤트",
  "특가 핫딜",
];

// 블로그·웹문서 검색 기본 키워드 (저단가 퀴즈·단순 포인트 제외, 쇼핑·핫딜·여행·고단가 금융 이벤트 중심)
const DEFAULT_NAVER_QUERIES = [
  "특가 핫딜 할인",
  "쇼핑 기획전 특가",
  "여행 항공 숙소 특가",
  "계좌개설 카드 이벤트 상품권",
];

// 쇼핑 검색 API 대신 웹문서 검색(search/v1/webkr)에 추가로 사용할 쇼핑·여행 기획전 전용 쿼리
const DEFAULT_WEB_QUERIES = [
  "오늘의 특가 타임딜 기획전",
  "항공권 숙소 특가 프로모션 할인",
  "브랜드데이 원데이 특가 세일",
  "온라인 최저가 핫딜 쿠폰",
];

function sendJson(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// HTML 태그(<b>, </b> 등) 및 엔티티 제거
function stripHtml(str) {
  return String(str || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

// 1단계 결정적 텍스트 정제: URL, 퍼센트 인코딩, 빈 따옴표, 과도한 특수기호, 해시태그, 상투어 정리
function cleanText(str) {
  return stripHtml(str)
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/%[0-9A-Fa-f]{2}/g, " ")
    .replace(/%[0-9A-Fa-f](?=\s|$)/g, " ")
    .replace(/""|''/g, " ")
    .replace(/#[^\s#]+/g, " ")
    .replace(/(감사합니다|포스팅을\s*마칩니다|글을\s*마칩니다|도움이\s*되셨길\s*바랍니다)/g, " ")
    .replace(/[\[\]★※=]{1,}|~{2,}/g, " ")
    .replace(/\.{2,}|…+/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s|·\-:,/]+|[\s|·\-:,/]+$/g, "")
    .trim();
}

// 추적 파라미터 제거 (외부 fetch/리다이렉트 추적 없음)
function stripTrackingParams(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const toDelete = [];
    for (const key of parsed.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
        toDelete.push(key);
      }
    }
    toDelete.forEach((k) => parsed.searchParams.delete(k));
    return parsed.toString();
  } catch (_) {
    return String(rawUrl).trim();
  }
}

// 제휴 링크 매칭 고도화:
// 1순위: cleanUrl 호스트네임이 AFFILIATE_RULES 도메인과 일치하는지 검사
// 2순위: 네이버 쇼핑 API 리다이렉트 URL 대응을 위해 mallName 기준 AFFILIATE_MALL_RULES 검사
function matchAffiliateLink(cleanUrl, mallName = "") {
  if (cleanUrl) {
    try {
      const hostname = new URL(cleanUrl).hostname.toLowerCase().replace(/^www\./, "");
      for (const [domain, rule] of Object.entries(AFFILIATE_RULES)) {
        const normalized = domain.toLowerCase().replace(/^www\./, "");
        if (hostname === normalized || hostname.endsWith(`.${normalized}`)) {
          if (typeof rule === "function") {
            const built = rule(cleanUrl);
            if (built) return built;
          } else if (typeof rule === "string" && rule.trim()) {
            return rule.replace("{URL}", encodeURIComponent(cleanUrl));
          }
        }
      }
    } catch (_) {}
  }

  const normalizedMall = String(mallName || "").trim().toLowerCase();
  if (normalizedMall) {
    for (const [mallKey, rule] of Object.entries(AFFILIATE_MALL_RULES)) {
      const targetKey = String(mallKey || "").trim().toLowerCase();
      if (!targetKey) continue;
      if (normalizedMall === targetKey || normalizedMall.includes(targetKey)) {
        if (typeof rule === "function") {
          const built = rule(cleanUrl);
          if (built) return built;
        } else if (typeof rule === "string" && rule.trim()) {
          return rule.replace("{URL}", encodeURIComponent(cleanUrl || ""));
        }
      }
    }
  }

  return null;
}

function isOlderThanDays(dateStr, days) {
  if (!dateStr) return false;
  const ts = Date.parse(dateStr);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts > days * 24 * 60 * 60 * 1000;
}

function hasExternalReferral(item) {
  const text = `${item.title || ""} ${item.description || ""}`;
  return REFERRAL_KEYWORD_REGEX.test(text);
}

function isLowValueItem(item) {
  const text = `${item.title || ""} ${item.description || ""}`;
  return LOW_VALUE_REGEX.test(text);
}

function isExcludedItem(item) {
  const text = `${item.title || ""} ${item.description || ""}`;
  return EXCLUDE_REGEX.test(text);
}

// 단어 중간이 아니라 마지막 공백/단어 단위로 깔끔히 자르는 유틸
function truncateByWord(text, maxLen = 25) {
  const clean = String(text || "").trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxLen * 0.5)) {
    return sliced.slice(0, lastSpace).trim();
  }
  return sliced.trim();
}

// 마지막 마침표(.) 기준으로 잘라 문장이 중간에 끊기지 않게 처리 (폴백용)
function truncateBySentence(text, maxLen = 140) {
  const clean = String(text || "").trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastDot = Math.max(sliced.lastIndexOf("."), sliced.lastIndexOf("!"), sliced.lastIndexOf("?"));
  if (lastDot >= 20) {
    return sliced.slice(0, lastDot + 1).trim();
  }
  return truncateByWord(clean, maxLen);
}

// 네이버 API 허브 텍스트 기반 카테고리 분류
function classifyCategory(title, description, sourceType = "blog") {
  if (sourceType === "shop") return "특가 핫딜";
  const text = `${title || ""} ${description || ""}`;
  if (/(특가|핫딜|타임딜|원데이|세일|할인|기획전|최저가|골드박스|브랜드데이|항공|숙소|호텔|리조트|여행)/.test(text)) {
    return "특가 핫딜";
  }
  if (/(추첨|응모|당첨|래플|경품)/.test(text)) {
    return "추첨 이벤트";
  }
  return "즉시 지급(포인트·쿠폰)";
}

// 네이버 API 허브 텍스트 기반 카테고리 분류
// 2단계 선택적 Gemini 요약 (상한 통과 최종 후보만 호출)
// - gemini-3.5-flash-lite 호출 후 503(high demand) 시 즉시 gemini-3-flash-preview로 1회 재시도
// - 실패 시 errors 기록 후 1단계 정제 텍스트를 마지막 마침표(.) 기준으로 폴백
async function refineWithGemini(env, row, errors = []) {
  const apiKey = (env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return {
      ...row,
      title: truncateByWord(row.title, 25) || row.title,
      description: truncateBySentence(row.description, 120) || row.description,
    };
  }

  const prompt = [
    "다음 국내 혜택/핫딜 검색 결과에서 [핵심 할인·혜택 내용]과 [적용 조건·기한] 팩트만 추출하여 한국어 카드 UI용 JSON으로만 응답하세요.",
    '키: {"title": "...", "description": "..."}',
    "규칙:",
    "1. title: 공백 포함 25자 이내로 작성하고, '퍼센트' 대신 '%' 기호를 사용해 절대 단어 중간에서 잘리지 않게 하세요. 대괄호 남발 및 특수기호를 제거하세요.",
    "2. description: 원문 스니펫의 문장 구조나 블로거/광고주 홍보 말투('~만나보세요', '~서둘러 구매하세요' 등)를 절대 그대로 베끼지 마세요.",
    "3. description: 큐레이터가 직접 정리한 듯한 객관적이고 건조한 안내문('~혜택이 제공되는 프로모션입니다. ~조건으로 이용할 수 있습니다.') 1~2문장(75~100자)으로 완전히 새롭게 재작성하세요. 해시태그·URL·특수기호·말줄임표는 절대 금지입니다.",
    `원문 제목: ${row.title}`,
    `원문 내용: ${row.description}`,
  ].join("\n");

  const callModel = async (modelName) => {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
        }),
      }
    );
    return resp;
  };

  try {
    let resp = await callModel("gemini-3.5-flash-lite");
    if (resp.status === 503) {
      errors.push("Gemini 요약 503 감지 (gemini-3.5-flash-lite) -> gemini-3-flash-preview 재시도");
      resp = await callModel("gemini-3-flash-preview");
    }

    if (!resp.ok) {
      const text = await resp.text();
      errors.push(`Gemini 요약 실패 (${resp.status}): ${text.slice(0, 120)}`);
      return {
        ...row,
        title: truncateByWord(row.title, 25) || row.title,
        description: truncateBySentence(row.description, 120) || row.description,
      };
    }

    const data = await resp.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawText);
    const nextTitle = truncateByWord(cleanText(parsed.title || ""), 25);
    const nextDesc = cleanText(parsed.description || "");
    return {
      ...row,
      title: nextTitle || truncateByWord(row.title, 25) || row.title,
      description: nextDesc || truncateBySentence(row.description, 120) || row.description,
    };
  } catch (err) {
    errors.push(`Gemini 요약 예외: ${err.message || String(err)}`);
    return {
      ...row,
      title: truncateByWord(row.title, 25) || row.title,
      description: truncateBySentence(row.description, 120) || row.description,
    };
  }
}

// 정규화된 서비스 키/이름 추출 (RADAR 집계용)
function normalizeService(title, url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const parts = host.split(".");
    const base = parts.length >= 2 ? parts[parts.length - 2] : host;
    const isNaverOrPortal = /(naver|blog|cafe|post|tistory|daum|kakao|google)/.test(base);
    if (!isNaverOrPortal && base) {
      return { key: base, name: base.toUpperCase() };
    }
  } catch (_) {}

  const firstWords = String(title || "")
    .replace(/[^\w가-힣\s]/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(" ");
  const key = (firstWords || "unknown").toLowerCase().replace(/\s+/g, "-");
  return { key, name: firstWords || "미분류 서비스" };
}

async function sendTelegramRadarAlert(env, siteLabel, serviceName, hitCount, sampleUrl) {
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = (env.TELEGRAM_CHAT_ID || "").trim();
  if (!token || !chatId) return false;

  const text = `[${siteLabel} RADAR] ${serviceName} | 최근 14일 ${hitCount}건 감지 | ${sampleUrl || ""}`.trim();
  try {
    const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    });
    return resp.ok;
  } catch (_) {
    return false;
  }
}

// 최근 감지일로부터 30일이 지난 RADAR 항목 자동 삭제
async function cleanupOldRadar(supabaseUrl, serviceKey) {
  const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  await fetch(`${supabaseUrl}/rest/v1/saving_radar?last_seen_at=lt.${encodeURIComponent(cutoffIso)}`, {
    method: "DELETE",
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  }).catch(() => {});
}

// 이미 TIER_1에 등록된 서비스는 RADAR 집계에서 자동 제외
async function fetchTier1Keywords(supabaseUrl, serviceKey) {
  const keywords = new Set();
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/saving_posts?select=title,origin_url,affiliate_url&tier=eq.TIER_1&limit=500`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (!resp.ok) return keywords;
    const rows = await resp.json();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row.title) keywords.add(String(row.title).toLowerCase());
      for (const u of [row.origin_url, row.affiliate_url]) {
        if (!u) continue;
        try {
          keywords.add(new URL(u).hostname.toLowerCase().replace(/^www\./, ""));
        } catch (_) {}
      }
    }
  } catch (_) {}
  return keywords;
}

async function recordRadarHit(env, supabaseUrl, serviceKey, item, tier1Keywords) {
  const { key, name } = normalizeService(item.title, item.cleanUrl);
  for (const kw of tier1Keywords) {
    if (kw.includes(key)) return;
  }

  const siteLabel = (env.RADAR_SITE_LABEL || "KR").trim().toUpperCase();
  const nowIso = new Date().toISOString();
  const cutoff14Ms = Date.now() - 14 * 24 * 60 * 60 * 1000;

  const existingResp = await fetch(
    `${supabaseUrl}/rest/v1/saving_radar?service_key=eq.${encodeURIComponent(key)}&limit=1`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  const existingRows = existingResp.ok ? await existingResp.json() : [];
  const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

  if (existing) {
    const prevHits = Array.isArray(existing.recent_hits) ? existing.recent_hits : [];
    const filteredHits = prevHits.filter((iso) => {
      const ts = Date.parse(iso);
      return Number.isFinite(ts) && ts >= cutoff14Ms;
    });
    filteredHits.push(nowIso);
    const nextCount = filteredHits.length;

    const lastNotifiedAt = existing.last_notified_at || null;
    const canNotify = !lastNotifiedAt || isOlderThanDays(lastNotifiedAt, 14);
    const shouldNotify = nextCount >= 3 && canNotify;

    await fetch(`${supabaseUrl}/rest/v1/saving_radar?id=eq.${encodeURIComponent(existing.id)}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        hit_count: nextCount,
        recent_hits: filteredHits,
        last_seen_at: nowIso,
        sample_url: item.cleanUrl,
        site_label: siteLabel,
      }),
    });

    if (shouldNotify) {
      const sent = await sendTelegramRadarAlert(env, siteLabel, existing.service_name || name, nextCount, item.cleanUrl);
      if (sent) {
        await fetch(`${supabaseUrl}/rest/v1/saving_radar?id=eq.${encodeURIComponent(existing.id)}`, {
          method: "PATCH",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ last_notified_at: nowIso }),
        });
      }
    }
  } else {
    await fetch(`${supabaseUrl}/rest/v1/saving_radar`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        service_key: key,
        service_name: name,
        site_label: siteLabel,
        hit_count: 1,
        recent_hits: [nowIso],
        sample_url: item.cleanUrl,
        last_seen_at: nowIso,
      }),
    });
  }
}

async function fetchTodayAutoPostCount(supabaseUrl, serviceKey) {
  const startOfDayIso = new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString();
  const resp = await fetch(
    `${supabaseUrl}/rest/v1/saving_posts?select=id&is_pinned=eq.false&created_at=gte.${encodeURIComponent(startOfDayIso)}`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  if (!resp.ok) return 0;
  const rows = await resp.json();
  return Array.isArray(rows) ? rows.length : 0;
}

async function fetchExistingKeys(supabaseUrl, serviceKey) {
  const urls = new Set();
  const titles = new Set();
  const resp = await fetch(
    `${supabaseUrl}/rest/v1/saving_posts?select=title,origin_url,is_pinned&order=created_at.desc&limit=1000`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  if (!resp.ok) return { urls, titles };
  const rows = await resp.json();
  for (const row of Array.isArray(rows) ? rows : []) {
    // is_pinned=true 글은 자동 정리·중복 제거 대상에서 제외
    if (row.is_pinned) continue;
    if (row.origin_url) urls.add(String(row.origin_url).trim());
    if (row.title) titles.add(String(row.title).trim().toLowerCase());
  }
  return { urls, titles };
}

// NCP NAVER API HUB 호출 확장:
// - NAVER_API_HUB_URL이 있으면 기존 분기 그대로 유지
// - NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 사용 시 블로그(blog) + 웹문서(webkr) 병행 수집 (DEFAULT_WEB_QUERIES 포함)
async function fetchNaverHubItems(env, errors = []) {
  const hubUrl = (env.NAVER_API_HUB_URL || "").trim();
  const clientId = (env.NAVER_CLIENT_ID || "").trim();
  const clientSecret = (env.NAVER_CLIENT_SECRET || "").trim();
  const results = [];

  if (hubUrl) {
    try {
      const resp = await fetch(hubUrl, {
        headers: { Accept: "application/json" },
      });
      if (resp.ok) {
        const data = await resp.json();
        const items = Array.isArray(data) ? data : (data.items || []);
        for (const it of items) {
          results.push({
            ...it,
            _sourceType: it._sourceType || "blog",
            mallName: it.mallName || "",
            lprice: it.lprice || "",
          });
        }
      } else {
        const text = await resp.text();
        errors.push(`NAVER_API_HUB_URL 실패 (${resp.status}): ${text.slice(0, 150)}`);
      }
    } catch (err) {
      errors.push(`NAVER_API_HUB_URL 예외: ${err.message || String(err)}`);
    }
    return results;
  }

  if (!clientId || !clientSecret) {
    errors.push("NAVER_API_HUB_URL 또는 NAVER_CLIENT_ID/NAVER_CLIENT_SECRET 환경변수가 설정되지 않았습니다.");
    return results;
  }

  const ncpHeaders = {
    "X-NCP-APIGW-API-KEY-ID": clientId,
    "X-NCP-APIGW-API-KEY": clientSecret,
  };

  // 1) 블로그 검색 (search/v1/blog): 신규 앱테크/추천인 RADAR 포착 및 TIER_2 일반 혜택용
  for (const q of DEFAULT_NAVER_QUERIES) {
    const apiUrl = `https://naverapihub.apigw.ntruss.com/search/v1/blog?query=${encodeURIComponent(q)}&display=10&sort=date`;
    try {
      const resp = await fetch(apiUrl, { headers: ncpHeaders });
      if (!resp.ok) {
        const text = await resp.text();
        errors.push(`NCP 블로그 검색 실패 [${q}] (${resp.status}): ${text.slice(0, 150)}`);
        continue;
      }
      const data = await resp.json();
      if (Array.isArray(data.items)) {
        for (const it of data.items) {
          results.push({ ...it, _sourceType: "blog", mallName: "", lprice: "" });
        }
      }
    } catch (err) {
      errors.push(`NCP 블로그 검색 예외 [${q}]: ${err.message || String(err)}`);
    }
  }

  // 2) 웹문서 검색 (search/v1/webkr): 공식 이벤트 페이지 및 쇼핑·여행 기획전 직링크 확보용
  const webQueries = [...new Set([...DEFAULT_NAVER_QUERIES, ...DEFAULT_WEB_QUERIES])];
  for (const q of webQueries) {
    const apiUrl = `https://naverapihub.apigw.ntruss.com/search/v1/webkr?query=${encodeURIComponent(q)}&display=10`;
    try {
      const resp = await fetch(apiUrl, { headers: ncpHeaders });
      if (!resp.ok) {
        const text = await resp.text();
        errors.push(`NCP 웹문서 검색 실패 [${q}] (${resp.status}): ${text.slice(0, 150)}`);
        continue;
      }
      const data = await resp.json();
      if (Array.isArray(data.items)) {
        for (const it of data.items) {
          results.push({ ...it, _sourceType: "web", mallName: "", lprice: "" });
        }
      }
    } catch (err) {
      errors.push(`NCP 웹문서 검색 예외 [${q}]: ${err.message || String(err)}`);
    }
  }

  return results;
}

async function runCrawlPipeline(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!serviceKey) {
    return { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다." };
  }

  await cleanupOldRadar(supabaseUrl, serviceKey);
  const { urls: existingUrls, titles: existingTitles } = await fetchExistingKeys(supabaseUrl, serviceKey);
  const tier1Keywords = await fetchTier1Keywords(supabaseUrl, serviceKey);

  const todayCount = await fetchTodayAutoPostCount(supabaseUrl, serviceKey);
  const remainingQuota = Math.max(0, MAX_DAILY_AUTO_POSTS - todayCount);

  const errors = [];
  const rawItems = await fetchNaverHubItems(env, errors);
  const seenBatchUrls = new Set();
  const seenBatchTitles = new Set();
  const mallBatchCount = new Map();

  const tier1Candidates = [];
  const tier2Candidates = [];
  let radarCount = 0;

  for (const raw of rawItems) {
    const sourceType = raw._sourceType || "blog";
    const mallName = cleanText(raw.mallName || "");
    const rawLprice = Number(String(raw.lprice || "").replace(/[^\d]/g, ""));
    const hasValidPrice = Number.isFinite(rawLprice) && rawLprice > 0;

    let title = cleanText(raw.title || "");
    let description = cleanText(raw.description || "");

    // 쇼핑 API 항목 1차 정제: 제목 앞에 [mallName], 설명에 최저가 정보 포함
    if (sourceType === "shop") {
      if (mallName && !title.startsWith(`[${mallName}]`)) {
        title = `[${mallName}] ${title}`;
      }
      const priceText = hasValidPrice ? `최저가 ${rawLprice.toLocaleString()}원` : "특가 할인 상품";
      const extraMeta = [raw.brand, raw.category3, raw.category2].map((v) => cleanText(v)).filter(Boolean).join(" · ");
      description = cleanText(
        [priceText, extraMeta, description].filter(Boolean).join(" | ")
      );
    }

    const originalRawUrl = String(raw.originallink || raw.link || "").trim();
    const cleanUrl = stripTrackingParams(originalRawUrl);
    if (!title || !cleanUrl) continue;

    // 저단가 퀴즈·출석·소액 포인트 제외
    if (isLowValueItem({ title, description })) continue;

    // 후기·가이드성 잡글 제외
    if (isExcludedItem({ title, description })) continue;

    // 한 번의 수집 배치에서 동일 mallName 상품은 최대 2건까지만 후보에 포함 (도배 방지)
    if (sourceType === "shop" && mallName) {
      const mallKey = mallName.toLowerCase();
      const prevCount = mallBatchCount.get(mallKey) || 0;
      if (prevCount >= MAX_PER_MALL_PER_BATCH) continue;
    }

    const titleKey = title.toLowerCase();
    if (
      existingUrls.has(cleanUrl) ||
      existingTitles.has(titleKey) ||
      seenBatchUrls.has(cleanUrl) ||
      seenBatchTitles.has(titleKey)
    ) {
      continue;
    }

    seenBatchUrls.add(cleanUrl);
    seenBatchTitles.add(titleKey);

    // 타인 추천 코드 포함 글 -> 비공개 RADAR 집계 (공개·상한 제외)
    if (hasExternalReferral({ title, description })) {
      await recordRadarHit(env, supabaseUrl, serviceKey, { title, description, cleanUrl }, tier1Keywords);
      radarCount += 1;
      continue;
    }

    if (sourceType === "shop" && mallName) {
      const mallKey = mallName.toLowerCase();
      mallBatchCount.set(mallKey, (mallBatchCount.get(mallKey) || 0) + 1);
    }

    // 1순위: cleanUrl 도메인(AFFILIATE_RULES), 2순위: mallName(AFFILIATE_MALL_RULES)
    const affiliateUrl = matchAffiliateLink(cleanUrl, mallName);
    const category = classifyCategory(title, description, sourceType);
    const publishedAt = raw.pubDate && Number.isFinite(Date.parse(raw.pubDate))
      ? new Date(raw.pubDate).toISOString()
      : new Date().toISOString();

    const payload = {
      title,
      description,
      origin_url: cleanUrl,
      affiliate_url: affiliateUrl || null,
      tier: affiliateUrl ? "TIER_1" : "TIER_2",
      category: ALLOWED_CATEGORIES.includes(category) ? category : "즉시 지급(포인트·쿠폰)",
      is_pinned: false,
      published_at: publishedAt,
    };

    if (affiliateUrl) {
      tier1Candidates.push(payload);
    } else {
      tier2Candidates.push(payload);
    }
  }

  // 하루 게시 상한: TIER_1 먼저 선택 후 남는 자리만 TIER_2로 채움
  const selected = [...tier1Candidates, ...tier2Candidates].slice(0, remainingQuota);
  let savedCount = 0;

  for (const candidate of selected) {
    // 2단계 선택적 Gemini 요약 (상한 통과 후보만 호출, 실패 시 errors 기록 후 1단계 정제본 그대로 사용)
    const row = await refineWithGemini(env, candidate, errors);
    try {
      const resp = await fetch(`${supabaseUrl}/rest/v1/saving_posts`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(row),
      });
      if (resp.ok) {
        savedCount += 1;
      } else {
        const text = await resp.text();
        errors.push(`DB 저장 실패 (${resp.status}): ${text.slice(0, 150)}`);
      }
    } catch (err) {
      errors.push(err.message || String(err));
    }
  }

  return {
    ok: true,
    rawCount: rawItems.length,
    saved: savedCount,
    radar: radarCount,
    remainingQuota: Math.max(0, remainingQuota - savedCount),
    errors,
  };
}

// 관리자 인증 확인 (이메일+비밀번호 기반 또는 ADMIN_TOKEN 호환)
function verifyAdminAuth(request, env) {
  const configuredToken = (env.ADMIN_TOKEN || "").trim();
  const adminEmail = (env.ADMIN_EMAIL || "").trim();
  const adminPassword = (env.ADMIN_PASSWORD || "").trim();
  const expectedSecret = adminEmail && adminPassword ? `${adminEmail}:${adminPassword}` : "";

  if (!configuredToken && !expectedSecret) {
    return { ok: true, authConfigured: false };
  }
  const authHeader = request.headers.get("Authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const provided = match ? match[1].trim() : "";

  if (provided && ((configuredToken && provided === configuredToken) || (expectedSecret && provided === expectedSecret))) {
    return { ok: true, authConfigured: true };
  }
  return { ok: false, authConfigured: true };
}

// 초기 HTML SSR (자바스크립트 미실행 봇 대응 + 7일 경과 noindex,follow)
async function handleMainSsr(request, env) {
  const reqUrl = new URL(request.url);
  const dealId = reqUrl.searchParams.get("deal");
  const assetReq = new Request(new URL("/index.html", request.url).toString(), request);
  const assetResp = await env.ASSETS.fetch(assetReq);
  let html = await assetResp.text();

  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

    if (dealId) {
      const dealResp = await fetch(
        `${supabaseUrl}/rest/v1/saving_posts?id=eq.${encodeURIComponent(dealId)}&select=is_pinned,published_at&limit=1`,
        { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
      );
      if (dealResp.ok) {
        const dealRows = await dealResp.json();
        const target = Array.isArray(dealRows) ? dealRows[0] : null;
        if (target && !target.is_pinned && isOlderThanDays(target.published_at, 7)) {
          html = html.replace(
            '<meta name="robots" content="index, follow">',
            '<meta name="robots" content="noindex,follow">'
          );
        }
      }
    }

    const resp = await fetch(
      `${supabaseUrl}/rest/v1/saving_posts?select=id,title,description,origin_url,affiliate_url,tier,category,is_pinned,published_at&order=is_pinned.desc,published_at.desc&limit=6`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const cards = rows.map((ev) => {
          const href = escapeHtml(ev.affiliate_url || ev.origin_url || "#");
          return `<article class="card"><div class="badge">${escapeHtml(ev.category)}</div><h2>${escapeHtml(ev.title)}</h2><p>${escapeHtml(ev.description)}</p><a href="${href}" target="_blank" rel="noopener noreferrer">원문 확인 ↗</a></article>`;
        }).join("");
        html = html.replace("<!--SSR_POSTS_PLACEHOLDER-->", cards);
      }
    }
  } catch (_) {}

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=30, s-maxage=60",
    },
  });
}

// 사이트맵 (is_pinned가 아닌 7일 경과 글 제외)
async function handleSitemap(env) {
  const baseUrl = (env.WEBAPP_BASE_URL || DEFAULT_WEBAPP_BASE_URL).replace(/\/$/, "");
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

  const urls = [`<url><loc>${escapeHtml(baseUrl)}/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url>`];
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/saving_posts?select=id,is_pinned,published_at&order=published_at.desc&limit=200`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row.is_pinned && isOlderThanDays(row.published_at, 7)) continue;
        const lastmod = row.published_at ? String(row.published_at).slice(0, 10) : "";
        urls.push(`<url><loc>${escapeHtml(baseUrl)}/?deal=${encodeURIComponent(row.id)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`);
      }
    }
  } catch (_) {}

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`;
  return new Response(xml, {
    status: 200,
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" },
  });
}

// 공개 프론트에 내려줄 고정 상수 설정 API
function handlePublicConfig(env) {
  return sendJson(200, {
    benefitTipUrl1: (env.COUPANG_PARTNERS_SIMPLE_URL || BENEFIT_TIP_URL_1 || "").trim(),
    benefitTipUrl2: (env.BENEFIT_TIP_URL_2 || BENEFIT_TIP_URL_2 || "").trim(),
    contactEmail: (env.CONTACT_EMAIL || "").trim(),
  });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCrawlPipeline(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return sendJson(204, {});
    }

    if (url.pathname === "/api/config" && request.method === "GET") {
      return handlePublicConfig(env);
    }

    // 관리자 로그인 확인 API (이메일·비밀번호 지원)
    if (url.pathname === "/api/admin/login" && request.method === "POST") {
      const configuredToken = (env.ADMIN_TOKEN || "").trim();
      const adminEmail = (env.ADMIN_EMAIL || "").trim();
      const adminPassword = (env.ADMIN_PASSWORD || "").trim();
      const expectedSecret = adminEmail && adminPassword ? `${adminEmail}:${adminPassword}` : "";

      if (!configuredToken && !expectedSecret) {
        return sendJson(200, { ok: true, authConfigured: false, sessionToken: "" });
      }
      try {
        const body = await request.json();
        const email = String(body.email || "").trim();
        const password = String(body.password || "").trim();
        const token = String(body.token || "").trim();

        if (expectedSecret && email === adminEmail && password === adminPassword) {
          return sendJson(200, { ok: true, authConfigured: true, sessionToken: expectedSecret });
        }
        if (configuredToken && (token === configuredToken || password === configuredToken)) {
          return sendJson(200, { ok: true, authConfigured: true, sessionToken: configuredToken });
        }
        return sendJson(401, { ok: false, error: "이메일 또는 비밀번호가 일치하지 않습니다." });
      } catch (_) {
        return sendJson(400, { ok: false, error: "잘못된 요청 형식입니다." });
      }
    }

    // 수동 수집 실행 API
    if (url.pathname === "/api/run-crawl" && request.method === "POST") {
      const auth = verifyAdminAuth(request, env);
      if (!auth.ok) return sendJson(401, { ok: false, error: "관리자 인증이 필요합니다." });
      const result = await runCrawlPipeline(env);
      return sendJson(result.ok ? 200 : 500, result);
    }

    // 관리자 대시보드 조회 API (최근 게시물 + 비공개 RADAR)
    if (url.pathname === "/api/admin/overview" && request.method === "GET") {
      const auth = verifyAdminAuth(request, env);
      if (!auth.ok) return sendJson(401, { ok: false, error: "관리자 인증이 필요합니다." });

      const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
      const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
      if (!serviceKey) return sendJson(500, { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다." });

      try {
        const [postsResp, radarResp, todayCount] = await Promise.all([
          fetch(`${supabaseUrl}/rest/v1/saving_posts?select=id,title,description,origin_url,affiliate_url,tier,category,is_pinned,published_at,created_at&order=is_pinned.desc,published_at.desc&limit=50`, {
            headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
          }),
          fetch(`${supabaseUrl}/rest/v1/saving_radar?select=id,service_key,service_name,site_label,hit_count,sample_url,last_seen_at,last_notified_at&order=hit_count.desc,last_seen_at.desc&limit=30`, {
            headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
          }),
          fetchTodayAutoPostCount(supabaseUrl, serviceKey),
        ]);

        const posts = postsResp.ok ? await postsResp.json() : [];
        const radar = radarResp.ok ? await radarResp.json() : [];
        return sendJson(200, {
          ok: true,
          authConfigured: auth.authConfigured,
          todayCount,
          remainingQuota: Math.max(0, MAX_DAILY_AUTO_POSTS - todayCount),
          maxDaily: MAX_DAILY_AUTO_POSTS,
          posts: Array.isArray(posts) ? posts : [],
          radar: Array.isArray(radar) ? radar : [],
        });
      } catch (err) {
        return sendJson(500, { ok: false, error: err.message || String(err) });
      }
    }

    // 관리자 수동 글 등록 (고정 TIER_1 등)
    if (url.pathname === "/api/admin/posts" && request.method === "POST") {
      const auth = verifyAdminAuth(request, env);
      if (!auth.ok) return sendJson(401, { ok: false, error: "관리자 인증이 필요합니다." });

      const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
      const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
      if (!serviceKey) return sendJson(500, { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다." });

      try {
        const body = await request.json();
        const title = cleanText(body.title || "");
        const description = cleanText(body.description || "");
        const originUrl = stripTrackingParams(body.origin_url || body.affiliate_url || "");
        const affiliateUrl = String(body.affiliate_url || "").trim() || null;
        const category = ALLOWED_CATEGORIES.includes(body.category) ? body.category : "즉시 지급(포인트·쿠폰)";
        const tier = body.tier === "TIER_1" || affiliateUrl ? "TIER_1" : "TIER_2";
        const isPinned = Boolean(body.is_pinned);

        if (!title || !originUrl) {
          return sendJson(400, { ok: false, error: "제목과 링크 URL은 필수입니다." });
        }

        const resp = await fetch(`${supabaseUrl}/rest/v1/saving_posts`, {
          method: "POST",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
            Prefer: "return=representation",
          },
          body: JSON.stringify({
            title,
            description,
            origin_url: originUrl,
            affiliate_url: affiliateUrl,
            tier,
            category,
            is_pinned: isPinned,
            published_at: new Date().toISOString(),
          }),
        });
        if (!resp.ok) {
          const text = await resp.text();
          return sendJson(resp.status, { ok: false, error: text.slice(0, 200) });
        }
        const created = await resp.json();
        return sendJson(201, { ok: true, post: Array.isArray(created) ? created[0] : created });
      } catch (err) {
        return sendJson(500, { ok: false, error: err.message || String(err) });
      }
    }

    // 관리자 글 고정 토글 / 삭제
    if (url.pathname.startsWith("/api/admin/posts/")) {
      const auth = verifyAdminAuth(request, env);
      if (!auth.ok) return sendJson(401, { ok: false, error: "관리자 인증이 필요합니다." });

      const id = decodeURIComponent(url.pathname.replace("/api/admin/posts/", "").trim());
      if (!id) return sendJson(400, { ok: false, error: "게시글 ID가 없습니다." });

      const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
      const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
      if (!serviceKey) return sendJson(500, { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다." });

      if (request.method === "PATCH") {
        const body = await request.json();
        const resp = await fetch(`${supabaseUrl}/rest/v1/saving_posts?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ is_pinned: Boolean(body.is_pinned) }),
        });
        return sendJson(resp.ok ? 200 : resp.status, { ok: resp.ok });
      }

      if (request.method === "DELETE") {
        const resp = await fetch(`${supabaseUrl}/rest/v1/saving_posts?id=eq.${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
          },
        });
        return sendJson(resp.ok ? 200 : resp.status, { ok: resp.ok });
      }
    }

    if (url.pathname === "/sitemap.xml") {
      return handleSitemap(env);
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return handleMainSsr(request, env);
    }

    const assetResp = await env.ASSETS.fetch(request);
    if (url.pathname === "/admin.html" || url.pathname === "/admin") {
      const headers = new Headers(assetResp.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(assetResp.body, {
        status: assetResp.status,
        statusText: assetResp.statusText,
        headers,
      });
    }

    return assetResp;
  },
};
