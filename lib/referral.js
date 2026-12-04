// lib/referral.js — referral rewards (GameVo Mine) — RESET 8 Nov 2026 (admin)
//
// The numbers live in lib/constants.js (REFERRAL_REWARDS). SIMPLIFIED 4 Dec 2026 (admin):
//   step 1  400 $GM   the friend joins (completes the PINNED channel task)            -> stats.teamJoined
//   step 2  0 $GM     the friend has completed 10 tasks -> the friend is now a COMPLETED referral (referrer.completedReferralCount +1)
//   bonus   500 $GM   10 completed referrals (once)
//   commission: 30% of every task a friend completes + 15% of every withdrawal of a friend (paid elsewhere) - unchanged.
//
// Safety:
//  • each step has its own flag on the FRIEND's document (refStep1Paid..refStep4Paid), checked+set in ONE atomic findOneAndUpdate,
//    so a double tap / two devices / two requests at once can never pay the same step twice;
//  • each referrer milestone flag (refMile10 / refMile20) is checked+set in the same atomic update that pays it;
//  • a banned or locked FRIEND earns the referrer nothing (fake / suspended accounts), and a banned or locked REFERRER is never paid.
// The old flags (referralJoinPaid / referralTasksPaid / referralMinePaid / referralAdsPaid) are not read any more — that is the "reset".
// The friend's first Mining collect still makes the referral "valid" (validReferralCount +1, used by botGuard / trustReport) — no GM.

import { REFERRAL_REWARDS } from './constants.js';

const REFERRER_OK = { isBanned: { $ne: true }, accountLocked: { $ne: true } };
// 4 Dec 2026: a friend that is flagged as a second account (same phone) and is not cleared (channelVerified + at most 2 siblings, the same rule as
// REWARD_ELIGIBLE_FILTER in api/earn.js) earns the referrer NOTHING - this closes the "make many fake accounts, collect 400 $GM each" farm.
const FRIEND_OK = {
    isBanned: { $ne: true }, accountLocked: { $ne: true },
    $or: [
        { multiAccountFlag: { $ne: true } },
        { $and: [{ channelVerified: true }, { $expr: { $lte: [{ $size: { $ifNull: ['$multiAccountSiblings', []] } }, 2] } }] },
    ],
};
const unwrap = (r) => (r && r.value !== undefined ? r.value : r);

async function payReferrer(users, referrerId, reward, extraInc = {}) {
    if (!(reward > 0) && !Object.keys(extraInc).length) return;
    const inc = { ...extraInc };
    if (reward > 0) { inc.wtcBalance = reward; inc.lifetimeWtcEarned = reward; inc.referralWtcEarned = reward; }
    await users.updateOne({ _id: referrerId, ...REFERRER_OK }, { $inc: inc });
}

// Pays one step once. `flag` = the friend-document field that marks the step as paid. Returns true when THIS call paid it.
async function payStep(users, friendId, referrerId, flag, reward, extraInc) {
    const claimed = unwrap(await users.findOneAndUpdate(
        { _id: friendId, [flag]: { $ne: true }, ...FRIEND_OK },
        { $set: { [flag]: true, [flag + 'At']: new Date() } }
    ));
    if (!claimed) return false;                    // already paid by a parallel call, or the friend is banned / locked
    await payReferrer(users, referrerId, reward, extraInc);
    return true;
}

// Referrer's own milestone (10 completed referrals). One atomic update per milestone: flag not set yet + enough completed referrals.
async function payMilestones(users, referrerId) {
    for (const m of REFERRAL_REWARDS.milestones) {
        const got = unwrap(await users.findOneAndUpdate(
            { _id: referrerId, ...REFERRER_OK, [m.key]: { $ne: true }, completedReferralCount: { $gte: m.need } },
            { $set: { [m.key]: true, [m.key + 'At']: new Date() }, $inc: { wtcBalance: m.reward, lifetimeWtcEarned: m.reward, referralWtcEarned: m.reward } }
        ));
        void got;
    }
}

// stats = { teamJoined?, lifetimeMined?, completedTasksCount?, gameStagesWon? } - callers pass only what they know. Everything else is a free no-op.
export async function maybeAwardReferralMilestones(db, referredUserId, stats = {}) {
    const wantJoin  = stats.teamJoined === true;
    const wantMine  = stats.lifetimeMined >= 1;
    const wantTasks = stats.completedTasksCount >= REFERRAL_REWARDS.tasks.count;
    if (!wantJoin && !wantMine && !wantTasks) return;

    const users = db.collection('users');
    const friend = await users.findOne({ _id: referredUserId }, { projection: { referredBy: 1, referralPaid: 1, refStep1Paid: 1, refStep2Paid: 1, refStep3Paid: 1, refStep4Paid: 1, refCompletedCounted: 1, isBanned: 1, accountLocked: 1 } });
    if (!friend || !friend.referredBy) return;
    const referrerId = friend.referredBy;
    if (referrerId === referredUserId) return;     // self-referral guard
    if (friend.isBanned || friend.accountLocked) return;

    // first Mining collect = "valid referral" (no GM, old flag kept on purpose: it only feeds validReferralCount)
    if (wantMine && !friend.referralPaid) {
        await payStep(users, referredUserId, referrerId, 'referralPaid', 0, { validReferralCount: 1 });
    }
    if (wantJoin && !friend.refStep1Paid)  await payStep(users, referredUserId, referrerId, 'refStep1Paid', REFERRAL_REWARDS.join);
    if (wantTasks && !friend.refStep2Paid) await payStep(users, referredUserId, referrerId, 'refStep2Paid', REFERRAL_REWARDS.tasks.reward);

    // both steps paid (join, 10 tasks; mining / apartment steps removed 4 Dec 2026) -> this friend is a COMPLETED referral (counted exactly once), then check the referrer's 10-friends milestone
    if (!friend.refCompletedCounted) {
        const done = unwrap(await users.findOneAndUpdate(
            { _id: referredUserId, refCompletedCounted: { $ne: true }, refStep1Paid: true, refStep2Paid: true },
            { $set: { refCompletedCounted: true, refCompletedAt: new Date() } }
        ));
        if (done) {
            await users.updateOne({ _id: referrerId }, { $inc: { completedReferralCount: 1 } });
            await payMilestones(users, referrerId);
        }
    }
}
