import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

Object.assign(process.env, { DB_PATH: ':memory:', EVAL_HOOKS: 'true', OFFER_TTL_MS: '600', WEBHOOK_SECRET: 'whsec_aiopen_r2_test' });
const { start } = await import('../src/server.mjs');
let server, base;
before(async () => { server = await start(0); base = `http://localhost:${server.address().port}`; });
after(() => { server.closeAllConnections(); server.close(); });

const call = async (method, path, { token, body, headers } = {}) => {
  const r = await fetch(base + path, { method, body: body && JSON.stringify(body), headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: r.status, body: await r.json() };
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let area = 0;
const actors = async (riders, cap = 2) => {
  const near = { lat: 8 + area++, lng: 76.9 };
  const a = (await call('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near, rider_capacity: cap } })).body;
  for (const [i, r] of a.riders.entries())
    await call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat: near.lat + i * 0.001, lng: near.lng } });
  return a;
};
const place = (a, key, total = 100) => call('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': key }, body: { restaurant_id: a.restaurants[0].id, total } });
const status = (a, id, s, token = a.restaurants[0].token) => call('POST', `/api/orders/${id}/status`, { token, body: { status: s } });
const pay = (id, amount = 100, evt = `evt_${id}`, secret = 'whsec_aiopen_r2_test') => {
  const body = { id: evt, type: 'payment.succeeded', data: { order_id: id, amount } }, t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${JSON.stringify(body)}`).digest('hex');
  return call('POST', '/api/payments/webhook', { body, headers: { 'x-signature': `t=${t},v1=${v1}` } });
};
const ready = async (a, key) => {
  const { id } = (await place(a, key)).body;
  await pay(id); await status(a, id, 'ACCEPTED'); await status(a, id, 'READY');
  return id;
};
const offers = async r => (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, o) => call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });

test('idempotency, payment gate, signature, transitions', async () => {
  const a = await actors(1);
  const [x, y] = await Promise.all([place(a, 'k'), place(a, 'k')]);
  assert.equal(x.body.id, y.body.id);
  assert.equal((await place(a, 'k', 5)).status, 409);
  const id = x.body.id;
  assert.equal((await status(a, id, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await pay(id, 100, 'bad', 'wrong')).status, 401);
  assert.equal((await pay(id, 1)).status, 422);
  assert.equal((await pay(id)).status, 200);
  assert.equal((await pay(id)).body.duplicate, true);
  assert.equal((await status(a, id, 'READY')).status, 409);
});

test('offer expires, moves on, and late accept is rejected', async () => {
  const a = await actors(2);
  await ready(a, 'e');
  await sleep(300);
  const [first] = await offers(a.riders[0]);
  assert.ok(first, 'nearest rider is offered first');
  await sleep(700);
  assert.equal((await accept(a.riders[0], first)).status, 409);
  const [second] = await offers(a.riders[1]);
  assert.equal((await accept(a.riders[1], second)).status, 200);
});

test('parallel dispatch never exceeds capacity or double assigns', async () => {
  const a = await actors(3, 2);
  const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => ready(a, `p${i}`)));
  await sleep(400);
  const open = await Promise.all(a.riders.map(offers));
  assert.ok(open.every(o => o.length <= 2));
  assert.equal(new Set(open.flat().map(o => o.order_id)).size, open.flat().length);
  const results = await Promise.all(open.flatMap((list, i) => list.flatMap(o => [accept(a.riders[i], o), accept(a.riders[i], o)])));
  assert.ok(results.every(r => r.status === 200));
  const orders = await Promise.all(ids.map(id => call('GET', `/api/orders/${id}`, { token: a.customers[0].token })));
  const per = Object.groupBy(orders.filter(o => o.body.rider_id), o => o.body.rider_id);
  assert.equal(Object.values(per).flat().length, 6);
  assert.ok(Object.values(per).every(l => l.length === 2));
});

test('full delivery, tracking stream and support', async () => {
  const a = await actors(1), r = a.riders[0], c = a.customers[0];
  const id = await ready(a, 'f');
  const stream = await fetch(`${base}/api/orders/${id}/track?token=${c.token}`);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /snapshot/);
  await sleep(300);
  await accept(r, (await offers(r))[0]);
  assert.match(new TextDecoder().decode((await reader.read()).value), /"rider_id":"/);
  await reader.cancel();
  assert.equal((await status(a, id, 'PICKED_UP', r.token)).status, 200);
  assert.equal((await status(a, id, 'DELIVERED', r.token)).status, 200);
  const s = await call('POST', '/api/support/ask', { token: c.token, body: { question: 'Where is my order?' } });
  assert.equal(s.body.status, 'DELIVERED');
  assert.match(s.body.answer, /DELIVERED/);
});
