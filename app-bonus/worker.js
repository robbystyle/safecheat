/**
 * Global Beermoney / Freebies Curation Worker
 * - SSR for index.html (Fast LCP + SEO)
 * - Scheduled Cron: 6 RSS Feeds (Reddit UA bypass + dedupe + slice(0, 15))
 * - AI Filter & Summary: gemini-3.5-flash-lite (JSON mode)
 * - Crowd Vote API: POST /api/vote
 */

const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_Mk7cEHmeyPsTmhhYitHs_Q_LPexoRKz";
const DEFAULT_WEBAPP_BASE_URL = "https://bonus.tapifykit.com";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const REDDIT_USER_AGENT = "CloudflareWorker:BeermoneyCurator:v1.0";

const RSS_FEEDS = [
  { name: "r/beermoney", url: "https://www.reddit.com/r/beermoney/new/.rss", isReddit: true },
  { name: "r/SignUpsForPay", url: "https://www.reddit.com/r/SignUpsForPay/new/.rss", isReddit: true },
  { name: "r/freebies", url: "https://www.reddit.com/r/freebies/new/.rss", isReddit: true },
  { name: "Slickdeals", url: "https://slickdeals.net/newsearch.php?mode=frontpage&searcharea=deals&searchin=first&rss=1", isReddit: false },
  { name: "Doctor of Credit", url: "https://www.doctorofcredit.com/feed/", isReddit: false },
  { name: "DealNews Freebies", url: "https://www.dealnews.com/c142/Freebies/?rss=1", isReddit: false },
  // TIER_1 / TIER_2 보강용 RSS (차단 없는 앱테크·보상·무료/캐시백 소스)
  { name: "Swagbucks Blog", url: "https://www.swagbucks.com/blog/feed/", isReddit: false },
  { name: "The Penny Hoarder", url: "https://www.thepennyhoarder.com/feed/", isReddit: false },
  { name: "Hustler Money Blog", url: "https://hustlermoneyblog.com/feed/", isReddit: false },
  { name: "Money Saving Mom", url: "https://moneysavingmom.com/feed/", isReddit: false },
  { name: "Freebie Shark", url: "https://www.freebieshark.com/feed", isReddit: false },
];

const TIER_BADGES = {
  TIER_1_DIRECT: "🟢 수익 가능 (직접 코드 발급)",
  TIER_2_GPT: "🟡 수익 가능 (기존 링크 재사용)",
  TIER_3_TRAFFIC: "⚪ 수익 없음 (트래픽·애드센스용)",
};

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

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRssXml(xmlText, sourceName) {
  const items = [];
  const itemRegex = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let match;

  while ((match = itemRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = decodeXmlEntities(titleMatch ? titleMatch[1] : "");

    let link = "";
    const atomLinkMatch = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    const rssLinkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    if (atomLinkMatch && atomLinkMatch[1]) {
      link = atomLinkMatch[1].trim();
    } else if (rssLinkMatch && rssLinkMatch[1]) {
      link = decodeXmlEntities(rssLinkMatch[1]).trim();
    }

    const descMatch = block.match(/<(?:description|content|summary)[^>]*>([\s\S]*?)<\/(?:description|content|summary)>/i);
    const description = decodeXmlEntities(descMatch ? descMatch[1] : "").slice(0, 1500);

    if (title && link) {
      items.push({ source: sourceName, title, link, description });
    }
  }
  return items;
}

async function fetchExistingUrlsSet(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const apiKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();

  const endpoint = `${supabaseUrl}/rest/v1/events_global?select=original_url,url&order=created_at.desc&limit=1000`;
  const resp = await fetch(endpoint, {
    headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}` },
  });

  const urlSet = new Set();
  if (!resp.ok) return urlSet;

  const rows = await resp.json();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.original_url) urlSet.add(String(row.original_url).trim());
    if (row.url) urlSet.add(String(row.url).trim());
  }
  return urlSet;
}

async function analyzeItemWithGemini(item, env) {
  const apiKey = (env.GEMINI_API_KEY || "").trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY 환경변수가 없습니다.");

  const systemPrompt = `You are a monetization curator for a South Korean resident operator (NO US SSN, NO US ID, NO US bank account, NO US phone number, NO US mailing address) running a global English Beermoney / Reward App / Freebies web app.

Classify the post strictly into one of:
- "DROP": Discard immediately if:
  * Paid/financial referral app requiring US SSN, US ID, US bank (ACH), US (+1) phone, or blocked on Korean IP/App Store (e.g., SoFi, Chime, Cash App, Venmo, Fetch, Ibotta).
  * Withdrawals require US W-9 only (no W-8BEN), US paper checks, or physical US store gift cards only.
  * P2P manual payout posts from r/SignUpsForPay.
  * Ends tonight, max 3-5 referrals, expired, or excessive upfront spend.
- "TIER_1_DIRECT": Global or US+Global official promotion where a South Korean resident can sign up with just email/IP/web and get their own referral code/link (PayPal, Crypto, Wise payout).
- "TIER_2_GPT": Mobile game level offers, surveys, app installs, or shopping cashback missions that can reuse the operator's existing referral links (Temu, Freecash, Swagbucks, Rakuten, TopCashback). Be generous to keep daily volume high!
- "TIER_3_TRAFFIC": 100% official brand freebies, free games (Steam/Epic), official coupons/discounts needing NO referral code. Be generous for US ad traffic!

Rules for fields (if NOT DROP):
- Remove the original author's personal referral code/links completely.
- title: Natural English starting with "[Global]" or "[US]".
- category: One of "Top Sign-Up ($10+)", "1-Min Tasks", "100% Freebies", "PayPal / Instant".
- reward: Short English reward headline (e.g. "$10 Sign-Up Bonus" or "Free Game").
- reward_value: Numeric USD estimate (e.g. 10.00, 0 if unknown/freebie).
- reward_badge: Short badge text (e.g. "+$10.00 · 3 mins" or "FREE · 1 min").
- payout_method: Short text (e.g. "PayPal ($1 Min)", "Crypto", "Freebie / No Payout").
- no_id_needed: boolean.
- summary: EXACTLY divided by "\\n---DETAILS---\\n":
  * Above ---DETAILS---: 3 concise lines:
    What you get: ...
    How to do it: ...
    Catch: ...
  * Below ---DETAILS---: Step 1 to Step 4 short checklist for beginners.
- end_date: YYYY-MM-DD in EST/UTC if known, else null.
- monetization_badge: Exact Korean string:
  * TIER_1_DIRECT -> "🟢 수익 가능 (직접 코드 발급)"
  * TIER_2_GPT -> "🟡 수익 가능 (기존 링크 재사용)"
  * TIER_3_TRAFFIC -> "⚪ 수익 없음 (트래픽·애드센스용)"
- korean_summary: 2 lines in Korean explaining what app/event it is, reward amount, and key condition.
- korean_operator_guide: 1-2 lines in Korean telling the operator which referral link/code to attach (e.g. "프리캐쉬 기존 링크를 붙여넣으세요" or "공식 원문 링크를 유지하세요").

Return strictly valid JSON:
{
  "tier": "DROP" | "TIER_1_DIRECT" | "TIER_2_GPT" | "TIER_3_TRAFFIC",
  "title": "",
  "category": "",
  "reward": "",
  "reward_value": 0,
  "reward_badge": "",
  "payout_method": "",
  "no_id_needed": false,
  "summary": "",
  "end_date": null,
  "monetization_badge": "",
  "korean_summary": "",
  "korean_operator_guide": ""
}`;

  const userContent = `Source: ${item.source}\nOriginal Title: ${item.title}\nOriginal URL: ${item.link}\nContent: ${item.description}`;
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const resp = await fetch(geminiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\n---\n${userContent}` }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini API 오류 [모델:${GEMINI_MODEL}] (${resp.status}): ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  return JSON.parse(rawText);
}

async function runCrawlPipeline(env) {
  const supabaseUrl = (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/$/, "");
  const serviceKey = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!serviceKey) {
    return { ok: false, error: "SUPABASE_SERVICE_ROLE_KEY 누락" };
  }

  const existingUrls = await fetchExistingUrlsSet(env);
  const feedBuckets = [];
  const errors = [];

  for (const feed of RSS_FEEDS) {
    try {
      const headers = feed.isReddit
        ? { "User-Agent": REDDIT_USER_AGENT, Accept: "application/rss+xml, application/xml, text/xml" }
        : { "User-Agent": "Mozilla/5.0 (compatible; GlobalBeermoneyCurator/1.0)" };

      const resp = await fetch(feed.url, { headers });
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

  for (const item of batch) {
    try {
      const ai = await analyzeItemWithGemini(item, env);
      if (!ai || ai.tier === "DROP") {
        droppedCount += 1;
        continue;
      }

      const payload = {
        category: ai.category || (ai.tier === "TIER_1_DIRECT" ? "Top Sign-Up ($10+)" : "1-Min Tasks"),
        title: ai.title || `[US] ${item.title}`,
        reward: ai.reward || ai.reward_badge || "Bonus",
        summary: ai.summary || "",
        referral_code: null,
        end_date: ai.end_date || null,
        url: ai.tier === "TIER_3_TRAFFIC" ? item.link : "",
        original_url: item.link,
        tier: ai.tier,
        monetization_badge: ai.monetization_badge || TIER_BADGES[ai.tier] || TIER_BADGES.TIER_2_GPT,
        korean_summary: ai.korean_summary || "",
        korean_operator_guide: ai.korean_operator_guide || "",
        reward_value: Number(ai.reward_value || 0) || 0,
        reward_badge: ai.reward_badge || "",
        payout_method: ai.payout_method || "",
        no_id_needed: Boolean(ai.no_id_needed),
        // TIER_3(트래픽용)는 원문 링크 그대로 자동 게시, TIER_1/2만 관리자 검수 대기(pending)
        status: ai.tier === "TIER_3_TRAFFIC" ? "active" : "pending",
      };

      const insertResp = await fetch(`${supabaseUrl}/rest/v1/events_global`, {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(payload),
      });

      if (insertResp.ok) {
        savedCount += 1;
        existingUrls.add(item.link);
      } else {
        const errBody = await insertResp.text();
        console.error("Supabase insert failed:", insertResp.status, errBody);
        errors.push(`DB 저장 실패 (${insertResp.status}): ${errBody.slice(0, 220)}`);
      }
    } catch (err) {
      console.error("Item pipeline error:", err.message || String(err));
      errors.push(`AI/Item 오류: ${err.message || String(err)}`);
    }
  }

  return {
    ok: true,
    model: GEMINI_MODEL,
    candidates: fetchedItems.length,
    processed: batch.length,
    saved: savedCount,
    dropped: droppedCount,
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

    const nextCount = Number(rows[0][voteType] || 0) + 1;
    const patchResp = await fetch(`${supabaseUrl}/rest/v1/events_global?id=eq.${encodeURIComponent(eventId)}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({ [voteType]: nextCount }),
    });

    if (!patchResp.ok) return sendJson(502, { ok: false, error: "Failed to update vote" });
    const updated = await patchResp.json();
    return sendJson(200, {
      ok: true,
      votes_working: updated?.[0]?.votes_working || 0,
      votes_expired: updated?.[0]?.votes_expired || 0,
    });
  } catch (err) {
    return sendJson(500, { ok: false, error: err.message || String(err) });
  }
}

async function handleMainSsr(request, env) {
  const assetReq = new Request(new URL("/index.html", request.url).toString(), request);
  const assetResp = await env.ASSETS.fetch(assetReq);
  const html = await assetResp.text();

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=30, s-maxage=60",
    },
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

    if (url.pathname === "/api/run-crawl" && request.method === "POST") {
      const result = await runCrawlPipeline(env);
      return sendJson(result.ok ? 200 : 500, result);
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
