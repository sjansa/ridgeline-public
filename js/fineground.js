// fineground.js -- the 1 m terrain saved on the phone (near.js), for looking over a map: which tiles
// are worth showing at a zoom, read one at a time, cut to the map, and shaded like its 10 m ground.
// The viewer (map3d.js) and the AR model (areaview.js) both use it. Nothing is downloaded here.

import { savedTiles, readTile } from './near.js?v=1216.1843-d863677';

const ON = 3, OFF = 3.6;        // ground meters per screen pixel: 1 m comes in below ON, goes out above OFF
const MAX_TILES = 6;            // about 1.1 km square each; shown at once, nearest first

/** The lightness the area's 10 m picture was drawn with: its lowest and highest ground. */
function range(g) {
  if (!g._range) {
    let lo = Infinity, hi = -Infinity;
    for (const z of g.data) { if (z < lo) lo = z; if (z > hi) hi = z; }
    g._range = [lo * g.unit, hi * g.unit];
  }
  return g._range;
}

/** Cut a tile to the map g and fill its holes from it: {id, west, south, east, north, cols, rows, data, unit, cut: sides at the map's edge}, or null. */
export function groundOf(g, t) {
  const d = t.step, e9 = 1e-9;
  const c0 = Math.max(0, Math.ceil((g.west - t.west) / d - e9)), c1 = Math.min(t.cols - 1, Math.floor((g.east - t.west) / d + e9));
  const r0 = Math.max(0, Math.ceil((t.north - g.north) / d - e9)), r1 = Math.min(t.rows - 1, Math.floor((t.north - g.south) / d + e9));
  const cols = c1 - c0 + 1, rows = r1 - r0 + 1;
  if (cols < 20 || rows < 20) return null;
  const out = new Uint16Array(cols * rows), west = t.west + c0 * d, north = t.north - r0 * d;
  for (let r = 0, o = 0; r < rows; r++) for (let c = 0; c < cols; c++, o++) {
    let v = t.data[(r + r0) * t.cols + c + c0];
    if (v === t.nodata) { const z = g.sample(west + c * d, north - r * d); v = z === z ? Math.max(0, Math.round(z / t.unit)) : 0; }
    out[o] = v;
  }
  return { id: t.id, west, north, east: west + (cols - 1) * d, south: north - (rows - 1) * d, step: d, cols, rows, data: out, unit: t.unit,
    cut: { w: c0 > 0, e: c1 < t.cols - 1, n: r0 > 0, s: r1 < t.rows - 1 } };
}

/** Height in meters on a ground piece, NaN off it. */
export function sampleGround(t, lon, lat) {
  const fx = (lon - t.west) / t.step, fy = (t.north - lat) / t.step;
  if (!(fx >= 0 && fy >= 0 && fx <= t.cols - 1 && fy <= t.rows - 1)) return NaN;
  const c = Math.min(t.cols - 2, fx | 0), r = Math.min(t.rows - 2, fy | 0), tx = fx - c, ty = fy - r, i = r * t.cols + c, d = t.data;
  const a = d[i] + (d[i + 1] - d[i]) * tx, b = d[i + t.cols] + (d[i + t.cols + 1] - d[i + t.cols]) * tx;
  return (a + (b - a) * ty) * t.unit;
}

/** Its picture: relief() of mappick.js and the brightening of areaTexture() (map3d.js), so it matches the ground around it. */
export function shadeGround(g, t) {
  const { cols, rows, data, unit } = t, [lo, hi] = range(g), span = Math.max(1, hi - lo);
  const kx = unit / (2 * t.step * g.cellE / g.dx), ky = unit / (2 * t.step * g.cellN / g.dy);
  const cv = document.createElement('canvas'); cv.width = cols; cv.height = rows;
  const ctx = cv.getContext('2d'), img = ctx.createImageData(cols, rows), px = new Uint32Array(img.data.buffer);
  const up = (a, b) => 255 - (255 - a) * (255 - b) / 255;
  for (let r = 0, i = 0; r < rows; r++) {
    const n = r > 0 ? -cols : 0, s = r < rows - 1 ? cols : 0;
    for (let c = 0; c < cols; c++, i++) {
      const gx = (data[c < cols - 1 ? i + 1 : i] - data[c > 0 ? i - 1 : i]) * kx, gy = (data[i + s] - data[i + n]) * ky;
      const shade = Math.max(0, (gx * 0.5 + gy * 0.5 + Math.SQRT1_2) / Math.sqrt(gx * gx + gy * gy + 1));
      const h = (data[i] * unit - lo) / span, v = 0.12 + 0.88 * shade * shade;
      px[i] = 0xff000000 | up((92 + 140 * h) * v, 76) << 16 | up((78 + 150 * h) * v, 70) << 8 | up((60 + 150 * h) * v, 62);
    }
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}

/** Whether a point (lat, lon) is on one of these tiles. */
const on = (t, lat, lon) => lon >= t.west && lon <= t.east && lat >= t.south && lat <= t.north;

/** The 1 m pieces in use for one view of a map, kept in step with where it looks. */
export class FineGround {
  /** add(piece), remove(piece): called as pieces come and go. step: cells of the 10 m grid per cell of its mesh; most: pieces at once. */
  constructor(grid, { add, remove, step = 1, most = MAX_TILES }) {
    Object.assign(this, { grid, add, remove, most, inset: 12 * step, pieces: new Map(), want: null, busy: false, closed: false, bad: new Set() });
    this.saved = savedTiles([grid.west, grid.south, grid.east, grid.north]).catch(() => []);
  }
  /** Any 1 m terrain on the phone for this map? */
  async any() { return (await this.saved).length > 0; }
  /** Looking at (lat, lon), k meters per pixel, r meters around it: have the right pieces. Resolves when in place. */
  async look(lat, lon, k, r) {
    this.want = { lat, lon, k, r };
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.want && !this.closed) { const w = this.want; this.want = null; await this.settle(w); }
    } finally { this.busy = false; }
  }
  async settle({ lat, lon, k, r }) {
    const all = await this.saved, show = k < (this.pieces.size ? OFF : ON);
    const mN = this.grid.cellN / this.grid.dy, mE = this.grid.cellE / this.grid.dx;
    // how far the tile is from the point looked at: 0 on it
    const far = t => Math.hypot(Math.max(0, t.west - lon, lon - t.east) * mE, Math.max(0, t.south - lat, lat - t.north) * mN);
    const list = show ? all.filter(t => !this.bad.has(t.id)).map(t => [far(t), t]).filter(([d]) => d < r).sort((a, b) => a[0] - b[0]).slice(0, this.most).map(x => x[1]) : [];
    for (const [id, p] of this.pieces) if (!list.some(t => t.id === id)) { this.pieces.delete(id); this.remove(p); }
    for (const t of list) {
      if (this.closed || this.want) return;             // moved on: start again from there
      if (this.pieces.has(t.id)) continue;
      const raw = await readTile(t), p = raw && groundOf(this.grid, raw);
      if (this.closed) return;
      if (!p) { this.bad.add(t.id); continue; }
      this.pieces.set(t.id, p);
      await this.add(p);
      await new Promise(res => setTimeout(res));        // let fingers through between pieces
    }
  }
  has(lat, lon) { for (const p of this.pieces.values()) if (on(p, lat, lon)) return true; return false; }
  /**
   * Where the 10 m ground makes way for a piece: [west, south, east, north]. It runs a little under the
   * piece's edge, except where another piece or the map's edge is there. Also notes on the piece which
   * sides meet the 10 m ground (open: west, south, east, north).
   */
  hole(p) {
    const m = this.inset, dLat = m * this.grid.dy / this.grid.cellN, dLon = m * this.grid.dx / this.grid.cellE;
    const lat = (p.south + p.north) / 2, lon = (p.west + p.east) / 2, past = 2e-4, over = 1e-5;
    p.open = [!p.cut.w && !this.has(lat, p.west - past), !p.cut.s && !this.has(p.south - past, lon),
      !p.cut.e && !this.has(lat, p.east + past), !p.cut.n && !this.has(p.north + past, lon)];
    const [w, s, e, n] = p.open;
    return [p.west + (w ? dLon : -over), p.south + (s ? dLat : -over), p.east - (e ? dLon : -over), p.north - (n ? dLat : -over)];
  }
  close() { this.closed = true; this.want = null; this.pieces.clear(); }
}
