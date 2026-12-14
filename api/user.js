// api/user.js — CONSOLIDATED + SECURITY FIX (Telegram initData verification)
//
// Key change: previously the client-supplied userId was trusted as-is — anyone
// could open browser DevTools, call the API directly, and pass someone else's
// userId. Now every request requires Telegram's `initData` (a signed string)
// which the server verifies cryptographically — nobody can forge it without
// the bot token, so userId can no longer be spoofed.
//
//   POST /api/user   body: { action: 'init', initData, fingerprint }
//   GET  /api/user?action=checkJoin&initData=...
//   GET  /api/user?action=profile&initData=...

import { connectToDatabase } from '../lib/mongodb.js';
// 📊 Cycle counters (lib/cycleStats.js) were removed from the project (api/bot.js already dropped them), so no cy* fields are written here.
import { WELCOME_GIFT_GM, todayBD, REFERRAL_VELOCITY_WINDOW_MS, REFERRAL_VELOCITY_THRESHOLD, IP_SIGNUP_VELOCITY_THRESHOLD, IP_SIGNUP_VELOCITY_WINDOW_MS } from '../lib/constants.js';
import { ensureDailyReset } from '../lib/dailyReset.js';
import { checkAndRecordFingerprint } from '../lib/fingerprintCheck.js';
import { isMember, OFFICIAL_CHANNEL, tgSend } from '../lib/telegram.js';
import { maybeAwardReferralMilestones } from '../lib/referral.js';
import { verifyTelegramInitData } from '../lib/telegramAuth.js';
import { rateLimited } from '../lib/rateLimit.js';
import { getWtcPerUsd } from '../lib/rate.js';
import { getClientIp, checkDevice, claimDevice, recordSignupAndCheckVelocity } from '../lib/ipRegistry.js';
import { isProtectedId, isDeviceExempt, suspendForDevice } from '../lib/banRegistry.js';

const ADMIN_ID = process.env.ADMIN_TELEGRAM_ID;

async function handleInit(req, res, db) {
    const initData = req.body?.initData;
    const verified = verifyTelegramInitData(initData);
    if (!verified.ok) return res.status(401).json({ ok: false, error: 'unauthorized', reason: verified.error });

    const userId = String(verified.user.id);
    const firstName = verified.user.first_name;
    const username = verified.user.username;
    const referrerCode = verified.startParam; // ✅ comes from verified initData — client can't send a different one separately
    const fingerprint = (typeof req.body?.fingerprint === 'string' && req.body.fingerprint.length <= 200) ? req.body.fingerprint : undefined;   // type + size check

    // ── Season 4: device-fingerprint gate (IP kept only as fallback — see
    // lib/ipRegistry.js), checked on EVERY init (new or returning user)
    // since the client calls action:init on every app boot. A different
    // account already owning this device blocks entry outright — the
    // client shows the "Device Already In Use" screen with the owner's
    // public info and lets the person log into that account, or force-claim
    // this device for their own (resets balance).
    const clientIp = getClientIp(req);
    const deviceCheck = await checkDevice(db, fingerprint, clientIp, userId);
    // 8 Nov 2026 (admin) — ONE-ACCOUNT-PER-PHONE, no second chance (see lib/banRegistry.js for the full rules):
    //   • the MAIN account of a phone (the first one that claimed it) stays;
    //   • any OTHER account that opens the app on that phone is SUSPENDED (not both — the main account is never touched);
    //   • a phone whose owner was banned is a banned phone: every account on it is suspended.
    // The admin / moderator are never suspended, and an account the admin un-banned (deviceExempt) is skipped. The old "Device Already In Use /
    // Switch account" screen is gone — nobody can claim a phone from its main account any more.
    if (deviceCheck.blocked && !isProtectedId(userId) && !(await isDeviceExempt(db, userId))) {
        const reason = deviceCheck.deviceBanned ? 'device_banned' : 'second_account_on_device';
        const fresh = await suspendForDevice(db, userId, reason, deviceCheck.key);
        if (fresh && ADMIN_ID) {
            tgSend(
                ADMIN_ID,
                `🔒 <b>Account auto-suspended (same phone)</b>\n\n` +
                `Suspended: <code>${userId}</code> (${String(firstName || '').replace(/[<>&]/g, '') || 'user'})\n` +
                (deviceCheck.deviceBanned ? `Reason: this phone belongs to a <b>banned</b> user.` : `Reason: this phone's MAIN account is <code>${deviceCheck.ownerId}</code> — the main account stays active, this one was suspended.`) +
                `\n\nIf this is a real second person (family), tap Unban — that account is then cleared from the one-account-per-phone rule.`,
                { reply_markup: { inline_keyboard: [[{ text: '✅ Unban this account', callback_data: `unban_${userId}` }, { text: '🔎 Review', callback_data: `lookup_${userId}` }]] } }
            ).catch(() => {});
        }
        return res.status(403).json({ ok: false, error: 'banned', reason: reason });
    }
    // soft IP-fallback collision (see lib/ipRegistry.js checkDevice).
    // Not blocked, but worth a quiet admin-side breadcrumb in case a real
    // multi-account pattern later shows up on the SAME key from the SAME
    // userId repeatedly — never touches isBanned, never alerts per-event.
    if (deviceCheck.fallbackCollision) {
        db.collection('users').updateOne(
            { _id: userId },
            { $set: { ipFallbackCollisionFlag: true, ipFallbackCollisionWith: deviceCheck.ownerId } }
        ).catch(() => {});
    }

    const users = db.collection('users');
    const existing = await users.findOne({ _id: userId });
    if (existing) {
        if (deviceCheck.unclaimed) await claimDevice(db, deviceCheck.key, userId); // link a fresh device to a returning user
        // refresh the "still alive" clock every time the app opens.
        // Powers the 90-day dead-account TTL below: 3 months with the app
        // never once opened and the whole doc auto-deletes (see
        // models/schema.js). If this same Telegram ID opens the app again
        // after that, `existing` here comes back null and they fall straight
        // into the newUser branch below — a genuinely fresh account, same as
        // if they'd never used the app at all.
        // v1.5 (saves Vercel usage): the app used to call action:init and then action:profile right after it (2 function runs per app open).
        // Now init also sends the profile back for returning users, so the phone skips the separate profile call.
        await ensureDailyReset(users, userId);
        const fresh = await users.findOneAndUpdate(
            { _id: userId },
            { $set: { lastActiveAt: new Date() } },
            { returnDocument: 'after' }
        );
        const freshDoc = fresh?.value !== undefined ? fresh.value : fresh;
        if (freshDoc) {
            return res.status(200).json({ ok: true, alreadyExists: true, user: clientSafe(freshDoc), wtcPerUsd: await getWtcPerUsd(db) });
        }
        return res.status(200).json({ ok: true, alreadyExists: true });
    }

    // Two different auto-deletes can land a returning Telegram ID here with
    // `existing === null` even though they've used the app before:
    //   1) a banned user's doc, 60 days after bannedAt (see models/schema.js) — the
    //      stillBanned check right below catches this via the separate,
    //      never-expiring `bannedTelegramIds` registry, so the ban still holds.
    //   2) a genuinely inactive user's doc, 90 days after lastActiveAt (also
    //      models/schema.js) — NOT banned, so nothing blocks them below: they
    //      fall straight into creating newUser and get a real fresh start,
    //      which is the intended behavior for a "dead" (not banned) account.
    const stillBanned = await db.collection('bannedTelegramIds').findOne({ _id: userId });
    if (stillBanned) return res.status(403).json({ ok: false, error: 'banned' });

    const newUser = {
        _id: userId,
        firstName: firstName || 'User',
        telegramUsername: username || 'N/A',
        wtcBalance: WELCOME_GIFT_GM,          // 13 Dec 2026 (admin): every NEW account starts with a free 100 $GM = the price of the first chicken (Land / Market tabs)
        usdtBalance: 0,
        lifetimeWtcEarned: WELCOME_GIFT_GM,
        referralCount: 0,
        weeklyReferralCount: 0,
        totalInvites: 0,
        referredBy: (typeof referrerCode === 'string' && /^\d{1,15}$/.test(referrerCode) && referrerCode !== userId) ? referrerCode : null,   // only a real Telegram-id shaped code
        signupIp: (clientIp && clientIp !== 'unknown') ? clientIp : null, // 18 Oct 2026 — only for the admin 🆕 Signup Bursts screen (lib/signupBursts.js)
        referralStep1Done: false,
        referralStep2Done: false,
        referralStep3Done: false,
        completedTasks: [],
        isBanned: false,
        channelVerified: false,
        withdrawalCount: 0,
        lifetimeAdsWatched: 0,
        adsWatchedToday: 0,
        adsgramDailyCountToday: 0,
        adsgramSpecialCountToday: 0,
        adsgramTaskCountToday: 0,
        monetagCountToday: 0,
        gigaCountToday: 0,
        // ⚠️ REMOVED — tadsCountToday (network deleted)
        // 17 Oct 2026: Spin Wheel removed — no spin fields are created for new users any more.
        usedAdStarts: [],
        usedTaskStarts: [],
        tasksCompletedToday: 0,
        lastResetDate: todayBD(),
        welcomeBonusClaimed: true,           // the free 100 $GM above
        createdAt: new Date(),
        lastActiveAt: new Date(), // ⚠️ NEW — see the dead-account TTL note above / models/schema.js
        multiAccountFlag: false,
        multiAccountSiblings: [],
        validReferralCount: 0,      // +1 when the friend does the FIRST Mining collect (lib/referral.js)
        completedReferralCount: 0,  // 8 Nov 2026 — friends of THIS user who finished all 4 referral steps (referral steps 5 + 6 milestones: 10 -> 500 $GM, 20 -> 1,000 $GM)
        usedValidReferrals: 0,      // ⚠️ NEW — Season 4, +1 each withdraw after the user's first (free) one
        // wallet lock (see WALLET_CHANGE_PENALTY_PERCENT, lib/constants.js).
        // Set on the user's first-ever withdrawal, reused automatically after that.
        lockedWalletMethod: null,
        lockedWalletAddress: null,
        walletChangeUsed: false,   // lifetime one-time allowance to change the locked wallet
        // ⚠️ REMOVED (this update) — luckyTickets / "777" lottery field. Feature removed entirely, see lib/constants.js.
    };

    // raw-IP signup velocity gate (see IP_SIGNUP_VELOCITY_* in
    // lib/constants.js for the full reasoning). Unlike the device-fingerprint
    // gate above, this can't be dodged by a script sending a fresh fake
    // fingerprint per account — it's keyed on the actual client IP the
    // request arrived from. Crossing the threshold auto-locks the account
    // BEFORE it's even inserted (accountLocked blocks withdrawal — see
    // api/withdraw.js), then alerts the admin. This is a harder response
    // than the referral-velocity heuristic above (which is alert-only) on
    // purpose: that one can be tripped by a genuinely viral real promotion,
    // this one — a burst of brand-new accounts from one IP — has no
    // legitimate-organic explanation, so locking first and letting the
    // admin unlock on review is the safe default here.
    const { count: ipSignupCount } = await recordSignupAndCheckVelocity(db, clientIp);
    if (ipSignupCount >= IP_SIGNUP_VELOCITY_THRESHOLD) {
        newUser.accountLocked = true;
        newUser.accountLockedReason = 'ip_signup_velocity'; // 12 Oct 2026 — now visible in the admin panel / dashboard breakdown
        newUser.velocityFlaggedAt = new Date();
        newUser.velocityFlaggedReason = 'ip_signup_velocity';
    }

    try {
        await users.insertOne(newUser);
    } catch (err) {
        if (err.code === 11000) return res.status(200).json({ ok: true, alreadyExists: true });
        throw err;
    }

    // admin alert for the IP signup velocity lock above. Fires once
    // right at the threshold, then every +10 accounts after that while the
    // same burst keeps going (mirrors the switchCount modulo pattern in
    // lib/ipRegistry.js) — enough to notice a large ongoing farm run without
    // spamming one message per account.
    if (ipSignupCount >= IP_SIGNUP_VELOCITY_THRESHOLD && (ipSignupCount === IP_SIGNUP_VELOCITY_THRESHOLD || ipSignupCount % 10 === 0) && ADMIN_ID) {
        const minutes = Math.round(IP_SIGNUP_VELOCITY_WINDOW_MS / 60000);
        tgSend(
            ADMIN_ID,
            `🔒 <b>IP signup velocity — accounts auto-locked</b>\n\n` +
            `<b>${ipSignupCount}+</b> new accounts have signed up from IP <code>${clientIp}</code> within a few minutes — looks like a farming script, not real traffic.\n\n` +
            `Latest account (locked, withdrawal blocked): <code>${userId}</code>\n\n` +
            `Review and unlock manually if this turns out to be a legitimate shared network.`,
            { reply_markup: { inline_keyboard: [[{ text: '🔎 Review this account', callback_data: `lookup_${userId}` }]] } }
        ).catch(() => {});
    }

    if (newUser.referredBy) {
        const referrerId = newUser.referredBy;
        const now = new Date();
        // referral signup velocity lock (lib/constants.js
        // REFERRAL_VELOCITY_*). Every signup under this referrer pushes a
        // timestamp onto a capped rolling list (last 50 — plenty to check
        // a 2-minute window, negligible storage), then checks how many of
        // those timestamps fall inside the velocity window.
        const referrerAfter = await users.findOneAndUpdate(
            { _id: referrerId },
            {
                // 17 Oct 2026: the old "+1 bonus spin per referral" is gone with the Spin Wheel.
                $inc: { referralCount: 1, weeklyReferralCount: 1, totalInvites: 1 },
                $push: { recentReferralSignups: { $each: [now], $slice: -50 } },
            },
            { returnDocument: 'after' }
        );
        const referrerDoc = referrerAfter?.value !== undefined ? referrerAfter.value : referrerAfter;
        // this used to auto-lock the referrer
        // immediately (blocking their withdrawals + referral rewards).
        // Now it's ALERT-ONLY — the admin reviews and decides (Lock or
        // dismiss) from the alert or the user's info panel. No automatic
        // harm to the user just for tripping a heuristic; a legitimate
        // fast-growing promotion doesn't get punished by default.
        if (referrerDoc && !referrerDoc.accountLocked && !referrerDoc.velocityFlaggedAt) {
            const windowStart = Date.now() - REFERRAL_VELOCITY_WINDOW_MS;
            const recentCount = (referrerDoc.recentReferralSignups || [])
                .filter((t) => new Date(t).getTime() >= windowStart).length;
            if (recentCount >= REFERRAL_VELOCITY_THRESHOLD) {
                // ⚠️ Atomic guard (velocityFlaggedAt:{$exists:false}) — only
                // the first signup to cross the threshold sends the alert;
                // this is now purely informational (velocityFlaggedAt), it
                // does NOT block anything on its own — see accountLocked
                // (admin-set only now) for the actual enforcement flag.
                const justFlagged = await users.updateOne(
                    { _id: referrerId, velocityFlaggedAt: { $exists: false } },
                    { $set: { velocityFlaggedAt: now, velocityFlaggedReason: 'referral_velocity' } }
                );
                if (justFlagged.modifiedCount > 0 && ADMIN_ID) {
                    const minutes = Math.round(REFERRAL_VELOCITY_WINDOW_MS / 60000);
                    tgSend(
                        ADMIN_ID,
                        `🚩 <b>Referral velocity alert (no action taken)</b>\n\n` +
                        `Referrer <code>${referrerId}</code> just crossed <b>${REFERRAL_VELOCITY_THRESHOLD}+</b> referral signups within <b>${minutes} minutes</b> — no real promotion delivers signups this fast.\n\n` +
                        `Nothing is blocked — check their referral list, then Lock if it looks fake or ignore if it's a real promotion.`,
                        { reply_markup: { inline_keyboard: [[{ text: '🔎 Review this account', callback_data: `lookup_${referrerId}` }]] } }
                    ).catch(() => {});
                }
            }
        }
    }

    // 8 Nov 2026 (admin): the signup itself pays nothing any more. Referral step 1 (50 $GM) is paid when the friend JOINS the Zero Team channel
    // (api/user.js checkJoin + api/earn.js teamChannelClaim -> lib/referral.js).

    await claimDevice(db, deviceCheck.key, userId); // first account on this device — claim it

    // NOTE — checkAndRecordFingerprint (lib/fingerprintCheck.js) only sets
    // multiAccountFlag for admin review here; it does NOT auto-ban. Real
    // one-account-per-device enforcement is the hard block up in checkDevice()
    // above. (An earlier version of this comment described an auto-ban path
    // that was intentionally reverted — see fingerprintCheck.js's own note —
    // fixed here so it stops contradicting the actual code.)
    const fpResult = await checkAndRecordFingerprint(db, userId, fingerprint);
    return res.status(200).json({ ok: true, created: true, multiAccountFlagged: fpResult.flagged });
}

// "Switch account" is DISABLED (8 Nov 2026, admin): no second chance. The main account of a phone stays, every other account on it is suspended
// (see handleInit). Kept as an endpoint that refuses, so an old cached app gets a clean answer instead of a crash.
async function handleSwitchAccount(req, res) {
    return res.status(410).json({ ok: false, error: 'switch_disabled', message: 'Switching accounts is not available any more.' });
}

async function handleCheckJoin(req, res, db) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const verified = verifyTelegramInitData(req.query.initData);
    if (!verified.ok) return res.status(401).json({ joined: false, error: 'unauthorized', reason: verified.error });
    const userId = String(verified.user.id);

    try {
        const inChannel = await isMember(userId, OFFICIAL_CHANNEL);
        const inGroup = inChannel; // channel and community are the same GameVo Mine Pay channel now
        const joined = inChannel && inGroup;

        if (joined) {
            try {
                await db.collection('users').updateOne({ _id: userId }, { $set: { channelVerified: true } });
                await maybeAwardReferralMilestones(db, userId, { teamJoined: true });   // referral step 1: the friend is in the Zero Team channel (live Telegram check above)
            } catch { /* non-blocking */ }
        } else {
            // this DB read+write had no try/catch of its own, so a
            // transient Mongo error here (not just isMember failing) fell
            // through to the outer catch below, which used to return
            // `joined: true` — see that fix for why this branch is wrapped now too.
            try {
                const existing = await db.collection('users').findOne({ _id: userId }, { projection: { channelVerified: 1 } });
                if (existing?.channelVerified) {
                    await db.collection('users').updateOne({ _id: userId }, { $set: { channelVerified: false } });
                    return res.status(200).json({ joined: false, inChannel, inGroup, leftAfterVerifying: true });
                }
            } catch { /* non-blocking — worst case this one flag update is skipped, joined:false below still holds */ }
        }

        return res.status(200).json({ joined, inChannel, inGroup });
    } catch (err) {
        console.error('checkJoin error:', err);
        // this used to return `joined: true` here, meaning
        // ANY transient error (a DB blip, isMember throwing unexpectedly)
        // waved the user through the join-gate as if they were a verified
        // member, with nothing checked at all. Fail CLOSED instead — a
        // genuine member just sees "not joined yet" for a moment and can
        // tap "check now" again; a non-member correctly stays gated during
        // the same failure window. Matches the fail-closed pattern used
        // everywhere else in this codebase (see isMember() in telegram.js).
        return res.status(200).json({ joined: false, error: 'check_failed' });
    }
}

async function handleProfile(req, res, db) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const verified = verifyTelegramInitData(req.query.initData);
    if (!verified.ok) return res.status(401).json({ ok: false, error: 'unauthorized', reason: verified.error });
    const userId = String(verified.user.id);

    const users = db.collection('users');
    await ensureDailyReset(users, userId);

    const user = await users.findOne({ _id: userId });
    if (!user) return res.status(404).json({ ok: false, error: 'user_not_found' });

    return res.status(200).json({ ok: true, user: clientSafe(user), wtcPerUsd: await getWtcPerUsd(db) });
}

// 24 Oct 2026: the phone only gets what it needs. Internal / anti-abuse fields (device + IP traces, long used-token lists, run tokens) never leave the server.
const HIDDEN_FIELDS = ['adTimes', 'multiAccountSiblings', 'multiAccountFingerprint', 'multiAccountFlag', 'signupIp', 'usedAdStarts', 'usedTaskStarts', 'adsgramIntent', 'adsgramProof',
    'velocityFlaggedAt', 'velocityFlaggedReason', 'gameRun', 'gameBox' /* legacy, game removed */, 'adClaimHistory', 'lockedWalletAddress', 'lockedWalletMethod'];
function clientSafe(doc) { const o = { ...doc }; for (const k of HIDDEN_FIELDS) delete o[k]; return o; }

export default async function handler(req, res) {
  try {
    // 22 Oct 2026: flood guard per IP (generous: many real users share one VPN exit IP)
    if (rateLimited('user-ip:' + getClientIp(req), 300, 60000)) return res.status(429).json({ ok: false, error: 'too_fast' });
    const { db } = await connectToDatabase();

    if (req.method === 'POST') {
        const { action } = req.body || {};
        if (action === 'init') return await handleInit(req, res, db);
        if (action === 'switchAccount') return await handleSwitchAccount(req, res);
        return res.status(400).json({ ok: false, error: 'unknown_action' });
    }

    if (req.method === 'GET') {
        const { action } = req.query;
        if (action === 'checkJoin') return await handleCheckJoin(req, res, db);
        if (action === 'profile') return await handleProfile(req, res, db);
        return res.status(400).json({ ok: false, error: 'unknown_action' });
    }

    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  } catch (e) {
    // 22 Oct 2026: a crash here used to give Vercel's HTML error page -> the app just said "Connection Problem" with no clue why.
    // Now the app gets a small JSON answer and shows the code on the error screen (password / secrets are stripped).
    console.error('api/user error:', e);
    const detail = String((e && e.name) || 'unknown').slice(0, 60);   // 9 Nov 2026: error NAME only - messages can contain database host names
    if (!res.headersSent) return res.status(503).json({ ok: false, error: 'db_error', detail });
  }
            }
