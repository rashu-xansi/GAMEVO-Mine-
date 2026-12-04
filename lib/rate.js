// lib/rate.js — admin-set exchange rate ($GM per 1 USDT). Added 4 Dec 2026.
// Stored in the `settings` collection (_id 'wtcPerUsd'). When the admin never set it, the default WTC_PER_USD from lib/constants.js is used.
// Read through a 30-second memory cache so it costs almost no database reads.

import { memo, memoClear } from './memoCache.js';
import { WTC_PER_USD } from './constants.js';

export const RATE_MIN = 100, RATE_MAX = 1000000000;   // sanity limits against a typing mistake

export async function getWtcPerUsd(db) {
    try {
        return await memo('rate:wtcPerUsd', 30000, async () => {
            const d = await db.collection('settings').findOne({ _id: 'wtcPerUsd' });
            const n = Number(d && d.value);
            return Number.isFinite(n) && n >= RATE_MIN && n <= RATE_MAX ? n : WTC_PER_USD;
        });
    } catch (e) { return WTC_PER_USD; }
}

export async function setWtcPerUsd(db, value) {
    await db.collection('settings').updateOne({ _id: 'wtcPerUsd' }, { $set: { value, updatedAt: new Date() } }, { upsert: true });
    memoClear('rate:');
}
