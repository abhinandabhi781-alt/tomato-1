// Usage: BASE_URL=http://localhost:3000 WEBHOOK_SECRET=... node scripts/simulate.mjs  (server needs EVAL_HOOKS=true)
import { createHmac, randomUUID } from 'node:crypto';
const base = process.env.BASE_URL ?? 'http://localhost:3000';
const secret = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const near = { lat: 8.5241, lng: 76.9366 };
const call = async (path, token, body, headers = {}) => {
  const r = await fetch(base + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}`, ...headers } });
  const data = await r.json();
  if (!r.ok) throw new Error(`${path}: ${data.error.code}`);
  return data;
};
const a = await call('/api/eval/actors', '', { riders: 100, restaurants: 10, customers: 50, near, rider_capacity: 2 });
const pos = new Map(a.riders.map(r => [r.id, { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 }]));
const move = () => Promise.all(a.riders.map(r => {
  const p = pos.get(r.id);
  p.lat += (Math.random() - 0.5) * 0.0005; p.lng += (Math.random() - 0.5) * 0.0005;
  return call(`/api/riders/${r.id}/location`, r.token, p);
}));
await move();
const timer = setInterval(() => move().catch(e => console.error(e.message)), 5000);

const started = Date.now();
const orders = await Promise.all(Array.from({ length: 200 }, async (_, i) => {
  const shop = a.restaurants[i % 10], c = a.customers[i % 50];
  const o = await call('/api/orders', c.token, { restaurant_id: shop.id, total: 250 }, { 'idempotency-key': randomUUID() });
  const event = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await call('/api/payments/webhook', '', JSON.parse(event), { 'x-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${event}`).digest('hex')}` });
  for (const status of ['ACCEPTED', 'READY']) await call(`/api/orders/${o.id}/status`, shop.token, { status });
  return o.id;
}));
console.log(`${orders.length} orders READY`);

const delivered = new Set(), carried = new Map();
while (delivered.size < orders.length && Date.now() - started < 120000) {
  await Promise.all(a.riders.map(async r => {
    for (const id of carried.get(r.id) ?? []) {
      for (const status of ['PICKED_UP', 'DELIVERED']) await call(`/api/orders/${id}/status`, r.token, { status });
      delivered.add(id);
    }
    carried.set(r.id, []);
    for (const f of (await call(`/api/riders/${r.id}/offers`, r.token)).offers) {
      await call(`/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token, {});
      carried.get(r.id).push(f.order_id);
    }
  }));
  console.log(`delivered ${delivered.size}/200`);
  await new Promise(r => setTimeout(r, 500));
}
clearInterval(timer);
console.log(`done in ${(Date.now() - started) / 1000}s`);
process.exit(delivered.size === 200 ? 0 : 1);
