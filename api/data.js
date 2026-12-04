// api/data.js — public read-only data for the mini app.
//   GET /api/data?type=tasks
//   GET /api/data?type=taskTab            (3 Dec 2026: tasks page 1 + pinned tasks + ad logos in ONE request)
//   GET /api/data?type=topReferrers       (top referrers by lifetime referralCount, paginated)   [2 Dec 2026: replaces the weekly contest]

import { ObjectId } from 'mongodb';
import { connectToDatabase } from '../lib/mongodb.js';
import { tgApi } from '../lib/telegram.js';
import { rateLimited } from '../lib/rateLimit.js';
import { getClientIp } from '../lib/ipRegistry.js';
import { memo } from '../lib/memoCache.js';

// Small in-memory cache for logo images: this server has no CDN in front, so without it every logo request = 1 Telegram getFile + a 1 MB download.
const LOGO_CACHE = new Map();               // key -> { at, buf, type }
const LOGO_TTL_MS = 10 * 60 * 1000, LOGO_MAX_ENTRIES = 100;
const PROOF_CACHE = new Map();             // page -> { at, body }
function logoGet(k) { const e = LOGO_CACHE.get(k); if (e && Date.now() - e.at < LOGO_TTL_MS) return e; LOGO_CACHE.delete(k); return null; }
function logoPut(k, buf, type) { if (LOGO_CACHE.size >= LOGO_MAX_ENTRIES) LOGO_CACHE.delete(LOGO_CACHE.keys().next().value); LOGO_CACHE.set(k, { at: Date.now(), buf, type }); }


// ── shared queries (used by the single-type endpoints AND by the one-request Task-tab bundle) ──
async function qTasks(db, page, limit) {
    const rows = await db.collection('tasks')
        .find({ isApproved: true, category: { $ne: 'pinned' }, $or: [{ limit: { $in: [0, null] } }, { limit: { $exists: false } }, { $expr: { $lt: ['$completionCount', '$limit'] } }] })
        .project({ title: 1, url: 1, category: 1, verifyType: 1, rewardWtc: 1, rewardCurrency: 1, rewardUsdt: 1, logoUrl: 1, logoFileId: 1 })
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit + 1)
        .toArray();
    const hasMore = rows.length > limit;
    const tasks = rows.slice(0, limit).map(({ logoFileId, ...t }) => ({ ...t, hasLogo: !!logoFileId }));
    return { ok: true, tasks, page, hasMore };
}
async function qPinned(db) {
    const rows = await db.collection('tasks')
        .find({ isApproved: true, category: 'pinned' })
        .project({ title: 1, url: 1, verifyType: 1, rewardWtc: 1, logoUrl: 1, logoFileId: 1, keepAfterClaim: 1 })
        .sort({ createdAt: -1, _id: -1 }).limit(10).toArray();
    return { ok: true, tasks: rows.map(({ logoFileId, ...t }) => ({ ...t, keepAfterClaim: !!t.keepAfterClaim, hasLogo: !!logoFileId })) };
}
async function qAdLogos(db) {
    const d0 = await db.collection('botSettings').findOne({ _id: 'adLogos' }) || {};
    const o = { ok: true, v: d0.updatedAt ? new Date(d0.updatedAt).getTime() : 0 };
    for (const k of ['giga', 'special', 'task']) {
        const u = d0[k + 'Url'] && /^https:\/\//i.test(d0[k + 'Url']) ? d0[k + 'Url'] : null;
        o[k] = { hasLogo: !!d0[k + 'FileId'], logoUrl: u };
    }
    return o;
}

export default async function handler(req, res) {
    if (req.method !== 'GET') {
        return res.status(405).json({ ok: false, error: 'method_not_allowed' });
    }

    if (rateLimited('data-ip:' + getClientIp(req), 120, 60000)) return res.status(429).json({ ok: false, error: 'too_fast' });

    try {
        const type = typeof req.query.type === 'string' ? req.query.type : '';
        const { db } = await connectToDatabase();

        // v1.2 (saves Vercel usage): these lists are the same for everybody, so Vercel's edge cache answers them
        // (no function run, no database read) for a few minutes instead of every single request.

        // 24 Oct 2026: PAGINATED (page, limit<=30) + only the fields the phone needs (smaller answer, no internal ids).
        // Full tasks and stale pages are skipped. Each page URL is cached at Vercel's edge, so many users share one database read.
        if (type === 'tasks') {
            res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300');
            const page = Math.max(1, Math.min(200, parseInt(req.query.page) || 1));
            const limit = Math.max(1, Math.min(30, parseInt(req.query.limit) || 15));
            const out = await memo(`tasks:${page}:${limit}`, 90000, () => qTasks(db, page, limit));   // 90 s in memory (no CDN on Render)
            return res.status(200).json(out);
        }

        // 11 Nov 2026: PINNED tasks are made by the admin in the bot (📌 Pin Task): logo, reward, one-time / permanent. They are shown on top of Daily tasks.
        // The page hides a one-time pinned task once the user finished it; a permanent one stays visible (marked Done).
        if (type === 'pinnedTasks') {
            res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
            const out = await memo('pinnedTasks', 60000, () => qPinned(db));
            return res.status(200).json(out);
        }
        // Ad logos (GigaPub / Adsgram) set by the admin in the bot (🖼 Ad Logos). Small answer, cached 2 minutes.
        if (type === 'adLogos') {
            res.setHeader('Cache-Control', 'public, s-maxage=120, stale-while-revalidate=300');
            const out = await memo('adLogos', 120000, () => qAdLogos(db));
            return res.status(200).json(out);
        }
        if (type === 'adLogo') {
            const k = String(req.query.k || '');
            if (!['giga', 'special', 'task'].includes(k)) return res.status(404).end();
            const hit = logoGet('ad:' + k); if (hit) { res.setHeader('Content-Type', hit.type); res.setHeader('Cache-Control', 'public, max-age=3600'); res.setHeader('X-Content-Type-Options', 'nosniff'); return res.status(200).send(hit.buf); }
            const d1 = await db.collection('botSettings').findOne({ _id: 'adLogos' }, { projection: { [k + 'FileId']: 1 } });
            const fileId = d1 && d1[k + 'FileId'];
            if (!fileId) { res.setHeader('Cache-Control', 'public, s-maxage=60'); return res.status(404).end(); }
            const f = await tgApi('getFile', { file_id: fileId });
            const path = f && f.ok && f.result && f.result.file_path;
            if (!path || !/^[\w\/.-]+$/.test(path)) { res.setHeader('Cache-Control', 'public, s-maxage=60'); return res.status(404).end(); }
            const img = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${path}`);
            if (!img.ok) { res.setHeader('Cache-Control', 'public, s-maxage=60'); return res.status(404).end(); }
            const buf = Buffer.from(await img.arrayBuffer());
            if (buf.length > 1024 * 1024) return res.status(404).end();
            const ctype = path.endsWith('.png') ? 'image/png' : path.endsWith('.webp') ? 'image/webp' : 'image/jpeg'; logoPut('ad:' + k, buf, ctype);
            res.setHeader('Content-Type', ctype);
            res.setHeader('Cache-Control', 'public, max-age=604800, s-maxage=604800, immutable');   // the page adds ?v=<updatedAt>, so a new logo = a new URL
            res.setHeader('X-Content-Type-Options', 'nosniff');
            return res.status(200).send(buf);
        }

        // Task logo (24 Oct 2026): the admin sends a photo to the bot, we keep only its Telegram file_id. This turns it into a normal image
        // WITHOUT ever exposing the bot token. The answer is cached for a week at the edge, so the function runs about once per logo.
        if (type === 'taskLogo') {
            let oid;
            try { oid = new ObjectId(String(req.query.id)); } catch { return res.status(404).end(); }
            const hit = logoGet('task:' + String(oid)); if (hit) { res.setHeader('Content-Type', hit.type); res.setHeader('Cache-Control', 'public, max-age=3600'); res.setHeader('X-Content-Type-Options', 'nosniff'); return res.status(200).send(hit.buf); }
            const t = await db.collection('tasks').findOne({ _id: oid, isApproved: true }, { projection: { logoFileId: 1 } });
            if (!t || !t.logoFileId) { res.setHeader('Cache-Control', 'public, s-maxage=300'); return res.status(404).end(); }
            const f = await tgApi('getFile', { file_id: t.logoFileId });
            const path = f && f.ok && f.result && f.result.file_path;
            if (!path || !/^[\w\/.-]+$/.test(path)) { res.setHeader('Cache-Control', 'public, s-maxage=300'); return res.status(404).end(); }
            const img = await fetch(`https://api.telegram.org/file/bot${process.env.BOT_TOKEN}/${path}`);
            if (!img.ok) { res.setHeader('Cache-Control', 'public, s-maxage=300'); return res.status(404).end(); }
            const buf = Buffer.from(await img.arrayBuffer());
            if (buf.length > 1024 * 1024) return res.status(404).end();
            const ctype = path.endsWith('.png') ? 'image/png' : path.endsWith('.webp') ? 'image/webp' : 'image/jpeg'; logoPut('task:' + String(oid), buf, ctype);
            res.setHeader('Content-Type', ctype);
            res.setHeader('Cache-Control', 'public, max-age=604800, s-maxage=604800, immutable');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            return res.status(200).send(buf);
        }

        // TASK TAB BUNDLE (3 Dec 2026): the Task tab used to make 3 separate requests (tasks, pinned tasks, ad logos). On the free Render plan every
        // request waits for the server to wake up / connect, so the tab showed "Loading..." for a long time. Now it is ONE request, and the answer is
        // kept 60 s in memory, so after the first phone everybody gets it with no database work at all.
        if (type === 'taskTab') {
            res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
            const out = await memo('taskTab', 60000, async () => {
                const [t, pin, logos] = await Promise.all([qTasks(db, 1, 15), qPinned(db), qAdLogos(db)]);
                return { ok: true, tasks: t.tasks, hasMore: t.hasMore, pinned: pin.tasks, adLogos: logos };
            });
            return res.status(200).json(out);
        }

        // TOP REFERRERS (2 Dec 2026, admin): replaces the weekly contest. Lifetime `referralCount`, banned users hidden, paginated
        // (page, limit<=20, default 10, max 10 pages = top 200). Answer kept 3 minutes in memory (no CDN on Render), so many phones = one read.
        if (type === 'topReferrers') {
            res.setHeader('Cache-Control', 'public, s-maxage=180, stale-while-revalidate=300');
            const page = Math.max(1, Math.min(10, parseInt(req.query.page) || 1));
            const limit = Math.max(1, Math.min(20, parseInt(req.query.limit) || 10));
            const out = await memo(`topRef:${page}:${limit}`, 180000, async () => {
                const rows = await db.collection('users')
                    .find({ isBanned: { $ne: true }, referralCount: { $gt: 0 } })
                    .project({ telegramUsername: 1, firstName: 1, referralCount: 1 })
                    .sort({ referralCount: -1, _id: 1 })
                    .skip((page - 1) * limit)
                    .limit(limit + 1)
                    .toArray();
                const top = rows.slice(0, limit).map(r => ({ firstName: r.firstName || null, telegramUsername: r.telegramUsername && r.telegramUsername !== 'N/A' ? r.telegramUsername : null, referralCount: r.referralCount || 0 }));
                return { ok: true, top, page, offset: (page - 1) * limit, hasMore: rows.length > limit && page < 10 };
            });
            return res.status(200).json(out);
        }

        // PAYMENT PROOF (14 Nov 2026, admin): the "Payment proof" button in Profile shows how many withdrawals were paid, the totals and a
        // numbered list of the latest payouts. Public, read-only, and PRIVATE by design: names are cut to 2 letters (Ra•••), the TON address
        // shows only its first 4 and last 4 characters, and the Telegram id is never sent. The serial number is the payout count
        // (the newest paid withdrawal = the biggest number). Cached 60 s in memory so many users open it without many database reads.
        if (type === 'paymentProof') {
            res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
            const page = Math.max(1, Math.min(50, parseInt(req.query.page) || 1));
            const limit = 15;
            const hit = PROOF_CACHE.get(page);
            if (hit && Date.now() - hit.at < 60000) return res.status(200).json(hit.body);
            const wds = db.collection('withdrawals');
            const [paidCount, pendingCount, sums, rows] = await Promise.all([
                wds.countDocuments({ status: 'paid' }),
                wds.countDocuments({ status: 'pending' }),
                wds.aggregate([{ $match: { status: 'paid' } }, { $group: { _id: null, gm: { $sum: '$wtcAmount' }, net: { $sum: '$netWtc' }, usd: { $sum: '$netUsd' } } }]).toArray(),
                wds.find({ status: 'paid' }).project({ userId: 1, wtcAmount: 1, netWtc: 1, netUsd: 1, details: 1, processedAt: 1, createdAt: 1 })
                    .sort({ processedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).toArray(),
            ]);
            const slice = rows.slice(0, limit);
            const ids = [...new Set(slice.map(r => r.userId))];
            const us = ids.length ? await db.collection('users').find({ _id: { $in: ids } }).project({ firstName: 1, telegramUsername: 1 }).toArray() : [];
            const nameOf = new Map(us.map(u => [u._id, String(u.firstName || u.telegramUsername || 'User')]));
            const mask = (n) => { const a = Array.from(String(n).replace(/[<>&]/g, '').trim()); return (a.slice(0, 2).join('') || 'U') + '•••'; };
            const maskAddr = (a) => { const t = String(a || ''); return t.length > 10 ? t.slice(0, 4) + '…' + t.slice(-4) : '••••'; };
            const sum = sums[0] || {};
            const body = {
                ok: true,
                totals: {
                    paid: paidCount, pending: pendingCount, requested: paidCount + pendingCount,
                    paidGm: Math.round(sum.gm || 0), paidNetGm: Math.round(sum.net || 0), paidUsd: Number(sum.usd || 0).toFixed(2),
                },
                rows: slice.map((r, i) => ({
                    n: paidCount - ((page - 1) * limit + i),
                    name: mask(nameOf.get(r.userId) || 'User'),
                    gm: r.wtcAmount || 0, net: r.netWtc || 0, usd: r.netUsd != null ? Number(r.netUsd).toFixed(2) : '',
                    addr: maskAddr(r.details), at: new Date(r.processedAt || r.createdAt || Date.now()).getTime(),
                })),
                page, hasMore: rows.length > limit,
            };
            if (PROOF_CACHE.size > 60) PROOF_CACHE.clear();
            PROOF_CACHE.set(page, { at: Date.now(), body });
            return res.status(200).json(body);
        }

        return res.status(400).json({ ok: false, error: 'unknown_type' });
    } catch (err) {
        console.error('data error:', err);
        return res.status(500).json({ ok: false, error: 'server_error' });
    }
    }
