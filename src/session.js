'use strict';

/**
 * Very small in-memory cookie jar, one per browser session.
 * Keeps upstream cookies server-side so logins survive even though the
 * proxied page runs in a sandboxed iframe.
 *
 * sessions: Map<sid, { jar: Map<host, Map<name, value>>, last:number }>
 */

const sessions = new Map();
const IDLE_MS = 30 * 60 * 1000; // forget a session after 30 min idle
const MAX_SESSIONS = 2000; // hard cap so a busy box can't eat RAM

function now() {
  return Date.now();
}

function createSession() {
  const sid =
    Math.random().toString(36).slice(2) +
    Math.random().toString(36).slice(2) +
    now().toString(36);
  sessions.set(sid, { jar: new Map(), last: now() });
  return sid;
}

function getSession(sid) {
  let s = sessions.get(sid);
  if (!s) {
    if (!sid) return null;
    s = { jar: new Map(), last: now() };
    sessions.set(sid, s);
  }
  s.last = now();
  return s;
}

function sweep() {
  const t = now();
  for (const [sid, s] of sessions) {
    if (t - s.last > IDLE_MS) sessions.delete(sid);
  }
  // If still over the cap, drop the oldest.
  if (sessions.size > MAX_SESSIONS) {
    const entries = [...sessions.entries()].sort((a, b) => a[1].last - b[1].last);
    const drop = entries.length - MAX_SESSIONS;
    for (let i = 0; i < drop; i++) sessions.delete(entries[i][0]);
  }
}

setInterval(sweep, 5 * 60 * 1000).unref();

/* ----------------------------- cookie helpers ---------------------------- */

/** Get the Cookie header value to send to `host`. */
function cookieHeader(session, host) {
  if (!session) return '';
  const hostCookies = session.jar.get(host);
  if (!hostCookies || hostCookies.size === 0) return '';
  return [...hostCookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Store Set-Cookie header lines for `host`. */
function storeCookies(session, host, setCookieLines) {
  if (!session || !setCookieLines || !setCookieLines.length) return;
  let hostCookies = session.jar.get(host);
  if (!hostCookies) {
    hostCookies = new Map();
    session.jar.set(host, hostCookies);
  }
  for (const line of setCookieLines) {
    if (!line) continue;
    const parts = String(line).split(';');
    const pair = parts.shift() || '';
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) continue;

    // Expired / deleted?
    let expired = false;
    let isSet = false;
    for (const attr of parts) {
      const low = attr.toLowerCase().trim();
      if (low.startsWith('max-age=')) {
        const n = parseInt(low.slice(8), 10);
        if (!isNaN(n) && n <= 0) expired = true;
        if (!isNaN(n) && n > 0) isSet = true;
      }
      if (low.startsWith('expires=')) isSet = true;
    }
    if (expired || (!value && !isSet)) {
      hostCookies.delete(name);
    } else {
      hostCookies.set(name, value);
    }
  }
}

module.exports = { createSession, getSession, cookieHeader, storeCookies, sessions };
