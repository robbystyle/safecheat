const OFFICIAL_PLATFORMS = [
  { name: "네이버 / 네이버페이 (Naver)", domains: ["naver.com"] },
  { name: "번개장터 (번개페이)", domains: ["bunjang.co.kr"] },
  { name: "당근 (당근페이)", domains: ["daangn.com"] },
  { name: "중고나라 (안전결제)", domains: ["joongna.com"] },
  { name: "크몽 (Kmong)", domains: ["kmong.com"] },
  { name: "카카오페이 (KakaoPay)", domains: ["kakaopay.com"] },
  { name: "토스 / 토스페이먼츠 (Toss)", domains: ["toss.im", "tosspayments.com"] }
];

const SUSPICIOUS_KEYWORDS = ["naver", "pay", "safe", "bunjang", "daangn", "joongna", "escrow", "cert", "secure", "toss"];
const CANONICAL_ORIGIN = "https://tapifykit.com";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. 기존 *.workers.dev 무료 도메인 -> https://tapifykit.com 301 리다이렉트
    if (url.hostname.toLowerCase().endsWith(".workers.dev")) {
      return Response.redirect(`${CANONICAL_ORIGIN}${url.pathname}${url.search}`, 301);
    }

    if (url.pathname === "/sw.js") {
      return new Response("self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', () => self.clients.claim());", {
        headers: { "Content-Type": "application/javascript;charset=UTF-8", "Cache-Control": "no-cache" }
      });
    }

    if (url.pathname === "/favicon.ico") {
      return new Response(createShieldPng(192), {
        headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" }
      });
    }

    if (url.pathname === "/icon-192.png") {
      return new Response(createShieldPng(192), {
        headers: { "Content-Type": "image/png", "Cache-Control": "no-cache" }
      });
    }

    if (url.pathname === "/icon-512.png" || url.pathname === "/icon.png") {
      return new Response(createShieldPng(512), {
        headers: { "Content-Type": "image/png", "Cache-Control": "no-cache" }
      });
    }

    if (url.pathname === "/manifest.json") {
      const manifest = {
        name: "안전결제 가짜 링크 판독기",
        short_name: "사기링크판독",
        start_url: "/",
        display: "standalone",
        background_color: "#f8fafc",
        theme_color: "#2563eb",
        icons: [
          { src: "/icon-192.png?v=2", sizes: "192x192", type: "image/png" },
          { src: "/icon-512.png?v=2", sizes: "512x512", type: "image/png" }
        ]
      };
      return new Response(JSON.stringify(manifest), {
        headers: { "Content-Type": "application/manifest+json;charset=UTF-8", "Cache-Control": "no-cache" }
      });
    }

    // 2. /robots.txt 표준 응답
    if (url.pathname === "/robots.txt") {
      const robotsTxt = [
        "User-agent: *",
        "Allow: /",
        "",
        `Sitemap: ${CANONICAL_ORIGIN}/sitemap.xml`
      ].join("\n");
      return new Response(robotsTxt, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=86400"
        }
      });
    }

    if (url.pathname === "/sitemap.xml") {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${CANONICAL_ORIGIN}</loc>
    <lastmod>2026-12-19</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`;
      return new Response(xml, {
        headers: { "Content-Type": "application/xml; charset=utf-8" }
      });
    }

    // 3. 구글 애드센스 /ads.txt 응답 추가
    if (url.pathname === "/ads.txt") {
      return new Response("google.com, pub-7077121241145427, DIRECT, f08c47fec0942fa0", {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=86400"
        }
      });
    }

    if (url.pathname === "/api/check" && request.method === "POST") {
      try {
        const { targetUrl } = await request.json();
        return new Response(JSON.stringify(await analyzeUrl(targetUrl)), {
          headers: { "Content-Type": "application/json;charset=UTF-8" }
        });
      } catch {
        return new Response(JSON.stringify({ status: "error", message: "올바른 URL 형식이 아닙니다." }), {
          status: 400, headers: { "Content-Type": "application/json;charset=UTF-8" }
        });
      }
    }

    // env.ASSETS가 없는 환경에서 TypeError 방지
    if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
};


    

async function checkDomainExistsDns(hostname) {
  try {
    const dnsUrl = "https://cloudflare-dns.com" + "/dns-query?name=" + encodeURIComponent(hostname) + "&type=A";
    const dnsRes = await fetch(dnsUrl, {
      headers: { "Accept": "application/dns-json" }
    });
    if (dnsRes.ok) {
      const data = await dnsRes.json();
      return data.Status === 0 && Array.isArray(data.Answer) && data.Answer.length > 0;
    }
  } catch {}
  return false;
}

async function analyzeUrl(rawUrl) {
  let formattedUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(formattedUrl)) formattedUrl = "https://" + formattedUrl;

  const initialUrlObj = new URL(formattedUrl);
  let finalUrl = formattedUrl, isRedirected = false, isReachable = false, isBlockedByFirewall = false;

  try {
    const res = await fetch(formattedUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    });
    const isWorkersDomain = initialUrlObj.hostname.toLowerCase().endsWith(".workers.dev");
    if ((res.url && res.status !== 404 && res.status !== 410 && res.status < 500) || isWorkersDomain) {
      isReachable = true;
      finalUrl = res.url || formattedUrl;
      const resUrlObj = new URL(finalUrl);

      const initHost = initialUrlObj.hostname.toLowerCase().replace(/^www\./, "");
      const finalHost = resUrlObj.hostname.toLowerCase().replace(/^www\./, "");

      if (initHost !== finalHost) {
        isRedirected = true;
      }
    }
  } catch {
    const initHostLower = initialUrlObj.hostname.toLowerCase();
    if (initHostLower.endsWith(".workers.dev") || await checkDomainExistsDns(initHostLower)) {
      isReachable = true;
      isBlockedByFirewall = true;
    } else {
      isReachable = false;
    }
  }

  const finalUrlObj = new URL(finalUrl);
  const hostname = finalUrlObj.hostname.toLowerCase();
  const rootDomain = extractRootDomain(hostname);
  const isHttps = finalUrlObj.protocol === "https:";
  const checkedAt = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false });

  let matchedPlatform = null;
  for (const p of OFFICIAL_PLATFORMS) {
    if (p.domains.some(d => hostname === d || hostname.endsWith("." + d))) { matchedPlatform = p.name; break; }
  }

  const FREE_HOSTING_DOMAINS = ["workers.dev", "pages.dev", "netlify.app", "vercel.app", "github.io", "blogspot.com", "tistory.com"];
  const isFreeHosting = FREE_HOSTING_DOMAINS.includes(rootDomain);

  let createdDate = null, daysOld = null, isNewlyCreated = false;
  if (isReachable && !isFreeHosting) {
    const rdapHeaders = {
      "User-Agent": "SafeLinkChecker/1.0",
      "Accept": "application/rdap+json, application/json"
    };
    const rdapUrls = [];
    if (rootDomain.endsWith(".com")) rdapUrls.push("https://verisign.com" + "/com/v1/domain/" + rootDomain);
    else if (rootDomain.endsWith(".net")) rdapUrls.push("https://verisign.com" + "/net/v1/domain/" + rootDomain);
    rdapUrls.push("https://rdap.org" + "/domain/" + rootDomain);

    for (const rUrl of rdapUrls) {
      try {
        const rdapRes = await fetch(rUrl, { headers: rdapHeaders, redirect: "follow" });
        if (rdapRes.ok) {
          const rdapData = await rdapRes.json();
          const regEvent = rdapData.events?.find(ev => ev.eventAction === "registration");
          if (regEvent?.eventDate) {
            createdDate = regEvent.eventDate.split("T")[0];
            daysOld = Math.floor((Date.now() - new Date(regEvent.eventDate).getTime()) / 86400000);
            if (daysOld <= 30) isNewlyCreated = true;
            break;
          }
        }
      } catch {}
    }
  }

  if (matchedPlatform && isReachable) {
    return {
      status: "safe", platformName: matchedPlatform, finalUrl, hostname, rootDomain,
      isHttps, isRedirected: false, isReachable, createdDate, daysOld, checkedAt,
      reasons: [
        `확인된 공식 도메인(${hostname})과 정확히 일치합니다.`,
        isHttps ? "보안 인증서(HTTPS)가 정상 적용되어 있습니다." : "주의: HTTPS 보안 연결이 아닙니다.",
        "공식 도메인이 맞더라도 블로그·게시글·폼 화면에서 별도의 계좌이체를 요구하거나 앱 채팅창 밖에서 받은 링크라면 사기일 수 있으니 주의하세요."
      ]
    };
  }
  const hasBrandKeyword = SUSPICIOUS_KEYWORDS.some(kw => hostname.includes(kw));
  const reasons = [];
  if (!isReachable) reasons.push(`실제로 존재하지 않거나 404 오류가 발생하는 잘못된 주소(${hostname})입니다.`);
  else if (isBlockedByFirewall) reasons.push(`도메인은 실제로 존재하지만, 해당 사이트의 보안 방화벽(또는 해외 IP 차단)으로 인해 상세 리다이렉트 확인이 제한되었습니다.`);
  if (hasBrandKeyword) reasons.push(`공식 사이트가 아님에도 주소(${hostname})에 안전결제/플랫폼 관련 사칭 키워드가 포함되어 있습니다.`);
  if (isNewlyCreated) reasons.push(`도메인 개설일(${createdDate})이 ${daysOld}일밖에 되지 않아, 사기 목적으로 급조된 사이트일 가능성이 매우 높습니다.`);
  else if (createdDate) reasons.push(`도메인 최초 등록일: ${createdDate} (${daysOld}일 경과)`);
  if (isRedirected) reasons.push(`단축 URL 또는 우회 경로를 통해 실제 주소(${hostname})로 이동합니다.`);
  if (isReachable && !isHttps) reasons.push("보안 인증서(HTTPS)가 없는 취약한 주소입니다.");

  if (hasBrandKeyword || isNewlyCreated) {
    return { status: "danger", finalUrl, hostname, rootDomain, isHttps, isRedirected, isReachable, createdDate, daysOld, checkedAt, reasons };
  }
  reasons.unshift("공식 안전결제 사이트가 아닙니다. 거래 상대방에게 '안전결제 링크'로 받으셨다면 '위험' 단계와 동일한 100% 사기 사이트이니 절대 입금하지 마세요.");
  return { status: "warning", finalUrl, hostname, rootDomain, isHttps, isRedirected, isReachable, createdDate, daysOld, checkedAt, reasons };
}
function extractRootDomain(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  const second = parts[parts.length - 2];
  if (["co", "or", "ne", "go", "ac", "re"].includes(second) && parts.length >= 3) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}

function distSeg(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function createShieldPng(size) {
  const row = 1 + size * 3, raw = new Uint8Array(row * size);
  for (let y = 0; y < size; y++) {
    raw[y * row] = 0;
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const ax = Math.abs(nx - 0.5);
      let inShield = false;
      if (ny >= 0.18 && ny <= 0.52) {
        const topW = 0.25 * (1 - Math.max(0, (0.27 - ny) / 0.09) * 0.18);
        inShield = ax <= topW;
      } else if (ny > 0.52 && ny <= 0.84) {
        const p = (ny - 0.52) / 0.32;
        inShield = ax <= 0.25 * (1 - p * p);
      }
      const inCheck = distSeg(nx, ny, 0.39, 0.50, 0.47, 0.58) <= 0.032 || distSeg(nx, ny, 0.47, 0.58, 0.62, 0.42) <= 0.032;
      const isWhite = inShield && !inCheck;
      const i = y * row + 1 + x * 3;
      raw[i] = isWhite ? 255 : 37;
      raw[i + 1] = isWhite ? 255 : 99;
      raw[i + 2] = isWhite ? 255 : 235;
    }
  }
  const def = new Uint8Array(2 + raw.length + 4 + 5 * Math.ceil(raw.length / 65535));
  let p = 0; def[p++] = 0x78; def[p++] = 0x01;
  for (let off = 0; off < raw.length; off += 65535) {
    const len = Math.min(65535, raw.length - off);
    def[p++] = off + len >= raw.length ? 1 : 0;
    def[p++] = len & 0xff; def[p++] = (len >> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    def[p++] = nlen & 0xff; def[p++] = (nlen >> 8) & 0xff;
    def.set(raw.subarray(off, off + len), p); p += len;
  }
  let s1 = 1, s2 = 0;
  for (let i = 0; i < raw.length; i++) { s1 = (s1 + raw[i]) % 65521; s2 = (s2 + s1) % 65521; }
  const adl = ((s2 << 16) | s1) >>> 0;
  def[p++] = (adl >> 24) & 0xff; def[p++] = (adl >> 16) & 0xff; def[p++] = (adl >> 8) & 0xff; def[p++] = adl & 0xff;
  const zd = def.subarray(0, p), tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); tbl[n] = c; }
  const chk = (t, d) => {
    const o = new Uint8Array(12 + d.length), dv = new DataView(o.buffer);
    dv.setUint32(0, d.length); for (let i = 0; i < 4; i++) o[4 + i] = t.charCodeAt(i); o.set(d, 8);
    let c = 0xffffffff; for (let i = 4; i < 8 + d.length; i++) c = tbl[(c ^ o[i]) & 0xff] ^ (c >>> 8);
    dv.setUint32(8 + d.length, (c ^ 0xffffffff) >>> 0); return o;
  };
  const ih = new Uint8Array(13), idv = new DataView(ih.buffer);
  idv.setUint32(0, size); idv.setUint32(4, size); ih[8] = 8; ih[9] = 2;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = chk("IHDR", ih), c2 = chk("IDAT", zd), c3 = chk("IEND", new Uint8Array(0));
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  png.set(sig, 0); png.set(c1, sig.length); png.set(c2, sig.length + c1.length); png.set(c3, sig.length + c1.length + c2.length);
  return png;
}
