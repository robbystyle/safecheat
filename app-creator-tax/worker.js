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
      const canonicalUrl = `https://creator-tax.tapifykit.com${canonicalPath}`;

      html = html.replace(/<html lang="[^"]*"[^>]*>/, `<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`);
      html = html.replace(/<title>.*?<\/title>/, `<title>${escapeHtml(dict.meta_title)}</title>`);
      html = html.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escapeHtml(dict.meta_desc)}">`);
      html = html.replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${canonicalUrl}">`);
      html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${canonicalUrl}">`);
      html = html.replace(/data-active-lang="[^"]*"/, `data-active-lang="${lang}"`);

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
          'Cache-Control': 'private, no-cache, max-age=0',
          'Vary': 'Accept-Language'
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
