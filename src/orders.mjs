import { get, all, run, tx, uid, fail, isNum, isPoint, hmac } from './core.mjs';
import { view, publish, userById } from './tracking.mjs';
import { enqueue } from './dispatch.mjs';

export function createOrder(user, body, key) {
  if (user.role !== 'customer') fail(403, 'FORBIDDEN', 'Only customers place orders');
  if (!key || key.length > 200) fail(400, 'VALIDATION', 'Idempotency-Key header is required');
  const hash = hmac('order', JSON.stringify(body)).toString('hex');
  return tx(() => {
    const prior = get('SELECT * FROM orders WHERE customer_id=? AND idem_key=?', user.id, key);
    if (prior) {
      if (prior.body_hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT', 'Key was used with a different body');
      return view(prior);
    }
    const shop = userById(String(body.restaurant_id ?? body.restaurantId));
    if (shop?.role !== 'restaurant') fail(400, 'VALIDATION', 'Unknown restaurant_id');
    const items = body.items ?? [];
    if (!Array.isArray(items) || items.length > 100) fail(400, 'VALIDATION', 'items must be an array');
    let sum = 0;
    for (const i of items) {
      const price = i?.price ?? 0, qty = i?.quantity ?? i?.qty ?? 1;
      if (!isNum(price) || price < 0 || !Number.isInteger(qty) || qty < 1) fail(400, 'VALIDATION', 'Bad item price or quantity');
      sum += price * qty;
    }
    const total = Math.round((sum || Number(body.total ?? body.amount)) * 100) / 100;
    if (!Number.isFinite(total) || !(total > 0)) fail(400, 'VALIDATION', 'Order needs priced items or a positive total');
    const me = userById(user.id), drop = body.dropoff ?? body.delivery_location ?? { lat: me.lat, lng: me.lng };
    if (!isPoint(drop)) fail(400, 'VALIDATION', 'dropoff {lat,lng} is required');
    const id = uid();
    run(`INSERT INTO orders(id,customer_id,restaurant_id,status,total,items,lat,lng,idem_key,body_hash,created_at)
      VALUES(?,?,?,'PLACED',?,?,?,?,?,?,?)`, id, user.id, shop.id, total, JSON.stringify(items), drop.lat, drop.lng, key, hash, Date.now());
    return view(get('SELECT * FROM orders WHERE id=?', id));
  });
}

export function findOrder(user, id) {
  const o = get('SELECT * FROM orders WHERE id=?', id);
  const mine = o && (user.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id));
  return mine ? o : fail(404, 'NOT_FOUND', 'Order not found');
}

const RULES = {
  ACCEPTED: { from: ['PLACED'], by: ['restaurant'], stamp: 'accepted_at' },
  READY: { from: ['ACCEPTED'], by: ['restaurant'], stamp: 'ready_at' },
  PICKED_UP: { from: ['READY'], by: ['rider'], stamp: 'picked_at' },
  DELIVERED: { from: ['PICKED_UP'], by: ['rider'], stamp: 'delivered_at' },
  CANCELLED: { from: ['PLACED', 'ACCEPTED', 'READY'], by: ['customer', 'restaurant'] },
};

export function setStatus(user, id, status) {
  const rule = Object.hasOwn(RULES, status) ? RULES[status] : fail(400, 'VALIDATION', 'Unknown status');
  tx(() => {
    const o = findOrder(user, id);
    if (user.role !== 'admin' && !rule.by.includes(user.role)) fail(403, 'FORBIDDEN', `${user.role} cannot set ${status}`);
    if (!rule.from.includes(o.status) || (user.role === 'customer' && o.status !== 'PLACED'))
      fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${status}`);
    if (status === 'ACCEPTED' && !o.paid) fail(409, 'PAYMENT_REQUIRED', 'Order is not paid');
    if (status === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');
    run('UPDATE orders SET status=? WHERE id=?', status, id);
    if (rule.stamp) run(`UPDATE orders SET ${rule.stamp}=? WHERE id=?`, Date.now(), id);
    if (status === 'CANCELLED') {
      run('UPDATE orders SET refund_required=paid WHERE id=?', id);
      run("UPDATE offers SET state='REVOKED' WHERE order_id=? AND state='PENDING'", id);
      run('DELETE FROM jobs WHERE order_id=?', id);
    }
    if (status === 'READY') enqueue(id);
  });
  publish(id, 'status');
  return view(get('SELECT * FROM orders WHERE id=?', id));
}
