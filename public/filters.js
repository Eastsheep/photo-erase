'use strict';
// 濾鏡調色：純前端、不用 AI。預覽用縮小圖即時算，儲存時用原圖完整像素分段算圖。
// 注意：app.js、layers.js 共用同一個全域，這裡全部包在函式裡，只對外開放 FX。
const FX = (() => {
  const PREVIEW_LONG = 1600;     // 預覽圖長邊
  const CANVAS_AREA = 16e6;      // iPhone Safari 單張畫布上限，超過改分段編碼
  const STRIP_PX = 2e6;          // 分段算圖每段像素數

  // 調整項目：k 是參數名，min/max 是滑桿範圍
  const ADJ = [
    { k: 'exp', name: '曝光', min: -100, max: 100 },
    { k: 'con', name: '對比', min: -100, max: 100 },
    { k: 'hi', name: '亮部', min: -100, max: 100 },
    { k: 'sh', name: '陰影', min: -100, max: 100 },
    { k: 'temp', name: '色溫', min: -100, max: 100 },
    { k: 'tint', name: '色調', min: -100, max: 100 },
    { k: 'sat', name: '飽和度', min: -100, max: 100 },
    { k: 'vib', name: '自然飽和', min: -100, max: 100 },
    { k: 'clar', name: '清晰度', min: -100, max: 100 },
    { k: 'sharp', name: '銳利度', min: 0, max: 100 },
    { k: 'fade', name: '褪色', min: 0, max: 100 },
    { k: 'vig', name: '暗角', min: -100, max: 100 },
    { k: 'grain', name: '顆粒', min: 0, max: 100 },
  ];
  // 濾鏡：數值同調整滑桿的尺度（-100~100）；bw／sepia 為 0~100；sR..hB 是陰影／亮部分離色調（-100~100）
  const PRESETS = [
    { id: 'none', name: '原圖', p: {} },
    { id: 'vivid', name: '鮮明', p: { con: 18, sat: 22, vib: 25, clar: 12 } },
    { id: 'warm', name: '暖陽', p: { temp: 35, exp: 4, vib: 10, hR: 12, hG: 6 } },
    { id: 'cool', name: '冷藍', p: { temp: -35, tint: -5, con: 8, sB: 10 } },
    { id: 'japan', name: '日系清新', p: { exp: 14, con: -18, sh: 30, sat: -12, temp: -10, tint: -6, fade: 18, hG: 4, hB: 6 } },
    { id: 'cream', name: '奶油', p: { exp: 8, con: -12, temp: 18, sat: -15, fade: 30, hR: 8, hG: 5 } },
    { id: 'film', name: '底片', p: { con: 10, sat: -10, fade: 25, sG: 8, sB: 4, hR: 10, hG: 6, grain: 30, vig: 15 } },
    { id: 'retro', name: '復古', p: { con: -8, sat: -30, temp: 22, fade: 35, sepia: 25, vig: 35, grain: 20 } },
    { id: 'tealorange', name: '電影青橙', p: { con: 16, sat: 8, sR: -14, sG: 4, sB: 16, hR: 16, hG: 6, hB: -12, vig: 20 } },
    { id: 'sunset', name: '夕陽', p: { temp: 45, tint: 12, con: 10, sat: 12, hR: 14, hG: 2, sB: 6 } },
    { id: 'forest', name: '森林', p: { tint: -18, con: 8, sat: 6, sG: 8, hG: 4, temp: -6, clar: 15 } },
    { id: 'pink', name: '粉嫩', p: { exp: 8, tint: 20, temp: 8, con: -10, fade: 15, hR: 10, hB: 8 } },
    { id: 'night', name: '夜城', p: { temp: -25, con: 22, sh: 10, hi: -15, sB: 14, hR: 12, hB: 10, vig: 25, clar: 15 } },
    { id: 'polaroid', name: '拍立得', p: { con: -10, fade: 28, temp: 10, sG: 8, hR: 8, hG: 6, sat: -8, vig: 18 } },
    { id: 'drama', name: '戲劇', p: { con: 28, clar: 40, sat: -25, hi: -20, sh: 15, vig: 35 } },
    { id: 'mono', name: '黑白', p: { bw: 100, con: 10 } },
    { id: 'noir', name: '經典黑白', p: { bw: 100, con: 40, clar: 25, vig: 30, grain: 35 } },
    { id: 'sepia', name: '棕褐', p: { sepia: 100, con: 6, fade: 10, vig: 20 } },
  ];
  const DONE_KEYS = [...ADJ.map(a => a.k), 'bw', 'sepia', 'sR', 'sG', 'sB', 'hR', 'hG', 'hB'];

  const F = {
    img: null, url: '', W: 0, H: 0,
    prev: null, pw: 0, ph: 0, pdC: null, pdS: null, out: null,
    preset: 'none', amt: 100, user: {}, adj: 'exp', dirty: false, raf: 0, showOrig: false, saving: false,
  };
  const view = $('#fxView'), vx = view.getContext('2d');

  // ---------- 演算法 ----------
  function params() {
    const pr = (PRESETS.find(p => p.id === F.preset) || PRESETS[0]).p, k = F.amt / 100, o = {};
    for (const key of DONE_KEYS) o[key] = ((pr[key] || 0) * k + (F.user[key] || 0)) / 100;
    return o;
  }
  function presetParams(id) { const pr = PRESETS.find(p => p.id === id).p, o = {}; for (const key of DONE_KEYS) o[key] = (pr[key] || 0) / 100; return o; }
  const radii = long => ({ rc: Math.max(2, Math.round(long * 0.01)), rs: Math.max(1, Math.round(long * 0.0007)) });

  // 兩次方框模糊（近似高斯），邊界夾住
  function boxPass(src, dst, w, h, r, horiz) {
    const n = horiz ? w : h, m = horiz ? h : w, step = horiz ? 1 : w, line = horiz ? w : 1, inv = 1 / (2 * r + 1);
    for (let j = 0; j < m; j++) {
      const o = j * line; let acc = 0;
      for (let i = -r; i <= r; i++) acc += src[o + Math.min(n - 1, Math.max(0, i)) * step];
      for (let i = 0; i < n; i++) {
        dst[o + i * step] = acc * inv;
        acc += src[o + Math.min(n - 1, i + r + 1) * step] - src[o + Math.max(0, i - r) * step];
      }
    }
  }
  function blur(lum, w, h, r) {
    const a = new Float32Array(lum.length), b = new Float32Array(lum.length);
    boxPass(lum, a, w, h, r, true); boxPass(a, b, w, h, r, false);
    boxPass(b, a, w, h, r, true); boxPass(a, b, w, h, r, false);
    return b;
  }
  function lumOf(d, n) { const l = new Float32Array(n); for (let i = 0, j = 0; i < n; i++, j += 4) l[i] = (0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]) / 255; return l; }
  // 細節層 = 亮度 − 模糊亮度（清晰度用大半徑、銳利度用小半徑）
  function details(d, w, h, long, need) {
    const n = w * h, lum = lumOf(d, n), { rc, rs } = radii(long);
    let dC = null, dS = null;
    if (need.c) { dC = blur(lum, w, h, rc); for (let i = 0; i < n; i++) dC[i] = lum[i] - dC[i]; }
    if (need.s) { dS = blur(lum, w, h, rs); for (let i = 0; i < n; i++) dS[i] = lum[i] - dS[i]; }
    return { dC, dS };
  }
  const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  function noise(x, y) {
    let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
    return (h >>> 0) / 4294967296 - 0.5;
  }
  // 套用到一段像素：src 從第 r0 列開始輸出 rows 列到 dst；gy 是第一列在整張圖的 y；GW/GH 是整張圖尺寸
  function apply(src, dst, w, r0, rows, gy, GW, GH, P, dC, dS) {
    const exm = Math.pow(2, P.exp * 1.6), con = 1 + P.con * (P.con > 0 ? 0.9 : 0.7);
    const tR = 1 + P.temp * 0.22 + P.tint * 0.04, tG = 1 - P.tint * 0.16, tB = 1 - P.temp * 0.22 + P.tint * 0.04;
    const fadeA = P.fade * 0.14, fadeM = 1 - P.fade * 0.22;
    const sepA = Math.min(1, P.sepia), bwA = Math.min(1, P.bw);
    const sR = P.sR * 0.25, sG = P.sG * 0.25, sB = P.sB * 0.25, hR = P.hR * 0.25, hG = P.hG * 0.25, hB = P.hB * 0.25;
    const split = sR || sG || sB || hR || hG || hB;
    const clar = P.clar * 1.4, sharp = P.sharp * 3, vig = P.vig, grain = P.grain * 0.16;
    const sx = 1 / GW, sy = 1 / GH, ar = GW / GH;
    for (let r = 0; r < rows; r++) {
      const yy = gy + r, ny = (yy * sy - 0.5) * (ar < 1 ? 1 : 1 / ar) * 2;
      let si = (r0 + r) * w * 4, di = r * w * 4, li = (r0 + r) * w;
      for (let x = 0; x < w; x++, si += 4, di += 4, li++) {
        let R = src[si] / 255 * tR * exm, G = src[si + 1] / 255 * tG * exm, B = src[si + 2] / 255 * tB * exm;
        let l = 0.299 * R + 0.587 * G + 0.114 * B;
        // 亮部／陰影
        let d = 0;
        if (P.sh) d += P.sh * 0.32 * (1 - smooth(0, 0.6, l));
        if (P.hi) d += P.hi * 0.32 * smooth(0.45, 1, l);
        // 清晰度（中間調局部對比）與銳利度
        if (dC) d += clar * dC[li] * (0.25 + 3 * l * (1 - l));
        if (dS) d += sharp * dS[li];
        if (d) { R += d; G += d; B += d; }
        // 對比
        if (con !== 1) { R = (R - 0.5) * con + 0.5; G = (G - 0.5) * con + 0.5; B = (B - 0.5) * con + 0.5; }
        l = 0.299 * R + 0.587 * G + 0.114 * B;
        // 飽和度＋自然飽和（越不飽和的顏色加越多）
        if (P.sat || P.vib) {
          const mx = Math.max(R, G, B), mn = Math.min(R, G, B), cs = Math.min(1, mx - mn);
          const f = Math.max(0, 1 + P.sat + P.vib * (1 - cs) * 1.3);
          R = l + (R - l) * f; G = l + (G - l) * f; B = l + (B - l) * f;
        }
        // 分離色調
        if (split) {
          const lc = Math.min(1, Math.max(0, l)), ws = (1 - lc) * (1 - lc), wh = lc * lc;
          R += sR * ws + hR * wh; G += sG * ws + hG * wh; B += sB * ws + hB * wh;
        }
        // 黑白／棕褐
        if (bwA || sepA) {
          const g = 0.299 * R + 0.587 * G + 0.114 * B;
          if (bwA) { R += (g - R) * bwA; G += (g - G) * bwA; B += (g - B) * bwA; }
          if (sepA) { R += (g * 1.07 + 0.02 - R) * sepA; G += (g * 0.86 + 0.01 - G) * sepA; B += (g * 0.62 - B) * sepA; }
        }
        // 褪色：黑色變灰、白色略降
        if (fadeA) { R = R * fadeM + fadeA; G = G * fadeM + fadeA; B = B * fadeM + fadeA; }
        // 暗角（負值為白色暈影）
        if (vig) {
          const nx = (x * sx - 0.5) * (ar > 1 ? 1 : ar) * 2, w2 = smooth(0.35, 1.6, nx * nx + ny * ny);
          if (vig > 0) { const m = 1 - vig * 0.85 * w2; R *= m; G *= m; B *= m; }
          else { const m = -vig * 0.8 * w2; R += (1 - R) * m; G += (1 - G) * m; B += (1 - B) * m; }
        }
        // 顆粒（依整張圖座標，預覽與輸出一致）
        if (grain) { const n = noise(x, yy) * grain; R += n; G += n; B += n; }
        dst[di] = R * 255; dst[di + 1] = G * 255; dst[di + 2] = B * 255; dst[di + 3] = src[si + 3];
      }
    }
  }

  // ---------- 開啟 / 關閉 ----------
  function open(file) {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      F.img = img; F.url = url; F.W = img.naturalWidth; F.H = img.naturalHeight;
      const k = Math.min(1, PREVIEW_LONG / Math.max(F.W, F.H));
      F.pw = Math.max(1, Math.round(F.W * k)); F.ph = Math.max(1, Math.round(F.H * k));
      const c = canvas(F.pw, F.ph), x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, F.pw, F.ph);
      F.prev = x.getImageData(0, 0, F.pw, F.ph); F.out = new ImageData(F.pw, F.ph);
      const dd = details(F.prev.data, F.pw, F.ph, Math.max(F.pw, F.ph), { c: true, s: true }); F.pdC = dd.dC; F.pdS = dd.dS;
      view.width = F.pw; view.height = F.ph;
      F.preset = store.get('pe.fxPreset', 'none'); if (!PRESETS.some(p => p.id === F.preset)) F.preset = 'none';
      F.amt = 100; F.user = {}; F.dirty = false; F.showOrig = false;
      S.mode = 'filter'; showScreen('filter'); setTab('presets');
      buildPresets(c); buildAdj(); syncUI(); draw();
      $('#fxCoach').classList.remove('fade'); clearTimeout(F.coachT); F.coachT = setTimeout(() => $('#fxCoach').classList.add('fade'), 3500);
    };
    img.onerror = () => { URL.revokeObjectURL(url); toast('無法讀取這張圖片'); };
    img.src = url;
  }
  function reset() {
    if (F.url) URL.revokeObjectURL(F.url);
    F.img = null; F.url = ''; F.prev = F.out = F.pdC = F.pdS = null; F.dirty = false;
    view.width = view.height = 1; $('#fxPresets').innerHTML = '';
  }

  // ---------- 預覽 ----------
  function draw() { if (!F.raf) F.raf = requestAnimationFrame(paint); }
  function paint() {
    F.raf = 0; if (!F.prev) return;
    if (F.showOrig) { vx.putImageData(F.prev, 0, 0); return; }
    const P = params();
    apply(F.prev.data, F.out.data, F.pw, 0, F.ph, 0, F.pw, F.ph, P, P.clar ? F.pdC : null, P.sharp ? F.pdS : null);
    vx.putImageData(F.out, 0, 0);
  }
  function buildPresets(srcCanvas) {
    // 縮圖：從預覽圖中央裁正方形
    const T = 120, s = Math.min(srcCanvas.width, srcCanvas.height), c = canvas(T, T), x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(srcCanvas, (srcCanvas.width - s) / 2, (srcCanvas.height - s) / 2, s, s, 0, 0, T, T);
    const base = x.getImageData(0, 0, T, T), dd = details(base.data, T, T, T * 4, { c: true, s: false });
    const box = $('#fxPresets'); box.innerHTML = '';
    for (const pr of PRESETS) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'fxp'; b.dataset.fx = pr.id;
      const tc = canvas(T, T), out = new ImageData(T, T), P = presetParams(pr.id);
      apply(base.data, out.data, T, 0, T, 0, T, T, P, P.clar ? dd.dC : null, null);
      tc.getContext('2d').putImageData(out, 0, 0);
      b.append(tc); const sp = document.createElement('span'); sp.textContent = pr.name; b.append(sp);
      b.onclick = () => {
        if (F.preset === pr.id) return;
        F.preset = pr.id; F.amt = 100; F.dirty = true; store.set('pe.fxPreset', pr.id); syncUI(); draw();
      };
      box.append(b);
    }
  }
  function buildAdj() {
    const box = $('#fxAdjChips'); box.innerHTML = '';
    for (const a of ADJ) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.dataset.adj = a.k; b.textContent = a.name;
      b.onclick = () => { F.adj = a.k; syncUI(); };
      box.append(b);
    }
  }
  function syncUI() {
    $$('#fxPresets .fxp').forEach(b => b.classList.toggle('on', b.dataset.fx === F.preset));
    const on = $('#fxPresets .fxp.on'); on?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    $('#fxAmt').value = F.amt; $('#fxAmtV').textContent = F.amt; $('#fxAmtRow').classList.toggle('dim', F.preset === 'none'); $('#fxAmt').disabled = F.preset === 'none';
    const a = ADJ.find(x => x.k === F.adj), v = F.user[a.k] || 0;
    const r = $('#fxAdj'); r.min = a.min; r.max = a.max; r.value = v;
    $('#fxAdjName').textContent = a.name; $('#fxAdjV').textContent = v > 0 && a.min < 0 ? '+' + v : v;
    $$('#fxAdjChips .chip').forEach(b => { b.classList.toggle('on', b.dataset.adj === F.adj); b.classList.toggle('set', !!F.user[b.dataset.adj]); });
    $('#fxReset').disabled = F.preset === 'none' && !Object.values(F.user).some(Boolean);
  }
  function setTab(t) {
    $$('[data-fxtab]').forEach(b => b.classList.toggle('on', b.dataset.fxtab === t));
    $$('[data-fxpane]').forEach(p => p.hidden = p.dataset.fxpane !== t);
  }
  $$('[data-fxtab]').forEach(b => b.onclick = () => setTab(b.dataset.fxtab));
  $('#fxAmt').oninput = e => { F.amt = +e.target.value; F.dirty = true; $('#fxAmtV').textContent = F.amt; draw(); };
  $('#fxAdj').oninput = e => {
    const v = +e.target.value; F.user[F.adj] = Math.abs(v) <= 2 && ADJ.find(x => x.k === F.adj).min < 0 ? 0 : v; // 靠近 0 時吸附
    F.dirty = true; syncUI(); draw();
  };
  $('#fxAdjReset').onclick = () => { F.user[F.adj] = 0; syncUI(); draw(); };
  $('#fxReset').onclick = () => { F.preset = 'none'; F.amt = 100; F.user = {}; store.set('pe.fxPreset', 'none'); syncUI(); draw(); toast('已還原成原圖'); };
  // 按住照片或眼睛按鈕看原圖
  const hold = on => { F.showOrig = on; $('#fxTagOrig').hidden = !on; draw(); };
  for (const el of [$('#fxStage'), $('#fxCompare')]) {
    el.addEventListener('pointerdown', e => { e.preventDefault(); hold(true); $('#fxCoach').classList.add('fade'); });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, () => F.showOrig && hold(false));
  }
  $('#fxCompare').addEventListener('pointerdown', e => e.stopPropagation());

  // ---------- 儲存：原圖完整像素 ----------
  const tick = () => new Promise(r => setTimeout(r, 0));
  async function render(onProgress) {
    const W = F.W, H = F.H, P = params(), long = Math.max(W, H), { rc, rs } = radii(long);
    const pad = P.clar ? rc * 2 + 2 : P.sharp ? rs * 2 + 2 : 0;
    const big = W * H > CANVAS_AREA;
    const th = Math.max(8, Math.floor(STRIP_PX / W / 8) * 8);
    const strip = canvas(W, th + pad * 2), sx = strip.getContext('2d', { willReadFrequently: true });
    let full = null, fx = null, enc = null;
    if (big) { enc = new JPEGEncoder(95); enc.begin(W, H); }
    else { full = canvas(W, H); fx = full.getContext('2d'); }
    const outRow = new ImageData(W, th);
    for (let y0 = 0; y0 < H; y0 += th) {
      const h = Math.min(th, H - y0), ya = Math.max(0, y0 - pad), yb = Math.min(H, y0 + h + pad), sh = yb - ya;
      sx.fillStyle = '#fff'; sx.fillRect(0, 0, W, sh);
      sx.drawImage(F.img, 0, ya, W, sh, 0, 0, W, sh);
      const src = sx.getImageData(0, 0, W, sh).data;
      const dd = (P.clar || P.sharp) ? details(src, W, sh, long, { c: !!P.clar, s: !!P.sharp }) : {};
      const dst = h === th ? outRow : new ImageData(W, h);
      apply(src, dst.data, W, y0 - ya, h, y0, W, H, P, dd.dC || null, dd.dS || null);
      for (let i = 3; i < dst.data.length; i += 4) dst.data[i] = 255;
      if (big) enc.addStrip(dst.data, h); else fx.putImageData(dst, 0, y0);
      onProgress?.(Math.min(1, (y0 + h) / H)); await tick();
    }
    strip.width = strip.height = 1;
    if (big) return enc.finish();
    const blob = await new Promise(r => full.toBlob(r, 'image/jpeg', 0.95));
    full.width = full.height = 1;
    if (!blob) throw new Error('手機記憶體不足，無法輸出這麼大的照片');
    return blob;
  }
  async function save() {
    if (!F.img || F.saving) return;
    F.saving = true; $('#fxSave').disabled = true;
    const W = F.W, H = F.H, name = (PRESETS.find(p => p.id === F.preset) || PRESETS[0]).name;
    toast(`輸出 ${W}×${H} 中…`, 60000);
    try {
      const blob = await render(p => toast(`輸出 ${W}×${H} 中… ${Math.round(p * 100)}%`, 60000));
      const file = new File([blob], `修圖達人-濾鏡-${name}-${W}x${H}-${Date.now()}.jpg`, { type: 'image/jpeg' });
      $('#toast').hidden = true;
      try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); F.dirty = false; return; } }
      catch (e) { if (e.name === 'AbortError') return; }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      F.dirty = false; toast(`已下載原尺寸 ${W}×${H}`);
    } catch (e) {
      toast('輸出失敗：' + (e.message || '手機記憶體不足'), 6000);
    } finally { F.saving = false; $('#fxSave').disabled = false; }
  }
  $('#fxSave').onclick = save;

  return {
    open, reset, render,
    get dirty() { return F.dirty; },
    get state() { return F; },
    PRESETS, ADJ,
  };
})();
