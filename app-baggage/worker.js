import langData from './lang.json';

const SUPPORTED_LANGS = ['ko', 'es', 'de', 'ja', 'pt', 'fr', 'id', 'hi', 'ar', 'it', 'tr'];

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const segments = url.pathname.split('/').filter(Boolean);
      const firstSeg = segments[0];

      // 정적 파일 그대로 반환
      if (url.pathname.endsWith('.json') || url.pathname.endsWith('.js') || url.pathname.endsWith('.css') || url.pathname.endsWith('.ico')) {
        return env.ASSETS.fetch(request);
      }

      let lang = 'en';
      if (firstSeg && SUPPORTED_LANGS.includes(firstSeg)) {
        lang = firstSeg;
      }

      // ASSETS 바인딩 안전하게 호출 (리다이렉트 에러 방지)
      const assetReq = new Request(new URL('/index.html', url.origin), {
        method: 'GET',
        headers: request.headers
      });
      let htmlRes = await env.ASSETS.fetch(assetReq);

      // 혹시 307/308 리다이렉트가 오면 루트 '/' 로 재시도
      if (htmlRes.status >= 300 && htmlRes.status < 400) {
        htmlRes = await env.ASSETS.fetch(new Request(new URL('/', url.origin)));
      }

      let html = await htmlRes.text();
      const dict = langData[lang] || langData['en'];

      const canonicalPath = lang === 'en' ? '/' : `/${lang}/`;
      const canonicalUrl = `https://baggage.tapifykit.com${canonicalPath}`;

      html = html.replace(/<html lang="[^"]*">/, `<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`);
      html = html.replace(/<title>.*?<\/title>/, `<title>${escapeHtml(dict.meta_title)}</title>`);
      html = html.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escapeHtml(dict.meta_desc)}">`);
      html = html.replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${canonicalUrl}">`);
      html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${canonicalUrl}">`);
      html = html.replace(/<body([^>]*)>/, `<body$1 data-active-lang="${lang}">`);

      html = html.replace(/data-i18n="([^"]+)">([^<]*)</g, (match, key) => {
        const val = dict[key];
        return val ? `data-i18n="${key}">${escapeHtml(val)}<` : match;
      });

      if (lang === 'en' && !firstSeg) {
        const acceptLang = request.headers.get('Accept-Language') || '';
        const matched = SUPPORTED_LANGS.find(code => acceptLang.toLowerCase().includes(code));
        if (matched) {
          const targetLabel = langData[matched]?._label || matched.toUpperCase();
          html = html.replace('data-suggest-lang=""', `data-suggest-lang="${matched}" data-suggest-label="${escapeHtml(targetLabel)}"`);
        }
      }

      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=UTF-8',
          'Cache-Control': 'public, max-age=300'
        }
      });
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
