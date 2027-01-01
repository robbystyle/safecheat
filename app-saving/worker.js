// 딜스캐너 (DealScanner) Cloudflare Worker (KR)
// 기존 DB 스키마(saving_posts, saving_radar) 및 1~13번 운영 규칙 100% 유지
// - 하루 자동 게시 상한 8건 (KST 자정 초기화, TIER_1 우선 -> 잔여 슬롯 TIER_2)
// - is_pinned 고정글 보호, 7일 경과 noindex,follow 및 사이트맵 제외
// - RADAR 14일 내 3회 감지 시 텔레그램 알림
// - 수집처 원문 URL 직행 차단 / 루트 도메인(/) 차단 / 비-딜 기사 DROP
// - Gemini 소비자 방어형 판독 JSON 생성(hype_claim, real_claim, real_worth, effort_tag, trap_level, catch_note)
// - POST /api/scan 라이브 X-레이 스캐너 엔드포인트 신설 (IP당 60초 10회 Rate Limit)
// - 관리자 이메일/비밀번호 로그인 및 관리 API 유지

const MAX_DAILY_AUTO_POSTS = 8;
const MAX_PER_MALL_PER_BATCH = 2;
const MAX_RADAR_HITS_PER_RUN = 5;
const MAX_CANDIDATES_PER_RUN = 10; // Cloudflare 50회 서브요청 방어용 배치 상한
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";

// /api/scan IP 기반 인메모리 Rate Limit (60초당 최대 10회)
const SCAN_RATE_WINDOW_MS = 60 * 1000;
const SCAN_RATE_MAX = 10;
const scanRateMap = new Map();

function checkScanRateLimit(ip) {
// 봇 차단 대형 쇼핑몰 감지 정규식
const BOT_BLOCKED_MALL_REGEX = /(coupang\.com|smartstore\.naver\.com|brand\.naver\.com|11st\.co\.kr|gmarket\.co\.kr|auction\.co\.kr|amazon\.com|aliexpress\.com|ssg\.com|lotteon\.com)/i;

// 배열 셔플 유틸리티
function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// 긴 약관 텍스트 압축 (앞 2,500자 + 끝 2,000자 결합)
function compactLongTermsText(text) {
  const s = String(text || "").trim();
  if (s.length <= 4000) return s;
  return `${s.slice(0, 2500)}\n...\n${s.slice(-2000)}`;
}

// 네이버 API 허브 기본 검색어 (호환 유지용 상수)
const DEFAULT_NAVER_QUERIES = [
  "신규가입 이벤트 포인트 지급",
  "앱테크 추천인 초대 이벤트",
  "계좌개설 카드 발급 이벤트 현금",
];

// 네이버 웹문서 검색 전용 쇼핑·여행 기획전 쿼리 (호환 유지용 상수)
const DEFAULT_WEB_QUERIES = [
  "오늘의 특가 타임딜 기획전",
  "항공권 숙소 특가 프로모션 할인",
  "브랜드데이 원데이 특가 세일",
  "온라인 최저가 핫딜 쿠폰",
];

// 구글 알리미 RSS 피드 8종
const RSS_FEEDS = [
  "https://www.google.co.kr/alerts/feeds/17390609245377393968/6885984544429780094",
  "https://www.google.co.kr/alerts/feeds/17390609245377393968/16829544193820314883",
  "https://www.google.co.kr/alerts/feeds/17390609245377393968/17379097286232271912",
  "https://www.google.co.kr/alerts/feeds/17390609245377393968/6885984544429778479",
  "https://www.google.com/alerts/feeds/17390609245377393968/7707865069313322759",
  "https://www.google.com/alerts/feeds/17390609245377393968/12203749884043294108",
  "https://www.google.com/alerts/feeds/17390609245377393968/12203749884043294905",
  "https://www.google.com/alerts/feeds/17390609245377393968/3972618279433694211",
];

// 구체적 혜택(숫자·보상) 존재 여부 검증 정규식
const CONCRETE_BENEFIT_REGEX = /(\d[\d,.]*\s*(원|%|퍼센트|포인트|P|캐시|만원|천원|배|장)|할인권|기프티콘|커피|치킨|상품권|적립금\s*\d)/i;

// 제휴 도메인 치환 규칙 (1순위: URL 호스트네임 기준)
const AFFILIATE_RULES = {
  // ===== 애드픽 우선 적용 (중복 16곳 + 단독 머천트) =====
  "gmarket.co.kr": "https://newtip.net/click.php?m=gmarket&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "11st.co.kr": "https://bitl.bz/4J5n0I",
  "yes24.com": "https://bitl.bz/YZu3Be",
  "kyobobook.co.kr": "https://bitl.bz/uaq0lj",
  "ssg.com": "https://bitl.bz/RJmxC5",
  "traveloka.com": "https://bitl.bz/wzbt2G",
  "kkday.com": "https://bitl.bz/T92poZ",
  "boribori.co.kr": "https://bitl.bz/9V6813",
  "shein.com": "https://bitl.bz/kAfiVM",
  "cjonstyle.com": "https://bitl.bz/q5Eld6",
  "inflearn.com": "https://bitl.bz/9DV16n",
  "kmong.com": "https://bitl.bz/DA5X7I",
  "ybtour.co.kr": "https://bitl.bz/dwXMOc",
  "cescomall.co.kr": "https://bitl.bz/oSaFNI",
  "feelway.com": "https://bitl.bz/0bGwoH",
  "dealpang.com": "https://bitl.bz/cga2DE",
  "lge.co.kr": "https://bitl.bz/JpOB5H",
  "gsshop.com": "https://bitl.bz/EsCmJj",
  "adidas.co.kr": "https://bitl.bz/URJPeb",
  "kr.hotels.com": "https://bitl.bz/k5VzXO",
  "hotels.com": "https://bitl.bz/k5VzXO",
  "trip.com": "https://bitl.bz/uKS5oZ",
  "aliexpress.com": "https://bitl.bz/fPVo2Z",
  "alibaba.com": "https://bitl.bz/9HR1rM",
  "e-himart.co.kr": "https://bitl.bz/YQhOES",
  "hmall.com": "https://bitl.bz/HEPS07",
  "hfashionmall.com": "https://bitl.bz/uWOGJt",
  "refurlab.co.kr": "https://bitl.bz/t8LCE0",
  "gyobokmall.co.kr": "https://bitl.bz/J9LBgo",

  // ===== 링크프라이스 딥링크 지원 (tu={URL}) =====
  "usimsa.com": "https://bestmore.net/click.php?m=usimsa&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "klook.com": "https://lpweb.kr/click.php?m=klook&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "cjthemarket.com": "https://lase.kr/click.php?m=cjbrand&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "sharelink.toss.im": "https://bestmore.net/click.php?m=tossshop&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "agoda.com": "https://bestmore.net/click.php?m=agoda&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "nol.yanolja.com": "https://lpweb.kr/click.php?m=yanolja&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "yanolja.com": "https://lpweb.kr/click.php?m=yanolja&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "lotteon.com": "https://bestmore.net/click.php?m=lotteon&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "wconcept.co.kr": "https://bestmore.net/click.php?m=wconcept&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "auction.co.kr": "https://newtip.net/click.php?m=auction&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "soomgo.com": "https://newtip.net/click.php?m=soomgo&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "myrealtrip.com": "https://linkmoa.kr/click.php?m=myrealtrip&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "wellife.co.kr": "https://linkmoa.kr/click.php?m=dswellife&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "emart.ssg.com": "https://lpweb.kr/click.php?m=emart&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "halfclub.com": "https://lase.kr/click.php?m=halfclub1&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "nsmall.com": "https://bestmore.net/click.php?m=nsseshop&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "posty.kr": "https://newtip.net/click.php?m=posty&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "lenovo.com": "https://newtip.net/click.php?m=lenovo&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "travel.rakuten.com": "https://newtip.net/click.php?m=rakutentr&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "lotteimall.com": "https://linkmoa.kr/click.php?m=woori&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "shop.pulmuone.co.kr": "https://linkmoa.kr/click.php?m=pulmuone&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "kr.iherb.com": "https://newtip.net/click.php?m=iherb&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "iherb.com": "https://newtip.net/click.php?m=iherb&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "gongyoungshop.kr": "https://linkmoa.kr/click.php?m=gongyoung&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "thirtymall.com": "https://bestmore.net/click.php?m=thirtymall&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "tstation.com": "https://lase.kr/click.php?m=tstation&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "hotelscombined.co.kr": "https://newtip.net/click.php?m=hcombine2&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "eyoumall.co.kr": "https://lpweb.kr/click.php?m=eyoumall&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "dosirakesim.com": "https://linkmoa.kr/click.php?m=dosirak1&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "shoemarker.co.kr": "https://lpweb.kr/click.php?m=smk&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "credit.co.kr": "https://lpweb.kr/click.php?m=mycredit1&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "farfetch.com": "https://lpweb.kr/click.php?m=farfetch&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "expressvpn.com": "https://lpweb.kr/click.php?m=exvpn&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "clubclio.co.kr": "https://lase.kr/click.php?m=clubclio&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "benettonmall.com": "https://linkmoa.kr/click.php?m=benetton1&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "surfshark.com": "https://linkmoa.kr/click.php?m=surfshark&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "ypbooks.co.kr": "https://bestmore.net/click.php?m=ypbooks&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "c.appstory.co.kr": "https://newtip.net/click.php?m=cappstory&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "appstory.co.kr": "https://newtip.net/click.php?m=cappstory&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "signgate.com": "https://bestmore.net/click.php?m=signgate&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "stories.com": "https://linkmoa.kr/click.php?m=stories&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "lensbank.com": "https://newtip.net/click.php?m=lensbank&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "charleskeith.com": "https://bestmore.net/click.php?m=charlesnk&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "woot.com": "https://linkmoa.kr/click.php?m=woot&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "airalo.com": "https://bestmore.net/click.php?m=airalo&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "finishline.com": "https://bestmore.net/click.php?m=finishline&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "marshallheadphones.com": "https://linkmoa.kr/click.php?m=marshall&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "qtoon.co.kr": "https://linkmoa.kr/click.php?m=qtoon&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "babybjorn.kr": "https://bestmore.net/click.php?m=babybjorn&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "gocity.com": "https://lpweb.kr/click.php?m=gocity&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "60saju.com": "https://lpweb.kr/click.php?m=60saju&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "modaoperandi.com": "https://linkmoa.kr/click.php?m=operandi&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "fanatical.com": "https://lpweb.kr/click.php?m=fanatical&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "mustit.co.kr": "https://lase.kr/click.php?m=mustit&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "stockx.com": "https://newtip.net/click.php?m=stockx&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",
  "wingeat.com": "https://newtip.net/click.php?m=wingeat&a=A100713383&l=9999&l_cd1=3&l_cd2=0&tu={URL}",

  // ===== 링크프라이스 딥링크 미지원 (&l=0000) =====
  "hbx.com": "https://lpweb.kr/click.php?m=hbx&a=A100713383&l=0000",
  "jestina.co.kr": "https://newtip.net/click.php?m=jestina&a=A100713383&l=0000",
  "ashford.com": "https://bestmore.net/click.php?m=ashford1&a=A100713383&l=0000",
  "barobill.co.kr": "https://bestmore.net/click.php?m=barobill&a=A100713383&l=0000",
  "naturerepublic.com": "https://linkmoa.kr/click.php?m=naturerep&a=A100713383&l=0000",
  "allcredit.co.kr": "https://linkmoa.kr/click.php?m=allcredit&a=A100713383&l=0000",
  "raileurope.com": "https://linkmoa.kr/click.php?m=re4akor&a=A100713383&l=0000",
  "antonioli.eu": "https://bestmore.net/click.php?m=antonioli&a=A100713383&l=0000",
};

const AFFILIATE_MALL_RULES = {};

// 타인 추천인 코드 감지 정규식 (공개 게시 금지 -> saving_radar 비공개 적재)
const REFERRAL_KEYWORD_REGEX = /(추천인\s*코드|초대\s*코드|추천\s*링크|초대링크|초대\s*링크|초대이벤트|초대\s*이벤트|친구초대|친구\s*초대|레퍼럴|referral)/i;

// 저단가 제외 필터
const LOW_VALUE_REGEX = /(퀴즈|정답|출석\s*체크|출첵|1원|10원|50원|100원\s*지급|만보기\s*걷기)/i;

// 후기·가이드성 정보성 잡글 및 스팸 제외 필터
const EXCLUDE_REGEX = /(단점|사는\s*법|후기|내돈내산|솔직|비교정리|총정리|정기예금|적금|예금|파킹통장|금리|대출|보험|회원권거래소|real-coupon)/i;

// 스팸 도메인 차단 정규식
const SPAM_URL_REGEX = /(real-coupon|회원권거래소|golf-?membership|coupon-?moa)/i;

// 수집처(블로그·뉴스·커뮤니티) 호스트 판별 정규식 (직행 차단용)
const SOURCE_SITE_REGEX = /(blog\.naver\.com|m\.blog\.naver\.com|cafe\.naver\.com|tistory\.com|brunch\.co\.kr|velog\.io|post\.naver\.com|ppomptu\.co\.kr|ppomppu\.co\.kr|fmkorea\.com|clien\.net|ruliweb\.com|arca\.live|dcinside\.com|instiz\.net|theqoo\.net|eomisae\.co\.kr|quasarzone\.com|news\.naver\.com|n\.news\.naver\.com|daum\.net|news\.nate\.com|chosun\.com|donga\.com|joongang\.co\.kr|hani\.co\.kr|khan\.co\.kr|mk\.co\.kr|hankyung\.com|sedaily\.com|fnnews\.com|mt\.co\.kr|zdnet\.co\.kr|etnews\.com|yna\.co\.kr|yonhapnews\.co\.kr|newsis\.com|news1\.kr|edaily\.co\.kr|heraldcorp\.com|asiae\.co\.kr|ajunews\.com)/i;

// 본문 내 공식 상점·서비스·이벤트 링크 추출 시 제외할 비-머천트 도메인
const NON_MERCHANT_LINK_REGEX = /(google\.|gstatic\.|googleapis\.|w3\.org|schema\.org|facebook\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|tiktok\.com|pinterest\.|kakao\.com|pf\.kakao|open\.kakao|naver\.com\/(login|policy|terms)|tistory\.com|daum\.net|cloudflare|jsdelivr|unpkg|cdnjs|fonts\.|gravatar)/i;

// =========================================================
// 유틸리티 함수
// =========================================================
function stripHtml(str) {
  return String(str || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanText(str) {
  return stripHtml(str)
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/%[0-9A-Fa-f]{2}/g, " ")
    .replace(/""|''/g, " ")
    .replace(/#\S+/g, " ")
    .replace(/[★☆※■□◆◇▶▷◀◁●○◎]+/g, " ")
    .replace(/[\[\]=~]{2,}/g, " ")
    .replace(/\.{2,}/g, " ")
    .replace(/(감사합니다|포스팅을\s*마칩니다|도움이\s*되셨길|구독과\s*좋아요)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateByWord(str, maxLen = 25) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  const sliced = s.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxLen * 0.5)) {
    return sliced.slice(0, lastSpace).trim();
  }
  return sliced.trim();
}

function classifyCategory(title, description, sourceType = "blog") {
  if (sourceType === "shop") return "특가 핫딜";
  const text = `${title || ""} ${description || ""}`;
  if (/(특가|핫딜|타임딜|최저가|세일|원데이)/i.test(text)) {
    return "특가 핫딜";
  }
  if (/(예측|응모|당첨|추첨|래플|경품|1\/N)/i.test(text)) {
    return "추첨 이벤트";
  }
  if (/(골드박스|할인|항공권|숙소|프로모션)/i.test(text)) {
    return "특가 핫딜";
  }
  return "즉시 지급(포인트·쿠폰)";
}

function safeParseStructuredDesc(rawDesc) {
  const text = String(rawDesc || "").trim();
  if (!text) return null;
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && (parsed.benefit_summary || parsed.how_to_do || parsed.catch_note)) {
        return parsed;
      }
    } catch (_) {}
  }
  return null;
}

function getSummaryTextForSsr(rawDesc) {
  const parsed = safeParseStructuredDesc(rawDesc);
  if (parsed && parsed.benefit_summary) {
    return String(parsed.benefit_summary).trim();
  }
  return String(rawDesc || "").trim();
}

function isExcludedItem(title, description, cleanUrl = "") {
  const combined = `${title || ""} ${description || ""} ${cleanUrl || ""}`;
  return EXCLUDE_REGEX.test(combined) || SPAM_URL_REGEX.test(cleanUrl || "");
}

function isLowValueItem(title, description) {
  const combined = `${title || ""} ${description || ""}`;
  return LOW_VALUE_REGEX.test(combined);
}

function isReferralPost(title, description) {
  const combined = `${title || ""} ${description || ""}`;
  return REFERRAL_KEYWORD_REGEX.test(combined);
}

function hasConcreteBenefit(title, description) {
  const combined = `${title || ""} ${description || ""}`;
  return CONCRETE_BENEFIT_REGEX.test(combined);
}

function isOlderThanSevenDays(pubDateStr) {
  const raw = String(pubDateStr || "").trim();
  if (!raw) return false;
  let ts = NaN;
  if (/^\d{8}$/.test(raw)) {
    const yyyy = raw.slice(0, 4);
    const mm = raw.slice(4, 6);
    const dd = raw.slice(6, 8);
    ts = Date.parse(`${yyyy}-${mm}-${dd}T00:00:00+09:00`);
  } else {
    ts = Date.parse(raw);
  }
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts > SEVEN_DAYS_MS;
}

function getSupabaseUrl(env) {
  return String(env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
}

function normalizeUrl(rawUrl) {
  try {
    let target = String(rawUrl || "").trim();
    const u0 = new URL(target);
    // 구글 리다이렉트 / SNS 공유 파라미터 추출
    if (
      (u0.hostname.includes("google.") && u0.pathname === "/url") ||
      u0.hostname.includes("l.facebook.com") ||
      u0.hostname.includes("l.instagram.com") ||
      u0.hostname.includes("lm.facebook.com")
    ) {
      const extracted = u0.searchParams.get("url") || u0.searchParams.get("q") || u0.searchParams.get("u");
      if (extracted) target = extracted;
    }
    const u = new URL(target);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.hash = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|igshid|ref_src)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    return u.toString();
  } catch (_) {
    return "";
  }
}

function isRootPathUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const path = (u.pathname || "/").replace(/\/+$/, "");
    const hasQuery = u.search && u.search.length > 1;
    return (path === "" || path === "/") && !hasQuery;
  } catch (_) {
    return true;
  }
}

function isSourceAggregatorUrl(urlStr) {
  try {
    const host = new URL(urlStr).hostname.replace(/^www\./, "").toLowerCase();
    return SOURCE_SITE_REGEX.test(host);
  } catch (_) {
    return false;
  }
}

function matchAffiliateLink(cleanUrl, mallName = "") {
  if (cleanUrl) {
    try {
      const host = new URL(cleanUrl).hostname.replace(/^www\./, "").toLowerCase();
      for (const [domain, builder] of Object.entries(AFFILIATE_RULES)) {
        const d = domain.replace(/^www\./, "").toLowerCase();
        if (host === d || host.endsWith(`.${d}`)) {
          if (typeof builder === "function") {
            const built = builder(cleanUrl);
            if (built) return built;
          } else if (typeof builder === "string") {
            if (builder.includes("{URL}")) {
              return builder.replace("{URL}", encodeURIComponent(cleanUrl));
            }
            return builder;
          }
        }
      }
    } catch (_) {}
  }

  const normalizedMall = String(mallName || "").trim();
  if (normalizedMall && AFFILIATE_MALL_RULES[normalizedMall]) {
    const rule = AFFILIATE_MALL_RULES[normalizedMall];
    const built = typeof rule === "function" ? rule(cleanUrl) : rule;
    if (built) return built;
  }

  return "";
}

// 커뮤니티·블로그·뉴스 본문 내 공식 상점/서비스/이벤트 직링크 추출 (수집처 URL 직행 방지)
async function extractMerchantUrl(pageUrl) {
  if (!pageUrl) return "";
  // 이미 제휴몰 URL이면 그대로 사용
  if (matchAffiliateLink(pageUrl)) return pageUrl;

  const isSource = isSourceAggregatorUrl(pageUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);

  try {
    const resp = await fetch(pageUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; DealScannerBot/1.0)",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!resp.ok) {
      return isSource ? "" : pageUrl;
    }
    const html = await resp.text();
    const affiliateDomains = Object.keys(AFFILIATE_RULES).map((d) => d.replace(/^www\./, "").toLowerCase());
    const sourceHost = (() => {
      try {
        return new URL(pageUrl).hostname.replace(/^www\./, "").toLowerCase();
      } catch (_) {
        return "";
      }
    })();

    const candidates = [];
    const hrefRegex = /href=["'](https?:\/\/[^"'<>\\\s]+)["']/gi;
    let m;
    while ((m = hrefRegex.exec(html)) !== null) {
      candidates.push(m[1].replace(/&amp;/g, "&"));
    }
    const textUrlRegex = /https?:\/\/[^\s"'<>\\)]+/gi;
    while ((m = textUrlRegex.exec(html)) !== null) {
      candidates.push(m[0].replace(/&amp;/g, "&"));
    }

    // 1순위: AFFILIATE_RULES 일치 상점 URL
    for (const rawCandidate of candidates) {
      const cleaned = normalizeUrl(rawCandidate);
      if (!cleaned) continue;
      try {
        const host = new URL(cleaned).hostname.replace(/^www\./, "").toLowerCase();
        if (affiliateDomains.some((d) => host === d || host.endsWith(`.${d}`))) {
          return cleaned;
        }
      } catch (_) {}
    }

    // 2순위: 수집처가 아닌 공식 브랜드·쇼핑몰·이벤트 페이지 직링크 (TIER_2로 살리기)
    if (isSource) {
      for (const rawCandidate of candidates) {
        const cleaned = normalizeUrl(rawCandidate);
        if (!cleaned) continue;
        try {
          const u = new URL(cleaned);
          const host = u.hostname.replace(/^www\./, "").toLowerCase();
          if (host === sourceHost || SOURCE_SITE_REGEX.test(host) || NON_MERCHANT_LINK_REGEX.test(cleaned)) {
            continue;
          }
          if (/\.(css|js|png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf)(\?|$)/i.test(u.pathname)) {
            continue;
          }
          if (SPAM_URL_REGEX.test(cleaned)) continue;
          return cleaned;
        } catch (_) {}
      }
      // 수집처 본문에서 공식 직링크를 못 찾았으면 즉시 DROP
      return "";
    }
  } catch (_) {
    return isSource ? "" : pageUrl;
  } finally {
    clearTimeout(timer);
  }
  return isSource ? "" : pageUrl;
}

// =========================================================
// 구글 알리미 RSS 피드 수집 (<entry> / <item> XML 파싱)
// =========================================================
function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = String(block || "").match(re);
  if (!m) return "";
  return m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, "$1").trim();
}

function extractXmlLink(block) {
  const hrefMatch = String(block || "").match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
  if (hrefMatch && hrefMatch[1]) {
    return hrefMatch[1].replace(/&amp;/g, "&").trim();
  }
  const tagVal = extractXmlTag(block, "link");
  return tagVal.replace(/&amp;/g, "&").trim();
}

async function fetchRssFeedItems(errors) {
  // 8개 피드 중 무작위 4개만 선택 (서브요청 한도 방어)
  const selectedFeeds = shuffleArray(RSS_FEEDS).slice(0, 4);
  const perFeedBuckets = [];

  for (const feedUrl of selectedFeeds) {
    const bucket = [];
    try {
      const resp = await fetch(feedUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; DealScannerBot/1.0)",
          Accept: "application/atom+xml,application/rss+xml,application/xml,text/xml",
        },
      });
      if (!resp.ok) {
        errors.push(`RSS 피드 조회 실패 (${resp.status}): ${feedUrl}`);
        continue;
      }
      const xml = await resp.text();
      const blocks = xml.match(/<(entry|item)\b[\s\S]*?<\/\1>/gi) || [];
      for (const block of blocks) {
        const title = extractXmlTag(block, "title");
        const content = extractXmlTag(block, "content") || extractXmlTag(block, "description") || extractXmlTag(block, "summary");
        const link = extractXmlLink(block);
        const pubDate = extractXmlTag(block, "published") || extractXmlTag(block, "updated") || extractXmlTag(block, "pubDate");
        if (!title || !link) continue;
        bucket.push({
          title,
          description: content,
          link,
          pubDate,
          mallName: "",
          lprice: "",
          _sourceType: "rss",
        });
      }
    } catch (err) {
      errors.push(`RSS 피드 예외 (${feedUrl}): ${err.message || String(err)}`);
    }
    if (bucket.length > 0) perFeedBuckets.push(bucket);
  }

  // 라운드로빈 방식으로 각 피드에서 골고루 1건씩 추출하여 정렬
  const results = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const bucket of perFeedBuckets) {
      if (round < bucket.length) {
        results.push(bucket[round]);
        added = true;
      }
    }
    round++;
  }

  return results;
}

async function callOpenRouterModel(model, prompt, apiKey) {
  return fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.2,
    }),
  });
}

// 정규식 기반 휴리스틱 판독기 (외부 AI 모두 실패 시 502 방지 자동 복구)
function runHeuristicScan(rawInput, textForAnalysis, blockedBySite) {
  const isTrap = /(자동결제|정기결제|무료체험|7일\s*후|유료\s*멤버십|추첨|매월\s*[\d,]+원|구독료)/.test(textForAnalysis);
  const isCaution = /(선착순|신규가입|첫\s*결제|최소\s*[\d,]+원|카드사|앱\s*전용|조건부)/.test(textForAnalysis);
  const isNotDeal = !/(원|%|할인|쿠폰|포인트|캐시|무료|이벤트|특가|적립|혜택)/.test(rawInput) && rawInput.length < 25;

  const hypeMatch = textForAnalysis.match(/(최대\s*[\d,]+\s*(?:만\s*원|천\s*원|원|%)|[\d,]+\s*(?:만\s*원|천\s*원|원|%)\s*(?:할인|적립|지급|혜택|쿠폰))/);
  const feeMatch = textForAnalysis.match(/(?:월|매월)\s*([\d,]+\s*원)/);

  let verdict = "CAUTION";
  if (blockedBySite && textForAnalysis.length < 180) verdict = "BLOCKED_BY_SITE";
  else if (isNotDeal) verdict = "NOT_A_DEAL";
  else if (isTrap) verdict = "TRAP";
  else if (!isCaution) verdict = "SAFE";

  const hypeClaim = hypeMatch ? hypeMatch[0].slice(0, 18) : "표기 혜택 확인";
  let realClaim = "세부 조건 확인 필요";
  if (verdict === "TRAP") realClaim = feeMatch ? `월 ${feeMatch[1]} 자동결제` : "자동결제/추첨 주의";
  else if (verdict === "BLOCKED_BY_SITE") realClaim = "사이트 접근 차단됨";
  else if (verdict === "SAFE") realClaim = "함정 키워드 없음";

  let catchNote = "실제 결제 금액과 쿠폰 적용 조건을 원문에서 다시 확인하세요.";
  if (verdict === "BLOCKED_BY_SITE") {
    catchNote = "대형 쇼핑몰/보안 사이트가 봇 접근을 차단했습니다. 본문 텍스트를 직접 복사해서 붙여넣어 주세요.";
  } else if (verdict === "TRAP") {
    catchNote = feeMatch
      ? `무료체험 또는 이벤트 종료 후 월 ${feeMatch[1]} 자동결제 전환·추첨 조건 여부를 반드시 확인하세요.`
      : "자동결제 전환, 유료 멤버십 필수 가입 또는 추첨형 과장 조건이 감지되었습니다.";
  } else if (verdict === "SAFE") {
    catchNote = "";
  }

  return {
    ok: true,
    verdict,
    hype_claim: hypeClaim,
    real_claim: realClaim,
    real_worth: 0,
    effort_tag: "⏱️ 1분 소요",
    catch_note: catchNote,
    benefit_summary: cleanText(rawInput).slice(0, 120) || "입력 텍스트 기반 판독 결과입니다.",
    safeUrl: "",
    heuristicFallback: true,
  };
}

// =========================================================
// 라이브 X-레이 스캐너 API (POST /api/scan)
// =========================================================
async function handleLiveScan(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  if (!checkScanRateLimit(ip)) {
    return Response.json(
      { ok: false, error: "요청이 너무 많습니다. 1분 후 다시 시도해 주세요." },
      { status: 429 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const rawInput = String(body.input || body.text || body.url || "").trim();
  if (!rawInput) {
    return Response.json({ ok: false, error: "분석할 URL 또는 홍보 문구를 입력해 주세요." }, { status: 400 });
  }

  let extractedUrl = "";
  const urlMatch = rawInput.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    extractedUrl = normalizeUrl(urlMatch[0]);
  }

  let pageSnippet = "";
  let blockedBySite = false;

  if (extractedUrl) {
    // 대형 쇼핑몰 봇 차단 사전 감지
    if (BOT_BLOCKED_MALL_REGEX.test(extractedUrl)) {
      blockedBySite = true;
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const resp = await fetch(extractedUrl, {
          signal: controller.signal,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; DealScannerBot/1.0)",
            Accept: "text/html,application/xhtml+xml,text/plain",
          },
        });
        if (resp.status === 403 || resp.status === 401 || resp.status === 429) {
          blockedBySite = true;
        } else if (resp.ok) {
          const html = await resp.text();
          pageSnippet = cleanText(html).slice(0, 4500);
        }
      } catch (_) {
        if (!rawInput.replace(urlMatch[0], "").trim()) {
          blockedBySite = true;
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const rawTextOnly = rawInput.replace(urlMatch ? urlMatch[0] : "", "").trim();
  // 대형 쇼핑몰 URL만 있고 본문 텍스트가 없으면 즉시 안내 반환
  if (blockedBySite && !rawTextOnly) {
    return Response.json({
      ok: true,
      verdict: "BLOCKED_BY_SITE",
      hype_claim: "접근 차단됨",
      real_claim: "직접 입력 필요",
      real_worth: 0,
      effort_tag: "⏱️ 1분 소요",
      catch_note: "봇 차단 대형 쇼핑몰 URL입니다. 본문 텍스트나 약관을 직접 복사해서 붙여넣어 주세요.",
      benefit_summary: "사이트 보안 정책으로 자동 수집이 차단되어 정밀 판독할 수 없습니다.",
      safeUrl: "",
    });
  }

  const combinedText = `${rawInput}\n${pageSnippet}`.trim();
  const textForAnalysis = compactLongTermsText(combinedText);

  const prompt = `당신은 과장 광고와 숨은 함정을 냉정하게 해부하는 '딜스캐너(DealScanner)' 라이브 X-레이 판독기입니다.
사용자가 입력한 URL/홍보 문구/약관을 정밀 분석하여 아래 JSON 스키마로만 응답하세요.

[판독 기준]
- verdict: 반드시 "SAFE", "CAUTION", "TRAP", "NOT_A_DEAL", "BLOCKED_BY_SITE" 중 하나
  * "SAFE": 자동결제/유료멤버십/과도한 조건 없이 즉시 확정 혜택을 챙길 수 있는 클린 딜
  * "CAUTION": 선착순, 특정 카드사 한정, 최소 결제액 등 유의해야 할 조건이 있는 딜
  * "TRAP": 무료체험 후 자동결제 전환, 유료 멤버십 필수, 추첨형 과장 광고, 순지출(결제액>혜택) 함정
  * "NOT_A_DEAL": 단순 뉴스·후기·잡담 등 할인/이벤트 정보가 아님
  * "BLOCKED_BY_SITE": 사이트 접근 차단으로 인해 텍스트 정보가 부족해 판독 불가
- hype_claim: 18자 이내. 광고가 내세우는 가장 자극적인 미끼 문구/수치
- real_claim: 18자 이내. 조건과 비용을 감안한 현실 팩트
- real_worth: 정수(원 단위). 실제 보장 순이득만 기록 (TRAP, 추첨, 순지출, 불명확 시 0)
- effort_tag: "⚡ 15초 컷" | "⏱️ 1분 소요" | "📝 3분+ 인증"
- catch_note: 숨은 함정·주의사항 핵심 1문장 (없으면 빈 문자열 "")
- benefit_summary: 객관적 핵심 요약 1문장

[입력 데이터]
- URL: ${extractedUrl || "없음"}
- 사이트 차단 여부: ${blockedBySite ? "차단됨" : "정상"}
- 원문 텍스트: ${textForAnalysis}

[출력 JSON 스키마]
{
  "verdict": "CAUTION",
  "hype_claim": "",
  "real_claim": "",
  "real_worth": 0,
  "effort_tag": "⏱️ 1분 소요",
  "catch_note": "",
  "benefit_summary": ""
}`;

  const parseAndBuildResponse = (rawText) => {
    const parsed = JSON.parse(stripMarkdownCodeFence(rawText));
    const validVerdicts = ["SAFE", "CAUTION", "TRAP", "NOT_A_DEAL", "BLOCKED_BY_SITE"];
    const verdict = validVerdicts.includes(String(parsed.verdict || "").toUpperCase())
      ? String(parsed.verdict).toUpperCase()
      : (blockedBySite ? "BLOCKED_BY_SITE" : "CAUTION");

    const hypeClaim = truncateByWord(cleanText(parsed.hype_claim || "표기 혜택"), 18);
    const realClaim = truncateByWord(cleanText(parsed.real_claim || "조건 확인 필요"), 18);
    const catchNote = cleanText(parsed.catch_note || "");
    const benefitSummary = cleanText(parsed.benefit_summary || rawInput.slice(0, 120));
    const parsedWorth = Number(String(parsed.real_worth ?? 0).replace(/[^\d]/g, ""));
    const realWorth = (verdict === "TRAP" || verdict === "NOT_A_DEAL" || verdict === "BLOCKED_BY_SITE")
      ? 0
      : (Number.isFinite(parsedWorth) ? Math.round(parsedWorth) : 0);

    let safeUrl = "";
    if (verdict === "SAFE" && extractedUrl) {
      safeUrl = matchAffiliateLink(extractedUrl) || extractedUrl;
    }

    return Response.json({
      ok: true,
      verdict,
      hype_claim: hypeClaim,
      real_claim: realClaim,
      real_worth: realWorth,
      effort_tag: parsed.effort_tag || "⏱️ 1분 소요",
      catch_note: catchNote,
      benefit_summary: benefitSummary,
      safeUrl,
    });
  };

  // 1순위: OpenRouter
  if (env.OPENROUTER_API_KEY) {
    const orModels = ["google/gemini-2.5-flash-lite", "google/gemini-3-flash-preview"];
    for (const model of orModels) {
      try {
        const resp = await callOpenRouterModel(model, prompt, env.OPENROUTER_API_KEY);
        if (!resp.ok) continue;
        const data = await resp.json();
        const rawText = data?.choices?.[0]?.message?.content || "";
        if (rawText) return parseAndBuildResponse(rawText);
      } catch (_) {
        continue;
      }
    }
  }

  // 2순위: Gemini 직접 호출 폴백
  if (env.GEMINI_API_KEY) {
    const gemModels = ["gemini-2.5-flash-lite", "gemini-2.0-flash"];
    for (const model of gemModels) {
      try {
        const resp = await callGeminiModel(model, prompt, env.GEMINI_API_KEY);
        if (!resp.ok) continue;
        const data = await resp.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (rawText) return parseAndBuildResponse(rawText);
      } catch (_) {
        continue;
      }
    }
  }

  // 3순위: 외부 AI 모두 실패 시에도 502 대신 휴리스틱 판독기로 정상 응답
  return Response.json(runHeuristicScan(rawInput, combinedText, blockedBySite));
}

function buildGeminiPrompt(item, tier, isDeepLink = true) {
  const todayKst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let tierRule = "";
  if (tier === "TIER_1" && isDeepLink) {
    tierRule = `- 이 글은 TIER_1(제휴 딥링크 치환 완료)입니다.
  * steps의 1단계는 반드시 "하단 '검증된 혜택 바로가기' 또는 '조건 확인 후 이동' 버튼을 눌러 공식 판매 페이지로 이동합니다." 로 시작하세요.
  * 2~4단계는 해당 쇼핑몰/여행사에서 상품 선택, 쿠폰 적용, 결제하는 흐름으로 작성하세요.
  * steps 어디에도 '원문 게시글', '블로그' 같은 단어를 절대 사용하지 마세요.`;
  } else {
    tierRule = `- 이 글은 TIER_2(공식 페이지 직링크)입니다.
  * steps의 1단계는 반드시 "하단 이동 버튼을 눌러 공식 이벤트/상품 안내 페이지로 이동합니다." 로 시작하세요.
  * 2~4단계는 이벤트 조건 확인, 참여/신청, 혜택 확인 흐름으로 작성하세요.`;
  }

  return `당신은 과장 광고와 숨은 함정을 냉정하게 해부해 주는 독립 소비자 방어 도구 '딜스캐너(DealScanner)'의 판독 에디터입니다.
아래 원문 정보를 바탕으로 카드 UI에 바로 넣을 구조화 JSON 객체만 출력하세요. (설명 텍스트·마크다운 코드블록 금지)

[작성 규칙]
1. 원문 블로거/광고주 홍보 말투("~만나보세요", "~서둘러 구매하세요", "추천해요" 등)를 절대 그대로 베끼지 말고, 객관적이고 건조한 소비자 판독 안내체로 100% 재작성하세요.
2. 해시태그(#), URL, 과도한 특수기호, 말줄임표(...)를 절대 포함하지 마세요.
3. 퍼센트는 '퍼센트' 대신 '%' 기호를 사용하세요.
4. 단순 신제품 출시 소식, 후기, 정보성 요약글, 뉴스 기사(not a direct deal)는 반드시 null 만 출력하세요.
5. 구체적인 할인 금액, 최소 결제 조건, 최대 할인 한도 없이 막연하게 "최대 OO% 할인", "청구할인"만 적혀 있어 소비자가 실질 혜택을 알 수 없는 홍보글이면 반드시 null을 반환할 것.
6. 현재 날짜(${todayKst}, 오늘 기준)보다 이미 종료된 과거 시즌 이벤트(이미 지난 행사)이거나 기간이 만료된 글이면 반드시 null을 반환할 것.
7. 각 필드 규칙:
   - title: 공백 포함 25자 이내의 깔끔한 핵심 혜택 제목 (단어 중간 잘림 금지)
   - benefit_badge: 핵심 할인율·혜택 금액을 10자 이내로 압축한 짧은 강조 태그 ("최대" 금지).
   - hype_claim: 18자 이내. 광고 제목·본문이 내세우는 가장 자극적인 미끼 문구/수치 (예: "최대 100,000원", "최대 70% 할인", "첫 달 무료체험", "멤버십 65,000원+2만원")
   - real_claim: 18자 이내. 조건·비용을 따져봤을 때 실제 체감되는 현실 팩트 (예: "추첨 1명 / 0원", "일부 품목 20% 할인", "7일 후 월 14,900원 자동결제", "실질 순지출 -45,000원")
   - real_worth: 정수(원 단위). 거품을 걷어낸 **실제 보장 순이득(원)**만 기록하세요. 추첨형·자동결제 함정·유료 결제액이 혜택보다 큰 순지출(Net Loss) 결합 오퍼는 반드시 0으로 설정하세요. '특가 핫딜' 상품은 판매 가격 전체가 아닌 본문에 명시된 실제 할인액(원)만 적고 불명확하면 0으로 설정하세요.
   - effort_tag: 반드시 "⚡ 15초 컷", "⏱️ 1분 소요", "📝 3분+ 인증" 중 정확히 하나만 선택하세요.
   - trap_level: 반드시 "SAFE", "CAUTION", "TRAP" 중 하나만 선택하세요.
     * "SAFE": 별도 유료 멤버십/자동결제/과도한 최소결제 조건 없이 즉시 할인·포인트 수령 가능
     * "CAUTION": 특정 카드사 한정, 선착순, 신규가입/첫결제 조건, 일정 금액 이상 구매 조건 존재
     * "TRAP": 유료 멤버십 필수, 당첨 확률 낮은 추첨/경품형, 자동결제/정기구독 전환, 순지출 결합 오퍼
   - benefit_summary: 핵심 할인율·가격·혜택 금액을 요약한 객관적 1문장
   - how_to_do: 실제 참여·구매 핵심 조건 1문장
   - catch_note: 기업이 숨기고 싶은 치명적 조건(쿠폰 쪼개기, 최소 결제액, 자동결제, 배송비, 기존회원 제외 등)을 폭로하는 1문장
   - steps: 정확히 4개의 문자열 배열
${tierRule}

[원문 데이터]
- 출처유형: ${item._sourceType || "rss"}
- 카테고리: ${item.category}
- 제목: ${item.title}
- 본문 스니펫: ${item.description}

[출력 JSON 스키마]
{
  "title": "",
  "benefit_badge": "",
  "hype_claim": "",
  "real_claim": "",
  "real_worth": 0,
  "effort_tag": "⏱️ 1분 소요",
  "trap_level": "CAUTION",
  "benefit_summary": "",
  "how_to_do": "",
  "catch_note": "",
  "steps": ["", "", "", ""]
}`;
}

function validateStructuredJson(obj, tier, isDeepLink = true) {
  if (!obj || typeof obj !== "object") return null;
  const title = truncateByWord(cleanText(obj.title || ""), 25);
  const benefitBadge = truncateByWord(cleanText(obj.benefit_badge || "특가 혜택").replace(/최대\s*/g, "").trim(), 12);
  const hypeClaim = truncateByWord(cleanText(obj.hype_claim || "표기 혜택 확인"), 18);
  const realClaim = truncateByWord(cleanText(obj.real_claim || "실질 조건 확인"), 18);
  const benefitSummary = cleanText(obj.benefit_summary || "");
  const howToDo = cleanText(obj.how_to_do || "");
  const catchNote = cleanText(obj.catch_note || "");
  const rawSteps = Array.isArray(obj.steps) ? obj.steps.map((s) => cleanText(s)).filter(Boolean) : [];

  if (!title || !benefitSummary || !howToDo || !catchNote || rawSteps.length < 4) {
    return null;
  }

  const parsedWorth = Number(String(obj.real_worth ?? 0).replace(/[^\d]/g, ""));
  let realWorth = Number.isFinite(parsedWorth) && parsedWorth >= 0 ? Math.round(parsedWorth) : 0;

  const validEfforts = ["⚡ 15초 컷", "⏱️ 1분 소요", "📝 3분+ 인증"];
  const effortTag = validEfforts.includes(obj.effort_tag) ? obj.effort_tag : "⏱️ 1분 소요";

  const validTraps = ["SAFE", "CAUTION", "TRAP"];
  const rawTrap = String(obj.trap_level || "").toUpperCase().trim();
  const trapLevel = validTraps.includes(rawTrap) ? rawTrap : "CAUTION";

  // TRAP 판정이나 순지출/추첨 문구가 있으면 real_worth 강제 0 처리
  if (trapLevel === "TRAP" || /순지출|추첨|0원/.test(realClaim)) {
    realWorth = 0;
  }

  const steps = rawSteps.slice(0, 4);
  if (tier === "TIER_1" && isDeepLink) {
    steps[0] = "하단 버튼을 눌러 공식 판매 페이지로 이동합니다.";
  } else {
    steps[0] = "하단 버튼을 눌러 공식 이벤트/상품 안내 페이지로 이동합니다.";
  }

  return {
    title,
    structured: {
      benefit_badge: benefitBadge || "특가 혜택",
      hype_claim: hypeClaim || "표기 혜택",
      real_claim: realClaim || (realWorth > 0 ? `+${realWorth.toLocaleString()}원` : "조건 확인"),
      real_worth: realWorth,
      effort_tag: effortTag,
      trap_level: trapLevel,
      benefit_summary: benefitSummary,
      how_to_do: howToDo,
      catch_note: catchNote,
      steps,
    },
  };
}

async function callGeminiModel(model, prompt, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
      },
    }),
  });
}

async function refineWithGemini(item, tier, isDeepLink, env, errors) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    errors.push("GEMINI_API_KEY 미설정으로 구조화 요약 생성을 건너뜁니다.");
    return null;
  }

  const prompt = buildGeminiPrompt(item, tier, isDeepLink);
  const models = ["gemini-2.5-flash-lite", "gemini-2.0-flash"];

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const resp = await callGeminiModel(model, prompt, apiKey);
      if (resp.status === 503 && i === 0) {
        errors.push(`Gemini ${model} 503 -> ${models[1]} 재시도`);
        continue;
      }
      if (!resp.ok) {
        errors.push(`Gemini ${model} 실패 (${resp.status})`);
        if (i === 0) continue;
        return null;
      }
      const data = await resp.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const cleanedJson = stripMarkdownCodeFence(rawText);
      if (cleanedJson === "null") return null;
      const parsed = JSON.parse(cleanedJson);
      if (parsed === null) return null;
      const validated = validateStructuredJson(parsed, tier, isDeepLink);
      if (!validated) {
        errors.push(`Gemini ${model} 구조화 JSON 검증 실패 (${item.title.slice(0, 15)})`);
        if (i === 0) continue;
        return null;
      }
      return validated;
    } catch (err) {
      errors.push(`Gemini ${model} 파싱/호출 오류: ${err.message || String(err)}`);
      if (i === 0) continue;
      return null;
    }
  }

  return null;
}

// =========================================================
// 라이브 X-레이 스캐너 API (POST /api/scan)
// =========================================================
async function handleLiveScan(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  if (!checkScanRateLimit(ip)) {
    return Response.json(
      { ok: false, error: "요청이 너무 많습니다. 1분 후 다시 시도해 주세요." },
      { status: 429 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const rawInput = String(body.input || body.text || body.url || "").trim();
  if (!rawInput) {
    return Response.json({ ok: false, error: "분석할 URL 또는 홍보 문구를 입력해 주세요." }, { status: 400 });
  }

  let extractedUrl = "";
  const urlMatch = rawInput.match(/https?:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    extractedUrl = normalizeUrl(urlMatch[0]);
  }

  let pageSnippet = "";
  let blockedBySite = false;

  if (extractedUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(extractedUrl, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; DealScannerBot/1.0)",
          Accept: "text/html,application/xhtml+xml,text/plain",
        },
      });
      if (resp.status === 403 || resp.status === 401 || resp.status === 429) {
        blockedBySite = true;
      } else if (resp.ok) {
        const html = await resp.text();
        pageSnippet = cleanText(html).slice(0, 2200);
      }
    } catch (_) {
      // 타임아웃 또는 접근 차단 시 텍스트만으로 분석 계속
      if (!rawInput.replace(urlMatch[0], "").trim()) {
        blockedBySite = true;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const textForAnalysis = `${rawInput}\n${pageSnippet}`.trim();
  const apiKey = env.GEMINI_API_KEY;

  if (!apiKey) {
    // 키 미설정 시 휴리스틱 폴백
    const isTrap = /(자동결제|정기결제|무료체험|7일\s*후|유료\s*멤버십|추첨)/.test(textForAnalysis);
    return Response.json({
      ok: true,
      verdict: isTrap ? "TRAP" : "CAUTION",
      hype_claim: "표기 혜택 확인",
      real_claim: isTrap ? "자동결제/조건 주의" : "세부 조건 확인 필요",
      real_worth: 0,
      effort_tag: "⏱️ 1분 소요",
      catch_note: isTrap
        ? "무료체험 종료 후 자동결제 전환 또는 추첨 조건이 포함되어 있는지 반드시 확인하세요."
        : "실제 결제 금액과 쿠폰 적용 조건을 원문에서 다시 확인하세요.",
      benefit_summary: rawInput.slice(0, 120),
      safeUrl: "",
    });
  }

  const prompt = `당신은 과장 광고와 숨은 함정을 냉정하게 해부하는 '딜스캐너(DealScanner)' 라이브 X-레이 판독기입니다.
사용자가 입력한 URL/홍보 문구/약관을 정밀 분석하여 아래 JSON 스키마로만 응답하세요.

[판독 기준]
- verdict: 반드시 "SAFE", "CAUTION", "TRAP", "NOT_A_DEAL", "BLOCKED_BY_SITE" 중 하나
  * "SAFE": 자동결제/유료멤버십/과도한 조건 없이 즉시 확정 혜택을 챙길 수 있는 클린 딜
  * "CAUTION": 선착순, 특정 카드사 한정, 최소 결제액 등 유의해야 할 조건이 있는 딜
  * "TRAP": 무료체험 후 자동결제 전환, 유료 멤버십 필수, 추첨형 과장 광고, 순지출(결제액>혜택) 함정
  * "NOT_A_DEAL": 단순 뉴스·후기·잡담 등 할인/이벤트 정보가 아님
  * "BLOCKED_BY_SITE": 사이트 접근 차단으로 인해 텍스트 정보가 부족해 판독 불가
- hype_claim: 18자 이내. 광고가 내세우는 가장 자극적인 미끼 문구/수치
- real_claim: 18자 이내. 조건과 비용을 감안한 현실 팩트
- real_worth: 정수(원 단위). 실제 보장 순이득만 기록 (TRAP, 추첨, 순지출, 불명확 시 0)
- effort_tag: "⚡ 15초 컷" | "⏱️ 1분 소요" | "📝 3분+ 인증"
- catch_note: 숨은 함정·주의사항 핵심 1문장
- benefit_summary: 객관적 핵심 요약 1문장

[입력 데이터]
- URL: ${extractedUrl || "없음"}
- 사이트 차단 여부: ${blockedBySite ? "차단됨" : "정상"}
- 원문 텍스트: ${textForAnalysis.slice(0, 2800)}

[출력 JSON 스키마]
{
  "verdict": "CAUTION",
  "hype_claim": "",
  "real_claim": "",
  "real_worth": 0,
  "effort_tag": "⏱️ 1분 소요",
  "catch_note": "",
  "benefit_summary": ""
}`;

  const models = ["gemini-2.5-flash-lite", "gemini-2.0-flash"];
  for (const model of models) {
    try {
      const resp = await callGeminiModel(model, prompt, apiKey);
      if (!resp.ok) continue;
      const data = await resp.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const parsed = JSON.parse(stripMarkdownCodeFence(rawText));

      const validVerdicts = ["SAFE", "CAUTION", "TRAP", "NOT_A_DEAL", "BLOCKED_BY_SITE"];
      let verdict = validVerdicts.includes(String(parsed.verdict || "").toUpperCase())
        ? String(parsed.verdict).toUpperCase()
        : (blockedBySite ? "BLOCKED_BY_SITE" : "CAUTION");

      const hypeClaim = truncateByWord(cleanText(parsed.hype_claim || "표기 혜택"), 18);
      const realClaim = truncateByWord(cleanText(parsed.real_claim || "조건 확인 필요"), 18);
      const catchNote = cleanText(parsed.catch_note || "");
      const benefitSummary = cleanText(parsed.benefit_summary || rawInput.slice(0, 120));
      const parsedWorth = Number(String(parsed.real_worth ?? 0).replace(/[^\d]/g, ""));
      const realWorth = (verdict === "TRAP" || verdict === "NOT_A_DEAL" || verdict === "BLOCKED_BY_SITE")
        ? 0
        : (Number.isFinite(parsedWorth) ? Math.round(parsedWorth) : 0);

      // SAFE이고 URL이 있을 때만 AFFILIATE_RULES 매칭 후 safeUrl 반환
      let safeUrl = "";
      if (verdict === "SAFE" && extractedUrl) {
        safeUrl = matchAffiliateLink(extractedUrl) || extractedUrl;
      }

      return Response.json({
        ok: true,
        verdict,
        hype_claim: hypeClaim,
        real_claim: realClaim,
        real_worth: realWorth,
        effort_tag: parsed.effort_tag || "⏱️ 1분 소요",
        catch_note: catchNote,
        benefit_summary: benefitSummary,
        safeUrl,
      });
    } catch (_) {
      continue;
    }
  }

  return Response.json({
    ok: false,
    verdict: blockedBySite ? "BLOCKED_BY_SITE" : "CAUTION",
    error: "AI 판독 서버 응답이 지연되고 있습니다. 잠시 후 다시 시도해 주세요.",
  }, { status: 502 });
}

// =========================================================
// Supabase REST 헬퍼
// =========================================================
function supabaseHeaders(env, extra = {}) {
  return {
    apikey: env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function getTodayAutoPostCount(env) {
  const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const nowKst = new Date(Date.now() + KST_OFFSET_MS);
  const startOfKstDayUtcMs = Date.UTC(
    nowKst.getUTCFullYear(),
    nowKst.getUTCMonth(),
    nowKst.getUTCDate(),
    0, 0, 0, 0
  ) - KST_OFFSET_MS;
  const startOfKstDayIso = new Date(startOfKstDayUtcMs).toISOString();
  const url = `${getSupabaseUrl(env)}/rest/v1/saving_posts?select=id&is_pinned=eq.false&published_at=gte.${encodeURIComponent(startOfKstDayIso)}`;
  const resp = await fetch(url, { headers: supabaseHeaders(env) });
  if (!resp.ok) return 0;
  const rows = await resp.json();
  return Array.isArray(rows) ? rows.length : 0;
}

async function cleanupOldRadar(env, errors) {
  try {
    // 레이더 자동 삭제 주기 30일 통일
    const cutoffIso = new Date(Date.now() - THIRTY_DAYS_MS).toISOString();
    await fetch(`${getSupabaseUrl(env)}/rest/v1/saving_radar?last_seen_at=lt.${encodeURIComponent(cutoffIso)}`, {
      method: "DELETE",
      headers: supabaseHeaders(env),
    });
  } catch (err) {
    errors.push(`RADAR 정리 예외: ${err.message || String(err)}`);
  }
}

async function recordRadarHit(env, serviceName, sampleUrl, errors) {
  try {
    const baseUrl = getSupabaseUrl(env);
    const cleanName = truncateByWord(cleanText(serviceName || "미분류 추천인 이벤트"), 40);
    const searchUrl = `${baseUrl}/rest/v1/saving_radar?select=id,hit_count,first_seen_at,last_seen_at,alerted_at&service_name=eq.${encodeURIComponent(cleanName)}&limit=1`;
    const getResp = await fetch(searchUrl, { headers: supabaseHeaders(env) });
    const existing = getResp.ok ? await getResp.json() : [];
    const nowIso = new Date().toISOString();

    if (Array.isArray(existing) && existing.length > 0) {
      const row = existing[0];
      const within14d = Date.now() - Date.parse(row.first_seen_at || nowIso) <= FOURTEEN_DAYS_MS;
      const nextCount = within14d ? Number(row.hit_count || 1) + 1 : 1;
      const nextFirst = within14d ? row.first_seen_at : nowIso;

      await fetch(`${baseUrl}/rest/v1/saving_radar?id=eq.${encodeURIComponent(row.id)}`, {
        method: "PATCH",
        headers: supabaseHeaders(env),
        body: JSON.stringify({
          hit_count: nextCount,
          first_seen_at: nextFirst,
          last_seen_at: nowIso,
          sample_url: sampleUrl || undefined,
        }),
      });

      if (nextCount >= 3 && !row.alerted_at) {
        await sendTelegramRadarAlert(env, cleanName, nextCount, sampleUrl);
        await fetch(`${baseUrl}/rest/v1/saving_radar?id=eq.${encodeURIComponent(row.id)}`, {
          method: "PATCH",
          headers: supabaseHeaders(env),
          body: JSON.stringify({ alerted_at: nowIso }),
        });
      }
      return true;
    }

    await fetch(`${baseUrl}/rest/v1/saving_radar`, {
      method: "POST",
      headers: supabaseHeaders(env),
      body: JSON.stringify({
        service_name: cleanName,
        sample_url: sampleUrl || "",
        hit_count: 1,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
      }),
    });
    return true;
  } catch (err) {
    errors.push(`RADAR 저장 실패: ${err.message || String(err)}`);
    return false;
  }
}

async function sendTelegramRadarAlert(env, serviceName, hitCount, sampleUrl) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const label = env.RADAR_SITE_LABEL || "KR";
  const text = `[RADAR ${label}] 14일 내 ${hitCount}회 감지\n• 서비스: ${serviceName}\n• 샘플: ${sampleUrl || "없음"}\n→ 관리자 페이지에서 수동 TIER_1 고정글 검토`;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text,
        disable_web_page_preview: true,
      }),
    });
  } catch (_) {}
}

// =========================================================
// 메인 수집 파이프라인 (품질 필터링 강화)
// =========================================================
async function runCrawlPipeline(env) {
  const errors = [];
  const supabaseUrl = getSupabaseUrl(env);
  if (!supabaseUrl || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return { ok: false, rawCount: 0, saved: 0, radar: 0, remainingQuota: 0, errors: ["Supabase 환경변수 누락"] };
  }

  if (Math.random() < 0.2) {
    await cleanupOldRadar(env, errors);
  }

  const todayCount = await getTodayAutoPostCount(env);
  let remainingQuota = Math.max(0, MAX_DAILY_AUTO_POSTS - todayCount);

  // 시작 시 Supabase에서 최근 origin_url 목록을 단 1회 fetch로 조회 (중복 접속 방지)
  const existingUrls = new Set();
  try {
    const existResp = await fetch(`${supabaseUrl}/rest/v1/saving_posts?select=origin_url&order=published_at.desc&limit=300`, {
      headers: supabaseHeaders(env),
    });
    if (existResp.ok) {
      const rows = await existResp.json();
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r.origin_url) existingUrls.add(normalizeUrl(r.origin_url) || r.origin_url);
        }
      }
    }
  } catch (_) {}

  const rawItems = await fetchRssFeedItems(errors);
  const seenUrls = new Set();
  const mallBatchCounter = new Map();

  let radarCount = 0;
  let candidateAttempts = 0;
  const tier1Candidates = [];
  const tier2Candidates = [];

  for (const raw of rawItems) {
    // 서브요청 50회 한도 방어: 실행당 최대 10건만 원문 추출 시도
    if (candidateAttempts >= MAX_CANDIDATES_PER_RUN) break;

    let cleanUrl = normalizeUrl(raw.link);
    if (!cleanUrl || seenUrls.has(cleanUrl) || existingUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);

    // 데드 코드 버그 수정: rss 피드 7일 경과 글 정상 필터링
    if ((raw._sourceType === "rss" || raw._sourceType === "blog") && isOlderThanSevenDays(raw.pubDate)) {
      continue;
    }

    let title = cleanText(raw.title);
    let description = cleanText(raw.description);
    if (raw._sourceType === "shop" && raw.mallName) {
      title = `[${raw.mallName}] ${title}`;
      if (raw.lprice) {
        description = `최저가 ${Number(raw.lprice).toLocaleString()}원 ${description}`.trim();
      }
    }
    if (!title) continue;

    if (isReferralPost(title, description)) {
      if (radarCount < MAX_RADAR_HITS_PER_RUN) {
        const ok = await recordRadarHit(env, title, cleanUrl, errors);
        if (ok) radarCount++;
      }
      continue;
    }

    if (
      isExcludedItem(title, description, cleanUrl) ||
      isLowValueItem(title, description) ||
      !hasConcreteBenefit(title, description)
    ) {
      continue;
    }

    const mallKey = String(raw.mallName || "").trim();
    if (mallKey) {
      const cnt = mallBatchCounter.get(mallKey) || 0;
      if (cnt >= MAX_PER_MALL_PER_BATCH) continue;
      mallBatchCounter.set(mallKey, cnt + 1);
    }

    candidateAttempts++;
    // 본문에서 공식 상점·서비스·이벤트 직링크 추출 (수집처만 남으면 DROP)
    const extractedMerchantUrl = await extractMerchantUrl(cleanUrl);
    if (!extractedMerchantUrl || existingUrls.has(extractedMerchantUrl)) {
      continue;
    }
    cleanUrl = extractedMerchantUrl;

    const category = classifyCategory(title, description, raw._sourceType);

    // TIER_1, TIER_2 모두 '즉시 지급(포인트·쿠폰)'이 아닌 경우 루트 도메인(/) 차단
    if (category !== "즉시 지급(포인트·쿠폰)" && isRootPathUrl(cleanUrl)) {
      continue;
    }

    const matchedAffiliateUrl = matchAffiliateLink(cleanUrl, raw.mallName);
    const isFixedShortLink = Boolean(matchedAffiliateUrl && matchedAffiliateUrl.includes("bitl.bz/"));
    const isNoDeepLink = Boolean(matchedAffiliateUrl && matchedAffiliateUrl.includes("&l=0000"));
    const isDeepLink = Boolean(matchedAffiliateUrl && matchedAffiliateUrl.includes("tu="));

    let affiliateUrl = "";
    let tier = "TIER_2";

    if (isDeepLink) {
      affiliateUrl = matchedAffiliateUrl;
      tier = "TIER_1";
    } else if (isNoDeepLink) {
      // 딥링크 미지원 상점(&l=0000)은 원문 상세 URL 유지한 채 TIER_2
      affiliateUrl = "";
      tier = "TIER_2";
    } else if (isFixedShortLink && category === "특가 핫딜") {
      // 개별 상품이 필요한 특가 핫딜에는 메인으로 보내는 고정 단축 링크(bitl.bz) 강제 적용 금지
      affiliateUrl = "";
      tier = "TIER_2";
    } else if (matchedAffiliateUrl) {
      affiliateUrl = matchedAffiliateUrl;
      tier = "TIER_1";
    }

    const candidate = {
      title,
      description,
      origin_url: cleanUrl,
      affiliate_url: affiliateUrl || "",
      tier,
      isDeepLink: isDeepLink,
      category,
      _sourceType: raw._sourceType || "rss",
    };

    if (tier === "TIER_1") tier1Candidates.push(candidate);
    else tier2Candidates.push(candidate);
  }

  const orderedCandidates = [...tier1Candidates, ...tier2Candidates];
  let savedCount = 0;
  const maxAttempts = remainingQuota + 3;
  let attempts = 0;

  if (remainingQuota > 0) {
    for (const candidate of orderedCandidates) {
      if (remainingQuota <= 0 || attempts >= maxAttempts) break;
      attempts++;

      const refined = await refineWithGemini(candidate, candidate.tier, candidate.isDeepLink, env, errors);
      if (!refined) continue;

      try {
        const resp = await fetch(`${supabaseUrl}/rest/v1/saving_posts`, {
          method: "POST",
          headers: supabaseHeaders(env, { Prefer: "return=minimal,resolution=ignore-duplicates" }),
          body: JSON.stringify({
            title: refined.title,
            description: JSON.stringify(refined.structured),
            origin_url: candidate.origin_url,
            affiliate_url: candidate.affiliate_url || null,
            tier: candidate.tier,
            category: candidate.category,
            is_pinned: false,
            published_at: new Date().toISOString(),
          }),
        });
        if (!resp.ok) {
          const errText = await resp.text();
          errors.push(`DB 저장 실패 (${resp.status}): ${errText.slice(0, 120)}`);
          continue;
        }
        savedCount++;
        remainingQuota--;
      } catch (err) {
        errors.push(`DB 저장 예외: ${err.message || String(err)}`);
      }
    }
  }

  return {
    ok: true,
    rawCount: rawItems.length,
    saved: savedCount,
    radar: radarCount,
    remainingQuota,
    errors,
  };
}

// =========================================================
// 관리자 인증
// =========================================================
function getExpectedSessionToken(env) {
  if (env.ADMIN_TOKEN) return env.ADMIN_TOKEN;
  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
    return btoa(`${env.ADMIN_EMAIL}:${env.ADMIN_PASSWORD}`);
  }
  return "";
}

function verifyAdminAuth(request, env) {
  const expected = getExpectedSessionToken(env);
  if (!expected) return true;
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return token === expected;
}

// =========================================================
// SSR 메인 HTML
// =========================================================
function escapeHtmlSsr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function handleMainSsr(request, env) {
  const assetResp = await env.ASSETS.fetch(request);
  let html = await assetResp.text();

  try {
    const url = `${getSupabaseUrl(env)}/rest/v1/saving_posts?select=id,title,description,origin_url,affiliate_url,tier,category,is_pinned,published_at,votes_working,votes_expired&order=is_pinned.desc,published_at.desc&limit=30`;
    const resp = await fetch(url, { headers: supabaseHeaders(env) });
    if (resp.ok) {
      const posts = await resp.json();
      if (Array.isArray(posts) && posts.length > 0) {
        const ssrCards = posts.slice(0, 10).map((ev) => {
          const summary = getSummaryTextForSsr(ev.description);
          return `<article class="card"><h2 class="c-title">${escapeHtmlSsr(ev.title)}</h2><p>${escapeHtmlSsr(summary)}</p></article>`;
        }).join("");
        html = html.replace("<!--SSR_POSTS_PLACEHOLDER-->", ssrCards);
      }
    }
  } catch (_) {}

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

// =========================================================
// Sitemap
// =========================================================
async function handleSitemap(request, env) {
  const origin = new URL(request.url).origin;
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    `  <url><loc>${origin}/</loc></url>`,
  ];
  try {
    const cutoffIso = new Date(Date.now() - SEVEN_DAYS_MS).toISOString();
    const url = `${getSupabaseUrl(env)}/rest/v1/saving_posts?select=id,published_at,is_pinned&or=(is_pinned.eq.true,published_at.gte.${encodeURIComponent(cutoffIso)})&limit=200`;
    const resp = await fetch(url, { headers: supabaseHeaders(env) });
    if (resp.ok) {
      const rows = await resp.json();
      for (const r of rows) {
        lines.push(`  <url><loc>${origin}/?post=${encodeURIComponent(r.id)}</loc></url>`);
      }
    }
  } catch (_) {}
  lines.push(`</urlset>`);
  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
}

// =========================================================
// Fetch & Scheduled 핸들러
// =========================================================
export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCrawlPipeline(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/config") {
      return Response.json({
        benefitTipUrl1: env.COUPANG_PARTNERS_SIMPLE_URL || "https://link.coupang.com/a/jUEpC7FpOC",
        contactEmail: env.CONTACT_EMAIL || "tapifykit@gmail.com",
      });
    }

    if (path === "/api/scan" && request.method === "POST") {
      return handleLiveScan(request, env);
    }

    if (path === "/api/vote" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const id = String(body.id || "").trim();
        const type = String(body.type || "").trim();
        const prevType = String(body.prevType || "").trim();
        if (!id || (type !== "up" && type !== "down")) {
          return Response.json({ ok: false, error: "Invalid vote request" }, { status: 400 });
        }

        const baseUrl = getSupabaseUrl(env);
        const getResp = await fetch(
          `${baseUrl}/rest/v1/saving_posts?select=id,votes_working,votes_expired&id=eq.${encodeURIComponent(id)}&limit=1`,
          { headers: supabaseHeaders(env) }
        );
        if (!getResp.ok) {
          return Response.json({ ok: false, error: "Failed to fetch post" }, { status: 500 });
        }
        const rows = await getResp.json();
        if (!Array.isArray(rows) || rows.length === 0) {
          return Response.json({ ok: false, error: "Post not found" }, { status: 404 });
        }

        let up = Math.max(0, Number(rows[0].votes_working || 0));
        let down = Math.max(0, Number(rows[0].votes_expired || 0));

        if (prevType === type) {
          if (type === "up") up = Math.max(0, up - 1);
          else down = Math.max(0, down - 1);
        } else {
          if (prevType === "up") up = Math.max(0, up - 1);
          if (prevType === "down") down = Math.max(0, down - 1);
          if (type === "up") up += 1;
          else down += 1;
        }

        const patchResp = await fetch(
          `${baseUrl}/rest/v1/saving_posts?id=eq.${encodeURIComponent(id)}`,
          {
            method: "PATCH",
            headers: supabaseHeaders(env),
            body: JSON.stringify({ votes_working: up, votes_expired: down }),
          }
        );
        if (!patchResp.ok) {
          return Response.json({ ok: false, error: "Failed to update vote" }, { status: 500 });
        }

        return Response.json({
          ok: true,
          votes_working: up,
          votes_expired: down,
          activeVote: prevType === type ? "" : type,
        });
      } catch (err) {
        return Response.json({ ok: false, error: err.message || String(err) }, { status: 500 });
      }
    }

    if (path === "/sitemap.xml") {
      return handleSitemap(request, env);
    }

    if (path === "/api/admin/login" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const expected = getExpectedSessionToken(env);
      if (!expected) {
        return Response.json({ ok: true, sessionToken: "" });
      }
      if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
        if (body.email === env.ADMIN_EMAIL && body.password === env.ADMIN_PASSWORD) {
          return Response.json({ ok: true, sessionToken: expected });
        }
        return Response.json({ ok: false, error: "이메일 또는 비밀번호가 일치하지 않습니다." }, { status: 401 });
      }
      if (body.password === env.ADMIN_TOKEN || body.token === env.ADMIN_TOKEN) {
        return Response.json({ ok: true, sessionToken: env.ADMIN_TOKEN });
      }
      return Response.json({ ok: false, error: "인증 정보가 일치하지 않습니다." }, { status: 401 });
    }

    if (path === "/api/run-crawl" && request.method === "POST") {
      if (!verifyAdminAuth(request, env)) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const res = await runCrawlPipeline(env);
      return Response.json(res);
    }

    if (path === "/api/admin/overview" && request.method === "GET") {
      if (!verifyAdminAuth(request, env)) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      try {
        const baseUrl = getSupabaseUrl(env);
        const todayCount = await getTodayAutoPostCount(env);
        const remainingQuota = Math.max(0, MAX_DAILY_AUTO_POSTS - todayCount);

        const [radarResp, postsResp] = await Promise.all([
          fetch(`${baseUrl}/rest/v1/saving_radar?select=*&order=last_seen_at.desc&limit=50`, {
            headers: supabaseHeaders(env),
          }),
          fetch(`${baseUrl}/rest/v1/saving_posts?select=id,title,category,tier,is_pinned,origin_url,affiliate_url,published_at&order=is_pinned.desc,published_at.desc&limit=50`, {
            headers: supabaseHeaders(env),
          }),
        ]);

        return Response.json({
          ok: true,
          todayCount,
          remainingQuota,
          radar: radarResp.ok ? await radarResp.json() : [],
          posts: postsResp.ok ? await postsResp.json() : [],
        });
      } catch (err) {
        return Response.json({ ok: false, error: err.message || String(err) }, { status: 500 });
      }
    }

    if (path === "/api/admin/posts" && request.method === "POST") {
      if (!verifyAdminAuth(request, env)) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const body = await request.json().catch(() => ({}));
      const affiliate = String(body.affiliate_url || "").trim();
      const rawTrap = String(body.trap_level || "").toUpperCase().trim();
      const trapLevel = ["SAFE", "CAUTION", "TRAP"].includes(rawTrap) ? rawTrap : "SAFE";
      const rawDesc = String(body.description || "").trim();
      const tier = affiliate ? "TIER_1" : "TIER_2";

      let finalDescription = rawDesc;
      try {
        const parsed = JSON.parse(rawDesc);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsed.trap_level = trapLevel;
          finalDescription = JSON.stringify(parsed);
        } else {
          finalDescription = JSON.stringify({
            benefit_summary: rawDesc || "상세 혜택은 이동 페이지에서 확인하세요.",
            how_to_do: tier === "TIER_1"
              ? "하단 버튼으로 공식 혜택 페이지에 접속해 참여 조건을 확인합니다."
              : "하단 버튼으로 원문 안내 페이지에 접속해 조건을 확인 후 참여합니다.",
            catch_note: "",
            hype_claim: "운영자 직접 선별",
            real_claim: "검증된 공식 혜택",
            trap_level: trapLevel,
          });
        }
      } catch (_) {
        finalDescription = JSON.stringify({
          benefit_summary: rawDesc || "상세 혜택은 이동 페이지에서 확인하세요.",
          how_to_do: tier === "TIER_1"
            ? "하단 버튼으로 공식 혜택 페이지에 접속해 참여 조건을 확인합니다."
            : "하단 버튼으로 원문 안내 페이지에 접속해 조건을 확인 후 참여합니다.",
          catch_note: "",
          hype_claim: "운영자 직접 선별",
          real_claim: "검증된 공식 혜택",
          trap_level: trapLevel,
        });
      }

      const resp = await fetch(`${getSupabaseUrl(env)}/rest/v1/saving_posts`, {
        method: "POST",
        headers: supabaseHeaders(env),
        body: JSON.stringify({
          title: String(body.title || "").trim(),
          category: String(body.category || "즉시 지급(포인트·쿠폰)"),
          affiliate_url: affiliate || null,
          origin_url: String(body.origin_url || affiliate || "").trim(),
          description: finalDescription,
          tier,
          is_pinned: Boolean(body.is_pinned),
          published_at: new Date().toISOString(),
        }),
      });
      if (!resp.ok) {
        return Response.json({ ok: false, error: await resp.text() }, { status: resp.status });
      }
      return Response.json({ ok: true });
    }

    if (path.startsWith("/api/admin/posts/")) {
      if (!verifyAdminAuth(request, env)) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const id = decodeURIComponent(path.replace("/api/admin/posts/", ""));
      if (request.method === "PATCH") {
        const body = await request.json().catch(() => ({}));
        const resp = await fetch(`${getSupabaseUrl(env)}/rest/v1/saving_posts?id=eq.${encodeURIComponent(id)}`, {
          method: "PATCH",
          headers: supabaseHeaders(env),
          body: JSON.stringify({ is_pinned: Boolean(body.is_pinned) }),
        });
        return Response.json({ ok: resp.ok });
      }
      if (request.method === "DELETE") {
        const resp = await fetch(`${getSupabaseUrl(env)}/rest/v1/saving_posts?id=eq.${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: supabaseHeaders(env),
        });
        return Response.json({ ok: resp.ok });
      }
    }

    if (path === "/" || path === "/index.html") {
      return handleMainSsr(request, env);
    }

    return env.ASSETS.fetch(request);
  },
};
