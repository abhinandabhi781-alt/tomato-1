import { config, get, all, run, tx, uid, fail } from './core.mjs';
import { nearby, location, sweep } from './geo.mjs';
import { userById, publish, heartbeat } from './tracking.mjs';

export const enqueue = (orderId, delay = 0) =>
  run('INSERT INTO jobs VALUES(?,?) ON CONFLICT(order_id) DO UPDATE SET run_at=excluded.run_at', orderId, Date.now() + delay);

// Carried orders plus (optionally) offers still waiting for an answer.
function load(riderId, withOffers) {
  const carried = get("SELECT COUNT(*) n FROM orders WHERE rider_id=? AND status NOT IN ('DELIVERED','CANCELLED')", riderId).n;
  if (!withOffers) return carried;
  return carried + get("SELECT COUNT(*) n FROM offers WHERE rider_id=? AND state='PENDING' AND expires_at>?", riderId, Date.now()).n;
}

function dispatch(orderId) {
  tx(() => {
    const o = get('SELECT * FROM orders WHERE id=?', orderId);
    if (!o || o.status !== 'READY' || o.rider_id) return run('DELETE FROM jobs WHERE order_id=?', orderId);
    const live = get("SELECT * FROM offers WHERE order_id=? AND state='PENDING'", orderId);
    if (live && live.expires_at > Date.now()) return enqueue(orderId, live.expires_at - Date.now());
    if (live) run("UPDATE offers SET state='EXPIRED' WHERE id=?", live.id);

    const tried = new Map(all('SELECT rider_id, COUNT(*) n FROM offers WHERE order_id=? GROUP BY rider_id', orderId).map(r => [r.rider_id, r.n]));
    // Nearest rider among those asked the fewest times, so everyone gets a turn before anyone is asked twice.
    const free = nearby(userById(o.restaurant_id))
      .filter(r => load(r.id, true) < userById(r.id).capacity)
      .sort((a, b) => (tried.get(a.id) ?? 0) - (tried.get(b.id) ?? 0) || a.d - b.d);
    if (!free.length) return enqueue(orderId, 1000);
    run("INSERT INTO offers VALUES(?,?,?,'PENDING',?)", uid(), orderId, free[0].id, Date.now() + config.offerTtlMs);
    enqueue(orderId, config.offerTtlMs);
  });
}

export function accept(riderId, offerId) {
  const orderId = tx(() => {
    const f = get('SELECT * FROM offers WHERE id=? AND rider_id=?', offerId, riderId) ?? fail(404, 'NOT_FOUND', 'Offer not found');
    const o = get('SELECT * FROM orders WHERE id=?', f.order_id);
    if (f.state === 'ACCEPTED' && o.rider_id === riderId) return o.id; // safe retry
    if (f.state !== 'PENDING' || f.expires_at <= Date.now()) fail(409, 'OFFER_EXPIRED', 'Offer is no longer open');
    if (o.status !== 'READY' || o.rider_id) fail(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');
    if (!location(riderId)) fail(409, 'RIDER_OFFLINE', 'Send a location ping first');
    if (load(riderId, false) >= userById(riderId).capacity) fail(409, 'CAPACITY_FULL', 'Rider is at capacity');
    run('UPDATE orders SET rider_id=?, assigned_at=? WHERE id=? AND rider_id IS NULL', riderId, Date.now(), o.id);
    run("UPDATE offers SET state='ACCEPTED' WHERE id=?", offerId);
    run('DELETE FROM jobs WHERE order_id=?', o.id);
    return o.id;
  });
  publish(orderId, 'status');
  return orderId;
}

export function startWorker() {
  const work = setInterval(() => {
    for (const j of all('SELECT order_id FROM jobs WHERE run_at<=? ORDER BY run_at LIMIT 100', Date.now())) {
      try { dispatch(j.order_id); } catch (e) { console.error('dispatch failed', j.order_id, e); }
    }
  }, 100);
  const house = setInterval(() => { sweep(); heartbeat(); }, 10000);
  return () => { clearInterval(work); clearInterval(house); };
}
