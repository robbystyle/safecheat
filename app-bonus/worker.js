/**
 * DealScanner - Global Consumer-Defense Deal & Freebie Scanner Worker
 * - SSR for index.html (Fast LCP + SEO)
 * - Scheduled Cron: RSS Feeds (dedupe + round-robin + slice(0, 15))
 * - AI Fact-Check & Summary: OpenRouter (Gemini) with Google AI Studio fallback & 503 retry
 * - Vote Toggle API: POST /api/vote (add | remove | switch)
 * - Live Scan API: POST /api/scan (with IP Rate Limit, Full-Text Extraction, INVALID / NOT_A_DEAL / SKIP)
 */

const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_Mk7cEHmeyPsTmhhYitHs_Q_LPexoRKz";
const DEFAULT_WEBAPP_BASE_URL = "https://bonus.tapifykit.com";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL = "gemini-3-flash-preview";
const OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
const OPENROUTER_FALLBACK_MODEL = "google/gemini-3-flash-preview";
const MAX_DAILY_HOT_DEALS = 8; // 하루 자동 게시 Hot Deals 상한 (5~10건)

// 승인된 상점 도메인별 딥링크 규칙표 (나중에 승인된 도메인 규칙만 추가하세요)
// 예: "walmart.com": (cleanUrl) => `https://...&u=${encodeURIComponent(cleanUrl)}`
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

const AGGREGATOR_AND_SOCIAL_DOMAINS = [
  "slickdeals.net", "dealnews.com", "hip2save.com", "bradsdeals.com",
  "clarkdeals.com", "freebieshark.com", "moneysavingmom.com",
  "thepennyhoarder.com", "doctorofcredit.com",
  "facebook.com", "twitter.com", "x.com", "pinterest.com", "reddit.com",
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

function isBlockedMerchantDomain(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    return BLOCKED_MERCHANT_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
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

function pickBestExternalUrlFromHtml(html) {
  const candidates = [];
  const regex = /href=["'](https?:\/\/[^"'\s>]+)["']/gi;
  let match;
  while ((match = regex.exec(String(html || ""))) !== null) {
    const raw = match[1].replace(/&amp;/g, "&");
    try {
      const u = new URL(raw);
      if (isExcludedMerchantHost(u.hostname)) continue;
      if (/\.(png|jpe?g|gif|webp|svg|css|js|ico)(\?|$)/i.test(u.pathname)) continue;
      candidates.push({ url: raw, isAffiliate: isAffiliateDomainHost(u.hostname) });
    } catch (_) {}
  }
  const preferred = candidates.find((c) => c.isAffiliate);
  return preferred ? preferred.url : (candidates[0]?.url || "");
}

async function extractMerchantUrl(item) {
  // 1) RSS description 원본 HTML에서 외부 상점 링크 우선 추출
  const fromDesc = pickBestExternalUrlFromHtml(item.rawDescription || item.description || "");
  if (fromDesc) return fromDesc;

  // 2) 수집처 페이지 HTML fetch (타임아웃 4초)
  if (!item.link) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await fetch(item.link, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)" },
    });
    if (!resp.ok) return "";
    const html = await resp.text();
    return pickBestExternalUrlFromHtml(html);
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

const RSS_FEEDS = [
  { name: "Slickdeals", url: "https://slickdeals.net/newsearch.php?mode=frontpage&searcharea=deals&searchin=first&rss=1" },
  { name: "DealNews", url: "https://www.dealnews.com/rss/hot-deals.xml" },
  { name: "FreebieShark", url: "https://www.freebieshark.com/feed" },
  { name: "Hip2Save", url: "https://hip2save.com/feed/" },
  { name: "Brad's Deals", url: "https://www.bradsdeals.com/deals.rss" },
  { name: "Clark Deals", url: "https://clarkdeals.com/feed/" },
  { name: "Doctor of Credit", url: "https://www.doctorofcredit.com/feed/" },
  { name: "Money Saving Mom", url: "https://moneysavingmom.com/feed/" },
  { name: "The Penny Hoarder", url: "https://www.thepennyhoarder.com/feed/" },
];

const TIER_BADGES = {
  TIER_1_DIRECT: "🟢 수익 가능 (직접 코드 발급)",
  TIER_2_GPT: "🟡 수익 가능 (기존 링크 재사용)",
  TIER_3_TRAFFIC: "⚪ 수익 없음 (트래픽·애드센스용)",
};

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
  if (!cleanUrl) return null;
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

// 미국 신용카드·전통 은행계좌 오퍼 원천 차단 필터 (Rakuten/캐시백 언급 여부와 무관하게 DROP)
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
    const isAggregator = /(slickdeals|dealnews|doctorofcredit|freebieshark|moneysavingmom|thepennyhoarder|reddit|clarkdeals|bradsdeals|hip2save)/i.test(baseName);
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

async function fetchUpperTierKeywords(supabaseUrl, serviceKey) {
  const keywords = new Set();
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?select=title,url&tier=in.(TIER_1_DIRECT,TIER_2_GPT)&limit=500`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (!resp.ok) return keywords;
    const rows = await resp.json();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row.title) keywords.add(String(row.title).toLowerCase());
      if (row.url) {
        try {
          const host = new URL(row.url).hostname.toLowerCase().replace(/^www\./, "");
          keywords.add(host);
        } catch (_) {}
      }
    }
  } catch (_) {}
  return keywords;
}

async function recordRadarHit(env, supabaseUrl, serviceKey, item, upperTierKeywords) {
  const { key, name } = normalizeServiceFromItem(item);
  // 이미 상위 티어(TIER_1/TIER_2)에 등록된 서비스는 집계에서 자동 제외
  for (const kw of upperTierKeywords) {
    if (kw.includes(key)) return;
  }

  const siteLabel = (env.RADAR_SITE_LABEL || "GLOBAL").trim().toUpperCase();
  const nowIso = new Date().toISOString();

  const existingResp = await fetch(
    `${supabaseUrl}/rest/v1/radar_global?service_key=eq.${encodeURIComponent(key)}&limit=1`,
    { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
  );
  const existingRows = existingResp.ok ? await existingResp.json() : [];
  const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

  let nextCount = 1;
  let lastNotifiedAt = null;
  let shouldNotify = false;

  if (existing) {
    const isWithin14Days = existing.last_seen_at && !isOlderThanDays(existing.last_seen_at, 14);
    nextCount = isWithin14Days ? Number(existing.hit_count || 0) + 1 : 1;
    lastNotifiedAt = existing.last_notified_at || null;
    const notifyExpired = !lastNotifiedAt || isOlderThanDays(lastNotifiedAt, 14);
    shouldNotify = nextCount >= 3 && notifyExpired;

    await fetch(`${supabaseUrl}/rest/v1/radar_global?id=eq.${encodeURIComponent(existing.id)}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        hit_count: nextCount,
        last_seen_at: nowIso,
        sample_url: item.link,
        site_label: siteLabel,
      }),
    });

    if (shouldNotify) {
      const sent = await sendTelegramRadarAlert(env, siteLabel, existing.service_name || name, nextCount, item.link);
      if (sent) {
        await fetch(`${supabaseUrl}/rest/v1/radar_global?id=eq.${encodeURIComponent(existing.id)}`, {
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
    await fetch(`${supabaseUrl}/rest/v1/radar_global`, {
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
        last_seen_at: nowIso,
        sample_url: item.link,
      }),
    });
  }
}

async function fetchTodayHotDealsCount(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
  const startOfDayIso = new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString();
  const endpoint = `${supabaseUrl}/rest/v1/events_global?select=id&category=eq.${encodeURIComponent("Hot Deals")}&status=eq.active&created_at=gte.${encodeURIComponent(startOfDayIso)}`;
  try {
    const resp = await fetch(endpoint, { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } });
    if (!resp.ok) return 0;
    const rows = await resp.json();
    return Array.isArray(rows) ? rows.length : 0;
  } catch (_) {
    return 0;
  }
}

async function fetchExistingUrlsSet(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

  // is_pinned=true 글은 중복 제거·자동 정리 대상에서 제외
  const endpoint = `${supabaseUrl}/rest/v1/events_global?select=original_url,url,is_pinned&order=created_at.desc&limit=1000`;
  const resp = await fetch(endpoint, {
    headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` },
  });

  const urlSet = new Set();
  if (!resp.ok) return urlSet;

  const rows = await resp.json();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.is_pinned) continue;
    if (row.original_url) urlSet.add(String(row.original_url).trim());
    if (row.url) urlSet.add(String(row.url).trim());
  }
  return urlSet;
}

/**
 * 마크다운 코드블록(```json ... ```)이 섞인 AI 응답 문자열을 안전하게 정리해 JSON으로 파싱합니다.
 */
function safeParseJsonResponse(rawText) {
  let cleaned = String(rawText || "{}").trim();
  const codeBlockMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (codeBlockMatch) {
    cleaned = codeBlockMatch[1].trim();
  }
  return JSON.parse(cleaned || "{}");
}

/**
 * Gemini 모델 호출 헬퍼
 * - env.OPENROUTER_API_KEY가 있으면 OpenRouter Chat Completions API로 호출 (한국 IP 지역 차단 우회)
 * - 없으면 기존 Google AI Studio (또는 AI Gateway) 엔드포인트로 폴백 호출
 */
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
- "DROP": Discard if it is clearly spam, completely expired, pure unrelated news/politics, OR if it mentions ANY US credit card / traditional bank account requirement (credit card, checking bonus, savings bonus, SSN, credit history, credit score, APR) — EVEN IF Rakuten or cashback is also mentioned.
- "TIER_1_DIRECT": Official sign-up bonus, promo code, crypto/PayPal/Wise/global reward app, or referral promotion where the operator can join globally and share their own referral code/link.
- "TIER_2_GPT": Classify into TIER_2_GPT whenever the post mentions ANY of: Swagbucks, Freecash, Rakuten, Temu, TopCashback, cashback, surveys, reward apps, side hustles, ways to make extra money, gift card earnings, game offers, app installs, or shopping deals that can be paired with an existing referral link.
- "TIER_3_TRAFFIC": 100% official brand freebies, free games (Steam/Epic), or standalone retail/grocery coupons/clearance discounts with no reward/cashback angle.

Strict Consumer-Defense Rules for fields (if NOT DROP):
- Remove the original author's personal referral code/links completely.
- title: Natural English starting with "[Global]" or "[US]".
- category: MUST be strictly one of "Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant", "Hot Deals":
  * "Hot Deals": Paid shopping discounts, price drops, coupons, clearance deals.
  * "100% Freebies": No-purchase-needed freebies, free samples, sweepstakes, giveaways, free games.
  * "Top Sign-Up ($10+)": ONLY for TIER_1_DIRECT or TIER_2_GPT sign-up bonuses with guaranteed reward_value >= 10. NEVER use for TIER_3_TRAFFIC or freebies/sweepstakes.
  * "1-Min Tasks": Quick tasks, surveys, or low-effort micro-bonuses.
  * "PayPal / Instant": PayPal/instant-payout reward apps and cashback.
- reward: Short English reward headline (e.g. "$10 Sign-Up Bonus" or "40% Off Instant").
- reward_value: STRICTLY the realistic, GUARANTEED cash value or net savings (USD numeric) an average user actually gets after meeting basic conditions.
  * NEVER use inflated marketing ceilings like "Up to $100" or lottery/sweepstakes jackpots (use 0 for sweepstakes/unknown).
  * For Hot Deals, enter ONLY the actual net dollar discount saved (e.g. 15.00 if $15 off).
- reward_badge: MUST start with a traffic-light emoji followed by real value and key condition:
  * Simple, instant payout/discount: "🟢 +$10.00 · 2 mins" or "🟢 40% OFF · Instant"
  * Has min cashout, limited qty, app install, or new-user limit: "🟡 +$5.00 · $25 Min Cashout"
  * Has auto-renew trial trap, steep min spend, or coupon-splitting catch: "🔴 Trap Alert · Auto-Renew"
  * Low time-to-value (e.g., takes 10+ minutes for under $1.00 guaranteed reward): "⚪ Skip Recommended · Low Time Value"
  * MANDATORY SWEEPSTAKES RULE: Random-draw offers (sweepstakes, giveaway, raffle, contest, lucky winner, random draw) have NO guaranteed payout even if free to enter. NEVER start them with "🟢" (Clean Offer). You MUST start reward_badge with either "🔴 Trap Alert · Low Win Odds" or "🟡 Check Conditions · Sweepstakes".
- est_minutes: integer estimated minutes required for a normal user to complete the offer (minimum 1).
- payout_method: Short text (e.g. "PayPal ($1 Min)", "Crypto", "Retail Discount").
- no_id_needed: boolean.
- summary: EXACTLY divided by "\\n---DETAILS---\\n":
  * Above ---DETAILS---: 3 concise lines:
    What you get: ...
    How to do it: ...
    Catch: (Write ONE sharp, honest sentence exposing the #1 hidden catch companies bury in fine print — e.g., minimum cashout threshold, pending wait period, auto-renew fee after free trial, new-users-only, shipping fee, Prime-only, etc.)
  * Below ---DETAILS---: Step 1 to Step 4 short checklist for beginners.
- end_date: YYYY-MM-DD in EST/UTC if known, else null.
- monetization_badge: Exact Korean string:
  * TIER_1_DIRECT -> "🟢 수익 가능 (직접 코드 발급)"
  * TIER_2_GPT -> "🟡 수익 가능 (기존 링크 재사용)"
  * TIER_3_TRAFFIC -> "⚪ 수익 없음 (트래픽·애드센스용)"
- korean_summary: 2 lines in Korean explaining what app/event it is, real reward amount, and key condition.
- korean_operator_guide: 1-2 lines in Korean telling the operator which referral link/code to attach.

Return strictly valid JSON:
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

  let usedModel = useOpenRouter ? OPENROUTER_MODEL : GEMINI_MODEL;
  let resp = await callGemini(usedModel, promptText, env);

  // 503 과부하 시 폴백 모델로 1회 재시도
  if (resp.status === 503) {
    usedModel = useOpenRouter ? OPENROUTER_FALLBACK_MODEL : GEMINI_FALLBACK_MODEL;
    resp = await callGemini(usedModel, promptText, env);
  }

  if (!resp.ok) {
    const errText = await resp.text();
    const providerLabel = useOpenRouter ? "OpenRouter" : "Gemini";
    throw new Error(`${providerLabel} API 오류 [모델:${usedModel}] (${resp.status}): ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const rawText = useOpenRouter
    ? (data?.choices?.[0]?.message?.content || "{}")
    : (data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
  return safeParseJsonResponse(rawText);
}

async function runCrawlPipeline(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!serviceKey) {
    return { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 누락" };
  }

  const existingUrls = await fetchExistingUrlsSet(env);
  await cleanupOldRadarEntries(supabaseUrl, serviceKey);
  const upperTierKeywords = await fetchUpperTierKeywords(supabaseUrl, serviceKey);
  const feedBuckets = [];
  const errors = [];

  for (const feed of RSS_FEEDS) {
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

  // 사이트별 1개씩 번갈아 담아(라운드 로빈) 특정 사이트에 쏠리지 않게 15개 구성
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

  const batch = fetchedItems.slice(0, 15);
  let savedCount = 0;
  let droppedCount = 0;
  let radarCount = 0;
  const existingHotDealsToday = await fetchTodayHotDealsCount(env);
  let remainingHotDealsQuota = Math.max(0, MAX_DAILY_HOT_DEALS - existingHotDealsToday);
  const hotDealCandidates = [];
  const otherPayloads = [];

  for (const item of batch) {
    try {
      // 미국 신용카드·은행계좌 오퍼는 Rakuten/캐시백 언급 여부와 무관하게 원천 DROP
      if (isBlockedFinancialOffer(item)) {
        droppedCount += 1;
        continue;
      }

      // 타인 추천 코드·링크 포함 글은 공개 목록/사이트맵/일일 상한에서 제외하고 비공개 RADAR로 집계
      if (hasExternalReferral(item)) {
        await recordRadarHit(env, supabaseUrl, serviceKey, item, upperTierKeywords);
        radarCount += 1;
        continue;
      }

      const ai = await analyzeItemWithGemini(item, env);
      if (!ai || ai.tier === "DROP") {
        droppedCount += 1;
        continue;
      }

      // 카테고리 안전장치: TIER_3_TRAFFIC은 절대 Top Sign-Up ($10+)에 들어가지 않도록 차단
      let safeCategory = ai.category || (ai.tier === "TIER_1_DIRECT" ? "Top Sign-Up ($10+)" : "1-Min Tasks");
      const allowedCategories = ["Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant", "Hot Deals"];
      if (!allowedCategories.includes(safeCategory)) {
        safeCategory = ai.tier === "TIER_3_TRAFFIC" ? "100% Freebies" : "1-Min Tasks";
      }
      if (ai.tier === "TIER_3_TRAFFIC" && safeCategory === "Top Sign-Up ($10+)") {
        const textHint = `${item.title || ""} ${ai.title || ""} ${ai.reward || ""} ${ai.reward_badge || ""}`.toLowerCase();
        const isFreebieOrGiveaway = /(freebie|giveaway|sweepstakes|raffle|contest|sample|free game)/i.test(textHint);
        safeCategory = isFreebieOrGiveaway ? "100% Freebies" : "Hot Deals";
      }

      let finalTier = ai.tier;
      let finalUrl = ai.tier === "TIER_3_TRAFFIC" ? item.link : "";
      let finalStatus = ai.tier === "TIER_3_TRAFFIC" ? "active" : "pending";
      let isApprovedHotDeal = false;
      let discountScore = 0;
      // Hot Deals 전용: 본문 내 실제 상점 URL 추출 -> 리다이렉트 추적 -> 추적 파라미터 제거 -> AFFILIATE_RULES 딥링크 변환
      if (safeCategory === "Hot Deals") {
        const merchantCandidate = await extractMerchantUrl(item);
        const resolvedUrl = await resolveFinalUrl(merchantCandidate || item.link);
        const cleanUrl = stripTrackingParams(resolvedUrl || merchantCandidate || item.link);
        const deepLink = matchAffiliateDeepLink(cleanUrl);
        discountScore = extractDiscountScore(ai.title || item.title, ai.reward || ai.reward_badge);

        if (deepLink) {
          finalTier = "TIER_2_GPT";
          finalUrl = deepLink;
          finalStatus = "active";
          isApprovedHotDeal = true;
        } else {
          finalTier = "TIER_3_TRAFFIC";
          finalUrl = cleanUrl || item.link;
          finalStatus = "active";
        }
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
        monetization_badge: finalTier !== ai.tier
          ? (TIER_BADGES[finalTier] || TIER_BADGES.TIER_3_TRAFFIC)
          : (ai.monetization_badge || TIER_BADGES[finalTier] || TIER_BADGES.TIER_2_GPT),
        korean_summary: ai.korean_summary || "",
        korean_operator_guide: ai.korean_operator_guide || "",
        reward_value: Number(ai.reward_value || 0) || 0,
        reward_badge: ai.reward_badge || "",
        payout_method: ai.payout_method || "",
        no_id_needed: Boolean(ai.no_id_needed),
        is_pinned: false,
        status: finalStatus,
      };

      if (safeCategory === "Hot Deals") {
        hotDealCandidates.push({ payload, originalLink: item.link, isApprovedHotDeal, discountScore });
      } else {
        otherPayloads.push({ payload, originalLink: item.link });
      }
    } catch (err) {
      console.error("Item pipeline error:", err.message || String(err));
      errors.push(`AI/Item 오류: ${err.message || String(err)}`);
    }
  }

  // Hot Deals 우선순위 정렬: 승인 상점(AFFILIATE_RULES) 우선 -> 할인 폭이 큰 TIER_3 딜 순
  hotDealCandidates.sort((a, b) => {
    if (a.isApprovedHotDeal !== b.isApprovedHotDeal) return a.isApprovedHotDeal ? -1 : 1;
    return b.discountScore - a.discountScore;
  });
  const selectedHotDeals = hotDealCandidates.slice(0, remainingHotDealsQuota);
  droppedCount += Math.max(0, hotDealCandidates.length - selectedHotDeals.length);

  const toInsert = [...otherPayloads, ...selectedHotDeals];
  for (const entry of toInsert) {
    try {
      const insertResp = await fetch(`${supabaseUrl}/rest/v1/events_global`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(entry.payload),
      });

      if (insertResp.ok) {
        savedCount += 1;
        existingUrls.add(entry.originalLink);
      } else {
        const errBody = await insertResp.text();
        console.error("Supabase insert failed:", insertResp.status, errBody);
        errors.push(`DB 저장 실패 (${insertResp.status}): ${errBody.slice(0, 220)}`);
      }
    } catch (err) {
      errors.push(`DB 저장 오류: ${err.message || String(err)}`);
    }
  }

  return {
    ok: true,
    model: (env.OPENROUTER_API_KEY || "").trim() ? OPENROUTER_MODEL : GEMINI_MODEL,
    candidates: fetchedItems.length,
    processed: batch.length,
    saved: savedCount,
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
    // 캐시 API 사용 불가 환경에서는 통과 처리
    return { allowed: true, count: 0 };
  }
}

/**
 * URL 정밀 본문 추출 (최대 4,000자)
 * - unreachable: DNS 오류, 타임아웃, 404/500 등 페이지 접속 불가
 * - blockedBySite: HTTP 403/429 봇 차단 또는 본문 80자 미만
 */
async function fetchUrlFullText(rawUrl) {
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
    const titleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']+)["']/i);

    const title = decodeXmlEntities(titleMatch ? titleMatch[1] : "").slice(0, 200);
    const metaDesc = decodeXmlEntities(descMatch ? descMatch[1] : "").slice(0, 1000);

    // 불필요한 레이아웃/스크립트 영역 제거 후 순수 본문 최대 4,000자 추출
    const cleanedHtml = html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
      .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
      .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, " ")
      .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ");

    const bodyText = decodeXmlEntities(cleanedHtml).slice(0, 4000);
    const combinedText = [title, metaDesc, bodyText].filter(Boolean).join("\n").slice(0, 4500);

    return {
      finalUrl,
      status: resp.status,
      blockedBySite: bodyText.length < 80,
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

async function handleLiveScan(request, env) {
  if (request.method === "OPTIONS") return sendJson(204, {});
  if (request.method !== "POST") return sendJson(405, { ok: false, error: "Method Not Allowed" });

  // [1] 악의적 연속 호출 방지 (IP당 60초에 최대 10회)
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

    const isUrl = /^https?:\/\/\S+$/i.test(rawInput);
    let item = {
      source: "User Live Scan",
      title: rawInput.slice(0, 140),
      link: isUrl ? rawInput : "",
      description: isUrl ? "" : rawInput.slice(0, 4000),
    };

    if (isUrl) {
      // [2] URL 형식 유효성 검증
      let parsedUrl;
      try {
        parsedUrl = new URL(rawInput);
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

      // [3] 대형 쇼핑몰 도메인 즉시 차단 (봇 방어 및 약관 누락 방지)
      if (isBlockedMerchantDomain(parsedUrl.toString())) {
        return sendJson(200, {
          ok: true,
          verdict: "CAUTION",
          blocked: true,
          safeUrl: "",
          title: parsedUrl.hostname,
          reward_badge: "🟡 Terms Blocked by Site",
          reward_value: 0,
          est_minutes: 1,
          tldr: "This merchant blocks automated page reading, so hidden terms could not be verified from the URL alone.",
          catch_line: "Please copy & paste the promo text or fine print directly into the scanner above for an accurate trap check.",
        });
      }

      // 페이지 본문 정밀 추출 (최대 4,000자)
      const fetched = await fetchUrlFullText(parsedUrl.toString());
      item.link = fetched.finalUrl || rawInput;
      item.title = fetched.title || rawInput;

      // 접속 불가 (DNS 오류, 타임아웃, HTTP 404/500 등)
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

      // 도착 도메인이 대형 쇼핑몰이거나 403/429 차단 또는 본문 80자 미만인 경우
      if (isBlockedMerchantDomain(item.link) || fetched.blockedBySite) {
        return sendJson(200, {
          ok: true,
          verdict: "CAUTION",
          blocked: true,
          safeUrl: "",
          title: item.title,
          reward_badge: "🟡 Terms Blocked by Site",
          reward_value: 0,
          est_minutes: 1,
          tldr: "This merchant blocks automated page reading, so hidden terms could not be verified from the URL alone.",
          catch_line: "Please copy & paste the promo text or fine print directly into the scanner above for an accurate trap check.",
        });
      }

      item.description = fetched.bodyText;
    } else {
      // [4] 일반 문구 최소 조건 검사 (15자 미만 또는 숫자/혜택 키워드 전혀 없음)
      const hasDealSignal = /([0-9$%]|\bfree\b|\bbonus\b|\bdeal\b|\boff\b|\bcash\b|\breward\b)/i.test(rawInput);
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

    const ai = await analyzeItemWithGemini(item, env);

    // [4] AI 분석 결과 DROP(관공서, 뉴스, 위키 등 프로모션과 무관한 페이지)이면 NOT_A_DEAL 반환
    if (!ai || ai.tier === "DROP") {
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

    const badge = String(ai?.reward_badge || "");
    const rewardValue = Number(ai?.reward_value || 0) || 0;
    const estMinutes = Math.max(1, parseInt(ai?.est_minutes || 2, 10) || 2);
    const summaryText = String(ai?.summary || "");
    const tldrRaw = summaryText.split("---DETAILS---")[0].trim();
    const lines = tldrRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let catchLine = "";
    const bodyLines = [];
    for (const line of lines) {
      if (/^catch\s*:/i.test(line)) catchLine = line.replace(/^catch\s*:\s*/i, "").trim();
      else bodyLines.push(line);
    }

    // [5] 판정 등급 보정 (SKIP / TRAP / CAUTION / SAFE)
    let verdict = "CAUTION";
    if (badge.startsWith("🔴")) {
      verdict = "TRAP";
    } else if (badge.startsWith("⚪")) {
      verdict = "SKIP";
    } else if (badge.startsWith("🟢")) {
      verdict = "SAFE";
    }

    const combinedText = `${rawInput} ${item.title || ""} ${item.description || ""} ${ai?.title || ""} ${ai?.summary || ""} ${badge}`;

    // 추첨(Sweepstakes/Giveaway/Raffle/Contest) 포함 시 절대 SAFE 부여 및 DB 자동 저장 금지
    const hasSweepstakesKeyword = /\b(Sweepstakes|Giveaway|Raffle|Contest)\b/i.test(combinedText);
    if (hasSweepstakesKeyword && verdict === "SAFE") {
      verdict = "CAUTION";
    }

    // 구독/멤버십/자동결제/프라임 관련 키워드가 있으면 SAFE(🟢) 부여 차단
    const hasCautionTrapKeyword = /\b(Auto\s*Buy|Subscribe\s*&\s*Save|Prime|Restock|Trial|Membership)\b/i.test(combinedText);
    if (verdict === "SAFE" && hasCautionTrapKeyword) {
      verdict = "CAUTION";
    }

    const isSafe = verdict === "SAFE" && !hasSweepstakesKeyword;
    let safeUrl = "";
    if (isSafe && isUrl) {
      const cleanUrl = stripTrackingParams(item.link) || item.link;
      const deepLink = matchAffiliateDeepLink(cleanUrl);
      safeUrl = deepLink || cleanUrl;

      // SAFE이면서 유효한 URL인 경우 events_global에 active로 자동 저장
      const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
      const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
      if (serviceKey) {
        const finalTier = deepLink ? "TIER_2_GPT" : (ai.tier && ai.tier !== "DROP" ? ai.tier : "TIER_3_TRAFFIC");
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
      catch_line: catchLine || (isSafe ? "" : "Verify hidden conditions before signing up."),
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

  // JS 미실행 수집·심사 봇을 위해 최신 게시 글 최대 6건을 초기 HTML에 기본 포함
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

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
      `${supabaseUrl}/rest/v1/events_global?select=id,title,summary,reward_badge,category,url,original_url,tier,is_pinned,created_at&status=in.(active,published)&order=is_pinned.desc.nullslast,created_at.desc&limit=6`,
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
