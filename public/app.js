const $ = id => document.getElementById(id);
const shop = { lat: 8.5241, lng: 76.9366 };
const home = { lat: shop.lat + 0.008, lng: shop.lng + 0.012 };
let pos = { lat: shop.lat - 0.007, lng: shop.lng - 0.011 };
let actors, order, offer, target, step = 0;

const xy = p => [200 + (p.lng - shop.lng) * 11000, 150 - (p.lat - shop.lat) * 11000];
const place = (id, p) => { $(id).style.transform = `translate(${xy(p).join('px,')}px)`; };
const log = text => { const li = document.createElement('li'); li.textContent = text; $('log').prepend(li); };

async function api(path, who, body, headers = {}) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(who && { authorization: `Bearer ${who.token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(res.status === 404 && path.includes('eval') ? 'Start the server with EVAL_HOOKS=true.' : data.error.message);
  return data;
}

async function ping() {
  if (target) pos = { lat: pos.lat + (target.lat - pos.lat) * 0.3, lng: pos.lng + (target.lng - pos.lng) * 0.3 };
  place('rider', pos);
  await api(`/api/riders/${actors.riders[0].id}/location`, actors.riders[0], pos);
}

function show(o) {
  $('status').textContent = o.status;
  $('eta').textContent = o.eta_minutes == null ? '–' : `${o.eta_minutes} min`;
}

const setStatus = (who, status) => api(`/api/orders/${order.id}/status`, who, { status });

const steps = [
  ['Place order', async () => {
    actors = await api('/api/eval/actors', null, { riders: 1, restaurants: 1, customers: 1, near: shop, rider_capacity: 2 });
    await ping();
    setInterval(() => ping().catch(e => { $('msg').textContent = e.message; }), 2000);
    order = await api('/api/orders', actors.customers[0], { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Masala dosa', price: 90, quantity: 2 }], dropoff: home }, { 'idempotency-key': crypto.randomUUID() });
    const stream = new EventSource(`/api/orders/${order.id}/track?token=${actors.customers[0].token}`);
    for (const name of ['snapshot', 'status', 'location']) stream.addEventListener(name, e => show(JSON.parse(e.data)));
    $('ask').disabled = false;
  }],
  ['Pay ₹180', async () => {
    const body = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const t = Math.floor(Date.now() / 1000), enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode($('secret').value), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${body}`)))].map(b => b.toString(16).padStart(2, '0')).join('');
    await api('/api/payments/webhook', null, body, { 'x-signature': `t=${t},v1=${sig}` });
  }],
  ['Restaurant accepts', () => setStatus(actors.restaurants[0], 'ACCEPTED')],
  ['Food is ready', () => setStatus(actors.restaurants[0], 'READY')],
  ['Rider accepts offer', async () => {
    const rider = actors.riders[0];
    [offer] = (await api(`/api/riders/${rider.id}/offers`, rider)).offers;
    if (!offer) throw new Error('No offer yet. Wait a second and press again.');
    await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider, {});
    target = shop;
  }],
  ['Rider picks up', async () => { await setStatus(actors.riders[0], 'PICKED_UP'); target = home; }],
  ['Rider delivers', async () => { await setStatus(actors.riders[0], 'DELIVERED'); pos = home; target = null; }],
];

$('next').onclick = async () => {
  const [name, run] = steps[step];
  $('next').disabled = true;
  $('msg').textContent = '';
  try {
    await run();
    log(name);
    step++;
  } catch (e) {
    $('msg').textContent = e.message;
  }
  if (step === steps.length) $('next').textContent = 'Order delivered';
  else { $('next').textContent = steps[step][0]; $('next').disabled = false; }
};
$('ask').onclick = async () => {
  try { log((await api('/api/support/ask', actors.customers[0], { question: 'Where is my order?', order_id: order.id })).answer); }
  catch (e) { $('msg').textContent = e.message; }
};
place('shop', shop); place('home', home); place('rider', pos);
