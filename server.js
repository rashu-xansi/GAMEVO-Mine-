const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { MongoClient } = require('mongodb');

const { MONGODB_URI, BOT_TOKEN, PORT = 3000 } = process.env;
const GROW = 15000, COST = 10, PRICE = 25;
const app = express();
app.use(express.json());
let users;

// Telegram থেকে আসা আসল ইউজার কি না যাচাই
function getUser(initData) {
  const p = new URLSearchParams(initData || '');
  const hash = p.get('hash');
  p.delete('hash');
  const text = [...p].map(([k, v]) => k + '=' + v).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const good = crypto.createHmac('sha256', key).update(text).digest('hex');
  if (hash !== good || Date.now() / 1000 - p.get('auth_date') > 86400) return null;
  return JSON.parse(p.get('user'));
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'game.html')));

app.post('/api/:action', async (req, res) => {
  try {
    const u = getUser(req.body.initData);
    if (!u) return res.status(401).json({ error: 'Telegram থেকে গেম খুলুন' });
    const _id = u.id;
    await users.updateOne({ _id },
      { $setOnInsert: { coin: 100, crop: 0, plots: Array(9).fill(0) } },
      { upsert: true });
    const { action } = req.params;
    const i = req.body.plot;
    const validPlot = Number.isInteger(i) && i >= 0 && i < 9;
    let msg = '';
    if (action === 'plant' && validPlot) {
      const r = await users.updateOne(
        { _id, coin: { $gte: COST }, ['plots.' + i]: 0 },
        { $inc: { coin: -COST }, $set: { ['plots.' + i]: Date.now() } });
      msg = r.modifiedCount ? 'বীজ লাগানো হলো' : 'যথেষ্ট coin নেই';
    } else if (action === 'harvest' && validPlot) {
      const r = await users.updateOne(
        { _id, ['plots.' + i]: { $gt: 0, $lte: Date.now() - GROW } },
        { $inc: { crop: 1 }, $set: { ['plots.' + i]: 0 } });
      msg = r.modifiedCount ? 'ফসল তোলা হলো' : 'ফসল এখনো তৈরি হয়নি';
    } else if (action === 'sell') {
      const r = await users.updateOne({ _id, crop: { $gt: 0 } },
        [{ $set: { coin: { $add: ['$coin', { $multiply: ['$crop', PRICE] }] }, crop: 0 } }]);
      msg = r.modifiedCount ? 'ফসল বিক্রি হলো' : 'বিক্রি করার মতো ফসল নেই';
    }
    const s = await users.findOne({ _id });
    res.json({ ...s, now: Date.now(), grow: GROW, name: u.first_name, msg });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: 'সার্ভারে সমস্যা হয়েছে, আবার চেষ্টা করুন' });
  }
});

if (!MONGODB_URI || !BOT_TOKEN) throw new Error('MONGODB_URI বা BOT_TOKEN নেই');
new MongoClient(MONGODB_URI).connect().then(client => {
  users = client.db('gamevo').collection('users');
  app.listen(PORT, () => console.log('Server চালু হলো'));
}).catch(e => { console.error(e.message); process.exit(1); });
