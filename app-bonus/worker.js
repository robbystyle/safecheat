/**
 * DealScanner - Global Consumer-Defense Deal & Freebie Scanner Worker
 * - SSR for index.html (Fast LCP + SEO)
 * - Scheduled Cron: RSS Feeds (Shopping + Travel + Digital/SW + Sign-Up/Rewards, round-robin, slice(0, 8))
 * - Auto-publish pipeline across ALL categories (Case A / B / C + Case C daily quota + expiry cleanup)
 * - Strict DROP for blocked/short articles (<150 chars), incomplete AI summaries, roundups, and Skip deals
 * - Code-level Traffic Light & Catch consistency enforcement (enforceTrafficLightConsistency)
 * - AI Fact-Check & Summary: OpenRouter (Gemini) with Google AI Studio fallback & 503/JSON retry
 * - Vote Toggle API: POST /api/vote (add | remove | switch)
 * - Live Scan API: POST /api/scan (Rate Limit, Mixed Input, <article>/<main>, SPA/Redirect, BLOCKED_BY_SITE)
 */

const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_Mk7cEHmeyPsTmhhYitHs_Q_LPexoRKz";
const DEFAULT_WEBAPP_BASE_URL = "https://bonus.tapifykit.com";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL = "gemini-3-flash-preview";
const OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
const OPENROUTER_FALLBACK_MODEL = "google/gemini-3-flash-preview";
const MAX_DAILY_HOT_DEALS = 8; // 하루 자동 게시 Hot Deals 상한
const MAX_DAILY_CASE_C = 4; // 하루 자동 게시 케이스 C(제휴 없는 비-Hot Deals 일반 오퍼) 상한

// 개별 상품 딥링크를 지원하지 않는 제휴 상점 도메인 목록 (원문 링크 유지 + TIER_3_TRAFFIC 게시)
const NON_DEEPLINK_DOMAINS = [];

// 승인된 상점 도메인별 딥링크 규칙표
const AFFILIATE_RULES = {
  "amazon.com": (cleanUrl) => {
    try {
      const u = new URL(cleanUrl);
      const keysToDelete = [];
      for (const key of u.searchParams.keys()) {
        const lower = key.toLowerCase();
        if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
          keysToDelete.push(key);
        }
      }
      keysToDelete.forEach((k) => u.searchParams.delete(k));
      u.searchParams.set("tag", "tapifykit-20");
      return u.toString();
    } catch (_) {
      return cleanUrl;
    }
  },
};

const TRACKING_PARAMS = new Set([
  "tag", "linkcode", "camp", "creative", "creativeasin",
  "ascsubtag", "affid", "irclickid", "irgwc", "awc", "cjevent", "ref", "ref_",
]);

// 수집처, 소셜, 광고·트래킹·뉴스레터 도메인 차단 목록 강화
const AGGREGATOR_AND_SOCIAL_DOMAINS = [
  "slickdeals.net", "dealnews.com", "hip2save.com", "bradsdeals.com",
  "clarkdeals.com", "freebieshark.com", "moneysavingmom.com",
  "thepennyhoarder.com", "doctorofcredit.com",
  "secretflying.com", "theflightdeal.com", "travelpirates.com",
  "9to5toys.com", "stacksocial.com", "ghacks.net",
  "hustlermoneyblog.com", "maximizingmoney.com",
  "facebook.com", "twitter.com", "x.com", "pinterest.com", "reddit.com",
  "instagram.com", "tiktok.com", "youtube.com",
  // 구글 분석·정책·리소스 오인 추출 차단
  "google.com", "google-analytics.com", "googletagmanager.com", "gstatic.com", "googleapis.com",
  // 광고·트래킹·제휴 리다이렉터·뉴스레터·댓글 위젯 차단
  "adthrive.com", "doubleclick.net", "googleadservices.com", "googlesyndication.com",
  "mediavine.com", "shareasale.com", "skimresources.com", "howl.me",
  "mailchimp.com", "substack.com", "disqus.com", "list-manage.com",
  "outbrain.com", "taboola.com", "criteo.com", "amazon-adsystem.com",
  "raptive.com", "cj.com", "anrdoezrs.net", "dpbolvw.net", "jdoqocy.com",
  "tkqlhce.com", "kqzyfj.com", "pntra.com", "pntrac.com", "pjtra.com",
];

// 상세 약관·보안 차단이 빈번한 대형 쇼핑몰 도메인 목록 (Live Scan URL 차단 대상)
const BLOCKED_MERCHANT_DOMAINS = [
  "amazon.com",
  "walmart.com",
  "target.com",
  "bestbuy.com",
  "ebay.com",
  "coupang.com",
  "gmarket.co.kr",
];

// 4대 핵심 분야 RSS 피드 확장: 쇼핑 + 여행 + 디지털 구독/SW + 신규 가입/리워드
// (HTTP 404/520 오류 반환하는 DealNews, Clark Deals 제거 완료)
const RSS_FEEDS = [
  // 쇼핑 / 종합 딜
  { name: "Slickdeals", url: "https://slickdeals.net/newsearch.php?mode=frontpage&searcharea=deals&searchin=first&rss=1" },
  { name: "FreebieShark", url: "https://www.freebieshark.com/feed" },
  { name: "Hip2Save", url: "https://hip2save.com/feed/" },
  { name: "Brad's Deals", url: "https://www.bradsdeals.com/deals.rss" },
  { name: "Doctor of Credit", url: "https://www.doctorofcredit.com/feed/" },
  { name: "Money Saving Mom", url: "https://moneysavingmom.com/feed/" },
  { name: "The Penny Hoarder", url: "https://www.thepennyhoarder.com/feed/" },
  // 여행
  { name: "Secret Flying", url: "https://secretflying.com/feed/" },
  { name: "The Flight Deal", url: "https://theflightdeal.com/feed/" },
  { name: "TravelPirates", url: "https://travelpirates.com/feed/" },
  // 디지털 구독 / SW
  { name: "9to5Toys", url: "https://9to5toys.com/feed/" },
  { name: "StackSocial", url: "https://stacksocial.com/feed" },
  { name: "gHacks", url: "https://ghacks.net/feed/" },
  // 신규 가입 / 리워드
  { name: "Maximizing Money", url: "https://maximizingmoney.com/feed/" },
];

const TIER_BADGES = {
  TIER_1_DIRECT: "🟢 수익 가능 (직접 코드 발급)",
  TIER_2_GPT: "🟡 수익 가능 (기존 링크 재사용)",
  TIER_3_TRAFFIC: "⚪ 수익 없음 (트래픽·애드센스용)",
};

// ============================================================================
// [복구됨] 누락된 7개 핵심 헬퍼 함수 구현
// ============================================================================

/**
 * 1. safeParseJsonResponse
 * AI 모델이 반환한 텍스트(마크다운 코드블록 포함 가능)에서 JSON 객체를 안전하게 파싱합니다.
 */
function safeParseJsonResponse(rawText) {
  let text = String(rawText || "").trim();
  if (!text) {
    throw new SyntaxError("Empty AI JSON response");
  }
  // ```json ... ``` 또는 ``` ... ``` 마크다운 펜스 제거
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(text);
  } catch (firstErr) {
    // 앞뒤 불필요한 설명 텍스트가 섞인 경우 첫 '{' ~ 마지막 '}' 구간 추출 후 재파싱
    const startIdx = text.indexOf("{");
    const endIdx = text.lastIndexOf("}");
    if (startIdx !== -1 && endIdx > startIdx) {
      return JSON.parse(text.slice(startIdx, endIdx + 1));
    }
    throw firstErr;
  }
}

/**
 * 2. expireOutdatedEvents
 * end_date가 오늘(UTC)보다 이전인 활성(active) 이벤트를 expired 상태로 자동 정리합니다.
 */
async function expireOutdatedEvents(supabaseUrl, serviceKey) {
  try {
    const todayUtc = new Date().toISOString().slice(0, 10);
    await fetch(
      `${supabaseUrl}/rest/v1/events_global?status=eq.active&end_date=lt.${encodeURIComponent(todayUtc)}`,
      {
        method: "PATCH",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ status: "expired" }),
      }
    );
  } catch (err) {
    console.error("expireOutdatedEvents error:", err.message || String(err));
  }
}

/**
 * 3. fetchExistingUrlsSet
 * 최근 등록된 events_global의 url 및 original_url을 조회하여 중복 크롤링 방지용 Set을 반환합니다.
 */
async function fetchExistingUrlsSet(env) {
  const urlSet = new Set();
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?select=url,original_url&order=created_at.desc&limit=500`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (resp.ok) {
      const rows = await resp.json();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row.url) urlSet.add(String(row.url).trim());
        if (row.original_url) urlSet.add(String(row.original_url).trim());
      }
    }
  } catch (err) {
    console.error("fetchExistingUrlsSet error:", err.message || String(err));
  }
  return urlSet;
}

/**
 * 4. fetchUpperTierKeywords
 * 현재 상위 티어(TIER_1_DIRECT, TIER_2_GPT)로 운영 중인 이벤트 제목에서 키워드를 추출합니다.
 * 레이더 감지 시 이미 수익화 중인 서비스와 중복/연관되는지 판별할 때 사용됩니다.
 */
async function fetchUpperTierKeywords(supabaseUrl, serviceKey) {
  const keywords = new Set();
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?tier=in.(TIER_1_DIRECT,TIER_2_GPT)&status=in.(active,published)&select=title&limit=200`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (resp.ok) {
      const rows = await resp.json();
      for (const row of Array.isArray(rows) ? rows : []) {
        const cleaned = String(row.title || "")
          .replace(/^\[(Global|US)\]\s*/i, "")
          .toLowerCase();
        const words = cleaned.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
        words.forEach((w) => keywords.add(w));
      }
    }
  } catch (err) {
    console.error("fetchUpperTierKeywords error:", err.message || String(err));
  }
  return Array.from(keywords);
}

/**
 * 5. fetchTodayHotDealsCount
 * 오늘(UTC 00:00 이후) 자동 게시된 Hot Deals(TIER_3_TRAFFIC) 개수를 반환합니다.
 */
async function fetchTodayHotDealsCount(env) {
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const todayStartIso = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?category=eq.Hot%20Deals&tier=eq.TIER_3_TRAFFIC&created_at=gte.${encodeURIComponent(todayStartIso)}&select=id`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (resp.ok) {
      const rows = await resp.json();
      return Array.isArray(rows) ? rows.length : 0;
    }
  } catch (err) {
    console.error("fetchTodayHotDealsCount error:", err.message || String(err));
  }
  return 0;
}

/**
 * 6. fetchTodayCaseCCount
 * 오늘(UTC 00:00 이후) 자동 게시된 케이스 C(비-Hot Deals + TIER_3_TRAFFIC) 개수를 반환합니다.
 */
async function fetchTodayCaseCCount(env) {
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const todayStartIso = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?category=neq.Hot%20Deals&tier=eq.TIER_3_TRAFFIC&created_at=gte.${encodeURIComponent(todayStartIso)}&select=id`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    if (resp.ok) {
      const rows = await resp.json();
      return Array.isArray(rows) ? rows.length : 0;
    }
  } catch (err) {
    console.error("fetchTodayCaseCCount error:", err.message || String(err));
  }
  return 0;
}

/**
 * 7. recordRadarHit
 * 타인 추천 코드/링크가 포함된 항목을 radar_global 테이블에 기록/업데이트하고,
 * 일정 횟수(3건) 이상 누적 시 텔레그램 알림을 발송합니다.
 */
async function recordRadarHit(env, supabaseUrl, serviceKey, item, upperTierKeywords = []) {
  try {
    const { key: serviceKeyName, name: serviceName } = normalizeServiceFromItem(item);
    const nowIso = new Date().toISOString();

    // 상위 티어 키워드 포함 시 로그 기록 (필요시 알림 필터링 확장 가능)
    const lowerTitle = String(item.title || "").toLowerCase();
    const matchesUpper = Array.isArray(upperTierKeywords)
      && upperTierKeywords.some((kw) => kw && lowerTitle.includes(String(kw).toLowerCase()));

    const findResp = await fetch(
      `${supabaseUrl}/rest/v1/radar_global?service_key=eq.${encodeURIComponent(serviceKeyName)}&select=id,hit_count,alert_sent&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );

    if (findResp.ok) {
      const existingRows = await findResp.json();
      if (Array.isArray(existingRows) && existingRows.length > 0) {
        const current = existingRows[0];
        const nextHitCount = (Number(current.hit_count) || 0) + 1;
        let nextAlertSent = Boolean(current.alert_sent);

        if (!nextAlertSent && nextHitCount >= 3 && !matchesUpper) {
          const sent = await sendTelegramRadarAlert(env, "GLOBAL", serviceName, nextHitCount, item.link);
          if (sent) nextAlertSent = true;
        }

        await fetch(`${supabaseUrl}/rest/v1/radar_global?id=eq.${encodeURIComponent(current.id)}`, {
          method: "PATCH",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify({
            hit_count: nextHitCount,
            last_seen_at: nowIso,
            sample_url: item.link || "",
            sample_title: String(item.title || "").slice(0, 200),
            alert_sent: nextAlertSent,
          }),
        });
        return;
      }
    }

    await fetch(`${supabaseUrl}/rest/v1/radar_global`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        service_key: serviceKeyName,
        service_name: serviceName,
        hit_count: 1,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        sample_url: item.link || "",
        sample_title: String(item.title || "").slice(0, 200),
        alert_sent: false,
      }),
    });
  } catch (err) {
    console.error("recordRadarHit error:", err.message || String(err));
  }
}

// ============================================================================
// 기존 로직 유지
// ============================================================================

function isBlockedMerchantDomain(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    return BLOCKED_MERCHANT_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch (_) {
    return false;
  }
}

function isNonDeeplinkUrl(rawUrl) {
  if (!NON_DEEPLINK_DOMAINS.length || !rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    return NON_DEEPLINK_DOMAINS.some((d) => {
      const norm = String(d || "").toLowerCase().replace(/^www\./, "");
      return norm && (host === norm || host.endsWith(`.${norm}`));
    });
  } catch (_) {
    return false;
  }
}

function isExcludedMerchantHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^www\./, "");
  if (!h) return true;
  return AGGREGATOR_AND_SOCIAL_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

function isAffiliateDomainHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^www\./, "");
  return Object.keys(AFFILIATE_RULES).some((domain) => {
    const norm = domain.toLowerCase().replace(/^www\./, "");
    return h === norm || h.endsWith(`.${norm}`);
  });
}

function extractMainArticleHtml(html) {
  const src = String(html || "");
  const cleaned = src
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, " ")
    .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, " ");

  const articleMatch = cleaned.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch && articleMatch[1]) {
    return articleMatch[1];
  }
  const mainMatch = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch && mainMatch[1]) {
    return mainMatch[1];
  }
  return cleaned;
}

function pickBestExternalUrlFromHtml(html) {
  const candidates = [];
  const regex = /href=["'](https?:\/\/[^"'\s>]+)["']/gi;
  let match;
  while ((match = regex.exec(String(html || ""))) !== null) {
    const raw = match[1].replace(/&amp;/g, "&");
    try {
      const u = new URL(raw);
      if (isExcludedMerchantHost(u.hostname)) continue;
      if (/\.(png|jpe?g|gif|webp|svg|css|js|ico|woff2?|ttf|pdf)(\?|$)/i.test(u.pathname)) continue;
      candidates.push({ url: raw, isAffiliate: isAffiliateDomainHost(u.hostname) });
    } catch (_) {}
  }
  // AFFILIATE_RULES에 등록된 상점 도메인이 본문에 존재하면 다른 모든 외부 링크보다 최우선 선택
  const preferred = candidates.find((c) => c.isAffiliate);
  return preferred ? preferred.url : (candidates[0]?.url || "");
}

/**
 * 수집처 원문 페이지에서 <article>/<main> 본문 텍스트(최대 3,000자)와
 * 실제 상점/이벤트 URL을 함께 추출합니다.
 * 페이지가 403/429 차단되더라도 RSS 자체 description이 200자 이상이면 유효 본문으로 인정합니다.
 */
async function fetchSourceArticleAndUrl(item) {
  const fallbackDesc = String(item.description || "").slice(0, 1500);
  const fromRssDesc = pickBestExternalUrlFromHtml(item.rawDescription || item.description || "");
  if (!item.link) {
    return { targetUrl: fromRssDesc, articleText: fallbackDesc, blockedOrTooShort: fallbackDesc.trim().length < 120 };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(item.link, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)" },
    });
    if (resp.status === 403 || resp.status === 429 || !resp.ok) {
      const canUseFallback = fallbackDesc.trim().length >= 200;
      return {
        targetUrl: fromRssDesc,
        articleText: fallbackDesc,
        blockedOrTooShort: !canUseFallback,
      };
    }
    const html = (await resp.text()).slice(0, 200000);
    const articleHtml = extractMainArticleHtml(html);
    const extractedText = decodeXmlEntities(articleHtml).slice(0, 3000);
    const fromArticle = pickBestExternalUrlFromHtml(articleHtml);
    const fromFullHtml = pickBestExternalUrlFromHtml(html);

    let targetUrl = fromArticle || fromRssDesc || fromFullHtml;
    try {
      const pool = [fromArticle, fromRssDesc, fromFullHtml].filter(Boolean);
      const affiliatePick = pool.find((u) => isAffiliateDomainHost(new URL(u).hostname));
      if (affiliatePick) targetUrl = affiliatePick;
    } catch (_) {}

    const combinedText = [fallbackDesc, extractedText].filter(Boolean).join("\n").slice(0, 3000);
    const blockedOrTooShort = combinedText.trim().length < 120;
    return {
      targetUrl,
      articleText: combinedText || fallbackDesc,
      blockedOrTooShort,
    };
  } catch (_) {
    const canUseFallback = fallbackDesc.trim().length >= 200;
    return {
      targetUrl: fromRssDesc,
      articleText: fallbackDesc,
      blockedOrTooShort: !canUseFallback,
    };
  } finally {
    clearTimeout(timer);
  }
}

function sendJson(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRssXml(xml, sourceName) {
  const items = [];
  const blockRegex = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = blockRegex.exec(String(xml || ""))) !== null) {
    const block = match[2];
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = decodeXmlEntities(titleMatch ? titleMatch[1] : "");

    let link = "";
    const atomLinkMatch = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    const rssLinkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    if (atomLinkMatch) {
      link = atomLinkMatch[1].replace(/&amp;/g, "&").trim();
    } else if (rssLinkMatch) {
      link = decodeXmlEntities(rssLinkMatch[1]).trim();
    }

    const descMatch = block.match(/<(?:description|content|summary)[^>]*>([\s\S]*?)<\/(?:description|content|summary)>/i);
    const rawDescription = descMatch ? descMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1") : "";
    const description = decodeXmlEntities(descMatch ? descMatch[1] : "").slice(0, 1500);

    if (title && link) {
      items.push({ source: sourceName, title, link, description, rawDescription });
    }
  }
  return items;
}

async function resolveFinalUrl(rawUrl) {
  if (!rawUrl) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await fetch(rawUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)" },
    });
    return resp.url || rawUrl;
  } catch (_) {
    return rawUrl;
  } finally {
    clearTimeout(timer);
  }
}

function stripTrackingParams(rawUrl) {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    const keysToDelete = [];
    for (const key of parsed.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_PARAMS.has(lower)) {
        keysToDelete.push(key);
      }
    }
    keysToDelete.forEach((k) => parsed.searchParams.delete(k));
    return parsed.toString();
  } catch (_) {
    return "";
  }
}

function matchAffiliateDeepLink(cleanUrl) {
  if (!cleanUrl || isNonDeeplinkUrl(cleanUrl)) return null;
  try {
    const hostname = new URL(cleanUrl).hostname.toLowerCase().replace(/^www\./, "");
    for (const [domain, rule] of Object.entries(AFFILIATE_RULES)) {
      const normalizedDomain = domain.toLowerCase().replace(/^www\./, "");
      if (hostname === normalizedDomain || hostname.endsWith(`.${normalizedDomain}`)) {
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

function extractDiscountScore(title, rewardText) {
  const text = `${title || ""} ${rewardText || ""}`;
  const pctMatch = text.match(/(\d+(?:\.\d+)?)\s*%\s*off/i);
  const dollarMatch = text.match(/\$\s*(\d+(?:\.\d+)?)\s*off/i);
  const pct = pctMatch ? Number(pctMatch[1]) : 0;
  const dollar = dollarMatch ? Number(dollarMatch[1]) : 0;
  return pct * 2 + dollar;
}

function isOlderThanDays(dateStr, days) {
  if (!dateStr) return false;
  const ts = Date.parse(dateStr);
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts > days * 24 * 60 * 60 * 1000;
}

function escapeHtmlServer(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// 타인 추천 코드/링크 포함 여부 감지
const REFERRAL_KEYWORD_REGEX = /(추천인|추천코드|초대코드|referral\s*code|invite\s*code|referral\s*link|invite\s*link)/i;

// 미국 신용카드·전통 은행계좌 오퍼 원천 차단 필터
const BLOCKED_FINANCIAL_REGEX = /\b(credit\s*card|checking\s*bonus|savings\s*bonus|ssn|credit\s*history|credit\s*score|apr)\b/i;

function isBlockedFinancialOffer(item) {
  const combined = `${item.title || ""} ${item.description || ""}`;
  return BLOCKED_FINANCIAL_REGEX.test(combined);
}

function hasExternalReferral(item) {
  const combined = `${item.title || ""} ${item.description || ""} ${item.link || ""}`;
  return REFERRAL_KEYWORD_REGEX.test(combined);
}

function normalizeServiceFromItem(item) {
  try {
    const host = new URL(item.link).hostname.toLowerCase().replace(/^www\./, "");
    const parts = host.split(".");
    const baseName = parts.length >= 2 ? parts[parts.length - 2] : host;
    const isAggregator = /(slickdeals|dealnews|doctorofcredit|freebieshark|moneysavingmom|thepennyhoarder|reddit|clarkdeals|bradsdeals|hip2save|secretflying|theflightdeal|travelpirates|9to5toys|stacksocial|ghacks|hustlermoneyblog|maximizingmoney)/i.test(baseName);
    if (!isAggregator && baseName) {
      return { key: baseName, name: baseName.charAt(0).toUpperCase() + baseName.slice(1) };
    }
  } catch (_) {}

  const cleaned = String(item.title || "")
    .replace(/^\[(Global|US)\]\s*/i, "")
    .replace(/[^\w\s]/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(" ");
  const key = (cleaned || "unknown").toLowerCase().replace(/\s+/g, "-");
  return { key, name: cleaned || "Unknown Service" };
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

async function cleanupOldRadarEntries(supabaseUrl, serviceKey) {
  const cutoffIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  await fetch(`${supabaseUrl}/rest/v1/radar_global?last_seen_at=lt.${encodeURIComponent(cutoffIso)}`, {
    method: "DELETE",
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
  }).catch(() => {});
}

/**
 * AI 요약 상단 구조 검증 유연화:
 * ---DETAILS--- 구분자가 존재하고 상단 요약이 30자 이상이면 통과시킵니다.
 */
function hasValidStructuredSummary(summaryText) {
  const text = String(summaryText || "");
  if (!text.includes("---DETAILS---")) return false;
  const topPart = text.split("---DETAILS---")[0].trim();
  return topPart.length >= 30;
}

/**
 * 상단 요약에 Catch: 줄이 없는 경우 자동으로 "Catch: None"을 보완합니다.
 */
function ensureCatchLineInSummary(summaryText) {
  const text = String(summaryText || "");
  if (!text.includes("---DETAILS---")) return text;
  const parts = text.split("---DETAILS---");
  const topPart = parts[0].trim();
  const bottomPart = parts.slice(1).join("---DETAILS---").trim();
  if (/^catch\s*:/im.test(topPart)) return text;
  return `${topPart}\nCatch: None\n---DETAILS---\n${bottomPart}`;
}

/**
 * 신호등 색깔(reward_badge)과 Catch 내용의 100% 코드 레벨 강제 동기화
 * 크롤링 파이프라인과 Live Scanner 모두에 적용됩니다.
 */
function enforceTrafficLightConsistency(ai, sourceText = "") {
  if (!ai || typeof ai !== "object") return ai;
  let badge = String(ai.reward_badge || "").trim();
  let summary = String(ai.summary || "");
  const hasDetails = summary.includes("---DETAILS---");
  const topPart = hasDetails ? summary.split("---DETAILS---")[0] : summary;
  const bottomPart = hasDetails ? summary.split("---DETAILS---").slice(1).join("---DETAILS---") : "";

  let catchLine = "";
  const catchMatch = topPart.match(/^catch\s*:\s*(.+)$/im) || summary.match(/^catch\s*:\s*(.+)$/im);
  if (catchMatch) {
    catchLine = catchMatch[1].trim();
  }

  const combinedSource = `${sourceText || ""} ${ai.title || ""} ${summary} ${badge}`;
  const isSweepstakes = /\b(sweepstakes|giveaway|raffle|contest|random\s*draw|lucky\s*winner)\b/i.test(combinedSource);
  const highRiskRegex = /\b(auto-?renew|free\s*trial\s*converts|recurring\s*charge|billed\s*monthly|billed\s*annually|non-?refundable|credit\s*card\s*required|kyc\s*required|deposit\s*required)\b/i;
  const conditionRegex = /\b(auto-?renew|subscribe|prime|membership|min\s*spend|minimum|shipping|trial|fee|new\s*user|limit|code\s*required|cashout|non-?refundable|baggage|resort\s*fee|basic\s*economy|departure|kyc|deposit)\b/i;

  const isCatchNone = !catchLine || /^(none|no\s+hidden\s+catch|n\/a|nil|-)\.?$/i.test(catchLine);

  // 1) 추첨/경품 강제 동기화
  if (isSweepstakes) {
    if (isCatchNone) {
      catchLine = "Random-draw sweepstakes — winning is not guaranteed.";
      if (/^catch\s*:/im.test(topPart)) {
        const updatedTop = topPart.replace(/^catch\s*:\s*.*$/im, `Catch: ${catchLine}`);
        summary = hasDetails ? `${updatedTop.trim()}\n---DETAILS---\n${bottomPart.trim()}` : updatedTop.trim();
      } else {
        summary = hasDetails
          ? `${topPart.trim()}\nCatch: ${catchLine}\n---DETAILS---\n${bottomPart.trim()}`
          : `${summary.trim()}\nCatch: ${catchLine}`;
      }
    }
    if (badge.startsWith("🟢") || !/^[🔴🟡⚪]/.test(badge)) {
      badge = `🟡 ${badge.replace(/^[🟢🟡🔴⚪]\s*/, "") || "Check Conditions · Sweepstakes"}`;
    }
  } else if (!isCatchNone && conditionRegex.test(catchLine)) {
    // 2) Catch에 실질적 조건이 있는데 🟢로 잘못 표시된 경우 강제 교정
    if (badge.startsWith("🟢")) {
      const targetEmoji = highRiskRegex.test(catchLine) ? "🔴" : "🟡";
      badge = `${targetEmoji} ${badge.replace(/^🟢\s*/, "")}`;
    }
  } else if (isCatchNone && !conditionRegex.test(combinedSource) && badge.startsWith("🟡")) {
    // 3) Catch가 None이고 본문에도 조건 키워드가 전혀 없는데 🟡로 잘못 표시된 경우 🟢으로 교정
    badge = `🟢 ${badge.replace(/^🟡\s*/, "")}`;
  }

  return {
    ...ai,
    reward_badge: badge,
    summary,
    _extractedCatchLine: isCatchNone ? "" : catchLine,
  };
}

async function callGemini(model, promptText, env) {
  const openRouterKey = (env.OPENROUTER_API_KEY || "").trim();
  if (openRouterKey) {
    return fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openRouterKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://bonus.tapifykit.com",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: promptText }],
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
    });
  }

  const apiKey = (env.GEMINI_API_KEY || "").trim();
  const aiGatewayUrl = (env.AI_GATEWAY_URL || "").trim();
  const aiGatewayToken = (env.AI_GATEWAY_TOKEN || "").trim();
  const baseUrl = aiGatewayUrl.replace(/\/$/, "") || "https://generativelanguage.googleapis.com";
  const geminiUrl = `${baseUrl}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const headers = { "Content-Type": "application/json" };
  if (aiGatewayToken) {
    headers["cf-aig-authorization"] = `Bearer ${aiGatewayToken}`;
  }
  return fetch(geminiUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: promptText }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    }),
  });
}

async function analyzeItemWithGemini(item, env) {
  const openRouterKey = (env.OPENROUTER_API_KEY || "").trim();
  const geminiKey = (env.GEMINI_API_KEY || "").trim();
  if (!openRouterKey && !geminiKey) {
    throw new Error("OPENROUTER_API_KEY 또는 GEMINI_API_KEY 환경변수가 없습니다.");
  }

  const useOpenRouter = Boolean(openRouterKey);

  const systemPrompt = `You are a strict consumer-defense fact-checker and monetization curator for "DealScanner", a global English web app that cuts through marketing hype ("Up to $100") and exposes hidden catches.

Classify the post into one of:
- "DROP": Discard if it is clearly spam, completely expired, pure unrelated news/politics/government/wikipedia, a plain blog article or product recommendation roundup/listicle with NO direct discount or bonus offer (e.g. "Roundup", "Best Sellers List"), OR if it mentions ANY US credit card / traditional bank account requirement (credit card, checking bonus, savings bonus, SSN, credit history, credit score, APR) — EVEN IF Rakuten or cashback is also mentioned.
- "TIER_1_DIRECT": Official sign-up bonus, promo code, crypto/PayPal/Wise/global reward app, or referral promotion where the operator can join globally and share their own referral code/link.
- "TIER_2_GPT": Classify into TIER_2_GPT whenever the post mentions ANY of: Swagbucks, Freecash, Rakuten, Temu, TopCashback, cashback, surveys, reward apps, side hustles, ways to make extra money, gift card earnings, game offers, app installs, or shopping deals that can be paired with an existing referral link.
- "TIER_3_TRAFFIC": 100% official brand freebies, free games (Steam/Epic), travel flight deals, digital software deals, or standalone retail/grocery coupons/clearance discounts with no reward/cashback angle.

Category-Specific Hidden Catch Detection Rules (MUST inspect carefully):
- **Travel (flights/hotels/packages):** Check for Basic Economy baggage/seat fees, Non-refundable fares, separate taxes/resort fees, restricted departure cities or travel dates.
- **Digital Subscriptions / Software:** Check for Auto-renew price spikes after trial/promo period, new-account-only restrictions, non-refundable lifetime/annual licenses.
- **Sign-Up / Rewards:** Check for Minimum cashout threshold (Min Cashout), ID/KYC verification requirement, first deposit or qualifying purchase requirement.

Strict Consumer-Defense Rules for fields (if NOT DROP):
- Remove the original author's personal referral code/links completely.
- title: Natural English starting with "[Global]" or "[US]".
- category: MUST be strictly one of "Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant", "Hot Deals":
  * "Hot Deals": Paid shopping discounts, price drops, coupons, clearance deals, flight deals, software deals.
  * "100% Freebies": No-purchase-needed freebies, free samples, sweepstakes, giveaways, free games.
  * "Top Sign-Up ($10+)": Official sign-up bonuses with guaranteed reward_value >= 10 (no external user referral code).
  * "1-Min Tasks": Quick tasks, surveys, or low-effort micro-bonuses.
  * "PayPal / Instant": PayPal/instant-payout reward apps and cashback.
- reward: Short English reward headline (e.g. "$10 Sign-Up Bonus" or "40% Off Instant").
- reward_value: STRICTLY the realistic, GUARANTEED cash value or net savings (USD numeric) an average user actually gets after meeting basic conditions.
  * NEVER use inflated marketing ceilings like "Up to $100" or lottery/sweepstakes jackpots (use 0 for sweepstakes/unknown).
  * For Hot Deals, enter ONLY the actual net dollar discount saved (e.g. 15.00 if $15 off).
- reward_badge: MUST start with a traffic-light emoji followed by real value and key condition:
  * Simple, instant payout/discount with NO catch: "🟢 +$10.00 · 2 mins" or "🟢 40% OFF · Instant"
  * Has min cashout, limited qty, app install, new-user limit, baggage/seat fee, or shipping fee: "🟡 +$5.00 · $25 Min Cashout"
  * MANDATORY SUBSCRIPTION/MEMBERSHIP RULE: If the offer requires "Subscribe & Save", "Auto-renew", "Prime required", or any paid subscription/membership condition, NEVER start reward_badge with "🟢". Start with "🟡" or "🔴".
  * Has auto-renew trial trap, non-refundable charge, steep min spend, or coupon-splitting catch: "🔴 Trap Alert · Auto-Renew"
  * Low time-to-value for reward apps/tasks ONLY (takes 10+ mins for under $1.00): "⚪ Skip Recommended · Low Time Value". NEVER use this for normal retail product sales/discounts.
  * MANDATORY SWEEPSTAKES RULE: Random-draw offers (sweepstakes, giveaway, raffle, contest, lucky winner, random draw) MUST start with "🔴" or "🟡" and NEVER "🟢".
- est_minutes: integer estimated minutes required for a normal user to complete the offer (minimum 1).
- payout_method: Short text (e.g. "PayPal ($1 Min)", "Crypto", "Retail Discount").
- no_id_needed: boolean.
- summary: MUST be strictly divided by the exact delimiter "\\n---DETAILS---\\n":
  * ABOVE ---DETAILS--- (top summary section): You MUST place EXACTLY these 3 lines ONLY:
    What you get: ...
    How to do it: ...
    Catch: (Write ONE sharp, honest sentence exposing the #1 hidden catch, or "None" if there truly is no catch.)
  * BELOW ---DETAILS--- (bottom expandable guide section): You MUST place ONLY Step 1 to Step 4 checklist lines ("Step 1: ...", "Step 2: ...", "Step 3: ...", "Step 4: ...").
- end_date: YYYY-MM-DD in EST/UTC if known, else null.
- monetization_badge: Exact Korean string:
  * TIER_1_DIRECT -> "🟢 수익 가능 (직접 코드 발급)"
  * TIER_2_GPT -> "🟡 수익 가능 (기존 링크 재사용)"
  * TIER_3_TRAFFIC -> "⚪ 수익 없음 (트래픽·애드센스용)"
- korean_summary: 2 lines in Korean explaining what app/event it is, real reward amount, and key condition.
- korean_operator_guide: 1-2 lines in Korean telling the operator which referral link/code to attach.

Return strictly valid JSON only:
{
  "tier": "DROP" | "TIER_1_DIRECT" | "TIER_2_GPT" | "TIER_3_TRAFFIC",
  "title": "",
  "category": "",
  "reward": "",
  "reward_value": 0,
  "reward_badge": "",
  "est_minutes": 1,
  "payout_method": "",
  "no_id_needed": false,
  "summary": "",
  "end_date": null,
  "monetization_badge": "",
  "korean_summary": "",
  "korean_operator_guide": ""
}`;

  const userContent = `Source: ${item.source}\nOriginal Title: ${item.title}\nOriginal URL: ${item.link}\nContent: ${item.description}`;
  const promptText = `${systemPrompt}\n\n---\n${userContent}`;

  const invokeAndParse = async (modelName) => {
    const resp = await callGemini(modelName, promptText, env);
    if (!resp.ok) {
      const errText = await resp.text();
      const providerLabel = useOpenRouter ? "OpenRouter" : "Gemini";
      const err = new Error(`${providerLabel} API 오류 [모델:${modelName}] (${resp.status}): ${errText.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }
    const data = await resp.json();
    const rawText = useOpenRouter
      ? (data?.choices?.[0]?.message?.content || "{}")
      : (data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
    return safeParseJsonResponse(rawText);
  };

  let usedModel = useOpenRouter ? OPENROUTER_MODEL : GEMINI_MODEL;
  try {
    return await invokeAndParse(usedModel);
  } catch (err) {
    if (err.status === 503 || err instanceof SyntaxError) {
      usedModel = useOpenRouter ? OPENROUTER_FALLBACK_MODEL : GEMINI_FALLBACK_MODEL;
      return await invokeAndParse(usedModel);
    }
    throw err;
  }
}

async function runCrawlPipeline(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!serviceKey) {
    return { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 누락" };
  }

  // 만료된 활성 딜 자동 정리 및 오래된 레이더 항목 삭제
  await expireOutdatedEvents(supabaseUrl, serviceKey);
  await cleanupOldRadarEntries(supabaseUrl, serviceKey);

  const existingUrls = await fetchExistingUrlsSet(env);
  const upperTierKeywords = await fetchUpperTierKeywords(supabaseUrl, serviceKey);
  const feedBuckets = [];
  const errors = [];

  // [최적화 1] RSS 피드 로테이션 조회: 14개 전체 대신 무작위로 섞어 최대 5개 피드만 조회
  const shuffledFeeds = [...RSS_FEEDS].sort(() => Math.random() - 0.5).slice(0, 5);

  for (const feed of shuffledFeeds) {
    try {
      const resp = await fetch(feed.url, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)" },
      });
      if (!resp.ok) {
        errors.push(`RSS ${feed.name}: HTTP ${resp.status}`);
        continue;
      }
      const xml = await resp.text();
      const parsed = parseRssXml(xml, feed.name).filter((it) => !existingUrls.has(it.link));
      if (parsed.length > 0) {
        feedBuckets.push(parsed);
      }
    } catch (err) {
      errors.push(`RSS ${feed.name}: ${err.message || String(err)}`);
    }
  }

  // 라운드 로빈으로 사이트 편중 없이 후보 구성
  const fetchedItems = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const bucket of feedBuckets) {
      if (round < bucket.length) {
        fetchedItems.push(bucket[round]);
        added = true;
      }
    }
    round += 1;
  }

  // [최적화 2] 배치 처리 건수 축소: 50 subrequests 한도 내 안정적 실행을 위해 4건으로 제한
  const batch = fetchedItems.slice(0, 4);
  let savedCount = 0;
  let droppedCount = 0;
  let radarCount = 0;

  const existingHotDealsToday = await fetchTodayHotDealsCount(env);
  const remainingHotDealsQuota = Math.max(0, MAX_DAILY_HOT_DEALS - existingHotDealsToday);
  const existingCaseCToday = await fetchTodayCaseCCount(env);
  const remainingCaseCQuota = Math.max(0, MAX_DAILY_CASE_C - existingCaseCToday);

  const caseAPayloads = []; // AFFILIATE_RULES 제휴 매칭 성공 (즉시 게시)
  const caseBCandidates = []; // Hot Deals + 제휴 미매칭 (일일 상한 적용)
  const caseCCandidates = []; // 비-Hot Deals 일반 공식 오퍼 + 제휴 미매칭 (일일 상한 적용)

  const todayUtc = new Date().toISOString().slice(0, 10);

  for (const item of batch) {
    try {
      // 1) 미국 신용카드·전통 은행계좌 오퍼 원천 차단
      if (isBlockedFinancialOffer(item)) {
        droppedCount += 1;
        continue;
      }

      // 2) 타인 추천 코드·링크 포함 글은 비공개 RADAR로 직행
      if (hasExternalReferral(item)) {
        await recordRadarHit(env, supabaseUrl, serviceKey, item, upperTierKeywords);
        radarCount += 1;
        continue;
      }

      // 3) 원문 HTML <article>/<main> 본문 및 실제 타겟 URL 동시 추출
      // 403 차단 시에도 RSS 본문이 200자 이상이면 통과, 최종 합산 본문이 120자 미만일 때만 Strict DROP
      const { targetUrl: extractedUrl, articleText, blockedOrTooShort } = await fetchSourceArticleAndUrl(item);
      if (blockedOrTooShort || !articleText || articleText.trim().length < 120) {
        droppedCount += 1;
        continue;
      }

      const enrichedItem = {
        ...item,
        description: articleText,
      };

      // 4) 원문 기반 AI 분석 + 요약 구조 보완 + 신호등/Catch 강제 동기화
      const rawAi = await analyzeItemWithGemini(enrichedItem, env);
      if (rawAi && rawAi.summary) {
        rawAi.summary = ensureCatchLineInSummary(rawAi.summary);
      }
      const ai = enforceTrafficLightConsistency(rawAi, `${item.title} ${articleText}`);

      const badgeStr = String(ai?.reward_badge || "").trim();
      const isRoundupOrList = /\b(roundup|best\s*sellers?\s*list|top\s+\d+\s+deals?\s+of\s+the\s+(week|day|month))\b/i.test(`${item.title} ${ai?.title || ""}`);
      if (
        !ai ||
        ai.tier === "DROP" ||
        badgeStr.startsWith("⚪") ||
        /skip\s*recommended/i.test(badgeStr) ||
        isRoundupOrList ||
        !hasValidStructuredSummary(ai.summary)
      ) {
        droppedCount += 1;
        continue;
      }

      // 이미 만료된 딜 제외
      if (ai.end_date && String(ai.end_date).slice(0, 10) < todayUtc) {
        droppedCount += 1;
        continue;
      }

      // 5) 카테고리 안전장치 + 사인업 카테고리 제한 해제 ($10+ 공식 가입 보너스)
      const rewardValue = Number(ai.reward_value || 0) || 0;
      let safeCategory = ai.category || (ai.tier === "TIER_1_DIRECT" ? "Top Sign-Up ($10+)" : "1-Min Tasks");
      const allowedCategories = ["Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant", "Hot Deals"];
      if (!allowedCategories.includes(safeCategory)) {
        safeCategory = ai.tier === "TIER_3_TRAFFIC" ? "100% Freebies" : "1-Min Tasks";
      }

      const isOfficialSignUpBonus = rewardValue >= 10 && /\b(sign[\s-]?up|welcome\s*bonus|new\s*account|join\s*bonus)\b/i.test(`${item.title} ${ai.title || ""} ${ai.reward || ""}`);
      if (isOfficialSignUpBonus) {
        safeCategory = "Top Sign-Up ($10+)";
      }

      // 6) 전 카테고리 공통: 중복 리다이렉트 추적 최적화 -> 트래킹 파라미터 제거 -> 중복 검사 -> 제휴 매칭
      const candidateUrl = extractedUrl || item.link;
      let isDirectAffiliate = false;
      try {
        isDirectAffiliate = isAffiliateDomainHost(new URL(candidateUrl).hostname);
      // [최적화 3] 불필요한 중복 리다이렉트 추적(resolveFinalUrl) 제거
      // fetchSourceArticleAndUrl에서 이미 추출된 candidateUrl에 바로 파라미터 제거 및 제휴 매칭 적용
      const candidateUrl = extractedUrl || item.link;
      const cleanUrl = stripTrackingParams(candidateUrl) || candidateUrl;

      if (existingUrls.has(cleanUrl)) {
        droppedCount += 1;
        continue;
      }
      existingUrls.add(cleanUrl);
      existingUrls.add(item.link);

      const nonDeeplink = isNonDeeplinkUrl(cleanUrl);
      const deepLink = nonDeeplink ? null : matchAffiliateDeepLink(cleanUrl);
      const discountScore = extractDiscountScore(ai.title || item.title, ai.reward || ai.reward_badge);

      // 7) 3갈래 자동 게시 분기 (status: "active")
      let finalTier = "TIER_3_TRAFFIC";
      let finalUrl = cleanUrl;
      if (deepLink) {
        finalTier = "TIER_2_GPT";
        finalUrl = deepLink;
      } else {
        finalTier = "TIER_3_TRAFFIC";
        finalUrl = cleanUrl;
      }

      const payload = {
        category: safeCategory,
        title: ai.title || `[US] ${item.title}`,
        reward: ai.reward || ai.reward_badge || "Bonus",
        summary: ai.summary || "",
        referral_code: null,
        end_date: ai.end_date || null,
        url: finalUrl,
        original_url: item.link,
        tier: finalTier,
        monetization_badge: TIER_BADGES[finalTier] || TIER_BADGES.TIER_3_TRAFFIC,
        korean_summary: ai.korean_summary || "",
        korean_operator_guide: ai.korean_operator_guide || "",
        reward_value: rewardValue,
        reward_badge: ai.reward_badge || "",
        payout_method: ai.payout_method || "",
        no_id_needed: Boolean(ai.no_id_needed),
        is_pinned: false,
        status: "active",
      };

      if (deepLink) {
        caseAPayloads.push({ payload, originalLink: item.link });
      } else if (safeCategory === "Hot Deals") {
        caseBCandidates.push({ payload, originalLink: item.link, discountScore });
      } else {
        caseCCandidates.push({ payload, originalLink: item.link, rewardValue });
      }
    } catch (err) {
      console.error("Item pipeline error:", err.message || String(err));
      errors.push(`AI/Item 오류: ${err.message || String(err)}`);
    }
  }

  // 케이스 B (Hot Deals 비제휴): 할인 폭 높은 순으로 일일 상한 내 선별
  caseBCandidates.sort((a, b) => b.discountScore - a.discountScore);
  const selectedCaseB = caseBCandidates.slice(0, remainingHotDealsQuota);
  droppedCount += Math.max(0, caseBCandidates.length - selectedCaseB.length);

  // 케이스 C (비-Hot Deals 비제휴 공식 오퍼): 보상 가치(reward_value) 높은 순으로 일일 최대 4건 선별
  caseCCandidates.sort((a, b) => b.rewardValue - a.rewardValue);
  const selectedCaseC = caseCCandidates.slice(0, remainingCaseCQuota);
  droppedCount += Math.max(0, caseCCandidates.length - selectedCaseC.length);

  // [최적화 4] DB 일괄 저장(Bulk Insert): 배열 형태로 1회 POST 요청만 수행
  const toInsert = [...caseAPayloads, ...selectedCaseB, ...selectedCaseC];
  if (toInsert.length > 0) {
    try {
      const bulkPayloads = toInsert.map((entry) => entry.payload);
      const insertResp = await fetch(`${supabaseUrl}/rest/v1/events_global`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(bulkPayloads),
      });

      if (insertResp.ok) {
        savedCount = bulkPayloads.length;
      } else {
        const errBody = await insertResp.text();
        console.error("Supabase bulk insert failed:", insertResp.status, errBody);
        errors.push(`DB 일괄 저장 실패 (${insertResp.status}): ${errBody.slice(0, 220)}`);
      }
    } catch (err) {
      errors.push(`DB 일괄 저장 오류: ${err.message || String(err)}`);
    }
  }

  return {
    ok: true,
    model: (env.OPENROUTER_API_KEY || "").trim() ? OPENROUTER_MODEL : GEMINI_MODEL,
    feedsChecked: shuffledFeeds.length,
    candidates: fetchedItems.length,
    processed: batch.length,
    saved: savedCount,
    caseA: caseAPayloads.length,
    caseB: selectedCaseB.length,
    caseC: selectedCaseC.length,
    dropped: droppedCount,
    radar: radarCount,
    errors: errors.slice(0, 5),
  };
}

// 투표 토글 백엔드: action = "add" | "remove" | "switch"
async function handleVote(request, env) {
  if (request.method === "OPTIONS") return sendJson(204, {});
  if (request.method !== "POST") return sendJson(405, { ok: false, error: "Method Not Allowed" });

  try {
    const body = await request.json().catch(() => ({}));
    const eventId = String(body.event_id || "").trim();
    const voteType = body.vote === "expired" ? "votes_expired" : "votes_working";
    const action = body.action === "remove" || body.action === "switch" ? body.action : "add";
    if (!eventId) return sendJson(400, { ok: false, error: "event_id required" });

    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

    const getResp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?id=eq.${encodeURIComponent(eventId)}&select=votes_working,votes_expired&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (!getResp.ok) return sendJson(502, { ok: false, error: "Failed to load current votes" });
    const rows = await getResp.json();
    if (!rows || rows.length === 0) return sendJson(404, { ok: false, error: "Event not found" });

    let nextWorking = Number(rows[0].votes_working ?? 0) || 0;
    let nextExpired = Number(rows[0].votes_expired ?? 0) || 0;

    if (action === "remove") {
      if (voteType === "votes_working") nextWorking = Math.max(0, nextWorking - 1);
      else nextExpired = Math.max(0, nextExpired - 1);
    } else if (action === "switch") {
      if (voteType === "votes_working") {
        nextWorking += 1;
        nextExpired = Math.max(0, nextExpired - 1);
      } else {
        nextExpired += 1;
        nextWorking = Math.max(0, nextWorking - 1);
      }
    } else {
      if (voteType === "votes_working") nextWorking += 1;
      else nextExpired += 1;
    }

    const patchPayload = { votes_working: nextWorking, votes_expired: nextExpired };
    const patchResp = await fetch(`${supabaseUrl}/rest/v1/events_global?id=eq.${encodeURIComponent(eventId)}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(patchPayload),
    });

    if (!patchResp.ok) return sendJson(502, { ok: false, error: "Failed to update vote" });
    const updated = await patchResp.json();
    return sendJson(200, {
      ok: true,
      votes_working: updated?.[0]?.votes_working ?? nextWorking,
      votes_expired: updated?.[0]?.votes_expired ?? nextExpired,
    });
  } catch (err) {
    return sendJson(500, { ok: false, error: err.message || String(err) });
  }
}

/**
 * IP 기반 Rate Limit (Cloudflare caches.default 사용: 60초당 최대 10회)
 */
async function checkScanRateLimit(request) {
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const windowBucket = Math.floor(Date.now() / 60000);
    const cacheKey = new Request(`https://rate-limit.dealscanner.local/scan/${encodeURIComponent(ip)}/${windowBucket}`);
    const cache = caches.default;
    const cached = await cache.match(cacheKey);
    const currentCount = cached ? Number(await cached.text()) || 0 : 0;

    if (currentCount >= 10) {
      return { allowed: false, count: currentCount };
    }

    await cache.put(
      cacheKey,
      new Response(String(currentCount + 1), {
        headers: {
          "Content-Type": "text/plain",
          "Cache-Control": "public, max-age=60",
        },
      })
    );
    return { allowed: true, count: currentCount + 1 };
  } catch (_) {
    return { allowed: true, count: 0 };
  }
}

/**
 * URL 정밀 본문 추출 (<article>/<main> 우선, 최대 4,000자)
 * - SPA/Meta/JS 리다이렉트 1회 추가 추적
 * - 403/429 차단, JS 필수 안내, 또는 유효 본문 250자 미만이면 blockedBySite = true
 */
async function fetchUrlFullText(rawUrl, redirectDepth = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(rawUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)",
        "Accept": "text/html,application/xhtml+xml",
      },
    });
    const finalUrl = resp.url || rawUrl;

    if (resp.status === 403 || resp.status === 429) {
      return { finalUrl, status: resp.status, blockedBySite: true, unreachable: false, title: "", description: "", bodyText: "" };
    }

    if (!resp.ok) {
      return { finalUrl, status: resp.status, blockedBySite: false, unreachable: true, title: "", description: "", bodyText: "" };
    }

    const html = (await resp.text()).slice(0, 180000);

    // 짧은 HTML 내 Meta refresh 또는 JS location.href 리다이렉트 감지 (1회 추적)
    if (redirectDepth < 1 && html.length < 500) {
      const metaRefresh = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i);
      const jsRedirect = html.match(/location\.href\s*=\s*["']([^"']+)["']/i);
      const nextTarget = metaRefresh?.[1] || jsRedirect?.[1];
      if (nextTarget) {
        try {
          const absUrl = new URL(nextTarget.trim(), finalUrl).toString();
          return await fetchUrlFullText(absUrl, redirectDepth + 1);
        } catch (_) {}
      }
    }

    const titleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']+)["']/i);

    const title = decodeXmlEntities(titleMatch ? titleMatch[1] : "").slice(0, 200);
    const metaDesc = decodeXmlEntities(descMatch ? descMatch[1] : "").slice(0, 1000);

    const mainHtml = extractMainArticleHtml(html);
    const bodyText = decodeXmlEntities(mainHtml).slice(0, 4000);
    const combinedText = [title, metaDesc, bodyText].filter(Boolean).join("\n").slice(0, 4500);

    const requiresJs = /(enable\s+javascript|javascript\s+is\s+required|turn\s+on\s+javascript)/i.test(combinedText);
    const blockedBySite = bodyText.length < 250 || (requiresJs && bodyText.length < 600);

    return {
      finalUrl,
      status: resp.status,
      blockedBySite,
      unreachable: false,
      title,
      description: metaDesc,
      bodyText: combinedText,
    };
  } catch (_) {
    return { finalUrl: rawUrl, status: 0, blockedBySite: false, unreachable: true, title: "", description: "", bodyText: "" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 프로토콜 없는 도메인 패턴(예: example.com, www.example.com/deal) 감지 및 https:// 보정
 */
function normalizePossibleUrl(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (!/\s/.test(trimmed) && /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return "";
}

async function handleLiveScan(request, env) {
  if (request.method === "OPTIONS") return sendJson(204, {});
  if (request.method !== "POST") return sendJson(405, { ok: false, error: "Method Not Allowed" });

  // IP당 60초에 최대 10회 Rate Limit
  const rate = await checkScanRateLimit(request);
  if (!rate.allowed) {
    return sendJson(429, {
      ok: false,
      error: "Too many scans. Please wait a minute and try again.",
    });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const rawInput = String(body.input || "").trim();
    if (!rawInput) return sendJson(400, { ok: false, error: "Please paste a promo URL or ad text." });

    const standaloneUrl = normalizePossibleUrl(rawInput);
    const embeddedUrlMatch = !standaloneUrl ? rawInput.match(/https?:\/\/\S+/i) : null;
    const isUrl = Boolean(standaloneUrl);

    // 긴 텍스트(4,000자 초과)는 앞 2,500자 + 뒤 2,000자를 결합해 맨 끝 독소 조항까지 탐지
    const smartText = rawInput.length > 4000
      ? `${rawInput.slice(0, 2500)}\n...\n${rawInput.slice(-2000)}`
      : rawInput;

    let item = {
      source: "User Live Scan",
      title: rawInput.slice(0, 140),
      link: isUrl ? standaloneUrl : (embeddedUrlMatch ? embeddedUrlMatch[0] : ""),
      description: isUrl ? "" : smartText,
    };

    if (isUrl) {
      let parsedUrl;
      try {
        parsedUrl = new URL(standaloneUrl);
      } catch (_) {
        return sendJson(200, {
          ok: true,
          verdict: "INVALID",
          blocked: true,
          safeUrl: "",
          title: rawInput.slice(0, 120),
          reward_badge: "❌ Invalid or Unreachable URL",
          reward_value: 0,
          est_minutes: 1,
          tldr: "Could not reach this website. Please check for typos or paste the promo text directly.",
          catch_line: "",
        });
      }

      if (isBlockedMerchantDomain(parsedUrl.toString())) {
        return sendJson(200, {
          ok: true,
          verdict: "BLOCKED_BY_SITE",
          blocked: true,
          safeUrl: "",
          title: parsedUrl.hostname,
          reward_badge: "🔒 Site Blocked Auto-Scan",
          reward_value: 0,
          est_minutes: 1,
          tldr: "This site (merchant or deal forum) blocks automated bots from reading the page. Please copy and paste the deal text or terms directly into the scanner above.",
          catch_line: "",
        });
      }

      const fetched = await fetchUrlFullText(parsedUrl.toString());
      item.link = fetched.finalUrl || standaloneUrl;
      item.title = fetched.title || standaloneUrl;

      if (fetched.unreachable) {
        return sendJson(200, {
          ok: true,
          verdict: "INVALID",
          blocked: true,
          safeUrl: "",
          title: item.title,
          reward_badge: "❌ Invalid or Unreachable URL",
          reward_value: 0,
          est_minutes: 1,
          tldr: "Could not reach this website. Please check for typos or paste the promo text directly.",
          catch_line: "",
        });
      }

      if (isBlockedMerchantDomain(item.link) || fetched.blockedBySite) {
        return sendJson(200, {
          ok: true,
          verdict: "BLOCKED_BY_SITE",
          blocked: true,
          safeUrl: "",
          title: item.title,
          reward_badge: "🔒 Site Blocked Auto-Scan",
          reward_value: 0,
          est_minutes: 1,
          tldr: "This site (merchant or deal forum) blocks automated bots from reading the page. Please copy and paste the deal text or terms directly into the scanner above.",
          catch_line: "",
        });
      }

      item.description = fetched.bodyText;
    } else if (embeddedUrlMatch) {
      // "홍보 문구 + URL" 혼합 입력: 백그라운드로 본문을 읽어와 텍스트와 결합
      const embeddedUrl = embeddedUrlMatch[0];
      if (!isBlockedMerchantDomain(embeddedUrl)) {
        const fetched = await fetchUrlFullText(embeddedUrl);
        if (!fetched.unreachable && !fetched.blockedBySite && fetched.bodyText) {
          item.link = fetched.finalUrl || embeddedUrl;
          item.description = `${smartText}\n\n[Fetched Page Content]\n${fetched.bodyText}`.slice(0, 5000);
        }
      }
    } else {
      const hasDealSignal = /([0-9$%]|\bfree\b|\bbonus\b|\bdeal\b|\boff\b|\bcash\b|\breward\b|\bcoupon\b|\bpromo\b)/i.test(rawInput);
      if (rawInput.length < 15 || !hasDealSignal) {
        return sendJson(200, {
          ok: true,
          verdict: "NOT_A_DEAL",
          blocked: true,
          safeUrl: "",
          title: "Not a Deal or Promo",
          reward_badge: "ℹ️ Not a Deal or Promo",
          reward_value: 0,
          est_minutes: 1,
          tldr: "Please paste a valid promo description, discount offer, or terms text.",
          catch_line: "",
        });
      }
    }

    if (isBlockedFinancialOffer(item)) {
      return sendJson(200, {
        ok: true,
        verdict: "TRAP",
        blocked: true,
        safeUrl: "",
        title: item.title,
        reward_badge: "🔴 Trap Alert · Restricted Financial Offer",
        reward_value: 0,
        est_minutes: 10,
        catch_line: "US credit card or traditional bank account requirements detected (SSN/credit check).",
        tldr: "This offer appears to involve a credit card or bank account bonus.",
      });
    }

    const rawAi = await analyzeItemWithGemini(item, env);
    if (!rawAi || rawAi.tier === "DROP") {
      return sendJson(200, {
        ok: true,
        verdict: "NOT_A_DEAL",
        blocked: true,
        safeUrl: "",
        title: String(item.title || "Not a Deal or Promo").slice(0, 120),
        reward_badge: "ℹ️ Not a Deal or Promo",
        reward_value: 0,
        est_minutes: 1,
        tldr: "This page does not appear to be a deal, coupon, or sign-up bonus offer.",
        catch_line: "",
      });
    }

    // 신호등 색깔과 Catch 내용의 코드 레벨 강제 동기화 적용
    const ai = enforceTrafficLightConsistency(rawAi, `${rawInput} ${item.title} ${item.description}`);

    const badge = String(ai?.reward_badge || "");
    const rewardValue = Number(ai?.reward_value || 0) || 0;
    const estMinutes = Math.max(1, parseInt(ai?.est_minutes || 2, 10) || 2);
    const summaryText = String(ai?.summary || "");
    const tldrRaw = summaryText.split("---DETAILS---")[0].trim();
    const lines = tldrRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let catchLine = ai._extractedCatchLine || "";
    const bodyLines = [];
    for (const line of lines) {
      if (/^catch\s*:/i.test(line)) {
        if (!catchLine) {
          const rawCatch = line.replace(/^catch\s*:\s*/i, "").trim();
          catchLine = /^(none|no\s+hidden\s+catch|n\/a|nil|-)\.?$/i.test(rawCatch) ? "" : rawCatch;
        }
      } else {
        bodyLines.push(line);
      }
    }

    let verdict = "CAUTION";
    if (badge.startsWith("🔴")) {
      verdict = "TRAP";
    } else if (badge.startsWith("⚪")) {
      verdict = "SKIP";
    } else if (badge.startsWith("🟢")) {
      verdict = "SAFE";
    }

    const combinedText = `${rawInput} ${item.title || ""} ${item.description || ""} ${ai?.title || ""} ${ai?.summary || ""} ${badge}`;

    // 일반 쇼핑 상품 세일 문구는 절대 SKIP으로 오판하지 않도록 제한
    const isRetailSale = ai?.category === "Hot Deals" || /\b(\d+%\s*off|\$\d+\s*off|sale|clearance|discount|price\s*drop)\b/i.test(combinedText);
    if (verdict === "SKIP" && isRetailSale) {
      verdict = catchLine ? "CAUTION" : "SAFE";
    }

    // 추첨 포함 시 절대 SAFE 부여 및 DB 자동 저장 금지
    const hasSweepstakesKeyword = /\b(Sweepstakes|Giveaway|Raffle|Contest)\b/i.test(combinedText);
    if (hasSweepstakesKeyword && verdict === "SAFE") {
      verdict = "CAUTION";
    }

    const hasFinancialTrapContext = /\b(auto-?renew|auto\s*buy|subscribe\s*&\s*save|paid\s*membership\s*required|credit\s*card\s*required|recurring\s*charge|billed\s*monthly|billed\s*annually|free\s*trial\s*converts)\b/i.test(combinedText);
    if (verdict === "SAFE" && hasFinancialTrapContext) {
      verdict = "CAUTION";
    }

    const isSafe = verdict === "SAFE" && !hasSweepstakesKeyword;
    let safeUrl = "";
    if (isSafe && item.link) {
      const cleanUrl = stripTrackingParams(item.link) || item.link;
      const deepLink = isNonDeeplinkUrl(cleanUrl) ? null : matchAffiliateDeepLink(cleanUrl);
      safeUrl = deepLink || cleanUrl;

      const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
      const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
      if (serviceKey) {
        const finalTier = deepLink ? "TIER_2_GPT" : (isNonDeeplinkUrl(cleanUrl) ? "TIER_3_TRAFFIC" : (ai.tier && ai.tier !== "DROP" ? ai.tier : "TIER_3_TRAFFIC"));
        const allowedCategories = ["Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant", "Hot Deals"];
        const safeCategory = allowedCategories.includes(ai.category) ? ai.category : "Hot Deals";
        await fetch(`${supabaseUrl}/rest/v1/events_global`, {
          method: "POST",
          headers: {
            apikey: serviceKey,
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify({
            category: safeCategory,
            title: ai.title || item.title,
            reward: ai.reward || badge || "Verified Deal",
            summary: ai.summary || "",
            referral_code: null,
            end_date: ai.end_date || null,
            url: safeUrl,
            original_url: item.link,
            tier: finalTier,
            monetization_badge: TIER_BADGES[finalTier] || TIER_BADGES.TIER_3_TRAFFIC,
            korean_summary: ai.korean_summary || "",
            korean_operator_guide: ai.korean_operator_guide || "",
            reward_value: rewardValue,
            reward_badge: badge,
            payout_method: ai.payout_method || "",
            no_id_needed: Boolean(ai.no_id_needed),
            is_pinned: false,
            status: "active",
          }),
        }).catch(() => {});
      }
    }

    return sendJson(200, {
      ok: true,
      verdict,
      blocked: !isSafe,
      safeUrl,
      title: String(ai?.title || item.title).replace(/^\[(Global|US)\]\s*/i, ""),
      reward_badge: badge || (isSafe ? "🟢 Clean Offer" : (verdict === "SKIP" ? "⚪ Skip Recommended · Low Time Value" : "🟡 Check Conditions")),
      reward_value: rewardValue,
      est_minutes: estMinutes,
      // catchLine이 비어 있을 때 불필요한 기본 경고 문구를 채우지 않음
      catch_line: catchLine,
      tldr: bodyLines.join("\n"),
    });
  } catch (err) {
    return sendJson(500, { ok: false, error: err.message || String(err) });
  }
}

async function handleMainSsr(request, env) {
  const reqUrl = new URL(request.url);
  const dealId = reqUrl.searchParams.get("deal");
  const assetReq = new Request(new URL("/index.html", request.url).toString(), request);
  const assetResp = await env.ASSETS.fetch(assetReq);
  let html = await assetResp.text();

  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const todayUtc = new Date().toISOString().slice(0, 10);

    if (dealId) {
      const dealResp = await fetch(
        `${supabaseUrl}/rest/v1/events_global?id=eq.${encodeURIComponent(dealId)}&select=category,is_pinned,created_at&limit=1`,
        { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
      );
      if (dealResp.ok) {
        const dealRows = await dealResp.json();
        const target = Array.isArray(dealRows) ? dealRows[0] : null;
        if (target && !target.is_pinned && target.category === "Hot Deals" && isOlderThanDays(target.created_at, 7)) {
          html = html.replace(
            '<meta name="robots" content="index, follow">',
            '<meta name="robots" content="noindex,follow">'
          );
        }
      }
    }

    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?select=id,title,summary,reward_badge,category,url,original_url,tier,is_pinned,created_at&status=in.(active,published)&or=(end_date.is.null,end_date.gte.${todayUtc})&order=is_pinned.desc.nullslast,created_at.desc&limit=6`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const ssrCards = rows.map((ev) => {
          const cleanTitle = escapeHtmlServer(String(ev.title || "").replace(/^\[(Global|US)\]\s*/i, ""));
          const tldr = escapeHtmlServer(String(ev.summary || "").split("---DETAILS---")[0].trim());
          const href = escapeHtmlServer(ev.url || ev.original_url || "#");
          return `<article class="card"><div class="badge-row"><span class="badge badge-reward">${escapeHtmlServer(ev.reward_badge || ev.category || "Deal")}</span></div><h2 class="title">${cleanTitle}</h2>${tldr ? `<div class="tldr-box">${tldr}</div>` : ""}<a href="${href}" target="_blank" rel="noopener noreferrer" class="btn-claim">Claim Offer ↗</a></article>`;
        }).join("");
        html = html.replace(
          '<div class="empty">Scanning today\'s verified deals...</div>',
          ssrCards
        );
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

async function handleSitemap(env) {
  const baseUrl = (env.WEBAPP_BASE_URL || DEFAULT_WEBAPP_BASE_URL).replace(/\/$/, "");
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

  const urls = [`<url><loc>${escapeHtmlServer(baseUrl)}/</loc><changefreq>hourly</changefreq><priority>1.0</priority></url>`];
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?select=id,category,is_pinned,created_at&status=in.(active,published)&order=created_at.desc&limit=200`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row.is_pinned && row.category === "Hot Deals" && isOlderThanDays(row.created_at, 7)) continue;
        const lastmod = row.created_at ? String(row.created_at).slice(0, 10) : "";
        urls.push(`<url><loc>${escapeHtmlServer(baseUrl)}/?deal=${encodeURIComponent(row.id)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}</url>`);
      }
    }
  } catch (_) {}

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`;
  return new Response(xml, {
    status: 200,
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" },
  });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCrawlPipeline(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/vote") {
      return handleVote(request, env);
    }

    if (url.pathname === "/api/scan") {
      return handleLiveScan(request, env);
    }

    if (url.pathname === "/api/run-crawl" && request.method === "POST") {
      const adminToken = (env.ADMIN_TOKEN || "").trim();
      if (adminToken) {
        const authHeader = request.headers.get("Authorization") || "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        if (bearer !== adminToken) {
          return sendJson(401, { ok: false, error: "Unauthorized" });
        }
      }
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
