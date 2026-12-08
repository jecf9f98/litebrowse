'use strict';

/**
 * HTML / CSS rewriting so a proxied page keeps working inside LiteBrowse.
 * - Every navigable / loadable URL becomes `${origin}/p?url=<absolute>`.
 * - A <base href="original"> is injected so page relative URLs still resolve.
 * - A tiny bridge script reports document.baseURI to the parent UI.
 */

const cheerio = require('cheerio');

const SKIP = /^(javascript:|mailto:|tel:|data:|blob:|about:|#)/i;

function isSkip(u) {
  return !u || SKIP.test(String(u).trim());
}

function absUrl(u, base) {
  try {
    return new URL(u, base).href;
  } catch {
    return null;
  }
}

function proxyUrl(origin, target, raw) {
  return origin + '/p?url=' + encodeURIComponent(target) + (raw ? '&raw=1' : '');
}

const BRIDGE_SCRIPT =
  '<script>(function(){function send(){try{parent.postMessage({__lb:1,url:document.baseURI,title:document.title||""},"*")}catch(e){}}' +
  'window.addEventListener("load",send);send();})();</script>';

function rewriteCssUrls(css, base, origin) {
  if (!css) return css;
  return String(css)
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => {
      if (isSkip(u)) return m;
      const a = absUrl(u, base);
      return a ? `url("${proxyUrl(origin, a)}")` : m;
    })
    .replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, u) => {
      if (isSkip(u)) return m;
      const a = absUrl(u, base);
      return a ? `@import "${proxyUrl(origin, a)}"` : m;
    });
}

function rewriteSrcset(srcset, base, origin) {
  if (!srcset) return srcset;
  return String(srcset)
    .split(/\s*,\s*/)
    .map((entry) => {
      const bits = entry.trim().split(/\s+/);
      const u = bits.shift();
      if (!u || isSkip(u)) return entry;
      const a = absUrl(u, base);
      if (!a) return entry;
      return [proxyUrl(origin, a), ...bits].join(' ');
    })
    .join(', ');
}

function rewriteHtml(html, finalUrl, origin) {
  const $ = cheerio.load(html);

  // Navigation links
  $('a[href], area[href]').each((_, el) => {
    const h = $(el).attr('href');
    if (isSkip(h)) return;
    const a = absUrl(h, finalUrl);
    if (!a) return;
    $(el).attr('href', proxyUrl(origin, a));
    // keep everything inside the iframe
    $(el).removeAttr('target');
  });

  // <link> (stylesheets, icons, preload, …)
  $('link[href]').each((_, el) => {
    const h = $(el).attr('href');
    if (isSkip(h)) return;
    const a = absUrl(h, finalUrl);
    if (!a) return;
    $(el).attr('href', proxyUrl(origin, a));
    $(el).removeAttr('integrity crossOrigin crossorigin');
  });

  // Any other src attribute
  $('[src]').each((_, el) => {
    const h = $(el).attr('src');
    if (isSkip(h)) return;
    const a = absUrl(h, finalUrl);
    if (!a) return;
    $(el).attr('src', proxyUrl(origin, a));
  });

  // srcset images
  $('[srcset]').each((_, el) => {
    $(el).attr('srcset', rewriteSrcset($(el).attr('srcset'), finalUrl, origin));
  });

  // Poster (video), data (object)
  $('[poster]').each((_, el) => {
    const h = $(el).attr('poster');
    if (isSkip(h)) return;
    const a = absUrl(h, finalUrl);
    if (a) $(el).attr('poster', proxyUrl(origin, a));
  });
  $('object[data]').each((_, el) => {
    const h = $(el).attr('data');
    if (isSkip(h)) return;
    const a = absUrl(h, finalUrl);
    if (a) $(el).attr('data', proxyUrl(origin, a));
  });

  // Forms — POST must go back through the proxy
  $('form').each((_, el) => {
    const h = $(el).attr('action');
    if (!h || isSkip(h)) {
      $(el).attr('action', proxyUrl(origin, finalUrl));
    } else {
      const a = absUrl(h, finalUrl);
      $(el).attr('action', a ? proxyUrl(origin, a) : proxyUrl(origin, finalUrl));
    }
  });

  // Scripts / images: integrity would break once we proxy/modify bytes
  $('script[src], img[src]').each((_, el) => {
    $(el).removeAttr('integrity crossOrigin crossorigin');
  });

  // Inline styles
  $('[style]').each((_, el) => {
    $(el).attr('style', rewriteCssUrls($(el).attr('style'), finalUrl, origin));
  });
  $('style').each((_, el) => {
    $(el).text(rewriteCssUrls($(el).text(), finalUrl, origin));
  });

  // meta refresh -> proxied navigation
  $('meta[http-equiv]').each((_, el) => {
    const eq = String($(el).attr('http-equiv') || '').toLowerCase();
    if (eq === 'content-security-policy' || eq === 'x-frame-options') {
      $(el).remove();
      return;
    }
    if (eq === 'refresh') {
      const content = $(el).attr('content') || '';
      const m = content.match(/(\d+)\s*;\s*url=(.+)/i);
      if (m) {
        const a = absUrl(m[2].trim(), finalUrl);
        if (a) $(el).attr('content', `${m[1]};url=${proxyUrl(origin, a)}`);
      }
    }
  });

  const head = $('head');
  if (head.length) {
    head.prepend(`<base href="${finalUrl.replace(/"/g, '&quot;')}">`);
    head.prepend(BRIDGE_SCRIPT);
  } else {
    $.root().prepend(`<head><base href="${finalUrl.replace(/"/g, '&quot;')}">${BRIDGE_SCRIPT}</head>`);
  }

  return $.html();
}

module.exports = { rewriteHtml, rewriteCssUrls, rewriteSrcset, proxyUrl };
