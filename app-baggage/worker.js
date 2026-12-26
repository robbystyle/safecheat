const SUPPORTED_LANGS = ['ko', 'es', 'de', 'ja', 'pt', 'fr', 'id', 'hi', 'ar', 'it', 'tr'];
const ALL_LANGS = ['en', ...SUPPORTED_LANGS];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const segments = url.pathname.split('/').filter(Boolean);
    const firstSeg = segments[0];

    // Static assets pass-through
    if (url.pathname.endsWith('.json') || url.pathname.endsWith('.js') || url.pathname.endsWith('.css') || url.pathname.endsWith('.ico')) {
      return env.ASSETS.fetch(request);
    }

    let lang = 'en';
    if (firstSeg && SUPPORTED_LANGS.includes(firstSeg)) {
      lang = firstSeg;
    }

    const indexUrl = new URL('/index.html', url.origin);
    const langUrl = new URL('/lang.json', url.origin);

    const [htmlRes, langRes] = await Promise.all([
      env.ASSETS.fetch(new Request(indexUrl)),
      env.ASSETS.fetch(new Request(langUrl))
    ]);

    let html = await htmlRes.text();
    const langData = await langRes.json();
    const dict = langData[lang] || langData['en'];

    const canonicalPath = lang === 'en' ? '/' : `/${lang}/`;
    const canonicalUrl = `https://baggage.tapifykit.com${canonicalPath}`;

    // Replace HTML lang, dir (RTL for Arabic), title, description, canonical
    html = html.replace(/<html lang="[^"]*">/, `<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`);
    html = html.replace(/<title>.*?<\/title>/, `<title>${escapeHtml(dict.meta_title)}</title>`);
    html = html.replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escapeHtml(dict.meta_desc)}">`);
    html = html.replace(/<meta property="og:url" content="[^"]*">/, `<meta property="og:url" content="${canonicalUrl}">`);
    html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${canonicalUrl}">`);

    // Inject active language into body data attribute
    html = html.replace(/<body([^>]*)>/, `<body$1 data-active-lang="${lang}">`);

    // Server-side data-i18n text replacement
    html = html.replace(/data-i18n="([^"]+)">([^<]*)</g, (match, key, fallback) => {
      const val = dict[key];
      return val ? `data-i18n="${key}">${escapeHtml(val)}<` : match;
    });

    // Accept-Language banner suggestion only on root '/'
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
  }
};

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}