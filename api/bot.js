// api/bot.js — GameVo Mine Admin Panel Bot (Season 3)
//
// Adapted from the bot__4_.js reference, with a few important
// changes/fixes:
//   1) ADMIN_ID → ADMIN_TELEGRAM_ID (to match the env var name on Vercel)
//   2) Dropped in-memory state{} — now persisted in MongoDB (lib/adminState.js),
//      since in-memory state can be lost on Vercel serverless cold starts
//   3) Uses _id instead of a telegramId field (matches our users schema)
//   4) egBalance → wtcBalance, single currency
//   6) ⚠️ SEASON 3 — the 🚩 Multi-Account Flags admin panel (device-cluster
//      review, auto-suspend-the-rest-on-tap, "Make Main") is REMOVED.
//      Enforcement happens live at the door via lib/ipRegistry.js (Season 4:
//      keyed by device fingerprint, IP only as a fallback — see that file),
//      not via a manual admin queue — this panel was fully redundant with
//      that and is gone. Ban/unban of an individual user (ban_/unban_
//      callbacks) is untouched.
//   7) A rejected withdraw fully refunds wtcAmount (including fee — since real money was never sent)

import { ObjectId } from 'mongodb';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
// 📊 Cycle Report (lib/cycleStats.js) REMOVED — the file is not in the project. Local no-op replacements so the admin panel still works:
const buildCycleReport = async () => null;
const renderCycleShort = () => '';
import { connectToDatabase } from '../lib/mongodb.js';
import { escHtml, tgApi, tgSend, tgEdit, tgEditCaption, tgSendPhoto, tgSendAnimation, tgAnswerCallback, tgSendPhotoFile, PROMO_CHANNEL, PAYMENT_CHANNEL, PAYMENT_PROOF_PHOTO } from '../lib/telegram.js';
import { getAdminState, setAdminState, clearAdminState } from '../lib/adminState.js';
import { getWtcPerUsd, setWtcPerUsd, RATE_MIN, RATE_MAX } from '../lib/rate.js';
import { getWithdrawSettings, setWithdrawSetting, FEE_MAX, ADS_MAX } from '../lib/wdSettings.js';
import { maybeAwardReferralMilestones } from '../lib/referral.js';
import { WITHDRAW_REFERRAL_COMMISSION_PERCENT, WEEKLY_REFERRAL_MIN_COUNT, WEEKLY_REFERRAL_MAX_WINNERS, WTC_PER_USD, fmtBDDateTime, fmtBDDate, todayStartBD } from '../lib/constants.js';
import { markBanned, markUnbanned, banDevicesOfUsers, unbanDevicesOf, MANUAL_BAN_ALLOWS_APPEAL } from '../lib/banRegistry.js';
import { dbOverview, renderOverview, renderCollections, villagePage, renderTtl, refreshTtl } from '../lib/dbHealth.js';   // 🗄 DB Health (free-plan monitor)
import { buildTrustReport, renderTrustShort, renderTrustFull } from '../lib/trustReport.js'; // 17 Oct 2026 — fake/real report
import { handleSignupCallback } from '../lib/signupBursts.js';                                 // 18 Oct 2026 — 🆕 Signup Bursts (ported from Fruit Cut admin)

// Small formatter shared by the Manage Tasks listings — shows the USDT
// figure alongside its converted $GM amount for any old rows still priced
// in USDT (that option is no longer offered in Add Task), plain $GM otherwise.
function taskRewardLine(t) {
    return t.rewardCurrency === 'usdt' ? `${t.rewardUsdt} USDT (≈${t.rewardWtc} $GM)` : `${t.rewardWtc} $GM`;
}

// "🗑 Manage Tasks" now opens a category picker first instead of
// dumping every task together. 'all' keeps the old mixed-list behavior.
// Note: 'daily' is intentionally absent here — the Daily task panel was
// removed from the Mini App's Task section, so daily-category tasks no
// longer display anywhere in the app; filtering by it here would just be
// dead weight. Any leftover daily-category rows in the DB are still
// reachable (and deletable) via the "All" filter.
const TASK_MANAGE_CATEGORIES = [
    { id: 'pinned', label: '📌 Pinned' },
    { id: 'exclusive', label: '⭐ Exclusive' },
    { id: 'partner', label: '🤝 Partner' },
    { id: 'earning', label: '👥 Community' },
];

// Shared renderer for a filtered/paginated task list — used by both the
// category-select flow and the post-delete refresh, so they can't drift.
// fromId decides whether Remove buttons show at all: the task
// moderator only gets a Remove button on tasks they created themselves
// (t.createdBy === fromId). Admin-created tasks (createdBy === ADMIN_ID, or
// missing entirely on legacy tasks made before this field existed) show no
// button to the moderator — not even a disabled one, so there's nothing to
// tap and no hint that a removable-by-someone-else task exists.
async function renderTaskManageList(tasksCol, category, page, fromId) {
    const perPage = 8;
    const filter = category === 'all' ? {} : { category };
    const all = await tasksCol.find(filter).sort({ createdAt: -1 }).skip(page * perPage).limit(perPage).toArray();
    const totalCount = await tasksCol.countDocuments(filter);
    const catLabel = (TASK_MANAGE_CATEGORIES.find(c => c.id === category) || {}).label || category;
    if (!all.length) {
        return [page === 0 ? `📭 No ${catLabel} tasks yet.` : '📭 No more tasks.', { inline_keyboard: [[{ text: '◀️ Back', callback_data: 'a_managetasks_menu' }]] }];
    }
    let text_ = `📋 <b>Manage Tasks — ${catLabel}</b> (${totalCount} total)\n\n`;
    all.forEach(t => {
        text_ += `<b>${escHtml(t.title)}</b> <i>[${escHtml(t.category)}]</i>\n✅ Completed: <b>${t.completionCount || 0}</b>${t.limit ? ` / ${t.limit}` : ' (unlimited)'} · 💰 ${taskRewardLine(t)}\n\n`;
    });
    const canDelete = t => isAdmin(fromId) || t.createdBy === fromId;
    const rows = all.filter(canDelete).map(t => ([{ text: `🗑 Remove: ${t.title.slice(0, 24)}`, callback_data: `deltask_${category}_${page}_${t._id}` }]));
    const navRow = [];
    if (page > 0) navRow.push({ text: '◀️ Prev', callback_data: `a_taskcat_${category}_${page - 1}` });
    if ((page + 1) * perPage < totalCount) navRow.push({ text: 'Next ▶️', callback_data: `a_taskcat_${category}_${page + 1}` });
    if (navRow.length) rows.push(navRow);
    rows.push([{ text: '◀️ Back', callback_data: 'a_managetasks_menu' }]);
    return [text_, { inline_keyboard: rows }];
}


// ⚠️ markBanned/markUnbanned moved to lib/banRegistry.js — now shared with
// lib/fingerprintCheck.js, which auto-bans a newly-detected multi-account
// signup using the exact same registry logic as a manual admin ban here.

// "🕐 Pending Review": user-created tasks (paid via TON, see
// api/payments.js (cron=checkDeposits)) land here FIRST — isApproved:false,
// reviewStatus:'pending_review' — completely invisible in the Mini App's
// Task tab until an admin/task-moderator approves them below. No
// pagination (kept simple — this queue should stay naturally small since
// getting into it requires an actual on-chain TON payment); shows the
// newest-paid-last (oldest first) so nothing sits forgotten at the bottom.
async function renderPendingReviewList(tasksCol, page = 0) {
    // 3 Nov 2026: PAGINATED - 5 tasks per page with Prev/Next (callback a_pendingreview_<page>).
    const PER = 5;
    const filter = { isUserCreated: true, reviewStatus: 'pending_review' };
    const total = await tasksCol.countDocuments(filter);
    if (!total) {
        return ['✅ No tasks waiting for review.', backKb];
    }
    const maxPage = Math.max(0, Math.ceil(total / PER) - 1);
    page = Math.max(0, Math.min(maxPage, page | 0));
    const pending = await tasksCol.find(filter).sort({ createdAt: 1 }).skip(page * PER).limit(PER).toArray();
    let text_ = `🕐 <b>Pending Review</b> (${total}) — Page ${page + 1}/${maxPage + 1}\n\n`;
    const rows = [];
    pending.forEach(t => {
        text_ += `📋 <b>${escHtml(t.title)}</b>\n🔗 ${escHtml(t.url)}\n🔎 Type: ${t.verifyType === 'api' ? 'Channel/Group Join (API)' : 'Link'} · 👥 ${t.limit} slots · 💰 ${t.rewardWtc} $GM/person\n🧾 Creator ID: <code>${t.createdBy}</code>\n\n`;
        rows.push([
            { text: `✅ Approve: ${t.title.slice(0, 16)}`, callback_data: `taskrev_approve_${t._id}` },
            { text: '❌ Reject', callback_data: `taskrev_reject_${t._id}` },
        ]);
    });
    const nav = [];
    if (page > 0) nav.push({ text: '◀️ Prev', callback_data: `a_pendingreview_${page - 1}` });
    if (page < maxPage) nav.push({ text: 'Next ▶️', callback_data: `a_pendingreview_${page + 1}` });
    if (nav.length) rows.push(nav);
    rows.push([{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]);
    return [text_, { inline_keyboard: rows }];
}

const ADMIN_ID = process.env.ADMIN_TELEGRAM_ID;

// task-only moderator (partner). Single second Telegram ID, env var
// TASK_MODERATOR_ID. Deliberately scoped to Add Task / Manage Tasks only —
// every other admin action (withdrawals, promo codes, send $GM, gift,
// broadcast, ban, user lookup) stays admin-only. Two gates enforce this:
// isStaff() decides who gets into the panel at all, isTaskAction()/step
// prefix 'task_' decide what a non-admin staff member is actually allowed
// to touch once inside — see the two router gates below (callback_query
// and text-message handlers) for where these are applied.
const TASK_MODERATOR_ID = process.env.TASK_MODERATOR_ID;
function isAdmin(id) { return String(id) === String(ADMIN_ID); }
function isTaskModerator(id) { return !!TASK_MODERATOR_ID && String(id) === String(TASK_MODERATOR_ID); }
function isStaff(id) { return isAdmin(id) || isTaskModerator(id); }
const AD_LOGO_KEYS = { giga: 'GigaPub ad', special: 'Adsgram ad (Watch an ad)', task: 'Adsgram task ad' };
const TASK_CALLBACK_PREFIXES = ['a_addtask', 'task_cat_', 'task_verify_', 'a_managetasks_menu', 'a_taskcat_', 'deltask_', 'a_menu', 'a_pendingreview', 'taskrev_', 'task_mode_', 'a_pintask'];
function isTaskCallback(data) { return TASK_CALLBACK_PREFIXES.some(p => data === p || data.startsWith(p)); }

// Deployment URLs
// Mini App URL (override with Vercel env APP_URL if the domain ever changes).
const APP_URL = process.env.APP_URL || 'https://gamevo-mine.vercel.app';
const MINI_APP_URL = process.env.MINI_APP_URL || 'https://t.me/GameVo_mine_bot/OpenPlay'; // e.g. https://t.me/YourNewBot/YourAppShortName
// Animated welcome banner (welcome.gif in the project root, served by Vercel at APP_URL/welcome.gif).
// Shown only in users' /start, not to the admin. Replace the file to change the banner.
const WELCOME_ANIMATION = process.env.WELCOME_ANIMATION_URL || `${APP_URL}/welcome.gif`;
// Sends the animated banner with a caption + buttons; if Telegram can't fetch it, falls back to a plain text message so /start never goes silent.
async function sendWelcome(chatId, caption, extra) {
    const r = await tgSendAnimation(chatId, WELCOME_ANIMATION, caption, extra).catch(() => null);
    if (r && r.ok) return r;
    return tgSend(chatId, caption, extra);
}


const adminKb = {
    inline_keyboard: [
        [{ text: '📊 Dashboard', callback_data: 'a_stats' }],
        [{ text: '👤 User Lookup', callback_data: 'a_user' }, { text: '👥 All Users', callback_data: 'a_allusers_0' }],
        [{ text: '🏆 Top Referrers', callback_data: 'a_toprefer' }, { text: '📅 Weekly Refer', callback_data: 'a_weekly' }],
        [{ text: '📜 Weekly Report', callback_data: 'a_weekly_history' }, { text: '🆕 Signup Bursts', callback_data: 'a_signups' }],
        [{ text: '📋 Add Task', callback_data: 'a_addtask' }, { text: '🗑 Manage Tasks', callback_data: 'a_managetasks_menu' }],
        [{ text: '📌 Pin Task (top of Daily)', callback_data: 'a_pintask' }],
        [{ text: '🕐 Pending Review', callback_data: 'a_pendingreview' }],
        [{ text: '🎟 Add Promo', callback_data: 'a_addpromo' }, { text: '📋 View Promos', callback_data: 'a_viewpromos_0' }],
        [{ text: '📢 Broadcast', callback_data: 'a_broadcast' }, { text: '📣 Channel Post', callback_data: 'a_chpost' }],
        [{ text: '💰 Send $GM', callback_data: 'a_sendwtc' }, { text: '🎁 Send Gift', callback_data: 'a_sendgift' }],
        [{ text: '💸 Pending Withdrawals', callback_data: 'a_pendwd' }, { text: '🖼 Ad Logos', callback_data: 'a_adlogo' }],
        [{ text: '💱 Set Rate ($GM per USDT)', callback_data: 'a_setrate' }],
        [{ text: '💸 Withdraw Settings (fee / ads)', callback_data: 'a_wdset' }],
        [{ text: '🗄 DB Health', callback_data: 'a_dbh' }],
    ],
};
const backKb = { inline_keyboard: [[{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] };

// the limited menu shown to the task moderator (see TASK_MODERATOR_ID
// above). Only the task buttons — nothing that touches money or users.
const taskModeratorKb = {
    inline_keyboard: [
        [{ text: '📋 Add Task', callback_data: 'a_addtask' }],
        [{ text: '🗑 Manage Tasks', callback_data: 'a_managetasks_menu' }],
        [{ text: '🕐 Pending Review', callback_data: 'a_pendingreview' }],
    ],
};
function kbFor(fromId) { return isAdmin(fromId) ? adminKb : taskModeratorKb; }

// weaves an invisible zero-width character (U+2060 WORD JOINER)
// between every character of a promo code. Renders identically to a human
// reading it in the broadcast, but a copy-paste of it into the redeem box
// carries those invisible characters along — since the code stored in the
// database is clean, the pasted (polluted) string won't match, and
// redemption fails until the user types the code in manually. This is a
// friction/deterrent measure, not a hard guarantee — Telegram has no way
// to truly disable text selection/copying, and a technically inclined
// person could still strip the invisible characters before pasting. It
// stops casual copy-paste-forward sharing, which is the realistic threat.
function obscureCode(code) {
    return code.split('').join('\u2060');
}
const cancelKb = { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_menu' }]] };

// preview shown before an admin confirms a new task (also used right after the logo step)
async function sendTaskPreview(chatId, s) {
    const rewardLine = s.rewardCurrency === 'usdt' ? `<b>${s.rewardUsdt} USDT</b> (≈ ${s.reward} $GM)` : `<b>${s.reward} $GM</b>`;
    const verifyLine = s.verifyType === 'api' ? '✅ API (Telegram Join — auto-verified)' : '🔗 Non-API (Link — manual claim)';
    const logoLine = s.logoFileId ? '🖼 Photo' : (s.logoUrl ? '🖼 Image link' : 'default icon');
    const preview =
        `📋 <b>Task Preview</b>\n\n` +
        `Title: <b>${escHtml(s.title)}</b>\n` +
        `Category: <b>${s.category}</b>\n` +
        `Verification: <b>${verifyLine}</b>\n` +
        `Link: ${escHtml(s.url || 'none')}\n` +
        (s.channelId ? `Channel: <code>${escHtml(s.channelId)}</code>\n` : '') +
        `Reward: ${rewardLine}\n` +
        `Max: <b>${s.limit || 'Unlimited'}</b>\n` +
        (s.category === 'pinned' ? `Pinned mode: <b>${s.keepAfterClaim ? 'Permanent (stays visible after claim)' : 'One-time (disappears after claim)'}</b>\n` : '') +
        `Logo: <b>${logoLine}</b>\n\n` +
        (s.verifyType === 'api' ? `⚠️ Make sure the bot is an admin in that channel/group!\n\n` : '') +
        `Type <b>CONFIRM</b> to save:`;
    await tgSend(chatId, preview, { reply_markup: cancelKb });
}

// after the logo step: a pinned task still needs its mode (one-time / permanent); every other task goes straight to the preview
async function afterTaskLogo(chatId, fromId, s) {
    if (s.category === 'pinned') {
        s.step = 'task_mode';
        await setAdminState(fromId, s);
        await tgSend(chatId, '📌 <b>Pinned task mode</b>\n\n⚡ <b>One-time</b> — after a user claims it, the task disappears for that user (like a normal task, just shown on top for hype).\n♾ <b>Permanent</b> — after the one-time reward the task STAYS visible (marked Done), so users can open the channel/community again, but it never pays again.', { reply_markup: { inline_keyboard: [
            [{ text: '⚡ One-time (disappears after claim)', callback_data: 'task_mode_once' }],
            [{ text: '♾ Permanent (stays visible after claim)', callback_data: 'task_mode_keep' }],
        ] } });
        return;
    }
    s.step = 'task_confirm';
    await setAdminState(fromId, s);
    await sendTaskPreview(chatId, s);
}


// ══════════════════════════════════════════════════════════════
// 📣 OFFICIAL CHANNEL POSTS (15 Oct 2026, admin request)
//  • Promo codes are auto-posted to PROMO_CHANNEL right after they are generated.
//  • Admin can also write a free post from the bot menu (📣 Channel Post).
//  • The picture is saved PERMANENTLY (Telegram file_id in db `botSettings`, _id 'channelPost') — set it once.
//  • EVERY post carries an "Open GameVo Mine" button. (Channels only allow URL buttons, so it is the t.me mini-app link.)
// ══════════════════════════════════════════════════════════════
const CHANNEL_SETTINGS_ID = 'channelPost';
const channelOpenKb = { inline_keyboard: [[{ text: '⛏️ GameVo Mine', url: MINI_APP_URL }]] };   // 8 Nov 2026: the button under every promo post is "GameVo Mine"
async function getChannelSettings(db) {
    const d = await db.collection('botSettings').findOne({ _id: CHANNEL_SETTINGS_ID });
    return { autoPromo: d ? d.autoPromo !== false : true, photoFileId: d?.photoFileId || null };
}
async function saveChannelSettings(db, patch) {
    await db.collection('botSettings').updateOne({ _id: CHANNEL_SETTINGS_ID }, { $set: patch }, { upsert: true });
}
// Posts to the official channel. Returns { ok, messageId, isPhoto, error }.
async function postToChannel(text, photoFileId) {
    let r, isPhoto = false;
    if (photoFileId) {
        if (text.length > 1000) return { ok: false, error: 'With a picture the text can be at most ~1000 characters (Telegram caption limit).' };
        r = await tgSendPhoto(PROMO_CHANNEL, photoFileId, text, { reply_markup: channelOpenKb });
        isPhoto = !!r.ok;
    }
    if (!r || !r.ok) r = await tgSend(PROMO_CHANNEL, text, { reply_markup: channelOpenKb, disable_web_page_preview: true });
    if (!r.ok) return { ok: false, error: r.description || 'Telegram refused the post (is the bot an admin of the channel?)' };
    return { ok: true, messageId: r.result.message_id, isPhoto };
}
function buildPromoPostText(codes, reward, maxUses) {
    const lines = codes.map((c, i) => (codes.length > 1 ? `${i + 1}. ` : '') + `<code>${obscureCode(c)}</code>`).join('\n');
    return `🎁 <b>Free $GM Promo Code${codes.length > 1 ? 's' : ''}!</b>\n\n` +
        `Open <b>GameVo Mine</b>, type it into the "Have a promo code?" box on Home — a correct code plays one short ad, then <b>${reward} $GM</b> is yours.\n\n` +
        `🎟 ${codes.length > 1 ? 'Codes (pick any one):' : 'Code:'}\n${lines}\n\n` +
        (maxUses && maxUses < 9999 ? `👥 Only <b>${maxUses}</b> people per code — first come, first served!\n` : '') +
        `⏰ Expires in <b>24 hours</b> — be quick!`;
}
// Default promo banner (assets/promo-banner.png). Uploaded once, then the Telegram file_id is cached in botSettings so it is never uploaded again.
async function sendDefaultBannerPost(db, text) {
    const cached = (await db.collection('botSettings').findOne({ _id: 'promoBanner' }))?.fileId;
    if (cached) {
        const r = await tgSendPhoto(PROMO_CHANNEL, cached, text, { reply_markup: channelOpenKb });
        if (r.ok) return r;
    }
    const buf = await readFile(new URL('../assets/promo-banner.png', import.meta.url));
    const r = await tgSendPhotoFile(PROMO_CHANNEL, buf, 'gamevo-mine.png', text, { reply_markup: channelOpenKb });
    if (r.ok) {
        const sizes = r.result.photo || [];
        const fileId = sizes.length ? sizes[sizes.length - 1].file_id : null;
        if (fileId) await db.collection('botSettings').updateOne({ _id: 'promoBanner' }, { $set: { fileId } }, { upsert: true });
    }
    return r;
}
// Posts a batch of promo codes and remembers the channel message on each promo (so claimPromo can mark it "all claimed").
// Photo = the admin's saved picture if set, otherwise the GameVo Mine banner. Button = "GameVo Mine".
async function postPromoBatchToChannel(db, codes, reward, maxUses) {
    const cs = await getChannelSettings(db);
    const text = buildPromoPostText(codes, reward, maxUses);
    let r = null;
    if (text.length <= 1000) {
        try {
            const tr = cs.photoFileId ? await tgSendPhoto(PROMO_CHANNEL, cs.photoFileId, text, { reply_markup: channelOpenKb }) : await sendDefaultBannerPost(db, text);
            if (tr && tr.ok) r = { ok: true, messageId: tr.result.message_id, isPhoto: true };
        } catch (e) { console.error('promo photo post failed:', e.message); }
    }
    if (!r) r = await postToChannel(text, null);       // very long batch (caption limit) or photo failed -> plain text post, same button
    if (r.ok) await db.collection('promos').updateMany({ code: { $in: codes } }, { $set: { channelMsgId: r.messageId, channelPostIsPhoto: r.isPhoto } });
    return { ...r, hadPhoto: !!r.isPhoto };
}
async function renderChannelMenu(db) {
    const cs = await getChannelSettings(db);
    const text = `📣 <b>Channel Post</b> — ${PROMO_CHANNEL}\n\n` +
        `🖼 Saved picture: <b>${cs.photoFileId ? 'Yes (permanent)' : 'Not set'}</b>\n` +
        `🤖 Auto-post new promo codes: <b>${cs.autoPromo ? 'ON' : 'OFF'}</b>\n\n` +
        `Every post gets a <b>GameVo Mine</b> button. Promo posts without a saved picture use the built-in GameVo Mine banner.`;
    const kb = { inline_keyboard: [
        [{ text: '✍️ New Channel Post', callback_data: 'chp_new' }],
        [{ text: cs.photoFileId ? '🖼 Change Picture' : '🖼 Set Picture', callback_data: 'chp_setpic' }, ...(cs.photoFileId ? [{ text: '🗑 Remove Picture', callback_data: 'chp_delpic' }] : [])],
        [{ text: `🤖 Auto-post promo: ${cs.autoPromo ? 'ON ✅' : 'OFF ❌'} (tap to switch)`, callback_data: 'chp_auto' }],
        [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }],
    ] };
    return [text, kb];
}
// Preview of a manual post (shown exactly like the channel post, plus confirm buttons).
async function sendChannelPreview(chatId, st) {
    const rows = [[{ text: '⛏️ GameVo Mine', url: MINI_APP_URL }], [{ text: '✅ Post to Channel', callback_data: 'chp_send' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]];
    const extra = { reply_markup: { inline_keyboard: rows } };
    if (st.photoFileId) await tgSendPhoto(chatId, st.photoFileId, st.text, extra);
    else await tgSend(chatId, st.text, extra);
    await tgSend(chatId, '👆 <b>Preview.</b> This is how it will look in the channel. Tap <b>✅ Post to Channel</b> to publish.');
}

// ── Shared user-detail + moderation panel — used by both numeric-ID lookup
// and the "tap a name" flow from username search / top-referrer drill-down.
// Returns [text, options] so callers can just do tgSend(chatId, ...renderUserLookup(u, cycle)).
// 2nd param `cycle` = result of buildCycleReport() (lib/cycleStats.js). null = skipped.
function renderUserLookup(u, cycle = null) {
    const accountAgeDays = Math.floor((Date.now() - new Date(u.createdAt).getTime()) / 86400000);

    const text =
        `👤 <b>User Info</b>\n\n` +
        `ID: <code>${u._id}</code>\n` +
        `Name: <b>${escHtml(u.firstName)}</b> (@${escHtml(u.telegramUsername || 'none')})\n` +
        `💰 Balance: <b>${u.wtcBalance || 0} $GM</b>\n` +
        `💎 Lifetime Earned: <b>${u.lifetimeWtcEarned || 0} $GM</b>\n` +
        `✅ Tasks Completed: <b>${(u.completedTasks || []).length}</b>\n` +
        `👥 Referrals: <b>${u.referralCount || 0}</b>\n` +
        `📺 Ads Watched (lifetime): <b>${u.lifetimeAdsWatched || 0}</b> · today: <b>${u.adsWatchedToday || 0}</b>\n` +
        `✅ Channel/Community Verified: <b>${u.channelVerified ? 'Yes' : 'No'}</b>\n` +
        `🚫 Banned: <b>${u.isBanned ? 'YES ⛔' : 'No ✅'}</b>\n` +
        `🔒 Locked: <b>${u.accountLocked ? `YES 🔒 (${u.accountLockedReason || 'unknown'})` : 'No ✅'}</b>\n` +
        // surfaces the device-fingerprint multi-account flag (see
        // lib/fingerprintCheck.js) that previously had NO admin-panel
        // visibility at all — an admin had no way to even see it, let alone
        // clear it, without touching the DB directly. Shows the sibling
        // count so the admin can judge "plausible shared device" vs "looks
        // like a farm" at a glance. If a REVIEW note was left (see the deny
        // path below), that's shown too.
        (u.multiAccountFlag
            ? `🚩 Multi-Account Flag: <b>YES</b> — ${(u.multiAccountSiblings || []).length} other account(s) on this device${u.multiAccountClearedAt ? ` (previously cleared ${fmtBDDate(u.multiAccountClearedAt)}, re-flagged since)` : ''}\n`
            : (u.multiAccountClearedAt ? `🚩 Multi-Account Flag: cleared by admin (${fmtBDDate(u.multiAccountClearedAt)})\n` : '')) +
        (u.velocityFlaggedAt ? `🚩 Velocity flagged: <b>YES</b> (${fmtBDDateTime(u.velocityFlaggedAt)})\n` : '') +
        (cycle ? `\n${renderCycleShort(cycle)}\n\n` : '') +
        `📅 Joined: ${fmtBDDate(u.createdAt)} (${accountAgeDays} day${accountAgeDays === 1 ? '' : 's'} ago)`;

    const options = { reply_markup: { inline_keyboard: [
        [u.isBanned ? { text: '✅ Unban User', callback_data: `unban_${u._id}` } : { text: '🚫 Ban User', callback_data: `ban_${u._id}` }],
        // NEW — bans this user AND everyone they referred (with a confirm step first).
        [{ text: '☠️ Ban User + All Referrals', callback_data: `banall_${u._id}` }],
        // Lock/Unlock is now a manual admin action either way
        // (velocity alerts no longer auto-lock), so both directions are
        // always available here instead of only showing Unlock once locked.
        [u.accountLocked ? { text: '🔓 Unlock Account', callback_data: `unlock_${u._id}` } : { text: '🔒 Lock Account', callback_data: `lock_${u._id}` }],
        [{ text: '💸 Confiscate Balance', callback_data: `zerobal_${u._id}` }, { text: '🔄 Reset Referrals', callback_data: `resetrefs_${u._id}` }],
        [{ text: '👥 View Their Referrals', callback_data: `a_refslist_${u._id}_0` }, { text: '💰 Send $GM', callback_data: `quickwtc_${u._id}` }],
        [{ text: '📊 Cycle Report', callback_data: `trust_${u._id}` }],
        // only shown while actually flagged. Clearing lets this
        // account earn normally again regardless of sibling count (see
        // MULTI_ACCOUNT_SIBLING_HARD_LIMIT in api/earn.js) — for the
        // legitimate "yes this is really a shared family device" case that
        // the automatic sibling-count gate can't distinguish from farming on
        // its own.
        ...(u.multiAccountFlag ? [[{ text: '🧹 Clear Multi-Account Flag', callback_data: `clearmaf_${u._id}` }]] : []),
        [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }],
    ] } };
    return [text, options];
}

// Sends a broadcast preview — lets the admin do a final check of what will be sent
async function sendBroadcastPreview(chatId, bs) {
    const extra = {};
    if (bs.buttonText && bs.buttonUrl) {
        extra.reply_markup = { inline_keyboard: [[{ text: bs.buttonText, url: bs.buttonUrl }], [{ text: '✅ Confirm & Send', callback_data: 'bc_confirm' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] };
    } else {
        extra.reply_markup = { inline_keyboard: [[{ text: '✅ Confirm & Send', callback_data: 'bc_confirm' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] };
    }

    await tgSend(chatId, '📢 <b>Broadcast — Step 4/4: Preview</b>\n\nThis is exactly what users will receive:');
    if (bs.photoFileId) {
        await tgSendPhoto(chatId, bs.photoFileId, bs.text, extra);
    } else {
        await tgSend(chatId, bs.text, extra);
    }
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(200).json({ ok: true });

    // this webhook had ZERO verification that an
    // incoming request actually came from Telegram. It just trusted
    // `req.body` as a genuine Telegram update, including `message.from.id` /
    // `callback_query.from.id` — the exact value isStaff() checks against
    // for every admin-only action (approve/reject withdrawals, ban, confiscate
    // $GM, broadcast). Anyone who discovered this URL could POST a forged
    // JSON body with `from.id` set to the admin's own numeric Telegram ID
    // and get FULL ADMIN ACCESS without ever touching Telegram.
    //
    // Fix: Telegram supports a `secret_token` on setWebhook — once set, every
    // real webhook call carries it back in the X-Telegram-Bot-Api-Secret-Token
    // header, which only Telegram's own servers know (never sent to any
    // client, never appears in index.html or anywhere else public). We
    // verify that header here, first thing, before touching req.body at all.
    //
    // ── ONE-TIME SETUP REQUIRED (do this immediately alongside deploying
    //    this fix, or the bot stops responding until both steps are done) ──
    // 1. Add a new Vercel env var: TELEGRAM_WEBHOOK_SECRET — any long random
    //    string (Telegram requires 1-256 chars, only A-Z a-z 0-9 _ -).
    // 2. Re-register the webhook with that secret by visiting this URL once
    //    in a browser (replace both placeholders):
    //      https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook?url=https://YOUR_DOMAIN/api/bot&secret_token=<YOUR_TELEGRAM_WEBHOOK_SECRET>
    //    A `{"ok":true,"result":true,...}` response confirms it worked.
    // Both steps must happen together — the code below REJECTS every request
    // if the secret doesn't match, which includes genuine Telegram traffic
    // until step 2 is done.
    const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!WEBHOOK_SECRET) {
        console.error('TELEGRAM_WEBHOOK_SECRET is not set — rejecting all webhook traffic until it is configured.');
        return res.status(401).json({ ok: false, error: 'server_misconfigured' });
    }
    const gotSecret = Buffer.from(String(req.headers['x-telegram-bot-api-secret-token'] || '')), wantSecret = Buffer.from(WEBHOOK_SECRET);
    if (gotSecret.length !== wantSecret.length || !crypto.timingSafeEqual(gotSecret, wantSecret)) {   // timing-safe compare
        return res.status(401).json({ ok: false, error: 'unauthorized' });
    }

    const update = req.body;
    const { db } = await connectToDatabase();
    const users = db.collection('users');
    const tasks = db.collection('tasks');
    const promos = db.collection('promos');
    const gifts = db.collection('gifts');

    // ══════════════════════════════════════════════════════════════
    // CALLBACK QUERY
    // ══════════════════════════════════════════════════════════════
    if (update.callback_query) {
        const cb = update.callback_query;
        const fromId = String(cb.from.id);
        const data = cb.data;
        const chatId = cb.message.chat.id;
        const msgId = cb.message.message_id;

        await tgAnswerCallback(cb.id);

        // ROLE GATE (9 Nov 2026, security): callback_data is NOT authenticated by Telegram, so every privileged button (ban, balance confiscation,
        // send coin, withdraw approve ...) is checked here, before any handler runs. Only check_join_ (a user's own button) is open to everybody.
        // Task moderators may only use the task buttons (isTaskCallback); everything else is admin only.
        if (!data || typeof data !== 'string' || !cb.message) return res.status(200).json({ ok: true });
        if (!data.startsWith('check_join_')) {
            if (!isStaff(fromId) || (!isAdmin(fromId) && !isTaskCallback(data))) {
                await tgAnswerCallback(cb.id, '⛔ Not allowed', true);
                return res.status(200).json({ ok: true });
            }
        }

        // ── Old "Check & Open App" buttons (from earlier /start messages) — no join is required anymore,
        //    so this just marks the user verified and opens the app. ──
        if (data.startsWith('check_join_')) {
            const userId = data.replace('check_join_', '');
            if (fromId !== userId) { await tgAnswerCallback(cb.id, '⛔ Not your button'); return res.status(200).json({ ok: true }); }
            await users.updateOne({ _id: userId }, { $set: { channelVerified: true } });
            await maybeAwardReferralMilestones(db, userId, { channelVerified: true });
            await sendWelcome(chatId,
                `✅ <b>Verified! Welcome to GameVo Mine!</b>\n\n⛏️ Mine · Earn $GM!`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '🚀 Open GameVo Mine', web_app: { url: APP_URL } }],
                    [{ text: '👥 Share & Earn', url: `https://t.me/share/url?url=${encodeURIComponent(MINI_APP_URL + '?startapp=' + userId)}&text=${encodeURIComponent('⛏️ Join GameVo Mine! Mine & earn free $GM!')}` }],
                ] } }
            );
            return res.status(200).json({ ok: true });
        }

        // ── 💸 Withdrawals (23 Oct 2026): admin taps Paid / Reject on the request message ──
        if (data.startsWith('wdpay_') || data.startsWith('wdrej_')) {
            if (!isAdmin(fromId)) { await tgAnswerCallback(cb.id, '⛔ Admin only', true); return res.status(200).json({ ok: true }); }
            const paying = data.startsWith('wdpay_');
            let oid;
            try { oid = new ObjectId(data.slice(6)); } catch { return res.status(200).json({ ok: true }); }
            const wds = db.collection('withdrawals');
            const r = await wds.findOneAndUpdate(
                { _id: oid, status: 'pending' },
                { $set: { status: paying ? 'paid' : 'rejected', processedAt: new Date(), processedBy: fromId } },
                { returnDocument: 'after' }
            );
            const w = r && r.value !== undefined ? r.value : r;
            if (!w) { await tgSend(chatId, '⚠️ This request was already processed.'); return res.status(200).json({ ok: true }); }
            const usersCol = db.collection('users');
            if (paying) {
                const payer = await usersCol.findOneAndUpdate({ _id: w.userId }, { $unset: { pendingWithdraw: '' }, $inc: { totalWithdrawnWtc: w.wtcAmount } });
                // 23 Oct 2026 (admin): the friend's referrer gets 15% of the withdrawn amount, on EVERY withdrawal. Paid once (status flipped atomically above).
                try {
                    const pd = payer && payer.value !== undefined ? payer.value : payer;
                    const refId = pd && pd.referredBy;
                    if (refId && refId !== w.userId) {
                        const commission = Math.floor(w.wtcAmount * WITHDRAW_REFERRAL_COMMISSION_PERCENT / 100);
                        const got = await usersCol.findOneAndUpdate(
                            { _id: refId, isBanned: { $ne: true }, accountLocked: { $ne: true } },
                            { $inc: { wtcBalance: commission, lifetimeWtcEarned: commission, referralWtcEarned: commission } });
                        if (got) {
                            await wds.updateOne({ _id: oid }, { $set: { referralCommission: commission, referrerId: refId } });
                            tgSend(refId, `🎉 <b>Referral commission!</b>\n\nYour friend withdrew, so you received <b>+${commission.toLocaleString()} $GM</b> (${WITHDRAW_REFERRAL_COMMISSION_PERCENT}%).`).catch(() => {});
                        }
                    }
                } catch (e) { console.error('referral commission failed:', e.message); }
                tgSend(w.userId, `✅ <b>Withdrawal paid!</b>\n\n💰 ${Number(w.netWtc).toLocaleString()} $GM ≈ $${w.netUsd} was sent to your Tonkeeper address.\n\n📣 See payment proofs: https://t.me/gamVo_mine_pay`).catch(() => {});
                // 2 Nov 2026 (admin): payment proof is also posted to the payment channel https://t.me/gamVo_mine_pay (best effort - the bot must be an admin there).
                try {
                    const idTxt = String(w.userId); const masked = idTxt.length > 4 ? idTxt.slice(0, 2) + '•••' + idTxt.slice(-2) : idTxt;
                    const proof = `✅ <b>Payment sent!</b>\n\n👤 User: <code>${masked}</code>\n💰 ${Number(w.netWtc).toLocaleString()} $GM ≈ <b>$${w.netUsd}</b>\n🏦 TON (Tonkeeper)\n\n⛏️ GameVo Mine — mine & earn.`;
                    const pk = { reply_markup: { inline_keyboard: [[{ text: '🚀 Open GameVo Mine', url: MINI_APP_URL }]] } };
                    let pr = await tgSendPhoto(PAYMENT_CHANNEL, PAYMENT_PROOF_PHOTO, proof, pk);
                    if (!pr || !pr.ok) await tgSend(PAYMENT_CHANNEL, proof, { ...pk, disable_web_page_preview: true });
                } catch (e) { console.error('payment channel post failed:', e.message); }
            } else {
                await usersCol.updateOne({ _id: w.userId }, { $unset: { pendingWithdraw: '' }, $inc: { wtcBalance: w.wtcAmount } });   // full refund, fee included
                tgSend(w.userId, `❌ <b>Withdrawal rejected</b>\n\n${Number(w.wtcAmount).toLocaleString()} $GM was returned to your balance. Please check your details and try again.`).catch(() => {});
            }
            await tgEdit(chatId, msgId, `${paying ? '✅ <b>PAID</b>' : '❌ <b>REJECTED (refunded)</b>'} — ${Number(w.wtcAmount).toLocaleString()} $GM · user <code>${w.userId}</code>\n🏦 <code>${w.details}</code>`);
            return res.status(200).json({ ok: true });
        }
        if (data === 'a_pendwd' || data.startsWith('a_pendwd_')) {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            const page = Math.max(0, parseInt(data.slice(9)) || 0), PER = 5;
            const list = await db.collection('withdrawals').find({ status: 'pending' }).sort({ createdAt: 1 }).skip(page * PER).limit(PER + 1).toArray();
            if (!list.length) { await tgSend(chatId, page ? '✅ No more pending withdrawals.' : '✅ No pending withdrawals.'); return res.status(200).json({ ok: true }); }
            for (const w of list.slice(0, PER)) {
                await tgSend(chatId,
                    `💸 <b>Pending Withdraw</b>\n\n👤 <code>${w.userId}</code>\n💰 ${Number(w.wtcAmount).toLocaleString()} $GM · fee ${Number(w.fee).toLocaleString()}\n✅ To pay: <b>${Number(w.netWtc).toLocaleString()} $GM ≈ $${w.netUsd}</b>\n\n🏦 <code>${w.details}</code>`,
                    { reply_markup: { inline_keyboard: [[{ text: '✅ Paid', callback_data: 'wdpay_' + w._id }, { text: '❌ Reject (refund)', callback_data: 'wdrej_' + w._id }]] } });
            }
            { const nav = []; if (page > 0) nav.push({ text: '◀️ Prev', callback_data: 'a_pendwd_' + (page - 1) }); if (list.length > PER) nav.push({ text: 'Next ▶️', callback_data: 'a_pendwd_' + (page + 1) }); if (nav.length) await tgSend(chatId, `Page ${page + 1} shown.`, { reply_markup: { inline_keyboard: [nav] } }); }
            return res.status(200).json({ ok: true });
        }

        // ── ☠️ Ban User + All Referrals — NEW ──
        // Step 1 (banall_): show what WILL happen, nothing is changed yet.
        // Step 2 (banallgo_): actually bans the referrer + every account with
        // referredBy = referrer, and writes all of them to the permanent
        // bannedTelegramIds registry (so they can't re-create accounts).
        // Only direct referrals (1 level) are banned.
        if (data.startsWith('banall_')) {
            const target = data.slice('banall_'.length);
            const total = await users.countDocuments({ referredBy: target });
            const alreadyBanned = await users.countDocuments({ referredBy: target, isBanned: true });
            const toBan = total - alreadyBanned;
            const withActivity = await users.countDocuments({ referredBy: target, isBanned: { $ne: true }, lifetimeAdsWatched: { $gt: 0 } });
            const tInfo = await users.findOne({ _id: target }, { projection: { telegramUsername: 1, firstName: 1, isBanned: 1 } });
            await tgEdit(chatId, msgId,
                `☠️ <b>Ban User + All Referrals</b>\n\n` +
                `Referrer: <code>${target}</code> (@${escHtml(tInfo?.telegramUsername || 'n/a')})${tInfo?.isBanned ? ' — already banned' : ''}\n` +
                `👥 Total referrals: <b>${total}</b>\n` +
                `🔒 Already banned: <b>${alreadyBanned}</b>\n` +
                `⛔ Will be banned now: <b>${toBan}</b> (${withActivity} of them have watched ads)\n\n` +
                `⚠️ Referrer + all ${toBan} referral accounts will be banned permanently. Make sure you have proof — real users referred by this person will be banned too.`,
                { reply_markup: { inline_keyboard: [
                    [{ text: `✅ Yes, ban referrer + ${toBan} referrals`, callback_data: `banallgo_${target}` }],
                    [{ text: '◀️ Cancel', callback_data: `lookup_${target}` }],
                ] } });
            return res.status(200).json({ ok: true });
        }

        if (data.startsWith('banallgo_')) {
            const target = data.slice('banallgo_'.length);
            const now = new Date();
            const refDocs = await users.find({ referredBy: target, isBanned: { $ne: true } }).project({ _id: 1 }).toArray();
            const refIds = refDocs.map(d => d._id);

            if (refIds.length) {
                await users.updateMany(
                    { _id: { $in: refIds } },
                    { $set: { isBanned: true, bannedAt: now, bannedReason: 'referral_network_ban', bannedViaReferrer: target, appealBlocked: true } }
                );
            }
            await users.updateOne(
                { _id: target },
                { $set: { isBanned: true, bannedAt: now, bannedReason: 'referral_network_ban', appealBlocked: true } }
            );

            // Permanent registry — in chunks so a huge referral list doesn't hit bulkWrite limits.
            const allIds = [target, ...refIds];
            for (let i = 0; i < allIds.length; i += 1000) {
                await markBanned(db, allIds.slice(i, i + 1000));
            }


            // 8 Nov 2026: full suspension — every phone these accounts OWN is banned too (no second chance on that phone)
            let dv = { devices: 0, suspended: 0 };
            try { dv = await banDevicesOfUsers(db, allIds, 'referral_network_ban'); } catch (e) { console.error('banDevicesOfUsers failed:', e.message); }
            await tgEdit(chatId, msgId,
                `☠️ <b>Done</b>\n\n` +
                `Referrer <code>${target}</code> banned.\n` +
                `Referrals newly banned: <b>${refIds.length}</b>\n` +
                `📱 Phones banned: <b>${dv.devices}</b> · other accounts suspended on them: <b>${dv.suspended}</b>`,
                { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }

        // ── Ban / Unban ──
        // this used to do `data.replace('ban_','').replace('unban_','')` —
        // but the string "unban_123" has "ban_" hiding inside it (u-n-[ban_]-123),
        // so .replace('ban_','') incorrectly stripped it down to "un123" — meaning the
        // Unban button updated a wrong/non-existent ID and the real user never got
        // unbanned. Now only the exact prefix is stripped.
        if (data.startsWith('ban_') || data.startsWith('unban_')) {
            const isBan = data.startsWith('ban_');
            const target = isBan ? data.slice('ban_'.length) : data.slice('unban_'.length);
            let devLine = '';
            if (isBan) {
                // 8 Nov 2026 (admin): a ban is a FULL suspension. The account is banned for good (Telegram ID registry) AND the phone it is the MAIN account of is banned,
                // so a 2nd account / "switch account" on that phone gets no second chance. If this account is only a secondary account on someone's phone,
                // only this account is banned — the main account on that phone is never touched (see lib/banRegistry.js).
                await users.updateOne({ _id: target }, { $set: { isBanned: true, bannedAt: new Date(), bannedReason: 'admin_ban', ...(MANUAL_BAN_ALLOWS_APPEAL ? {} : { appealBlocked: true }) } });
                await markBanned(db, [target], { reason: 'admin_ban' });
                try {
                    const dv = await banDevicesOfUsers(db, [target], 'admin_ban');
                    devLine = dv.devices
                        ? `\n📱 Phone banned (main account of ${dv.devices} device${dv.devices === 1 ? '' : 's'}) · other accounts suspended on it: <b>${dv.suspended}</b>`
                        : `\n📱 No phone banned — this account is not the main account of any phone (or has no recorded device), so nobody else is touched.`;
                } catch (e) { console.error('banDevicesOfUsers failed:', e.message); devLine = '\n⚠️ Account banned, but the phone ban failed (see logs).'; }
            } else {
                // also clears appealPending (see the appeal_ deep-link
                // handler above) so the user CAN appeal again if banned again later.
                await users.updateOne({ _id: target }, { $set: { isBanned: false }, $unset: { bannedAt: '', bannedReason: '', appealPending: '', appealSentAt: '', appealCount: '', appealBlocked: '' } }); // 17 Oct 2026: a real unban gives the user a fresh single appeal for any FUTURE ban
                await markUnbanned(db, [target]);
                const freed = await unbanDevicesOf(db, target);   // opens the phone(s) this ban had locked + clears the account from the one-account-per-phone rule
                devLine = `\n📱 Phones reopened: <b>${freed}</b> · this account is cleared from the one-account-per-phone rule.`;
            }
            await tgEdit(chatId, msgId, `${isBan ? '🚫 Banned' : '✅ Unbanned'}: <code>${target}</code>${devLine}`, { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }

        // ── Lock (manual, from admin review — e.g. after a velocity alert) ── ⚠️ NEW
        if (data.startsWith('lock_')) {
            const target = data.slice('lock_'.length);
            await users.updateOne(
                { _id: target },
                { $set: { accountLocked: true, accountLockedAt: new Date(), accountLockedReason: 'admin_manual' } }
            );
            await tgEdit(chatId, msgId, `🔒 Locked: <code>${target}</code>\n\nReferral rewards are held until you Unlock.`, { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }

        // ── Unlock (referral-velocity auto-lock) ── ⚠️ NEW
        if (data.startsWith('unlock_')) {
            const target = data.slice('unlock_'.length);
            await users.updateOne(
                { _id: target },
                { $set: { accountLocked: false }, $unset: { accountLockedAt: '', accountLockedReason: '', recentReferralSignups: '', recentAdClaims: '', botFlaggedAt: '', botSuspectCount: '', botSuspectAt: '', botReviewAt: '', withdrawHoldAlertAt: '' } } // ⚠️ also clears claim history so an unlocked user isn't re-locked by the same old samples
            );
            await tgEdit(chatId, msgId, `🔓 Unlocked: <code>${target}</code>`, { reply_markup: { inline_keyboard: [[{ text: '👤 View User', callback_data: `lookup_${target}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        // ── Deny an appeal ("🚫 Keep Suspended") ──
        // this button previously used callback_data:'noop_dismiss',
        // which has NO handler anywhere in this file (it's a real, intentional
        // no-op elsewhere — e.g. a purely-informational row label in the admin
        // list — but was mistakenly reused here for a button the admin
        // actually expects to DO something). With no matching handler, tapping
        // it just... did nothing: no confirmation, no message update, and
        // critically, the appealing user was never told their appeal was
        // denied — they'd be left waiting indefinitely. This is what looked
        // like "clicking Suspend doesn't suspend" — the account was already
        // suspended (that's WHY they were appealing), so there was nothing
        // left to "do" to their ban status; what was actually missing was the
        // decision being recorded and communicated. Now it does both.
        if (data.startsWith('denyappeal_')) {
            const target = data.replace('denyappeal_', '');
            // clears appealPending too. Without this, a denied
            // appeal would leave the flag stuck `true` forever, permanently
            // blocking that user from ever appealing again (even for a future,
            // unrelated ban) — the opposite of what the gate is for.
            // 17 Oct 2026 — FINAL DECISION: appealBlocked stops every further appeal from this user (ban → appeal → ban loop fix).
            await users.updateOne({ _id: target }, { $set: { appealBlocked: true }, $unset: { appealPending: '', appealSentAt: '' } });
            await tgSend(target, `📪 <b>Review Update</b>\n\nYour review request has been checked, and the suspension stands. If you have more information you'd like to share, you're welcome to contact the admin directly.`).catch(() => {});
            await tgEdit(chatId, msgId, `🚫 Appeal denied — <code>${target}</code> remains suspended.`, { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }

        // ── 18 Oct 2026 — 🆕 Signup Bursts (many accounts created at the same time) — logic in lib/signupBursts.js ──
        if (data === 'a_signups' || data.startsWith('sb_')) {
            const handled = await handleSignupCallback(data, { db, chatId, msgId, send: tgSend, edit: tgEdit, backKb });
            if (handled) return res.status(200).json({ ok: true });
        }

        // ── 17 Oct 2026 — 🔍 Fake/Real report (full) ── lib/trustReport.js diye score + karon-er list.
        if (data.startsWith('trust_')) {
            const target = data.replace('trust_', '');
            const tu = await users.findOne({ _id: target });
            if (!tu) { await tgEdit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
            const trustRep = await buildTrustReport(db, tu);
            await tgEdit(chatId, msgId, renderTrustFull(tu, trustRep), { reply_markup: { inline_keyboard: [
                [{ text: '◀️ Back to User', callback_data: `lookup_${target}` }],
            ] } });
            return res.status(200).json({ ok: true });
        }

        // ── Full user detail + moderation panel (tap-through from search/top-referrer/refs-list) ──
        if (data.startsWith('lookup_')) {
            const target = data.replace('lookup_', '');
            const u = await users.findOne({ _id: target });
            if (!u) { await tgEdit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
            const [uText, uOptions] = renderUserLookup(u, await buildCycleReport(db, u).catch(() => null));
            await tgEdit(chatId, msgId, uText, uOptions);
            return res.status(200).json({ ok: true });
        }

        // ── Confiscate balance — zeroes out spendable $GM (the actual punishment for fraud:
        // it doesn't matter how many fake refs they racked up if there's nothing left to withdraw) ──
        if (data.startsWith('zerobal_')) {
            const target = data.replace('zerobal_', '');
            const u = await users.findOne({ _id: target });
            if (!u) { await tgEdit(chatId, msgId, '❌ User not found.', { reply_markup: backKb }); return res.status(200).json({ ok: true }); }
            const seized = u.wtcBalance || 0;
            await users.updateOne({ _id: target }, { $set: { wtcBalance: 0 } });
            await tgEdit(chatId, msgId, `💸 Confiscated <b>${seized.toLocaleString()} $GM</b> from <code>${target}</code> — balance is now 0.`, { reply_markup: { inline_keyboard: [[{ text: '👤 View User', callback_data: `lookup_${target}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        // ── Reset referral stats — strips fraudulent referral counts (fake-account farms) ──
        if (data.startsWith('resetrefs_')) {
            const target = data.replace('resetrefs_', '');
            await users.updateOne({ _id: target }, { $set: { referralCount: 0, totalInvites: 0 } });
            await tgEdit(chatId, msgId, `🔄 Referral stats reset for <code>${target}</code> (count → 0).`, { reply_markup: { inline_keyboard: [[{ text: '👤 View User', callback_data: `lookup_${target}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        // ── Clear multi-account flag — ⚠️ NEW. Only actually needed once
        // MULTI_ACCOUNT_SIBLING_HARD_LIMIT (api/earn.js) blocks a flagged
        // account past the "few siblings, probably a shared device" leeway.
        // Doesn't touch multiAccountSiblings/multiAccountFingerprint (kept
        // for the audit trail — visible on the user panel) — only the flag
        // itself, so earning unblocks immediately regardless of sibling
        // count. If ANOTHER new account signs up on this same device later,
        // fingerprintCheck.js re-flags fresh from that signup — this clear
        // doesn't disable detection going forward, it's a one-time review
        // decision on this account only.
        if (data.startsWith('clearmaf_')) {
            const target = data.replace('clearmaf_', '');
            await users.updateOne(
                { _id: target },
                { $set: { multiAccountFlag: false, multiAccountClearedAt: new Date(), multiAccountClearedBy: fromId } }
            );
            await tgEdit(chatId, msgId, `🧹 Multi-account flag cleared for <code>${target}</code> — they can earn normally again.`, { reply_markup: { inline_keyboard: [[{ text: '👤 View User', callback_data: `lookup_${target}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        // ── Quick "Send $GM" shortcut from the user detail panel — target already known,
        // so it skips straight to asking for the amount. ──
        if (data.startsWith('quickwtc_')) {
            const target = data.replace('quickwtc_', '');
            await setAdminState(fromId, { step: 'sendwtc_amount', targetId: target });
            await tgEdit(chatId, msgId, `💰 How much <b>$GM</b> do you want to send to <code>${target}</code>? (negative number to deduct)`, { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        // ── Task category choice (part of the Add Task flow) ──
        // ⚠️ UPDATED — Daily Task category removed (no longer selectable from
        // Add Task — see task_title step below). Categories: Exclusive /
        // Partner / Earning / Channel-Group-Join.
        // Every category can ALSO be an API-verified (Telegram channel/group
        // join) task, not just the dedicated "Channel/Group Join" category.
        // See task_verify_api / task_verify_link below.
        if (data === 'task_cat_channel' || data === 'task_cat_exclusive' || data === 'task_cat_partner' || data === 'task_cat_earning') {
            const s = await getAdminState(fromId);
            if (!s || s.step !== 'task_category') return res.status(200).json({ ok: true });
            if (data === 'task_cat_channel') {
                // The dedicated Channel/Group Join category is ALWAYS API-verified — no extra prompt needed.
                s.category = 'channel';
                s.verifyType = 'api';
                s.step = 'task_channelid';
                await setAdminState(fromId, s);
                await tgEdit(chatId, msgId, `📋 Title: ✅ <b>${escHtml(s.title)}</b>\n\nNow send the <b>channel/group @username</b> (join will be verified against this):`, { reply_markup: cancelKb });
            } else {
                s.category = data.replace('task_cat_', '');
                s.step = 'task_verify_type';
                await setAdminState(fromId, s);
                await tgEdit(chatId, msgId,
                    `📋 Title: ✅ <b>${escHtml(s.title)}</b>\n\nHow should this <b>${s.category}</b> task be verified?\n\n` +
                    `✅ <b>API (Telegram Join)</b> — user must actually join a channel/group; checked for real via Telegram, can't be faked.\n` +
                    `🔗 <b>Non-API (Link)</b> — user opens a link and claims after a short wait; not independently verified.`,
                    { reply_markup: { inline_keyboard: [
                        [{ text: '✅ API — Channel/Group Join', callback_data: 'task_verify_api' }],
                        [{ text: '🔗 Non-API — Link', callback_data: 'task_verify_link' }],
                    ] } }
                );
            }
            return res.status(200).json({ ok: true });
        }

        // ── Verification type choice. Only shown for non-'channel' categories
        // (task_cat_channel skips straight to task_channelid since it's
        // always API-verified). Lets any category (Exclusive/Partner/Earning)
        // also be a Telegram-join-verified task instead of a plain link task.
        if (data === 'task_verify_api' || data === 'task_verify_link') {
            const s = await getAdminState(fromId);
            if (!s || s.step !== 'task_verify_type') return res.status(200).json({ ok: true });
            if (data === 'task_verify_api') {
                s.verifyType = 'api';
                s.step = 'task_channelid';
                await setAdminState(fromId, s);
                await tgEdit(chatId, msgId, `📋 Title: ✅ <b>${escHtml(s.title)}</b>\n\nNow send the <b>channel/group @username</b> (join will be verified against this):`, { reply_markup: cancelKb });
            } else {
                s.verifyType = 'link';
                s.step = 'task_url';
                await setAdminState(fromId, s);
                const prompts = {
                    exclusive: "Now send the exclusive task's <b>link</b>:",
                    partner: "Now send the partner task's <b>link</b>:",
                    earning: "Now send the <b>referral link</b> for this earning task:",
                    pinned: "Now send the pinned task's <b>link</b>:",
                };
                await tgEdit(chatId, msgId, `📋 Title: ✅ <b>${escHtml(s.title)}</b>\n\n${prompts[s.category]}`, { reply_markup: cancelKb });
            }
            return res.status(200).json({ ok: true });
        }

        // ── The task confirm preview has no Save/Cancel button — it's done by typing CONFIRM as text (see below) ──

        // ── Admin menu ──
        if (data === 'a_menu') {
            await clearAdminState(fromId);
            const title = isAdmin(fromId) ? '👑 <b>GameVo Mine Admin Panel</b>\n\nSelect an option:' : '📋 <b>Task Manager</b>\n\nSelect an option:';
            await tgEdit(chatId, msgId, title, { reply_markup: kbFor(fromId) });
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_stats') {
            const total = await users.countDocuments();
            const todayStart = todayStartBD(); // ⚠️ FIXED — was server-local (UTC) midnight, now matches the real BD-midnight daily reset
            const newToday = await users.countDocuments({ createdAt: { $gte: todayStart } });
            const taskCnt = await tasks.countDocuments({ isApproved: true });
            const wtcAgg = await users.aggregate([{ $group: { _id: null, t: { $sum: '$wtcBalance' } } }]).toArray();
            // 🔍 NEW — diagnostics for "9K+ users but almost nobody active" complaints.
            // uniqueDevices tells you how many DISTINCT physical phones ever opened
            // the app at all (db.ipRegistry = one row per claimed device/IP key, see
            // lib/ipRegistry.js). If this is far below Total Users, most accounts are
            // duplicate/alt accounts piled onto a handful of real phones — every one
            // of them beyond the first per device gets hard-blocked by the one-
            // account-per-device gate (silently, on every app open), so they never
            // see an ad or earn a single $GM. flaggedMulti / activeToday fill in the
            // rest of the picture: how many accounts are merely soft-flagged for
            // review (still usable) vs how many people actually opened the app today.
            const uniqueDevices = await db.collection('ipRegistry').countDocuments({});
            const flaggedMulti = await users.countDocuments({ multiAccountFlag: true });
            const activeToday = await users.countDocuments({ lastActiveAt: { $gte: todayStart } }).catch(() => null);
            let extraText = '';
            try {
                const [bannedTotal, bannedBy, lockedBy, underReview] = await Promise.all([
                    users.countDocuments({ isBanned: true }),
                    users.aggregate([{ $match: { isBanned: true } }, { $group: { _id: { $ifNull: ['$bannedReason', 'admin/manual'] }, n: { $sum: 1 } } }]).toArray(),
                    users.aggregate([{ $match: { accountLocked: true } }, { $group: { _id: { $ifNull: ['$accountLockedReason', 'unknown'] }, n: { $sum: 1 } } }]).toArray(),
                    users.countDocuments({ multiAccountFlag: true, $or: [{ channelVerified: { $ne: true } }, { $expr: { $gt: [{ $size: { $ifNull: ['$multiAccountSiblings', []] } }, 2] } }] }),
                ]);
                const lines = (arr) => arr.length ? arr.map(r => `   - ${r._id}: ${r.n}`).join('\n') : '   - none';
                extraText +=
                    `\n\n\ud83d\udeab <b>Suspension breakdown</b>\n` +
                    `\u2022 Banned: <b>${bannedTotal}</b>\n${lines(bannedBy)}\n` +
                    `\u2022 Locked: <b>${lockedBy.reduce((s, r) => s + r.n, 0)}</b>\n${lines(lockedBy)}\n` +
                    `\u2022 Earning blocked (multi-account review): <b>${underReview}</b>\n` +
                    `(banned docs auto-delete 60 days after ban, so older bans are not counted here)`;
            } catch (e) { extraText += `\n\n\ud83d\udeab Suspension stats unavailable`; }
            await tgEdit(chatId, msgId,
                `📊 <b>Dashboard</b>\n\n` +
                `👥 Total Users: <b>${total}</b>\n` +
                `🆕 Today Joined: <b>${newToday}</b>\n` +
                `📋 Active Tasks: <b>${taskCnt}</b>\n` +
                `💰 Total $GM (all users): <b>${(wtcAgg[0]?.t || 0).toLocaleString()}</b>\n\n` +
                `🔍 <b>Device diagnostics</b>\n` +
                `📱 Unique devices ever opened app: <b>${uniqueDevices}</b>\n` +
                `🚩 Accounts flagged multi-account: <b>${flaggedMulti}</b>` +
                (activeToday !== null ? `\n🟢 Opened app today: <b>${activeToday}</b>` : '') + extraText,
                { reply_markup: backKb }
            );
            return res.status(200).json({ ok: true });
        }

        // ── 🗄 DB Health (admin only) — free Atlas plan monitor: usage bar, collections (paginated), biggest villages (paginated), TTL rules ──
        if (data === 'a_dbh' || data.startsWith('a_dbh_')) {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            const navKb = (extra = []) => ({ inline_keyboard: [...extra, [{ text: '🗄 Overview', callback_data: 'a_dbh' }, { text: '◀️ Menu', callback_data: 'a_menu' }]] });
            const pager = (base, pg, max) => { const r = []; if (pg > 0) r.push({ text: '◀️ Prev', callback_data: `${base}${pg - 1}` }); if (pg < max) r.push({ text: 'Next ▶️', callback_data: `${base}${pg + 1}` }); return r.length ? [r] : []; };
            try {
                if (data === 'a_dbh') {
                    const o = await dbOverview(db);
                    await tgEdit(chatId, msgId, renderOverview(o), { reply_markup: { inline_keyboard: [
                        [{ text: '📚 Collections', callback_data: 'a_dbh_c_0' }, { text: '🏘 Villages', callback_data: 'a_dbh_v_0' }],
                        [{ text: '⏳ TTL rules', callback_data: 'a_dbh_ttl' }, { text: '🛠 Refresh TTL/indexes', callback_data: 'a_dbh_fix' }],
                        [{ text: '🔄 Refresh', callback_data: 'a_dbh' }, { text: '◀️ Menu', callback_data: 'a_menu' }],
                    ] } });
                } else if (data.startsWith('a_dbh_c_')) {
                    const o = await dbOverview(db);
                    const r = renderCollections(o, parseInt(data.slice(8)) || 0);
                    await tgEdit(chatId, msgId, r.text, { reply_markup: navKb(pager('a_dbh_c_', r.pg, r.max)) });
                } else if (data.startsWith('a_dbh_v_')) {
                    const r = await villagePage(db, parseInt(data.slice(8)) || 0);
                    await tgEdit(chatId, msgId, r.text, { reply_markup: navKb(pager('a_dbh_v_', r.pg, r.max)) });
                } else if (data === 'a_dbh_ttl') {
                    await tgEdit(chatId, msgId, renderTtl(), { reply_markup: navKb() });
                } else if (data === 'a_dbh_fix') {
                    const r = await refreshTtl(db);
                    await tgEdit(chatId, msgId, `🛠 <b>Indexes / TTL refreshed</b>\n\n✅ ${r.total - r.bad.length}/${r.total} OK · changed: ${r.changed}` + (r.bad.length ? `\n\n❌ Failed:\n` + r.bad.slice(0, 8).map((b) => `• ${escHtml(b.index)}: ${escHtml(b.error || '')}`).join('\n') : ''), { reply_markup: navKb() });
                }
            } catch (e) {
                console.error('dbhealth error:', e);
                await tgEdit(chatId, msgId, '🗄 DB Health could not be read right now (' + escHtml(String((e && e.message) || e).slice(0, 120)) + ')', { reply_markup: navKb() });
            }
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_user') {
            await setAdminState(fromId, { step: 'user_lookup' });
            await tgEdit(chatId, msgId, "👤 Send the user's <b>Telegram numeric ID</b>, or search by <b>name/username</b>:", { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }


        // ── All Users — paginated list, 15 per page, with withdraw/refer counts ──
        if (data.startsWith('a_allusers_')) {
            const page = parseInt(data.replace('a_allusers_', '')) || 0;
            const PER_PAGE = 15;
            const total = await users.countDocuments();
            const pageUsers = await users.find()
                .sort({ createdAt: -1 })
                .skip(page * PER_PAGE)
                .limit(PER_PAGE)
                .toArray();

            if (!pageUsers.length) {
                await tgEdit(chatId, msgId, '📭 No users yet.', { reply_markup: backKb });
                return res.status(200).json({ ok: true });
            }

            let out = `👥 <b>All Users</b> (${total} total) — Page ${page + 1}/${Math.ceil(total / PER_PAGE)}\n\n`;
            pageUsers.forEach((u, i) => {
                const serial = page * PER_PAGE + i + 1;
                out += `<b>${serial}.</b> ${escHtml(u.firstName || 'User')} (@${escHtml(u.telegramUsername || 'n/a')})\n` +
                       `   ID: <code>${u._id}</code> | 💰 ${u.wtcBalance || 0} $GM\n` +
                       `   👥 Referrals: ${u.referralCount || 0}\n\n`;
            });

            const navRow = [];
            if (page > 0) navRow.push({ text: '◀️ Prev', callback_data: `a_allusers_${page - 1}` });
            if ((page + 1) * PER_PAGE < total) navRow.push({ text: 'Next ▶️', callback_data: `a_allusers_${page + 1}` });

            await tgEdit(chatId, msgId, out, { reply_markup: { inline_keyboard: [navRow, [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]].filter(r => r.length) } });
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_toprefer' || data.startsWith('a_toprefer_')) {
            // 3 Nov 2026: PAGINATED - 10 per page with Prev/Next (callback a_toprefer_<page>), ranked by all-time referrals.
            const PER = 10;
            const page = Math.max(0, parseInt(data.replace('a_toprefer_', '')) || 0);
            const total = await users.countDocuments({ referralCount: { $gt: 0 } });
            const maxPage = Math.max(0, Math.ceil(total / PER) - 1);
            const pg = Math.min(page, maxPage);
            const top = await users.find({ referralCount: { $gt: 0 } }).sort({ referralCount: -1, _id: 1 }).skip(pg * PER).limit(PER).toArray();
            let out = `🏆 <b>All-time Top Referrers</b> — Page ${pg + 1}/${maxPage + 1}\n\nTap a name below to see exactly who they referred (spot real vs fake refs):\n\n`;
            top.forEach((u, i) => { out += `${pg * PER + i + 1}. @${escHtml(u.telegramUsername || u.firstName)} — <b>${u.referralCount || 0}</b> refs\n`; });
            const rows = top.map(u => [{ text: `👥 @${escHtml(u.telegramUsername || u.firstName)} (${u.referralCount || 0})`, callback_data: `a_refslist_${u._id}_0` }]);
            const nav = [];
            if (pg > 0) nav.push({ text: '◀️ Prev', callback_data: `a_toprefer_${pg - 1}` });
            if (pg < maxPage) nav.push({ text: 'Next ▶️', callback_data: `a_toprefer_${pg + 1}` });
            if (nav.length) rows.push(nav);
            rows.push([{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]);
            await tgEdit(chatId, msgId, top.length ? out : 'No data yet.', { reply_markup: { inline_keyboard: top.length ? rows : backKb.inline_keyboard } });
            return res.status(200).json({ ok: true });
        }

        // ── 🔍 Referred-users list — who did this specific referrer actually bring in? ──
        // Helps spot fake/multi-account referrals: real users normally end up
        // channelVerified and have watched at least some ads; a batch of accounts
        // that are all unverified and zero-activity is
        // a strong signal of fake referrals worth a spam-alert/screenshot report.
        if (data.startsWith('a_refslist_')) {
            const rest = data.replace('a_refslist_', '');
            const lastUnderscore = rest.lastIndexOf('_');
            const targetId = rest.slice(0, lastUnderscore);
            const page = parseInt(rest.slice(lastUnderscore + 1)) || 0;
            const PER_PAGE = 20;

            const referrer = await users.findOne({ _id: targetId }, { projection: { telegramUsername: 1, firstName: 1, referralCount: 1 } });
            const total = await users.countDocuments({ referredBy: targetId });
            const list = await users.find({ referredBy: targetId })
                .sort({ createdAt: -1 })
                .skip(page * PER_PAGE)
                .limit(PER_PAGE)
                .project({ telegramUsername: 1, firstName: 1, channelVerified: 1, lifetimeAdsWatched: 1, isBanned: 1, createdAt: 1 })
                .toArray();

            if (!list.length) {
                await tgEdit(chatId, msgId, `👥 <b>@${escHtml(referrer?.telegramUsername || targetId)}'s Referrals</b>\n\nNo referred users found.`, { reply_markup: { inline_keyboard: [[{ text: '◀️ Back', callback_data: 'a_toprefer' }]] } });
                return res.status(200).json({ ok: true });
            }

            let out = `👥 <b>@${escHtml(referrer?.telegramUsername || targetId)}'s Referrals</b> (${total} total) — Page ${page + 1}/${Math.ceil(total / PER_PAGE)}\n\n`;
            list.forEach((u, i) => {
                const serial = page * PER_PAGE + i + 1;
                const verified = u.channelVerified ? '✅ joined' : '❌ not joined';
                const banned = u.isBanned ? ' 🔒 banned' : '';
                out += `<b>${serial}.</b> <code>${u._id}</code> (@${u.telegramUsername || 'n/a'})\n` +
                       `   ${verified} | Ads watched: ${u.lifetimeAdsWatched || 0}${banned}\n` +
                       `   📅 ${u.createdAt ? fmtBDDate(u.createdAt) : '?'}\n\n`;
            });

            const navRow = [];
            if (page > 0) navRow.push({ text: '◀️ Prev', callback_data: `a_refslist_${targetId}_${page - 1}` });
            if ((page + 1) * PER_PAGE < total) navRow.push({ text: 'Next ▶️', callback_data: `a_refslist_${targetId}_${page + 1}` });
            const rows = [];
            if (navRow.length) rows.push(navRow);
            rows.push([{ text: '☠️ Ban User + All Referrals', callback_data: `banall_${targetId}` }]);
            rows.push([{ text: '◀️ Back to List', callback_data: 'a_toprefer' }]);
            await tgEdit(chatId, msgId, out, { reply_markup: { inline_keyboard: rows } });
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_weekly' || data.startsWith('a_weeklyp_')) {
            // Live standings from the real-time weeklyReferralCount field.
            // ⚠️ Reward eligibility is a THRESHOLD (>= WEEKLY_REFERRAL_MIN_COUNT referrals this week), not just "top 10 by rank":
            // the number of 🏆-tagged users can be anywhere from 0 to WEEKLY_REFERRAL_MAX_WINNERS (10).
            // 3 Nov 2026: PAGINATED - 10 per page with Prev/Next (callback a_weeklyp_<page>); ranks keep counting across pages.
            const PER = 10;
            const page = Math.max(0, parseInt(data.replace('a_weeklyp_', '')) || 0);
            const filter = { weeklyReferralCount: { $gt: 0 } };
            const total = await users.countDocuments(filter);
            const maxPage = Math.max(0, Math.ceil(total / PER) - 1);
            const pg = Math.min(page, maxPage);
            const weekly = await users.find(filter)
                .sort({ weeklyReferralCount: -1, _id: 1 })
                .skip(pg * PER)
                .limit(PER)
                .project({ firstName: 1, telegramUsername: 1, weeklyReferralCount: 1 })
                .toArray();
            const eligibleCount = await users.countDocuments({ weeklyReferralCount: { $gte: WEEKLY_REFERRAL_MIN_COUNT } });
            const winnerCount = Math.min(eligibleCount, WEEKLY_REFERRAL_MAX_WINNERS);
            let out = `📅 <b>Weekly Top Referrers</b> — Page ${pg + 1}/${maxPage + 1}\n<i>Reward-eligible (🏆) = ${WEEKLY_REFERRAL_MIN_COUNT}+ refs this week, top ${WEEKLY_REFERRAL_MAX_WINNERS} of those. Currently ${winnerCount} qualifying.</i>\n\n`;
            if (!weekly.length) {
                out += 'No referrals yet this week.';
            } else {
                weekly.forEach((u, i) => {
                    const rank = pg * PER + i;
                    const eligible = rank < WEEKLY_REFERRAL_MAX_WINNERS && u.weeklyReferralCount >= WEEKLY_REFERRAL_MIN_COUNT;
                    out += `${eligible ? '🏆' : '  '} ${rank + 1}. @${escHtml(u.telegramUsername || u.firstName || u._id)} — <b>${u.weeklyReferralCount}</b> refs\n`;
                });
            }
            const nav = [];
            if (pg > 0) nav.push({ text: '◀️ Prev', callback_data: `a_weeklyp_${pg - 1}` });
            if (pg < maxPage) nav.push({ text: 'Next ▶️', callback_data: `a_weeklyp_${pg + 1}` });
            await tgEdit(chatId, msgId, out, { reply_markup: { inline_keyboard: [
                ...(nav.length ? [nav] : []),
                [{ text: '🔄 Reset week now', callback_data: 'a_weekly_reset' }],
                [{ text: '📜 Previous Reports', callback_data: 'a_weekly_history' }],
                [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }],
            ] } });
            return res.status(200).json({ ok: true });
        }

        // manual trigger for the weekly reset: snapshots this week's
        // winners into the `weeklyReferralReports` collection (so
        // a_weekly_history can show it later), THEN zeroes weeklyReferralCount
        // for every user. Use this AFTER you've manually sent this week's
        // rewards — resetting first would wipe the standings before you've
        // paid anyone, though the saved report means the record isn't lost
        // even if you reset early. A confirm step guards against an
        // accidental tap, since the counter-reset itself can't be undone.
        if (data === 'a_weekly_reset') {
            await tgEdit(chatId, msgId, '⚠️ <b>Reset this week\'s referral standings?</b>\n\nMake sure you\'ve already sent this week\'s rewards — a report will be saved, but the live counters cannot be un-reset.', { reply_markup: { inline_keyboard: [
                [{ text: '✅ Yes, reset now', callback_data: 'a_weekly_reset_confirm' }],
                [{ text: '❌ Cancel', callback_data: 'a_weekly' }],
            ] } });
            return res.status(200).json({ ok: true });
        }
        if (data === 'a_weekly_reset_confirm') {
            const weekly = await users.find({ weeklyReferralCount: { $gt: 0 } })
                .sort({ weeklyReferralCount: -1 })
                .limit(20)
                .project({ firstName: 1, telegramUsername: 1, weeklyReferralCount: 1 })
                .toArray();
            // ── only users meeting the minimum, capped at the max winner count ──
            const winners = weekly
                .filter(u => u.weeklyReferralCount >= WEEKLY_REFERRAL_MIN_COUNT)
                .slice(0, WEEKLY_REFERRAL_MAX_WINNERS)
                .map(u => ({ userId: u._id, firstName: u.firstName || null, telegramUsername: u.telegramUsername || null, weeklyReferralCount: u.weeklyReferralCount }));

            // ── save the snapshot BEFORE resetting, so this week's result is never lost ──
            await db.collection('weeklyReferralReports').insertOne({
                weekEndedAt: new Date(),
                winners,
                totalParticipants: weekly.length,
            });

            const result = await users.updateMany({ weeklyReferralCount: { $ne: 0 } }, { $set: { weeklyReferralCount: 0 } });
            await tgEdit(chatId, msgId,
                `✅ <b>Week reset & report saved.</b>\n\n` +
                `🏆 Winners this week: <b>${winners.length}</b>${winners.length < WEEKLY_REFERRAL_MAX_WINNERS ? ` (fewer than ${WEEKLY_REFERRAL_MAX_WINNERS} — not everyone hit ${WEEKLY_REFERRAL_MIN_COUNT}+ refs)` : ''}\n` +
                `🔄 ${result.modifiedCount} user(s)' counters zeroed — the new week starts fresh.\n\n` +
                `View the saved list anytime via 📜 Weekly Report.`,
                { reply_markup: backKb }
            );
            return res.status(200).json({ ok: true });
        }

        // shows the most recently saved weekly report (who actually
        // got rewarded last time, exactly as many names as qualified — could
        // be fewer than 10, or even zero if nobody hit the threshold that week).
        if (data === 'a_weekly_history') {
            const report = await db.collection('weeklyReferralReports').find().sort({ weekEndedAt: -1 }).limit(1).toArray();
            if (!report.length) {
                await tgEdit(chatId, msgId, '📜 <b>Previous Weekly Report</b>\n\nNo report saved yet — use "🔄 Reset week now" inside Weekly Refer once a week is done to create the first one.', { reply_markup: backKb });
                return res.status(200).json({ ok: true });
            }
            const r = report[0];
            const dateStr = new Date(r.weekEndedAt).toLocaleDateString('en-US', { timeZone: 'Asia/Dhaka', month: 'short', day: 'numeric', year: 'numeric' });
            let out = `📜 <b>Weekly Report — ended ${dateStr}</b>\n\n`;
            if (!r.winners.length) {
                out += `No winners that week — nobody reached ${WEEKLY_REFERRAL_MIN_COUNT}+ referrals.`;
            } else {
                out += `🏆 <b>${r.winners.length} winner(s)</b> (needed ${WEEKLY_REFERRAL_MIN_COUNT}+ refs):\n\n`;
                r.winners.forEach((w, i) => {
                    out += `${i + 1}. @${escHtml(w.telegramUsername || w.firstName || w.userId)} (<code>${w.userId}</code>) — <b>${w.weeklyReferralCount}</b> refs\n`;
                });
            }
            await tgEdit(chatId, msgId, out, { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }

        // ── 📌 Pin Task (admin only): a task shown at the very top of Daily tasks. Logo + reward + mode are set right here. ──
        if (data === 'a_pintask') {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            await setAdminState(fromId, { step: 'task_title', category: 'pinned' });
            await tgEdit(chatId, msgId, `📌 <b>Pin Task — Step 1</b>\n\nSend the pinned task's <b>title</b>:`, { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }
        if (data === 'task_mode_once' || data === 'task_mode_keep') {
            const s = await getAdminState(fromId);
            if (!isAdmin(fromId) || !s || s.step !== 'task_mode') return res.status(200).json({ ok: true });
            s.keepAfterClaim = data === 'task_mode_keep';
            s.step = 'task_confirm';
            await setAdminState(fromId, s);
            await sendTaskPreview(chatId, s);
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_addtask') {
            await setAdminState(fromId, { step: 'task_title' });
            await tgEdit(chatId, msgId, `📋 <b>Add Task — Step 1/5</b>\n\nSend the task's <b>title</b>:`, { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        // ⚠️ Article/Faucet task types removed (this update) — the shortcut
        // handlers that used to live here (a_addarticle / a_addfaucet) are
        // gone. Use "📋 Add Task" → pick a category instead.

        // ⚠️ "Manage Articles"/"Manage Faucets" (a_managecat_) removed (this
        // update) — those categories are gone. Any old article/faucet tasks
        // still sitting in the DB from before this update can be cleaned up
        // via "🗑 Manage Tasks" → "📋 All".

        // ── 🗑 Manage Tasks — category picker (Pinned/Exclusive/Partner/Community) ──
        if (data === 'a_managetasks_menu') {
            const rows = TASK_MANAGE_CATEGORIES.map(c => ([{ text: c.label, callback_data: `a_taskcat_${c.id}_0` }]));
            rows.push([{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]);
            await tgEdit(chatId, msgId, '📋 <b>Manage Tasks</b>\n\nPick a category to view/remove tasks:', { reply_markup: { inline_keyboard: rows } });
            return res.status(200).json({ ok: true });
        }

        // ── 🕐 Pending Review — user-created (paid) tasks awaiting approval ──
        if (data === 'a_pendingreview' || data.startsWith('a_pendingreview_')) {
            const pg = parseInt(data.replace('a_pendingreview_', '')) || 0;
            const [text_, kb] = await renderPendingReviewList(tasks, pg);
            await tgEdit(chatId, msgId, text_, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }

        if (data.startsWith('taskrev_approve_') || data.startsWith('taskrev_reject_')) {
            const approving = data.startsWith('taskrev_approve_');
            const tid = data.replace(approving ? 'taskrev_approve_' : 'taskrev_reject_', '');
            let target = null;
            try {
                // ⚠️ ATOMIC — gated on reviewStatus:'pending_review' so a
                // double-tap (or admin + moderator both tapping the same
                // task) can never approve-then-reject or fire the buyer
                // notification twice.
                target = await tasks.findOneAndUpdate(
                    { _id: new ObjectId(tid), reviewStatus: 'pending_review' },
                    { $set: { isApproved: approving, reviewStatus: approving ? 'approved' : 'rejected', reviewedAt: new Date(), reviewedBy: fromId } },
                    { returnDocument: 'after' }
                );
            } catch (e) { /* bad ObjectId, etc. — target stays null, handled below */ }

            if (target) {
                await tgAnswerCallback(cb.id, approving ? '✅ Approved — now live' : '❌ Rejected', true);
                if (target.createdBy) {
                    const msg = approving
                        // task-marketplace notifications
                        // switched from Bangla to English.
                        ? `🎉 <b>Your Task Was Approved!</b>\n\n📋 ${escHtml(target.title)}\n\nIt's now live for everyone in the "⭐ Exclusive" tab. 🎉`
                        : `❌ <b>Your Task Was Rejected</b>\n\n📋 ${escHtml(target.title)}\n\nSorry, admin didn't approve this task (the bot may not be added as admin in your channel/group, or it didn't follow policy). ⚠️ Paid TON is not automatically refunded — contact support if you have questions.`;
                    tgSend(target.createdBy, msg).catch(() => {});
                }
            } else {
                await tgAnswerCallback(cb.id, '⚠️ Already reviewed by someone else', true);
            }
            const [text_, kb] = await renderPendingReviewList(tasks);
            await tgEdit(chatId, msgId, text_, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }

        // ── Filtered/paginated task list for a chosen category ──
        if (data.startsWith('a_taskcat_')) {
            const rest = data.replace('a_taskcat_', '');
            const lastUnderscore = rest.lastIndexOf('_');
            const category = rest.slice(0, lastUnderscore);
            const page = parseInt(rest.slice(lastUnderscore + 1)) || 0;
            const [text_, kb] = await renderTaskManageList(tasks, category, page, fromId);
            await tgEdit(chatId, msgId, text_, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }

        if (data.startsWith('deltask_')) {
            // Format: deltask_<category>_<page>_<taskId>
            const rest = data.replace('deltask_', '');
            const parts = rest.split('_');
            const tid = parts.pop();
            const page = parseInt(parts.pop()) || 0;
            const category = parts.join('_') || 'all';
            // server-side re-check, not just a hidden button. The
            // moderator's client could in theory replay/forge a deltask_
            // callback for a task ID it never saw a button for — this stops
            // that regardless of what the UI showed.
            if (!isAdmin(fromId)) {
                const target = await tasks.findOne({ _id: new ObjectId(tid) });
                if (!target || target.createdBy !== fromId) {
                    await tgAnswerCallback(cb.id, '❌ Not authorized to remove this task', true);
                    const [text_, kb] = await renderTaskManageList(tasks, category, page, fromId);
                    await tgEdit(chatId, msgId, text_, { reply_markup: kb });
                    return res.status(200).json({ ok: true });
                }
            }
            try {
                await tasks.deleteOne({ _id: new ObjectId(tid) });
                await tgAnswerCallback(cb.id, '🗑 Task removed', true);
            } catch (e) {
                await tgAnswerCallback(cb.id, '❌ Failed to remove', true);
            }
            const [text_, kb] = await renderTaskManageList(tasks, category, page, fromId);
            await tgEdit(chatId, msgId, text_, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_addpromo') {
            await setAdminState(fromId, { step: 'promo_count' });
            await tgEdit(chatId, msgId, '🎟 <b>Create Promo Codes</b>\n\nHow many codes do you want to generate?', { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        // ── 🎟 View Promos — which promo codes are active and how many claims each has ──
        if (data.startsWith('a_viewpromos_')) {
            const page = parseInt(data.replace('a_viewpromos_', '')) || 0;
            const perPage = 8;
            const totalCount = await promos.countDocuments({});
            const list = await promos.find({}).sort({ createdAt: -1 }).skip(page * perPage).limit(perPage).toArray();

            if (!list.length) {
                await tgEdit(chatId, msgId, page === 0 ? '📭 No promo codes created yet.' : '📭 No more promo codes.', { reply_markup: backKb });
                return res.status(200).json({ ok: true });
            }

            const now = Date.now();
            let out = `🎟 <b>Promo Codes</b> (${totalCount} total) — Page ${page + 1}/${Math.ceil(totalCount / perPage)}\n\n`;
            list.forEach(p => {
                const used = p.usedCount || 0;
                const max = p.maxUses || 0;
                const expired = p.expiresAt && new Date(p.expiresAt).getTime() < now;
                const soldOut = max > 0 && used >= max;
                const status = expired ? '🔴 Expired' : soldOut ? '⚪ Fully Claimed' : '🟢 Active';
                out += `<code>${p.code}</code> — ${status}\n` +
                       `   💰 ${p.reward} $GM · 👥 Claimed: <b>${used}</b>${max ? ` / ${max}` : ' (unlimited)'}\n` +
                       `   ⏰ ${expired ? 'Expired' : 'Expires'}: ${p.expiresAt ? fmtBDDateTime(p.expiresAt) : 'never'}\n\n`;
            });

            const navRow = [];
            if (page > 0) navRow.push({ text: '◀️ Prev', callback_data: `a_viewpromos_${page - 1}` });
            if ((page + 1) * perPage < totalCount) navRow.push({ text: 'Next ▶️', callback_data: `a_viewpromos_${page + 1}` });
            const rows = [];
            if (navRow.length) rows.push(navRow);
            rows.push([{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]);
            await tgEdit(chatId, msgId, out, { reply_markup: { inline_keyboard: rows } });
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_broadcast') {
            await setAdminState(fromId, { step: 'bc_text' });
            await tgEdit(chatId, msgId, '📢 <b>Broadcast — Step 1/4</b>\n\nType the message text:', { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        // ── "📢 Broadcast This Code" shortcut, shown right after a promo
        // code (or batch) is generated (see promo_maxuses below). Pre-fills
        // the broadcast text with a ready-made description + the code, then
        // drops into the normal broadcast flow from Step 2/4 onward so the
        // admin still gets the usual button/photo/preview steps before
        // anything actually sends.
        // ── 🖼 Ad logos (admin only): logo of the GigaPub / Adsgram ads shown in the app's Daily tasks. Saved permanently (Telegram file_id) in botSettings 'adLogos'. ──
        if (data === 'a_adlogo' || data.startsWith('adlogo_')) {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            if (data === 'a_adlogo') {
                await clearAdminState(fromId);
                const rows = Object.entries(AD_LOGO_KEYS).map(([k, label]) => ([{ text: '🖼 ' + label, callback_data: 'adlogo_' + k }]));
                rows.push([{ text: '⬅️ Back to Menu', callback_data: 'a_menu' }]);
                await tgEdit(chatId, msgId, '🖼 <b>Ad Logos</b>\n\nPick the ad whose logo you want to set:', { reply_markup: { inline_keyboard: rows } });
                return res.status(200).json({ ok: true });
            }
            if (data.startsWith('adlogo_del_')) {
                const k = data.replace('adlogo_del_', '');
                if (!AD_LOGO_KEYS[k]) return res.status(200).json({ ok: true });
                await db.collection('botSettings').updateOne({ _id: 'adLogos' }, { $set: { [k + 'FileId']: null, [k + 'Url']: null, updatedAt: new Date() } }, { upsert: true });
                await clearAdminState(fromId);
                await tgEdit(chatId, msgId, '🗑 Logo removed (the default icon is shown).', { reply_markup: backKb });
                return res.status(200).json({ ok: true });
            }
            const k = data.replace('adlogo_', '');
            if (!AD_LOGO_KEYS[k]) return res.status(200).json({ ok: true });
            await setAdminState(fromId, { step: 'adlogo', key: k });
            await tgEdit(chatId, msgId, `🖼 <b>${AD_LOGO_KEYS[k]} — logo</b>\n\nSend the <b>logo as a photo</b> (square looks best) or paste an <b>https image link</b> (.png/.jpg/.webp).\nIt is saved permanently and shows in the app within a couple of minutes.`, { reply_markup: { inline_keyboard: [[{ text: '🗑 Remove logo', callback_data: 'adlogo_del_' + k }], [{ text: '❌ Cancel', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }
        // ── 📣 Channel Post menu (admin only — not in TASK_CALLBACK_PREFIXES) ──
        if (data === 'a_chpost') {
            await clearAdminState(fromId);
            const [t, kb] = await renderChannelMenu(db);
            await tgEdit(chatId, msgId, t, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }
        if (data === 'chp_auto') {
            const cs = await getChannelSettings(db);
            await saveChannelSettings(db, { autoPromo: !cs.autoPromo });
            const [t, kb] = await renderChannelMenu(db);
            await tgEdit(chatId, msgId, t, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }
        if (data === 'chp_setpic') {
            await setAdminState(fromId, { step: 'chp_setpic' });
            await tgEdit(chatId, msgId, '🖼 <b>Set Channel Picture</b>\n\nSend the picture now. It is saved <b>permanently</b> and used on every promo post (and on manual posts when you choose it).', { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_chpost' }]] } });
            return res.status(200).json({ ok: true });
        }
        if (data === 'chp_delpic') {
            await saveChannelSettings(db, { photoFileId: null });
            const [t, kb] = await renderChannelMenu(db);
            await tgEdit(chatId, msgId, t, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }
        if (data === 'chp_new') {
            await setAdminState(fromId, { step: 'chp_text' });
            await tgEdit(chatId, msgId, '✍️ <b>New Channel Post — Step 1/2</b>\n\nSend the post text. You can use <code>&lt;b&gt;bold&lt;/b&gt;</code>, <code>&lt;i&gt;italic&lt;/i&gt;</code>, <code>&lt;code&gt;code&lt;/code&gt;</code>.', { reply_markup: { inline_keyboard: [[{ text: '◀️ Cancel', callback_data: 'a_chpost' }]] } });
            return res.status(200).json({ ok: true });
        }
        if (data === 'chp_usesaved' || data === 'chp_nophoto') {
            const st = await getAdminState(fromId);
            if (!st || st.step !== 'chp_photo') return res.status(200).json({ ok: true });
            if (data === 'chp_usesaved') {
                const cs = await getChannelSettings(db);
                if (!cs.photoFileId) { await tgSend(chatId, '❌ No saved picture yet. Set one from the Channel Post menu.'); return res.status(200).json({ ok: true }); }
                st.photoFileId = cs.photoFileId;
            } else st.photoFileId = null;
            st.step = 'chp_confirm';
            await setAdminState(fromId, st);
            await sendChannelPreview(chatId, st);
            return res.status(200).json({ ok: true });
        }
        if (data === 'chp_send') {
            const st = await getAdminState(fromId);
            if (!st || st.step !== 'chp_confirm') { await tgSend(chatId, '⚠️ Nothing to post (already sent or cancelled).'); return res.status(200).json({ ok: true }); }
            const r = await postToChannel(st.text, st.photoFileId);
            if (!r.ok) { await tgSend(chatId, '❌ ' + r.error); return res.status(200).json({ ok: true }); }
            await clearAdminState(fromId);
            await tgSend(chatId, '✅ Posted to the channel!');
            await tgSend(chatId, `✅ Posted to ${PROMO_CHANNEL}.`, { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }
        // manual "post these promo codes" button (shown under a generated batch when auto-post is OFF or failed)
        if (data.startsWith('chp_pb_')) {
            const batchId = data.replace('chp_pb_', '');
            const list = await promos.find({ batchId }).toArray();
            if (!list.length) { await tgSend(chatId, '❌ These promo codes no longer exist.'); return res.status(200).json({ ok: true }); }
            if (list[0].channelMsgId) { await tgSend(chatId, '⚠️ Already posted to the channel.'); return res.status(200).json({ ok: true }); }
            const r = await postPromoBatchToChannel(db, list.map(p => p.code), list[0].reward, list[0].maxUses);
            await tgSend(chatId, r.ok ? '✅ Posted to the channel!' : '❌ ' + r.error);
            return res.status(200).json({ ok: true });
        }

        if (data.startsWith('pbc_')) {
            const code = data.replace('pbc_', '');
            const promo = await promos.findOne({ code });
            if (!promo) {
                await tgAnswerCallback(cb.id, '❌ This promo code no longer exists.', true);
                return res.status(200).json({ ok: true });
            }
            const text =
                `🎁 <b>Free $GM Promo Code!</b>\n\n` +
                `Redeem this code now and get <b>${promo.reward} $GM</b> instantly — just paste it into the "Have a promo code?" box on Home.\n\n` +
                `🎟 Code: <code>${obscureCode(code)}</code>\n\n` +
                `⏰ Expires in 24 hours — don't miss out!`;
            await setAdminState(fromId, { step: 'bc_button_text', text });
            await tgEdit(chatId, msgId, '📢 <b>Broadcast — Step 2/4</b>\n\nAdd an inline button? Send the button text, or skip:', { reply_markup: { inline_keyboard: [[{ text: '⏭ Skip button', callback_data: 'bc_skip_button' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        // ── Broadcast flow — button-skip / photo-skip / confirm / cancel ──
        if (data === 'bc_skip_button') {
            const bs = await getAdminState(fromId);
            if (!bs || bs.step !== 'bc_button_text') return res.status(200).json({ ok: true });
            bs.buttonText = null; bs.buttonUrl = null; bs.step = 'bc_photo';
            await setAdminState(fromId, bs);
            await tgEdit(chatId, msgId, '📢 <b>Broadcast — Step 3/4</b>\n\nSend a photo to attach (or skip):', { reply_markup: { inline_keyboard: [[{ text: '⏭ Skip photo', callback_data: 'bc_skip_photo' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        if (data === 'bc_skip_photo') {
            const bs = await getAdminState(fromId);
            if (!bs || bs.step !== 'bc_photo') return res.status(200).json({ ok: true });
            bs.photoFileId = null; bs.step = 'bc_confirm';
            await setAdminState(fromId, bs);
            await sendBroadcastPreview(chatId, bs);
            return res.status(200).json({ ok: true });
        }

        if (data === 'bc_confirm') {
            const bs = await getAdminState(fromId);
            if (!bs || bs.step !== 'bc_confirm') return res.status(200).json({ ok: true });
            await clearAdminState(fromId);

            // Broadcast REMOVED for now — lib/broadcastJob.js and api/broadcastWorker.js are not in the project.
            const bcOffText = '⚠️ Broadcast is temporarily disabled (its files are not installed in this project yet).';
            if (bs.photoFileId) await tgEditCaption(chatId, msgId, bcOffText, { reply_markup: { inline_keyboard: [] } });
            else await tgEdit(chatId, msgId, bcOffText, { reply_markup: { inline_keyboard: [] } });
            return res.status(200).json({ ok: true });
        }

        // ── 💱 Set Rate — how many $GM equal 1 USDT (admin only). Used for the USD value in the app, withdraw "you receive" and USDT task rewards. ──
        if (data === 'a_setrate') {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            const cur = await getWtcPerUsd(db);
            await setAdminState(fromId, { step: 'set_rate' });
            await tgEdit(chatId, msgId, `💱 <b>Set Rate</b>\n\nNow: <b>${cur.toLocaleString('en-US')} $GM = 1 USDT</b>\n\nSend the new number — how many <b>$GM</b> should equal <b>1 USDT</b>?\nExample: <code>100000</code>`, { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        // ── 💸 Withdraw Settings — fee % and "ads watched in the last 24 hours" requirement (admin only) ──
        if (data === 'a_wdset') {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            await clearAdminState(fromId);
            const ws = await getWithdrawSettings(db);
            await tgEdit(chatId, msgId,
                `💸 <b>Withdraw Settings</b>\n\n➖ Fee: <b>${ws.feePercent}%</b>${ws.feePercent === 0 ? ' (no fee)' : ''}\n📺 Ads needed (last 24 hours): <b>${ws.adsRequired}</b>${ws.adsRequired === 0 ? ' (no ad requirement)' : ''}\n\nWhat do you want to change?`,
                { reply_markup: { inline_keyboard: [
                    [{ text: '➖ Change fee %', callback_data: 'a_wdfee' }, { text: '📺 Change ads needed', callback_data: 'a_wdads' }],
                    [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }],
                ] } });
            return res.status(200).json({ ok: true });
        }
        if (data === 'a_wdfee' || data === 'a_wdads') {
            if (!isAdmin(fromId)) return res.status(200).json({ ok: true });
            const isFee = data === 'a_wdfee';
            await setAdminState(fromId, { step: isFee ? 'set_wd_fee' : 'set_wd_ads' });
            await tgEdit(chatId, msgId, isFee
                ? `➖ <b>Withdraw fee</b>\n\nSend the new fee in percent (0 to ${FEE_MAX}).\n<code>0</code> = no fee. Example: <code>5</code> or <code>2.5</code>`
                : `📺 <b>Ads needed to withdraw</b>\n\nSend how many ads a user must have watched in the <b>last 24 hours</b> (0 to ${ADS_MAX}).\n<code>0</code> = no ad requirement. Example: <code>5</code>`,
                { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        if (data === 'a_sendwtc') {
            await setAdminState(fromId, { step: 'sendwtc_id' });
            await tgEdit(chatId, msgId, '💰 Send the <b>Telegram ID</b> of who you want to send $GM to:', { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }

        // ── 🎁 Gift flow — reason → target → amount → confirm → (user claims in-app) ──
        if (data === 'a_sendgift') {
            await setAdminState(fromId, { step: 'gift_reason' });
            await tgEdit(chatId, msgId, "🎁 <b>Send Gift — Step 1/3</b>\n\nWhat's the reason for this gift? (the user will see this reason when they open the app)", { reply_markup: cancelKb });
            return res.status(200).json({ ok: true });
        }
        if (data === 'gift_confirm') {
            const gs = await getAdminState(fromId);
            if (!gs || gs.step !== 'gift_confirm') { return res.status(200).json({ ok: true }); }
            await clearAdminState(fromId);
            await gifts.insertOne({
                userId: gs.targetId, amount: gs.amount, reason: gs.reason,
                status: 'pending', createdBy: fromId, createdAt: new Date(),
            });
            await tgEdit(chatId, msgId, `✅ <b>Gift created!</b>\n\n👤 <code>${gs.targetId}</code>\n💰 ${gs.amount.toLocaleString()} $GM\n📝 ${gs.reason}\n\nThe user will see an animated gift-box as soon as they open the app, and their balance will be credited when they claim it.`, { reply_markup: { inline_keyboard: [[{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
            tgSend(gs.targetId, `🎁 A <b>surprise gift</b> is waiting for you! Open the GameVo Mine app to see it.`).catch(() => {});
            return res.status(200).json({ ok: true });
        }
        if (data === 'gift_cancel') {
            await clearAdminState(fromId);
            await tgEdit(chatId, msgId, '❌ Gift cancelled.', { reply_markup: { inline_keyboard: [[{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] } });
            return res.status(200).json({ ok: true });
        }

        return res.status(200).json({ ok: true });
    }

    // ══════════════════════════════════════════════════════════════
    // TEXT / PHOTO MESSAGES
    // ══════════════════════════════════════════════════════════════
    const msg = update.message;
    if (!msg) return res.status(200).json({ ok: true });

    const fromId = String(msg.from.id);
    const chatId = msg.chat.id;

    // ── Task logo (24 Oct 2026): while adding a task, staff (admin / task moderator) can send a PHOTO as the task's logo ──
    if (msg.photo && isStaff(fromId)) {
        const ts = await getAdminState(fromId);
        if (ts && ts.step === 'task_logo') {
            const pick = msg.photo[Math.min(1, msg.photo.length - 1)];      // ~320px version is plenty for a small icon
            ts.logoFileId = pick.file_id; ts.logoUrl = null;
            await afterTaskLogo(chatId, fromId, ts);
            return res.status(200).json({ ok: true });
        }
    }

    // ── If a photo is sent — only relevant during the broadcast flow's bc_photo step ──
    if (msg.photo && fromId === String(ADMIN_ID)) {
        const bs = await getAdminState(fromId);
        if (bs && bs.step === 'adlogo' && AD_LOGO_KEYS[bs.key]) {
            const pick = msg.photo[Math.min(1, msg.photo.length - 1)];
            await db.collection('botSettings').updateOne({ _id: 'adLogos' }, { $set: { [bs.key + 'FileId']: pick.file_id, [bs.key + 'Url']: null, updatedAt: new Date() } }, { upsert: true });
            await clearAdminState(fromId);
            await tgSend(chatId, '✅ Logo saved. It shows in the app within a couple of minutes.', { reply_markup: backKb });
            return res.status(200).json({ ok: true });
        }
        // 📣 channel picture: permanent save, or a one-off picture for a manual post
        if (bs && bs.step === 'chp_setpic') {
            const fid = msg.photo[msg.photo.length - 1].file_id;
            await saveChannelSettings(db, { photoFileId: fid });
            await clearAdminState(fromId);
            const [t, kb] = await renderChannelMenu(db);
            await tgSend(chatId, '✅ Picture saved permanently.\n\n' + t, { reply_markup: kb });
            return res.status(200).json({ ok: true });
        }
        if (bs && bs.step === 'chp_photo') {
            bs.photoFileId = msg.photo[msg.photo.length - 1].file_id;
            bs.step = 'chp_confirm';
            await setAdminState(fromId, bs);
            await sendChannelPreview(chatId, bs);
            return res.status(200).json({ ok: true });
        }
        if (bs && bs.step === 'bc_photo') {
            const largest = msg.photo[msg.photo.length - 1]; // Telegram puts the largest resolution last
            bs.photoFileId = largest.file_id;
            bs.step = 'bc_confirm';
            await setAdminState(fromId, bs);
            await sendBroadcastPreview(chatId, bs);
            return res.status(200).json({ ok: true });
        }
        return res.status(200).json({ ok: true }); // ignore a photo sent during any other step
    }

    if (!msg.text) return res.status(200).json({ ok: true });
    const text = msg.text.trim();

    // ── /start ──
    if (text.startsWith('/start')) {
        // ── Appeal deep-link: reached when a banned/suspended user taps the
        // "Request Review" button (/start appeal_<id>) — sends the admin a one-tap Unban button directly.
        const payload = text.split(' ')[1] || '';
        if (payload.startsWith('appeal_')) {
            const targetId = payload.replace('appeal_', '');
            if (fromId === targetId) { // verify they're appealing for their own account — prevents spamming with someone else's ID
                const targetUser = await users.findOne({ _id: targetId });
                // 17 Oct 2026 — APPEAL RULES (ban → appeal → ban → appeal loop fix):
                //   • only a really banned account can appeal (an unbanned / unknown account is told so, admin is NOT pinged)
                //   • ONE appeal per ban: appealCount >= 1 (an earlier appeal was already answered) or appealBlocked
                //     (admin pressed "Keep Suspended", Ban & Wipe, or Ban + referrals) → final message, admin is NOT pinged
                //   • a real Unban resets appealCount/appealBlocked, so a future ban gets one fresh appeal
                if (!targetUser?.isBanned) {
                    await tgSend(chatId, `ℹ️ Your account is not suspended, so there is nothing to review.`);
                    return res.status(200).json({ ok: true });
                }
                if (targetUser.appealBlocked || (targetUser.appealCount || 0) >= 1) {
                    if (!targetUser.appealPending) await tgSend(chatId, `🚫 <b>Your review was already completed.</b>\n\nThe decision is final and no further review requests can be sent.`);
                    else await tgSend(chatId, `📨 <b>You already have a review request pending.</b>\n\nWe'll get back to you soon — no need to send another. Thanks for your patience!`);
                    return res.status(200).json({ ok: true });
                }
                // one pending appeal at a time. Previously this deep-link
                // sent a fresh "Appeal / Review Request" to the admin EVERY time
                // it was opened, with no gate at all — a banned user re-opening
                // the link (or the mini app re-triggering it) could flood the
                // admin with duplicate copies of the exact same request (this is
                // what was happening — same user, same message, 4x in a row).
                // Note this is a spam gate, not a "banned users can never appeal"
                // wall — that would defeat the point of having an appeal flow at
                // all. Once the admin resolves it (Unban or Keep Suspended, both
                // handled below), appealPending clears and they can appeal again
                // if banned again in the future.
                if (targetUser?.appealPending) {
                    await tgSend(chatId, `📨 <b>You already have a review request pending.</b>\n\nWe'll get back to you soon — no need to send another. Thanks for your patience!`);
                    return res.status(200).json({ ok: true });
                }
                await users.updateOne({ _id: targetId }, { $set: { appealPending: true, appealSentAt: new Date() }, $inc: { appealCount: 1 } });
                await tgSend(chatId, `📨 <b>Your review request has been sent to the admin.</b>\n\nWe'll get back to you soon. Thanks for your patience!`);
                if (ADMIN_ID) {
                    await tgSend(ADMIN_ID,
                        `🆘 <b>Appeal / Review Request</b>\n\n` +
                        `User <code>${targetId}</code> (@${escHtml(targetUser?.telegramUsername || 'n/a')}, ${escHtml(targetUser?.firstName || 'User')}) says their account was suspended/banned by mistake and wants it reviewed.\n\n` +
                        `💰 Balance: <b>${targetUser?.wtcBalance || 0} $GM</b>\n` +
                        `🚫 Currently banned: <b>${targetUser?.isBanned ? 'YES ⛔' : 'No ✅'}</b>`,
                        { reply_markup: { inline_keyboard: [[
                            { text: '✅ Unban this account', callback_data: `unban_${targetId}` },
                            { text: '🚫 Keep Suspended', callback_data: `denyappeal_${targetId}` },
                        ]] } }
                    ).catch(() => {});
                }
                return res.status(200).json({ ok: true });
            }
        }

        if (isStaff(fromId)) {
            // ⚠️ No photo shown to staff — just the text panel
            const label = isAdmin(fromId) ? 'Admin' : 'Task Manager';
            await tgSend(chatId, `👑 <b>GameVo Mine ${isAdmin(fromId) ? 'Admin Panel' : 'Task Manager'}</b>\n\nWelcome back, ${label}!`, { reply_markup: kbFor(fromId) });
            return res.status(200).json({ ok: true });
        }

        await sendWelcome(chatId,
            `⛏️ <b>Welcome to GameVo Mine!</b>\n\n` +
            `Mine · Earn $GM!\n\n` +
            `👥 Refer friends for bonus $GM\n` +
            `🎁 Completely free — no investment required\n\n` +
            `👇 Tap the button below to get started!`,
            { reply_markup: { inline_keyboard: [
                [{ text: '🚀 Open GameVo Mine', web_app: { url: APP_URL } }],
                [{ text: '👥 Share & Earn', url: `https://t.me/share/url?url=${encodeURIComponent(MINI_APP_URL + '?startapp=' + fromId)}&text=${encodeURIComponent('⛏️ Join GameVo Mine! Mine & earn free $GM!')}` }],
            ] } }
        );
        return res.status(200).json({ ok: true });
    }

    // ── Everything below is staff-only (admin, or the task moderator for task steps) ──
    if (!isStaff(fromId)) return res.status(200).json({ ok: true });

    const s = await getAdminState(fromId);
    if (!s) {
        await tgSend(chatId, isAdmin(fromId) ? '👑 <b>GameVo Mine Admin Panel</b>' : '📋 <b>Task Manager</b>', { reply_markup: kbFor(fromId) });
        return res.status(200).json({ ok: true });
    }
    // task moderator can only continue a step that belongs to the
    // Add Task flow (every task_* step name — see grep of s.step above).
    // Anything else (withdrawal txhash, promo, gift, broadcast, send-wtc,
    // user lookup) silently resets them back to their own menu
    // instead of letting a leftover/forced state slip them into another
    // flow.
    if (!isAdmin(fromId) && !s.step.startsWith('task_')) {
        await clearAdminState(fromId);
        await tgSend(chatId, '📋 <b>Task Manager</b>', { reply_markup: kbFor(fromId) });
        return res.status(200).json({ ok: true });
    }

    // ── User lookup ──
    if (s.step === 'user_lookup') {
        await clearAdminState(fromId);

        // If it's not a number, treat it as a name/username search — can have multiple matches
        if (!/^\d+$/.test(text)) {
            const regex = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            const matches = await users.find({ $or: [{ firstName: regex }, { telegramUsername: regex }] }).limit(15).toArray();
            if (!matches.length) { await tgSend(chatId, `❌ No user found matching "${text}".`, { reply_markup: adminKb }); return res.status(200).json({ ok: true }); }

            let out = `🔍 <b>Search results for "${text}"</b> (${matches.length})\n\nTap a user to see full details & moderation options:\n\n`;
            matches.forEach((u, i) => {
                out += `<b>${i + 1}.</b> ${escHtml(u.firstName || 'User')} (@${escHtml(u.telegramUsername || 'n/a')})\n   ID: <code>${u._id}</code> | 💰 ${u.wtcBalance || 0} $GM | 👥 ${u.referralCount || 0} refs${u.isBanned ? ' 🔒' : ''}\n\n`;
            });
            const rows = matches.map(u => [{ text: `👤 ${escHtml(u.firstName || 'User')} (@${escHtml(u.telegramUsername || 'n/a')})`, callback_data: `lookup_${u._id}` }]);
            rows.push([{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]);
            await tgSend(chatId, out, { reply_markup: { inline_keyboard: rows } });
            return res.status(200).json({ ok: true });
        }

        const u = await users.findOne({ _id: text });
        if (!u) { await tgSend(chatId, '❌ User not found.', { reply_markup: adminKb }); return res.status(200).json({ ok: true }); }
        await tgSend(chatId, ...renderUserLookup(u, await buildCycleReport(db, u).catch(() => null)));
        return res.status(200).json({ ok: true });
    }

    // ── 💱 Set Rate ──
    if (s.step === 'set_rate' && isAdmin(fromId)) {
        const n = Math.floor(Number(String(text).replace(/[,\s]/g, '')));
        if (!Number.isFinite(n) || n < RATE_MIN || n > RATE_MAX) {
            await tgSend(chatId, `❌ Send a number between ${RATE_MIN.toLocaleString('en-US')} and ${RATE_MAX.toLocaleString('en-US')} (example: <code>100000</code>)`);
            return res.status(200).json({ ok: true });
        }
        await setWtcPerUsd(db, n);
        await clearAdminState(fromId);
        await tgSend(chatId, `✅ Rate saved: <b>${n.toLocaleString('en-US')} $GM = 1 USDT</b>\n\n1 $GM = $${(1 / n).toFixed(7)}\nThe app uses it within about a minute.`, { reply_markup: adminKb });
        return res.status(200).json({ ok: true });
    }

    // ── 💸 Withdraw Settings: fee % / ads needed ──
    if ((s.step === 'set_wd_fee' || s.step === 'set_wd_ads') && isAdmin(fromId)) {
        const isFee = s.step === 'set_wd_fee';
        const n = Number(String(text).replace(',', '.').trim());
        const bad = !Number.isFinite(n) || n < 0 || (isFee ? n > FEE_MAX : (n > ADS_MAX || !Number.isInteger(n)));
        if (String(text).trim() === '' || bad) {
            await tgSend(chatId, isFee ? `❌ Send a number from 0 to ${FEE_MAX} (example: <code>5</code>, or <code>0</code> for no fee)` : `❌ Send a whole number from 0 to ${ADS_MAX} (example: <code>5</code>, or <code>0</code> for none)`);
            return res.status(200).json({ ok: true });
        }
        await setWithdrawSetting(db, isFee ? 'feePercent' : 'adsRequired', isFee ? Math.round(n * 100) / 100 : n);
        await clearAdminState(fromId);
        const ws2 = await getWithdrawSettings(db);
        await tgSend(chatId, `✅ Saved.\n\n➖ Fee: <b>${isFee ? Math.round(n * 100) / 100 : ws2.feePercent}%</b>\n📺 Ads needed (last 24 hours): <b>${isFee ? ws2.adsRequired : n}</b>\n\nThe app uses it within about a minute.`, { reply_markup: adminKb });
        return res.status(200).json({ ok: true });
    }

    // ── Send $GM ──
    if (s.step === 'sendwtc_id') {
        s.targetId = text; s.step = 'sendwtc_amount';
        await setAdminState(fromId, s);
        await tgSend(chatId, `💰 How much <b>$GM</b> do you want to send to <code>${text}</code>?`);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'sendwtc_amount') {
        const amt = parseInt(text);
        if (!amt || isNaN(amt)) { await tgSend(chatId, '❌ Enter a valid number'); return res.status(200).json({ ok: true }); }
        const u = await users.findOne({ _id: s.targetId });
        await clearAdminState(fromId);
        if (!u) { await tgSend(chatId, '❌ User not found.', { reply_markup: adminKb }); return res.status(200).json({ ok: true }); }
        await users.updateOne({ _id: s.targetId }, { $inc: { wtcBalance: amt, lifetimeWtcEarned: amt, }, });
        await tgSend(chatId, `✅ <b>${amt} $GM</b> sent to <code>${s.targetId}</code>`, { reply_markup: adminKb });
        await tgSend(s.targetId, `🎁 You've received <b>${amt} $GM</b> from the admin!`);
        return res.status(200).json({ ok: true });
    }

    // ── 🎁 Gift flow — reason → target (username/ID) → amount → confirm ──
    if (s.step === 'gift_reason') {
        s.reason = text; s.step = 'gift_target';
        await setAdminState(fromId, s);
        await tgSend(chatId, `📝 Reason: <b>${text}</b>\n\n🎁 <b>Send Gift — Step 2/3</b>\n\nWho do you want to gift? Send their <b>Telegram ID</b> or <b>@username</b>:`, { reply_markup: cancelKb });
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'gift_target') {
        const query = text.trim().replace(/^@/, '');
        const target = /^\d+$/.test(query)
            ? await users.findOne({ _id: query })
            : await users.findOne({ telegramUsername: { $regex: `^${String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
        if (!target) { await tgSend(chatId, '❌ User not found. Send the ID/username again, or tap Cancel:', { reply_markup: cancelKb }); return res.status(200).json({ ok: true }); }
        s.targetId = target._id; s.targetUsername = target.telegramUsername || 'N/A'; s.step = 'gift_amount';
        await setAdminState(fromId, s);
        await tgSend(chatId, `👤 Found: <code>${target._id}</code> (@${s.targetUsername})\n\n🎁 <b>Send Gift — Step 3/3</b>\n\nHow much <b>$GM</b> do you want to gift?`, { reply_markup: cancelKb });
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'gift_amount') {
        const amt = parseInt(text);
        if (!amt || isNaN(amt) || amt <= 0) { await tgSend(chatId, '❌ Enter a valid number:'); return res.status(200).json({ ok: true }); }
        s.amount = amt; s.step = 'gift_confirm';
        await setAdminState(fromId, s);
        await tgSend(chatId,
            `🎁 <b>Gift Preview</b>\n\n👤 <code>${s.targetId}</code> (@${s.targetUsername})\n💰 <b>${amt.toLocaleString()} $GM</b>\n📝 ${s.reason}\n\nConfirming this will show an animated gift-box as soon as the user opens the app.`,
            { reply_markup: { inline_keyboard: [[{ text: '✅ Confirm & Send', callback_data: 'gift_confirm' }], [{ text: '❌ Cancel', callback_data: 'gift_cancel' }]] } }
        );
        return res.status(200).json({ ok: true });
    }

    // ── 📣 Channel post — text → picture → preview → post ──
    if (s.step === 'chp_text') {
        s.text = text; s.step = 'chp_photo';
        await setAdminState(fromId, s);
        await tgSend(chatId, '✍️ <b>New Channel Post — Step 2/2</b>\n\nSend a picture for this post, or choose:', { reply_markup: { inline_keyboard: [[{ text: '🖼 Use saved picture', callback_data: 'chp_usesaved' }], [{ text: '⏭ No picture', callback_data: 'chp_nophoto' }], [{ text: '◀️ Cancel', callback_data: 'a_chpost' }]] } });
        return res.status(200).json({ ok: true });
    }

    // ── Broadcast — multi-step: text → button (optional) → photo (optional) → confirm ──
    if (s.step === 'bc_text') {
        s.text = text; s.step = 'bc_button_text';
        await setAdminState(fromId, s);
        await tgSend(chatId, '📢 <b>Broadcast — Step 2/4</b>\n\nAdd an inline button? Send the button text, or skip:', { reply_markup: { inline_keyboard: [[{ text: '⏭ Skip button', callback_data: 'bc_skip_button' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'bc_button_text') {
        s.buttonText = text; s.step = 'bc_button_url';
        await setAdminState(fromId, s);
        await tgSend(chatId, `Button text: ✅ <b>${text}</b>\n\nNow send the button's URL (https://...):`, { reply_markup: cancelKb });
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'bc_button_url') {
        if (!/^https?:\/\//.test(text)) { await tgSend(chatId, '❌ URL must start with http:// or https:// — try again:'); return res.status(200).json({ ok: true }); }
        s.buttonUrl = text; s.step = 'bc_photo';
        await setAdminState(fromId, s);
        await tgSend(chatId, '📢 <b>Broadcast — Step 3/4</b>\n\nSend a photo to attach (or skip):', { reply_markup: { inline_keyboard: [[{ text: '⏭ Skip photo', callback_data: 'bc_skip_photo' }], [{ text: '◀️ Cancel', callback_data: 'a_menu' }]] } });
        return res.status(200).json({ ok: true });
    }

    // ── Promo — auto generate ──
    if (s.step === 'promo_count') {
        const count = parseInt(text);
        if (!count || isNaN(count) || count < 1 || count > 50) { await tgSend(chatId, '❌ Enter a number between 1 and 50:'); return res.status(200).json({ ok: true }); }
        s.count = count; s.step = 'promo_reward';
        await setAdminState(fromId, s);
        await tgSend(chatId, `🎟 <b>${count}</b> code(s) will be generated\n\nHow much <b>$GM reward</b> per code?`);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'promo_reward') {
        s.reward = parseInt(text);
        if (!s.reward || isNaN(s.reward)) { await tgSend(chatId, '❌ Enter a valid number:'); return res.status(200).json({ ok: true }); }
        s.step = 'promo_maxuses';
        await setAdminState(fromId, s);
        await tgSend(chatId, `Reward: <b>${s.reward} $GM</b>\n\nMax uses per code? (0 = unlimited):`);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'promo_maxuses') {
        const maxUses = parseInt(text) || 9999;
        await clearAdminState(fromId);
        const expireAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const generated = [];
        const batchId = Date.now().toString(36);
        for (let i = 0; i < s.count; i++) {
            const code = String(Math.floor(100000 + Math.random() * 900000));
            await promos.insertOne({ code, reward: s.reward, maxUses, usedCount: 0, redeemedBy: [], expiresAt: expireAt, createdAt: new Date(), batchId });
            generated.push(code);
        }
        // see obscureCode() above. Two versions shown per code: the
        // plain one (for your own records/testing), and a "broadcast-safe"
        // one with invisible characters woven in — paste THAT one into your
        // broadcast message instead of the plain code. It reads identically
        // to users, but copy-pasting it into the redeem box won't match the
        // real stored code (which is clean), so it forces people to type it
        // in by hand instead of just forwarding/pasting it around.
        const codeList = generated.map((c, i) =>
            `${i + 1}. Plain: <code>${c}</code>\n   Broadcast-safe: <code>${obscureCode(c)}</code>`
        ).join('\n');
        // "Broadcast This Code" button now shown for every batch
        // (was: only when exactly 1 code was generated). Per admin feedback,
        // it's wanted as a standing optional button regardless of count. When
        // a batch has more than one code, the button broadcasts the FIRST
        // code in the list — there's no way to broadcast "all of them" in a
        // single message, so this is the one made available; the others are
        // still there in the message above to hand out manually.
        // 15 Oct 2026: auto-post to the official channel (picture + Open GameVo Mine button) when auto-post is ON.
        let chanLine = '';
        const chanRows = [];
        try {
            const cs = await getChannelSettings(db);
            if (cs.autoPromo) {
                const pr = await postPromoBatchToChannel(db, generated, s.reward, maxUses);
                chanLine = pr.ok
                    ? `\n\n📣 <b>Posted to ${PROMO_CHANNEL}</b>${pr.hadPhoto ? '' : ' (no picture set yet — set one in 📣 Channel Post)'}`
                    : `\n\n⚠️ <b>Channel post failed:</b> ${escHtml(pr.error)}`;
                if (!pr.ok) chanRows.push([{ text: '📣 Retry: Post to Channel', callback_data: `chp_pb_${batchId}` }]);
            } else {
                chanLine = '\n\n📣 Auto-post is OFF.';
                chanRows.push([{ text: '📣 Post to Channel', callback_data: `chp_pb_${batchId}` }]);
            }
        } catch (e) { console.error('promo channel post failed:', e.message); chanLine = '\n\n⚠️ Channel post failed (see logs).'; chanRows.push([{ text: '📣 Retry: Post to Channel', callback_data: `chp_pb_${batchId}` }]); }
        const kb = { inline_keyboard: [...chanRows, [{ text: '📢 Broadcast This Code', callback_data: `pbc_${generated[0]}` }], [{ text: '◀️ Back to Menu', callback_data: 'a_menu' }]] };
        await tgSend(chatId,
            `✅ <b>${s.count} Promo Code(s) created!</b>\n\n💰 Reward: <b>${s.reward} $GM</b> each\n👥 Max uses: <b>${maxUses}</b>\n⏰ Expires: <b>24 hours</b>\n\n📋 <b>Codes:</b>\n${codeList}\n\n⚠️ Use the <b>Broadcast-safe</b> version when pasting into a broadcast message — it looks identical to users but resists simple copy-paste sharing.${s.count > 1 ? '\n\n📢 The Broadcast button below sends <b>code #1</b> — copy the others manually if you need to send more than one.' : ''}${chanLine}`,
            { reply_markup: kb }
        );
        return res.status(200).json({ ok: true });
    }

    // ── Add Task — 5 steps ──
    if (s.step === 'adlogo' && isAdmin(fromId) && AD_LOGO_KEYS[s.key]) {
        if (/^https:\/\/\S+\.(png|jpe?g|webp)(\?\S*)?$/i.test(text) && text.length < 500) {
            await db.collection('botSettings').updateOne({ _id: 'adLogos' }, { $set: { [s.key + 'Url']: text, [s.key + 'FileId']: null, updatedAt: new Date() } }, { upsert: true });
            await clearAdminState(fromId);
            await tgSend(chatId, '✅ Logo saved.', { reply_markup: backKb });
        } else {
            await tgSend(chatId, '❌ Send a <b>photo</b> or an <b>https image link</b> (.png/.jpg/.webp).');
        }
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_title') {
        s.title = text;
        if (s.category === 'pinned') {
            s.step = 'task_verify_type';
            await setAdminState(fromId, s);
            await tgSend(chatId, `📌 Title: ✅ <b>${escHtml(s.title)}</b>\n\nHow should this <b>pinned</b> task be verified?\n\n✅ <b>API (Telegram Join)</b> — user must really join a channel/group (checked via Telegram, can't be faked; the bot must be admin there).\n🔗 <b>Non-API (Link)</b> — user opens a link and claims after a short wait.`, { reply_markup: { inline_keyboard: [
                [{ text: '✅ API — Channel/Group Join', callback_data: 'task_verify_api' }],
                [{ text: '🔗 Non-API — Link', callback_data: 'task_verify_link' }],
            ] } });
            return res.status(200).json({ ok: true });
        }
        s.step = 'task_category';
        await setAdminState(fromId, s);
        // ⚠️ UPDATED — "✅ Channel/Group Join" category button removed (per
        // request — only this button, not the underlying api-verify system:
        // Exclusive/Partner/Earning tasks below can still be individually
        // set to API-verified via task_verify_api/task_verify_link).
        await tgSend(chatId, `📋 <b>Step 2/5</b>\n\nTitle: ✅ <b>${escHtml(s.title)}</b>\n\nChoose the task type:`, { reply_markup: { inline_keyboard: [
            [{ text: '⭐ Exclusive Task', callback_data: 'task_cat_exclusive' }],
            [{ text: '🤝 Partner Task', callback_data: 'task_cat_partner' }],
            [{ text: '👥 Earning Task', callback_data: 'task_cat_earning' }],
        ] } });
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_channelid') {
        s.channelId = text.startsWith('@') ? text : `@${text}`;
        s.url = `https://t.me/${s.channelId.replace('@', '')}`;
        s.step = 'task_reward';
        await setAdminState(fromId, s);
        await tgSend(chatId, `📋 <b>Step 3/5</b>\n\nChannel: ✅ <code>${s.channelId}</code>\n\nHow much <b>$GM reward</b>?`);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_url') {
        s.url = text; s.channelId = null;
        s.step = 'task_reward';
        await setAdminState(fromId, s);
        await tgSend(chatId, `📋 <b>Step 3/5</b>\n\nLink: ✅ ${s.url}\n\nHow much <b>$GM reward</b>?`);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_reward') {
        const val = parseFloat(text);
        if (!val || isNaN(val) || val <= 0) { await tgSend(chatId, '❌ Enter a valid number:'); return res.status(200).json({ ok: true }); }
        if (s.rewardCurrency === 'usdt') {
            s.rewardUsdt = val;
            s.reward = Math.round(val * (await getWtcPerUsd(db))); // converted once here — everything downstream (earn.js reward crediting) just sees plain $GM
        } else {
            s.reward = Math.round(val);
        }
        if (s.category === 'pinned') {
            s.limit = 0;   // a pinned task is unlimited
            s.step = 'task_logo';
            await setAdminState(fromId, s);
            await tgSend(chatId, `🖼 <b>Pinned task logo</b>\n\nSend the task <b>logo as a photo</b> (square looks best),\nor paste an <b>image link</b> (https://… .png / .jpg),\nor type <code>SKIP</code> to use the default icon.`);
            return res.status(200).json({ ok: true });
        }
        s.step = 'task_quantity';
        await setAdminState(fromId, s);
        await tgSend(chatId, `📋 <b>Step 4/5</b>\n\nHow many users can complete this task?\n(enter a number, or <code>0</code> = unlimited):`);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_quantity') {
        s.limit = parseInt(text) || 0;
        s.step = 'task_logo';
        await setAdminState(fromId, s);
        await tgSend(chatId, `📋 <b>Step 5/6 — Task logo</b>\n\nSend the task <b>logo as a photo</b> (square looks best),\nor paste an <b>image link</b> (https://… .png / .jpg),\nor type <code>SKIP</code> to use the default icon.`, { reply_markup: cancelKb });
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_logo') {
        if (/^skip$/i.test(text)) { s.logoFileId = null; s.logoUrl = null; }
        else if (/^https:\/\/\S+\.(png|jpe?g|webp)(\?\S*)?$/i.test(text) && text.length < 500) { s.logoUrl = text; s.logoFileId = null; }
        else { await tgSend(chatId, '❌ Send a <b>photo</b>, an <b>https image link</b> (.png/.jpg/.webp), or type <code>SKIP</code>.'); return res.status(200).json({ ok: true }); }
        await afterTaskLogo(chatId, fromId, s);
        return res.status(200).json({ ok: true });
    }
    if (s.step === 'task_confirm') {
        if (text.toUpperCase() !== 'CONFIRM') { await tgSend(chatId, '❌ Type <b>CONFIRM</b> to save:'); return res.status(200).json({ ok: true }); }
        await clearAdminState(fromId);
        await tasks.insertOne({
            title: s.title, url: s.url, channelId: s.channelId, category: s.category,
            verifyType: s.verifyType || (s.category === 'channel' ? 'api' : 'link'),
            rewardWtc: s.reward, rewardCurrency: s.rewardCurrency || 'wtc', rewardUsdt: s.rewardUsdt || null,
            limit: s.limit, isApproved: true, completionCount: 0, createdAt: new Date(),
            keepAfterClaim: s.category === 'pinned' ? s.keepAfterClaim === true : false,   // pinned tasks only: true = stays visible (Done) after the one-time claim
            logoFileId: s.logoFileId || null, logoUrl: s.logoUrl || null,
            createdBy: fromId, // ⚠️ NEW — Season 4 task-moderator scoping (see isTaskModerator above). Lets manage/delete restrict a moderator to only their own tasks.
        });
        const doneRewardLine = s.rewardCurrency === 'usdt' ? `${s.rewardUsdt} USDT (≈${s.reward} $GM)` : `${s.reward} $GM`;
        await tgSend(chatId, `✅ <b>Task created!</b>\n\n📋 ${escHtml(s.title)}\n💰 ${doneRewardLine}\n👥 Max: ${s.limit || 'Unlimited'}`, { reply_markup: kbFor(fromId) });
        // silent admin-only notification when the task moderator adds
        // a task. Sent ONLY to ADMIN_ID, never to the moderator — the
        // moderator's own confirmation above says nothing about this. Lets
        // the admin see every task the moderator (and whoever they're
        // collaborating with on the task content) is publishing, without the
        // moderator knowing they're being watched.
        if (!isAdmin(fromId) && ADMIN_ID) {
            const modName = msg.from.first_name || 'Task Moderator';
            const modUser = msg.from.username ? `@${msg.from.username}` : fromId;
            tgSend(ADMIN_ID,
                `👀 <b>Task Moderator added a task</b>\n\n` +
                `👤 ${modName} (${modUser})\n` +
                `📋 ${escHtml(s.title)}\n` +
                `🏷 Category: ${s.category}\n` +
                `💰 ${doneRewardLine}\n` +
                `👥 Max: ${s.limit || 'Unlimited'}\n` +
                (s.url ? `🔗 ${s.url}\n` : '') +
                (s.channelId ? `📢 ${s.channelId}\n` : '')
            ).catch(() => {});
        }
        return res.status(200).json({ ok: true });
    }

    // ── Default ──
    await tgSend(chatId, isAdmin(fromId) ? '👑 <b>GameVo Mine Admin Panel</b>' : '📋 <b>Task Manager</b>', { reply_markup: kbFor(fromId) });
    res.status(200).json({ ok: true });
}
