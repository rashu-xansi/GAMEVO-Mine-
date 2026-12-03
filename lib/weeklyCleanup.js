// lib/weeklyCleanup.js — WEEKLY CLEANING (2 Dec 2026, admin) so the free MongoDB plan never fills up.
//
// Once every WEEKLY_CLEANUP_DAYS (7) days the server removes data nobody needs any more. Nothing here touches money:
//   1. every index + TTL rule of lib/indexes.js is re-applied (so a changed TTL number goes live by itself, no manual setup-indexes call)
//   2. users.completedTasks: ids of tasks that no longer exist are removed (user-created tasks are deleted 5 days after they fill up, so this
//      list only ever grew). A task that still exists is NEVER removed from it (nobody can redo a task), and the last 20 ids are always kept
//      so the "8 tasks completed" withdraw gate and every counter that uses the list length keep working.
//   3. users.usedAdStarts / usedTaskStarts of people who did not open the app today (old single-use tokens, the daily reset only cleans active users)
//   4. villages (game saves) whose user no longer exists (banned / 90-day-idle accounts that were auto-deleted)
//   5. gameAdLog rows older than 3 days (backup for the TTL index)
//
// HOW IT STARTS: Render's free plan sleeps, so there is no reliable timer. Instead server.js calls maybeRunWeeklyCleanup() on normal requests:
// it costs nothing in memory and at most one tiny database read per hour; the run itself is claimed atomically (only ONE run per week even if
// several requests arrive together) and starts in the quiet hours of Bangladesh (02:00-07:00), or any time if it is more than 2 days overdue.
// Manual start: GET/POST /api/cron/weeklyCleanup?force=1 with the CRON_SECRET (same as the other cron calls).
import { connectToDatabase } from './mongodb.js';
import { ensureIndexes } from './indexes.js';
import { tgSend } from './telegram.js';
import { todayBD, WEEKLY_CLEANUP_DAYS } from './constants.js';

const DAY = 86400000;
let lastCheck = 0, running = false;

export async function runWeeklyCleanup(db) {
    const t0 = Date.now(), out = {};
    const users = db.collection('users');

    // 1) indexes + TTL rules
    try { const r = await ensureIndexes(db); out.indexesFailed = r.filter(x => !x.ok).length; } catch (e) { out.indexesError = String(e.message || e).slice(0, 100); }

    // 2) completedTasks of people with a long list
    try {
        const liveIds = (await db.collection('tasks').find({}, { projection: { _id: 1 } }).limit(20000).toArray()).map(t => String(t._id));
        const r = await users.updateMany(
            { 'completedTasks.40': { $exists: true } },
            [{ $set: { completedTasks: { $setUnion: [{ $setIntersection: ['$completedTasks', liveIds] }, { $slice: ['$completedTasks', -20] }] } } }]
        );
        out.completedTasksTrimmed = r.modifiedCount;
    } catch (e) { out.completedTasksError = String(e.message || e).slice(0, 100); }

    // 3) old single-use tokens of people who were not active today
    try {
        const r = await users.updateMany(
            { lastResetDate: { $ne: todayBD() }, $or: [{ 'usedAdStarts.0': { $exists: true } }, { 'usedTaskStarts.0': { $exists: true } }] },
            { $set: { usedAdStarts: [], usedTaskStarts: [] } }
        );
        out.tokensCleared = r.modifiedCount;
    } catch (e) { out.tokensError = String(e.message || e).slice(0, 100); }

    // 4) game saves without an owner (the 2000 oldest saves are checked each week)
    try {
        const villages = db.collection('villages');
        const ids = (await villages.find({}, { projection: { _id: 1 } }).sort({ updatedAt: 1 }).limit(2000).toArray()).map(v => v._id);
        if (ids.length) {
            const alive = new Set((await users.find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map(u => u._id));
            const dead = ids.filter(id => !alive.has(id));
            if (dead.length) await villages.deleteMany({ _id: { $in: dead } });
            out.orphanVillagesDeleted = dead.length;
        }
    } catch (e) { out.villagesError = String(e.message || e).slice(0, 100); }

    // 5) game ad counters
    try { out.gameAdLogDeleted = (await db.collection('gameAdLog').deleteMany({ at: { $lt: new Date(Date.now() - 3 * DAY) } })).deletedCount; } catch (e) { out.gameAdLogError = String(e.message || e).slice(0, 100); }

    out.seconds = Math.round((Date.now() - t0) / 100) / 10;
    return out;
}

async function claimAndRun(db, { force = false } = {}) {
    const st = db.collection('settings');
    const now = Date.now();
    const cutoff = new Date(now - WEEKLY_CLEANUP_DAYS * DAY);
    let prev = null;
    try {
        const r = await st.findOneAndUpdate(
            force ? { _id: 'weeklyCleanup' } : { _id: 'weeklyCleanup', $or: [{ lastRunAt: { $lt: cutoff } }, { lastRunAt: { $exists: false } }] },
            { $set: { lastRunAt: new Date(now) } },
            { upsert: true, returnDocument: 'before' }
        );
        prev = r && r.value !== undefined ? r.value : r;
    } catch (e) {
        if (e && e.code === 11000) return null;   // the document exists and is not due yet (or another run just claimed it)
        throw e;
    }
    try {
        const out = await runWeeklyCleanup(db);
        await st.updateOne({ _id: 'weeklyCleanup' }, { $set: { lastResult: out } });
        const ADMIN_ID = process.env.ADMIN_TELEGRAM_ID;
        if (ADMIN_ID) {
            tgSend(ADMIN_ID, `🧹 <b>Weekly cleanup done</b> (${out.seconds}s)\n` +
                `Old task ids removed from ${out.completedTasksTrimmed ?? '?'} users\nOld tokens cleared: ${out.tokensCleared ?? '?'}\n` +
                `Orphan game saves deleted: ${out.orphanVillagesDeleted ?? '?'}\nGame ad logs deleted: ${out.gameAdLogDeleted ?? '?'}` +
                (out.indexesFailed ? `\n⚠️ ${out.indexesFailed} index rule(s) failed - check logs` : '')).catch(() => {});
        }
        return out;
    } catch (e) {
        // give the claim back so the next hour can retry
        await st.updateOne({ _id: 'weeklyCleanup' }, { $set: { lastRunAt: prev && prev.lastRunAt ? prev.lastRunAt : new Date(0) } }).catch(() => {});
        throw e;
    }
}

// called by server.js on normal requests - cheap: one in-memory time check, one tiny DB read at most once per hour
export function maybeRunWeeklyCleanup() {
    const now = Date.now();
    if (running || now - lastCheck < 3600000) return;
    lastCheck = now;
    running = true;
    (async () => {
        try {
            const { db } = await connectToDatabase();
            const st = await db.collection('settings').findOne({ _id: 'weeklyCleanup' }, { projection: { lastRunAt: 1 } });
            const last = st && st.lastRunAt ? new Date(st.lastRunAt).getTime() : 0;
            const overdue = now - last - WEEKLY_CLEANUP_DAYS * DAY;
            if (overdue < 0) return;                                              // not due yet
            const bdHour = new Date(now + 6 * 3600000).getUTCHours();
            if (!(bdHour >= 2 && bdHour < 7) && overdue < 2 * DAY) return;       // wait for the quiet hours unless 2+ days late
            await claimAndRun(db);
        } catch (e) { console.error('weekly cleanup error:', e && e.message); }
        finally { running = false; }
    })();
}

export { claimAndRun as runWeeklyCleanupNow };
