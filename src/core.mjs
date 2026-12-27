import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomUUID, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

const env = process.env;
export const config = {
  port: Number(env.PORT ?? 3000),
  dbPath: env.DB_PATH ?? 'tomato.db',
  jwtSecret: env.JWT_SECRET ?? randomBytes(32).toString('hex'),
  webhookSecret: env.WEBHOOK_SECRET ?? randomBytes(32).toString('hex'),
  evalHooks: env.EVAL_HOOKS === 'true',
  offerTtlMs: Number(env.OFFER_TTL_MS ?? 30000),
  offlineMs: Number(env.OFFLINE_MS ?? 60000),
  radiusKm: Number(env.RADIUS_KM ?? 5),
  speedKmh: Number(env.RIDER_SPEED_KMH ?? 20),
};

export const db = new DatabaseSync(config.dbPath);
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, role TEXT, email TEXT UNIQUE, pass TEXT, capacity INTEGER, lat REAL, lng REAL);
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, customer_id TEXT, restaurant_id TEXT, rider_id TEXT, status TEXT, total REAL,
  items TEXT, lat REAL, lng REAL, paid INTEGER DEFAULT 0, refund_required INTEGER DEFAULT 0, idem_key TEXT, body_hash TEXT,
  created_at INTEGER, accepted_at INTEGER, ready_at INTEGER, assigned_at INTEGER, picked_at INTEGER, delivered_at INTEGER,
  UNIQUE(customer_id, idem_key));
CREATE INDEX IF NOT EXISTS orders_rider ON orders(rider_id, status);
CREATE TABLE IF NOT EXISTS offers(id TEXT PRIMARY KEY, order_id TEXT, rider_id TEXT, state TEXT, expires_at INTEGER);
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id, state);
CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id) WHERE state='PENDING';
CREATE TABLE IF NOT EXISTS jobs(order_id TEXT PRIMARY KEY, run_at INTEGER);
CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, order_id TEXT, received_at INTEGER);
`);

export const get = (sql, ...a) => db.prepare(sql).get(...a);
export const all = (sql, ...a) => db.prepare(sql).all(...a);
export const run = (sql, ...a) => db.prepare(sql).run(...a);
// node:sqlite is synchronous: nothing can interleave inside fn, and IMMEDIATE locks out other writers.
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const fail = (status, code, message) => { throw new ApiError(status, code, message); };
export const uid = () => randomUUID();

export const hmac = (secret, data) => createHmac('sha256', secret).update(data).digest();
export const safeEqual = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

export function sign(user) {
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) + 86400 })}`;
  return `${body}.${hmac(config.jwtSecret, body).toString('base64url')}`;
}
export function verify(token = '') {
  const [h, p, s] = token.split('.');
  if (!s || !safeEqual(Buffer.from(s, 'base64url'), hmac(config.jwtSecret, `${h}.${p}`))) fail(401, 'UNAUTHORIZED', 'Missing or invalid token');
  const c = JSON.parse(Buffer.from(p, 'base64url'));
  if (c.exp < Date.now() / 1000) fail(401, 'UNAUTHORIZED', 'Token expired');
  return { id: c.sub, role: c.role };
}
export const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
export const checkPassword = (pw, stored) => safeEqual(Buffer.from(hashPassword(pw, stored.split(':')[0])), Buffer.from(stored));

export const isNum = v => typeof v === 'number' && Number.isFinite(v);
export const isPoint = p => isNum(p?.lat) && isNum(p?.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
