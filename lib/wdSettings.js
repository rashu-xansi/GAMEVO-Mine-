// lib/wdSettings.js — admin-set withdraw rules (4 Dec 2026). Stored in `settings` (_id 'withdraw'): { feePercent, adsRequired }.
//   feePercent   fee taken from every withdrawal, 0 = no fee (0 stays 0). Default: WITHDRAW_FEE_PERCENT from lib/constants.js.
//   adsRequired  ads the user must have watched in the LAST 24 HOURS (rolling) to withdraw, 0 = no ad requirement. Default: WITHDRAW_ADS_REQUIRED.
// Read through a 30-second memory cache (cheap). The admin changes both in the bot: 💸 Withdraw Settings.
import { memo, memoClear } from './memoCache.js';
import { WITHDRAW_FEE_PERCENT, WITHDRAW_ADS_REQUIRED } from './constants.js';

export const FEE_MAX = 50, ADS_MAX = 100;
const okNum = (v, lo, hi) => Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi;

export async function getWithdrawSettings(db) {
    const defaults = { feePercent: WITHDRAW_FEE_PERCENT, adsRequired: WITHDRAW_ADS_REQUIRED };
    try {
        return await memo('rate:withdrawSettings', 30000, async () => {
            const d = await db.collection('settings').findOne({ _id: 'withdraw' });
            return {
                feePercent: d && d.feePercent != null && okNum(d.feePercent, 0, FEE_MAX) ? Number(d.feePercent) : defaults.feePercent,
                adsRequired: d && d.adsRequired != null && okNum(d.adsRequired, 0, ADS_MAX) ? Math.floor(Number(d.adsRequired)) : defaults.adsRequired,
            };
        });
    } catch (e) { return defaults; }
}

export async function setWithdrawSetting(db, field, value) {
    if (field !== 'feePercent' && field !== 'adsRequired') throw new Error('bad_field');
    await db.collection('settings').updateOne({ _id: 'withdraw' }, { $set: { [field]: value, updatedAt: new Date() } }, { upsert: true });
    memoClear('rate:');
}

// How many counted ads the user watched in the last 24 hours. `adTimes` = list of ad timestamps kept on the user document (last 60 only).
export function adsInLast24h(user, now = Date.now()) {
    const since = now - 24 * 3600 * 1000;
    return (user && Array.isArray(user.adTimes) ? user.adTimes : []).filter(t => new Date(t).getTime() >= since).length;
}
