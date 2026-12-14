const OFFICIAL_PLATFORMS = [
  { name: "네이버페이 (Naver Pay)", domains: ["https://naver.com", "https://naver.com", "https://naver.com"] },
  { name: "번개장터 (번개페이)", domains: ["bunjang.co.kr", "m.bunjang.co.kr", "pay.bunjang.co.kr"] },
  { name: "당근 (당근페이)", domains: ["daangn.com", "https://daangn.com", "https://daangn.com"] },
  { name: "중고나라 (안전결제)", domains: ["joongna.com", "https://joongna.com", "https://joongna.com"] },
  { name: "크몽 (Kmong)", domains: ["kmong.com", "https://kmong.com"] },
  { name: "유니크로 (에스크로)", domains: ["unicro.co.kr", "www.unicro.co.kr"] }
];

const SUSPICIOUS_KEYWORDS = ["naver", "pay", "safe", "bunjang", "daangn", "joongna", "escrow", "cert", "secure"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // API 요청 처리
    if (url.pathname === "/api/check" && request.method === "POST") {
      try {
        const { targetUrl } = await request.json();
        const result = await analyzeUrl(targetUrl);
        return new Response(JSON.stringify(result), {
          headers: { "Content-Type": "application/json;charset=UTF-8" }
        });
      } catch (err) {
        return new Response(JSON.stringify({ status: "error", message: "올바른 URL 형식이 아닙니다. (예: https://...)" }), {
          status: 400,
          headers: { "Content-Type": "application/json;charset=UTF-8" }
        });
      }
    }

    // 그 외 요청은 public/index.html 등 정적 파일 반환
    return env.ASSETS.fetch(request);
  }
};

async function analyzeUrl(rawUrl) {
  let formattedUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(formattedUrl)) {
    formattedUrl = "https://" + formattedUrl;
  }

  const initialUrlObj = new URL(formattedUrl);
  let finalUrl = formattedUrl;
  let isRedirected = false;

  // 1. 단축 URL 및 리다이렉트 최종 목적지 추적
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
  } catch (e) {
    // 접속 불가 또는 차단된 사이트여도 도메인 문자열 분석은 계속 진행
  }

  const finalUrlObj = new URL(finalUrl);
  const hostname = finalUrlObj.hostname.toLowerCase();
  const isHttps = finalUrlObj.protocol === "https:";

  // 2. 공식 플랫폼 화이트리스트 대조
  for (const platform of OFFICIAL_PLATFORMS) {
    const matched = platform.domains.some(d => hostname === d || hostname.endsWith("." + d));
    if (matched) {
      return {
        status: "safe",
        platformName: platform.name,
        finalUrl,
        hostname,
        isHttps,
        isRedirected,
        reasons: [
          `확인된 공식 도메인(${hostname})과 정확히 일치합니다.`,
          isHttps ? "보안 인증서(HTTPS)가 정상 적용되어 있습니다." : "주의: HTTPS 보안 연결이 아닙니다."
        ]
      };
    }
  }

  // 3. 피싱 의심 키워드 검사 (공식 도메인이 아닌데 유명 브랜드 이름을 포함한 경우)
  const hasBrandKeyword = SUSPICIOUS_KEYWORDS.some(kw => hostname.includes(kw));

  // 4. RDAP(무료 WHOIS)로 도메인 생성일 조회
  let createdDate = null;
  let isNewlyCreated = false;
  try {
    const rootDomain = extractRootDomain(hostname);
    const rdapRes = await fetch(`https://rdap.org{rootDomain}`);
    if (rdapRes.ok) {
      const rdapData = await rdapRes.json();
      const regEvent = rdapData.events?.find(ev => ev.eventAction === "registration");
      if (regEvent && regEvent.eventDate) {
        createdDate = regEvent.eventDate.split("T")[0];
        const daysOld = (Date.now() - new Date(regEvent.eventDate).getTime()) / (1000 * 60 * 60 * 24);
        if (daysOld <= 30) {
          isNewlyCreated = true;
        }
      }
    }
  } catch (e) {
    // RDAP 미지원 TLD(.kr 등 일부)는 패스
  }

  // 위험도 최종 판정
  const reasons = [];
  if (hasBrandKeyword) {
    reasons.push(`공식 사이트가 아님에도 주소(${hostname})에 안전결제/플랫폼 관련 사칭 키워드가 포함되어 있습니다.`);
  }
  if (isNewlyCreated) {
    reasons.push(`도메인 생성일(${createdDate})이 최근 30일 이내로, 사기 목적으로 급조된 사이트일 가능성이 매우 높습니다.`);
  } else if (createdDate) {
    reasons.push(`도메인 최초 등록일: ${createdDate}`);
  }
  if (isRedirected) {
    reasons.push(`단축 URL 또는 우회 경로를 통해 실제 주소(${hostname})로 이동합니다.`);
  }
  if (!isHttps) {
    reasons.push("보안 인증서(HTTPS)가 없는 취약한 주소입니다.");
  }

  if (hasBrandKeyword || isNewlyCreated) {
    return {
      status: "danger",
      finalUrl,
      hostname,
      createdDate,
      reasons
    };
  }

  reasons.unshift("주요 공식 안전결제 플랫폼(네이버페이·번개페이·당근페이 등)의 공식 도메인이 아닙니다.");
  return {
    status: "warning",
    finalUrl,
    hostname,
    createdDate,
    reasons
  };
}

function extractRootDomain(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2) return hostname;
  const secondLevel = parts[parts.length - 2];
  if (["co", "or", "ne", "go", "ac", "re"].includes(secondLevel) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}
