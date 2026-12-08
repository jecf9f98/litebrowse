'use strict';

/**
 * LiteBrowse — a lightweight browser for humans and AI.
 *
 *  - Humans:  GET /            → a compact browser UI (proxied pages in an iframe)
 *  - Proxy:   GET /p?url=...   → server-side fetch + HTML/CSS rewriting
 *  - AI:      GET /api/read?url=...  → clean markdown + metadata + links (JSON)
 *             GET /api/text|html|links|meta|search
 *
 * No headless Chromium: pure HTTP fetching + HTML rewriting. Runs comfortably
 * inside 0.5 vCPU / 1 GB RAM.
 */

const express = require('express');
const path = require('path');
const cheerio = require('cheerio');
const { fetch } = require('undici'); // undici fetch so ProxyAgent/SOCKS dispatchers apply

const { createSession, getSession, cookieHeader, storeCookies } = require('./src/session');
const { rewriteHtml, rewriteCssUrls } = require('./src/rewrite');
const { extract } = require('./src/extract');
const { getDispatcher } = require('./src/proxy');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

const PORT = process.env.PORT || 3000;
const MAX_BYTES = 12 * 1024 * 1024; // 12 MB per upstream response
const TIMEOUT_MS = 20000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0 Safari/537.36 LiteBrowse/1.0';

// Raw body for proxy POSTs (forms). Small cap.
app.use(express.raw({ type: '*/*', limit: '4mb' }));

/* --------------------------------- helpers -------------------------------- */

function normalizeUrl(input) {
  if (!input) return null;
  let s = String(input).trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    // bare domain -> https
    s = 'https://' + s.replace(/^\/+/, '');
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.href;
}

function publicOrigin(req) {
  if (process.env.PUBLIC_ORIGIN) return process.env.PUBLIC_ORIGIN.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

// Resolve the proxy for a request, with per-session stickiness:
//   explicit ?proxy=  >  x-litebrowse-proxy header  >  session.proxy (sticky)  >  PROXY_URL env
// A ?proxy= set is remembered on the session, so the page's sub-resources (same
// lb_sid cookie) also go through the same proxy. Use ?proxy=off to clear it.
function resolveProxyUrl(req) {
  const q = req.query && req.query.proxy ? String(req.query.proxy) : '';
  const h = req.headers['x-litebrowse-proxy'] ? String(req.headers['x-litebrowse-proxy']) : '';
  let explicit = q || h;

  if (explicit && /^(off|direct|none|clear)$/i.test(explicit)) {
    if (req.session) delete req.session.proxy;
    return '';
  }
  if (explicit) {
    if (req.session) req.session.proxy = explicit;
    return explicit;
  }
  if (req.session && req.session.proxy) return req.session.proxy;
  return process.env.PROXY_URL || '';
}

// Build a dispatcher for the request's proxy, or undefined for a direct connection.
// Returns { dispatcher } or { error } — never throws to the caller.
function proxyDispatcher(req) {
  const url = resolveProxyUrl(req);
  if (!url) return { dispatcher: undefined, proxy: '' };
  try {
    return { dispatcher: getDispatcher(url), proxy: url };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

function sessionMiddleware(req, res, next) {
  let sid = req.headers.cookie && req.headers.cookie.match(/(?:^|;\s*)lb_sid=([^;]+)/);
  sid = sid ? sid[1] : null;
  if (!sid) {
    sid = createSession();
    res.setHeader(
      'Set-Cookie',
      `lb_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
    );
  }
  req.session = getSession(sid);
  req.sid = sid;
  next();
}

/**
 * Fetch a URL with manual redirect handling + cookie jar.
 * Returns { resp, finalUrl }.
 */
async function fetchUpstream(target, { method = 'GET', headers = {}, body, session, dispatcher } = {}) {
  let current = target;
  let m = method;

  for (let hop = 0; hop < 10; hop++) {
    const u = new URL(current);
    const send = {
      'user-agent': UA,
      accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...headers,
    };
    const cookie = cookieHeader(session, u.hostname);
    if (cookie) send.cookie = cookie;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(current, {
        method: m,
        headers: send,
        body,
        redirect: 'manual',
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });
    } finally {
      clearTimeout(timer);
    }

    // Capture cookies (Node 20+ has getSetCookie()).
    const setCookies =
      typeof resp.headers.getSetCookie === 'function'
        ? resp.headers.getSetCookie()
        : resp.headers.get('set-cookie')
        ? [resp.headers.get('set-cookie')]
        : [];
    if (setCookies && setCookies.length) storeCookies(session, u.hostname, setCookies);

    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const loc = resp.headers.get('location');
      try {
        resp.body && resp.body.cancel && resp.body.cancel();
      } catch {}
      if (!loc) return { resp, finalUrl: current };
      current = new URL(loc, current).href;
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && m !== 'GET')) {
        m = 'GET';
        body = undefined;
      }
      continue;
    }
    return { resp, finalUrl: current };
  }
  throw new Error('Too many redirects');
}

async function readLimited(resp) {
  const len = parseInt(resp.headers.get('content-length') || '0', 10);
  if (len && len > MAX_BYTES) throw new Error('Response too large');
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('Response too large');
  return buf;
}

/* --------------------------------- routes --------------------------------- */

app.get('/healthz', (req, res) => {
  res.json({ ok: true, service: 'litebrowse', uptime: Math.round(process.uptime()) });
});

// API index — a machine-readable description for AI agents.
app.get('/api', (req, res) => {
  res.json({
    name: 'LiteBrowse',
    description:
      'Lightweight browser + content-extraction API. Fetch any web page server-side; get clean markdown/text/meta/links for LLMs.',
    endpoints: {
      'GET /api/read?url=': 'Full extraction: title, meta, headings, links, markdown, text.',
      'GET /api/text?url=': 'Readable plain text only.',
      'GET /api/html?url=': 'Original HTML (as served).',
      'GET /api/links?url=': 'All absolute links on the page.',
      'GET /api/meta?url=': 'Title, description, og/*, canonical, lang.',
      'GET /api/search?q=': 'Web search via DuckDuckGo → Bing → Baidu fallback, returns {title,url,snippet}.',
      'GET /p?url=': 'Proxied/rendered page for the human UI (HTML/CSS rewritten).',
    },
    params: {
      url: 'absolute URL or bare domain (https:// is assumed)',
      proxy:
        'optional proxy for this request: http(s)://[user:pass@]host:port or socks5://[user:pass@]host:port. Defaults to PROXY_URL env. SSTP/PPTP/L2TP are not supported (OS-level VPN).',
    },
    limits: { maxBytes: MAX_BYTES, timeoutMs: TIMEOUT_MS },
  });
});

async function apiExtract(req, res, mapper) {
  const url = normalizeUrl(req.query.url);
  if (!url) return res.status(400).json({ error: 'invalid or missing url' });
  const pd = proxyDispatcher(req);
  if (pd.error) return res.status(400).json({ error: pd.error });
  try {
    const { resp, finalUrl } = await fetchUpstream(url, {
      method: 'GET',
      session: req.session,
      dispatcher: pd.dispatcher,
    });
    const buf = await readLimited(resp);
    const html = buf.toString('utf8');
    const contentType = resp.headers.get('content-type') || '';
    if (!/html|xml/i.test(contentType) && !/<html[\s>]/i.test(html.slice(0, 2000))) {
      // Not HTML — return basic info + text
      const out = { url: finalUrl, status: resp.status, contentType, textLength: html.length, text: html.slice(0, 20000) };
      return res.json(mapper ? mapper(out, html, finalUrl) : out);
    }
    const data = extract(html, finalUrl);
    data.status = resp.status;
    return res.json(mapper ? mapper(data, html, finalUrl) : data);
  } catch (err) {
    return res.status(502).json({ error: String(err && err.message ? err.message : err), url });
  }
}

app.get('/api/read', (req, res) => apiExtract(req, res));
app.get('/api/text', (req, res) =>
  apiExtract(req, res, (d) => ({ url: d.url, title: d.title, text: d.text }))
);
app.get('/api/meta', (req, res) =>
  apiExtract(req, res, (d) => ({
    url: d.url,
    title: d.title,
    description: d.description,
    canonical: d.canonical,
    lang: d.lang,
    siteName: d.siteName,
    image: d.image,
    type: d.type,
  }))
);
app.get('/api/links', (req, res) =>
  apiExtract(req, res, (d) => ({ url: d.url, linkCount: d.linkCount, links: d.links }))
);
app.get('/api/html', async (req, res) => {
  const url = normalizeUrl(req.query.url);
  if (!url) return res.status(400).json({ error: 'invalid or missing url' });
  const pd = proxyDispatcher(req);
  if (pd.error) return res.status(400).json({ error: pd.error });
  try {
    const { resp, finalUrl } = await fetchUpstream(url, { session: req.session, dispatcher: pd.dispatcher });
    const buf = await readLimited(resp);
    res.type('text/plain; charset=utf-8').send(buf.toString('utf8'));
  } catch (err) {
    res.status(502).json({ error: String(err.message || err), url });
  }
});

// Web search for AI — multi-provider fallback (DuckDuckGo → Bing → Baidu).
function parseDdg(html) {
  const $ = cheerio.load(html);
  const out = [];
  $('.result').each((_, el) => {
    const a = $(el).find('.result__a').first();
    let url = a.attr('href') || '';
    try {
      const m = url.match(/[?&]uddg=([^&]+)/);
      if (m) url = decodeURIComponent(m[1]);
    } catch {}
    const title = a.text().trim();
    if (title) out.push({ title, url, snippet: $(el).find('.result__snippet').first().text().trim() });
  });
  return out;
}
function parseBing(html) {
  const $ = cheerio.load(html);
  const out = [];
  $('li.b_algo').each((_, el) => {
    const a = $(el).find('h2 a').first();
    const url = a.attr('href') || '';
    const title = a.text().trim();
    if (title && /^https?:/i.test(url)) out.push({ title, url, snippet: $(el).find('.b_caption p, p').first().text().trim() });
  });
  return out;
}
function parseBaidu(html) {
  const $ = cheerio.load(html);
  const out = [];
  $('div.result, div.result-op, div.c-container').each((_, el) => {
    const a = $(el).find('h3 a').first();
    const url = a.attr('href') || '';
    const title = a.text().replace(/\s+/g, ' ').trim();
    if (title && url) out.push({ title, url, snippet: $(el).find('.c-abstract, .content-right_8Zs40, [class*=abstract]').first().text().trim() });
  });
  return out;
}

app.get('/api/search', async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  if (!q) return res.status(400).json({ error: 'missing q' });
  const pd = proxyDispatcher(req);
  if (pd.error) return res.status(400).json({ error: pd.error });
  const providers = [
    { name: 'duckduckgo', url: 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), parse: parseDdg },
    { name: 'bing', url: 'https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN', parse: parseBing },
    { name: 'baidu', url: 'https://www.baidu.com/s?wd=' + encodeURIComponent(q), parse: parseBaidu },
  ];
  const errors = [];
  for (const p of providers) {
    try {
      const { resp } = await fetchUpstream(p.url, { session: req.session, dispatcher: pd.dispatcher });
      const html = (await readLimited(resp)).toString('utf8');
      const results = p.parse(html).filter((r) => r.title && r.url).slice(0, 20);
      if (results.length) {
        return res.json({ query: q, provider: p.name, count: results.length, results });
      }
      errors.push(`${p.name}: 0 results`);
    } catch (err) {
      errors.push(`${p.name}: ${String(err.message || err)}`);
    }
  }
  res.status(502).json({ error: 'all search providers failed', detail: errors, query: q });
});

/* ------------------------------ proxy endpoint ---------------------------- */

async function handleProxy(req, res) {
  const url = normalizeUrl(req.query.url);
  if (!url) {
    return res.status(400).type('text/html; charset=utf-8').send(
      '<h1>400</h1><p>Missing or invalid <code>url</code>.</p>'
    );
  }
  const origin = publicOrigin(req);
  const pd = proxyDispatcher(req);
  if (pd.error) {
    return res.status(400).type('text/html; charset=utf-8').send(
      '<h1>400 Bad Proxy</h1><pre>' + String(pd.error).replace(/</g, '&lt;') + '</pre>'
    );
  }

  const method = (req.method === 'POST' || req.method === 'PUT') ? req.method : 'GET';
  const headers = {};
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
  const body = method === 'GET' ? undefined : req.body && req.body.length ? req.body : undefined;

  try {
    const { resp, finalUrl } = await fetchUpstream(url, {
      method,
      headers,
      body,
      session: req.session,
      dispatcher: pd.dispatcher,
    });
    const contentType = resp.headers.get('content-type') || 'application/octet-stream';

    // HTML → rewrite
    if (/text\/html|application\/xhtml/i.test(contentType)) {
      const buf = await readLimited(resp);
      let html = buf.toString('utf8');
      html = rewriteHtml(html, finalUrl, origin);
      res.status(resp.status).type('text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-LiteBrowse-Url', finalUrl);
      return res.send(html);
    }

    // CSS → rewrite url()/@import
    if (/text\/css/i.test(contentType)) {
      const buf = await readLimited(resp);
      const css = rewriteCssUrls(buf.toString('utf8'), finalUrl, origin);
      res.status(resp.status).type('text/css; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(css);
    }

    // Everything else → stream bytes through untouched
    const buf = await readLimited(resp);
    res.status(resp.status);
    res.setHeader('Content-Type', contentType);
    if (resp.headers.get('cache-control')) res.setHeader('Cache-Control', resp.headers.get('cache-control'));
    if (resp.headers.get('content-disposition'))
      res.setHeader('Content-Disposition', resp.headers.get('content-disposition'));
    res.setHeader('Cache-Control', 'no-store');
    return res.end(buf);
  } catch (err) {
    const msg = String((err && err.message) || err);
    const isTimeout = /abort/i.test(msg);
    res.status(isTimeout ? 504 : 502).type('text/html; charset=utf-8').send(
      `<h1>${isTimeout ? '504 Gateway Timeout' : '502 Bad Gateway'}</h1>` +
        `<p>Could not load <code>${url.replace(/</g, '&lt;')}</code>.</p>` +
        `<pre>${msg.replace(/</g, '&lt;')}</pre>`
    );
  }
}

app.get('/p', handleProxy);
app.post('/p', handleProxy);

/* --------------------------------- UI ------------------------------------- */

app.use('/', express.static(path.join(__dirname, 'public'), { index: 'index.html', extensions: ['html'] }));

app.use((req, res) => res.status(404).type('text/html; charset=utf-8').send('<h1>404 Not Found</h1>'));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`LiteBrowse listening on 0.0.0.0:${PORT}`);
});
