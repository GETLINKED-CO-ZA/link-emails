// Best-effort limit: counts per server instance and resets on restart.
const hits = new Map();
const key = (req, name) => name + ':' + String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
const recent = (k) => (hits.get(k) || []).filter((t) => Date.now() - t < 900000);
export function blocked(req, name, max) { return recent(key(req, name)).length >= max; }
export function count(req, name) { const k = key(req, name); hits.set(k, [...recent(k), Date.now()]); }
