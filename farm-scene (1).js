/* farm-scene.js — animated pens for the Land tab (13 Dec 2026).
 *
 * One <canvas> per pen (chicken, cow, goat, goose, fish). Everything is drawn with the canvas API (no big images), so it stays sharp on every phone:
 *   - every animal is drawn ONCE into a hi-res sprite, then moved / bobbed / tilted smoothly every frame (cheap: only drawImage)
 *   - the village NPCs (farmer.webp, farmerG.webp, oldM.webp, girlP.webp, fisher.webp) walk in, throw food, animals run to it and eat, the NPC walks away
 *   - the goose lake and the fish pond are animated water: ripples, lily pads, fish that swim and chase sinking pellets
 * One shared requestAnimationFrame loop; it only draws pens that are on screen and stops when the Land tab is closed.
 *
 * API (window.FarmScene):  mount(id, holderElement, animalCount)   stop()   burst()   icon(id) -> dataURL of the animal (for the Market)
 */
(function () {
    'use strict';
    var W = 360, H = 176, TAU = Math.PI * 2, HORIZON = 66;
    var rnd = function (a, b) { return a + Math.random() * (b - a); };
    var clamp = function (v, a, b) { return v < a ? a : v > b ? b : v; };
    var DPR = Math.min(2, window.devicePixelRatio || 1);
    var LOW = false; try { LOW = document.documentElement.classList.contains('lowend') || document.body.classList.contains('lowend'); } catch (e) {}
    var INK = 'rgba(52,32,14,.9)';

    function mk(w, h, S) { var c = document.createElement('canvas'); c.width = Math.ceil(w * S); c.height = Math.ceil(h * S); var x = c.getContext('2d'); x.scale(S, S); return { c: c, x: x }; }
    function ell(x, cx, cy, rx, ry, fill, stroke, lw, rot) {
        x.beginPath(); x.ellipse(cx, cy, rx, ry, rot || 0, 0, TAU);
        if (fill) { x.fillStyle = fill; x.fill(); }
        if (stroke) { x.lineWidth = lw || 1.4; x.strokeStyle = stroke; x.stroke(); }
    }
    function rr(x, px, py, w, h, r, fill, stroke, lw) {
        x.beginPath(); x.moveTo(px + r, py); x.arcTo(px + w, py, px + w, py + h, r); x.arcTo(px + w, py + h, px, py + h, r); x.arcTo(px, py + h, px, py, r); x.arcTo(px, py, px + w, py, r); x.closePath();
        if (fill) { x.fillStyle = fill; x.fill(); }
        if (stroke) { x.lineWidth = lw || 1.4; x.strokeStyle = stroke; x.stroke(); }
    }
    function lg(x, x0, y0, x1, y1, stops) { var g = x.createLinearGradient(x0, y0, x1, y1); for (var i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]); return g; }
    function rg(x, cx, cy, r0, r1, stops) { var g = x.createRadialGradient(cx, cy, r0, cx, cy, r1); for (var i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]); return g; }
    function poly(x, pts, fill, stroke, lw) {
        x.beginPath(); x.moveTo(pts[0][0], pts[0][1]); for (var i = 1; i < pts.length; i++) x.lineTo(pts[i][0], pts[i][1]); x.closePath();
        if (fill) { x.fillStyle = fill; x.fill(); } if (stroke) { x.lineWidth = lw || 1.4; x.strokeStyle = stroke; x.lineJoin = 'round'; x.stroke(); }
    }

    // ───────────────────────── ANIMAL SPRITES (all face RIGHT; anchor = bottom centre) ─────────────────────────
    var SPR = 3;   // sprites are drawn 3x bigger than they are shown = always sharp
    var SPRITES = {};
    function sprite(key, w, h, draw) {
        if (SPRITES[key]) return SPRITES[key];
        var m = mk(w, h, SPR); draw(m.x, w, h); SPRITES[key] = { c: m.c, w: w, h: h }; return SPRITES[key];
    }
    function chickenSprite() {
        return sprite('chicken', 50, 46, function (x) {
            // legs
            x.lineCap = 'round'; x.strokeStyle = '#E8892B'; x.lineWidth = 2.2;
            x.beginPath(); x.moveTo(22, 34); x.lineTo(22, 43); x.moveTo(30, 34); x.lineTo(30, 43); x.stroke();
            x.lineWidth = 1.8; x.beginPath(); x.moveTo(22, 43); x.lineTo(26, 44.5); x.moveTo(30, 43); x.lineTo(34, 44.5); x.stroke();
            // tail feathers
            ell(x, 9, 23, 7.5, 4.2, '#F4F4F4', INK, 1.3, -0.9); ell(x, 8, 28, 7, 4, '#E9E9E9', INK, 1.3, -0.35);
            // body
            ell(x, 24, 28, 15.5, 11.5, lg(x, 0, 16, 0, 40, [[0, '#FFFFFF'], [1, '#E6E3DC']]), INK, 1.5);
            // wing
            ell(x, 21.5, 29, 8.5, 6, lg(x, 0, 24, 0, 34, [[0, '#F7F5F0'], [1, '#D9D5CB']]), INK, 1.2, 0.18);
            x.strokeStyle = 'rgba(52,32,14,.35)'; x.lineWidth = 1; x.beginPath(); x.moveTo(15, 30); x.quadraticCurveTo(21, 33, 27, 30); x.stroke();
            // wattle + head
            ell(x, 40.5, 23, 2.4, 3.6, '#E23B3B', INK, 1.1);
            ell(x, 36.5, 14.5, 8, 7.6, lg(x, 0, 7, 0, 22, [[0, '#FFFFFF'], [1, '#ECE9E2']]), INK, 1.5);
            // comb
            x.fillStyle = '#E23B3B'; x.strokeStyle = INK; x.lineWidth = 1.2;
            [[33, 8.2, 2.8], [36.5, 6.2, 3.2], [40, 8.2, 2.6]].forEach(function (c) { x.beginPath(); x.arc(c[0], c[1], c[2], 0, TAU); x.fill(); x.stroke(); });
            // beak + eye
            poly(x, [[43, 12.5], [49.5, 15.5], [43, 18.2]], '#F5A623', INK, 1.2);
            ell(x, 38.8, 13.2, 1.7, 1.9, '#1B1B1B'); ell(x, 39.3, 12.5, 0.6, 0.6, '#fff');
            ell(x, 36.5, 17, 2.2, 1.4, 'rgba(255,120,120,.45)');
        });
    }
    function cowSprite() {
        return sprite('cow', 84, 62, function (x) {
            // far legs
            rr(x, 22, 38, 7, 19, 2.5, '#E8E2D6', INK, 1.3); rr(x, 56, 38, 7, 19, 2.5, '#E8E2D6', INK, 1.3);
            // tail
            x.strokeStyle = INK; x.lineWidth = 2.6; x.lineCap = 'round'; x.beginPath(); x.moveTo(10, 24); x.quadraticCurveTo(4, 32, 7, 44); x.stroke();
            ell(x, 7, 46, 3, 4.2, '#2A2A2A', INK, 1);
            // body
            rr(x, 10, 15, 56, 30, 12, lg(x, 0, 15, 0, 45, [[0, '#FFFFFF'], [1, '#E7E2D8']]), INK, 1.6);
            // patches (clipped to body)
            x.save(); rr(x, 10, 15, 56, 30, 12); x.clip();
            ell(x, 24, 24, 9, 7, '#2E2A28', null, 0, 0.3); ell(x, 48, 36, 10, 6.5, '#2E2A28', null, 0, -0.2); ell(x, 58, 20, 5, 4, '#2E2A28');
            x.restore();
            // udder
            ell(x, 28, 46, 6, 3.4, '#F6B6C0', INK, 1.1);
            // near legs
            rr(x, 15, 38, 8, 20, 2.5, lg(x, 0, 38, 0, 58, [[0, '#FFFFFF'], [1, '#E0DACE']]), INK, 1.4); rr(x, 49, 38, 8, 20, 2.5, lg(x, 0, 38, 0, 58, [[0, '#FFFFFF'], [1, '#E0DACE']]), INK, 1.4);
            rr(x, 15, 53, 8, 5, 2, '#3A3330', INK, 1); rr(x, 49, 53, 8, 5, 2, '#3A3330', INK, 1);
            // head
            rr(x, 56, 14, 22, 22, 9, lg(x, 0, 14, 0, 36, [[0, '#FFFFFF'], [1, '#E9E4DA']]), INK, 1.6);
            ell(x, 72, 30, 9.5, 7, '#F6B6C0', INK, 1.3); ell(x, 70, 30, 1.3, 1.7, '#B8586A'); ell(x, 75, 30, 1.3, 1.7, '#B8586A');
            ell(x, 60, 19, 4.4, 5.4, '#2E2A28', null, 0, 0.3);
            // horns + ear
            x.strokeStyle = INK; x.lineWidth = 1.3; x.fillStyle = '#F3E6C4';
            x.beginPath(); x.moveTo(61, 14); x.quadraticCurveTo(58, 6, 62, 4); x.quadraticCurveTo(64, 9, 65, 14); x.fill(); x.stroke();
            ell(x, 54, 20, 5.5, 3.2, '#E9E4DA', INK, 1.2, 0.5); ell(x, 54, 20.5, 3, 1.5, '#F6B6C0', null, 0, 0.5);
            ell(x, 67, 22, 2.1, 2.4, '#1B1B1B'); ell(x, 67.6, 21.3, 0.7, 0.7, '#fff');
        });
    }
    function goatSprite() {
        return sprite('goat', 68, 56, function (x) {
            // far legs
            x.strokeStyle = '#6E5A47'; x.lineWidth = 3; x.lineCap = 'round';
            x.beginPath(); x.moveTo(18, 36); x.lineTo(17, 52); x.moveTo(40, 36); x.lineTo(41, 52); x.stroke();
            // tail
            poly(x, [[10, 24], [4, 17], [14, 21]], '#F1E9DA', INK, 1.2);
            // body
            ell(x, 28, 30, 19, 12, lg(x, 0, 18, 0, 42, [[0, '#FFFBF1'], [1, '#E3D8C4']]), INK, 1.5);
            ell(x, 25, 31, 10, 6, 'rgba(120,95,60,.14)');
            // near legs + hooves
            x.strokeStyle = '#F1E9DA'; x.lineWidth = 4.2; x.beginPath(); x.moveTo(23, 36); x.lineTo(22, 51); x.moveTo(36, 36); x.lineTo(37, 51); x.stroke();
            x.strokeStyle = INK; x.lineWidth = 1; x.strokeRect(20.9, 36, 2.2, 15); x.strokeRect(34.9, 36, 2.2, 15);
            rr(x, 19.5, 50, 5, 4, 1.5, '#3A3330', INK, 1); rr(x, 34.5, 50, 5, 4, 1.5, '#3A3330', INK, 1);
            // neck + head
            poly(x, [[40, 20], [47, 11], [52, 17], [46, 30]], '#F6EEDD', INK, 1.4);
            ell(x, 51, 15, 8.5, 6.8, lg(x, 0, 8, 0, 22, [[0, '#FFFBF1'], [1, '#E8DDC9']]), INK, 1.5, 0.15);
            ell(x, 58, 18, 4.6, 3.6, '#F6EEDD', INK, 1.2); ell(x, 59.6, 17.4, 0.9, 0.9, '#6E4A3A');
            // horns
            x.strokeStyle = '#8B7B66'; x.lineWidth = 3; x.lineCap = 'round';
            x.beginPath(); x.moveTo(47, 9); x.quadraticCurveTo(41, 2, 36, 5); x.stroke();
            x.strokeStyle = INK; x.lineWidth = 0.9; x.beginPath(); x.moveTo(47, 9); x.quadraticCurveTo(41, 2, 36, 5); x.stroke();
            // ear + eye + beard
            ell(x, 45, 15, 5.2, 2.4, '#F6EEDD', INK, 1.1, 0.6); ell(x, 45, 15.2, 3, 1.1, '#F6B6C0', null, 0, 0.6);
            ell(x, 53.6, 13.4, 2, 1.8, '#F2D46B', INK, 1); rr(x, 53.2, 11.9, 1.2, 3, 0.5, '#1B1B1B');
            poly(x, [[55.5, 22], [60, 22.5], [57.6, 29]], '#F1E9DA', INK, 1.1);
        });
    }
    function swanSprite(swim) {
        return sprite(swim ? 'swan-s' : 'swan', 60, 60, function (x) {
            if (!swim) { x.strokeStyle = '#F08A2B'; x.lineWidth = 2.4; x.lineCap = 'round'; x.beginPath(); x.moveTo(26, 44); x.lineTo(26, 55); x.moveTo(34, 44); x.lineTo(34, 55); x.stroke(); poly(x, [[26, 55], [32, 56.5], [26, 58]], '#F08A2B', INK, 1); poly(x, [[34, 55], [40, 56.5], [34, 58]], '#F08A2B', INK, 1); }
            // tail + body
            poly(x, [[7, 33], [2, 26], [17, 32]], '#F2F6FA', INK, 1.3);
            ell(x, 28, 37, 20, 11.5, lg(x, 0, 25, 0, 49, [[0, '#FFFFFF'], [1, '#DCE6F0']]), INK, 1.6);
            // wing
            ell(x, 24, 36, 12, 7.5, lg(x, 0, 29, 0, 44, [[0, '#FFFFFF'], [1, '#CFDBE8']]), INK, 1.3, -0.15);
            x.strokeStyle = 'rgba(80,100,130,.35)'; x.lineWidth = 1; x.beginPath(); x.moveTo(15, 37); x.quadraticCurveTo(24, 41, 33, 36); x.stroke();
            // S-neck (outline then white)
            var neck = function () { x.beginPath(); x.moveTo(41, 33); x.bezierCurveTo(50, 31, 51, 20, 46, 15); x.bezierCurveTo(44, 12, 47, 9, 50, 10); };
            x.lineCap = 'round'; x.strokeStyle = INK; x.lineWidth = 8.2; neck(); x.stroke();
            x.strokeStyle = '#FFFFFF'; x.lineWidth = 5.6; neck(); x.stroke();
            // head, mask, beak
            ell(x, 51, 10, 5.4, 4.6, '#FFFFFF', INK, 1.4);
            poly(x, [[54, 8.6], [59.5, 11], [54, 13.6]], '#F08A2B', INK, 1.1); ell(x, 55.2, 9.2, 1.7, 1.5, '#2A2A2A');
            ell(x, 51.6, 8.6, 1.3, 1.3, '#1B1B1B'); ell(x, 52, 8.1, 0.45, 0.45, '#fff');
        });
    }
    var FISH_COL = [
        ['#FFB13B', '#FF6A13', '#FFE29A'], ['#FF8A5B', '#E23B2E', '#FFD0B8'], ['#FFD65A', '#F59E0B', '#FFF1B0'], ['#F7F1E6', '#FF8A1F', '#FFFFFF'],
    ];
    function fishSprite(v) {
        var C = FISH_COL[v % FISH_COL.length];
        return sprite('fish' + v, 50, 28, function (x) {
            // dorsal fin
            poly(x, [[18, 7], [26, 1.5], [33, 7.5]], C[1], INK, 1.1);
            // body
            x.beginPath(); x.moveTo(5, 14); x.bezierCurveTo(10, 3, 30, 3, 40, 12); x.bezierCurveTo(44, 15, 44, 15, 40, 17); x.bezierCurveTo(30, 27, 10, 26, 5, 14); x.closePath();
            x.fillStyle = lg(x, 0, 4, 0, 25, [[0, C[0]], [0.6, C[1]], [1, C[2]]]); x.fill(); x.lineWidth = 1.5; x.strokeStyle = INK; x.stroke();
            if (v === 3) { ell(x, 20, 10, 6, 4, '#FF8A1F', null, 0, 0.1); ell(x, 29, 15, 4.5, 3.2, '#E23B2E'); }
            // scales + gill + pectoral fin
            x.strokeStyle = 'rgba(52,32,14,.22)'; x.lineWidth = 0.9;
            for (var i = 0; i < 3; i++) for (var j = 0; j < 2; j++) { x.beginPath(); x.arc(15 + i * 6, 12 + j * 5 + (i % 2) * 1.5, 3, -1, 1); x.stroke(); }
            x.strokeStyle = 'rgba(52,32,14,.55)'; x.lineWidth = 1.1; x.beginPath(); x.moveTo(33, 8.5); x.quadraticCurveTo(30, 14, 33, 20); x.stroke();
            poly(x, [[24, 16], [17, 22], [27, 20]], C[1], INK, 1);
            // eye
            ell(x, 37.5, 12.2, 2.9, 2.9, '#fff', INK, 1); ell(x, 38.2, 12.2, 1.5, 1.5, '#1B1B1B'); ell(x, 38.7, 11.6, 0.5, 0.5, '#fff');
        });
    }
    function fishTail(v) {
        var C = FISH_COL[v % FISH_COL.length];
        return sprite('tail' + v, 24, 28, function (x) {
            x.beginPath(); x.moveTo(23, 14); x.bezierCurveTo(14, 12, 8, 3, 1, 2); x.bezierCurveTo(5, 8, 5, 20, 1, 26); x.bezierCurveTo(8, 25, 14, 16, 23, 14); x.closePath();
            x.fillStyle = lg(x, 0, 0, 24, 0, [[0, C[2]], [1, C[1]]]); x.fill(); x.lineWidth = 1.3; x.strokeStyle = INK; x.stroke();
            x.strokeStyle = 'rgba(52,32,14,.3)'; x.lineWidth = 0.8; x.beginPath(); x.moveTo(20, 14); x.lineTo(4, 7); x.moveTo(20, 14); x.lineTo(4, 14); x.moveTo(20, 14); x.lineTo(4, 21); x.stroke();
        });
    }
    var ANIMAL = {
        chicken: { sp: chickenSprite, k: 1.0, shadow: 15, peck: 0.62, speed: [20, 34], run: 70, ax: 25, ay: 45, npc: 'farmer.webp', food: 'grain' },
        cow:     { sp: cowSprite,     k: 0.74, shadow: 30, peck: 0.3, speed: [11, 18], run: 34, ax: 42, ay: 58, npc: 'farmerG.webp', food: 'hay' },
        goat:    { sp: goatSprite,    k: 0.86, shadow: 21, peck: 0.38, speed: [16, 26], run: 56, ax: 30, ay: 53, npc: 'oldM.webp', food: 'leaf' },
        goose:   { sp: function () { return swanSprite(true); }, k: 0.82, shadow: 0, peck: 0.5, speed: [12, 20], run: 40, ax: 29, ay: 48, npc: 'girlP.webp', food: 'bread', water: true },
        fish:    { sp: function () { return fishSprite(0); },    k: 0.8, shadow: 0, peck: 0, speed: [18, 34], run: 80, ax: 25, ay: 14, npc: 'fisher.webp', food: 'pellet', water: true },
    };
    var LOOK = { chicken: '🐔', cow: '🐄', goat: '🐐', goose: '🦢', fish: '🐟' };

    // ───────────────────────── SCENERY (drawn once per pen) ─────────────────────────
    function sky(x) {
        x.fillStyle = lg(x, 0, 0, 0, HORIZON + 10, [[0, '#7CC8F2'], [1, '#D6F1FF']]); x.fillRect(0, 0, W, HORIZON + 12);
    }
    function hills(x, c1, c2) {
        x.fillStyle = c2; x.beginPath(); x.moveTo(0, HORIZON + 4); x.bezierCurveTo(60, 38, 110, 60, 170, 50); x.bezierCurveTo(240, 40, 290, 62, W, 44); x.lineTo(W, HORIZON + 8); x.lineTo(0, HORIZON + 8); x.fill();
        x.fillStyle = c1; x.beginPath(); x.moveTo(0, HORIZON + 8); x.bezierCurveTo(50, 52, 100, 70, 160, 60); x.bezierCurveTo(230, 50, 300, 72, W, 56); x.lineTo(W, HORIZON + 12); x.lineTo(0, HORIZON + 12); x.fill();
    }
    function tree(x, px, py, s, c) {
        rr(x, px - 2.2 * s, py - 14 * s, 4.4 * s, 15 * s, 1, '#7A4F26', INK, 1);
        ell(x, px, py - 20 * s, 10 * s, 9.5 * s, c || '#4E9C34', INK, 1.3); ell(x, px - 4 * s, py - 23 * s, 4.5 * s, 3.4 * s, 'rgba(255,255,255,.22)');
    }
    function grassGround(x, y0, c1, c2) {
        x.fillStyle = lg(x, 0, y0, 0, H, [[0, c1], [1, c2]]); x.fillRect(0, y0, W, H - y0);
        // mowed stripes + soft vignette
        for (var i = -2; i < 14; i++) { x.fillStyle = 'rgba(255,255,255,.055)'; x.beginPath(); x.moveTo(i * 34, y0); x.lineTo(i * 34 + 17, y0); x.lineTo(i * 34 - 20, H); x.lineTo(i * 34 - 37, H); x.fill(); }
        x.fillStyle = rg(x, W / 2, H * 0.72, 40, 230, [[0, 'rgba(255,255,255,.08)'], [1, 'rgba(0,0,0,.14)']]); x.fillRect(0, y0, W, H - y0);
    }
    function tufts(x, count, y0, seed) {
        var s = seed || 7; var r = function () { s = (s * 9301 + 49297) % 233280; return s / 233280; };
        for (var i = 0; i < count; i++) {
            var px = r() * W, py = y0 + r() * (H - y0 - 4), h = 3 + r() * 4;
            x.strokeStyle = r() > .5 ? '#4E9C34' : '#68B445'; x.lineWidth = 1.2; x.lineCap = 'round';
            x.beginPath(); x.moveTo(px - 2, py); x.lineTo(px - 3, py - h); x.moveTo(px, py); x.lineTo(px, py - h - 1.5); x.moveTo(px + 2, py); x.lineTo(px + 3, py - h); x.stroke();
            if (r() > .86) { var cols = ['#FFFFFF', '#FFD84A', '#FF8FB1']; ell(x, px + 5, py - 1, 1.6, 1.6, cols[(r() * 3) | 0]); }
        }
    }
    function fenceBack(x, y, x0, x1) {
        // rails
        rr(x, x0, y + 6, x1 - x0, 3.2, 1, '#B07A42', INK, 1); rr(x, x0, y + 14, x1 - x0, 3.2, 1, '#B07A42', INK, 1);
        for (var px = x0 + 4; px < x1; px += 28) { rr(x, px, y, 5, 24, 1.5, lg(x, px, 0, px + 5, 0, [[0, '#C98F52'], [1, '#9A6532']]), INK, 1.1); }
    }
    function fenceFront(x) {
        x.fillStyle = 'rgba(0,0,0,.12)'; x.fillRect(0, H - 9, W, 3);
        rr(x, -2, H - 18, W + 4, 3.4, 1, '#B07A42', INK, 1);
        for (var px = 4; px < W; px += 36) { rr(x, px, H - 25, 5.4, 25, 1.5, lg(x, px, 0, px + 5, 0, [[0, '#C98F52'], [1, '#9A6532']]), INK, 1.1); }
    }
    function hay(x, px, py, s) {
        rr(x, px, py, 22 * s, 14 * s, 3, lg(x, 0, py, 0, py + 14 * s, [[0, '#F6D56B'], [1, '#D9A93A']]), INK, 1.2);
        x.strokeStyle = 'rgba(120,80,20,.5)'; x.lineWidth = 1; for (var i = 1; i < 4; i++) { x.beginPath(); x.moveTo(px + i * 5.5 * s, py + 1); x.lineTo(px + i * 5.5 * s - 2, py + 13 * s); x.stroke(); }
    }
    function coop(x, px, py) {
        rr(x, px, py, 56, 30, 2, lg(x, 0, py, 0, py + 30, [[0, '#E2503E'], [1, '#B93627']]), INK, 1.5);
        x.strokeStyle = 'rgba(0,0,0,.18)'; x.lineWidth = 1; for (var i = 1; i < 6; i++) { x.beginPath(); x.moveTo(px + i * 9.3, py + 1); x.lineTo(px + i * 9.3, py + 29); x.stroke(); }
        poly(x, [[px - 6, py + 1], [px + 28, py - 20], [px + 62, py + 1]], lg(x, 0, py - 20, 0, py, [[0, '#7A4F26'], [1, '#5E3B1B']]), INK, 1.5);
        rr(x, px + 20, py + 12, 16, 18, 2, '#4B2E14', INK, 1.2); ell(x, px + 28, py - 7, 4, 4, '#FFE9A8', INK, 1.1);
        poly(x, [[px + 21, py + 30], [px + 35, py + 30], [px + 40, py + 36], [px + 16, py + 36]], '#A9733C', INK, 1.1);
    }
    function barn(x, px, py) {
        rr(x, px + 62, py - 16, 15, 46, 2, lg(x, px + 62, 0, px + 77, 0, [[0, '#E8E3D5'], [1, '#C9C3B1']]), INK, 1.4); ell(x, px + 69.5, py - 16, 7.5, 5, '#8D6A4A', INK, 1.3);
        rr(x, px, py - 6, 66, 36, 2, lg(x, 0, py - 6, 0, py + 30, [[0, '#D8493A'], [1, '#A82F24']]), INK, 1.6);
        poly(x, [[px - 5, py - 5], [px + 33, py - 30], [px + 71, py - 5]], lg(x, 0, py - 30, 0, py - 5, [[0, '#8A5A32'], [1, '#6A4222']]), INK, 1.6);
        rr(x, px + 20, py + 3, 26, 27, 2, '#F4EEDD', INK, 1.3); x.strokeStyle = '#B93627'; x.lineWidth = 2; x.beginPath(); x.moveTo(px + 21, py + 4); x.lineTo(px + 45, py + 29); x.moveTo(px + 45, py + 4); x.lineTo(px + 21, py + 29); x.stroke();
        x.strokeStyle = INK; x.lineWidth = 1; x.strokeRect(px + 20.5, py + 3.5, 25, 26);
        ell(x, px + 33, py - 14, 3.6, 3.6, '#FFE9A8', INK, 1.1);
    }
    function shed(x, px, py) {
        rr(x, px, py, 50, 28, 2, lg(x, 0, py, 0, py + 28, [[0, '#B9854B'], [1, '#8E6130']]), INK, 1.5);
        x.strokeStyle = 'rgba(0,0,0,.2)'; x.lineWidth = 1; for (var i = 1; i < 8; i++) { x.beginPath(); x.moveTo(px + i * 6.2, py + 1); x.lineTo(px + i * 6.2, py + 27); x.stroke(); }
        poly(x, [[px - 5, py + 1], [px + 25, py - 16], [px + 55, py + 1]], lg(x, 0, py - 16, 0, py, [[0, '#6E8B3D'], [1, '#55702D']]), INK, 1.5);
        rr(x, px + 15, py + 9, 20, 19, 2, '#4B2E14', INK, 1.2);
    }
    function rock(x, px, py, s) { ell(x, px, py, 11 * s, 7 * s, lg(x, 0, py - 7 * s, 0, py + 7 * s, [[0, '#B7BCC4'], [1, '#7C828C']]), INK, 1.3); ell(x, px - 3 * s, py - 2 * s, 4 * s, 2.4 * s, 'rgba(255,255,255,.35)'); }
    function dirt(x, cx, cy, rx, ry) { ell(x, cx, cy, rx, ry, rg(x, cx, cy, 4, rx, [[0, 'rgba(176,128,76,.85)'], [1, 'rgba(176,128,76,0)']])); }
    function lily(x, px, py, s, rot) { x.save(); x.translate(px, py); x.rotate(rot || 0); x.scale(1, 0.5); x.beginPath(); x.moveTo(0, 0); x.arc(0, 0, 7 * s, 0.35, TAU - 0.1); x.closePath(); x.fillStyle = '#4FA83A'; x.fill(); x.lineWidth = 1.2; x.strokeStyle = 'rgba(30,70,20,.8)'; x.stroke(); x.restore(); }
    function reeds(x, px, py) { x.lineCap = 'round'; for (var i = 0; i < 5; i++) { x.strokeStyle = i % 2 ? '#4E8F32' : '#5FA83F'; x.lineWidth = 1.7; x.beginPath(); x.moveTo(px + i * 2.4, py); x.quadraticCurveTo(px + i * 2.4 + (i - 2) * 2, py - 12, px + i * 3 + (i - 2) * 3.4, py - 20 - (i % 3) * 4); x.stroke(); } ell(x, px + 5, py - 20, 1.7, 4.4, '#8B5A2B', INK, 0.9); }
    function pondShape(x, cx, cy, rx, ry) {
        x.beginPath();
        for (var a = 0; a <= TAU + 0.05; a += 0.1) { var k = 1 + 0.045 * Math.sin(a * 3 + 0.5) + 0.03 * Math.sin(a * 5); var px = cx + Math.cos(a) * rx * k, py = cy + Math.sin(a) * ry * k; if (a === 0) x.moveTo(px, py); else x.lineTo(px, py); }
        x.closePath();
    }
    function dockDraw(x, px, py) {
        x.fillStyle = 'rgba(0,0,0,.16)'; x.fillRect(px, py + 11, 74, 5);
        for (var i = 0; i < 6; i++) rr(x, px + i * 12, py, 12.4, 12, 1, i % 2 ? '#B98550' : '#C9985C', INK, 1.1);
        rr(x, px + 66, py + 9, 4, 14, 1, '#7A4F26', INK, 1); rr(x, px + 30, py + 9, 4, 14, 1, '#7A4F26', INK, 1);
    }

    // ───────────────────────── scene factory ─────────────────────────
    var scenes = {}, order = ['chicken', 'cow', 'goat', 'goose', 'fish'], loopId = 0, last = 0, running = false;
    var NPC_IMG = {}, ICONS = {};
    function npcImage(name) {
        if (!NPC_IMG[name]) { var im = new Image(); im.onload = function () { im.__ok = true; }; im.src = '/' + name; NPC_IMG[name] = im; }
        return NPC_IMG[name];
    }

    function createScene(id) {
        var cfg = ANIMAL[id], water = !!cfg.water;
        var canvas = document.createElement('canvas'); canvas.className = 'fm-canvas'; canvas.setAttribute('aria-label', id + ' pen');
        var S = DPR * (LOW ? 0.85 : 1); canvas.width = Math.ceil(W * S); canvas.height = Math.ceil(H * S);
        var ctx = canvas.getContext('2d'); ctx.setTransform(S, 0, 0, S, 0, 0);
        var sc = { id: id, cfg: cfg, canvas: canvas, ctx: ctx, n: 0, animals: [], grains: [], particles: [], visible: true, t: Math.random() * 10, nextFeed: 1.6, feed: { phase: 'idle', t: 0, x: -40, thrown: false }, coinFx: [], butter: [], bubbles: [] };
        // static layers
        var back = mk(W, H, S), front = mk(W, H, S), bx = back.x, fx = front.x;
        sky(bx);
        var pond = null, water0 = null;
        if (id === 'chicken') {
            hills(bx, '#8FD05F', '#A9DB7B'); tree(bx, 318, 64, 1, '#4E9C34'); grassGround(bx, HORIZON, '#92D45F', '#6DB43E'); tufts(bx, 46, HORIZON + 8, 11);
            dirt(bx, 150, 124, 120, 34); fenceBack(bx, HORIZON - 8, 0, W); coop(bx, 30, HORIZON - 26); hay(bx, 262, HORIZON + 8, 1); hay(bx, 285, HORIZON + 14, 0.85);
            fenceFront(fx);
        } else if (id === 'cow') {
            hills(bx, '#86C957', '#9FD470'); tree(bx, 24, 66, 1.05, '#3F8E2E'); grassGround(bx, HORIZON, '#8CCF5A', '#67AE3A'); tufts(bx, 50, HORIZON + 8, 23);
            dirt(bx, 200, 126, 130, 34); fenceBack(bx, HORIZON - 8, 0, W); barn(bx, 240, HORIZON - 22); hay(bx, 20, HORIZON + 12, 1.1);
            fenceFront(fx);
        } else if (id === 'goat') {
            hills(bx, '#9BCB5E', '#B4D97A'); grassGround(bx, HORIZON, '#98CB5C', '#74AC3F'); tufts(bx, 46, HORIZON + 8, 31);
            // rocky hill slope on the right
            bx.fillStyle = 'rgba(120,130,110,.28)'; bx.beginPath(); bx.moveTo(210, HORIZON); bx.quadraticCurveTo(300, HORIZON - 4, W, HORIZON - 14); bx.lineTo(W, HORIZON + 30); bx.quadraticCurveTo(290, HORIZON + 34, 230, HORIZON + 20); bx.fill();
            dirt(bx, 140, 128, 110, 32); fenceBack(bx, HORIZON - 8, 0, W); shed(bx, 28, HORIZON - 20); rock(bx, 262, HORIZON + 20, 1.2); rock(bx, 292, HORIZON + 12, 0.9); rock(bx, 330, 150, 1.0); tree(bx, 340, 72, 0.9, '#5FA83F');
            fenceFront(fx);
        } else {
            // water scenes: bank + pond
            var isFish = id === 'fish';
            hills(bx, '#79C14F', '#93CF68'); tree(bx, 28, 70, 1.1, '#3F8E2E'); tree(bx, 62, 68, 0.85, '#4E9C34'); tree(bx, 330, 68, 1.05, '#3F8E2E');
            grassGround(bx, HORIZON, '#8CCF5A', '#6FB341'); tufts(bx, 26, HORIZON + 4, 41);
            var pcx = 190, pcy = isFish ? 124 : 122, prx = isFish ? 148 : 142, pry = isFish ? 44 : 40;
            sc.pond = { cx: pcx, cy: pcy, rx: prx, ry: pry };
            // sand rim
            pondShape(bx, pcx, pcy + 2, prx + 7, pry + 6); bx.fillStyle = '#D9C48E'; bx.fill(); bx.lineWidth = 1.5; bx.strokeStyle = INK; bx.stroke();
            // water body
            pondShape(bx, pcx, pcy, prx, pry); bx.fillStyle = lg(bx, 0, pcy - pry, 0, pcy + pry, [[0, '#7BD0F0'], [0.5, '#3FA8DC'], [1, isFish ? '#1F6FB0' : '#2E86C4']]); bx.fill(); bx.lineWidth = 1.4; bx.strokeStyle = 'rgba(20,60,100,.85)'; bx.stroke();
            // depth shading + shore highlight
            bx.save(); pondShape(bx, pcx, pcy, prx, pry); bx.clip();
            bx.fillStyle = rg(bx, pcx, pcy + 6, 10, prx, [[0, 'rgba(10,60,120,.28)'], [1, 'rgba(10,60,120,0)']]); bx.fillRect(0, 0, W, H);
            bx.fillStyle = 'rgba(255,255,255,.18)'; bx.fillRect(0, pcy - pry, W, 7);
            bx.restore();
            // stones around the pond
            rock(bx, pcx - prx - 4, pcy + 10, 0.8); rock(bx, pcx + prx + 2, pcy + 6, 0.9); rock(bx, pcx + 80, pcy + pry + 5, 0.7); reeds(bx, 322, 108); reeds(bx, pcx + prx - 14, pcy - 28);
            dockDraw(bx, 6, 104);
            if (isFish) { rock(bx, 250, pcy + pry + 6, 0.6); }
            fenceFront(fx);
            sc.lilies = isFish ? [[250, 102, 1.0, 0.3], [286, 118, 0.8, 1.2], [118, 138, 0.9, 2.2]] : [[236, 108, 1.1, 0.2], [286, 126, 0.9, 1.4], [132, 140, 1.0, 2.5], [96, 112, 0.7, 0.9]];
        }
        sc.back = back.c; sc.front = front.c;
        sc.skyOnly = null;
        // clouds
        sc.clouds = [{ x: 30, y: 16, s: 1, v: 3.2 }, { x: 170, y: 30, s: 0.7, v: 2.2 }, { x: 290, y: 12, s: 0.85, v: 2.7 }];
        // butterflies on land pens
        if (!water) sc.butter = [{ x: rnd(40, 300), y: rnd(90, 150), p: rnd(0, 6), c: '#FF8FB1' }, { x: rnd(40, 300), y: rnd(90, 150), p: rnd(0, 6), c: '#FFD84A' }];
        return sc;
    }

    // placement helpers
    function ground(sc) { return { x0: 24, x1: 336, y0: 96, y1: 158 }; }
    function inPond(sc, px, py, pad) { var p = sc.pond; var dx = (px - p.cx) / (p.rx - pad), dy = (py - p.cy) / (p.ry - pad * 0.6); return dx * dx + dy * dy < 1; }
    function randSpot(sc) {
        if (sc.cfg.water) { for (var i = 0; i < 40; i++) { var px = sc.pond.cx + rnd(-1, 1) * (sc.pond.rx - 24), py = sc.pond.cy + rnd(-1, 1) * (sc.pond.ry - 14); if (inPond(sc, px, py, 20)) return { x: px, y: py }; } return { x: sc.pond.cx, y: sc.pond.cy }; }
        var g = ground(sc); return { x: rnd(g.x0, g.x1), y: rnd(g.y0, g.y1) };
    }
    function addAnimal(sc, instant) {
        var spot = randSpot(sc);
        var a = { x: spot.x, y: spot.y, tx: spot.x, ty: spot.y, dir: Math.random() < .5 ? 1 : -1, st: 'idle', wait: rnd(0.2, 2), ph: rnd(0, 6), sp: rnd(sc.cfg.speed[0], sc.cfg.speed[1]), spawn: instant ? 1 : 0, peck: 0, grain: null, v: (Math.random() * 4) | 0, ang: rnd(0, TAU), turn: 0, tailP: rnd(0, 6) };
        sc.animals.push(a); return a;
    }
    function setCount(sc, n) {
        n = Math.max(0, Math.min(10, n | 0));
        var first = sc.n === 0 && sc.animals.length === 0;
        while (sc.animals.length < n) addAnimal(sc, first);
        while (sc.animals.length > n) sc.animals.pop();
        sc.n = n;
    }

    // ───────────────────────── feeding (NPC + food) ─────────────────────────
    function npcSpot(sc) { return sc.cfg.water ? { x: 40, y: sc.id === 'fish' ? 112 : 120 } : { x: 92, y: 118 }; }
    function feedZone(sc) { return sc.cfg.water ? { x: sc.pond.cx - 50, y: sc.pond.cy, rx: 70, ry: sc.pond.ry - 18 } : { x: 170, y: 126, rx: 70, ry: 20 }; }
    function throwFood(sc) {
        var z = feedZone(sc), n = sc.id === 'fish' ? 12 : sc.id === 'cow' ? 6 : 10, sp = npcSpot(sc);
        for (var i = 0; i < n; i++) {
            var tx = z.x + rnd(-1, 1) * z.rx, ty = z.y + rnd(-1, 1) * z.ry;
            sc.grains.push({ sx: sp.x + 16, sy: sp.y - 34, tx: tx, ty: ty, t: -i * 0.04, dur: rnd(0.55, 0.8), x: sp.x + 16, y: sp.y - 34, h: 0, landed: false, eaten: false, taken: 0, life: 0, r: rnd(1.4, 2.2), col: (Math.random() * 3) | 0, sink: rnd(8, 22) });
        }
    }
    function updateFeed(sc, dt) {
        var f = sc.feed, spot = npcSpot(sc);
        if (sc.n === 0) { f.phase = 'idle'; f.x = -40; return; }
        if (f.phase === 'idle') { sc.nextFeed -= dt; if (sc.nextFeed <= 0) { f.phase = 'in'; f.x = -34; f.t = 0; f.thrown = false; } }
        else if (f.phase === 'in') { f.x += 52 * dt; f.t += dt; if (f.x >= spot.x) { f.x = spot.x; f.phase = 'throw'; f.t = 0; } }
        else if (f.phase === 'throw') { f.t += dt; if (f.t > 0.55 && !f.thrown) { f.thrown = true; throwFood(sc); } if (f.t > 1.4) { f.phase = 'wait'; f.t = 0; } }
        else if (f.phase === 'wait') { f.t += dt; var left = 0; for (var i = 0; i < sc.grains.length; i++) if (!sc.grains[i].eaten) left++; if ((left === 0 && f.t > 1) || f.t > 9) { f.phase = 'out'; } }
        else if (f.phase === 'out') { f.x -= 52 * dt; if (f.x < -36) { f.phase = 'idle'; sc.nextFeed = rnd(9, 15); } }
    }
    function updateGrains(sc, dt) {
        for (var i = sc.grains.length - 1; i >= 0; i--) {
            var g = sc.grains[i];
            if (g.eaten) { g.life += dt; if (g.life > 0.35) sc.grains.splice(i, 1); continue; }
            g.t += dt;
            if (g.t < 0) continue;
            if (g.t < g.dur) { var k = g.t / g.dur; g.x = g.sx + (g.tx - g.sx) * k; g.y = g.sy + (g.ty - g.sy) * k; g.h = Math.sin(k * Math.PI) * 26; }
            else {
                g.landed = true; g.x = g.tx; g.h = 0; g.y = g.ty;
                if (sc.id === 'fish') { g.y = g.ty + Math.min(g.sink, (g.t - g.dur) * 12); }
                else if (sc.cfg.water) { g.y = g.ty + Math.sin(sc.t * 3 + g.tx) * 0.5; }
                if (g.t > 11) { g.eaten = true; }
            }
        }
    }

    // ───────────────────────── animal behaviour ─────────────────────────
    function nearestGrain(sc, a) {
        var best = null, bd = 1e9;
        for (var i = 0; i < sc.grains.length; i++) { var g = sc.grains[i]; if (g.eaten || !g.landed || (g.taken && g.taken !== a)) continue; var d = (g.x - a.x) * (g.x - a.x) + (g.y - a.y) * (g.y - a.y); if (d < bd) { bd = d; best = g; } }
        return best;
    }
    function updateAnimal(sc, a, dt) {
        var cfg = sc.cfg, t = sc.t;
        if (a.spawn < 1) a.spawn = Math.min(1, a.spawn + dt * 2.2);
        a.ph += dt;
        // look for food
        if ((a.st === 'idle' || a.st === 'walk') && !a.grain) { var g = nearestGrain(sc, a); if (g && (Math.random() < dt * 3)) { a.grain = g; g.taken = a; a.st = 'seek'; } }
        if (a.grain && a.grain.eaten) { a.grain = null; if (a.st === 'seek' || a.st === 'peck') a.st = 'idle'; }
        if (sc.id === 'fish') { updateFish(sc, a, dt); return; }
        var spd = a.st === 'seek' ? cfg.run : a.sp;
        if (a.st === 'idle') { a.wait -= dt; if (a.wait <= 0) { var s = randSpot(sc); a.tx = s.x; a.ty = s.y; a.st = 'walk'; } a.peck = Math.max(0, a.peck - dt * 3); }
        else if (a.st === 'walk' || a.st === 'seek') {
            if (a.st === 'seek' && a.grain) { a.tx = a.grain.x - a.dir * 6; a.ty = a.grain.y; }
            var dx = a.tx - a.x, dy = a.ty - a.y, d = Math.sqrt(dx * dx + dy * dy);
            if (d < 2.5) { if (a.st === 'seek' && a.grain) { a.st = 'peck'; a.pt = 0; } else { a.st = 'idle'; a.wait = rnd(0.6, 3); } }
            else { var sx = dx / d * spd * dt, sy = dy / d * spd * dt * 0.8; if (Math.abs(dx) > 1.5) a.dir = dx > 0 ? 1 : -1; a.x += sx; a.y += sy; }
        } else if (a.st === 'peck') {
            a.pt += dt; a.peck = Math.abs(Math.sin(a.pt * 11));
            if (a.pt > 1.0) { if (a.grain) { a.grain.eaten = true; a.grain.life = 0; } a.grain = null; a.st = 'idle'; a.wait = rnd(0.3, 1.2); }
        }
        if (cfg.water) {   // swimmers stay inside the pond
            if (!inPond(sc, a.x, a.y, 14)) { var ddx = sc.pond.cx - a.x, ddy = sc.pond.cy - a.y, dd = Math.sqrt(ddx * ddx + ddy * ddy) || 1; a.x += ddx / dd * 20 * dt; a.y += ddy / dd * 20 * dt; if (a.st === 'walk') { var s2 = randSpot(sc); a.tx = s2.x; a.ty = s2.y; } }
        }
    }
    function updateFish(sc, a, dt) {
        var p = sc.pond;
        // pick a heading target
        var spd = a.st === 'seek' ? sc.cfg.run : a.sp;
        if (a.st === 'seek' && a.grain) { a.tx = a.grain.x; a.ty = a.grain.y; }
        else if (a.st === 'idle' || a.st === 'walk') { a.wait -= dt; if (a.wait <= 0 || (Math.abs(a.tx - a.x) < 4 && Math.abs(a.ty - a.y) < 4)) { var s = randSpot(sc); a.tx = s.x; a.ty = s.y; a.wait = rnd(2, 5); a.st = 'walk'; } }
        var want = Math.atan2(a.ty - a.y, a.tx - a.x), diff = ((want - a.ang + Math.PI * 3) % TAU) - Math.PI;
        a.ang += clamp(diff, -3.2 * dt, 3.2 * dt);
        var d = Math.sqrt((a.tx - a.x) * (a.tx - a.x) + (a.ty - a.y) * (a.ty - a.y));
        if (a.st === 'seek' && a.grain && d < 5) { a.grain.eaten = true; a.grain.life = 0; sc.ripples = sc.ripples || []; sc.ripples.push({ x: a.grain.x, y: Math.min(a.grain.y, sc.pond.cy - 6), r: 2, a: 0.8 }); a.grain = null; a.st = 'walk'; a.wait = rnd(1, 3); }
        var move = Math.min(spd, d * 3 + 8);
        a.x += Math.cos(a.ang) * move * dt; a.y += Math.sin(a.ang) * move * dt * 0.8;
        if (!inPond(sc, a.x, a.y, 14)) { a.ang = Math.atan2(p.cy - a.y, p.cx - a.x); a.x += Math.cos(a.ang) * 22 * dt; a.y += Math.sin(a.ang) * 22 * dt; }
        a.dir = Math.cos(a.ang) >= 0 ? 1 : -1; a.tailP += dt * (6 + move * 0.18);
    }

    // ───────────────────────── drawing ─────────────────────────
    function drawCloud(x, c) {
        x.fillStyle = 'rgba(255,255,255,.92)'; var s = c.s;
        x.beginPath(); x.arc(c.x, c.y, 8 * s, 0, TAU); x.arc(c.x + 10 * s, c.y - 4 * s, 10 * s, 0, TAU); x.arc(c.x + 21 * s, c.y, 8 * s, 0, TAU); x.arc(c.x + 10 * s, c.y + 3 * s, 9 * s, 0, TAU); x.fill();
    }
    function drawAnimal(sc, x, a) {
        var cfg = sc.cfg, sp = cfg.sp(), k = cfg.k, t = sc.t;
        var sk = k * (0.8 + 0.4 * clamp((a.y - 90) / 70, 0, 1)); if (cfg.water) sk = k;
        var ease = a.spawn >= 1 ? 1 : (1 + 2.7 * Math.pow(a.spawn - 1, 3) + 1.7 * Math.pow(a.spawn - 1, 2));
        var moving = a.st === 'walk' || a.st === 'seek';
        var bob = moving ? Math.abs(Math.sin(a.ph * (a.st === 'seek' ? 16 : 9))) * 2.6 * sk : Math.sin(a.ph * 2) * 0.35;
        var tilt = moving ? Math.sin(a.ph * (a.st === 'seek' ? 16 : 9)) * 0.06 : 0;
        var breathe = 1 + Math.sin(a.ph * 2.2) * 0.012;
        var rot = tilt + a.peck * cfg.peck * 0.5;
        if (cfg.water) {
            // ripples under swimmers + waterline
            var wy = a.y + 2 + Math.sin(t * 2 + a.x) * 0.6;
            x.strokeStyle = 'rgba(255,255,255,.55)'; x.lineWidth = 1; x.beginPath(); x.ellipse(a.x, wy, 24 * sk * ease, 6 * sk * ease, 0, 0, TAU); x.stroke();
            x.strokeStyle = 'rgba(255,255,255,.25)'; x.beginPath(); x.ellipse(a.x, wy, 31 * sk * ease, 8.5 * sk * ease, 0, 0, TAU); x.stroke();
            x.save(); x.translate(a.x, a.y - 1 + Math.sin(a.ph * 1.6) * 0.8); x.scale(a.dir * sk * ease, sk * ease * breathe); x.rotate(rot * a.dir);
            // clip the lower body so it sits IN the water
            x.drawImage(sp.c, 0, 0, sp.c.width, sp.c.height * 0.86, -cfg.ax, -cfg.ay, sp.w, sp.h * 0.86);
            x.restore();
            x.fillStyle = 'rgba(70,160,215,.5)'; x.beginPath(); x.ellipse(a.x, wy + 0.5, 21 * sk * ease, 4 * sk * ease, 0, 0, TAU); x.fill();
            return;
        }
        // shadow
        x.fillStyle = 'rgba(30,50,10,.22)'; x.beginPath(); x.ellipse(a.x + (a.dir * 1.5), a.y + 1, cfg.shadow * sk * ease * (1 - bob * 0.02), cfg.shadow * 0.28 * sk * ease, 0, 0, TAU); x.fill();
        x.save(); x.translate(a.x, a.y - bob); x.scale(a.dir * sk * ease, sk * ease * breathe); x.rotate(rot * a.dir);
        x.drawImage(sp.c, -cfg.ax, -cfg.ay, sp.w, sp.h); x.restore();
    }
    function drawFish(sc, x, a) {
        var sp = fishSprite(a.v), tl = fishTail(a.v), sk = sc.cfg.k * (0.92 + (a.v % 3) * 0.07);
        var wob = Math.sin(a.tailP);
        var depth = Math.max(0, (a.y - (sc.pond.cy - sc.pond.ry + 8)) / (sc.pond.ry * 1.2));
        x.save(); x.globalAlpha = 0.9; x.translate(a.x, a.y);
        x.scale(a.dir * sk, sk); x.rotate(Math.sin(a.tailP * 0.5) * 0.06 + (Math.sin(a.ang) * a.dir) * 0.35);
        // tail pivots at the back of the body
        x.save(); x.translate(-20, 0); x.rotate(wob * 0.42); x.drawImage(tl.c, -20, -14, tl.w, tl.h); x.restore();
        x.drawImage(sp.c, -25, -14, sp.w, sp.h);
        x.restore();
        // soft tint to push the fish "under" the water surface
        x.fillStyle = 'rgba(30,110,180,' + (0.08 + depth * 0.12) + ')'; x.beginPath(); x.ellipse(a.x, a.y, 20 * sk, 10 * sk, 0, 0, TAU); x.fill();
    }
    function drawGrain(sc, x, g) {
        if (g.t < 0) return;
        var fade = g.eaten ? Math.max(0, 1 - g.life / 0.35) : (g.landed && sc.id === 'fish' ? Math.max(0.2, 1 - (g.t - g.dur) / 10) : 1);
        x.globalAlpha = fade; var py = g.y - g.h, f = sc.cfg.food;
        if (f === 'grain') { ell(x, g.x, py, g.r, g.r * 0.7, g.col ? '#F6D56B' : '#E9B93F', 'rgba(90,60,10,.6)', 0.6); }
        else if (f === 'hay') { x.fillStyle = '#E3B24A'; x.strokeStyle = 'rgba(90,60,10,.6)'; x.lineWidth = 0.7; x.save(); x.translate(g.x, py); x.rotate(g.col * 0.7); x.fillRect(-4, -1.2, 8, 2.4); x.strokeRect(-4, -1.2, 8, 2.4); x.restore(); }
        else if (f === 'leaf') { ell(x, g.x, py, 3.4, 1.8, g.col ? '#5FB94A' : '#3F9E3A', 'rgba(20,70,20,.7)', 0.7, g.col * 0.8); }
        else if (f === 'bread') { ell(x, g.x, py, 2.6, 2, '#F2D9A0', 'rgba(110,70,20,.7)', 0.7); }
        else { ell(x, g.x, py, 1.8, 1.8, g.col ? '#C98A4B' : '#A9692E', 'rgba(60,30,5,.7)', 0.6); }
        x.globalAlpha = 1;
    }
    function drawNpc(sc, x) {
        var f = sc.feed; if (f.phase === 'idle' || sc.n === 0) return;
        var im = npcImage(sc.cfg.npc); if (!im.__ok) return;
        var sp = npcSpot(sc), h = 50, w = im.naturalWidth * (h / im.naturalHeight);
        var walking = f.phase === 'in' || f.phase === 'out';
        var bob = walking ? Math.abs(Math.sin(sc.t * 9)) * 3 : 0, lean = walking ? Math.sin(sc.t * 9) * 0.05 : 0;
        var dir = f.phase === 'out' ? -1 : 1, y = sp.y;
        if (f.phase === 'throw') { var k = clamp(f.t / 0.55, 0, 1); lean = -0.18 * Math.sin(k * Math.PI) ; bob = -1 * Math.sin(k * Math.PI); }
        x.fillStyle = 'rgba(30,50,10,.25)'; x.beginPath(); x.ellipse(f.x, y + 1, 12, 3.4, 0, 0, TAU); x.fill();
        x.save(); x.translate(f.x, y - bob); x.scale(dir, 1); x.rotate(lean * dir); x.drawImage(im, -w / 2, -h, w, h); x.restore();
        if (f.phase === 'throw' && f.t < 1.3) { x.font = '13px sans-serif'; x.textAlign = 'center'; x.globalAlpha = clamp(1.3 - f.t, 0, 1); x.fillText(sc.id === 'fish' ? '🍤' : sc.id === 'cow' ? '🌾' : sc.id === 'goose' ? '🍞' : sc.id === 'goat' ? '🥬' : '🌾', f.x + 4, y - h - 6 - f.t * 8); x.globalAlpha = 1; }
    }
    function drawEmptySign(sc, x) {
        var cx = W / 2, cy = 128;
        x.fillStyle = 'rgba(30,50,10,.22)'; x.beginPath(); x.ellipse(cx, cy + 22, 34, 5, 0, 0, TAU); x.fill();
        rr(x, cx - 3, cy - 4, 6, 28, 1.5, '#8A5A2B', INK, 1.2);
        rr(x, cx - 52, cy - 30, 104, 32, 4, lg(x, 0, cy - 30, 0, cy + 2, [[0, '#E9C38B'], [1, '#C79458']]), INK, 1.6);
        x.fillStyle = INK; x.font = "700 12px 'Silkscreen', 'Nunito', sans-serif"; x.textAlign = 'center'; x.textBaseline = 'middle';
        x.fillText('EMPTY PEN', cx, cy - 20); x.font = "800 10.5px 'Nunito', sans-serif"; x.fillText('Buy in Market ' + (LOOK[sc.id] || ''), cx, cy - 7); x.textBaseline = 'alphabetic';
    }
    function drawWater(sc, x) {
        var p = sc.pond, t = sc.t;
        x.save(); pondShape(x, p.cx, p.cy, p.rx, p.ry); x.clip();
        // moving light streaks
        for (var i = 0; i < 9; i++) { var px = ((i * 47 + t * (5 + i % 3 * 2)) % (p.rx * 2 + 60)) + p.cx - p.rx - 30, py = p.cy - p.ry + 8 + (i * 13) % (p.ry * 1.7); x.fillStyle = 'rgba(255,255,255,' + (0.1 + 0.08 * Math.sin(t * 2 + i)) + ')'; x.beginPath(); x.ellipse(px, py, 16 + i % 3 * 5, 1.5, 0, 0, TAU); x.fill(); }
        // lily pads
        var L = sc.lilies; for (var j = 0; j < L.length; j++) { lily(x, L[j][0], L[j][1] + Math.sin(t * 1.3 + j) * 0.8, L[j][2], L[j][3] + Math.sin(t * 0.5 + j) * 0.08); }
        // ripples (from eating)
        var R = sc.ripples || []; for (var r = R.length - 1; r >= 0; r--) { var q = R[r]; q.r += 22 * 0.016; q.a -= 0.016 * 0.9; if (q.a <= 0) { R.splice(r, 1); continue; } x.strokeStyle = 'rgba(255,255,255,' + q.a + ')'; x.lineWidth = 1.1; x.beginPath(); x.ellipse(q.x, q.y, q.r * 2, q.r * 0.7, 0, 0, TAU); x.stroke(); }
        x.restore();
    }
    function render(sc, dt) {
        var x = sc.ctx, t = sc.t; x.clearRect(0, 0, W, H);
        // sky + clouds
        x.fillStyle = lg(x, 0, 0, 0, HORIZON + 10, [[0, '#7CC8F2'], [1, '#D6F1FF']]); x.fillRect(0, 0, W, HORIZON + 12);
        for (var i = 0; i < sc.clouds.length; i++) { var c = sc.clouds[i]; c.x += c.v * dt; if (c.x > W + 40) c.x = -50; drawCloud(x, c); }
        x.drawImage(sc.back, 0, 0, W, H);
        if (sc.cfg.water) drawWater(sc, x);
        // ripples / bubbles for fish eating handled in drawWater
        // depth-sorted draw list
        var list = [];
        for (var a = 0; a < sc.animals.length; a++) list.push({ y: sc.animals[a].y, a: sc.animals[a], k: 'a' });
        var f = sc.feed; if (f.phase !== 'idle' && sc.n > 0) list.push({ y: npcSpot(sc).y, k: 'n' });
        list.sort(function (p, q) { return p.y - q.y; });
        // food on the ground / water first (under animals)
        for (var g = 0; g < sc.grains.length; g++) { var gr = sc.grains[g]; if (gr.landed || gr.eaten) drawGrain(sc, x, gr); }
        for (var l = 0; l < list.length; l++) { if (list[l].k === 'n') drawNpc(sc, x); else if (sc.id === 'fish') drawFish(sc, x, list[l].a); else drawAnimal(sc, x, list[l].a); }
        for (var g2 = 0; g2 < sc.grains.length; g2++) { var gg = sc.grains[g2]; if (!gg.landed && !gg.eaten) drawGrain(sc, x, gg); }
        // butterflies
        for (var b = 0; b < sc.butter.length; b++) { var bf = sc.butter[b]; bf.p += dt * 3; bf.x += Math.sin(bf.p * 0.7) * 14 * dt + 6 * dt; bf.y += Math.cos(bf.p * 0.9) * 10 * dt; if (bf.x > W + 10) bf.x = -10; bf.y = clamp(bf.y, 80, 150); var fl = Math.abs(Math.sin(bf.p * 6)); x.fillStyle = bf.c; x.strokeStyle = INK; x.lineWidth = 0.6; x.beginPath(); x.ellipse(bf.x - 1.8 * fl, bf.y, 2.2 * fl + 0.4, 2.6, -0.4, 0, TAU); x.ellipse(bf.x + 1.8 * fl, bf.y, 2.2 * fl + 0.4, 2.6, 0.4, 0, TAU); x.fill(); x.stroke(); }
        x.drawImage(sc.front, 0, 0, W, H);
        if (sc.n === 0) drawEmptySign(sc, x);
        // coin burst after a collect
        for (var q = sc.coinFx.length - 1; q >= 0; q--) { var cf = sc.coinFx[q]; cf.t += dt; if (cf.t < 0) continue; if (cf.t > 1.1) { sc.coinFx.splice(q, 1); continue; } var kk = cf.t / 1.1; x.globalAlpha = 1 - kk * kk; var cy = cf.y - kk * 42; ell(x, cf.x, cy, 5 * (1 - 0.3 * kk), 5, '#FCDB05', INK, 1.2); ell(x, cf.x, cy, 2.4, 2.4, null, 'rgba(160,110,0,.8)', 1); x.globalAlpha = 1; }
    }
    function step(sc, dt) {
        sc.t += dt;
        updateFeed(sc, dt); updateGrains(sc, dt);
        for (var i = 0; i < sc.animals.length; i++) updateAnimal(sc, sc.animals[i], dt);
        // release grains that nobody can reach any more
        for (var g = 0; g < sc.grains.length; g++) { var gr = sc.grains[g]; if (gr.taken && (!gr.taken.grain || gr.taken.grain !== gr)) gr.taken = 0; }
    }

    // ───────────────────────── loop ─────────────────────────
    var io = null;
    try { io = new IntersectionObserver(function (es) { es.forEach(function (e) { var sc = e.target.__scene; if (sc) sc.visible = e.isIntersecting; }); }, { threshold: 0.01 }); } catch (e) { io = null; }
    var acc = 0;
    function frame(ts) {
        if (!running) return;
        loopId = requestAnimationFrame(frame);
        var dt = Math.min(0.05, (ts - last) / 1000 || 0.016); last = ts;
        if (LOW) { acc += dt; if (acc < 1 / 30) return; dt = acc; acc = 0; }
        for (var i = 0; i < order.length; i++) { var sc = scenes[order[i]]; if (sc && sc.mounted && sc.visible) { step(sc, dt); render(sc, dt); } }
    }
    function start() { if (running) return; running = true; last = performance.now(); loopId = requestAnimationFrame(frame); }
    function stop() { running = false; if (loopId) cancelAnimationFrame(loopId); loopId = 0; for (var k in scenes) scenes[k].mounted = false; }
    document.addEventListener('visibilitychange', function () { if (document.hidden) { if (running) { running = false; cancelAnimationFrame(loopId); window.__fsResume = true; } } else if (window.__fsResume) { window.__fsResume = false; start(); } });

    window.FarmScene = {
        mount: function (id, holder, n) {
            if (!ANIMAL[id] || !holder) return;
            var sc = scenes[id] || (scenes[id] = createScene(id));
            if (sc.canvas.parentNode !== holder) { holder.innerHTML = ''; holder.appendChild(sc.canvas); }
            sc.canvas.__scene = sc; if (io) io.observe(sc.canvas);
            setCount(sc, n); sc.mounted = true; sc.visible = true;
            render(sc, 0);   // first frame right away (no empty box while the loop starts)
            start();
        },
        stop: stop,
        burst: function () {
            for (var k in scenes) { var sc = scenes[k]; if (!sc.mounted) continue; for (var i = 0; i < Math.min(6, sc.animals.length * 2); i++) { var a = sc.animals[i % Math.max(1, sc.animals.length)]; if (a) sc.coinFx.push({ x: a.x + rnd(-8, 8), y: a.y - 16, t: -i * 0.07 }); } }
        },
        icon: function (id) {
            var cfg = ANIMAL[id]; if (!cfg) return '';
            if (ICONS[id]) return ICONS[id];
            var m = mk(64, 64, 2);
            if (id === 'fish') { var sp = fishSprite(0), tl = fishTail(0); m.x.save(); m.x.translate(32, 32); m.x.scale(1.15, 1.15); m.x.drawImage(tl.c, -40, -14, tl.w, tl.h); m.x.drawImage(sp.c, -25, -14, sp.w, sp.h); m.x.restore(); }
            else { var s2 = (id === 'goose' ? swanSprite(false) : cfg.sp()); var sc2 = Math.min(56 / s2.w, 56 / s2.h); m.x.drawImage(s2.c, 32 - s2.w * sc2 / 2, 60 - s2.h * sc2, s2.w * sc2, s2.h * sc2); }
            return (ICONS[id] = m.c.toDataURL('image/png'));
        },
    };
})();
