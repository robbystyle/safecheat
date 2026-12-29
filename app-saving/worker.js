// app-saving Cloudflare Worker (KR)
// 기존 DB 스키마(saving_posts, saving_radar) 및 1~13번 운영 규칙 100% 유지
// - 하루 자동 게시 상한 8건 (TIER_1 우선 -> 잔여 슬롯 TIER_2)
// - is_pinned 고정글 보호, 7일 경과 noindex,follow 및 사이트맵 제외
// - RADAR 14일 내 3회 감지 시 텔레그램 알림
// - 블로그 + 웹문서 병행 수집, 후기/가이드 잡글 필터(EXCLUDE_REGEX) 강화
// - Gemini 구조화 JSON 생성(title, benefit_badge, benefit_summary, how_to_do, catch_note, steps[4])
// - Gemini 1·2차 모두 실패 시 불량 원문 게시 차단(skip) 및 후순위 후보 승계
// - 관리자 이메일/비밀번호 로그인 및 관리 API 유지

const MAX_DAILY_AUTO_POSTS = 8;
const MAX_PER_MALL_PER_BATCH = 2;
const MAX_RADAR_HITS_PER_RUN = 5;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

// Cloudflare 변수 초기화 시에도 DB 연결을 보호하기 위한 기본 URL 폴백
const DEFAULT_SUPABASE_URL = "https://bowszbimobrplpjjduvi.supabase.co";

// 네이버 API 허브 기본 검색어 (블로그 3개: subrequest 50회 제한 준수)
const DEFAULT_NAVER_QUERIES = [
  "신규가입 이벤트 포인트 지급",
  "앱테크 추천인 초대 이벤트",
  "계좌개설 카드 발급 이벤트 현금",
];

// 네이버 웹문서 검색 전용 쇼핑·여행 기획전 쿼리 (웹문서 4개: 블로그 3 + 웹 4 = 총 7회)
const DEFAULT_WEB_QUERIES = [
  "오늘의 특가 타임딜 기획전",
  "항공권 숙소 특가 프로모션 할인",
  "브랜드데이 원데이 특가 세일",
  "온라인 최저가 핫딜 쿠폰",
];

// 구체적 혜택(숫자·보상) 존재 여부 검증 정규식 (맹탕 글 제외용)
const CONCRETE_BENEFIT_REGEX = /(\d[\d,.]*\s*(원|%|퍼센트|포인트|P|캐시|만원|천원|배|장)|할인권|기프티콘|커피|치킨|상품권|적립금\s*\d)/i;

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

// 네이버 API 허브 기본 검색어 (블로그용: 앱테크/추천인 RADAR 및 일반 혜택)
const DEFAULT_NAVER_QUERIES = [
  "신규가입 이벤트 포인트 지급",
  "앱테크 추천인 초대 이벤트",
  "계좌개설 카드 발급 이벤트 현금",
  "선착순 쿠폰 특가 이벤트",
];

// 네이버 웹문서 검색 전용 쇼핑·여행 기획전 쿼리
const DEFAULT_WEB_QUERIES = [
  "오늘의 특가 타임딜 기획전",
  "항공권 숙소 특가 프로모션 할인",
  "브랜드데이 원데이 특가 세일",
  "온라인 최저가 핫딜 쿠폰",
];

// 제휴 도메인 치환 규칙 (1순위: URL 호스트네임 기준)
// 예: "11st.co.kr": (url) => `https://affiliate.example/?u=${encodeURIComponent(url)}`
const AFFILIATE_RULES = {};

// 제휴 쇼핑몰명 치환 규칙 (2순위: mallName 기준)
const AFFILIATE_MALL_RULES = {};

// 타인 추천인 코드 감지 정규식 (공개 게시 금지 -> saving_radar 비공개 적재)
const REFERRAL_KEYWORD_REGEX = /(추천인\s*코드|초대\s*코드|추천\s*링크|초대\s*링크|친구\s*초대|레퍼럴|referral)/i;

// 저단가(퀴즈·출석체크·소액 포인트) 제외 필터
const LOW_VALUE_REGEX = /(퀴즈|정답|출석\s*체크|출첵|1원|10원|50원|100원\s*지급|만보기\s*걷기)/i;

// 후기·가이드성 정보성 잡글 수집 단계 제외 필터
const EXCLUDE_REGEX = /(단점|사는\s*법|후기|내돈내산|솔직|비교정리|총정리)/i;

// =========================================================
// 유틸리티: HTML 제거, 1차 정제, 길이 절단, JSON 파싱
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
    .replace(/%[0-9A-Fa-f]?/g, " ")
    .replace(/""|''/g, " ")
    .replace(/#\S+/g, " ")
    .replace(/[★☆※■□◆◇▶▷◀◁●○◎★]+/g, " ")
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

function truncateBySentence(str, maxLen = 100) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  const sliced = s.slice(0, maxLen);
  const lastDot = sliced.lastIndexOf(".");
  if (lastDot >= 20) {
    return sliced.slice(0, lastDot + 1).trim();
  }
  return truncateByWord(s, maxLen);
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

function isExcludedItem(title, description) {
  const combined = `${title || ""} ${description || ""}`;
  return EXCLUDE_REGEX.test(combined);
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
  // 네이버 블로그 YYYYMMDD 형식 처리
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
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    u.hash = "";
    return u.toString();
  } catch (_) {
    return "";
  }
}

function matchAffiliateLink(cleanUrl, mallName = "") {
  if (cleanUrl) {
    try {
      const host = new URL(cleanUrl).hostname.replace(/^www\./, "").toLowerCase();
      for (const [domain, builder] of Object.entries(AFFILIATE_RULES)) {
        const d = domain.replace(/^www\./, "").toLowerCase();
        if (host === d || host.endsWith(`.${d}`)) {
          const built = typeof builder === "function" ? builder(cleanUrl) : builder;
          if (built) return built;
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

// =========================================================
// 네이버 API 허브 병행 수집 (블로그 + 웹문서)
// =========================================================
async function fetchNaverHubItems(env, errors) {
  const results = [];

  // 1) 커스텀 NAVER_API_HUB_URL이 있으면 우선 사용
  if (env.NAVER_API_HUB_URL) {
    try {
      const resp = await fetch(env.NAVER_API_HUB_URL, {
        headers: { Accept: "application/json" },
      });
      if (!resp.ok) {
        errors.push(`NAVER_API_HUB_URL 실패 (${resp.status})`);
        return results;
      }
      const data = await resp.json();
      const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
      for (const it of items) {
        results.push({
          title: it.title || "",
          description: it.description || "",
          link: it.originallink || it.link || "",
          pubDate: it.pubDate || it.postdate || "",
          mallName: it.mallName || "",
          lprice: it.lprice || "",
          _sourceType: it._sourceType || "blog",
        });
      }
      return results;
    } catch (err) {
      errors.push(`NAVER_API_HUB_URL 예외: ${err.message || String(err)}`);
      return results;
    }
  }

  // 2) NCP 직접 호출 (NAVER_CLIENT_ID / NAVER_CLIENT_SECRET)
  if (!env.NAVER_CLIENT_ID || !env.NAVER_CLIENT_SECRET) {
    errors.push("NAVER_API_HUB_URL 또는 NAVER_CLIENT_ID/NAVER_CLIENT_SECRET 환경변수가 설정되지 않았습니다.");
    return results;
  }

  const headers = {
    "x-ncp-apigw-api-key-id": env.NAVER_CLIENT_ID,
    "x-ncp-apigw-api-key": env.NAVER_CLIENT_SECRET,
    Accept: "application/json",
  };

  const fetchBatch = async (endpoint, queries, sourceType, extraParams = {}) => {
    for (const q of queries) {
      try {
        const params = new URLSearchParams({
          query: q,
          display: "10",
          ...extraParams,
        });
        const resp = await fetch(`${endpoint}?${params.toString()}`, { headers });
        if (!resp.ok) {
          errors.push(`네이버 ${sourceType} 조회 실패 (${resp.status}): ${q}`);
          continue;
        }
        const data = await resp.json();
        const items = Array.isArray(data?.items) ? data.items : [];
        for (const it of items) {
          results.push({
            title: it.title || "",
            description: it.description || "",
            link: it.link || it.originallink || "",
            pubDate: it.postdate || it.pubDate || "",
            mallName: it.mallName || "",
            lprice: it.lprice || "",
            _sourceType: sourceType,
          });
        }
      } catch (err) {
        errors.push(`네이버 ${sourceType} 예외 (${q}): ${err.message || String(err)}`);
      }
    }
  };

  await fetchBatch("https://naverapihub.apigw.ntruss.com/search/v1/blog", DEFAULT_NAVER_QUERIES, "blog", {
    sort: "date",
  });
  // subrequest 50회 제한을 위해 웹문서는 전용 4개 쿼리만 호출 (블로그 3 + 웹 4 = 총 7회)
  await fetchBatch("https://naverapihub.apigw.ntruss.com/search/v1/webkr", DEFAULT_WEB_QUERIES, "web");

  return results;
}

// =========================================================
// Gemini 2단계 구조화 JSON 생성 (실패 시 skip)
// =========================================================
function stripMarkdownCodeFence(text) {
  let s = String(text || "").trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  return s;
}

function buildGeminiPrompt(item, tier) {
  const tierRule = tier === "TIER_1"
    ? `- 이 글은 TIER_1(제휴 링크 치환 완료)입니다.
  * steps의 1단계는 반드시 "하단 '제휴몰 특가 바로가기' 버튼을 눌러 공식 판매 페이지로 이동합니다." 로 시작하세요.
  * 2~4단계는 해당 쇼핑몰/여행사에서 상품 선택, 쿠폰 적용, 결제하는 흐름으로 작성하세요.
  * steps 어디에도 '원문 게시글', '블로그' 같은 단어를 절대 사용하지 마세요.`
    : `- 이 글은 TIER_2(일반 원문 글)입니다.
  * steps의 1단계는 반드시 "하단 '원문 혜택 확인하기' 버튼을 눌러 원문 안내 페이지로 이동합니다." 로 시작하세요.
  * 2~4단계는 이벤트 조건 확인, 참여/신청, 혜택 확인 흐름으로 작성하세요.`;

  return `당신은 할인·특가·앱테크 큐레이션 에디터입니다.
아래 원문 정보를 바탕으로 카드 UI에 바로 넣을 구조화 JSON 객체만 출력하세요. (설명 텍스트·마크다운 코드블록 금지)

[작성 규칙]
1. 원문 블로거/광고주 홍보 말투("~만나보세요", "~서둘러 구매하세요", "추천해요" 등)를 절대 그대로 베끼지 말고, 객관적이고 건조한 큐레이션 안내체로 100% 재작성하세요.
2. 해시태그(#), URL, 과도한 특수기호, 말줄임표(...)를 절대 포함하지 마세요.
3. 퍼센트는 '퍼센트' 대신 '%' 기호를 사용하세요.
4. 만약 원문에서 구체적인 혜택 규모(금액, 할인율, 경품 등)가 불명확하거나 이미 종료된 과거 이벤트로 판단되면 반드시 null 만 출력하세요.
5. 각 필드 규칙:
   - title: 공백 포함 25자 이내의 깔끔한 핵심 혜택 제목 (단어 중간 잘림 금지)
   - benefit_badge: 핵심 할인율·혜택 금액을 10자 이내로 압축한 짧은 강조 태그 (예: "최대 40% 할인", "3,000P 지급", "특가 프로모션")
   - benefit_summary: 핵심 할인율·가격·혜택 금액을 요약한 객관적 1문장
   - how_to_do: 실제 참여·구매 핵심 조건 1문장
   - catch_note: 선착순·재고·기한·조건 등 주의할 점 1문장 (고정 문구 대신 해당 딜에 맞게 작성)
   - steps: 정확히 4개의 문자열 배열
${tierRule}

[원문 데이터]
- 출처유형: ${item._sourceType || "blog"}
- 카테고리: ${item.category}
- 제목: ${item.title}
- 본문 스니펫: ${item.description}

[출력 JSON 스키마]
{
  "title": "",
  "benefit_badge": "",
  "benefit_summary": "",
  "how_to_do": "",
  "catch_note": "",
  "steps": ["", "", "", ""]
}`;
}

function validateStructuredJson(obj, tier) {
  if (!obj || typeof obj !== "object") return null;
  const title = truncateByWord(cleanText(obj.title || ""), 25);
  const benefitBadge = truncateByWord(cleanText(obj.benefit_badge || "특가 혜택"), 12);
  const benefitSummary = cleanText(obj.benefit_summary || "");
  const howToDo = cleanText(obj.how_to_do || "");
  const catchNote = cleanText(obj.catch_note || "");
  const rawSteps = Array.isArray(obj.steps) ? obj.steps.map((s) => cleanText(s)).filter(Boolean) : [];

  if (!title || !benefitSummary || !howToDo || !catchNote || rawSteps.length < 4) {
    return null;
  }

  const steps = rawSteps.slice(0, 4);
  if (tier === "TIER_1") {
    steps[0] = "하단 '제휴몰 특가 바로가기' 버튼을 눌러 공식 판매 페이지로 이동합니다.";
  } else {
    steps[0] = "하단 '원문 혜택 확인하기' 버튼을 눌러 원문 안내 페이지로 이동합니다.";
  }

  return {
    title,
    structured: {
      benefit_badge: benefitBadge || "특가 혜택",
      benefit_summary: benefitSummary,
      how_to_do: howToDo,
      catch_note: catchNote,
      steps,
    },
  };
}

async function callGeminiModel(model, prompt, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: "application/json",
      },
    }),
  });
  return resp;
}

async function refineWithGemini(item, tier, env, errors) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    errors.push("GEMINI_API_KEY 미설정으로 구조화 요약 생성을 건너뜁니다.");
    return null;
  }

  const prompt = buildGeminiPrompt(item, tier);
  const models = ["gemini-3.5-flash-lite", "gemini-3-flash-preview"];

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      const resp = await callGeminiModel(model, prompt, apiKey);
      if (resp.status === 503 && i === 0) {
        errors.push(`Gemini ${model} 503(high demand) -> gemini-3-flash-preview 재시도`);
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
      const parsed = JSON.parse(cleanedJson);
      const validated = validateStructuredJson(parsed, tier);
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
  const startOfUtcDay = new Date();
  startOfUtcDay.setUTCHours(0, 0, 0, 0);
  const url = `${getSupabaseUrl(env)}/rest/v1/saving_posts?select=id&is_pinned=eq.false&published_at=gte.${encodeURIComponent(startOfUtcDay.toISOString())}`;
  const resp = await fetch(url, { headers: supabaseHeaders(env) });
  if (!resp.ok) return 0;
  const rows = await resp.json();
  return Array.isArray(rows) ? rows.length : 0;
}

async function cleanupOldRadar(env, errors) {
  try {
    const cutoffIso = new Date(Date.now() - FOURTEEN_DAYS_MS * 2).toISOString();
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
// 메인 수집 파이프라인
// =========================================================
async function runCrawlPipeline(env) {
  const errors = [];
  const supabaseUrl = getSupabaseUrl(env);
  if (!supabaseUrl || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return { ok: false, rawCount: 0, saved: 0, radar: 0, remainingQuota: 0, errors: ["Supabase 환경변수 누락"] };
  }

  // subrequest 절약을 위해 cleanupOldRadar는 약 20% 확률로만 실행
  if (Math.random() < 0.2) {
    await cleanupOldRadar(env, errors);
  }

  const todayCount = await getTodayAutoPostCount(env);
  let remainingQuota = Math.max(0, MAX_DAILY_AUTO_POSTS - todayCount);

  const rawItems = await fetchNaverHubItems(env, errors);
  const seenUrls = new Set();
  const mallBatchCounter = new Map();

  let radarCount = 0;
  const tier1Candidates = [];
  const tier2Candidates = [];

  for (const raw of rawItems) {
    const cleanUrl = normalizeUrl(raw.link);
    if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
    seenUrls.add(cleanUrl);

    // 0) 7일 이상 지난 오래된 블로그 글 수집 단계 즉시 제외
    if (raw._sourceType === "blog" && isOlderThanSevenDays(raw.pubDate)) {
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

    // 1) 타인 추천인 코드 감지 -> 비공개 RADAR 적재 (1회 실행당 최대 5건)
    if (isReferralPost(title, description)) {
      if (radarCount < MAX_RADAR_HITS_PER_RUN) {
        const ok = await recordRadarHit(env, title, cleanUrl, errors);
        if (ok) radarCount++;
      }
      continue;
    }

    // 2) 후기·가이드성 잡글, 저단가 필터, 구체적 숫자 혜택 없는 맹탕 글 제외
    if (
      isExcludedItem(title, description) ||
      isLowValueItem(title, description) ||
      !hasConcreteBenefit(title, description)
    ) {
      continue;
    }

    // 2) 후기·가이드성 잡글 및 저단가 필터 제외
    if (isExcludedItem(title, description) || isLowValueItem(title, description)) {
      continue;
    }

    // 3) 동일 쇼핑몰 배치당 도배 방지
    const mallKey = String(raw.mallName || "").trim();
    if (mallKey) {
      const cnt = mallBatchCounter.get(mallKey) || 0;
      if (cnt >= MAX_PER_MALL_PER_BATCH) continue;
      mallBatchCounter.set(mallKey, cnt + 1);
    }

    const category = classifyCategory(title, description, raw._sourceType);
    const affiliateUrl = matchAffiliateLink(cleanUrl, raw.mallName);
    const tier = affiliateUrl ? "TIER_1" : "TIER_2";

    const candidate = {
      title,
      description,
      origin_url: cleanUrl,
      affiliate_url: affiliateUrl || "",
      tier,
      category,
      _sourceType: raw._sourceType || "blog",
    };

    if (tier === "TIER_1") tier1Candidates.push(candidate);
    else tier2Candidates.push(candidate);
  }

  // TIER_1 최우선 배정 -> 잔여 슬롯 TIER_2 후보 순서
  const orderedCandidates = [...tier1Candidates, ...tier2Candidates];
  let savedCount = 0;
  // subrequest 50회 제한을 위해 Gemini 요약 및 DB 저장 시도 상한을 (remainingQuota + 3)개로 제한
  const maxAttempts = remainingQuota + 3;
  let attempts = 0;

  if (remainingQuota > 0) {
    for (const candidate of orderedCandidates) {
      if (remainingQuota <= 0 || attempts >= maxAttempts) break;
      attempts++;

      // Gemini 구조화 JSON 요약 (1·2차 실패 또는 불명확/종료 이벤트 null 반환 시 건너뛰기)
      const refined = await refineWithGemini(candidate, candidate.tier, env, errors);
      if (!refined) {
        continue;
      }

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
// 관리자 인증 (ADMIN_EMAIL / ADMIN_PASSWORD + 기존 ADMIN_TOKEN 호환)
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
  if (!expected) return true; // 미설정 시 개발 편의상 통과
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return token === expected;
}

// =========================================================
// SSR 메인 HTML (구조화 JSON의 benefit_summary 안전 추출)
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
    const url = `${getSupabaseUrl(env)}/rest/v1/saving_posts?select=id,title,description,origin_url,affiliate_url,tier,category,is_pinned,published_at&order=is_pinned.desc,published_at.desc&limit=30`;
    const resp = await fetch(url, { headers: supabaseHeaders(env) });
    if (resp.ok) {
      const posts = await resp.json();
      if (Array.isArray(posts) && posts.length > 0) {
        const ssrCards = posts.slice(0, 10).map((ev) => {
          const summary = getSummaryTextForSsr(ev.description);
          return `<article class="card"><h2>${escapeHtmlSsr(ev.title)}</h2><p>${escapeHtmlSsr(summary)}</p></article>`;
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
// Sitemap (7일 경과 & 비고정글 제외)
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

    // 공개 설정 API
    if (path === "/api/config") {
      return Response.json({
        benefitTipUrl1: env.COUPANG_PARTNERS_SIMPLE_URL || "#",
        contactEmail: env.CONTACT_EMAIL || "",
      });
    }

    // 사이트맵
    if (path === "/sitemap.xml") {
      return handleSitemap(request, env);
    }

    // 관리자 로그인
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

    // 수동 수집 실행
    if (path === "/api/run-crawl" && request.method === "POST") {
      if (!verifyAdminAuth(request, env)) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const res = await runCrawlPipeline(env);
      return Response.json(res);
    }

    // 관리자 대시보드 조회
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

    // 관리자 수동 게시물 등록
    if (path === "/api/admin/posts" && request.method === "POST") {
      if (!verifyAdminAuth(request, env)) {
        return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
      }
      const body = await request.json().catch(() => ({}));
      const affiliate = String(body.affiliate_url || "").trim();
      const resp = await fetch(`${getSupabaseUrl(env)}/rest/v1/saving_posts`, {
        method: "POST",
        headers: supabaseHeaders(env),
        body: JSON.stringify({
          title: String(body.title || "").trim(),
          category: String(body.category || "즉시 지급(포인트·쿠폰)"),
          affiliate_url: affiliate || null,
          origin_url: String(body.origin_url || affiliate || "").trim(),
          description: String(body.description || "").trim(),
          tier: affiliate ? "TIER_1" : "TIER_2",
          is_pinned: Boolean(body.is_pinned),
          published_at: new Date().toISOString(),
        }),
      });
      if (!resp.ok) {
        return Response.json({ ok: false, error: await resp.text() }, { status: resp.status });
      }
      return Response.json({ ok: true });
    }

    // 관리자 게시물 고정 토글 / 삭제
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

    // 메인 페이지 SSR
    if (path === "/" || path === "/index.html") {
      return handleMainSsr(request, env);
    }

    // 그 외 정적 자산 (admin.html 등)
    return env.ASSETS.fetch(request);
  },
};
