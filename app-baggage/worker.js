import langData from './lang.json';
import indexHtml from './index.html';

const SUPPORTED_LANGS = ['ko', 'es', 'de', 'ja', 'pt', 'fr', 'id', 'hi', 'ar', 'it', 'tr'];

export default {
  async fetch(request) {
    try {
      const url = new URL(request.url);
      const segments = url.pathname.split('/').filter(Boolean);
      const firstSeg = segments[0];

      let lang = 'en';
      if (firstSeg && SUPPORTED_LANGS.includes(firstSeg)) {
        lang = firstSeg;
      }

      let html = typeof indexHtml === 'string' ? indexHtml : String(indexHtml);
      const dict = langData[lang] || langData['en'];

      const canonicalPath = lang === 'en' ? '/' : `/${lang}/`;
      const canonicalUrl = `https://baggage.tapifykit.com${canonicalPath}`;

      // 1. 치명적 버그 수정: dir 속성 포함 정규식으로 교체
      html = html.replace(/<html lang="[^"]*" dir="[^"]*">/, `<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`);
      html = html.replace(/<title>.*?<\/title>/, `<title>${escapeHtml(dict.meta_title)}</title>`);
      html = html.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escapeHtml(dict.meta_desc)}">`);
      
      // 2. og:title, og:description SSR 치환 추가
      html = html.replace(/<meta property="og:title" content="[^"]*">/, `<meta property="og:title" content="${escapeHtml(dict.meta_title)}">`);
      html = html.replace(/<meta property="og:description" content="[^"]*">/, `<meta property="og:description" content="${escapeHtml(dict.meta_desc)}">`);
      html = html.replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${canonicalUrl}">`);
      html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${canonicalUrl}">`);
      html = html.replace(/data-active-lang="[^"]*"/, `data-active-lang="${lang}"`);

      // data-i18n 속성 SSR 치환 (프리셋 버튼 포함)
      html = html.replace(/data-i18n="([^"]+)">([^<]*)</g, (match, key) => {
        const val = dict[key];
        return val ? `data-i18n="${key}">${escapeHtml(val)}<` : match;
      });

      // (a) data-i18n-html SSR 치환 (5단계 #trayNotice의 <strong> 태그 보존)
      html = html.replace(/data-i18n-html="([^"]+)">([\s\S]*?)<\/div>/g, (match, key) => {
        const val = dict[key];
        return val ? `data-i18n-html="${key}">${val}</div>` : match;
      });

      // (b) data-i18n-placeholder SSR 치환
      html = html.replace(/placeholder="[^"]*" data-i18n-placeholder="([^"]+)"/g, (match, key) => {
        const val = dict[key];
        return val ? `placeholder="${escapeHtml(val)}" data-i18n-placeholder="${key}"` : match;
      });

      // (c) </head> 직전에 현재 언어 UI 딕셔너리 주입 (</ 안전 이스케이프)
      const safeDictJson = JSON.stringify(dict).replace(/<\//g, '<\\/');
      html = html.replace('</head>', `<script>window.I18N_DICT=${safeDictJson};</script>\n</head>`);

      // 루트('/') 접근 시 브라우저 언어 감지 -> suggestBar 데이터 주입
      let isRootEnglish = (lang === 'en' && !firstSeg);
      if (isRootEnglish) {
        const acceptLang = request.headers.get('Accept-Language') || '';
        const matched = SUPPORTED_LANGS.find(code => acceptLang.toLowerCase().includes(code));
        if (matched) {
          const targetLabel = langData[matched]?._label || matched.toUpperCase();
          html = html.replace('data-suggest-lang=""', `data-suggest-lang="${matched}" data-suggest-label="${escapeHtml(targetLabel)}"`);
        }
      }

      // 3. Cache-Control 개선: 다국어 경로는 CDN 캐시 활성화, 루트('/')는 Accept-Language 기반 Vary 유지
      const cacheControl = isRootEnglish
        ? 'private, max-age=0, must-revalidate'
        : 'public, max-age=3600, s-maxage=86400';

      const headers = {
        'Content-Type': 'text/html; charset=UTF-8',
        'Cache-Control': cacheControl
      };
      if (isRootEnglish) {
        headers['Vary'] = 'Accept-Language';
      }

      return new Response(html, { headers });
    } catch (err) {
      return new Response(`Worker Error: ${err.message}`, { status: 500 });
    }
  }
};

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
