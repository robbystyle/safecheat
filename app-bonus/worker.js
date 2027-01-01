/**
 * DealScanner - Global Consumer-Defense Deal & Freebie Scanner Worker
 * - SSR for index.html (Fast LCP + SEO)
 * - Scheduled Cron: RSS Feeds (Shopping + Travel + Digital/SW + Sign-Up/Rewards, round-robin)
 * - Auto-publish pipeline across ALL categories (Case A / B / C + Case C daily quota + expiry cleanup)
 * - Strict DROP for blocked/short articles, incomplete AI summaries, roundups, upcoming release lists, and aggregator fallbacks
 * - Code-level Traffic Light & Catch consistency enforcement (enforceTrafficLightConsistency)
 * - Social share link filtering & automatic unwrapping
 * - Vote Toggle API: POST /api/vote
 * - Live Scan API: POST /api/scan (Personal Audit Only - NO auto-insert to events_global)
 */

const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_Mk7cEHmeyPsTmhhYitHs_Q_LPexoRKz";
const DEFAULT_WEBAPP_BASE_URL = "https://bonus.tapifykit.com";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL = "gemini-3-flash-preview";
const OPENROUTER_MODEL = "google/gemini-2.5-flash-lite";
const OPENROUTER_FALLBACK_MODEL = "google/gemini-3-flash-preview";
const MAX_DAILY_HOT_DEALS = 8;
const MAX_DAILY_CASE_C = 4;

const NON_DEEPLINK_DOMAINS = [];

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
  "secretflying.com", "theflightdeal.com", "travelpirates.com",
  "9to5toys.com", "stacksocial.com", "ghacks.net",
  "9to5mac.com", "macrumors.com", "theverge.com", "engadget.com", "cnet.com", "zdnet.com", "tomshardware.com",
  "hustlermoneyblog.com", "maximizingmoney.com",
  "facebook.com", "twitter.com", "x.com", "pinterest.com", "reddit.com",
  "instagram.com", "tiktok.com", "youtube.com", "linkedin.com",
  "google.com", "google-analytics.com", "googletagmanager.com", "gstatic.com", "googleapis.com",
  "adthrive.com", "doubleclick.net", "googleadservices.com", "googlesyndication.com",
  "mediavine.com", "shareasale.com", "skimresources.com", "howl.me",
  "mailchimp.com", "substack.com", "disqus.com", "list-manage.com",
  "outbrain.com", "taboola.com", "criteo.com", "amazon-adsystem.com",
  "raptive.com", "cj.com", "anrdoezrs.net", "dpbolvw.net", "jdoqocy.com",
  "tkqlhce.com", "kqzyfj.com", "pntra.com", "pntrac.com", "pjtra.com",
];

const BLOCKED_MERCHANT_DOMAINS = [
  "amazon.com", "walmart.com", "target.com", "bestbuy.com", "ebay.com",
  "coupang.com", "gmarket.co.kr",
];

const RSS_FEEDS = [
  { name: "Slickdeals", url: "https://slickdeals.net/newsearch.php?mode=frontpage&searcharea=deals&searchin=first&rss=1" },
  { name: "FreebieShark", url: "https://www.freebieshark.com/feed" },
  { name: "Hip2Save", url: "https://hip2save.com/feed/" },
  { name: "Brad's Deals", url: "https://www.bradsdeals.com/deals.rss" },
  { name: "Doctor of Credit", url: "https://www.doctorofcredit.com/feed/" },
  { name: "Money Saving Mom", url: "https://moneysavingmom.com/feed/" },
  { name: "The Penny Hoarder", url: "https://www.thepennyhoarder.com/feed/" },
  { name: "Secret Flying", url: "https://secretflying.com/feed/" },
  { name: "The Flight Deal", url: "https://theflightdeal.com/feed/" },
  { name: "TravelPirates", url: "https://travelpirates.com/feed/" },
  { name: "9to5Toys", url: "https://9to5toys.com/feed/" },
  { name: "StackSocial", url: "https://stacksocial.com/feed" },
  { name: "gHacks", url: "https://ghacks.net/feed/" },
  { name: "Maximizing Money", url: "https://maximizingmoney.com/feed/" },
];

const TIER_BADGES = {
  TIER_1_DIRECT: "🟢 수익 가능 (직접 코드 발급)",
  TIER_2_GPT: "🟡 수익 가능 (기존 링크 재사용)",
  TIER_3_TRAFFIC: "⚪ 수익 없음 (트래픽·애드센스용)",
};

const NON_DEAL_SUMMARY_REGEX = /(not\s+a\s+direct\s+deal|informational\s+post|no\s+direct\s+discount|upcoming\s+product\s+releases)/i;

function safeParseJsonResponse(rawText) {
  let text = String(rawText || "").trim();
  if (!text) throw new SyntaxError("Empty AI JSON response");
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(text);
  } catch (firstErr) {
    const startIdx = text.indexOf("{");
    const endIdx = text.lastIndexOf("}");
    if (startIdx !== -1 && endIdx > startIdx) {
      return JSON.parse(text.slice(startIdx, endIdx + 1));
    }
    throw firstErr;
  }
}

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

async function fetchExistingUrlsSet(env) {
  const urlSet = new Set();
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?select=url,original_url&order=created_at.desc&limit=500`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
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

async function fetchUpperTierKeywords(supabaseUrl, serviceKey) {
  const keywords = new Set();
  try {
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?tier=in.(TIER_1_DIRECT,TIER_2_GPT)&status=in.(active,published)&select=title&limit=200`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      for (const row of Array.isArray(rows) ? rows : []) {
        const cleaned = String(row.title || "").replace(/^\[(Global|US)\]\s*/i, "").toLowerCase();
        cleaned.split(/[^a-z0-9]+/).filter((w) => w.length >= 4).forEach((w) => keywords.add(w));
      }
    }
  } catch (err) {
    console.error("fetchUpperTierKeywords error:", err.message || String(err));
  }
  return Array.from(keywords);
}

async function fetchTodayHotDealsCount(env) {
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const todayStartIso = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?category=eq.Hot%20Deals&tier=eq.TIER_3_TRAFFIC&created_at=gte.${encodeURIComponent(todayStartIso)}&select=id`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      return Array.isArray(rows) ? rows.length : 0;
    }
  } catch (_) {}
  return 0;
}

async function fetchTodayCaseCCount(env) {
  try {
    const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
    const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
    const todayStartIso = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?category=neq.Hot%20Deals&tier=eq.TIER_3_TRAFFIC&created_at=gte.${encodeURIComponent(todayStartIso)}&select=id`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      return Array.isArray(rows) ? rows.length : 0;
    }
  } catch (_) {}
  return 0;
}

async function recordRadarHit(env, supabaseUrl, serviceKey, item, upperTierKeywords = []) {
  try {
    const { key: serviceKeyName, name: serviceName } = normalizeServiceFromItem(item);
    const nowIso = new Date().toISOString();
    const lowerTitle = String(item.title || "").toLowerCase();
    const matchesUpper = Array.isArray(upperTierKeywords)
      && upperTierKeywords.some((kw) => kw && lowerTitle.includes(String(kw).toLowerCase()));

    const findResp = await fetch(
      `${supabaseUrl}/rest/v1/radar_global?service_key=eq.${encodeURIComponent(serviceKeyName)}&select=id,hit_count,alert_sent&limit=1`,
      { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }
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
  if (articleMatch && articleMatch[1]) return articleMatch[1];
  const mainMatch = cleaned.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch && mainMatch[1]) return mainMatch[1];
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
      if (/(\/shareArticle|sharer\.php|\/sharer|intent\/tweet|\/share\?)/i.test(`${u.pathname}${u.search}`)) continue;
      candidates.push({ url: raw, isAffiliate: isAffiliateDomainHost(u.hostname) });
    } catch (_) {}
  }
  const preferred = candidates.find((c) => c.isAffiliate);
  return preferred ? preferred.url : (candidates[0]?.url || "");
}

function unwrapSocialShareUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const pathAndSearch = `${u.pathname}${u.search}`;
    if (!/(\/shareArticle|sharer\.php|\/sharer|intent\/tweet|\/share\?)/i.test(pathAndSearch)) {
      return rawUrl;
    }
    const targetParam = u.searchParams.get("url") || u.searchParams.get("u") || u.searchParams.get("target") || "";
    if (targetParam && /^https?:\/\//i.test(targetParam)) {
      return targetParam;
    }
  } catch (_) {}
  return rawUrl;
}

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
      return {
        targetUrl: fromRssDesc,
        articleText: fallbackDesc,
        blockedOrTooShort: fallbackDesc.trim().length < 200,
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
    return {
      targetUrl,
      articleText: combinedText || fallbackDesc,
      blockedOrTooShort: combinedText.trim().length < 120,
    };
  } catch (_) {
    return {
      targetUrl: fromRssDesc,
      articleText: fallbackDesc,
      blockedOrTooShort: fallbackDesc.trim().length < 200,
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
    if (atomLinkMatch) link = atomLinkMatch[1].replace(/&amp;/g, "&").trim();
    else if (rssLinkMatch) link = decodeXmlEntities(rssLinkMatch[1]).trim();

    const descMatch = block.match(/<(?:description|content|summary)[^>]*>([\s\S]*?)<\/(?:description|content|summary)>/i);
    const rawDescription = descMatch ? descMatch[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1") : "";
    const description = decodeXmlEntities(descMatch ? descMatch[1] : "").slice(0, 1500);

    if (title && link) {
      items.push({ source: sourceName, title, link, description, rawDescription });
    }
  }
  return items;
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
  return (pctMatch ? Number(pctMatch[1]) : 0) * 2 + (dollarMatch ? Number(dollarMatch[1]) : 0);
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

const REFERRAL_KEYWORD_REGEX = /(추천인|추천코드|초대코드|referral\s*code|invite\s*code|referral\s*link|invite\s*link)/i;
const BLOCKED_FINANCIAL_REGEX = /\b(credit\s*card|checking\s*bonus|savings\s*bonus|ssn|credit\s*history|credit\s*score|apr)\b/i;

function isBlockedFinancialOffer(item) {
  return BLOCKED_FINANCIAL_REGEX.test(`${item.title || ""} ${item.description || ""}`);
}

function hasExternalReferral(item) {
  return REFERRAL_KEYWORD_REGEX.test(`${item.title || ""} ${item.description || ""} ${item.link || ""}`);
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
  return { key: (cleaned || "unknown").toLowerCase().replace(/\s+/g, "-"), name: cleaned || "Unknown Service" };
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

function hasValidStructuredSummary(summaryText) {
  const text = String(summaryText || "");
  if (!text.includes("---DETAILS---")) return false;
  return text.split("---DETAILS---")[0].trim().length >= 30;
}

function ensureCatchLineInSummary(summaryText) {
  const text = String(summaryText || "");
  if (!text.includes("---DETAILS---")) return text;
  const parts = text.split("---DETAILS---");
  const topPart = parts[0].trim();
  let bottomPart = parts.slice(1).join("---DETAILS---").trim();
  if (/^catch\s*:/im.test(topPart)) return text;

  const bottomCatchMatch = bottomPart.match(/^catch\s*:\s*(.+)$/im);
  if (bottomCatchMatch) {
    const movedCatchLine = `Catch: ${bottomCatchMatch[1].trim()}`;
    bottomPart = bottomPart
      .replace(/^catch\s*:\s*.+$/im, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return `${topPart}\n${movedCatchLine}\n---DETAILS---\n${bottomPart}`;
  }

  return `${topPart}\nCatch: None\n---DETAILS---\n${bottomPart}`;
}

function enforceTrafficLightConsistency(ai, sourceText = "") {
  if (!ai || typeof ai !== "object") return ai;
  let badge = String(ai.reward_badge || "").trim();
  let summary = String(ai.summary || "");
  const hasDetails = summary.includes("---DETAILS---");
  const topPart = hasDetails ? summary.split("---DETAILS---")[0] : summary;
  const bottomPart = hasDetails ? summary.split("---DETAILS---").slice(1).join("---DETAILS---") : "";

  let catchLine = "";
  const catchMatch = topPart.match(/^catch\s*:\s*(.+)$/im) || summary.match(/^catch\s*:\s*(.+)$/im);
  if (catchMatch) catchLine = catchMatch[1].trim();

  const combinedSource = `${sourceText || ""} ${ai.title || ""} ${summary} ${badge}`;
  const isSweepstakes = /\b(sweepstakes|giveaway|raffle|contest|random\s*draw|lucky\s*winner)\b/i.test(combinedSource);
  const highRiskRegex = /\b(auto-?renew|free\s*trial\s*converts|recurring\s*charge|billed\s*monthly|billed\s*annually|non-?refundable|credit\s*card\s*required|kyc\s*required|deposit\s*required)\b/i;
  const conditionRegex = /\b(auto-?renew|subscribe|prime|membership|min\s*spend|minimum|shipping|trial|fee|new\s*user|limit|code\s*required|cashout|non-?refundable|baggage|resort\s*fee|basic\s*economy|departure|kyc|deposit)\b/i;

  const isCatchNone = !catchLine || /^(none|no\s+hidden\s+catch|n\/a|nil|-)\.?$/i.test(catchLine);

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
    if (badge.startsWith("🟢")) {
      const targetEmoji = highRiskRegex.test(catchLine) ? "🔴" : "🟡";
      badge = `${targetEmoji} ${badge.replace(/^🟢\s*/, "")}`;
    }
  } else if (isCatchNone && !conditionRegex.test(combinedSource) && badge.startsWith("🟡")) {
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
  const headers = { "Content-Type": "application/json" };
  if (aiGatewayToken) headers["cf-aig-authorization"] = `Bearer ${aiGatewayToken}`;

  return fetch(`${baseUrl}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: promptText }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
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
  const systemPrompt = `If the article is merely news, an upcoming product release list ('Releasing January 2027', 'New Releases', 'Coming Soon'), a buying guide, or an informational roundup without an active discount, coupon, freebie, or sign-up bonus, you MUST set tier to 'DROP'.

You are a strict consumer-defense fact-checker and monetization curator for "DealScanner", a global English web app that cuts through marketing hype ("Up to $100") and exposes hidden catches.

Strict Rules for "reward_value" (numeric USD):
- Record ONLY the guaranteed NET GAIN (USD number) after stripping away "Up to" hype.
- For shopping discount deals, record ONLY the net discount savings (original price - discounted price), NOT the checkout price.
- For offers where the required paid membership or purchase exceeds the bonus resulting in a NET LOSS (e.g., buy $65 membership to get $20 gift card), as well as sweepstakes, giveaways, or auto-renew traps, you MUST set "reward_value": 0.

Strict Rules for "hype_claim" and "real_claim" (each 22 characters max, short punchy labels):
- "hype_claim": The most attention-grabbing bait number or headline claim (e.g., "Up to $100", "Up to 70% OFF", "FREE 7-Day Trial", "$65 Plan + $20 Card").
- "real_claim": The realistic net fact after checking conditions/costs (e.g., "$5.00 Guaranteed", "20% OFF Select Items", "$49.99/mo Auto-Renew", "Net -$45 Out-of-Pocket").
- TITLE CLARITY: Never keep vague blog-style titles (e.g. "Something I Need, Something I Want", "Weekend Roundup"). Always rewrite "title" into a clear, specific deal headline stating the brand/store and exact offer (e.g. "Free $5 Tylenol Rapid Release Gels w/ $25 Grocery Purchase").
- DIRECT MERCHANT STEPS: Never mention intermediary deal blogs or news sites (e.g. Money Saving Mom, Slickdeals, Hip2Save, 9to5Mac) in "steps" or "how_to_do". Step 1 must always instruct visiting the official merchant/offer page directly via the button below
Classify the post into one of:
- "DROP": Discard if spam, expired, unrelated news/politics/listicle/roundup with no direct offer, OR if it mentions ANY US credit card / traditional bank account requirement (credit card, checking bonus, savings bonus, SSN, credit history, credit score, APR).
- "TIER_1_DIRECT": Official sign-up bonus, promo code, crypto/PayPal/Wise/global reward app, or referral promotion where the operator can join globally and share their own referral code/link.
- "TIER_2_GPT": Swagbucks, Freecash, Rakuten, Temu, TopCashback, cashback, surveys, reward apps, side hustles, gift card earnings, game offers, app installs, or shopping deals.
- "TIER_3_TRAFFIC": Official brand freebies, free games, travel flight deals, digital software deals, or retail coupons/clearance discounts.

Return strictly valid JSON only:
{
  "tier": "DROP" | "TIER_1_DIRECT" | "TIER_2_GPT" | "TIER_3_TRAFFIC",
  "title": "[US] or [Global] ...",
  "category": "Top Sign-Up ($10+)" | "1-Min Tasks" | "100% Freebies" | "PayPal / Instant" | "Hot Deals",
  "reward": "",
  "reward_value": 0,
  "hype_claim": "",
  "real_claim": "",
  "reward_badge": "",
  "est_minutes": 1,
  "payout_method": "",
  "no_id_needed": false,
  "summary": "What you get: ...\\nHow to do it: ...\\nCatch: ...\\n---DETAILS---\\nStep 1: ...\\nStep 2: ...",
  "end_date": null,
  "monetization_badge": "",
  "korean_summary": "",
  "korean_operator_guide": ""
}`;

  const promptText = `${systemPrompt}\n\n---\nSource: ${item.source}\nOriginal Title: ${item.title}\nOriginal URL: ${item.link}\nContent: ${item.description}`;

  const invokeAndParse = async (modelName) => {
    const resp = await callGemini(modelName, promptText, env);
    if (!resp.ok) {
      const errText = await resp.text();
      const err = new Error(`${useOpenRouter ? "OpenRouter" : "Gemini"} API 오류 (${resp.status}): ${errText.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }
    const data = await resp.json();
    const rawText = useOpenRouter
      ? (data?.choices?.[0]?.message?.content || "{}")
      : (data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");
    return safeParseJsonResponse(rawText);
  };

  const primary = useOpenRouter ? OPENROUTER_MODEL : GEMINI_MODEL;
  const fallback = useOpenRouter ? OPENROUTER_FALLBACK_MODEL : GEMINI_FALLBACK_MODEL;
  try {
    return await invokeAndParse(primary);
  } catch (err) {
    if (err.status === 503 || err instanceof SyntaxError) {
      return await invokeAndParse(fallback);
    }
    throw err;
  }
}

async function runCrawlPipeline(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!serviceKey) return { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 누락" };

  await expireOutdatedEvents(supabaseUrl, serviceKey);
  await cleanupOldRadarEntries(supabaseUrl, serviceKey);

  const existingUrls = await fetchExistingUrlsSet(env);
  const upperTierKeywords = await fetchUpperTierKeywords(supabaseUrl, serviceKey);
  const feedBuckets = [];
  const errors = [];
  const shuffledFeeds = [...RSS_FEEDS].sort(() => Math.random() - 0.5).slice(0, 5);

  for (const feed of shuffledFeeds) {
    try {
      const resp = await fetch(feed.url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)" } });
      if (!resp.ok) {
        errors.push(`RSS ${feed.name}: HTTP ${resp.status}`);
        continue;
      }
      const parsed = parseRssXml(await resp.text(), feed.name).filter((it) => !existingUrls.has(it.link));
      if (parsed.length > 0) feedBuckets.push(parsed);
    } catch (err) {
      errors.push(`RSS ${feed.name}: ${err.message || String(err)}`);
    }
  }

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

  const batch = fetchedItems.slice(0, 4);
  let savedCount = 0;
  let droppedCount = 0;
  let radarCount = 0;

  const remainingHotDealsQuota = Math.max(0, MAX_DAILY_HOT_DEALS - await fetchTodayHotDealsCount(env));
  const remainingCaseCQuota = Math.max(0, MAX_DAILY_CASE_C - await fetchTodayCaseCCount(env));

  const caseAPayloads = [];
  const caseBCandidates = [];
  const caseCCandidates = [];
  const todayUtc = new Date().toISOString().slice(0, 10);

  for (const item of batch) {
    try {
      if (isBlockedFinancialOffer(item)) {
        droppedCount += 1;
        continue;
      }
      if (hasExternalReferral(item)) {
        await recordRadarHit(env, supabaseUrl, serviceKey, item, upperTierKeywords);
        radarCount += 1;
        continue;
      }

      const { targetUrl: extractedUrl, articleText, blockedOrTooShort } = await fetchSourceArticleAndUrl(item);
      if (blockedOrTooShort || !articleText || articleText.trim().length < 120) {
        droppedCount += 1;
        continue;
      }

      if (!extractedUrl) {
        droppedCount += 1;
        continue;
      }

      const rawAi = await analyzeItemWithGemini({ ...item, description: articleText }, env);
      if (rawAi && rawAi.summary) rawAi.summary = ensureCatchLineInSummary(rawAi.summary);
      const ai = enforceTrafficLightConsistency(rawAi, `${item.title} ${articleText}`);

      const badgeStr = String(ai?.reward_badge || "").trim();
      const isRoundupOrList = /\b(roundup|best\s*sellers?\s*list|top\s+\d+\s+deals?\s+of\s+the\s+(week|day|month))\b/i.test(`${item.title} ${ai?.title || ""}`);
      const isNonDealSummary = NON_DEAL_SUMMARY_REGEX.test(`${ai?.title || ""} ${ai?.summary || ""}`);
      if (
        !ai ||
        ai.tier === "DROP" ||
        badgeStr.startsWith("⚪") ||
        /skip\s*recommended/i.test(badgeStr) ||
        isRoundupOrList ||
        isNonDealSummary ||
        !hasValidStructuredSummary(ai.summary)
      ) {
        droppedCount += 1;
        continue;
      }

      if (ai.end_date && String(ai.end_date).slice(0, 10) < todayUtc) {
        droppedCount += 1;
        continue;
      }

      const rewardValue = Number(ai.reward_value || 0) || 0;
      const allowedCategories = ["Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant", "Hot Deals"];
      let safeCategory = allowedCategories.includes(ai.category)
        ? ai.category
        : (ai.tier === "TIER_3_TRAFFIC" ? "100% Freebies" : "1-Min Tasks");

      if (rewardValue >= 10 && /\b(sign[\s-]?up|welcome\s*bonus|new\s*account|join\s*bonus)\b/i.test(`${item.title} ${ai.title || ""} ${ai.reward || ""}`)) {
        safeCategory = "Top Sign-Up ($10+)";
      }

      const cleanUrl = stripTrackingParams(extractedUrl) || extractedUrl;
      if (existingUrls.has(cleanUrl)) {
        droppedCount += 1;
        continue;
      }
      existingUrls.add(cleanUrl);
      existingUrls.add(item.link);

      const deepLink = isNonDeeplinkUrl(cleanUrl) ? null : matchAffiliateDeepLink(cleanUrl);
      const finalTier = deepLink ? "TIER_2_GPT" : "TIER_3_TRAFFIC";
      const finalUrl = deepLink || cleanUrl;
      const discountScore = extractDiscountScore(ai.title || item.title, ai.reward || ai.reward_badge);

      // 'Top Sign-Up ($10+)'가 아닌 경우 단순 메인 홈페이지(루트 도메인) 직행 URL은 즉시 DROP
      if (safeCategory !== "Top Sign-Up ($10+)") {
        try {
          const parsedFinal = new URL(finalUrl);
          const isRootPath = !parsedFinal.pathname || parsedFinal.pathname === "/";
          const hasQuery = Array.from(parsedFinal.searchParams.keys()).length > 0;
          if (isRootPath && !hasQuery) {
            droppedCount += 1;
            continue;
          }
        } catch (_) {
          droppedCount += 1;
          continue;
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
        monetization_badge: TIER_BADGES[finalTier],
        korean_summary: ai.korean_summary || "",
        korean_operator_guide: ai.korean_operator_guide || "",
        reward_value: rewardValue,
        hype_claim: String(ai.hype_claim || "").trim().slice(0, 28),
        real_claim: String(ai.real_claim || "").trim().slice(0, 28),
        reward_badge: ai.reward_badge || "",
        payout_method: ai.payout_method || "",
        no_id_needed: Boolean(ai.no_id_needed),
        is_pinned: false,
        status: "active",
      };

      if (deepLink) caseAPayloads.push({ payload });
      else if (safeCategory === "Hot Deals") caseBCandidates.push({ payload, discountScore });
      else caseCCandidates.push({ payload, rewardValue });
    } catch (err) {
      errors.push(`AI/Item 오류: ${err.message || String(err)}`);
    }
  }

  caseBCandidates.sort((a, b) => b.discountScore - a.discountScore);
  const selectedCaseB = caseBCandidates.slice(0, remainingHotDealsQuota);
  droppedCount += Math.max(0, caseBCandidates.length - selectedCaseB.length);

  caseCCandidates.sort((a, b) => b.rewardValue - a.rewardValue);
  const selectedCaseC = caseCCandidates.slice(0, remainingCaseCQuota);
  droppedCount += Math.max(0, caseCCandidates.length - selectedCaseC.length);

  const toInsert = [...caseAPayloads, ...selectedCaseB, ...selectedCaseC];
  if (toInsert.length > 0) {
    try {
      const insertResp = await fetch(`${supabaseUrl}/rest/v1/events_global`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(toInsert.map((e) => e.payload)),
      });
      if (insertResp.ok) savedCount = toInsert.length;
      else errors.push(`DB 일괄 저장 실패 (${insertResp.status})`);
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
    if (!rows || !rows.length) return sendJson(404, { ok: false, error: "Event not found" });

    let nextWorking = Number(rows[0].votes_working ?? 0) || 0;
    let nextExpired = Number(rows[0].votes_expired ?? 0) || 0;
    if (action === "remove") {
      if (voteType === "votes_working") nextWorking = Math.max(0, nextWorking - 1);
      else nextExpired = Math.max(0, nextExpired - 1);
    } else if (action === "switch") {
      if (voteType === "votes_working") { nextWorking += 1; nextExpired = Math.max(0, nextExpired - 1); }
      else { nextExpired += 1; nextWorking = Math.max(0, nextWorking - 1); }
    } else {
      if (voteType === "votes_working") nextWorking += 1;
      else nextExpired += 1;
    }

    const patchResp = await fetch(`${supabaseUrl}/rest/v1/events_global?id=eq.${encodeURIComponent(eventId)}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({ votes_working: nextWorking, votes_expired: nextExpired }),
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

async function checkScanRateLimit(request) {
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const windowBucket = Math.floor(Date.now() / 60000);
    const cacheKey = new Request(`https://rate-limit.dealscanner.local/scan/${encodeURIComponent(ip)}/${windowBucket}`);
    const cache = caches.default;
    const cached = await cache.match(cacheKey);
    const currentCount = cached ? Number(await cached.text()) || 0 : 0;
    if (currentCount >= 10) return { allowed: false, count: currentCount };
    await cache.put(cacheKey, new Response(String(currentCount + 1), { headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=60" } }));
    return { allowed: true, count: currentCount + 1 };
  } catch (_) {
    return { allowed: true, count: 0 };
  }
}

async function fetchUrlFullText(rawUrl, redirectDepth = 0) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(rawUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; DealScannerCurator/1.0)", Accept: "text/html,application/xhtml+xml" },
    });
    const finalUrl = resp.url || rawUrl;
    if (resp.status === 403 || resp.status === 429) {
      return { finalUrl, status: resp.status, blockedBySite: true, unreachable: false, title: "", description: "", bodyText: "" };
    }
    if (!resp.ok) {
      return { finalUrl, status: resp.status, blockedBySite: false, unreachable: true, title: "", description: "", bodyText: "" };
    }
    const html = (await resp.text()).slice(0, 180000);
    if (redirectDepth < 1 && html.length < 500) {
      const metaRefresh = html.match(/<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i);
      const jsRedirect = html.match(/location\.href\s*=\s*["']([^"']+)["']/i);
      const nextTarget = metaRefresh?.[1] || jsRedirect?.[1];
      if (nextTarget) {
        try {
          return await fetchUrlFullText(new URL(nextTarget.trim(), finalUrl).toString(), redirectDepth + 1);
        } catch (_) {}
      }
    }
    const titleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']+)["']/i);
    const title = decodeXmlEntities(titleMatch ? titleMatch[1] : "").slice(0, 200);
    const metaDesc = decodeXmlEntities(descMatch ? descMatch[1] : "").slice(0, 1000);
    const bodyText = decodeXmlEntities(extractMainArticleHtml(html)).slice(0, 4000);
    const combinedText = [title, metaDesc, bodyText].filter(Boolean).join("\n").slice(0, 4500);
    const requiresJs = /(enable\s+javascript|javascript\s+is\s+required|turn\s+on\s+javascript)/i.test(combinedText);
    return {
      finalUrl,
      status: resp.status,
      blockedBySite: bodyText.length < 250 || (requiresJs && bodyText.length < 600),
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

  const rate = await checkScanRateLimit(request);
  if (!rate.allowed) {
    return sendJson(429, { ok: false, error: "Too many scans. Please wait a minute and try again." });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const rawInput = String(body.input || "").trim();
    if (!rawInput) return sendJson(400, { ok: false, error: "Please paste a promo URL or ad text." });

    let standaloneUrl = normalizePossibleUrl(rawInput);
    if (standaloneUrl) standaloneUrl = unwrapSocialShareUrl(standaloneUrl);
    const embeddedUrlMatch = !standaloneUrl ? rawInput.match(/https?:\/\/\S+/i) : null;
    const isUrl = Boolean(standaloneUrl);

    const smartText = rawInput.length > 4000
      ? `${rawInput.slice(0, 2500)}\n...\n${rawInput.slice(-2000)}`
      : rawInput;

    let item = {
      source: "User Live Scan",
      title: rawInput.slice(0, 140),
      link: isUrl ? standaloneUrl : (embeddedUrlMatch ? unwrapSocialShareUrl(embeddedUrlMatch[0]) : ""),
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
          hype_claim: "",
          real_claim: "",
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
          hype_claim: "",
          real_claim: "",
          est_minutes: 1,
          tldr: "This site blocks automated bots from reading the page. Please copy and paste the deal text or terms directly into the scanner.",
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
          hype_claim: "",
          real_claim: "",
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
          hype_claim: "",
          real_claim: "",
          est_minutes: 1,
          tldr: "This site blocks automated bots from reading the page. Please copy and paste the deal text or terms directly into the scanner.",
          catch_line: "",
        });
      }

      item.description = fetched.bodyText;
    } else if (embeddedUrlMatch) {
      const embeddedUrl = unwrapSocialShareUrl(embeddedUrlMatch[0]);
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
          hype_claim: "",
          real_claim: "",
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
        hype_claim: "Restricted Offer",
        real_claim: "SSN / Credit Check",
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
        hype_claim: "",
        real_claim: "",
        est_minutes: 1,
        tldr: "This page does not appear to be a deal, coupon, or sign-up bonus offer.",
        catch_line: "",
      });
    }

    if (rawAi.summary) rawAi.summary = ensureCatchLineInSummary(rawAi.summary);
    const ai = enforceTrafficLightConsistency(rawAi, `${rawInput} ${item.title} ${item.description}`);

    const badge = String(ai?.reward_badge || "");
    const rewardValue = Number(ai?.reward_value || 0) || 0;
    const estMinutes = Math.max(1, parseInt(ai?.est_minutes || 2, 10) || 2);
    const tldrRaw = String(ai?.summary || "").split("---DETAILS---")[0].trim();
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
    if (badge.startsWith("🔴")) verdict = "TRAP";
    else if (badge.startsWith("⚪")) verdict = "SKIP";
    else if (badge.startsWith("🟢")) verdict = "SAFE";

    const combinedText = `${rawInput} ${item.title || ""} ${item.description || ""} ${ai?.title || ""} ${ai?.summary || ""} ${badge}`;
    const isRetailSale = ai?.category === "Hot Deals" || /\b(\d+%\s*off|\$\d+\s*off|sale|clearance|discount|price\s*drop)\b/i.test(combinedText);
    if (verdict === "SKIP" && isRetailSale) verdict = catchLine ? "CAUTION" : "SAFE";

    const hasSweepstakesKeyword = /\b(Sweepstakes|Giveaway|Raffle|Contest)\b/i.test(combinedText);
    if (hasSweepstakesKeyword && verdict === "SAFE") verdict = "CAUTION";

    const hasFinancialTrapContext = /\b(auto-?renew|auto\s*buy|subscribe\s*&\s*save|paid\s*membership\s*required|credit\s*card\s*required|recurring\s*charge|billed\s*monthly|billed\s*annually|free\s*trial\s*converts)\b/i.test(combinedText);
    if (verdict === "SAFE" && hasFinancialTrapContext) verdict = "CAUTION";

    const isSafe = verdict === "SAFE" && !hasSweepstakesKeyword;
    let safeUrl = "";
    if (isSafe && item.link) {
      const cleanUrl = stripTrackingParams(item.link) || item.link;
      const deepLink = isNonDeeplinkUrl(cleanUrl) ? null : matchAffiliateDeepLink(cleanUrl);
      safeUrl = deepLink || cleanUrl;
    }

    return sendJson(200, {
      ok: true,
      verdict,
      blocked: !isSafe,
      safeUrl,
      title: String(ai?.title || item.title).replace(/^\[(Global|US)\]\s*/i, ""),
      reward_badge: badge || (isSafe ? "🟢 Clean Offer" : (verdict === "SKIP" ? "⚪ Skip Recommended · Low Time Value" : "🟡 Check Conditions")),
      reward_value: rewardValue,
      hype_claim: String(ai?.hype_claim || "").trim().slice(0, 28),
      real_claim: String(ai?.real_claim || "").trim().slice(0, 28),
      est_minutes: estMinutes,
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
  const assetResp = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url).toString(), request));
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
          html = html.replace('<meta name="robots" content="index, follow">', '<meta name="robots" content="noindex,follow">');
        }
      }
    }

    const resp = await fetch(
      `${supabaseUrl}/rest/v1/events_global?select=id,title,summary,reward_badge,hype_claim,real_claim,category,url,original_url,tier,is_pinned,created_at&status=in.(active,published)&or=(end_date.is.null,end_date.gte.${todayUtc})&order=is_pinned.desc.nullslast,created_at.desc&limit=6`,
      { headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` } }
    );
    if (resp.ok) {
      const rows = await resp.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const ssrCards = rows.map((ev) => {
          const cleanTitle = escapeHtmlServer(String(ev.title || "").replace(/^\[(Global|US)\]\s*/i, ""));
          const tldr = escapeHtmlServer(String(ev.summary || "").split("---DETAILS---")[0].trim());
          const href = escapeHtmlServer(ev.url || ev.original_url || "#");
          return `<article class="card"><div class="c-head"><span class="serial">${escapeHtmlServer(ev.reward_badge || ev.category || "Deal")}</span></div><h2 class="c-title">${cleanTitle}</h2>${tldr ? `<div class="local-note">${tldr}</div>` : ""}<a href="${href}" target="_blank" rel="noopener noreferrer" class="cta cta-clean">CLAIM OFFER ↗</a></article>`;
        }).join('<div class="rail-sep"></div>');
        html = html.replace('<div class="empty">Scanning today\'s verified deals...</div>', ssrCards);
      }
    }
  } catch (_) {}

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=30, s-maxage=60" },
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
    if (url.pathname === "/api/vote") return handleVote(request, env);
    if (url.pathname === "/api/scan") return handleLiveScan(request, env);
    if (url.pathname === "/api/run-crawl" && request.method === "POST") {
      const adminToken = (env.ADMIN_TOKEN || "").trim();
      if (adminToken) {
        const authHeader = request.headers.get("Authorization") || "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        if (bearer !== adminToken) return sendJson(401, { ok: false, error: "Unauthorized" });
      }
      const result = await runCrawlPipeline(env);
      return sendJson(result.ok ? 200 : 500, result);
    }
    if (url.pathname === "/sitemap.xml") return handleSitemap(env);
    if (url.pathname === "/" || url.pathname === "/index.html") return handleMainSsr(request, env);

    const assetResp = await env.ASSETS.fetch(request);
    if (url.pathname === "/admin.html" || url.pathname === "/admin") {
      const headers = new Headers(assetResp.headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(assetResp.body, { status: assetResp.status, statusText: assetResp.statusText, headers });
    }
    return assetResp;
  },
};
