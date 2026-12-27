import http from 'node:http';
import { readFileSync } from 'node:fs';
import { config, get, all, run, tx, fail, uid, sign, verify, hashPassword, checkPassword, isPoint, ApiError } from './core.mjs';
import { ping } from './geo.mjs';
import { subscribe, publishRider } from './tracking.mjs';
import { accept, startWorker } from './dispatch.mjs';
import { createOrder, findOrder, setStatus } from './orders.mjs';
import { view } from './tracking.mjs';
import { webhook } from './payments.mjs';
import { ask, delays } from './support.mjs';
import { openapi, html } from './docs.mjs';

const STATIC = Object.fromEntries([['/', 'index.html', 'text/html'], ['/style.css', 'style.css', 'text/css'], ['/app.js', 'app.js', 'text/javascript']]
  .map(([url, file, type]) => [url, { type: `${type}; charset=utf-8`, data: readFileSync(new URL(`../public/${file}`, import.meta.url)) }]));

const addUser = (role, { email = null, pass = null, capacity = null, lat = null, lng = null }) => {
  const id = uid();
  run('INSERT INTO users VALUES(?,?,?,?,?,?,?)', id, role, email, pass, capacity, lat, lng);
  return { id, role };
};

if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD && !get('SELECT 1 FROM users WHERE email=?', process.env.ADMIN_EMAIL))
  addUser('admin', { email: process.env.ADMIN_EMAIL, pass: hashPassword(process.env.ADMIN_PASSWORD) });

function register(b) {
  if (!['customer', 'restaurant', 'rider'].includes(b.role)) fail(400, 'VALIDATION', 'role must be customer, restaurant or rider');
  if (typeof b.email !== 'string' || !/^\S+@\S+\.\S+$/.test(b.email) || typeof b.password !== 'string' || b.password.length < 8)
    fail(400, 'VALIDATION', 'Valid email and password of 8+ characters required');
  if (b.role !== 'rider' && !isPoint(b.location)) fail(400, 'VALIDATION', 'location {lat,lng} is required');
  const capacity = b.role === 'rider' ? b.capacity ?? 2 : null;
  if (capacity !== null && !(Number.isInteger(capacity) && capacity >= 1 && capacity <= 10)) fail(400, 'VALIDATION', 'capacity must be 1-10');
  if (get('SELECT 1 FROM users WHERE email=?', b.email)) fail(409, 'EMAIL_TAKEN', 'Email already registered');
  const u = addUser(b.role, { email: b.email, pass: hashPassword(b.password), capacity, lat: b.location?.lat, lng: b.location?.lng });
  return { id: u.id, role: u.role, token: sign(u) };
}

function evalActors(b) {
  if (!isPoint(b.near)) fail(400, 'VALIDATION', 'near {lat,lng} is required');
  const capacity = b.rider_capacity ?? 2;
  if (!Number.isInteger(capacity) || capacity < 1) fail(400, 'VALIDATION', 'Bad rider_capacity');
  const make = (role, n = 0, extra = {}) => {
    if (!Number.isInteger(n) || n < 0 || n > 1000) fail(400, 'VALIDATION', 'Counts must be 0-1000');
    return Array.from({ length: n }, () => {
      const u = addUser(role, { lat: b.near.lat, lng: b.near.lng, ...extra });
      return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity }) };
    });
  };
  return tx(() => ({ riders: make('rider', b.riders, { capacity }), restaurants: make('restaurant', b.restaurants), customers: make('customer', b.customers) }));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > 65536) fail(413, 'TOO_LARGE', 'Body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
function parse(raw) {
  try {
    const b = JSON.parse(raw.length ? raw : '{}');
    if (b && typeof b === 'object' && !Array.isArray(b)) return b;
  } catch { /* falls through */ }
  fail(400, 'BAD_JSON', 'Body must be a JSON object');
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x'), path = url.pathname, method = req.method;
  const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (method === 'GET' && Object.hasOwn(STATIC, path)) { res.writeHead(200, { 'content-type': STATIC[path].type }); return res.end(STATIC[path].data); }
  if (method === 'GET' && path === '/health') return json(200, { ok: true });
  if (method === 'GET' && path === '/openapi.json') return json(200, openapi());
  if (method === 'GET' && path === '/docs') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html()); }

  const raw = method === 'POST' ? await readBody(req) : null;
  if (method === 'POST' && path === '/api/payments/webhook') return json(200, webhook(raw, req.headers['x-signature']));
  const body = raw && parse(raw);
  if (method === 'POST' && path === '/api/auth/register') return json(201, register(body));
  if (method === 'POST' && path === '/api/auth/login') {
    const u = get('SELECT * FROM users WHERE email=?', String(body.email));
    if (!u?.pass || !checkPassword(String(body.password), u.pass)) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
    return json(200, { id: u.id, role: u.role, token: sign(u) });
  }
  if (method === 'POST' && path === '/api/eval/actors' && config.evalHooks) return json(201, evalActors(body));

  const user = verify(req.headers.authorization?.replace(/^Bearer /, '') ?? (path.endsWith('/track') ? url.searchParams.get('token') ?? '' : ''));
  let m;
  if (method === 'POST' && path === '/api/orders') return json(201, createOrder(user, body, req.headers['idempotency-key']));
  if ((m = path.match(/^\/api\/orders\/([^/]+)(\/status|\/track)?$/))) {
    if (method === 'GET' && !m[2]) return json(200, view(findOrder(user, m[1])));
    if (method === 'GET' && m[2] === '/track') return subscribe(findOrder(user, m[1]), res);
    if (method === 'POST' && m[2] === '/status') return json(200, setStatus(user, m[1], body.status));
  }
  if ((m = path.match(/^\/api\/riders\/([^/]+)\/(location|offers)(?:\/([^/]+)\/accept)?$/))) {
    const [, riderId, kind, offerId] = m;
    if (user.role !== 'admin' && (user.role !== 'rider' || user.id !== riderId)) fail(403, 'FORBIDDEN', 'Not your rider account');
    if (method === 'POST' && kind === 'location' && !offerId) {
      if (!isPoint(body)) fail(400, 'VALIDATION', 'lat and lng are required');
      if (get('SELECT role FROM users WHERE id=?', riderId)?.role !== 'rider') fail(404, 'NOT_FOUND', 'Rider not found');
      ping(riderId, body.lat, body.lng);
      publishRider(riderId);
      return json(200, { ok: true });
    }
    if (method === 'GET' && kind === 'offers' && !offerId)
      return json(200, { offers: all("SELECT id offer_id, order_id, expires_at FROM offers WHERE rider_id=? AND state='PENDING' AND expires_at>?", riderId, Date.now()) });
    if (method === 'POST' && kind === 'offers' && offerId) return json(200, view(get('SELECT * FROM orders WHERE id=?', accept(riderId, offerId))));
  }
  if (method === 'POST' && path === '/api/support/ask') return json(200, await ask(user, body));
  if (method === 'GET' && path === '/api/ops/delays') {
    if (user.role !== 'admin') fail(403, 'FORBIDDEN', 'Admin only');
    return json(200, { delays: delays() });
  }
  fail(404, 'NOT_FOUND', 'No such route');
}

export function start(port = config.port) {
  const stop = startWorker();
  const server = http.createServer((req, res) => handle(req, res).catch(e => {
    const known = e instanceof ApiError;
    if (!known) console.error(e);
    if (res.headersSent) return res.end();
    res.writeHead(known ? e.status : 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: known ? e.code : 'INTERNAL', message: known ? e.message : 'Internal error' } }));
  }));
  server.on('close', stop);
  return new Promise(r => server.listen(port, () => r(server)));
}
if (import.meta.main ?? process.argv[1]?.endsWith('server.mjs')) start().then(s => console.log(`listening on ${s.address().port}`));
