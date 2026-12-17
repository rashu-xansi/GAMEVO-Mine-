/* 2D cartoon farm: sprite animals (strips of six 160px frames: 0-3 walk, 4-5 eat) */
(function () {
  var live = [], raf = 0, imgs = {};
  var SKY = { fish: ['#7fd6f7', '#1877b8'], goose: ['#bfe8ff', '#8fd85a'] };
  function img(k) { if (!imgs[k]) { imgs[k] = new Image(); imgs[k].src = '/spr-' + k + '.webp'; } return imgs[k]; }
  function blob(c, x, y, r, col) { c.fillStyle = col; c.beginPath(); c.arc(x, y, r, 0, 7); c.fill(); }
  function back(c, id, t) {
    var s = SKY[id] || ['#8fd4fb', '#dff3ff'], g = c.createLinearGradient(0, 0, 0, 200);
    g.addColorStop(0, s[0]); g.addColorStop(1, s[1]); c.fillStyle = g; c.fillRect(0, 0, 400, 200);
    if (id === 'fish') { for (var b = 0; b < 12; b++) blob(c, (b * 67) % 400, 200 - (t * 25 + b * 31) % 210, 2 + b % 3, 'rgba(255,255,255,.5)'); return; }
    var x = (t * 8) % 500 - 60;
    blob(c, x, 35, 16, '#fff'); blob(c, x + 18, 28, 20, '#fff'); blob(c, x + 38, 37, 14, '#fff');
    blob(c, 80, 250, 150, '#a6e06a'); blob(c, 330, 265, 165, '#93d55a');
    c.fillStyle = '#6cbf3c'; c.fillRect(0, 130, 400, 70);
    c.fillStyle = '#b87a36'; for (var i = 6; i < 400; i += 34) c.fillRect(i, 108, 8, 32);
    c.fillRect(0, 115, 400, 6); c.fillRect(0, 129, 400, 5);
    if (id === 'goose') { c.fillStyle = '#4bb8ee'; c.beginPath(); c.ellipse(290, 172, 90, 22, 0, 0, 7); c.fill(); }
  }
  function draw(s, t) {
    var c = s.c, k = s.id, im = img(k);
    back(c, k, t);
    if (!im.complete || !im.naturalWidth) return;
    var size = k === 'cow' ? 96 : k === 'goat' ? 86 : 68;
    s.a.slice().sort(function (p, q) { return p.y - q.y; }).forEach(function (p) {
      var cycle = (t + p.o) % 7, eat = cycle > 5 && k !== 'goose';
      var dt = s.dt * (eat ? 0 : p.v);
      p.x += p.d * dt; if (p.x > 370) p.d = -1; if (p.x < 30) p.d = 1;
      var f = eat ? 4 + (Math.floor(t * 3) % 2) : Math.floor(t * 7 + p.o * 4) % 4;
      var y = p.y + (k === 'fish' ? Math.sin(t * 2 + p.o) * 9 : 0);
      if (k !== 'fish') { c.fillStyle = 'rgba(0,0,0,.15)'; c.beginPath(); c.ellipse(p.x, y - 3, size * .3, 5, 0, 0, 7); c.fill(); }
      c.save(); c.translate(p.x, y); c.scale(p.d, 1); c.drawImage(im, f * 160, 0, 160, 160, -size / 2, -size, size, size); c.restore();
    });
  }
  var last = 0;
  function loop(ms) {
    var dt = Math.min(.05, (ms - last) / 1000 || 0); last = ms;
    live = live.filter(function (s) { return s.cv.isConnected; });
    live.forEach(function (s) { s.dt = dt; draw(s, ms / 1000); });
    raf = live.length ? requestAnimationFrame(loop) : 0;
  }
  window.FarmScene = {
    mount: function (id, host, n) {
      var cv = document.createElement('canvas'); cv.width = 800; cv.height = 400; cv.style.width = '100%';
      host.innerHTML = ''; host.appendChild(cv);
      var c = cv.getContext('2d'); c.scale(2, 2);
      var a = [], count = Math.min(6, n || 0);
      for (var i = 0; i < count; i++) a.push({ x: 40 + (i * 127) % 320, y: (id === 'fish' ? 70 : 150) + (i * (id === 'fish' ? 43 : 17)) % (id === 'fish' ? 120 : 48), d: i % 2 ? -1 : 1, v: 16 + (i * 7) % 18, o: i * 1.7 });
      live = live.filter(function (s) { return s.cv.isConnected; });
      live.push({ id: id, cv: cv, c: c, a: a, dt: 0 });
      if (!raf) raf = requestAnimationFrame(loop);
    },
    stop: function () { cancelAnimationFrame(raf); raf = 0; live = []; },
    burst: function () { live.forEach(function (s) { s.a.forEach(function (p) { p.o += 5.2; }); }); },
    icon: function (id) { return '/spr-ico-' + id + '.webp'; }
  };
})();
