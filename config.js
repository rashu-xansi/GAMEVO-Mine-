<!doctype html>
<html lang="bn">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GameVo Mine</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
*{box-sizing:border-box;margin:0}
body{font-family:system-ui,sans-serif;background:#6fbf3a;color:#fff;max-width:480px;margin:auto;min-height:100vh;display:flex;flex-direction:column}
header{background:#22315c;padding:12px 16px;display:flex;justify-content:space-between;font-weight:700}
main{flex:1;padding:16px;text-align:center}
.house{font-size:80px}
#field{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:16px 0}
button{font:inherit;font-weight:700;border:0;border-radius:12px;cursor:pointer}
.plot{aspect-ratio:1;background:#8a5a2b;color:#fff;font-size:36px;border-bottom:6px solid #5e3a17}
.plot small{display:block;font-size:13px}
#market{background:#ffc62e;color:#3b2600;padding:16px;width:100%;font-size:18px;border-bottom:6px solid #c98f00}
#msg{min-height:48px;padding-top:12px;font-weight:700}
</style>
</head>
<body>
<header><span id="name">কৃষক</span><span>🪙 <span id="coin"></span> &nbsp; 🌽 <span id="crop"></span></span></header>
<main>
  <div class="house">🏡</div>
  <h2>GameVo Mine</h2>
  <div id="field"></div>
  <button id="market">🏪 সব ফসল বিক্রি করুন</button>
  <p id="msg">খালি জমিতে চাপ দিয়ে বীজ লাগান (১০ coin)</p>
</main>
<script>
const tg = window.Telegram && window.Telegram.WebApp;
if (tg) { tg.ready(); tg.expand(); }
const $ = id => document.getElementById(id);
let s = null, offset = 0, busy = false;
async function call(action, plot) {
  if (busy) return;
  busy = true;
  try {
    const r = await fetch('/api/' + action, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({initData: tg ? tg.initData : '', plot})
    });
    const d = await r.json();
    if (d.error) $('msg').textContent = d.error;
    else {
      s = d; offset = d.now - Date.now();
      $('name').textContent = d.name;
      if (d.msg) $('msg').textContent = d.msg;
      draw();
    }
  } catch (e) { $('msg').textContent = 'ইন্টারনেট সংযোগ দেখুন'; }
  busy = false;
}
const plots = Array.from({length: 9}, (_, i) => {
  const b = document.createElement('button');
  b.className = 'plot';
  b.textContent = '➕';
  b.onclick = () => call(s && s.plots[i] ? 'harvest' : 'plant', i);
  $('field').appendChild(b);
  return b;
});
$('market').onclick = () => call('sell');
function draw() {
  if (!s) return;
  $('coin').textContent = s.coin;
  $('crop').textContent = s.crop;
  plots.forEach((b, i) => {
    const t = s.plots[i];
    const left = Math.ceil((s.grow - (Date.now() + offset - t)) / 1000);
    b.innerHTML = !t ? '➕' : left > 0 ? '🌱<small>' + left + ' সে.</small>' : '🌽<small>তুলুন</small>';
  });
}
call('load');
setInterval(draw, 1000);
</script>
</body>
</html>
