// lib/memoCache.js — tiny in-memory answer cache (2 Dec 2026).
// Why: on Render there is NO CDN in front of the server, so the "Cache-Control: s-maxage" headers of api/data.js do nothing —
// before this, every phone that opened the Task / Invite tab made its own database read. Now the first request reads the database
// and everybody else gets the same answer from memory for `ttlMs` (zero database cost, almost zero CPU).
// Also: two requests that arrive at the same moment share ONE database read (the pending promise is cached too).
const store = new Map();   // key -> { at, ttl, p }
const MAX_KEYS = 300;

export async function memo(key, ttlMs, fn) {
    const now = Date.now();
    const hit = store.get(key);
    if (hit && now - hit.at < hit.ttl) return hit.p;
    if (store.size >= MAX_KEYS) {
        for (const [k, v] of store) if (now - v.at >= v.ttl) store.delete(k);
        if (store.size >= MAX_KEYS) store.delete(store.keys().next().value);
    }
    const entry = { at: now, ttl: ttlMs, p: Promise.resolve().then(fn) };
    store.set(key, entry);
    try { return await entry.p; }
    catch (e) { if (store.get(key) === entry) store.delete(key); throw e; }   // never cache a failure
}
export function memoClear(prefix = '') { for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k); }
