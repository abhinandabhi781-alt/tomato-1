const route = (method, path, summary, example) => ({ method, path, summary, example });
export const routes = [
  route('post', '/api/auth/register', 'Register', { email: 'a@b.co', password: 'password123', role: 'customer|restaurant|rider', location: { lat: 8.52, lng: 76.93 } }),
  route('post', '/api/auth/login', 'Log in', { email: 'a@b.co', password: 'password123' }),
  route('post', '/api/orders', 'Place order (Idempotency-Key header)', { restaurant_id: 'id', items: [{ name: 'Dosa', price: 80, quantity: 2 }], dropoff: { lat: 8.52, lng: 76.93 } }),
  route('get', '/api/orders/{id}', 'Get order'),
  route('post', '/api/orders/{id}/status', 'Change status', { status: 'ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED' }),
  route('get', '/api/orders/{id}/track', 'SSE stream (Bearer header or ?token=)'),
  route('post', '/api/riders/{id}/location', 'Location ping', { lat: 8.52, lng: 76.93 }),
  route('get', '/api/riders/{id}/offers', 'Open offers'),
  route('post', '/api/riders/{id}/offers/{offerId}/accept', 'Accept offer'),
  route('post', '/api/payments/webhook', 'Signed payment webhook (X-Signature)', { id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'id', amount: 160 } }),
  route('post', '/api/support/ask', 'Ask support', { question: 'Where is my order?', order_id: 'optional' }),
  route('get', '/api/ops/delays', 'Delay reasons (admin)'),
  route('post', '/api/eval/actors', 'Test actors (EVAL_HOOKS=true)', { riders: 2, restaurants: 1, customers: 1, near: { lat: 8.52, lng: 76.93 }, rider_capacity: 2 }),
];
export function openapi() {
  const paths = {};
  for (const r of routes) {
    const parameters = [...r.path.matchAll(/\{(\w+)\}/g)].map(m => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    if (r.path === '/api/orders') parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } });
    (paths[r.path] ??= {})[r.method] = {
      summary: r.summary, parameters, responses: { 200: { description: 'OK' }, default: { description: '{"error":{"code","message"}}' } },
      ...(r.example && { requestBody: { content: { 'application/json': { example: r.example } } } }),
      security: /auth|webhook|eval/.test(r.path) ? [] : [{ bearer: [] }],
    };
  }
  return { openapi: '3.0.3', info: { title: 'Tomato Dispatch API', version: '1.0.0' }, paths,
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } } };
}
export const html = () => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Tomato API</title>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,700&display=swap">
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <header><h1>Tomato Dispatch API</h1><a href="/">Back to app</a></header>
  <main class="docs">
    <p class="docs-intro">Reference for all HTTP endpoints. <a href="/openapi.json">OpenAPI JSON</a></p>
    ${routes.map(r => `<section class="route">
      <h3><span class="method method-${r.method}">${r.method.toUpperCase()}</span> <code>${r.path}</code></h3>
      <p>${r.summary}</p>
      ${r.example ? `<pre>${JSON.stringify(r.example, null, 2)}</pre>` : ''}
    </section>`).join('\n    ')}
  </main>
</body>
</html>`;
