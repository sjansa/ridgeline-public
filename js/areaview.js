// areaview.js -- look over a saved map area: the terrain in 3D with its runs, lifts and names, to
// drag, zoom, turn and tilt; and on iPhones with ARKit, the same model set on a table (AreaARPlugin.swift).

import { make3d, MAX_TILT, areaTexture, fineStep, RUN_COLOR } from './map3d.js?v=1216.1843-d863677';
import { FineGround, shadeGround } from './fineground.js?v=1216.1843-d863677';
import { in3dep } from './near.js?v=1216.1843-d863677';
import { wireMapGestures } from './mapgest.js?v=1216.1843-d863677';
import { fmtHeight } from './units.js?v=1216.1843-d863677';
import { tell } from './ask.js?v=1216.1843-d863677';

const D2R = Math.PI / 180;
const START_TILT = 50 * D2R;
const SETTLE_MS = 160;        // after the last movement: draw the full mesh again
const AR_RUN_NAMES = 80;      // run names sent to the AR model, longest runs first
const LABEL = { lift: '#dcc8ff', peak: '#ffffff', run: c => (c === 3 || c === 4 ? '#ffb3aa' : c === 1 ? '#9be8b0' : c === 2 ? '#a9ccff' : '#d5dade') };

const meters = (a, b) => Math.hypot((b[0] - a[0]) * 110540, (b[1] - a[1]) * 111320 * Math.cos(a[0] * D2R));

/** Names to show: [{kind, text, lat, lon, z, len, color}], the most important first; one per name. */
export function areaLabels(grid, prep) {
  const along = (f, kind, color) => {
    let len = 0; const at = [0];
    for (let i = 1; i < f.pts.length; i++) at.push(len += meters(f.pts[i - 1], f.pts[i]));
    const i = Math.max(0, at.findIndex(d => d >= len / 2)), p = f.pts[i];
    return { kind, text: f.name, lat: p[0], lon: p[1], z: f.z[i], len, color };
  };
  const longest = list => {
    const by = new Map();
    for (const l of list) if (l.text && grid.contains(l.lon, l.lat) && Number.isFinite(l.z) && !(by.get(l.text)?.len >= l.len)) by.set(l.text, l);
    return [...by.values()].sort((a, b) => b.len - a.len);
  };
  const peaks = prep.peaks.filter(p => p.name && grid.contains(p.lon, p.lat))
    .map(p => ({ kind: 'peak', text: p.name, ele: p.ele, lat: p.lat, lon: p.lon, z: grid.sample(p.lon, p.lat), len: 0, color: LABEL.peak }))
    .sort((a, b) => b.z - a.z);
  return [...longest(prep.lifts.map(l => along(l, 'lift', LABEL.lift))), ...peaks, ...longest(prep.runs.map(r => along(r, 'run', LABEL.run(r.cls))))];
}

const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };

/**
 * The AR model's data for the plugin: heights (Uint16, quarter meters above base, row 0 north), the
 * ground picture, runs, lift cables and names. x is meters east of the west edge, y meters south
 * of the north edge, z meters above base.
 */
export function arModel({ grid: g, prep, name }, layers) {
  const mE = g.cellE / g.dx, mN = g.cellN / g.dy, step = fineStep(g);
  const cols = Math.floor((g.cols - 1) / step) + 1, rows = Math.floor((g.rows - 1) / step) + 1;
  const z = new Float32Array(cols * rows);
  let base = Infinity;
  for (let r = 0, i = 0; r < rows; r++) for (let c = 0; c < cols; c++, i++) { z[i] = g.data[r * step * g.cols + c * step] * g.unit; base = Math.min(base, z[i]); }
  const heights = Uint16Array.from(z, v => Math.round((v - base) * 4));
  const xyz = (lat, lon, h) => [(lon - g.west) * mE, (g.north - lat) * mN, h - base].map(v => Math.round(v * 10) / 10);
  const labels = areaLabels(g, prep);
  const keep = [...labels.filter(l => (l.kind === 'lift' ? layers.lifts : l.kind === 'peak')), ...(layers.runs ? labels.filter(l => l.kind === 'run').slice(0, AR_RUN_NAMES) : [])];
  return {
    name, cols, rows, base, width: (cols - 1) * step * g.cellE, depth: (rows - 1) * step * g.cellN,
    // how much of the picture the mesh spans (the last cells may not make a whole step)
    u: (cols - 1) * step / (g.cols - 1), v: (rows - 1) * step / (g.rows - 1),
    heights: b64(new Uint8Array(heights.buffer)),
    picture: areaTexture(g, prep, { runs: false, lifts: false, strong: true }, 4096).toDataURL('image/jpeg', 0.88).split(',')[1],
    runs: layers.runs ? prep.runs.map(r => ({ color: RUN_COLOR(r.cls), pts: r.pts.filter(p => g.contains(p[1], p[0])).flatMap(p => xyz(p[0], p[1], g.sample(p[1], p[0]))) })).filter(r => r.pts.length >= 6) : [],
    lifts: layers.lifts ? prep.lifts.map(l => l.pts.map((p, i) => [p, l.z[i]]).filter(([p], i, a) => (i % 3 === 0 || i === a.length - 1) && g.contains(p[1], p[0])).flatMap(([p, h]) => xyz(p[0], p[1], h))).filter(a => a.length >= 6) : [],
    labels: keep.map(l => { const [x, y, h] = xyz(l.lat, l.lon, l.z); return { kind: l.kind, text: l.text, color: l.color, x, y, z: h, len: Math.round(l.len) }; }),
    names: layers.names,
  };
}

/** A piece of 1 m ground for the AR model: every other height (about 2 m) and the whole picture. Same axes as arModel. */
function arPiece(g, t, base) {
  const mE = g.cellE / g.dx, mN = g.cellN / g.dy, cols = (t.cols + 1) >> 1, rows = (t.rows + 1) >> 1, h = new Uint16Array(cols * rows);
  for (let r = 0, i = 0; r < rows; r++) for (let c = 0; c < cols; c++, i++) h[i] = Math.max(0, Math.round((t.data[r * 2 * t.cols + c * 2] * t.unit - base) * 4));
  return { id: t.id, cols, rows, x: (t.west - g.west) * mE, y: (g.north - t.north) * mN, dx: 2 * t.step * mE, dy: 2 * t.step * mN,
    u: (cols - 1) * 2 / (t.cols - 1), v: (rows - 1) * 2 / (t.rows - 1),
    heights: b64(new Uint8Array(h.buffer)), picture: shadeGround(g, t).toDataURL('image/jpeg', 0.85).split(',')[1] };
}

/** Show the model in AR until it is closed. As it grows or the phone comes close, it asks for finer ground. */
function openAR(data, layers) {
  const g = data.grid, model = arModel(data, layers), C = window.Capacitor;
  const mE = g.cellE / g.dx, mN = g.cellN / g.dy, base = model.base;
  const send = (name, o) => C.nativePromise('AreaAR', name, o).catch(() => {});
  // the boxes the 10 m ground is left out of, as shares of its picture
  const holes = () => send('holes', { holes: [...fine.pieces.values()].map(p => { const [w, s, e, n] = fine.hole(p); return [(w - g.west) / (g.east - g.west), (g.north - n) / (g.north - g.south), (e - g.west) / (g.east - g.west), (g.north - s) / (g.north - g.south)]; }) });
  const fine = new FineGround(g, {
    step: fineStep(g), most: 4,
    add: async p => { await send('piece', arPiece(g, p, base)); await holes(); },
    remove: p => { send('dropPiece', { id: p.id }); holes(); },
  });
  return new Promise((done, fail) => {
    C.nativeCallback('AreaAR', 'open', model, (r, err) => {
      if (err || !r || r.closed) { fine.close(); if (err) fail(err); else done(); return; }
      // at twice the viewer's scale: a phone held to a model is brought closer still, and has three pixels to a point
      if (r.k) fine.look(g.north - r.y / mN, g.west + r.x / mE, r.k / 2, 700);
    });
  });
}

const arPlugin = () => !!window.Capacitor?.PluginHeaders?.some(h => h.name === 'AreaAR');
let arOk = null;
/** Whether this phone can show the model in AR (iPhones with ARKit). */
export const arSupported = async () => (arOk ??= arPlugin() ? await window.Capacitor.nativePromise('AreaAR', 'supported').then(r => !!r.value, () => false) : false);

/** $: getElementById. freeCamera(): stop the app's own camera for AR; resolves to a function that starts it again. onClose(). */
export function initAreaView({ $, freeCamera, onClose }) {
  const el = $('areaView'), cv = el.querySelector('canvas');
  let a = null, queued = false;        // the open area: {data, m3, labels, layers, view, fitK, mE, mN, z0, busy}

  let moving = false, settle = 0;
  const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; draw(); }); } };
  /** Redraw for a movement: the lighter mesh until it stops. */
  const redrawMoving = () => {
    moving = true; clearTimeout(settle);
    settle = setTimeout(() => { moving = false; redraw(); detail(); }, SETTLE_MS);
    redraw();
  };
  /** The part of the screen clear of the bars, where the view is centered. */
  function frame() {
    const W = cv.clientWidth, H = cv.clientHeight;
    const top = el.querySelector('.dpTop').getBoundingClientRect().bottom, bar = $('avBar').getBoundingClientRect();
    const beside = bar.left > W * 0.3;       // on its side: the bar is at the right, the map left of it
    const w = beside ? bar.left : W, h = Math.max(120, (beside ? H : bar.top) - top);
    return { W, H, ox: w / 2, oy: top + h / 2, w, h };
  }
  function fit() {
    const g = a.data.grid, f = frame();
    const wm = (g.east - g.west) * a.mE, hm = (g.north - g.south) * a.mN;
    a.fitK = 1.12 * Math.max(wm / f.w, hm * Math.cos(START_TILT) / f.h);
    a.view = { cx: (g.west + g.east) / 2, cy: (g.south + g.north) / 2, k: a.fitK, rot: 0, tilt: START_TILT };
    $('avTilt').value = Math.round(START_TILT / D2R);
  }
  /** Whether the ground hides a point: steps along the sight line. */
  function hidden(c, lat, lon, z) {
    const [x, y] = a.m3.local(lat, lon), e = c.eye;
    for (let i = 1; i < 60; i++) {
      const t = i / 61, X = e[0] + (x - e[0]) * t, Y = e[1] + (y - e[1]) * t, Z = e[2] + (z - e[2]) * t;
      if (a.m3.height(a.m3.lat0 + Y / a.mN, a.m3.lon0 + X / a.mE) > Z + 4) return true;
    }
    return false;
  }
  function draw() {
    if (!a || el.hidden) return;
    const f = frame(), { W, H } = f, dpr = Math.min(2, devicePixelRatio || 1);
    if (a.m3.lost) { build(); for (const p of a.fine.pieces.values()) a.m3.addPiece(p, shadeGround(a.data.grid, p)); holes(); }   // iOS dropped the GPU context
    const v = { ...a.view, W, H, ox: f.ox, oy: f.oy, mE: a.mE, mN: a.mN, fw: f.w, fh: f.h, z0: a.z0 };
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d'), c = a.m3.camera(v);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.drawImage(a.m3.render(v, W, H, dpr, moving), 0, 0, W, H);
    if (!a.layers.names) return;
    g.font = '600 12px Barlow, system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
    // names keep clear of the title, the close button and the bar
    const taken = bars().map(r => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, w: r.width / 2 + 2, h: r.height / 2 + 9 }));
    for (const l of a.labels) {
      if ((l.kind === 'lift' && !a.layers.lifts) || (l.kind === 'run' && !a.layers.runs)) continue;
      const z = l.kind === 'lift' ? l.z : Math.max(l.z, a.m3.height(l.lat, l.lon) || 0), p = a.m3.project(v, c, l.lat, l.lon, z);
      if (!p || p[0] < 0 || p[0] > W || p[1] < 0 || p[1] > H) continue;
      if (l.kind !== 'peak' && l.len / a.view.k < (l.kind === 'lift' ? 30 : 70)) continue;   // too short on screen to name
      const text = l.kind === 'peak' ? `▲ ${l.text}${l.ele ? ` ${fmtHeight(l.ele)}` : ''}` : l.text;
      const w = g.measureText(text).width / 2 + 5, x = p[0], y = p[1] - 11;
      if (taken.some(t => Math.abs(t.x - x) < t.w + w && Math.abs(t.y - y) < t.h) || hidden(c, l.lat, l.lon, z)) continue;
      taken.push({ x, y, w, h: 17 });
      g.strokeStyle = 'rgba(8, 18, 26, 0.85)'; g.lineWidth = 4; g.strokeText(text, x, y);
      g.fillStyle = l.color; g.fillText(text, x, y);
    }
  }
  function build() { a.m3 = make3d(a.data.grid, a.data.prep, a.mE, a.mN, { strong: true, block: true, fine: true, lines: true, show: a.layers }); }
  const bars = () => [$('avTitle').parentNode, $('avClose'), $('avBar')].map(x => x.getBoundingClientRect());
  const holes = () => a.m3.setHoles([...a.fine.pieces.values()].map(p => a.fine.hole(p)));

  /** Have the 1 m ground for where the view has come to rest, and say which is shown. */
  async function detail() {
    if (!a) return;
    const me = a, f = frame(), V = a.view;
    note();
    await a.fine.look(V.cy, V.cx, V.k, V.k * Math.max(f.w, f.h) * 0.9);
    if (a === me) note();
  }
  function note() {
    const V = a.view, one = a.fine.has(V.cy, V.cx);
    $('avNote').textContent = one ? '1 m terrain' : V.k < 3 && in3dep(V.cy, V.cx) ? '10 m terrain (1 m not saved here)' : '10 m terrain';
  }

  function move(from, to, scale, turn) {
    const V = a.view, g = a.data.grid, r = V.rot;
    // zoom and turn about the middle; a drag moves the map at the middle's scale
    const dx = (to.x - from.x) * V.k, dy = (to.y - from.y) * V.k / Math.cos(V.tilt);
    V.cx = Math.min(g.east, Math.max(g.west, V.cx + (-dx * Math.cos(r) - dy * Math.sin(r)) / a.mE));
    V.cy = Math.min(g.north, Math.max(g.south, V.cy + (-dx * Math.sin(r) + dy * Math.cos(r)) / a.mN));
    V.k = Math.min(a.fitK * 1.6, Math.max(a.minK, V.k / scale));
    V.rot = (r + turn) % (2 * Math.PI);
    redrawMoving();
  }
  function tilt(t) {
    a.view.tilt = Math.min(MAX_TILT, Math.max(0, t));
    $('avTilt').value = Math.round(a.view.tilt / D2R);
    redrawMoving();
  }
  const forget = wireMapGestures(cv, {
    on: () => !!a && !a.busy,
    center: () => { const f = frame(); return { x: f.ox, y: f.oy }; },
    move, tilt: d => tilt(a.view.tilt + d),
  });

  function close() {
    if (!a || a.busy) return;
    a.fine.close(); a.m3.free(); a = null; forget(); clearTimeout(settle); moving = false;
    cv.width = cv.height = 0;
    el.hidden = true;
    onClose();
  }
  async function viewAR() {
    if (!a || a.busy) return;
    a.busy = true; $('avAR').disabled = true;
    let resume = null;
    try {
      resume = await freeCamera();
      await openAR(a.data, a.layers);
    } catch (e) { await tell(e.message || String(e), 'AR'); }
    finally {
      if (a) a.busy = false;
      $('avAR').disabled = false;
      await resume?.();
      redraw();
    }
  }
  for (const b of $('avLayers').children) b.onclick = () => {
    if (!a) return;
    const k = b.dataset.l;
    a.layers[k] = !a.layers[k]; b.setAttribute('aria-pressed', a.layers[k]);
    a.m3.show = a.layers;
    redraw();
  };
  $('avTilt').oninput = e => a && tilt(e.target.value * D2R);
  $('avReset').onclick = () => { if (a) { fit(); redraw(); detail(); } };
  $('avAR').onclick = viewAR;
  $('avClose').onclick = close;
  addEventListener('resize', () => a && redraw());

  /** data: {grid, prep, name}. */
  return async function open(data) {
    const g = data.grid;
    a = { data, layers: { runs: true, lifts: true, names: true }, labels: areaLabels(g, data.prep), mE: g.cellE / g.dx, mN: g.cellN / g.dy, z0: g.sample((g.west + g.east) / 2, (g.south + g.north) / 2) };
    try { build(); } catch (e) { console.warn('3D map:', e); }
    if (a.m3) {
      const me = a;
      a.fine = new FineGround(g, {
        step: fineStep(g),
        add: p => { if (a !== me) return; a.m3.addPiece(p, shadeGround(g, p)); holes(); note(); redraw(); },
        remove: p => { if (a !== me) return; a.m3.removePiece(p.id); holes(); redraw(); },
      });
      a.minK = 0.8;
      a.fine.any().then(y => { if (a === me && y) a.minK = 0.25; });
    }
    if (!a.m3) { a = null; throw new Error('This phone cannot draw the 3D map.'); }
    $('avAR').hidden = !(await arSupported());
    $('avTitle').textContent = data.name;
    for (const b of $('avLayers').children) b.setAttribute('aria-pressed', 'true');
    el.hidden = false;
    fit(); draw(); note();
  };
}
