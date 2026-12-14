const OFFICIAL_PLATFORMS = [
  { name: "네이버 / 네이버페이 (Naver)", domains: ["naver.com"] },
  { name: "번개장터 (번개페이)", domains: ["bunjang.co.kr"] },
  { name: "당근 (당근페이)", domains: ["daangn.com"] },
  { name: "중고나라 (안전결제)", domains: ["joongna.com"] },
  { name: "크몽 (Kmong)", domains: ["kmong.com"] },
  { name: "유니크로 (에스크로)", domains: ["unicro.co.kr"] },
  { name: "토스 / 토스페이먼츠 (Toss)", domains: ["toss.im", "tosspayments.com"] }
];

const SUSPICIOUS_KEYWORDS = ["naver", "pay", "safe", "bunjang", "daangn", "joongna", "escrow", "cert", "secure", "toss"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/sw.js") {
      return new Response("self.addEventListener('fetch', () => {});", {
        headers: { "Content-Type": "application/javascript;charset=UTF-8" }
      });
    }

    if (url.pathname === "/icon.svg") {
      const ns = "http://w3.org" + "/2000/svg";
      const svg = `<svg xmlns="${ns}" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#2563eb"/><path d="M256 96L128 152v104c0 88.4 54.6 170.8 128 196 73.4-25.2 128-107.6 128-196V152L256 96z" fill="#ffffff"/><path d="M232 316l-56-56 22.6-22.6L232 270.8l81.4-81.4L336 212l-104 104z" fill="#2563eb"/></svg>`;
      return new Response(svg, { headers: { "Content-Type": "image/svg+xml" } });
    }

    if (url.pathname === "/manifest.json") {
      const manifest = {
        name: "안전결제 가짜 링크 판독기",
        short_name: "사기링크판독",
        start_url: "/",
        display: "standalone",
        background_color: "#f8fafc",
        theme_color: "#2563eb",
        icons: [{ src: "/icon.svg", sizes: "192x192 512x512", type: "image/svg+xml", purpose: "any" }]
      };
      return new Response(JSON.stringify(manifest), {
        headers: { "Content-Type": "application/manifest+json;charset=UTF-8" }
      });
    }

    if (url.pathname === "/api/check" && request.method === "POST") {
      try {
        const { targetUrl } = await request.json();
        const result = await analyzeUrl(targetUrl);
        return new Response(JSON.stringify(result), {
          headers: { "Content-Type": "application/json;charset=UTF-8" }
        });
      } catch (err) {
        return new Response(JSON.stringify({ status: "error", message: "올바른 URL 형식이 아닙니다." }), {
          status: 400,
          headers: { "Content-Type": "application/json;charset=UTF-8" }
        });
      }
    }

    return env.ASSETS.fetch(request);
  }
};

async function analyzeUrl(rawUrl) {
  let formattedUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(formattedUrl)) formattedUrl = "https://" + formattedUrl;

  let finalUrl = formattedUrl;
  let isRedirected = false;
  try {
    const res = await fetch(formattedUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SafeLinkChecker/1.0)" }
    });
    if (res.url && res.url !== formattedUrl) {
      finalUrl = res.url;
      isRedirected = true;
    }
  } catch (e) {}

  const finalUrlObj = new URL(finalUrl);
  const hostname = finalUrlObj.hostname.toLowerCase();
  const rootDomain = extractRootDomain(hostname);
  const isHttps = finalUrlObj.protocol === "https:";
  const checkedAt = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false });

  let matchedPlatform = null;
  for (const platform of OFFICIAL_PLATFORMS) {
    if (platform.domains.some(d => hostname === d || hostname.endsWith("." + d))) {
      matchedPlatform = platform.name;
      break;
    }
  }

  let createdDate = null, daysOld = null, isNewlyCreated = false;
  try {
    const rdapRes = await fetch("https://rdap.org" + "/domain/" + rootDomain);
    if (rdapRes.ok) {
      const rdapData = await rdapRes.json();
      const regEvent = rdapData.events?.find(ev => ev.eventAction === "registration");
      if (regEvent?.eventDate) {
        createdDate = regEvent.eventDate.split("T")[0];
        daysOld = Math.floor((Date.now() - new Date(regEvent.eventDate).getTime()) / 86400000);
        if (daysOld <= 30) isNewlyCreated = true;
      }
    }
  } catch (e) {}

  if (matchedPlatform) {
    return {
      status: "safe", platformName: matchedPlatform, finalUrl, hostname, rootDomain,
      isHttps, isRedirected, createdDate, daysOld, checkedAt,
      reasons: [`확인된 공식 도메인(${hostname})과 정확히 일치합니다.`, isHttps ? "보안 인증서(HTTPS)가 정상 적용되어 있습니다." : "주의: HTTPS 보안 연결이 아닙니다."]
    };
  }

  const hasBrandKeyword = SUSPICIOUS_KEYWORDS.some(kw => hostname.includes(kw));
  const reasons = [];
  if (hasBrandKeyword) reasons.push(`공식 사이트가 아님에도 주소(${hostname})에 안전결제/플랫폼 관련 사칭 키워드가 포함되어 있습니다.`);
  if (isNewlyCreated) reasons.push(`도메인 개설일(${createdDate})이 ${daysOld}일밖에 되지 않아, 사기 목적으로 급조된 사이트일 가능성이 매우 높습니다.`);
  else if (createdDate) reasons.push(`도메인 최초 등록일: ${createdDate} (${daysOld}일 경과)`);
  if (isRedirected) reasons.push(`단축 URL 또는 우회 경로를 통해 실제 주소(${hostname})로 이동합니다.`);
  if (!isHttps) reasons.push("보안 인증서(HTTPS)가 없는 취약한 주소입니다.");

  if (hasBrandKeyword || isNewlyCreated) {
    return { status: "danger", finalUrl, hostname, rootDomain, isHttps, isRedirected, createdDate, daysOld, checkedAt, reasons };
  }
  reasons.unshift("주요 공식 안전결제 플랫폼(네이버페이·번개페이·당근페이 등)의 공식 도메인이 아닙니다.");
  return { status: "warning", finalUrl, hostname, rootDomain, isHttps, isRedirected, createdDate, daysOld, checkedAt, reasons };
}

function extractRootDomain(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  const secondLevel = parts[parts.length - 2];
  if (["co", "or", "ne", "go", "ac", "re"].includes(secondLevel) && parts.length >= 3) return parts.slice(-3).join(".");
  return parts.slice(-2).join(".");
}
