// api/cron/dailyNotify.js — DAILY NOTIFICATION (প্রতি ইউজারকে ২৪ ঘণ্টায় মাত্র ১ বার)
//
// কীভাবে চলে:
//   cron-job.org প্রতি ১ মিনিটে এই URL কল করে:
//       POST https://<your-render-app>.onrender.com/api/cron/dailyNotify
//       Header:  Authorization: Bearer <CRON_SECRET>
//   প্রতিটা কলে মাত্র NOTIFY_BATCH (default 25) জন ইউজারকে মেসেজ যায় (pagination / batching),
//   তাই Render-এর free CPU কখনো চাপে পড়ে না। সবাই শেষ হলে বাকি কলগুলো মাত্র ১টা ছোট DB read করে ফিরে যায়।
//
// ২৪ ঘণ্টার নিয়ম: users.lastNotifyDay (বাংলাদেশের তারিখ) আজকের তারিখ না হলে তবেই মেসেজ যায়।
//   মেসেজ পাঠানোর আগেই ইউজারকে atomically "claim" করা হয়, তাই দুটো কল একসাথে চললেও কেউ ২ বার পায় না।
// যে ইউজার বট ব্লক করেছে (403) তাকে notifyDisabled:true করা হয় — আর কখনো চেষ্টা হয় না।
//
// ENV (সব optional): NOTIFY_BATCH=25   NOTIFY_ACTIVE_DAYS=30 (০ দিলে সব ইউজার)   APP_URL
// Manual test:  POST /api/cron/dailyNotify?force=1   (আজকের "done" মার্ক মুছে আবার শুরু করে)
import { connectToDatabase } from '../../lib/mongodb.js';
import { isCronAuthorized } from '../../lib/cronAuth.js';
import { tgSend } from '../../lib/telegram.js';
import { todayBD } from '../../lib/constants.js';

const APP_URL = process.env.APP_URL || 'https://gamevo-mine.vercel.app';
const BATCH = Math.max(1, Math.min(60, Number(process.env.NOTIFY_BATCH) || 25));
const ACTIVE_DAYS = process.env.NOTIFY_ACTIVE_DAYS === undefined ? 30 : Number(process.env.NOTIFY_ACTIVE_DAYS);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ✏️ মেসেজের লেখা এখানে বদলাও
const TEXT =
    '⛏️ <b>GameVo Mine</b>\n\n' +
    '🎁 আজকের daily task ও mining reward তোমার জন্য অপেক্ষা করছে!\n' +
    'এখনই খুলে $GM কালেক্ট করো 👇';
const KEYBOARD = { inline_keyboard: [[{ text: '🚀 Open GameVo Mine', web_app: { url: APP_URL } }]] };

export default async function handler(req, res) {
    if (!isCronAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    try {
        const { db } = await connectToDatabase();
        const users = db.collection('users');
        const st = db.collection('settings');
        const today = todayBD();

        // ── সস্তা early-exit: আজ সবাইকে পাঠানো শেষ হলে শুধু ১টা ছোট read ──
        if (req.query.force === '1') await st.updateOne({ _id: 'dailyNotify' }, { $unset: { doneDay: '' } }, { upsert: true });
        else {
            const s = await st.findOne({ _id: 'dailyNotify' }, { projection: { doneDay: 1 } });
            if (s?.doneDay === today) return res.status(200).json({ ok: true, skipped: 'already_done_today' });
        }

        const filter = {
            isBanned: { $ne: true },
            notifyDisabled: { $ne: true },
            lastNotifyDay: { $ne: today },
        };
        if (ACTIVE_DAYS > 0) filter.lastActiveAt = { $gte: new Date(Date.now() - ACTIVE_DAYS * 86400000) };

        const batch = await users.find(filter, { projection: { _id: 1 } }).limit(BATCH).toArray();

        if (!batch.length) {
            await st.updateOne({ _id: 'dailyNotify' }, { $set: { doneDay: today, doneAt: new Date() } }, { upsert: true });
            return res.status(200).json({ ok: true, finished: true, day: today });
        }

        let sent = 0, blocked = 0, failed = 0, skipped = 0;
        for (const u of batch) {
            // atomic claim — দুই কল একসাথে চললেও একই ইউজার ২ বার মেসেজ পাবে না
            const claim = await users.updateOne(
                { _id: u._id, lastNotifyDay: { $ne: today } },
                { $set: { lastNotifyDay: today } }
            );
            if (!claim.modifiedCount) { skipped++; continue; }
            try {
                const r = await tgSend(u._id, TEXT, { reply_markup: KEYBOARD, disable_web_page_preview: true });
                if (r?.ok) sent++;
                else if (r?.error_code === 403 || r?.error_code === 400) {   // বট ব্লক / চ্যাট নেই → আর চেষ্টা নয়
                    blocked++;
                    await users.updateOne({ _id: u._id }, { $set: { notifyDisabled: true } });
                } else if (r?.error_code === 429) {                           // Telegram বলছে "ধীরে" — এই ব্যাচ থামাও, পরের কলে আবার
                    await users.updateOne({ _id: u._id }, { $unset: { lastNotifyDay: '' } });
                    break;
                } else failed++;
            } catch (e) { failed++; }
            await sleep(40);   // ≈ 25 মেসেজ/সেকেন্ড, Telegram-এর 30/সেকেন্ড লিমিটের নিচে
        }
        return res.status(200).json({ ok: true, batch: batch.length, sent, blocked, failed, skipped });
    } catch (err) {
        console.error('dailyNotify cron error:', err);
        return res.status(500).json({ ok: false, error: 'server_error' });
    }
}
