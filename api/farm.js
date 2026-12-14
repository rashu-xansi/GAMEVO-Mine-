// api/farm.js — the farming system (13 Dec 2026). Replaces the old Blocky Village game.
//
//   POST /api/farm { action: 'state' }                        -> { ok, balance, now, pens: { chicken: { n, pending }, ... }, config }
//   POST /api/farm { action: 'buy', animal, qty }              -> { ok, balance, pens, bought }   (pays with $GM, 1..10 animals per pen)
//
// $GM is only ever TAKEN here (buying). Producing $GM is paid by api/earn.js (farmStart -> one ad -> farmClaim).
// Every change is ONE atomic database update guarded by farm.v (a version number), so two phones / a double tap can never spend the same coin twice.
import { connectToDatabase } from '../lib/mongodb.js';
import { verifyTelegramInitData } from '../lib/telegramAuth.js';
import { rateLimited } from '../lib/rateLimit.js';
import { FARM_ANIMALS, FARM_ORDER, FARM_MAX_PER_PEN } from '../lib/constants.js';
import { penPending, farmView, farmConfig } from '../lib/farm.js';

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    const { action } = req.body || {};
    const verified = verifyTelegramInitData(req.body?.initData);
    if (!verified.ok) return res.status(401).json({ ok: false, error: 'unauthorized', reason: verified.error });
    const userId = String(verified.user.id);

    if (action !== 'state' && action !== 'buy') return res.status(400).json({ ok: false, error: 'unknown_action' });
    if (rateLimited('farm-' + action + ':' + userId, action === 'buy' ? 12 : 30, 60000)) return res.status(429).json({ ok: false, error: 'too_fast' });

    const { db } = await connectToDatabase();
    const users = db.collection('users');
    const u = await users.findOne({ _id: userId }, { projection: { wtcBalance: 1, farm: 1, isBanned: 1 } });
    if (!u) return res.status(404).json({ ok: false, error: 'user_not_found' });
    if (u.isBanned) return res.status(403).json({ ok: false, error: 'banned' });

    if (action === 'state') {
        const now = Date.now();
        return res.status(200).json({ ok: true, balance: u.wtcBalance || 0, now, pens: farmView(u.farm, now), config: farmConfig() });
    }

    // ── buy ──
    const animal = String(req.body?.animal || '');
    const qty = Math.floor(Number(req.body?.qty));
    if (!FARM_ORDER.includes(animal)) return res.status(400).json({ ok: false, error: 'invalid_animal' });
    if (!Number.isFinite(qty) || qty < 1 || qty > FARM_MAX_PER_PEN) return res.status(400).json({ ok: false, error: 'invalid_qty' });
    const cost = FARM_ANIMALS[animal].price * qty;

    for (let attempt = 0; attempt < 2; attempt++) {
        const cur = attempt === 0 ? u : await users.findOne({ _id: userId }, { projection: { wtcBalance: 1, farm: 1 } });
        if (!cur) return res.status(404).json({ ok: false, error: 'user_not_found' });
        const farm = cur.farm || {}, pen = (farm.pens && farm.pens[animal]) || { n: 0 };
        const have = pen.n > 0 ? pen.n : 0;
        if (have + qty > FARM_MAX_PER_PEN) return res.status(400).json({ ok: false, error: 'pen_full', max: FARM_MAX_PER_PEN, have });
        if ((cur.wtcBalance || 0) < cost) return res.status(400).json({ ok: false, error: 'insufficient_balance', need: cost });
        const now = Date.now();
        // fold what the pen already produced into `bank`, restart its clock, add the new animals (they start producing from now)
        const bank = have ? penPending(animal, pen, now) : 0;
        const v = Number.isFinite(farm.v) ? farm.v : null;
        const filter = { _id: userId, isBanned: { $ne: true }, wtcBalance: { $gte: cost }, 'farm.v': v === null ? { $exists: false } : v };
        const got = await users.findOneAndUpdate(
            filter,
            { $inc: { wtcBalance: -cost, 'farm.v': 1 }, $set: { ['farm.pens.' + animal]: { n: have + qty, at: now, bank } } },
            { returnDocument: 'after' }
        );
        const doc = got && got.value !== undefined ? got.value : got;
        if (doc) return res.status(200).json({ ok: true, bought: qty, animal, balance: doc.wtcBalance, now, pens: farmView(doc.farm, now) });
        // nobody matched: either the balance dropped or another request changed the farm first -> loop once with fresh data
    }
    return res.status(409).json({ ok: false, error: 'try_again' });
}
