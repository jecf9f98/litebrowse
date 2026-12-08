'use strict';

/**
 * Proxy dispatcher factory for upstream fetching.
 *
 * Supported schemes:
 *   http://user:pass@host:port      → HTTP proxy (CONNECT tunnel), via undici ProxyAgent
 *   https://user:pass@host:port     → HTTPS proxy
 *   socks5://user:pass@host:port    → SOCKS5 (remote DNS)
 *   socks4://host:port              → SOCKS4
 *
 * NOT supported here: sstp://, pptp://, l2tp://, wireguard:// — those are OS-level
 * VPN tunnels, not HTTP/SOCKS proxies, and cannot be dialed by an application process.
 */

const net = require('net');
const tls = require('tls');
const { ProxyAgent, Agent } = require('undici');
const { SocksClient } = require('socks');

const cache = new Map();

function socksConnectFactory(socksUrl) {
  const p = new URL(socksUrl);
  const type = /socks4/i.test(p.protocol) ? 4 : 5;
  const proxy = { host: p.hostname, port: parseInt(p.port, 10) || 1080, type };
  if (p.username) proxy.userId = decodeURIComponent(p.username);
  if (p.password) proxy.password = decodeURIComponent(p.password);

  return function connect(opts, callback) {
    const host = opts.hostname || opts.host;
    const port = opts.port ? parseInt(opts.port, 10) : opts.protocol === 'https:' ? 443 : 80;
    SocksClient.createConnection({
      proxy,
      command: 'connect',
      destination: { host, port },
    })
      .then(({ socket }) => {
        if (opts.protocol === 'https:') {
          const tlsSock = tls.connect({
            socket,
            servername: opts.servername || opts.hostname,
            ALPNProtocols: opts.ALPNProtocols || ['http/1.1'],
            rejectUnauthorized: opts.rejectUnauthorized !== false,
          });
          tlsSock.once('secureConnect', () => callback(null, tlsSock));
          tlsSock.once('error', (e) => callback(e));
        } else {
          callback(null, socket);
        }
      })
      .catch((e) => callback(e));
  };
}

function getDispatcher(proxyUrl) {
  if (!proxyUrl) return undefined;
  const key = String(proxyUrl);
  if (cache.has(key)) return cache.get(key);

  let u;
  try {
    u = new URL(key);
  } catch {
    throw new Error('invalid proxy URL: ' + key);
  }

  let dispatcher;
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    dispatcher = new ProxyAgent(key);
  } else if (u.protocol === 'socks5:' || u.protocol === 'socks5h:' || u.protocol === 'socks4:' || u.protocol === 'socks:') {
    dispatcher = new Agent({ connect: socksConnectFactory(key) });
  } else if (u.protocol === 'sstp:' || u.protocol === 'pptp:' || u.protocol === 'l2tp:') {
    throw new Error(
      `unsupported proxy scheme "${u.protocol}" — ${u.protocol.slice(0, -1).toUpperCase()} is an OS-level VPN tunnel, not an HTTP/SOCKS proxy; it cannot be used by the app. Provide an http(s):// or socks5:// endpoint instead.`
    );
  } else {
    throw new Error('unsupported proxy scheme: ' + u.protocol);
  }

  cache.set(key, dispatcher);
  return dispatcher;
}

module.exports = { getDispatcher };
