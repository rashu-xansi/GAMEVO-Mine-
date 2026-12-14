// lib/farm.js — shared farm maths (13 Dec 2026). Used by api/farm.js (state / buy) and api/earn.js (farmStart / farmClaim).
// A pen is stored on the user as farm.pens.<animal> = { n: animals, at: ms of the last fold/collect, bank: produce already folded in }.
// Produce is NEVER stored as a ticking number - it is always worked out from (n, at, bank, now), so nothing has to run in the background.
import { FARM_ANIMALS, FARM_ORDER, FARM_MAX_PER_PEN, FARM_STORAGE_HOURS } from './constants.js';

export function penPending(id, pen, now) {
    const a = FARM_ANIMALS[id];
    const n = pen && pen.n > 0 ? Math.min(pen.n, FARM_MAX_PER_PEN) : 0;
    if (!a || !n) return 0;
    const perHour = a.perDay / 24;
    const cap = n * perHour * FARM_STORAGE_HOURS;
    const hours = Math.max(0, Math.min(FARM_STORAGE_HOURS, (now - (Number(pen.at) || now)) / 3600000));
    return Math.min(cap, (Number(pen.bank) || 0) + n * perHour * hours);
}
export function totalPending(farm, now) {
    let t = 0;
    for (const id of FARM_ORDER) t += penPending(id, farm && farm.pens && farm.pens[id], now);
    return t;
}
export function farmView(farm, now) {
    const pens = {};
    for (const id of FARM_ORDER) {
        const p = farm && farm.pens && farm.pens[id];
        pens[id] = { n: p && p.n > 0 ? p.n : 0, pending: Math.round(penPending(id, p, now) * 1000) / 1000 };
    }
    return pens;
}
// the whole config the app needs to draw the Land + Market tabs (so the numbers live in ONE place: lib/constants.js)
export function farmConfig() {
    return { animals: FARM_ANIMALS, order: FARM_ORDER, maxPerPen: FARM_MAX_PER_PEN, storageHours: FARM_STORAGE_HOURS };
}
