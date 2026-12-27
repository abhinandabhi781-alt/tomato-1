import { config, get, all } from './core.mjs';
import { km, location } from './geo.mjs';

export const userById = id => get('SELECT * FROM users WHERE id=?', id);

export function eta(o) {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const minutes = (a, b) => km(a, b) / config.speedKmh * 60;
  const shop = userById(o.restaurant_id), drop = o, rider = o.rider_id && location(o.rider_id);
  if (o.status === 'PICKED_UP') return Math.ceil(minutes(rider || shop, drop));
  const prep = o.status === 'READY' ? 0 : Math.max(0, 15 - (Date.now() - (o.accepted_at ?? Date.now())) / 60000);
  return Math.ceil(Math.max(prep, rider ? minutes(rider, shop) : 5) + minutes(shop, drop));
}
export function view(o) {
  const r = o.rider_id && location(o.rider_id);
  return {
    id: o.id, status: o.status, total: o.total, paid: !!o.paid, refund_required: !!o.refund_required,
    customer_id: o.customer_id, restaurant_id: o.restaurant_id, rider_id: o.rider_id,
    items: JSON.parse(o.items), dropoff: { lat: o.lat, lng: o.lng },
    rider_location: r ? { lat: r.lat, lng: r.lng, at: new Date(r.seen).toISOString() } : null,
    eta_minutes: eta(o), created_at: new Date(o.created_at).toISOString(),
  };
}

const subs = new Map();
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
export function subscribe(order, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  send(res, 'snapshot', view(order));
  if (!subs.has(order.id)) subs.set(order.id, new Set());
  subs.get(order.id).add(res);
  res.on('close', () => { subs.get(order.id)?.delete(res); if (!subs.get(order.id)?.size) subs.delete(order.id); });
}
export function publish(orderId, event) {
  if (!subs.has(orderId)) return;
  const data = view(get('SELECT * FROM orders WHERE id=?', orderId));
  for (const res of subs.get(orderId)) send(res, event, data);
}
export function publishRider(riderId) {
  for (const o of all("SELECT id FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP','ACCEPTED')", riderId)) publish(o.id, 'location');
}
export const heartbeat = () => { for (const set of subs.values()) for (const res of set) res.write(': ping\n\n'); };
