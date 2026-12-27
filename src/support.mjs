import { get, all, fail } from './core.mjs';
import { findOrder } from './orders.mjs';
import { view } from './tracking.mjs';
import { location } from './geo.mjs';

const min = (from, to = Date.now()) => (to - from) / 60000;

// Rule-based on purpose: ops needs repeatable labels.
export function classify(o) {
  if (o.status === 'CANCELLED') return 'CANCELLED';
  const end = o.delivered_at ?? Date.now();
  if (o.status === 'PLACED') return min(o.created_at) > 5 ? (o.paid ? 'RESTAURANT_NOT_ACCEPTING' : 'PAYMENT_PENDING') : 'ON_TIME';
  if (min(o.accepted_at, o.ready_at ?? end) > 20) return 'KITCHEN_SLOW';
  if (o.ready_at && min(o.ready_at, o.assigned_at ?? end) > 3)
    return get('SELECT 1 FROM offers WHERE order_id=?', o.id) ? 'RIDERS_NOT_ACCEPTING' : 'NO_RIDER_AVAILABLE';
  if (o.status !== 'DELIVERED' && o.rider_id && !location(o.rider_id)) return 'RIDER_OFFLINE';
  if (o.assigned_at && min(o.assigned_at, o.picked_at ?? end) > 15) return 'SLOW_PICKUP';
  if (o.picked_at && min(o.picked_at, end) > 30) return 'SLOW_DELIVERY';
  return 'ON_TIME';
}

export const delays = () => all("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')")
  .map(o => ({ order_id: o.id, status: o.status, reason: classify(o) })).filter(d => d.reason !== 'ON_TIME');

const TEXT = {
  ON_TIME: 'It is within the expected time.', CANCELLED: 'It was cancelled.', PAYMENT_PENDING: 'We are still waiting for payment.',
  RESTAURANT_NOT_ACCEPTING: 'The restaurant has not accepted it yet.', KITCHEN_SLOW: 'The kitchen took longer than usual.',
  RIDERS_NOT_ACCEPTING: 'No rider accepted it quickly.', NO_RIDER_AVAILABLE: 'No rider was available nearby.',
  RIDER_OFFLINE: 'We have lost the rider’s location signal.', SLOW_PICKUP: 'Pickup took longer than usual.', SLOW_DELIVERY: 'The trip is taking longer than usual.',
};
function templated(facts) {
  const eta = facts.eta_minutes == null ? '' : ` Estimated arrival in about ${facts.eta_minutes} minutes.`;
  return `Your order is ${facts.status}. ${TEXT[facts.delay_reason]}${eta}`;
}

// The model gets data only through this tool, which is scoped to the caller's own order.
async function askModel(question, lookup) {
  const tools = [{ name: 'get_order', description: 'Live data for the customer’s order', input_schema: { type: 'object', properties: {} } }];
  const messages = [{ role: 'user', content: question }];
  let facts;
  for (let turn = 0; turn < 3; turn++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: process.env.SUPPORT_MODEL ?? 'claude-haiku-5-5', max_tokens: 300, tools, messages,
        tool_choice: turn ? { type: 'auto' } : { type: 'tool', name: 'get_order' },
        system: 'You are Tomato order support. Answer only from get_order results. State the status exactly as given. Never guess. Two sentences.',
      }),
    });
    if (!res.ok) throw new Error(`model ${res.status}`);
    const msg = await res.json();
    const calls = msg.content.filter(c => c.type === 'tool_use');
    if (!calls.length) return { answer: msg.content.filter(c => c.type === 'text').map(c => c.text).join(' '), facts };
    facts = lookup();
    messages.push({ role: 'assistant', content: msg.content },
      { role: 'user', content: calls.map(c => ({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(facts) })) });
  }
  throw new Error('no answer');
}

// Reject a reply that omits the real status or names a different one.
export function grounded(answer, status) {
  const others = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].filter(s => s !== status);
  return answer.includes(status) && !others.some(s => new RegExp(`\\b${s.replace('_', '[ _]')}\\b`, 'i').test(answer));
}

export async function ask(user, body) {
  if (typeof body.question !== 'string' || !body.question.trim() || body.question.length > 500) fail(400, 'VALIDATION', 'question is required (max 500 characters)');
  const id = body.order_id ?? get('SELECT id FROM orders WHERE customer_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1', user.id)?.id;
  if (!id) return { answer: 'You have no orders yet.', order_id: null, tool_calls: [] };
  const lookup = () => {
    const o = findOrder(user, String(id)), v = view(o);
    return { order_id: o.id, status: o.status, eta_minutes: v.eta_minutes, rider_assigned: !!o.rider_id, delay_reason: classify(o) };
  };
  let facts = lookup(), answer, source = 'template';
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      const r = await askModel(body.question, lookup);
      facts = lookup();
      if (grounded(r.answer, facts.status)) { answer = r.answer; source = 'model'; }
    } catch (e) { console.error('support model failed:', e.message); }
  }
  return { answer: answer ?? templated(facts), source, order_id: facts.order_id, status: facts.status,
    eta_minutes: facts.eta_minutes, delay_reason: facts.delay_reason, tool_calls: ['get_order'] };
}
