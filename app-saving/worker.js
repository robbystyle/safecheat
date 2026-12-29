/**
 * app-saving (KR) 2-Tier Curation & RADAR Worker
 * - 네이버 API 허브 전용 (외부 HTML 크롤링·리다이렉트 추적 없음)
 * - Supabase 테이블: saving_posts (공개 읽기), saving_radar (비공개, Service Role 전용)
 * - 1~13번 규칙 반영: TIER_1 / TIER_2 자동 분기, isPinned 고정, 하루 게시 상한(8건),
 *   7일 경과 noindex,follow 및 사이트맵 제외, RADAR 14일/30일 집계 및 텔레그램 1회 알림,
 *   쿠팡 파트너스 간편 링크 상수 분리
 */

const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_Mk7cEHmeyPsTmhhYitHs_Q_LPexoRKz";
const DEFAULT_WEBAPP_BASE_URL = "https://jubjub.tapifykit.com";

// 하루 자동 게시 상한 (5~10건)
const MAX_DAILY_AUTO_POSTS = 8;

// 상시 추천·제휴 링크 분리 상수 (나중에 발급받은 URL 1~2줄만 교체하면 전체 TIER_2 특가 핫딜 글에 일괄 반영)
const COUPANG_PARTNERS_SIMPLE_URL = "https://link.coupang.com/a/REPLACE_ME";
const BENEFIT_TIP_URL_1 = COUPANG_PARTNERS_SIMPLE_URL;
const BENEFIT_TIP_URL_2 = "";

// 국내 제휴 규칙표 (실제 발급된 국내 제휴 링크 규칙만 나중에 추가)
// 예: "example.co.kr": (cleanUrl) => `https://partner.example.co.kr/?url=${encodeURIComponent(cleanUrl)}`
const AFFILIATE_RULES = {};

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "ref", "ref_", "affid", "fbclid", "gclid", "n_media", "n_query",
]);

// 타인 추천 코드·링크 감지 정규식 (비공개 RADAR로 보내 14일 내 3회 이상 시 텔레그램 알림)
const REFERRAL_KEYWORD_REGEX = /(추천인|추천코드|초대코드|referral\s*code|invite\s*code|referral\s*link|invite\s*link)/i;

// 저단가(퀴즈·단순 출석·소액 포인트) 제외 필터
const LOW_VALUE_REGEX = /(퀴즈|정답|만보기|출석체크|출석\s*이벤트|돈버는\s*퀴즈|캐시워크|토스\s*행운퀴즈|1원|10원|50원|100원|오퀴즈|타임스프레드)/i;

// 허용 메인 카테고리
const ALLOWED_CATEGORIES = [
  "즉시 지급(포인트·쿠폰)",
  "추첨 이벤트",
  "특가 핫딜",
];

// 네이버 API 허브 기본 검색 키워드 (저단가 퀴즈·단순 포인트 제외, 쇼핑·핫딜·여행·고단가 금융 이벤트 중심)
const DEFAULT_NAVER_QUERIES = [
  "특가 핫딜 할인",
  "쇼핑 기획전 특가",
  "여행 항공 숙소 특가",
  "계좌개설 카드 이벤트 상품권",
];

function sendJson(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// 1단계 결정적 텍스트 정제: 해시태그 묶음, 반복 말줄임표, 잔여 공백 정리
function cleanText(str) {
  return stripHtml(str)
    .replace(/#[^\s#]+/g, " ")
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

// AFFILIATE_RULES 도메인 매칭
function matchAffiliateLink(cleanUrl) {
  if (!cleanUrl) return null;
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

// 네이버 API 허브 텍스트 기반 카테고리 분류
function classifyCategory(title, description) {
  const text = `${title} ${description}`.toLowerCase();
  if (/(특가|핫딜|할인|최저가|로켓배송|골드박스|세일|원딜|기획전|항공|숙소|호텔|여행)/.test(text)) {
    return "특가 핫딜";
  }
  if (/(추첨|응모|경품|당첨|래플|기프티콘 증정)/.test(text)) {
    return "추첨 이벤트";
  }
  return "즉시 지급(포인트·쿠폰)";
}

// 2단계 선택적 Gemini 요약 (상한 통과 최종 후보만 호출, 실패 시 1단계 정제 텍스트 그대로 폴백)
async function refineWithGemini(env, row) {
  const apiKey = (env.GEMINI_API_KEY || "").trim();
  if (!apiKey) return row;

  const prompt = [
    "다음 국내 혜택/핫딜 검색 결과를 한국어 카드 UI용으로 자연스럽게 다듬어 JSON으로만 응답하세요.",
    '키: {"title": "35자 이내 깔끔한 제목", "description": "80~110자 이내 혜택·참여방법 핵심 요약 (해시태그·말줄임표 금지)"}',
    `원문 제목: ${row.title}`,
    `원문 내용: ${row.description}`,
  ].join("\n");

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
        }),
      }
    );
    if (!resp.ok) return row;
    const data = await resp.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawText);
    const nextTitle = cleanText(parsed.title || "");
    const nextDesc = cleanText(parsed.description || "");
    return {
      ...row,
      title: nextTitle || row.title,
      description: nextDesc || row.description,
    };
  } catch (_) {
    return row;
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

// NCP NAVER API HUB 호출 (환경변수 NAVER_API_HUB_URL 또는 기본 naverapihub.apigw.ntruss.com)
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
          results.push(it);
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

  for (const q of DEFAULT_NAVER_QUERIES) {
    const apiUrl = `https://naverapihub.apigw.ntruss.com/search/v1/blog?query=${encodeURIComponent(q)}&display=10&sort=date`;
    try {
      const resp = await fetch(apiUrl, {
        headers: {
          "X-NCP-APIGW-API-KEY-ID": clientId,
          "X-NCP-APIGW-API-KEY": clientSecret,
        },
      });
      if (!resp.ok) {
        const text = await resp.text();
        errors.push(`NCP 네이버 검색 API 실패 [${q}] (${resp.status}): ${text.slice(0, 150)}`);
        continue;
      }
      const data = await resp.json();
      if (Array.isArray(data.items)) {
        results.push(...data.items);
      }
    } catch (err) {
      errors.push(`NCP 네이버 검색 API 예외 [${q}]: ${err.message || String(err)}`);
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

  const tier1Candidates = [];
  const tier2Candidates = [];
  let radarCount = 0;

  for (const raw of rawItems) {
    const title = cleanText(raw.title || "");
    const description = cleanText(raw.description || "");
    const originalRawUrl = String(raw.originallink || raw.link || "").trim();
    const cleanUrl = stripTrackingParams(originalRawUrl);
    if (!title || !cleanUrl) continue;

    // 저단가 퀴즈·출석·소액 포인트 제외
    if (isLowValueItem({ title, description })) continue;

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

    // AFFILIATE_RULES 매칭 여부로 TIER_1 / TIER_2 즉시 분기
    const affiliateUrl = matchAffiliateLink(cleanUrl);
    const category = classifyCategory(title, description);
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
    // 2단계 선택적 Gemini 요약 (상한 통과 후보만 호출, 실패 시 1단계 정제본 그대로 사용)
    const row = await refineWithGemini(env, candidate);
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
    remainingQuota,
    errors: errors.slice(0, 5),
  };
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

    if (url.pathname === "/api/config") {
      return handlePublicConfig(env);
    }

    if (url.pathname === "/api/run-crawl" && request.method === "POST") {
      const result = await runCrawlPipeline(env);
      return sendJson(result.ok ? 200 : 500, result);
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
