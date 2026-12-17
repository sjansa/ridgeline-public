// runlog.js -- a day on the hill from its GPS fixes: lift rides and runs, stats, seasons, the CSV,
// the smoothed track for the replay, and the file a day is shared in (docs/RUNS_PLAN.md).
// Pure: no DOM, no storage. Lift rides are found by replaying the fixes through LiftRide, the
// same detector the live view uses.
//
// A fix: { t (ms since 1970), lat, lon, acc (m), alt? (GPS m), spd? (m/s, from the phone), baro? (m, relative) }.

import { LiftRide } from './liftride.js?v=1216.1843-d863677';

export const APP_NAME = 'Ridgeline';                            // may change before release: everything shown follows this
export const SHARE_EXT = APP_NAME.toLowerCase();                // the share file's extension
export const SHARE_KIND = `${SHARE_EXT}-days`;

const MIN_DROP_M = 50;       // a run drops at least this much (else: a shuffle across a flat)
const BREAK_MS = 10 * 60e3;  // standing still this long is a break: cut from runs and the video
const GAP_MS = 30 * 60e3;    // no fixes for this long: the day is split there
const STILL_MPS = 0.6;       // slower than this is standing
const SMOOTH_S = 4;          // the track is smoothed over a few seconds (no sharp corners)
const SPEED_WIN_S = 4;       // top speed: over at least this long
const MAX_MPS = 45;          // faster is a bad fix
const SPEED_ACC = 30;        // top speed: only over fixes at least this sharp (m)
const DOPPLER_OVER = 1.25;   // the phone's speed may run this much above the smoothed track's (corners cut)
const LIFT_TOL = acc => Math.min(50, Math.max(15, 1.5 * (acc || 10)));

const D2R = Math.PI / 180;
const flat = (a, b) => {
  const mN = 110540, mE = 111320 * Math.cos(a.lat * D2R);
  return Math.hypot((b.lat - a.lat) * mN, (b.lon - a.lon) * mE);
};

/**
 * Smooth a track: each point is the Gaussian-weighted mean (over time, sigma SMOOTH_S, weighted by
 * 1/acc^2) of the fixes around it, so GPS jitter and corners round off. Returns [{t, lat, lon, z}].
 * elev(lat, lon): ground height, used for z where given; else the barometer, else GPS altitude.
 */
export function smoothTrack(fixes, elev = null, sigma = SMOOTH_S) {
  const out = [], n = fixes.length, w2 = 2 * (sigma * 1000) ** 2, reach = 3 * sigma * 1000;
  let lo = 0;
  for (let i = 0; i < n; i++) {
    const t = fixes[i].t;
    while (fixes[lo].t < t - reach) lo++;
    let W = 0, la = 0, lo2 = 0, zb = 0, Wz = 0;
    for (let j = lo; j < n && fixes[j].t <= t + reach; j++) {
      const f = fixes[j], w = Math.exp(-((f.t - t) ** 2) / w2) / Math.max(4, f.acc || 10) ** 2;
      W += w; la += w * f.lat; lo2 += w * f.lon;
      const z = f.baro ?? f.alt;
      if (z != null) { zb += w * z; Wz += w; }
    }
    const p = { t, lat: la / W, lon: lo2 / W };
    // height: the barometer where the phone has one (its changes are what count), else the ground
    // under the track, else GPS altitude
    const e = elev && fixes[i].baro == null ? elev(p.lat, p.lon) : null;
    p.z = e != null && e === e ? e : (Wz ? zb / Wz : null);
    out.push(p);
  }
  return out;
}

/**
 * Split a day's fixes into segments: lift rides, runs, and the time between (waits, breaks).
 * lifts: the area's prepared lifts (runs.js prepareFeatures). Returns
 * [{ type: 'lift'|'run', i0, i1 (fix indexes, inclusive), t0, t1, lift? (name), ... stats }].
 */
export function segmentDay(fixes, lifts, { elev = null } = {}) {
  if (fixes.length < 2) return [];
  const lr = new LiftRide(lifts), on = new Array(fixes.length).fill(null);
  const track = smoothTrack(fixes, elev);
  const still = j => flat(track[j], track[j + 1]) / Math.max(0.5, (fixes[j + 1].t - fixes[j].t) / 1000) < STILL_MPS;
  let last = null;
  for (let i = 0; i < fixes.length; i++) {
    const f = fixes[i];
    if (last && f.t - last.t > GAP_MS) lr.end();
    // climb from the barometer, m/s over the last ~10 s
    let climb = null;
    if (f.baro != null) {
      let k = i;
      while (k > 0 && f.t - fixes[k - 1].t <= 12e3 && fixes[k - 1].baro != null) k--;
      if (f.t - fixes[k].t >= 5e3) climb = (f.baro - fixes[k].baro) / ((f.t - fixes[k].t) / 1000);
    }
    const wasRiding = !!lr.ride;
    const r = lr.update({ lat: f.lat, lon: f.lon, acc: f.acc, climb }, f.t / 1000);
    if (r) {
      on[i] = r.lift;
      if (!wasRiding) {
        // the detector notices a ride some way up: the ride began at the first fix on the line
        const L = lr.ride.L;
        for (let j = i - 1; j >= 0 && !on[j] && fixes[i].t - fixes[j].t < 10 * 60e3; j--) {
          const x = fixes[j].lon * lr.mE, y = fixes[j].lat * lr.mN;
          if (lr.project(L, x, y).d > LIFT_TOL(fixes[j].acc)) break;
          on[j] = r.lift;
        }
        // ...but not the standing in line at the bottom
        let j0 = i;
        while (j0 > 0 && on[j0 - 1] === r.lift) j0--;
        while (j0 < i && still(j0)) on[j0++] = null;
      }
    }
    last = f;
  }
  const segs = [];
  // lift rides: runs of the same lift
  for (let i = 0; i < fixes.length;) {
    if (!on[i]) { i++; continue; }
    let j = i;
    while (j + 1 < fixes.length && on[j + 1] === on[i] && fixes[j + 1].t - fixes[j].t < GAP_MS) j++;
    if (j > i) segs.push(stats({ type: 'lift', lift: on[i].name || 'Lift', liftType: on[i].type, i0: i, i1: j }, fixes, track));
    i = j + 1;
  }
  // runs: what lies between, cut at breaks and gaps, trimmed of standing at each end
  const liftSegs = segs.slice();
  const between = [];
  let k = 0;
  for (let n = 0; n <= liftSegs.length; n++) {
    const end = n < liftSegs.length ? liftSegs[n].i0 : fixes.length;
    if (end - k >= 2) between.push([k, end - 1, n > 0 ? liftSegs[n - 1].lift : null]);
    if (n < liftSegs.length) k = liftSegs[n].i1 + 1;
  }
  for (const [a, b, from] of between) {
    for (const [p, q] of splitAtBreaks(fixes, track, a, b)) {
      const s = stats({ type: 'run', fromLift: from, i0: p, i1: q }, fixes, track);
      if (s.vertical >= MIN_DROP_M) segs.push(s);
    }
  }
  segs.sort((x, y) => x.t0 - y.t0);
  let r = 0;
  for (const s of segs) if (s.type === 'run') s.n = ++r;
  return segs;
}

/** Moving stretches of [a, b]: cut where it stands still for BREAK_MS or the fixes stop for GAP_MS; ends trimmed of standing. */
function splitAtBreaks(fixes, track, a, b) {
  const moving = i => i > a && flat(track[i - 1], track[i]) / Math.max(0.5, (fixes[i].t - fixes[i - 1].t) / 1000) >= STILL_MPS;
  const parts = [];
  let start = null, stillSince = null, lastMove = null;
  for (let i = a + 1; i <= b; i++) {
    const gap = fixes[i].t - fixes[i - 1].t > GAP_MS;
    if (gap) { if (start != null && lastMove > start) parts.push([start, lastMove]); start = null; stillSince = null; continue; }
    if (moving(i)) {
      if (start == null) start = i - 1;
      lastMove = i; stillSince = null;
    } else if (start != null) {
      stillSince ??= fixes[i].t;
      if (fixes[i].t - stillSince >= BREAK_MS) { parts.push([start, lastMove]); start = null; stillSince = null; }
    }
  }
  if (start != null && lastMove > start) parts.push([start, lastMove]);
  return parts;
}

/** Fill in a segment's stats from the smoothed track. */
function stats(seg, fixes, track) {
  const { i0, i1 } = seg;
  let dist = 0, down = 0, up = 0, top = 0;
  let zRef = track[i0].z;
  for (let i = i0 + 1; i <= i1; i++) {
    dist += flat(track[i - 1], track[i]);
    const z = track[i].z;
    if (z != null && zRef != null) {      // vertical with a little hysteresis against noise
      if (z < zRef - 3) { down += zRef - z; zRef = z; } else if (z > zRef + 3) { up += z - zRef; zRef = z; }
    }
  }
  // top speed: held for SPEED_WIN_S at least. Over each such window: the phone's own (Doppler) speed
  // where every fix in it has one (the lowest of them, so one wild reading counts for nothing),
  // and never much above what the track itself covered in that time; else the track's speed alone.
  for (let i = i0, j = i0; i <= i1; i++) {
    while (j < i && track[i].t - track[j + 1].t >= SPEED_WIN_S * 1000) j++;
    const dt = (track[i].t - track[j].t) / 1000;
    if (dt < SPEED_WIN_S) continue;
    let d = 0, low = Infinity, sharp = true;
    for (let k = j + 1; k <= i; k++) d += flat(track[k - 1], track[k]);
    for (let k = j; k <= i; k++) {
      const f = fixes[k], good = (f.acc || 10) <= SPEED_ACC;
      sharp &&= good;
      if (low >= 0) low = f.spd != null && f.spd >= 0 && good ? Math.min(low, f.spd) : -1;
    }
    // a vague fix (often without a speed) can sit a few hundred metres off: no top speed over it
    if (!sharp) continue;
    const covered = d / dt, v = low >= 0 && low < Infinity ? Math.min(low, covered * DOPPLER_OVER + 2) : covered;
    if (v < MAX_MPS) top = Math.max(top, v);
  }
  const t0 = fixes[i0].t, t1 = fixes[i1].t, secs = (t1 - t0) / 1000;
  return Object.assign(seg, {
    t0, t1, secs, distance: dist,
    vertical: seg.type === 'lift' ? up : down,
    top, avg: secs > 0 ? dist / secs : 0,
  });
}

/** A day's totals from its segments. */
export function dayTotals(segs) {
  const runs = segs.filter(s => s.type === 'run'), rides = segs.filter(s => s.type === 'lift');
  const lifts = {};
  for (const r of rides) lifts[r.lift] = (lifts[r.lift] || 0) + 1;
  const longest = runs.reduce((b, r) => (!b || r.distance > b.distance ? r : b), null);
  return {
    runs: runs.length,
    vertical: sum(runs, 'vertical'), distance: sum(runs, 'distance'),
    top: Math.max(0, ...runs.map(r => r.top)),
    runSecs: sum(runs, 'secs'), liftSecs: sum(rides, 'secs'),
    rides: rides.length, lifts,
    longest: longest ? { distance: longest.distance, vertical: longest.vertical, n: longest.n } : null,
  };
}
const sum = (a, k) => a.reduce((s, x) => s + x[k], 0);

/** Totals over several days' totals (a season, a lifetime). */
export function addTotals(list) {
  const out = { days: 0, runs: 0, vertical: 0, distance: 0, top: 0, runSecs: 0, liftSecs: 0, rides: 0, lifts: {}, longest: null };
  for (const d of list) {
    if (!d.runs && !d.rides) continue;
    out.days++;
    for (const k of ['runs', 'vertical', 'distance', 'runSecs', 'liftSecs', 'rides']) out[k] += d[k];
    out.top = Math.max(out.top, d.top);
    for (const [n, c] of Object.entries(d.lifts)) out.lifts[n] = (out.lifts[n] || 0) + c;
    if (d.longest && (!out.longest || d.longest.distance > out.longest.distance)) out.longest = { ...d.longest, date: d.date };
  }
  return out;
}

// ------------------------------------------------------------------ seasons

// Countries wholly or mostly south of the equator (their ski seasons fall in June-September).
const SOUTH = new Set(['AU', 'NZ', 'AR', 'CL', 'ZA', 'LS', 'UY', 'PY', 'BO', 'PE', 'BR', 'NA', 'BW', 'ZW', 'MZ', 'MG', 'AO', 'ZM', 'MW', 'FJ', 'PG', 'NC']);

/** 'north' or 'south': from the phone's region setting, else from where the first day was. */
export function hemisphere(lang = globalThis.navigator?.language, firstLat = null) {
  let region = null;
  try { region = new Intl.Locale(lang).maximize().region; } catch { /* no region */ }
  if (region) return SOUTH.has(region) ? 'south' : 'north';
  if (firstLat != null) return firstLat < 0 ? 'south' : 'north';
  return 'north';
}

/**
 * The season a day falls in: north 1 Sep - 31 Aug ('2026-27'), south 1 Mar - end of Feb ('2027').
 * date: 'YYYY-MM-DD'. Returns { key, label, from, to } (dates as 'YYYY-MM-DD', to inclusive).
 */
export function seasonOf(date, hemi = 'north') {
  const y = +date.slice(0, 4), m = +date.slice(5, 7);
  const startM = hemi === 'south' ? 3 : 9, y0 = m >= startM ? y : y - 1;
  const pad = n => String(n).padStart(2, '0');
  const endM = startM - 1, endY = y0 + 1, endD = new Date(Date.UTC(endY, endM, 0)).getUTCDate();
  const label = hemi === 'south' ? `${y0}` : `${y0}-${pad((y0 + 1) % 100)}`;
  return { key: `${hemi[0]}${y0}`, label, from: `${y0}-${pad(startM)}-01`, to: `${endY}-${pad(endM)}-${pad(endD)}` };
}

/** The local calendar date of a time: 'YYYY-MM-DD'. */
export function localDate(t) {
  const d = new Date(t), pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ------------------------------------------------------------------ units and CSV

export const UNITS = {
  metric: { height: ['m', 1], dist: ['km', 1e-3], speed: ['km/h', 3.6] },
  imperial: { height: ['ft', 3.28084], dist: ['mi', 1 / 1609.344], speed: ['mph', 2.236936] },
};

const csvCell = v => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const clock = t => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

/**
 * One CSV for any number of days: a row per run and per lift ride. days: [{date, area, segs}].
 */
export function toCsv(days, units = 'metric') {
  const U = UNITS[units];
  const head = ['date', 'area', 'type', 'run', 'start', 'end', 'minutes', 'lift', `vertical_${U.height[0]}`,
    `distance_${U.dist[0]}`, `top_speed_${U.speed[0].replace('/', 'p')}`, `avg_speed_${U.speed[0].replace('/', 'p')}`];
  const rows = [head.join(',')];
  for (const d of days) {
    for (const s of d.segs) {
      rows.push([d.date, d.area || '', s.type, s.type === 'run' ? s.n : '', clock(s.t0), clock(s.t1), (s.secs / 60).toFixed(1),
        s.type === 'lift' ? s.lift : (s.fromLift || ''), Math.round(s.vertical * U.height[1]),
        (s.distance * U.dist[1]).toFixed(2), (s.top * U.speed[1]).toFixed(1), (s.avg * U.speed[1]).toFixed(1)].map(csvCell).join(','));
    }
  }
  return rows.join('\n') + '\n';
}

// ------------------------------------------------------------------ the share file

/** Pack days' fixes compactly: per day, times in s from its start and positions in 1e-5 degree steps, delta coded. */
export function packDays(days, from = '') {
  return {
    kind: SHARE_KIND, v: 1, from, made: Date.now(),
    days: days.map(d => {
      const f = d.fixes, t0 = f.length ? f[0].t : 0, T = [], LA = [], LO = [], A = [], Z = [];
      let pt = 0, pla = 0, plo = 0, pz = 0;
      for (const x of f) {
        const t = Math.round((x.t - t0) / 100), la = Math.round(x.lat * 1e5), lo = Math.round(x.lon * 1e5);
        T.push(t - pt); LA.push(la - pla); LO.push(lo - plo); A.push(Math.round(x.acc || 10));
        const z = x.baro ?? x.alt, zz = z == null ? null : Math.round(z);
        Z.push(zz == null ? null : zz - pz); if (zz != null) pz = zz;
        pt = t; pla = la; plo = lo;
      }
      return { date: d.date, area: d.area || '', baro: f.some(x => x.baro != null), t0, T, LA, LO, A, Z };
    }),
  };
}

/** The other way. Throws on a file that is not one of ours. */
export function unpackDays(obj) {
  if (!obj || obj.kind !== SHARE_KIND || obj.v !== 1 || !Array.isArray(obj.days)) throw new Error(`Not a ${APP_NAME} days file.`);
  return {
    from: String(obj.from || ''), made: obj.made,
    days: obj.days.map(d => {
      const fixes = [];
      let t = 0, la = 0, lo = 0, z = 0;
      for (let i = 0; i < d.T.length; i++) {
        t += d.T[i]; la += d.LA[i]; lo += d.LO[i];
        const x = { t: d.t0 + t * 100, lat: la / 1e5, lon: lo / 1e5, acc: d.A[i] };
        if (d.Z[i] != null) { z += d.Z[i]; x[d.baro ? 'baro' : 'alt'] = z; }
        fixes.push(x);
      }
      return { date: String(d.date), area: String(d.area || ''), fixes };
    }),
  };
}

// ------------------------------------------------------------------ the replay's clock

/**
 * The video's timeline: each run plays in runS seconds, each lift ride in liftS, waits and breaks
 * are cut. Returns { total (s), map(v) -> real time ms, parts: [{v0, v1, t0, t1, seg}] }.
 */
export function videoTimeline(segs, { runS = 1.5, liftS = 0.3 } = {}) {
  const parts = [];
  let v = 0;
  for (const s of segs) {
    const d = s.type === 'run' ? runS : liftS;
    parts.push({ v0: v, v1: v + d, t0: s.t0, t1: s.t1, seg: s });
    v += d;
  }
  const map = x => {
    if (!parts.length) return 0;
    const p = parts.find(q => x < q.v1) || parts.at(-1);
    const f = Math.max(0, Math.min(1, (x - p.v0) / (p.v1 - p.v0)));
    return p.t0 + f * (p.t1 - p.t0);
  };
  return { total: v, map, parts };
}

/** Position on the smoothed track at time t (ms): interpolated. */
export function trackAt(track, t) {
  if (!track.length) return null;
  if (t <= track[0].t) return track[0];
  if (t >= track.at(-1).t) return track.at(-1);
  let lo = 0, hi = track.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (track[m].t <= t) lo = m; else hi = m; }
  const a = track[lo], b = track[hi], f = (t - a.t) / ((b.t - a.t) || 1);
  return { t, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, z: a.z == null ? null : a.z + (b.z - a.z) * f };
}
