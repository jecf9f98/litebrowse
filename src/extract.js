'use strict';

/**
 * Content extraction for AI clients: turn a page into clean markdown / text,
 * plus metadata, links and headings.
 */

const cheerio = require('cheerio');
const TurndownService = require('turndown');

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
});
// Drop noisy elements during conversion too.
turndown.remove(['script', 'style', 'noscript']);

const JUNK =
  'script,style,noscript,iframe,svg,canvas,form,button,input,select,textarea,' +
  'header,footer,nav,aside,[role=navigation],[role=banner],[role=contentinfo],' +
  '[aria-hidden=true],[hidden],.cookie,.cookies,.ad,.ads,.advert,.sidebar,.comments';

function cleanText(s) {
  return String(s || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function absList(base) {
  const seen = new Set();
  return (u) => {
    if (!u) return null;
    try {
      const a = new URL(u, base).href;
      if (seen.has(a)) return a;
      seen.add(a);
      return a;
    } catch {
      return null;
    }
  };
}

function pickMain($) {
  const candidates = ['article', 'main', '[role=main]', '#content', '.content', '#main', '.post', '.entry-content'];
  for (const sel of candidates) {
    const node = $(sel).first();
    if (node.length && cleanText(node.text()).length > 200) return node;
  }
  // Score body children by <p> text density.
  const body = $('body');
  if (!body.length) return $.root();
  let best = null;
  let bestScore = 0;
  body.find('div,section,article,main,td').each((_, el) => {
    const node = $(el);
    const len = cleanText(node.find('p').text()).length;
    const score = len + node.find('p').length * 30;
    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  });
  if (best && best.length && cleanText(best.text()).length > 200) return best;
  return body;
}

function extract(html, finalUrl) {
  const $ = cheerio.load(html);

  const metaOf = (sel) => $(sel).attr('content') || '';
  const title =
    cleanText($('title').first().text()) ||
    metaOf('meta[property="og:title"]') ||
    metaOf('meta[name="twitter:title"]') ||
    '';

  const meta = {
    title,
    description:
      metaOf('meta[name="description"]') ||
      metaOf('meta[property="og:description"]') ||
      metaOf('meta[name="twitter:description"]'),
    canonical: $('link[rel=canonical]').attr('href') || '',
    lang: $('html').attr('lang') || '',
    siteName: metaOf('meta[property="og:site_name"]'),
    image: metaOf('meta[property="og:image"]') || metaOf('meta[name="twitter:image"]'),
    type: metaOf('meta[property="og:type"]'),
  };

  // Collect links before stripping junk (we still want the page's links).
  const abs = absList(finalUrl);
  const links = [];
  const seen = new Set();
  $('a[href]').each((_, el) => {
    const raw = $(el).attr('href');
    if (!raw || /^(javascript:|mailto:|tel:|#)/i.test(raw)) return;
    const a = abs(raw);
    if (!a || seen.has(a)) return;
    seen.add(a);
    links.push({ text: cleanText($(el).text()).slice(0, 200), href: a });
  });

  // Headings
  const headings = [];
  $('h1,h2,h3').each((_, el) => {
    const t = cleanText($(el).text());
    if (t) headings.push({ level: el.tagName.toLowerCase(), text: t.slice(0, 300) });
  });

  // Main-content clone for markdown/text.
  const $main = cheerio.load(html);
  $main(JUNK).remove();
  const main = pickMain($main);
  const mainHtml = main && main.length ? main.html() : $main('body').html() || '';

  let markdown = '';
  try {
    markdown = turndown.turndown(mainHtml || '');
  } catch {
    markdown = '';
  }
  markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();
  const text = cleanText(main ? main.text() : $main('body').text());

  return {
    url: finalUrl,
    ...meta,
    headings: headings.slice(0, 100),
    links: links.slice(0, 500),
    linkCount: links.length,
    textLength: text.length,
    markdown,
    text,
  };
}

module.exports = { extract, cleanText };
