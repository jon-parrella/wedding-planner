'use strict';
/**
 * Let's Get Married – tiny zero-dependency server.
 *  - Serves the planner (public/index.html)
 *  - GET/PUT /api/data  → one JSON document, stored in Postgres (DATABASE_URL) or on disk (DATA_DIR)
 *  - HTTP Basic auth (APP_PASSWORD) – the data contains guest names
 *  - Rolling backups and a compare-and-set revision check (no silent overwrites)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStore } = require('./store');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const APP_USER = process.env.APP_USER || 'wedding';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const MAX_BODY = 5 * 1024 * 1024;
const INDEX = path.join(__dirname, 'public', 'index.html');
// PWA files: served without a login (the browser fetches them without credentials; they hold nothing private)
const PWA = {
  '/manifest.webmanifest': ['application/manifest+json', 'public, max-age=3600'],
  '/icon-192.png': ['image/png', 'public, max-age=86400'],
  '/icon-512.png': ['image/png', 'public, max-age=86400'],
  '/icon.svg': ['image/svg+xml', 'public, max-age=86400'],
  '/sw.js': ['text/javascript; charset=utf-8', 'no-cache'],
};

if (!APP_PASSWORD && process.env.NODE_ENV === 'production') {
  console.error('FATAL: APP_PASSWORD is not set. Refusing to start in production without a password.');
  process.exit(1);
}
if (!APP_PASSWORD) console.warn('WARNING: APP_PASSWORD not set – the app is open to anyone who can reach it.');

function validate(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'data must be an object';
  if (!Array.isArray(d.tables) || !Array.isArray(d.guests)) return 'data.tables and data.guests must be arrays';
  for (const k of ['expenses', 'payments', 'paymentMethods'])
    if (d[k] !== undefined && !Array.isArray(d[k])) return `data.${k} must be an array`;
  return null;
}

/* ---------- auth ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest();
function authorized(req) {
  if (!APP_PASSWORD) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  const p = rest.join(':');
  const okU = crypto.timingSafeEqual(sha(u), sha(APP_USER));
  const okP = crypto.timingSafeEqual(sha(p), sha(APP_PASSWORD));
  return okU && okP;
}

/* ---------- http ---------- */
const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; worker-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'",
};
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  const hsts = res.req && res.req.headers['x-forwarded-proto'] === 'https' ? { 'Strict-Transport-Security': 'max-age=31536000' } : {};
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SEC, ...hsts, ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('Payload too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });

    if (PWA[url.pathname] && (req.method === 'GET' || req.method === 'HEAD')) {
      const [type, cache] = PWA[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', path.basename(url.pathname))), type, { 'Cache-Control': cache });
    }

    if (!authorized(req))
      return send(res, 401, { error: 'Authentication required' }, 'application/json', { 'WWW-Authenticate': 'Basic realm="Lets Get Married", charset="UTF-8"' });

    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
      return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
    }

    if (url.pathname === '/api/data') {
      if (req.method === 'GET') return send(res, 200, await store.get());
      if (req.method === 'PUT') {
        let body;
        try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'Payload too large' : 'Invalid JSON' }); }
        const err = validate(body && body.data);
        if (err) return send(res, 400, { error: err });
        if (!Number.isInteger(body.rev)) return send(res, 400, { error: 'rev must be an integer' });
        const r = await store.put(body.rev, body.data);
        if (!r.ok) return send(res, 409, { error: 'Data was changed elsewhere', rev: r.rev });
        return send(res, 200, { rev: r.rev, updatedAt: r.updatedAt });
      }
      return send(res, 405, { error: 'Method not allowed' });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
});

let store;
(async () => {
  store = await createStore(process.env);
  server.listen(PORT, () => console.log(`Listening on :${PORT}  storage=${store.kind}  auth=${APP_PASSWORD ? 'on' : 'OFF'}`));
})().catch(e => { console.error('FATAL: could not start:', e.message); process.exit(1); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(async () => { try { await store.close(); } catch (e) {} process.exit(0); }));
