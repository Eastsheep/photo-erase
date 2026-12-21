'use strict';
// ---------- 圖層疊圖：多圖層、混合模式、不透明度、移動縮放旋轉、筆刷、橡皮擦、圖層遮罩 ----------
// 依賴 app.js 的 $、$$、S、store、canvas()、toast()、vibrate()、esc()、showScreen()
const DOC_MAX = 2048;        // 編輯畫布（手繪圖層）長邊上限，圖層多時手機才跑得動
const SRC_MAX = 4096;        // 照片圖層「編輯版」長邊上限；輸出時改用完整原圖像素（l.src）
const CANVAS_AREA = 16e6;    // iPhone Safari 單張畫布約 1670 萬像素上限，超過就分段算圖、自己編碼
const OUT_AREA = 100e6;      // 輸出上限 1 億像素（例如 10000×10000）
const RATIOS = { orig: 0, '1:1': 1, '4:5': 4 / 5, '3:4': 3 / 4, '9:16': 9 / 16, '4:3': 4 / 3, '16:9': 16 / 9 };
const LAYER_MAX = 12;
const HIST_BYTES = 160e6;    // 復原紀錄最多佔用的記憶體
const BLENDS = [
  ['source-over', '正常'], ['multiply', '色彩增值'], ['screen', '濾色'], ['overlay', '覆蓋'],
  ['soft-light', '柔光'], ['hard-light', '實光'], ['darken', '變暗'], ['lighten', '變亮'],
  ['color-dodge', '加亮顏色'], ['color-burn', '加深顏色'], ['difference', '差異化'], ['exclusion', '排除'],
  ['hue', '色相'], ['saturation', '飽和度'], ['color', '顏色'], ['luminosity', '明度'],
];
const BLEND_NAME = Object.fromEntries(BLENDS);
const PAINT_TOOLS = ['brush', 'eraser', 'mask'];
const LCOACH = {
  move: '單指拖曳移動圖層　·　雙指縮放、旋轉',
  brush: '在目前圖層上作畫　·　雙指縮放畫面',
  eraser: '擦掉目前圖層的像素　·　雙指縮放畫面',
  mask: '遮罩：隱藏的地方隨時可以再塗回來',
  picker: '點一下畫面取色',
};
const PRESET_COLORS = ['#000000', '#ffffff', '#ff4d6d', '#ff9f43', '#ffd43b', '#4ade80', '#38bdf8', '#a78bfa'];

const L = {
  W: 0, H: 0, urls: [], srcLong: 0, baseRatio: 1, ratio: 'orig', res: 'orig', customW: 0, layers: [], active: null, tool: 'move', seq: 0,
  color: '#ff4d6d', maskMode: 'hide',
  opts: { brush: { size: 24, opacity: 100, hardness: 80 }, eraser: { size: 40, opacity: 100, hardness: 60 }, mask: { size: 60, opacity: 100, hardness: 40 } },
  undo: [], redo: [], dirty: false,
  view: { z: 1, tx: 0, ty: 0, moved: false },
  pointers: new Map(), gesture: null, stroke: null, cursor: null, raf: 0, sheetBefore: null,
};
try { Object.assign(L, JSON.parse(store.get('pe.layerTools', '{}'))); } catch {}
function saveTools() { store.set('pe.layerTools', JSON.stringify({ color: L.color, maskMode: L.maskMode, opts: L.opts })); }

// lview 是蓋滿畫面、以螢幕實際像素繪製的畫布（縮放時從原圖重畫，才不會糊）；lboard 只負責定位與縮放手勢
const lstage = $('#lstage'), lboard = $('#lboard'), lview = $('#lview');
const lctx = lview.getContext('2d');

// ---------- 小工具 ----------
const scratchMap = {};
function scratch(key, w, h) {
  let s = scratchMap[key];
  if (!s) s = scratchMap[key] = { c: document.createElement('canvas') };
  if (s.c.width !== w || s.c.height !== h) { s.c.width = w; s.c.height = h; }
  s.ctx = s.c.getContext('2d');
  return s;
}
function solid(w, h, color) { const c = canvas(w, h); const x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, w, h); return c; }
function cloneCanvas(src) { if (!src) return null; const c = canvas(src.width, src.height); c.getContext('2d').drawImage(src, 0, 0); return c; }
function hexRGB(h) { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function identTf() { return { x: L.W / 2, y: L.H / 2, s: 1, r: 0, fx: 1 }; }
function fitTf(c, k = 0.8) { return { x: L.W / 2, y: L.H / 2, s: Math.min(L.W * k / c.width, L.H * k / c.height), r: 0, fx: 1 }; }
function newLayer(name, cnv, tf) {
  return { id: ++L.seq, name, canvas: cnv, src: null, mask: null, maskOn: true, visible: true, opacity: 1, blend: 'source-over', tf: tf || identTf() };
}
function photoLayer(name, c, tf) { const l = newLayer(name, c, tf); l.src = c.src || null; delete c.src; return l; }
function idx(l = L.active) { return L.layers.indexOf(l); }

function loadFileCanvas(file, max = SRC_MAX) {
  return new Promise((ok, bad) => {
    const url = URL.createObjectURL(file); const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = canvas(Math.max(1, Math.round(img.naturalWidth * k)), Math.max(1, Math.round(img.naturalHeight * k)));
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
      // 原圖保留下來（不釋放網址），輸出時直接用完整解析度
      L.urls.push(url); c.src = img; ok(c);
    };
    img.onerror = () => { URL.revokeObjectURL(url); bad(new Error('無法讀取這張圖片')); };
    img.src = url;
  });
}

// ---------- 座標轉換：圖層以中心點定位，可縮放、旋轉、水平翻轉 ----------
function applyTf(ctx, l) {
  const { x, y, s, r, fx } = l.tf;
  ctx.translate(x, y); ctx.rotate(r); ctx.scale(s * fx, s); ctx.translate(-l.canvas.width / 2, -l.canvas.height / 2);
}
function toLocal(l, p) {
  const { x, y, s, r, fx } = l.tf; const dx = p.x - x, dy = p.y - y, c = Math.cos(r), n = Math.sin(r);
  return { x: (dx * c + dy * n) / (s * fx) + l.canvas.width / 2, y: (-dx * n + dy * c) / s + l.canvas.height / 2 };
}
function toDoc(l, q) {
  const { x, y, s, r, fx } = l.tf; const lx = (q.x - l.canvas.width / 2) * s * fx, ly = (q.y - l.canvas.height / 2) * s;
  const c = Math.cos(r), n = Math.sin(r);
  return { x: x + lx * c - ly * n, y: y + lx * n + ly * c };
}
function docPtC(cx, cy) { const r = lboard.getBoundingClientRect(); return { x: (cx - r.left) * L.W / r.width, y: (cy - r.top) * L.H / r.height }; }
function docPt(e) { return docPtC(e.clientX, e.clientY); }
function pxScale() { const r = lboard.getBoundingClientRect(); return L.W / (r.width || L.W); }

// ---------- 合成與繪製 ----------
function strokeOp(st) {
  if (st.key === 'mask') return st.mode === 'hide' ? 'destination-out' : 'source-over';
  return st.tool === 'eraser' ? 'destination-out' : 'source-over';
}
// 筆畫進行中：在暫存畫布預覽（整筆不透明度一致，不會一直疊深）
function liveOf(l, key) {
  const st = L.stroke, src = l[key];
  if (!st || st.l !== l || st.key !== key) return src;
  const t = scratch(key === 'mask' ? 'lm' : 'lc', src.width, src.height);
  t.ctx.globalCompositeOperation = 'copy'; t.ctx.globalAlpha = 1; t.ctx.drawImage(src, 0, 0);
  t.ctx.globalCompositeOperation = strokeOp(st); t.ctx.globalAlpha = st.alpha; t.ctx.drawImage(st.buf, 0, 0);
  t.ctx.globalAlpha = 1; t.ctx.globalCompositeOperation = 'source-over';
  return t.c;
}
// view：畫在螢幕上時，沒被筆刷改過的照片直接用原圖（放大看也清楚）
function compose(ctx, live, view) {
  for (const l of L.layers) {
    if (!l.visible || l.opacity <= 0) continue;
    const cw = l.canvas.width, ch = l.canvas.height;
    const stroking = L.stroke && L.stroke.l === l && L.stroke.key === 'canvas';
    let src = view && l.src && !stroking ? l.src : live ? liveOf(l, 'canvas') : l.canvas;
    if (l.mask && l.maskOn) {
      const m = live ? liveOf(l, 'mask') : l.mask;
      const t = scratch('lk', cw, ch);
      t.ctx.globalCompositeOperation = 'copy'; t.ctx.imageSmoothingQuality = 'high'; t.ctx.drawImage(src, 0, 0, cw, ch);
      t.ctx.globalCompositeOperation = 'destination-in'; t.ctx.drawImage(m, 0, 0);
      t.ctx.globalCompositeOperation = 'source-over';
      src = t.c;
    }
    ctx.save();
    ctx.globalAlpha = l.opacity; ctx.globalCompositeOperation = l.blend; ctx.imageSmoothingQuality = view && L.pointers.size ? 'low' : 'high';
    applyTf(ctx, l); ctx.drawImage(src, 0, 0, cw, ch);
    ctx.restore();
  }
}
let checker = null;
function checkerPattern(ctx) {
  if (checker) return checker;
  const c = canvas(16, 16), x = c.getContext('2d');
  x.fillStyle = '#1d2029'; x.fillRect(0, 0, 16, 16); x.fillStyle = '#2b2f3a'; x.fillRect(0, 0, 8, 8); x.fillRect(8, 8, 8, 8);
  return (checker = ctx.createPattern(c, 'repeat'));
}
function lyRender() { if (!L.raf) L.raf = requestAnimationFrame(draw); }
function draw() {
  L.raf = 0;
  if (!L.W) return;
  const s = lstage.getBoundingClientRect(), b = lboard.getBoundingClientRect();
  if (!s.width || !b.width) return;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const cw = Math.round(s.width * dpr), ch = Math.round(s.height * dpr);
  if (lview.width !== cw || lview.height !== ch) { lview.width = cw; lview.height = ch; }
  const x = lctx;
  x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, cw, ch);
  const ox = (b.left - s.left) * dpr, oy = (b.top - s.top) * dpr, bw = b.width * dpr, bh = b.height * dpr;
  // 透明格子底與陰影，只畫在畫布範圍
  x.save(); x.shadowColor = 'rgba(0,0,0,.6)'; x.shadowBlur = 40 * dpr; x.shadowOffsetY = 14 * dpr; x.fillStyle = '#1d2029'; x.fillRect(ox, oy, bw, bh); x.restore();
  x.fillStyle = checkerPattern(x); x.fillRect(ox, oy, bw, bh);
  x.save(); x.beginPath(); x.rect(ox, oy, bw, bh); x.clip();
  x.setTransform(bw / L.W, 0, 0, bh / L.H, ox, oy);
  compose(x, true, true);
  x.restore();
  x.setTransform(bw / L.W, 0, 0, bh / L.H, ox, oy);
  drawOverlay(x);
  x.setTransform(1, 0, 0, 1, 0, 0);
}
function drawOverlay(o) {
  const ps = pxScale(), l = L.active;
  if (L.tool === 'move' && l) {
    const w = l.canvas.width, h = l.canvas.height;
    const pts = [[0, 0], [w, 0], [w, h], [0, h]].map(([x, y]) => toDoc(l, { x, y }));
    o.save(); o.lineJoin = 'round';
    o.beginPath(); pts.forEach((p, i) => i ? o.lineTo(p.x, p.y) : o.moveTo(p.x, p.y)); o.closePath();
    o.lineWidth = 3 * ps; o.strokeStyle = 'rgba(0,0,0,.55)'; o.stroke();
    o.lineWidth = 1.5 * ps; o.strokeStyle = '#fff'; o.setLineDash([6 * ps, 4 * ps]); o.stroke(); o.setLineDash([]);
    const hs = 8 * ps; o.fillStyle = '#fff'; o.strokeStyle = 'rgba(0,0,0,.6)'; o.lineWidth = ps;
    pts.forEach(p => { o.fillRect(p.x - hs / 2, p.y - hs / 2, hs, hs); o.strokeRect(p.x - hs / 2, p.y - hs / 2, hs, hs); });
    o.restore();
  }
  if (L.cursor && PAINT_TOOLS.includes(L.tool)) {
    const r = Math.max(1, L.opts[L.tool].size * ps / 2);
    o.save(); o.beginPath(); o.arc(L.cursor.x, L.cursor.y, r, 0, Math.PI * 2);
    o.lineWidth = 2.5 * ps; o.strokeStyle = 'rgba(0,0,0,.5)'; o.stroke();
    o.lineWidth = 1.2 * ps; o.strokeStyle = '#fff'; o.stroke(); o.restore();
  }
}

// ---------- 復原／重做 ----------
// 結構類操作存「圖層清單快照」（只存參照，畫布本身被換掉而不是被改寫），筆畫只存改動範圍的像素
function snap() {
  return { W: L.W, H: L.H, ratio: L.ratio, active: L.active?.id, list: L.layers.map(l => ({ l, canvas: l.canvas, src: l.src, mask: l.mask, maskOn: l.maskOn, visible: l.visible, opacity: l.opacity, blend: l.blend, name: l.name, tf: { ...l.tf } })) };
}
function restoreSnap(s) {
  if (s.W !== L.W || s.H !== L.H) setDocSize(s.W, s.H);
  L.ratio = s.ratio;
  L.layers = s.list.map(o => { const { l, tf, ...rest } = o; Object.assign(l, rest); l.tf = { ...tf }; return l; });
  L.active = L.layers.find(l => l.id === s.active) || L.layers[L.layers.length - 1] || null;
}
function sameSnap(a, b) {
  if (a.W !== b.W || a.H !== b.H || a.active !== b.active || a.list.length !== b.list.length) return false;
  return a.list.every((x, i) => { const y = b.list[i]; return x.l === y.l && x.canvas === y.canvas && x.src === y.src && x.mask === y.mask && x.maskOn === y.maskOn && x.visible === y.visible && x.opacity === y.opacity && x.blend === y.blend && x.name === y.name && JSON.stringify(x.tf) === JSON.stringify(y.tf); });
}
function pushHist(e) {
  L.undo.push(e); L.redo = []; L.dirty = true;
  let total = L.undo.reduce((a, x) => a + (x.bytes || 0), 0);
  while ((total > HIST_BYTES || L.undo.length > 40) && L.undo.length > 1) total -= L.undo.shift().bytes || 0;
  updateUndo();
}
function commit(before) {
  const after = snap();
  if (sameSnap(before, after)) return false;
  // 被換掉的畫布仍留在紀錄裡，計入記憶體
  const now = new Set(after.list.flatMap(o => [o.canvas, o.mask]));
  const bytes = before.list.flatMap(o => [o.canvas, o.mask]).filter(c => c && !now.has(c)).reduce((a, c) => a + c.width * c.height * 4, 0);
  pushHist({ t: 's', before, after, bytes: bytes + 500 });
  return true;
}
function op(fn) { const b = snap(); fn(); commit(b); refresh(); }
function applyHist(e, dir) {
  if (e.t === 'p') {
    e.cnv.getContext('2d').putImageData(dir === 'undo' ? e.before : e.after, e.x, e.y);
    if (e.prevSrc) e.l.src = dir === 'undo' ? e.prevSrc : null;
  }
  else restoreSnap(dir === 'undo' ? e.before : e.after);
}
function undoL() { const e = L.undo.pop(); if (!e) return; applyHist(e, 'undo'); L.redo.push(e); L.dirty = true; refresh(); }
function redoL() { const e = L.redo.pop(); if (!e) return; applyHist(e, 'redo'); L.undo.push(e); L.dirty = true; refresh(); }
function updateUndo() { $('#lUndo').disabled = !L.undo.length; $('#lRedo').disabled = !L.redo.length; }
function refresh() { renderStrip(); updateUndo(); updateSizeChip(); lyRender(); }

// ---------- 開啟 / 關閉 ----------
async function openLayers(file) {
  try {
    const c = await loadFileCanvas(file);
    // 編輯畫布最長 DOC_MAX；背景照片本身保留到 SRC_MAX，輸出大圖時才不會糊
    const k = Math.min(1, DOC_MAX / Math.max(c.width, c.height));
    L.W = Math.round(c.width * k); L.H = Math.round(c.height * k);
    L.srcW = c.src.naturalWidth; L.srcH = c.src.naturalHeight; L.srcLong = Math.max(L.srcW, L.srcH); L.baseRatio = c.width / c.height; L.ratio = 'orig'; L.res = 'orig'; L.customW = 0;
    L.seq = 0; L.layers = [photoLayer('背景', c, { x: L.W / 2, y: L.H / 2, s: L.W / c.width, r: 0, fx: 1 })]; L.active = L.layers[0];
    L.undo = []; L.redo = []; L.dirty = false; L.stroke = null; L.gesture = null; L.pointers.clear();
    S.mode = 'layers';
    showScreen('layers'); lySetTool('move', true); refresh();
    requestAnimationFrame(fitLayers);
  } catch (e) { toast(e.message); }
}
function resetLayers() {
  L.urls.forEach(u => URL.revokeObjectURL(u)); L.urls = [];
  L.layers = []; L.active = null; L.undo = []; L.redo = []; L.dirty = false; L.W = L.H = 0; L.stroke = null;
  lview.width = lview.height = 1;
}

function setDocSize(w, h) {
  L.W = w; L.H = h;
  fitLayers(); updateSizeChip();
}

// ---------- 縮放畫面 ----------
function applyLView() {
  const v = L.view; lboard.style.transform = `translate(${v.tx}px,${v.ty}px) scale(${v.z})`;
  $('#lbtnFit').hidden = !v.moved; lyRender();
}
function fitLayers() {
  if (!L.W) return;
  const r = lstage.getBoundingClientRect(); if (!r.width) return;
  const pad = 16, f = Math.min((r.width - pad * 2) / L.W, (r.height - pad * 2) / L.H);
  const bw = L.W * f, bh = L.H * f;
  lboard.style.width = bw + 'px'; lboard.style.height = bh + 'px';
  L.view = { z: 1, tx: (r.width - bw) / 2, ty: (r.height - bh) / 2, moved: false };
  applyLView(); lyRender();
}
window.addEventListener('resize', () => { if (S.screen === 'layers') fitLayers(); });
$('#lbtnFit').onclick = fitLayers;

// ---------- 手勢 ----------
function stageXYC(p) { const r = lstage.getBoundingClientRect(); return { x: p.cx - r.left, y: p.cy - r.top }; }
function lyStartPinch() {
  const [a, b] = [...L.pointers.values()].map(stageXYC);
  L.gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, v: { ...L.view } };
}
function startXf() {
  const [a, b] = [...L.pointers.values()].map(p => docPtC(p.cx, p.cy));
  L.gesture = { type: 'xf', a0: a, b0: b, tf0: { ...L.active.tf }, before: L.gesture?.before || snap() };
}
function finishGesture() {
  const g = L.gesture; L.gesture = null;
  if (g && g.before && commit(g.before)) renderStrip();
}

lstage.addEventListener('pointerdown', e => {
  if (!L.W || e.target.closest('button')) return;
  try { lstage.setPointerCapture(e.pointerId); } catch {}
  L.pointers.set(e.pointerId, { cx: e.clientX, cy: e.clientY });
  $('#lcoach').classList.add('fade');
  if (L.pointers.size === 2) {
    if (L.stroke) L.stroke = null;           // 第二指落下：取消剛開始的筆畫，改成縮放
    L.cursor = null;
    if (L.tool === 'move' && L.active) startXf(); else lyStartPinch();
    lyRender(); return;
  }
  if (L.pointers.size > 2) return;
  const p = docPt(e);
  if (L.tool === 'move') {
    if (!L.active) return;
    L.gesture = { type: 'move', p0: p, tf0: { ...L.active.tf }, before: snap() };
    return;
  }
  if (L.tool === 'picker') { pickColor(p, e); return; }
  startStroke(p);
});
lstage.addEventListener('pointermove', e => {
  if (!L.pointers.has(e.pointerId)) {
    if (e.pointerType === 'mouse' && PAINT_TOOLS.includes(L.tool) && L.W) { L.cursor = docPt(e); lyRender(); }
    return;
  }
  L.pointers.set(e.pointerId, { cx: e.clientX, cy: e.clientY });
  const g = L.gesture;
  if (g?.type === 'pinch' && L.pointers.size === 2) {
    const [a, b] = [...L.pointers.values()].map(stageXYC);
    const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const z = Math.min(10, Math.max(0.5, g.v.z * d / g.d));
    const wx = (g.m.x - g.v.tx) / g.v.z, wy = (g.m.y - g.v.ty) / g.v.z;
    L.view = { z, tx: m.x - wx * z, ty: m.y - wy * z, moved: true }; applyLView(); lyRender();
    return;
  }
  if (g?.type === 'xf' && L.pointers.size === 2) {
    const [a, b] = [...L.pointers.values()].map(p => docPtC(p.cx, p.cy));
    const d0 = Math.hypot(g.b0.x - g.a0.x, g.b0.y - g.a0.y) || 1, d = Math.hypot(b.x - a.x, b.y - a.y);
    const da = Math.atan2(b.y - a.y, b.x - a.x) - Math.atan2(g.b0.y - g.a0.y, g.b0.x - g.a0.x);
    const k = d / d0, m0 = { x: (g.a0.x + g.b0.x) / 2, y: (g.a0.y + g.b0.y) / 2 }, m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const vx = g.tf0.x - m0.x, vy = g.tf0.y - m0.y, c = Math.cos(da), n = Math.sin(da);
    const tf = L.active.tf;
    tf.s = Math.min(50, Math.max(0.02, g.tf0.s * k)); const kk = tf.s / g.tf0.s;
    tf.r = g.tf0.r + da; tf.x = m.x + (vx * c - vy * n) * kk; tf.y = m.y + (vx * n + vy * c) * kk;
    lyRender(); return;
  }
  if (g?.type === 'move') {
    const p = docPt(e);
    L.active.tf.x = g.tf0.x + p.x - g.p0.x; L.active.tf.y = g.tf0.y + p.y - g.p0.y;
    lyRender(); return;
  }
  if (L.stroke) {
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs) lyStrokeTo(docPt(ev));
    L.cursor = docPt(e); lyRender();
  }
});
function endLPointer(e) {
  if (!L.pointers.has(e.pointerId)) return;
  L.pointers.delete(e.pointerId);
  const g = L.gesture;
  if (L.stroke && L.pointers.size === 0) endStroke();
  if (g?.type === 'xf' && L.pointers.size === 1) {
    // 放開一指：繼續用剩下那指移動
    const [p] = [...L.pointers.values()];
    L.gesture = { type: 'move', p0: docPtC(p.cx, p.cy), tf0: { ...L.active.tf }, before: g.before };
  } else if (g?.type === 'pinch' && L.pointers.size < 2) {
    L.gesture = null;
  } else if (g && L.pointers.size === 0) finishGesture();
  if (e.pointerType !== 'mouse') L.cursor = null;
  lyRender();
}
lstage.addEventListener('pointerup', endLPointer);
lstage.addEventListener('pointercancel', endLPointer);
lstage.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse' && !L.pointers.size) { L.cursor = null; lyRender(); } });

// ---------- 筆刷 ----------
function makeTip(D, hard, color) {
  const T = Math.min(512, Math.max(4, Math.ceil(D))); const c = canvas(T, T); const x = c.getContext('2d');
  const [r, g, b] = hexRGB(color); const h = Math.min(0.96, Math.max(0, hard));
  const gr = x.createRadialGradient(T / 2, T / 2, 0, T / 2, T / 2, T / 2);
  gr.addColorStop(0, `rgba(${r},${g},${b},1)`); gr.addColorStop(h, `rgba(${r},${g},${b},1)`); gr.addColorStop(1, `rgba(${r},${g},${b},0)`);
  x.fillStyle = gr; x.fillRect(0, 0, T, T);
  return c;
}
function startStroke(p) {
  const l = L.active; if (!l) return;
  if (!l.visible) { toast('這個圖層目前隱藏中，先點眼睛打開再畫'); return; }
  if (L.tool === 'mask' && !l.mask) { const b = snap(); l.mask = solid(l.canvas.width, l.canvas.height, '#fff'); commit(b); renderStrip(); }
  const key = L.tool === 'mask' ? 'mask' : 'canvas', tgt = l[key], o = L.opts[L.tool];
  const D = Math.max(1, o.size * pxScale() / l.tf.s);
  const buf = canvas(tgt.width, tgt.height);
  L.stroke = {
    l, key, tgt, buf, bctx: buf.getContext('2d'), tool: L.tool, mode: L.maskMode, alpha: o.opacity / 100, D,
    tip: makeTip(D, o.hardness / 100, L.tool === 'brush' ? L.color : '#ffffff'), last: null, bb: [Infinity, Infinity, -Infinity, -Infinity],
  };
  lyStrokeTo(p); L.cursor = p; lyRender();
}
function stamp(st, q) {
  const D = st.D; st.bctx.drawImage(st.tip, q.x - D / 2, q.y - D / 2, D, D);
  const b = st.bb; b[0] = Math.min(b[0], q.x - D / 2); b[1] = Math.min(b[1], q.y - D / 2); b[2] = Math.max(b[2], q.x + D / 2); b[3] = Math.max(b[3], q.y + D / 2);
}
function lyStrokeTo(p) {
  const st = L.stroke; if (!st) return;
  const q = toLocal(st.l, p);
  if (!st.last) { stamp(st, q); st.last = q; return; }
  const dx = q.x - st.last.x, dy = q.y - st.last.y, dist = Math.hypot(dx, dy);
  const step = Math.max(0.5, st.D * 0.12), n = Math.floor(dist / step);
  if (!n) return;
  let pt = st.last;
  for (let i = 1; i <= n; i++) { pt = { x: st.last.x + dx * i * step / dist, y: st.last.y + dy * i * step / dist }; stamp(st, pt); }
  st.last = pt;
}
function endStroke() {
  const st = L.stroke; L.stroke = null; if (!st) return;
  const t = st.tgt;
  const x0 = Math.max(0, Math.floor(st.bb[0])), y0 = Math.max(0, Math.floor(st.bb[1]));
  const x1 = Math.min(t.width, Math.ceil(st.bb[2])), y1 = Math.min(t.height, Math.ceil(st.bb[3]));
  if (x1 <= x0 || y1 <= y0) { lyRender(); return; }
  const w = x1 - x0, h = y1 - y0, c = t.getContext('2d');
  const before = c.getImageData(x0, y0, w, h);
  c.save(); c.globalAlpha = st.alpha; c.globalCompositeOperation = strokeOp(st); c.drawImage(st.buf, 0, 0); c.restore();
  const after = c.getImageData(x0, y0, w, h);
  // 直接在照片上畫：之後改用編輯版輸出（原圖像素已和筆畫不一致）
  const prevSrc = st.key === 'canvas' ? st.l.src : null;
  if (prevSrc) {
    st.l.src = null;
    if (Math.max(prevSrc.naturalWidth, prevSrc.naturalHeight) > Math.max(t.width, t.height) && !st.l.warned) {
      st.l.warned = true; toast(`這層照片改用編輯版（長邊 ${Math.max(t.width, t.height)}px）輸出。想保留原圖畫質，請改用「遮罩」去背`, 5000);
    }
  }
  pushHist({ t: 'p', cnv: t, x: x0, y: y0, before, after, bytes: w * h * 8, l: st.l, prevSrc });
  renderStrip(); lyRender();
}
function pickColor(p, e) {
  if (p.x < 0 || p.y < 0 || p.x >= L.W || p.y >= L.H) return;
  // 從合成結果取色（不含透明格子底）
  const c = canvas(1, 1), x = c.getContext('2d');
  x.setTransform(1, 0, 0, 1, -Math.floor(p.x), -Math.floor(p.y)); compose(x, false);
  const d = x.getImageData(0, 0, 1, 1).data;
  if (d[3] < 10) { toast('這裡是透明的，換個地方點'); return; }
  L.color = '#' + [d[0], d[1], d[2]].map(v => v.toString(16).padStart(2, '0')).join('');
  saveTools(); vibrate(); lySetTool('brush'); toast('已取色，切換到筆刷');
}

// ---------- 工具列與選項 ----------
function lySetTool(t, silent) {
  L.tool = t;
  $$('[data-ltool]').forEach(b => b.classList.toggle('on', b.dataset.ltool === t));
  $$('#lopts [data-opt]').forEach(el => el.hidden = !(el.dataset.opt === t || (el.dataset.opt === 'paint' && PAINT_TOOLS.includes(t))));
  $$('#lopts [data-only]').forEach(el => el.hidden = el.dataset.only !== t);
  if (PAINT_TOOLS.includes(t)) syncSliders();
  $$('#lMaskSeg button').forEach(b => b.classList.toggle('on', b.dataset.mm === L.maskMode));
  syncColor();
  const coach = $('#lcoach'); coach.textContent = LCOACH[t];
  if (!silent) { coach.classList.remove('fade'); clearTimeout(lySetTool.t); lySetTool.t = setTimeout(() => coach.classList.add('fade'), 2200); }
  renderStrip(); lyRender();
}
$$('[data-ltool]').forEach(b => b.onclick = () => lySetTool(b.dataset.ltool));
function syncSliders() {
  const o = L.opts[L.tool];
  $('#lSize').value = o.size; $('#lOpa').value = o.opacity; $('#lHard').value = o.hardness;
  $('#lSizeV').textContent = o.size; $('#lOpaV').textContent = o.opacity + '%'; $('#lHardV').textContent = o.hardness + '%';
}
let cursorTimer = 0;
[['#lSize', 'size'], ['#lOpa', 'opacity'], ['#lHard', 'hardness']].forEach(([sel, k]) => {
  $(sel).addEventListener('input', e => {
    if (!PAINT_TOOLS.includes(L.tool)) return;
    L.opts[L.tool][k] = Number(e.target.value); syncSliders();
    if (k === 'size') { // 調大小時在畫面中央顯示筆刷尺寸
      const r = lboard.getBoundingClientRect(), s = lstage.getBoundingClientRect();
      L.cursor = docPtC(s.left + s.width / 2, s.top + s.height / 2);
      if (r.width) lyRender();
      clearTimeout(cursorTimer); cursorTimer = setTimeout(() => { L.cursor = null; lyRender(); }, 700);
    }
  });
  $(sel).addEventListener('change', saveTools);
});
function syncColor() {
  $('#lColor').value = L.color; $('#lAddColor').value = L.color;
  $('#lColorSw').style.background = L.color; $('#lAddColorSw').style.background = L.color;
  $$('#lPresets button').forEach(b => b.classList.toggle('on', b.dataset.c === L.color));
}
$('#lPresets').innerHTML = PRESET_COLORS.map(c => `<button type="button" data-c="${c}" style="--c:${c}" aria-label="顏色 ${c}"></button>`).join('');
$$('#lPresets button').forEach(b => b.onclick = () => { L.color = b.dataset.c; saveTools(); syncColor(); });
['#lColor', '#lAddColor'].forEach(s => $(s).addEventListener('input', e => { L.color = e.target.value; syncColor(); }));
['#lColor', '#lAddColor'].forEach(s => $(s).addEventListener('change', saveTools));
$$('#lMaskSeg button').forEach(b => b.onclick = () => { L.maskMode = b.dataset.mm; saveTools(); $$('#lMaskSeg button').forEach(x => x.classList.toggle('on', x === b)); });

// 移動工具的快捷操作
const MOVE_OPS = {
  center: l => { l.tf.x = L.W / 2; l.tf.y = L.H / 2; },
  fill: l => { Object.assign(l.tf, { x: L.W / 2, y: L.H / 2, r: 0, s: Math.max(L.W / l.canvas.width, L.H / l.canvas.height) }); },
  flip: l => { l.tf.fx *= -1; },
  reset: l => { Object.assign(l.tf, { x: L.W / 2, y: L.H / 2, r: 0, fx: 1, s: Math.min(L.W / l.canvas.width, L.H / l.canvas.height) }); },
};
$$('[data-mop]').forEach(b => b.onclick = () => { const l = L.active; if (l) op(() => MOVE_OPS[b.dataset.mop](l)); });
$('#lUndo').onclick = undoL; $('#lRedo').onclick = redoL;
document.addEventListener('keydown', e => {
  if (S.screen !== 'layers' || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z' || e.target.matches('input')) return;
  e.preventDefault(); e.shiftKey ? redoL() : undoL();
});

// ---------- 圖層列 ----------
function drawThumb(c, src, mask) {
  const x = c.getContext('2d'), T = c.width; x.clearRect(0, 0, T, T);
  if (mask) { x.fillStyle = '#000'; x.fillRect(0, 0, T, T); }
  const k = Math.min(T / src.width, T / src.height), w = src.width * k, h = src.height * k;
  x.imageSmoothingQuality = 'high'; x.drawImage(src, (T - w) / 2, (T - h) / 2, w, h);
}
function renderStrip() {
  const box = $('#lstrip'); if (!box) return;
  const list = [...L.layers].reverse(); // 上面的圖層排在左邊
  box.innerHTML = list.map(l => `
    <div class="lcard${l === L.active ? ' on' : ''}${l.visible ? '' : ' off'}" data-id="${l.id}">
      <div class="lthumbs">
        <button type="button" class="lthumb${l === L.active && L.tool !== 'mask' ? ' tgt' : ''}" data-act="px" aria-label="${esc(l.name)}"><canvas width="88" height="88"></canvas></button>
        ${l.mask ? `<button type="button" class="lthumb lmask${l === L.active && L.tool === 'mask' ? ' tgt' : ''}${l.maskOn ? '' : ' dis'}" data-act="mask" aria-label="遮罩"><canvas width="88" height="88"></canvas></button>` : ''}
      </div>
      <div class="lmeta"><span class="lname">${esc(l.name)}</span><small>${l.blend === 'source-over' ? '' : BLEND_NAME[l.blend] + ' · '}${Math.round(l.opacity * 100)}%</small></div>
      <button type="button" class="leye" data-act="eye" aria-label="${l.visible ? '隱藏' : '顯示'}"><svg><use href="#${l.visible ? 'i-eye' : 'i-eye-off'}"/></svg></button>
    </div>`).join('');
  box.querySelectorAll('.lcard').forEach(card => {
    const l = L.layers.find(x => x.id === Number(card.dataset.id));
    const cs = card.querySelectorAll('canvas');
    drawThumb(cs[0], l.canvas, false); if (l.mask) drawThumb(cs[1], l.mask, true);
  });
  $('#lCount').textContent = L.layers.length;
}
$('#lstrip').addEventListener('click', e => {
  const card = e.target.closest('.lcard'); if (!card) return;
  const l = L.layers.find(x => x.id === Number(card.dataset.id)); if (!l) return;
  const act = e.target.closest('[data-act]')?.dataset.act || 'px';
  if (act === 'eye') { op(() => { l.visible = !l.visible; }); return; }
  const wasActive = l === L.active;
  L.active = l;
  if (act === 'mask') { if (L.tool !== 'mask') return lySetTool('mask'); }
  else if (wasActive && L.tool === 'mask') return lySetTool('brush');
  else if (wasActive) return openLayerSheet();
  renderStrip(); lyRender();
});
$('#lMore').onclick = () => { if (L.active) openLayerSheet(); };

// ---------- 圖層設定（混合模式、不透明度、遮罩、排列）----------
$('#lBlend').innerHTML = BLENDS.map(([v, n]) => `<option value="${v}">${n}</option>`).join('');
function fillLayerSheet() {
  const l = L.active, i = idx(l);
  $('#lName').value = l.name; $('#lBlend').value = l.blend;
  $('#lOpacity').value = Math.round(l.opacity * 100); $('#lOpacityV').textContent = Math.round(l.opacity * 100) + '%';
  $('#lMaskNone').hidden = !!l.mask; $('#lMaskHas').hidden = !l.mask;
  $('[data-lop="maskToggle"] span').textContent = l.maskOn ? '停用遮罩' : '啟用遮罩';
  $('[data-lop="up"]').disabled = i >= L.layers.length - 1;
  $('[data-lop="down"]').disabled = i <= 0;
  $('[data-lop="merge"]').disabled = i <= 0;
  $('[data-lop="del"]').disabled = L.layers.length <= 1;
  $('[data-lop="dup"]').disabled = L.layers.length >= LAYER_MAX;
}
function openLayerSheet() { L.sheetBefore = snap(); fillLayerSheet(); $('#lsheet').showModal(); }
function flushSheet() { if (L.sheetBefore) { commit(L.sheetBefore); L.sheetBefore = snap(); } }
$('#lName').addEventListener('input', e => { L.active.name = e.target.value.slice(0, 30) || '圖層'; renderStrip(); });
$('#lBlend').addEventListener('change', e => { L.active.blend = e.target.value; renderStrip(); lyRender(); });
$('#lOpacity').addEventListener('input', e => { L.active.opacity = Number(e.target.value) / 100; $('#lOpacityV').textContent = e.target.value + '%'; lyRender(); });
$('#lOpacity').addEventListener('change', renderStrip);
$('#lsheet').addEventListener('close', () => { flushSheet(); L.sheetBefore = null; refresh(); });
$('#lsheet').addEventListener('click', e => { if (e.target === $('#lsheet')) $('#lsheet').close(); });

// 向下合併：結果是整張畫布大小的新圖層，保留下層的混合模式與不透明度
function mergeDown(up, low) {
  // 合併結果保留兩層中較高的解析度（最高 SRC_MAX），避免合併後畫質下降
  const m = Math.min(SRC_MAX / Math.max(L.W, L.H), Math.max(1, 1 / low.tf.s, 1 / up.tf.s));
  const out = canvas(Math.round(L.W * m), Math.round(L.H * m)), o = out.getContext('2d');
  o.scale(m, m);
  for (const [l, top] of [[low, false], [up, true]]) {
    if (!l.visible) continue;
    let src = l.canvas;
    if (l.mask && l.maskOn) { const t = canvas(src.width, src.height), x = t.getContext('2d'); x.drawImage(src, 0, 0); x.globalCompositeOperation = 'destination-in'; x.drawImage(l.mask, 0, 0); src = t; }
    o.save(); if (top) { o.globalAlpha = l.opacity; o.globalCompositeOperation = l.blend; }
    o.imageSmoothingQuality = 'high'; applyTf(o, l); o.drawImage(src, 0, 0); o.restore();
  }
  low.canvas = out; low.src = null; low.mask = null; low.maskOn = true; low.tf = { ...identTf(), s: 1 / m }; low.visible = true;
  L.layers.splice(idx(up), 1); L.active = low;
}
const LAYER_OPS = {
  up: l => { const i = idx(l); L.layers.splice(i, 1); L.layers.splice(i + 1, 0, l); },
  down: l => { const i = idx(l); L.layers.splice(i, 1); L.layers.splice(i - 1, 0, l); },
  dup: l => {
    const c = newLayer(l.name + ' 拷貝', cloneCanvas(l.canvas), { ...l.tf });
    Object.assign(c, { src: l.src, mask: cloneCanvas(l.mask), maskOn: l.maskOn, opacity: l.opacity, blend: l.blend, visible: l.visible });
    L.layers.splice(idx(l) + 1, 0, c); L.active = c;
  },
  merge: l => { const i = idx(l); if (i > 0) mergeDown(l, L.layers[i - 1]); },
  del: l => { const i = idx(l); L.layers.splice(i, 1); L.active = L.layers[Math.max(0, i - 1)]; },
  maskAdd: l => { l.mask = solid(l.canvas.width, l.canvas.height, '#fff'); l.maskOn = true; },
  maskFromAlpha: l => { l.mask = cloneCanvas(l.canvas); const x = l.mask.getContext('2d'); x.globalCompositeOperation = 'source-in'; x.fillStyle = '#fff'; x.fillRect(0, 0, l.mask.width, l.mask.height); l.maskOn = true; },
  maskHideAll: l => { l.mask = canvas(l.canvas.width, l.canvas.height); l.maskOn = true; },
  maskToggle: l => { l.maskOn = !l.maskOn; },
  maskInv: l => { const m = solid(l.mask.width, l.mask.height, '#fff'), x = m.getContext('2d'); x.globalCompositeOperation = 'destination-out'; x.drawImage(l.mask, 0, 0); l.mask = m; },
  maskApply: l => { const c = cloneCanvas(l.canvas), x = c.getContext('2d'); x.globalCompositeOperation = 'destination-in'; x.drawImage(l.mask, 0, 0); l.canvas = c; l.src = null; l.mask = null; },
  maskDel: l => { l.mask = null; },
};
$('#lsheet').addEventListener('click', e => {
  const b = e.target.closest('[data-lop]'); if (!b) return;
  e.preventDefault();
  const name = b.dataset.lop, l = L.active; if (!l) return;
  flushSheet();
  op(() => LAYER_OPS[name](l));
  if (name === 'maskAdd' || name === 'maskHideAll' || name === 'maskFromAlpha') { $('#lsheet').close(); lySetTool('mask'); toast(name === 'maskHideAll' ? '已全部隱藏，用遮罩筆選「顯示」把要的部分塗回來' : '已加上遮罩，用遮罩筆「隱藏」擦掉不要的部分'); return; }
  if (name === 'del' || name === 'merge') { $('#lsheet').close(); return; }
  L.sheetBefore = snap(); fillLayerSheet();
});

// ---------- 新增圖層 ----------
function canAdd() { if (L.layers.length >= LAYER_MAX) { toast(`最多 ${LAYER_MAX} 個圖層，可以先合併一些`); return false; } return true; }
function addLayer(l, msg) {
  op(() => { L.layers.splice(idx() + 1, 0, l); L.active = l; });
  $('#laddsheet').close();
  if (msg) toast(msg);
}
$('#lAdd').onclick = () => { if (canAdd()) { syncColor(); $('#laddsheet').showModal(); } };
$('#laddsheet').addEventListener('click', e => { if (e.target === $('#laddsheet')) $('#laddsheet').close(); });
async function onAddFile(e) {
  const f = e.target.files?.[0]; e.target.value = ''; if (!f || !canAdd()) return;
  try {
    const c = await loadFileCanvas(f);
    const n = L.layers.filter(l => l.name.startsWith('圖片')).length + 1;
    addLayer(photoLayer(`圖片 ${n}`, c, fitTf(c)), '已加入：拖曳移動、雙指縮放旋轉');
    lySetTool('move', true);
  } catch (err) { toast(err.message); }
}
$('#lAddFile').addEventListener('change', onAddFile);
$('#lAddCam').addEventListener('change', onAddFile);
$('#laddsheet').addEventListener('click', e => {
  const b = e.target.closest('[data-ladd]'); if (!b) return;
  e.preventDefault(); if (!canAdd()) return;
  const kind = b.dataset.ladd;
  if (kind === 'blank') { addLayer(newLayer(`圖層 ${L.seq + 1}`, canvas(L.W, L.H)), '已新增空白圖層，用筆刷在上面畫'); lySetTool('brush', true); }
  if (kind === 'fill') { addLayer(newLayer('純色', solid(L.W, L.H, L.color)), '已新增純色圖層，可改混合模式或加遮罩'); }
  if (kind === 'text') {
    const text = $('#lText').value.trim(); if (!text) { toast('請先輸入文字'); $('#lText').focus(); return; }
    const tc = textCanvas(text, L.color);
    addLayer(newLayer(text.slice(0, 12), tc, { ...identTf(), s: 0.5 }), '已加入文字：拖曳移動、雙指縮放旋轉');
    $('#lText').value = ''; lySetTool('move', true);
  }
});
function textCanvas(text, color) {
  const size = Math.max(48, Math.round(Math.min(L.W, L.H) / 4.5)); // 以 2 倍大小繪製，放大輸出時字仍清晰
  const font = `800 ${size}px -apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC",system-ui,sans-serif`;
  const m = canvas(1, 1).getContext('2d'); m.font = font;
  const pad = Math.round(size * 0.25), w = Math.ceil(m.measureText(text).width) + pad * 2, h = Math.round(size * 1.35) + pad * 2;
  const c = canvas(Math.min(w, SRC_MAX * 2), h), x = c.getContext('2d');
  x.font = font; x.textBaseline = 'middle'; x.fillStyle = color;
  x.shadowColor = 'rgba(0,0,0,.25)'; x.shadowBlur = size * 0.08; x.shadowOffsetY = size * 0.03;
  x.fillText(text, pad, h / 2);
  return c;
}

// ---------- 尺寸與解析度、儲存 ----------
function srcLongNow() { return Math.max(L.srcLong, Math.max(L.W, L.H)); }
function outDims() {
  const a = L.W / L.H;
  let w, h;
  if (L.res === 'custom' && L.customW > 0) { w = L.customW; h = w / a; }
  else if (L.res === 'orig' && L.ratio === 'orig' && L.srcW) { w = L.srcW; h = L.srcH; } // 原圖：完全照原始像素
  else { const long = L.res === 'orig' ? srcLongNow() : Number(L.res); w = a >= 1 ? long : long * a; h = a >= 1 ? long / a : long; }
  const k = Math.min(1, Math.sqrt(OUT_AREA / (w * h)));
  return { w: Math.max(16, Math.round(w * k)), h: Math.max(16, Math.round(h * k)), capped: k < 1 };
}
function updateSizeChip() { if (!L.W) return; const d = outDims(); $('#lSizeTxt').textContent = `${d.w}×${d.h}`; }
// 改畫布比例：長邊不變，各圖層跟著畫布中心移動
function setRatio(key) {
  const r = key === 'orig' ? L.baseRatio : RATIOS[key];
  const long = Math.max(L.W, L.H);
  const nW = Math.round(r >= 1 ? long : long * r), nH = Math.round(r >= 1 ? long / r : long);
  if (nW === L.W && nH === L.H) { L.ratio = key; return; }
  op(() => {
    const dx = (nW - L.W) / 2, dy = (nH - L.H) / 2;
    L.layers.forEach(l => { l.tf = { ...l.tf, x: l.tf.x + dx, y: l.tf.y + dy }; });
    L.ratio = key; setDocSize(nW, nH);
  });
}
function fillSizeSheet() {
  $$('#lRatioChips .chip').forEach(c => c.classList.toggle('on', c.dataset.ratio === L.ratio));
  $$('#lResChips .chip').forEach(c => c.classList.toggle('on', c.dataset.res === L.res));
  const a = L.W / L.H, long = srcLongNow();
  const od = L.ratio === 'orig' && L.srcW ? [L.srcW, L.srcH] : [Math.round(a >= 1 ? long : long * a), Math.round(a >= 1 ? long / a : long)];
  $('#lResOrig').textContent = `原圖 ${od[0]}×${od[1]}`;
  const d = outDims();
  $('#lCustomRow').hidden = L.res !== 'custom';
  if (L.res === 'custom') { if (document.activeElement !== $('#lOutW')) $('#lOutW').value = d.w; if (document.activeElement !== $('#lOutH')) $('#lOutH').value = d.h; }
  const big = Math.max(d.w, d.h) > long;
  $('#lResHint').textContent = [
    d.capped ? '已縮到上限 1 億像素。' : '',
    big ? `比原圖（長邊 ${long}px）大，放大後不會多出細節，會稍微變柔。` : '',
    d.w * d.h > CANVAS_AREA ? '超過 1600 萬像素，會分段算圖，需要多幾秒。' : '',
    '照片用原圖像素輸出；手繪筆畫以長邊 2048px 繪製。',
  ].join('');
  $('#lDoSave').innerHTML = `<svg><use href="#i-download"/></svg>儲存 ${d.w}×${d.h}`;
  updateSizeChip();
}
function openSizeSheet() { if (!L.W) return; if (!L.customW) L.customW = outDims().w; fillSizeSheet(); $('#lsizesheet').showModal(); }
$('#lSizeBtn').onclick = openSizeSheet;
$('#lSave').onclick = openSizeSheet;
$('#lsizesheet').addEventListener('click', e => {
  if (e.target === $('#lsizesheet')) return $('#lsizesheet').close();
  const c = e.target.closest('[data-ratio],[data-res]'); if (!c) return;
  e.preventDefault();
  if (c.dataset.ratio) setRatio(c.dataset.ratio);
  if (c.dataset.res) { if (c.dataset.res === 'custom' && L.res !== 'custom') L.customW = outDims().w; L.res = c.dataset.res; }
  fillSizeSheet();
});
$('#lOutW').addEventListener('input', e => { const v = Number(e.target.value); if (v >= 16) { L.customW = Math.min(16000, v); fillSizeSheet(); } });
$('#lOutH').addEventListener('input', e => { const v = Number(e.target.value); if (v >= 16) { L.customW = Math.min(16000, Math.round(v * L.W / L.H)); fillSizeSheet(); } });
$('#lDoSave').addEventListener('click', e => { e.preventDefault(); $('#lsizesheet').close(); saveLayers(); });

function flatten(w = L.W, h = L.H) { const c = canvas(w, h), x = c.getContext('2d'); x.scale(w / L.W, h / L.H); compose(x, false); return c; }
function hasAlpha(c) {
  const s = canvas(128, 128), x = s.getContext('2d'); x.drawImage(c, 0, 0, 128, 128);
  const d = x.getImageData(0, 0, 128, 128).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
  return false;
}
// 高解析輸出：把輸出圖第 y0 列起、高 th 的一段畫到 ctx（大小 ow×th）；照片圖層用完整原圖像素
function composeHi(ctx, ow, oh, y0, th) {
  const sx = ow / L.W, sy = oh / L.H;
  const base = () => ctx.setTransform(sx, 0, 0, sy, 0, -y0);
  for (const l of L.layers) {
    if (!l.visible || l.opacity <= 0) continue;
    const src = l.src || l.canvas, cw = l.canvas.width, ch = l.canvas.height;
    if (l.mask && l.maskOn) {
      const t = scratch('hk', ow, th), x = t.ctx;
      x.setTransform(1, 0, 0, 1, 0, 0); x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, ow, th);
      x.setTransform(sx, 0, 0, sy, 0, -y0); applyTf(x, l); x.imageSmoothingQuality = 'high';
      x.drawImage(src, 0, 0, cw, ch);
      x.globalCompositeOperation = 'destination-in'; x.drawImage(l.mask, 0, 0, cw, ch); x.globalCompositeOperation = 'source-over';
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = l.opacity; ctx.globalCompositeOperation = l.blend; ctx.drawImage(t.c, 0, 0); ctx.restore();
    } else {
      ctx.save(); base(); ctx.globalAlpha = l.opacity; ctx.globalCompositeOperation = l.blend; ctx.imageSmoothingQuality = 'high';
      applyTf(ctx, l); ctx.drawImage(src, 0, 0, cw, ch); ctx.restore();
    }
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}
const tick = () => new Promise(r => setTimeout(r, 0));
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bufs) { let c = 0xffffffff; for (const b of bufs) for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const head = new Uint8Array(8), tail = new Uint8Array(4), ty = new TextEncoder().encode(type);
  new DataView(head.buffer).setUint32(0, data.length); head.set(ty, 4);
  new DataView(tail.buffer).setUint32(0, crc32([ty, data]));
  return [head, data, tail];
}
// 分段算圖輸出：超過手機單張畫布上限時使用，JPEG 用內建編碼器、PNG 用瀏覽器的 deflate 壓縮
async function exportTiled(ow, oh, png, onProgress) {
  const th = Math.max(8, Math.floor(4e6 / ow / 8) * 8);
  const strip = scratch('strip', ow, th), x = strip.ctx;
  let enc, writer, zout;
  if (png) {
    if (typeof CompressionStream === 'undefined') throw new Error('這支手機不支援輸出超大 PNG，請把解析度調到 1600 萬像素以下');
    const cs = new CompressionStream('deflate'); writer = cs.writable.getWriter();
    zout = new Response(cs.readable).arrayBuffer();
  } else { enc = new JPEGEncoder(95); enc.begin(ow, oh); }
  for (let y0 = 0; y0 < oh; y0 += th) {
    const h = Math.min(th, oh - y0);
    x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, ow, th);
    if (!png) { x.fillStyle = '#fff'; x.fillRect(0, 0, ow, th); }
    composeHi(x, ow, oh, y0, h);
    const d = x.getImageData(0, 0, ow, h).data;
    if (png) {
      const rows = new Uint8Array(h * (ow * 4 + 1));
      for (let r = 0; r < h; r++) { rows[r * (ow * 4 + 1)] = 0; rows.set(d.subarray(r * ow * 4, (r + 1) * ow * 4), r * (ow * 4 + 1) + 1); }
      await writer.write(rows);
    } else enc.addStrip(d, h);
    onProgress?.(Math.min(1, (y0 + h) / oh)); await tick();
  }
  if (!png) return enc.finish();
  await writer.close();
  const idat = new Uint8Array(await zout), ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, ow); dv.setUint32(4, oh); ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), ...pngChunk('IHDR', ihdr), ...pngChunk('IDAT', idat), ...pngChunk('IEND', new Uint8Array(0))], { type: 'image/png' });
}
async function renderBlob(ow, oh, png, onProgress) {
  const type = png ? 'image/png' : 'image/jpeg';
  if (ow * oh <= CANVAS_AREA) {
    const c = canvas(ow, oh), x = c.getContext('2d');
    if (!png) { x.fillStyle = '#fff'; x.fillRect(0, 0, ow, oh); }
    composeHi(x, ow, oh, 0, oh);
    const blob = await new Promise(r => c.toBlob(r, type, 0.95));
    c.width = c.height = 1;
    if (blob) return blob;
  }
  return exportTiled(ow, oh, png, onProgress); // 太大或原生編碼失敗時改用分段
}
let saving = false;
async function saveLayers() {
  if (!L.W || saving) return;
  saving = true; $('#lSave').disabled = true;
  const d = outDims(), png = hasAlpha(flatten()), ext = png ? 'png' : 'jpg';
  toast(`輸出 ${d.w}×${d.h} 中…`, 60000);
  try {
    const blob = await renderBlob(d.w, d.h, png, p => toast(`輸出 ${d.w}×${d.h} 中… ${Math.round(p * 100)}%`, 60000));
    const file = new File([blob], `修圖達人-疊圖-${d.w}x${d.h}-${Date.now()}.${ext}`, { type: blob.type });
    $('#toast').hidden = true;
    try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); L.dirty = false; return; } }
    catch (e) { if (e.name === 'AbortError') return; }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    L.dirty = false; toast(`已下載 ${d.w}×${d.h}${png ? '（有透明區域，存成 PNG）' : ''}`);
  } catch (e) {
    toast('輸出失敗：' + (e.message || '手機記憶體不足，請把解析度調小一點'), 6000);
  } finally { saving = false; $('#lSave').disabled = false; }
}
syncColor();
