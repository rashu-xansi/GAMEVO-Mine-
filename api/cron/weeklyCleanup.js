// api/cron/weeklyCleanup.js — manual start of the weekly cleaning (see lib/weeklyCleanup.js). Normally NOT needed: the server starts it by itself once a week.
//   POST/GET /api/cron/weeklyCleanup?force=1   with  Authorization: Bearer <CRON_SECRET>
import { connectToDatabase } from '../../lib/mongodb.js';
import { isCronAuthorized } from '../../lib/cronAuth.js';
import { runWeeklyCleanupNow } from '../../lib/weeklyCleanup.js';

export default async function handler(req, res) {
    if (!isCronAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    try {
        const { db } = await connectToDatabase();
        const out = await runWeeklyCleanupNow(db, { force: req.query.force === '1' });
        return res.status(200).json({ ok: true, ran: !!out, result: out });
    } catch (e) {
        console.error('weeklyCleanup cron error:', e);
        return res.status(500).json({ ok: false, error: 'server_error' });
    }
}
