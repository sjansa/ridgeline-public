// map3d.js -- the day's map in 3D for the video: the shaded relief (with runs and lifts drawn on it)
// laid over the terrain grid and seen from a tilted camera. WebGL2, drawn into its own canvas; the
// tracks, dot and text are drawn over it in 2D by player.js, through project().
//
// The camera follows the 2D framing ({cx, cy, rot, span, ox, oy} in player.js) plus tilt (radians
// from straight down) and the frame's size (fw, fh, pixels). At tilt 0 it looks straight down and
// the scale at the ground (z0) matches the flat map's.

import { relief } from './mappick.js?v=1216.1843-d863677';
import { CLASS_COLOR } from './runs.js?v=1216.1843-d863677';
import { sampleGround } from './fineground.js?v=1216.1843-d863677';

export const RUN_COLOR = c => (c === 3 || c === 4 ? '#ff5a4a' : CLASS_COLOR[c] || '#8a8f98');
export const LIFT_COLOR = '#b98cff';
const MAX_VERTS_SIDE = 450;       // the video's mesh: about 30 m between vertices on a 10 m grid
const MAX_VERTS = 2.2e6;          // the viewer's and AR's: every 10 m cell up to about 15 x 15 km, every other one beyond

/** Every how many cells the detailed mesh (viewer, AR) takes a point. */
export function fineStep(g) {
  let s = 1;
  while (Math.ceil(g.cols / s) * Math.ceil(g.rows / s) > MAX_VERTS) s++;
  return s;
}
export const MAX_TILT = 65 * Math.PI / 180;

// position on screen and depth, from meters east, north and up
const PROJECT = `
uniform vec3 eye, rt, up, fw;     // camera position and axes (meters, east-north-up)
uniform vec4 scr;                 // f, ox, oy (pixels), unused
uniform vec2 size;                // canvas W, H (pixels)
uniform vec2 nf;                  // near, far
vec3 inCam(vec3 p) { p -= eye; return vec3(dot(p, rt), dot(p, up), dot(p, fw)); }
float depth(float d) {
  float A = (nf.y + nf.x) / (nf.y - nf.x), B = -2.0 * nf.y * nf.x / (nf.y - nf.x);
  return A * d + B;
}
vec4 place(vec3 c) {
  return vec4((scr.y * 2.0 / size.x - 1.0) * c.z + scr.x * 2.0 / size.x * c.x,
              (1.0 - scr.z * 2.0 / size.y) * c.z + scr.x * 2.0 / size.y * c.y, depth(c.z), c.z);
}`;
const MAX_HOLES = 8, SINK = '60.0';  // meters the ground goes down under finer ground (or a finer piece's open edge, under this)
const VS = `#version 300 es
in vec3 pos; in vec2 uv;${PROJECT}
uniform int holes; uniform vec4 hole[${MAX_HOLES}];    // where finer ground is drawn instead: west, south, east, north (meters)
out vec2 vuv; out float dist;
void main() {
  vec3 p = pos;
  // sunk rather than cut out: the surface stays whole, so no gap shows where the two differ
  for (int i = 0; i < holes; i++) if (uv.x < 1.5 && all(greaterThan(pos.xy, hole[i].xy)) && all(lessThan(pos.xy, hole[i].zw))) { p.z -= ${SINK}; break; }
  vec3 c = inCam(p); gl_Position = place(c); vuv = uv; dist = c.z;
}`;
const FS = `#version 300 es
precision highp float;
in vec2 vuv; in float dist;
uniform sampler2D tex; uniform vec3 haze; uniform vec2 fog;
out vec4 o;
void main() {
  vec3 c = vuv.x > 1.5 ? texture(tex, vec2(vuv.x - 2.0, vuv.y)).rgb * 0.3 + vec3(0.03, 0.05, 0.07) : texture(tex, vuv).rgb;
  float h = clamp((dist - fog.x) / max(1.0, fog.y - fog.x), 0.0, 1.0);
  o = vec4(mix(c, haze, 0.6 * h * h), 1.0);
}`;
// a piece of finer ground: only heights are stored, the rest follows from the vertex number
const PIECE_VS = `#version 300 es
in float h;${PROJECT}
uniform vec4 grid;                // west, north (meters), meters per column and row
uniform ivec2 dim; uniform float unit;
uniform bvec4 open;               // west, south, east, north: no other piece there
out vec2 vuv; out float dist;
void main() {
  int c = gl_VertexID % dim.x, r = gl_VertexID / dim.x;
  vec3 p = vec3(grid.x + float(c) * grid.z, grid.y - float(r) * grid.w, h * unit);
  // where it meets the 10 m ground its last row turns down, so no gap shows under its edge
  if (any(bvec4(open.x && c == 0, open.y && r == dim.y - 1, open.z && c == dim.x - 1, open.w && r == 0))) p.z -= ${SINK};
  vec3 q = inCam(p);
  gl_Position = place(q); vuv = vec2(c, r) / vec2(dim - 1); dist = q.z;
}`;
// runs and lifts: each stretch a strip of a steady width on screen, in front of the ground just behind it
const LINE_VS = `#version 300 es
in vec3 a, b, color;${PROJECT}
uniform vec3 wide;                // half width: meters on the ground, least and most pixels
out vec3 col; out float dist;
void main() {
  int i = gl_VertexID;
  bool end = i == 1 || i == 2 || i == 4; float side = i == 0 || i == 1 || i == 3 ? -1.0 : 1.0;
  vec3 A = inCam(a), B = inCam(b); float n = nf.x * 1.01;
  if (A.z < n && B.z < n) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  if (A.z < n) A = mix(A, B, (n - A.z) / (B.z - A.z)); else if (B.z < n) B = mix(B, A, (n - B.z) / (A.z - B.z));
  vec2 sa = scr.x * A.xy / A.z, sb = scr.x * B.xy / B.z, d = sb - sa; float len = length(d);
  d = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec3 P = end ? B : A;
  float w = clamp(wide.x * scr.x / P.z, wide.y, wide.z);
  P.xy += (vec2(-d.y, d.x) * side + d * (end ? 0.5 : -0.5)) * w * P.z / scr.x;
  gl_Position = place(P);
  float near = max(n, P.z - 3.0 - 0.002 * P.z);
  gl_Position.z = depth(near) / near * P.z;
  col = color; dist = P.z;
}`;
const LINE_FS = `#version 300 es
precision highp float;
in vec3 col; in float dist; uniform vec3 haze; uniform vec2 fog; out vec4 o;
void main() { float h = clamp((dist - fog.x) / max(1.0, fog.y - fog.x), 0.0, 1.0); o = vec4(mix(col, haze, 0.6 * h * h), 1.0); }`;
const HAZE = [12 / 255, 26 / 255, 34 / 255];

/**
 * The ground picture: the relief as on the flat map, at a few pixels per cell, with runs and lifts on it.
 * look: {runs, lifts: false leaves them out; strong: bolder lines, for looking at the map itself rather than a track on it}.
 */
export function areaTexture(g, prep, { runs = true, lifts = true, strong = false } = {}, max = 4096) {
  const room = max / Math.max(g.cols, g.rows), q = room >= 1 ? Math.min(2, Math.floor(room)) : room;
  const tc = document.createElement('canvas'); tc.width = Math.round(g.cols * q); tc.height = Math.round(g.rows * q);
  const ctx = tc.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(relief(g), 0, 0, tc.width, tc.height);
  // under a track the ground is dimmed; on its own it is brightened, most of all in the shadows
  if (strong) { ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = 'rgb(62, 70, 76)'; } else ctx.fillStyle = 'rgba(8, 18, 26, 0.25)';
  ctx.fillRect(0, 0, tc.width, tc.height);
  ctx.globalCompositeOperation = 'source-over';
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const tx = (lat, lon) => [(lon - g.west) / g.dx * q, (g.north - lat) / g.dy * q];
  const line = (pts, color, width, alpha, dash = null) => {
    ctx.beginPath();
    pts.forEach((p, i) => { const [x, y] = tx(p[0], p[1]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.globalAlpha = alpha; ctx.setLineDash(dash || []); ctx.stroke();
  };
  if (runs) for (const r of prep.runs) line(r.pts, RUN_COLOR(r.cls), (strong ? 1.9 : 1.1) * q, strong ? 0.9 : 0.5);
  if (lifts) for (const l of prep.lifts) line(l.pts, LIFT_COLOR, (strong ? 1.8 : 1.1) * q, strong ? 1 : 0.75, strong ? null : [5 * q, 4 * q]);
  return tc;
}

/** null where WebGL2 is not available. look: see areaTexture; block: true gives the map sides, as a solid piece;
 *  fine: true builds the detailed mesh (fineStep), with a lighter one to draw while moving;
 *  lines: true draws the runs and lifts as lines of a steady width on screen (show: {runs, lifts}) rather than on the ground picture. */
export function make3d(grid, prep, mE, mN, look = {}) {
  const cv = document.createElement('canvas');
  const gl = cv.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true });
  return gl ? new Map3D(cv, gl, grid, prep, mE, mN, look) : null;
}

class Map3D {
  constructor(cv, gl, grid, prep, mE, mN, look) {
    Object.assign(this, { cv, gl, grid, prep, mE, mN, lost: false });
    cv.addEventListener('webglcontextlost', e => { e.preventDefault(); this.lost = true; });
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const program = (vs, fs, names) => {
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return { p, loc: Object.fromEntries(['eye', 'rt', 'up', 'fw', 'scr', 'size', 'nf', 'haze', 'fog', ...names].map(n => [n, gl.getUniformLocation(p, n)])) };
    };
    this.main = program(VS, FS, ['tex', 'holes', 'hole']);
    const pg = this.main.p;
    this.pieces = new Map(); this.index = new Map(); this.holes = [];
    if (look.lines) {
      this.piecePg = program(PIECE_VS, FS, ['tex', 'grid', 'dim', 'open', 'unit']);
      this.linePg = program(LINE_VS, LINE_FS, ['wide']);
      this.show = { runs: true, lifts: true, ...look.show };
    }

    // the mesh: every step-th cell, positions in meters from the grid's west/north corner
    const g = grid, step = look.fine ? fineStep(g) : Math.max(1, Math.ceil(Math.max(g.cols, g.rows) / MAX_VERTS_SIDE));
    const nc = Math.floor((g.cols - 1) / step) + 1, nr = Math.floor((g.rows - 1) / step) + 1;
    const rim = look.block ? 2 * (nc + nr) - 4 : 0;       // the sides: a top and a bottom vertex for each on the edge
    const pos = new Float32Array((nc * nr + 2 * rim) * 3), uv = new Float32Array((nc * nr + 2 * rim) * 2);
    this.lon0 = g.west; this.lat0 = g.north;
    this.mesh = { step, nc, nr, z: new Float32Array(nc * nr) };
    for (let r = 0, i = 0; r < nr; r++) for (let k = 0; k < nc; k++, i++) {
      const gc = k * step, gr = r * step, z = g.data[gr * g.cols + gc] * g.unit;
      pos[i * 3] = gc * g.dx * mE; pos[i * 3 + 1] = -gr * g.dy * mN; pos[i * 3 + 2] = z; this.mesh.z[i] = z;
      uv[i * 2] = gc / (g.cols - 1); uv[i * 2 + 1] = gr / (g.rows - 1);
    }
    const idx = new Uint32Array(((nc - 1) * (nr - 1) + rim) * 6);
    for (let r = 0, j = 0; r < nr - 1; r++) for (let k = 0; k < nc - 1; k++) {
      const a = r * nc + k, b = a + 1, c = a + nc, d = c + 1;
      idx[j++] = a; idx[j++] = c; idx[j++] = b; idx[j++] = b; idx[j++] = c; idx[j++] = d;
    }
    // the lighter one: every other point of the same vertices (the last row and column always, so it reaches the sides)
    let light = null;
    if (look.fine) {
      const every2 = n => { const a = []; for (let i = 0; i < n - 1; i += 2) a.push(i); a.push(n - 1); return a; };
      const C = every2(nc), R = every2(nr);
      light = new Uint32Array((C.length - 1) * (R.length - 1) * 6);
      for (let r = 0, j = 0; r < R.length - 1; r++) for (let k = 0; k < C.length - 1; k++) {
        const a = R[r] * nc + C[k], b = R[r] * nc + C[k + 1], c = R[r + 1] * nc + C[k], d = R[r + 1] * nc + C[k + 1];
        light[j++] = a; light[j++] = c; light[j++] = b; light[j++] = b; light[j++] = c; light[j++] = d;
      }
    }
    if (rim) {
      const edge = [];
      for (let k = 0; k < nc - 1; k++) edge.push(k);
      for (let r = 0; r < nr - 1; r++) edge.push(r * nc + nc - 1);
      for (let k = nc - 1; k > 0; k--) edge.push((nr - 1) * nc + k);
      for (let r = nr - 1; r > 0; r--) edge.push(r * nc);
      let lo = Infinity; for (const z of this.mesh.z) if (z < lo) lo = z;
      lo -= 0.02 * Math.max(nc * step * g.cellE, nr * step * g.cellN);
      edge.forEach((e, i) => {
        for (const [o, z] of [[0, pos[e * 3 + 2]], [1, lo]]) {
          const n = nc * nr + i * 2 + o;
          pos[n * 3] = pos[e * 3]; pos[n * 3 + 1] = pos[e * 3 + 1]; pos[n * 3 + 2] = z;
          uv[n * 2] = uv[e * 2] + 2; uv[n * 2 + 1] = uv[e * 2 + 1];      // +2 marks a side for the shader
        }
        const a = nc * nr + i * 2, b = nc * nr + ((i + 1) % rim) * 2;
        idx.set([a, a + 1, b, b, a + 1, b + 1], ((nc - 1) * (nr - 1) + i) * 6);
      });
    }
    this.count = idx.length; this.rimCount = rim * 6; this.lightCount = light ? light.length : 0;
    this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
    const buf = (data, name, n) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      const l = gl.getAttribLocation(pg, name); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, n, gl.FLOAT, false, 0, 0);
    };
    buf(pos, 'pos', 3); buf(uv, 'uv', 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx.byteLength + (light ? light.byteLength : 0), gl.STATIC_DRAW);
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 0, idx);
    if (light) gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, idx.byteLength, light);

    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const af = gl.getExtension('EXT_texture_filter_anisotropic');
    if (af) gl.texParameterf(gl.TEXTURE_2D, af.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(af.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    this.paint(look.lines ? { runs: false, lifts: false, strong: true } : look);
    if (look.lines) this.trace();
  }

  /** The ground picture, with the runs and lifts asked for (areaTexture). */
  paint(look = {}) {
    const gl = this.gl, tc = areaTexture(this.grid, this.prep, look, Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE)));
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc);
    gl.generateMipmap(gl.TEXTURE_2D);
    tc.width = tc.height = 0;      // the canvas copy is no longer needed
  }
  /** Give the graphics memory back; the map cannot be drawn after. */
  free() { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); this.cv.width = this.cv.height = 0; }

  /** The height of the drawn surface (m) at a place, NaN off the map: tracks sit on what is seen. */
  height(lat, lon) {
    for (const { t } of this.pieces.values()) { const z = sampleGround(t, lon, lat); if (z === z) return z; }
    const g = this.grid, M = this.mesh;
    const fx = (lon - g.west) / g.dx / M.step, fy = (g.north - lat) / g.dy / M.step;
    if (!(fx >= 0 && fy >= 0 && fx <= M.nc - 1 && fy <= M.nr - 1)) return NaN;
    const c = Math.min(M.nc - 2, fx | 0), r = Math.min(M.nr - 2, fy | 0), tx = fx - c, ty = fy - r, i = r * M.nc + c, z = M.z;
    const a = z[i] + (z[i + 1] - z[i]) * tx, b = z[i + M.nc] + (z[i + M.nc + 1] - z[i + M.nc]) * tx;
    return a + (b - a) * ty;
  }

  /** Add a piece of finer ground (fineground.js) with its picture; sink the 10 m ground under it with setHoles. */
  addPiece(t, picture) {
    const gl = this.gl, vao = gl.createVertexArray(), vb = gl.createBuffer(), tex = gl.createTexture();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, t.data, gl.STATIC_DRAW);
    const l = gl.getAttribLocation(this.piecePg.p, 'h');
    gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 1, gl.UNSIGNED_SHORT, false, 0, 0);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.pieces.set(t.id, { t, vao, vb, tex });
  }
  removePiece(id) {
    const p = this.pieces.get(id), gl = this.gl; if (!p) return;
    gl.deleteVertexArray(p.vao); gl.deleteBuffer(p.vb); gl.deleteTexture(p.tex);
    this.pieces.delete(id);
  }
  /** Sink the 10 m ground in these boxes ([west, south, east, north] in degrees), and lay the lines on what is now there. */
  setHoles(boxes) {
    this.holes = boxes.slice(0, MAX_HOLES).flatMap(([w, s, e, n]) => [...this.local(s, w), ...this.local(n, e)]);
    this.trace();
  }
  /** The triangles of a cols x rows piece, taking every step-th point: shared by all pieces of that size. */
  pieceIndex(cols, rows, step) {
    const key = `${cols}x${rows}/${step}`;
    if (this.index.has(key)) return this.index.get(key);
    const every = n => { const a = []; for (let i = 0; i < n - 1; i += step) a.push(i); a.push(n - 1); return a; };
    const C = every(cols), R = every(rows), idx = new Uint32Array((C.length - 1) * (R.length - 1) * 6);
    for (let r = 0, j = 0; r < R.length - 1; r++) for (let k = 0; k < C.length - 1; k++) {
      const a = R[r] * cols + C[k], b = R[r] * cols + C[k + 1], c = R[r + 1] * cols + C[k], d = R[r + 1] * cols + C[k + 1];
      idx[j++] = a; idx[j++] = c; idx[j++] = b; idx[j++] = b; idx[j++] = c; idx[j++] = d;
    }
    const gl = this.gl, buffer = gl.createBuffer();
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    const out = { buffer, count: idx.length };
    this.index.set(key, out);
    return out;
  }
  /** The runs, laid on the ground as it is drawn now, and the lift cables, as strips for the line program. */
  trace() {
    const gl = this.gl, rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
    const ground = r => {
      const out = [];
      r.pts.forEach((p, i) => {
        if (i) {
          // on 1 m ground, closer points: it has bumps between them
          const q = r.pts[i - 1], n = this.pieces.size && [...this.pieces.values()].some(({ t }) => p[1] > t.west && p[1] < t.east && p[0] > t.south && p[0] < t.north) ? 4 : 1;
          for (let k = 1; k < n; k++) out.push([q[0] + (p[0] - q[0]) * k / n, q[1] + (p[1] - q[1]) * k / n]);
        }
        out.push(p);
      });
      return out.map(p => [...this.local(p[0], p[1]), this.height(p[0], p[1]) + 1]);
    };
    const set = (name, lists) => {
      const v = [];
      for (const [pts, color] of lists) for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (Number.isFinite(a[2]) && Number.isFinite(b[2])) v.push(...a, ...b, ...color);
      }
      const L = (this.strips ??= {})[name] ??= { vao: gl.createVertexArray(), vb: gl.createBuffer() };
      L.count = v.length / 9;
      gl.bindVertexArray(L.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, L.vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
      ['a', 'b', 'color'].forEach((n, i) => {
        const l = gl.getAttribLocation(this.linePg.p, n);
        gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 3, gl.FLOAT, false, 36, i * 12); gl.vertexAttribDivisor(l, 1);
      });
      gl.bindVertexArray(null);
    };
    const inside = p => this.grid.contains(p[1], p[0]);
    set('runs', this.prep.runs.map(r => [ground(r), rgb(RUN_COLOR(r.cls))]));
    set('lifts', this.prep.lifts.map(l => [l.pts.map((p, i) => [...this.local(p[0], p[1]), inside(p) ? l.z[i] : NaN]), rgb(LIFT_COLOR)]));
  }

  /** Meters east and north of the mesh origin. */
  local(lat, lon) { return [(lon - this.lon0) * this.mE, (lat - this.lat0) * this.mN]; }

  /**
   * The camera for a view (player.js framed() plus tilt, fw, fh, z0): position, axes, focal length.
   * The ground point at (cx, cy, z0) sits at (ox, oy) on the canvas.
   */
  camera(v) {
    const f = 0.9 * Math.hypot(v.fw, v.fh), D = v.k * f, t = v.tilt || 0;
    // aim at the ground actually under the frame's middle (not a fixed height, which puts the
    // camera inside the mountain when zoomed in on a slope above it)
    const zc = this.height(v.cy, v.cx), z0 = Number.isFinite(zc) ? zc : v.z0;
    const [ex, ey] = this.local(v.cy, v.cx), tgt = [ex, ey, z0];
    const uh = [-Math.sin(v.rot), Math.cos(v.rot), 0], rt = [Math.cos(v.rot), Math.sin(v.rot), 0];
    const st = Math.sin(t), ct = Math.cos(t);
    const eye = [tgt[0] - uh[0] * D * st, tgt[1] - uh[1] * D * st, tgt[2] + D * ct];
    // and keep the camera above the ground behind it
    const ze = this.height(this.lat0 + eye[1] / this.mN, this.lon0 + eye[0] / this.mE), clear = Math.max(40, 0.15 * D);
    if (Number.isFinite(ze) && eye[2] < ze + clear) eye[2] = ze + clear;
    let fw = [tgt[0] - eye[0], tgt[1] - eye[1], tgt[2] - eye[2]];
    const n = Math.hypot(...fw); fw = fw.map(x => x / n);
    const up = [rt[1] * fw[2] - rt[2] * fw[1], rt[2] * fw[0] - rt[0] * fw[2], rt[0] * fw[1] - rt[1] * fw[0]];
    return { eye, rt, up, fw, f, D: n, z0 };
  }

  /** A place (lat, lon, height in m) on the canvas, or null behind the camera. */
  project(v, c, lat, lon, z) {
    const [x0, y0] = this.local(lat, lon), p = [x0 - c.eye[0], y0 - c.eye[1], z - c.eye[2]];
    const d = p[0] * c.fw[0] + p[1] * c.fw[1] + p[2] * c.fw[2];
    if (d < 1) return null;
    const x = p[0] * c.rt[0] + p[1] * c.rt[1] + p[2] * c.rt[2], y = p[0] * c.up[0] + p[1] * c.up[1] + p[2] * c.up[2];
    return [v.ox + c.f * x / d, v.oy - c.f * y / d];
  }

  /** The place on the ground plane z0 under a canvas point. -> {lat, lon} (null above the horizon) */
  unproject(v, c, X, Y) {
    const a = (X - v.ox) / c.f, b = -(Y - v.oy) / c.f;
    const dir = [0, 1, 2].map(i => c.fw[i] + a * c.rt[i] + b * c.up[i]);
    if (dir[2] > -1e-3) return null;
    const s = (c.z0 - c.eye[2]) / dir[2];
    return { lon: this.lon0 + (c.eye[0] + s * dir[0]) / this.mE, lat: this.lat0 + (c.eye[1] + s * dir[1]) / this.mN };
  }

  /** Draw the terrain for view v into this.cv at W x H CSS pixels (times dpr); light: the lighter mesh, if there is one. Returns the canvas. */
  render(v, W, H, dpr = 1, light = false) {
    const gl = this.gl, cv = this.cv, pw = Math.round(W * dpr), ph = Math.round(H * dpr);
    if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
    const c = this.camera(v);
    gl.viewport(0, 0, pw, ph);
    gl.clearColor(...HAZE, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    const use = ({ p, loc: L }) => {
      gl.useProgram(p);
      gl.uniform3fv(L.eye, c.eye); gl.uniform3fv(L.rt, c.rt); gl.uniform3fv(L.up, c.up); gl.uniform3fv(L.fw, c.fw);
      gl.uniform4f(L.scr, c.f * dpr, v.ox * dpr, v.oy * dpr, 0); gl.uniform2f(L.size, pw, ph);
      gl.uniform2f(L.nf, Math.max(5, c.D * 0.02), c.D * 40);
      gl.uniform3fv(L.haze, HAZE); gl.uniform2f(L.fog, c.D * 2, c.D * 9);
      return L;
    };
    let L = use(this.main);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tex); gl.uniform1i(L.tex, 0);
    gl.uniform1i(L.holes, this.holes.length / 4);
    if (this.holes.length) gl.uniform4fv(L.hole, this.holes);
    gl.bindVertexArray(this.vao);
    if (light && this.lightCount) {
      gl.drawElements(gl.TRIANGLES, this.lightCount, gl.UNSIGNED_INT, this.count * 4);
      if (this.rimCount) gl.drawElements(gl.TRIANGLES, this.rimCount, gl.UNSIGNED_INT, (this.count - this.rimCount) * 4);
    } else gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_INT, 0);
    if (this.pieces.size) {
      L = use(this.piecePg);
      gl.uniform1i(L.tex, 0);
      // as many points as the screen can show: every one when close, fewer further off and while moving
      const step = (v.k < 0.9 ? 1 : v.k < 2 ? 2 : 4) * (light ? 2 : 1);
      for (const { t, vao, tex } of this.pieces.values()) {
        const ix = this.pieceIndex(t.cols, t.rows, step), [x, y] = this.local(t.north, t.west);
        gl.bindVertexArray(vao); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ix.buffer);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform4f(L.grid, x, y, t.step * this.mE, t.step * this.mN); gl.uniform2i(L.dim, t.cols, t.rows); gl.uniform1f(L.unit, t.unit);
        gl.uniform4iv(L.open, (t.open || [0, 0, 0, 0]).map(Number));
        gl.drawElements(gl.TRIANGLES, ix.count, gl.UNSIGNED_INT, 0);
      }
    }
    if (this.strips) {
      L = use(this.linePg);
      for (const [name, most] of [['runs', 1.6], ['lifts', 1.9]]) {
        if (!this.show[name] || !this.strips[name].count) continue;
        gl.uniform3f(L.wide, 5, 0.65 * dpr, most * dpr);
        gl.bindVertexArray(this.strips[name].vao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.strips[name].count);
      }
    }
    gl.bindVertexArray(null);
    return cv;
  }
}
