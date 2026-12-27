import { config } from './core.mjs';

// In-memory grid index (about 1.1 km cells). Rebuilt within 5 s of a restart by rider pings.
const CELL = 0.01;
const riders = new Map(), cells = new Map();
const key = (a, b) => `${a}:${b}`;

export function km(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * r / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lng - a.lng) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
function remove(id) {
  const old = riders.get(id);
  if (old) cells.get(old.cell)?.delete(id);
  riders.delete(id);
}
export function ping(id, lat, lng) {
  remove(id);
  const cell = key(Math.floor(lat / CELL), Math.floor(lng / CELL));
  riders.set(id, { lat, lng, cell, seen: Date.now() });
  if (!cells.has(cell)) cells.set(cell, new Set());
  cells.get(cell).add(id);
}
export function location(id) {
  const r = riders.get(id);
  return r && Date.now() - r.seen < config.offlineMs ? r : null;
}
export function nearby(point, radius = config.radiusKm) {
  const dLat = Math.ceil(radius / 111 / CELL);
  const dLng = Math.ceil(radius / (111 * Math.max(0.1, Math.cos(point.lat * Math.PI / 180))) / CELL);
  const a = Math.floor(point.lat / CELL), b = Math.floor(point.lng / CELL), out = [];
  for (let i = a - dLat; i <= a + dLat; i++)
    for (let j = b - dLng; j <= b + dLng; j++)
      for (const id of cells.get(key(i, j)) ?? []) {
        const r = location(id);
        if (r) { const d = km(point, r); if (d <= radius) out.push({ id, d }); }
      }
  return out.sort((x, y) => x.d - y.d);
}
export function sweep() { for (const id of riders.keys()) if (!location(id)) remove(id); }
