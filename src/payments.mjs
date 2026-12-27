import { config, get, run, tx, fail, hmac, safeEqual } from './core.mjs';
import { publish } from './tracking.mjs';

export function webhook(raw, header = '') {
  const parts = Object.fromEntries(header.split(',').map(p => p.trim().split('=')));
  const { t, v1 } = parts;
  if (!t || !v1 || !safeEqual(Buffer.from(v1, 'hex'), hmac(config.webhookSecret, Buffer.concat([Buffer.from(`${t}.`), raw]))))
    fail(401, 'BAD_SIGNATURE', 'Invalid signature');
  if (!(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
  let e;
  try { e = JSON.parse(raw); } catch { fail(400, 'BAD_JSON', 'Invalid JSON'); }
  if (typeof e?.id !== 'string' || typeof e.type !== 'string') fail(400, 'VALIDATION', 'id and type are required');
  if (e.type !== 'payment.succeeded') return { received: true, ignored: true };

  const out = tx(() => {
    if (get('SELECT 1 FROM events WHERE id=?', e.id)) return { received: true, duplicate: true };
    const o = get('SELECT * FROM orders WHERE id=?', String(e.data?.order_id)) ?? fail(404, 'NOT_FOUND', 'Order not found');
    if (!(Math.abs(Number(e.data.amount) - o.total) < 0.005)) fail(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    run('INSERT INTO events VALUES(?,?,?)', e.id, o.id, Date.now());
    run('UPDATE orders SET paid=1, refund_required=? WHERE id=?', o.status === 'CANCELLED' ? 1 : 0, o.id);
    return { received: true, order_id: o.id };
  });
  if (out.order_id) publish(out.order_id, 'status');
  return out;
}
