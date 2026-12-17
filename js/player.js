// player.js -- a day replayed on the area's shaded map: the track as a smooth line with a fading
// tail, the dot where the skier was, runs and lifts underneath. Draws into any canvas: the
// in-app player (slider, play) and the video (videoTimeline; portrait, landscape or square, framed
// by the user: moved, zoomed and turned) share it.

import { relief } from './mappick.js?v=1216.1803-545b4b3';
import { CLASS_COLOR } from './runs.js?v=1216.1803-545b4b3';
import { trackAt, APP_NAME } from './runlog.js?v=1216.1803-545b4b3';
import { make3d } from './map3d.js?v=1216.1803-545b4b3';

const D2R = Math.PI / 180;
const RUN_COLOR = c => (c === 3 || c === 4 ? '#ff5a4a' : CLASS_COLOR[c] || '#8a8f98');
const LIFT_COLOR = '#b98cff';
const TAIL_MS = 6 * 60e3;          // the bright part of the trail: the last few minutes
export const TRACK_COLORS = ['#ffd84a', '#4fd1ff', '#ff7ad9', '#9cff6b'];

export class DayPlayer {
  /**
   * grid: the area's terrain grid; prep: its prepared runs and lifts.
   * tracks: [{ name, color, track (smoothTrack), segs }].
   */
  constructor(grid, prep, tracks) {
    Object.assign(this, { grid, prep, tracks });
    let s = 90, w = 180, n = -90, e = -180;
    for (const T of tracks) for (const p of T.track) { s = Math.min(s, p.lat); n = Math.max(n, p.lat); w = Math.min(w, p.lon); e = Math.max(e, p.lon); }
    if (s > n) { s = grid.south; n = grid.north; w = grid.west; e = grid.east; }
    this.box = { s, w, n, e, lat0: (s + n) / 2 };
    this.t0 = Math.min(...tracks.map(T => T.track[0]?.t ?? Infinity));
    this.t1 = Math.max(...tracks.map(T => T.track.at(-1)?.t ?? -Infinity));
  }

  /** The view for a canvas area: meters per pixel and the center, fitting the tracks with a margin. */
  fit(W, H, pad = 0.12) {
    const b = this.box, mE = 111320 * Math.cos(b.lat0 * D2R), mN = 110540;
    const wm = Math.max(600, (b.e - b.w) * mE), hm = Math.max(600, (b.n - b.s) * mN);
    const k = Math.max(wm / (W * (1 - 2 * pad)), hm / (H * (1 - 2 * pad)));
    return { k, mE, mN, cx: (b.w + b.e) / 2, cy: (b.s + b.n) / 2, rot: 0, W, H };
  }
  /**
   * The view for a canvas area from a framing: {cx, cy (degrees), rot (radians, clockwise),
   * span (meters across the width), ox, oy (where the center goes; the canvas center if not given),
   * and for a tilted 3D view tilt (radians from straight down), fw, fh (the frame's size in pixels)
   * and z0 (the ground height the framing is measured at)}, so one framing serves the preview and
   * the video alike.
   */
  framed(W, H, f) {
    const b = this.box;
    const v = { k: f.span / W, mE: 111320 * Math.cos(b.lat0 * D2R), mN: 110540, cx: f.cx, cy: f.cy, rot: f.rot || 0, ox: f.ox ?? W / 2, oy: f.oy ?? H / 2, W, H };
    const m = f.tilt > 0.001 && this.map3d(v);
    if (m) Object.assign(v, { tilt: f.tilt, fw: f.fw || W, fh: f.fh || H, z0: f.z0 ?? 0, m3: m }, { cam: m.camera({ ...v, tilt: f.tilt, fw: f.fw || W, fh: f.fh || H, z0: f.z0 ?? 0 }) });
    return v;
  }
  /** The 3D map (map3d.js), made on first use; null where WebGL2 is missing. */
  map3d(v) {
    if (this._m3?.lost) this._m3 = undefined;      // iOS dropped the GPU context: build it again
    if (this._m3 === undefined) {
      try { this._m3 = make3d(this.grid, this.prep, v.mE, v.mN); } catch (e) { console.warn('3D map:', e); this._m3 = null; }
    }
    return this._m3;
  }
  /** Ground height at a place (m), for the 3D view. */
  z(v, lat, lon) { const z = v.m3 ? v.m3.height(lat, lon) : this.grid.sample(lon, lat); return Number.isFinite(z) ? z : v.z0; }
  px(v, lat, lon) {
    if (v.m3) return v.m3.project(v, v.cam, lat, lon, this.z(v, lat, lon) + 4);
    const x = (lon - v.cx) * v.mE / v.k, y = -(lat - v.cy) * v.mN / v.k, ox = v.ox ?? v.W / 2, oy = v.oy ?? v.H / 2;
    if (!v.rot) return [ox + x, oy + y];
    const c = Math.cos(v.rot), s = Math.sin(v.rot);
    return [ox + x * c - y * s, oy + x * s + y * c];
  }
  /** The inverse of px: the place under a canvas point. -> {lat, lon} */
  at(v, X, Y) {
    if (v.m3) return v.m3.unproject(v, v.cam, X, Y);
    let x = X - (v.ox ?? v.W / 2), y = Y - (v.oy ?? v.H / 2);
    if (v.rot) { const c = Math.cos(v.rot), s = Math.sin(v.rot); [x, y] = [x * c + y * s, -x * s + y * c]; }
    return { lon: v.cx + x * v.k / v.mE, lat: v.cy - y * v.k / v.mN };
  }

  /** The map under the tracks (relief, runs, lifts), drawn once per size. */
  base(W, H, dpr = 1, frame = null) {
    const key = `${W}x${H}@${dpr}${frame ? `/${frame.cx},${frame.cy},${frame.rot},${frame.span},${frame.ox},${frame.oy},${frame.tilt},${frame.fw},${frame.fh},${frame.z0}` : ''}`;
    if (this._m3?.lost) this._base = null;
    if (this._base?.key === key) return this._base;
    // one canvas, reused: a new one per gesture step soon exhausts the phone's canvas memory
    const v = frame ? this.framed(W, H, frame) : this.fit(W, H), c = (this._baseCanvas ??= document.createElement('canvas'));
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1; ctx.setLineDash([]);
    ctx.fillStyle = '#0c1a22'; ctx.fillRect(0, 0, W, H);
    if (v.m3) {
      // tilted: the terrain in 3D, with the runs and lifts already on it
      ctx.drawImage(v.m3.render(v, W, H, dpr), 0, 0, W, H);
      this._base = { key, c, v };
      return this._base;
    }
    // the relief, turned with the view about the view's center
    const g = this.grid, u0 = { ...v, rot: 0 }, [x0, y0] = this.px(u0, g.north, g.west), [x1, y1] = this.px(u0, g.south, g.east);
    ctx.imageSmoothingEnabled = true;
    ctx.save();
    const ox = v.ox ?? W / 2, oy = v.oy ?? H / 2;
    ctx.translate(ox, oy); ctx.rotate(v.rot); ctx.translate(-ox, -oy);
    ctx.drawImage(relief(g), x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
    ctx.fillStyle = 'rgba(8, 18, 26, 0.25)'; ctx.fillRect(0, 0, W, H);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const line = (pts, color, width, alpha, dash = null) => {
      ctx.beginPath();
      pts.forEach((p, i) => { const [x, y] = this.px(v, p[0], p[1]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
      ctx.strokeStyle = color; ctx.lineWidth = width; ctx.globalAlpha = alpha; ctx.setLineDash(dash || []); ctx.stroke();
    };
    const u = Math.max(1, Math.min(W, H) / 400);
    for (const r of this.prep.runs) line(r.pts, RUN_COLOR(r.cls), 1.4 * u, 0.38);
    for (const l of this.prep.lifts) line(l.pts, LIFT_COLOR, 1.4 * u, 0.6, [5 * u, 4 * u]);
    ctx.globalAlpha = 1; ctx.setLineDash([]);
    this._base = { key, c, v };
    return this._base;
  }

  /**
   * Draw the moment t (ms) into ctx (CSS pixels W x H). o: {dpr, label (top text), sub, frame,
   * from (ms: the trail starts here; the parts cut off show grey, for trimming a day)}.
   */
  draw(ctx, W, H, t, o = {}) {
    const dpr = o.dpr || 1, B = this.base(W, H, dpr, o.frame), v = B.v;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(B.c, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const u = Math.max(1, Math.min(W, H) / 400);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const T of this.tracks) {
      const tr = T.track;
      if (!tr.length || t < tr[0].t) continue;
      if (o.from != null) this.smooth(ctx, v, tr, '#8d99a3', 2 * u, 0.55, [3 * u, 4 * u]);
      // the trail so far: faint; the last few minutes: bright, fading toward the old end
      let k = 0, k0 = 0;
      while (k < tr.length && tr[k].t <= t) k++;
      if (o.from != null) while (k0 < k && tr[k0].t < o.from) k0++;
      const pts = tr.slice(k0, k), now = trackAt(tr, t);
      if (o.from != null && k0) pts.unshift(trackAt(tr, o.from));
      pts.push(now);
      const onLift = s => T.segs.some(g => g.type === 'lift' && s >= g.t0 && s <= g.t1);
      this.smooth(ctx, v, pts, T.color, 2.6 * u, 0.6);
      const tail = pts.filter(p => p.t >= t - TAIL_MS);
      for (let i = 1; i < tail.length; i++) {
        const a = (tail[i].t - (t - TAIL_MS)) / TAIL_MS;
        this.smooth(ctx, v, [tail[i - 1], tail[i]], T.color, 4.2 * u, 0.6 + 0.4 * a, onLift(tail[i].t) ? [4 * u, 4 * u] : null);
      }
      const at = this.px(v, now.lat, now.lon);
      if (!at) continue;
      const [x, y] = at;
      ctx.globalAlpha = 1; ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(x, y, 6 * u, 0, 2 * Math.PI);
      ctx.fillStyle = T.color; ctx.fill();
      ctx.lineWidth = 2 * u; ctx.strokeStyle = '#fff'; ctx.stroke();
      if (this.tracks.length > 1 && T.name) {
        ctx.font = `600 ${12 * u}px system-ui, sans-serif`; ctx.fillStyle = '#fff';
        ctx.shadowColor = 'rgba(0,0,0,.7)'; ctx.shadowBlur = 4 * u;
        ctx.fillText(T.name, x + 9 * u, y - 8 * u);
        ctx.shadowBlur = 0;
      }
    }
    if (o.label || o.sub) {
      ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 6 * u;
      const y2 = o.label ? 58 * u : 36 * u;
      if (o.label) { ctx.font = `700 ${20 * u}px system-ui, sans-serif`; ctx.fillStyle = '#fff'; ctx.fillText(o.label, 16 * u, 36 * u, W - 32 * u); }
      if (o.sub) { ctx.font = `500 ${14 * u}px system-ui, sans-serif`; ctx.fillStyle = '#cfe3ee'; ctx.fillText(o.sub, 16 * u, y2, W - 32 * u); }
      ctx.shadowBlur = 0;
    }
    ctx.restore();
  }

  /** A polyline with rounded corners: quadratic curves through the midpoints. */
  smooth(ctx, v, pts, color, width, alpha, dash = null) {
    const P = pts.map(p => this.px(v, p.lat, p.lon)).filter(Boolean);
    if (P.length < 2) return;
    ctx.beginPath(); ctx.moveTo(P[0][0], P[0][1]);
    for (let i = 1; i < P.length - 1; i++) {
      const mx = (P[i][0] + P[i + 1][0]) / 2, my = (P[i][1] + P[i + 1][1]) / 2;
      ctx.quadraticCurveTo(P[i][0], P[i][1], mx, my);
    }
    ctx.lineTo(P.at(-1)[0], P.at(-1)[1]);
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.globalAlpha = alpha; ctx.setLineDash(dash || []); ctx.stroke();
    ctx.globalAlpha = 1;
  }
}

/** The closing card of a video: the day's totals. lines: [[label, value]]. */
export function drawCard(ctx, W, H, title, sub, lines, fade = 1) {
  const u = Math.min(W, H) / 400, block = lines.length ? 80 + 66 * (lines.length - 1) + 20 : sub ? 26 : 0;
  const top = Math.max(32 * u, (H - block * u) / 2);
  ctx.save();
  ctx.globalAlpha = fade;
  ctx.fillStyle = 'rgba(8, 18, 26, 0.82)'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#fff'; ctx.textAlign = 'center';
  ctx.font = `700 ${26 * u}px system-ui, sans-serif`; ctx.fillText(title || '', W / 2, top, W - 24 * u);
  ctx.font = `500 ${15 * u}px system-ui, sans-serif`; ctx.fillStyle = '#cfe3ee'; ctx.fillText(sub || '', W / 2, top + 26 * u, W - 24 * u);
  let y = top + 80 * u;
  for (const [k, val] of lines) {
    ctx.font = `700 ${30 * u}px system-ui, sans-serif`; ctx.fillStyle = '#fff'; ctx.fillText(val, W / 2, y);
    ctx.font = `500 ${13 * u}px system-ui, sans-serif`; ctx.fillStyle = '#9fb6c3'; ctx.fillText(k, W / 2, y + 20 * u);
    y += 66 * u;
  }
  ctx.font = `600 ${12 * u}px system-ui, sans-serif`; ctx.fillStyle = '#6f8896'; ctx.fillText(APP_NAME, W / 2, H - 16 * u);
  ctx.restore();
}
