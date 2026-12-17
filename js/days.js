// days.js -- run tracking in the app: recording (native Track plugin in the apps, the page's own
// GPS on the web), the days kept on the phone, the Days tab (today, calendar, season, all time),
// the replay, the video, the CSV and the share file. docs/RUNS_PLAN.md.

import { wireMapGestures } from './mapgest.js?v=1216.1843-d863677';
import { segmentDay, dayTotals, addTotals, seasonOf, hemisphere, localDate, toCsv, packDays, unpackDays,
  videoTimeline, smoothTrack, APP_NAME, SHARE_EXT } from './runlog.js?v=1216.1843-d863677';
import { units, fmtHeight, fmtKm, fmtSpeed } from './units.js?v=1216.1843-d863677';
import { DayPlayer, drawCard, TRACK_COLORS } from './player.js?v=1216.1843-d863677';
import { MAX_TILT } from './map3d.js?v=1216.1843-d863677';
import { getFile, putFile, delFile } from './store.js?v=1216.1843-d863677';
import { ask, tell } from './ask.js?v=1216.1843-d863677';

const ARMED_KEY = 'ridgeline.track';     // the day tracking is on for (it is asked again each day)
const ASKED_KEY = 'ridgeline.trackAsked';
const EVERY_MS = 1800;
const MARGIN_DEG = 0.02;          // about 2 km around a mapped area
const FROM_H = 6, TO_H = 18;
const STATS_V = 3;                // bump when day stats are worked out differently: kept totals are redone (2: top speed held 4 s; 3: and over sharp fixes only)

const C = () => window.Capacitor;
const native = () => !!C()?.PluginHeaders?.some(h => h.name === 'Track');
const call = (m, o = {}) => C().nativePromise('Track', m, o);
const hasShare = () => !!C()?.PluginHeaders?.some(h => h.name === 'ShareFile');

/**
 * ctx: { $, catalog() -> areas, areaData(areaId) -> Promise<{grid, prep, elev, name}|null>,
 *        status(text, cls), drawer }
 */
export function initDays(ctx) {
  const { $ } = ctx;
  const fmtH = fmtHeight, fmtD = fmtKm, fmtV = fmtSpeed;   // Menu > Look sets the units
  const fmtT = s => { const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} h ${m} min` : `${m} min`; };
  let index = null;          // {days: {date: {area, n, totals?}}, lastT, hemi}
  let shared = null;         // {list: [{id, from, date, area}]}
  const cache = new Map();   // date -> {segs, track, totals}
  let month = null;          // the calendar's month, 'YYYY-MM'
  let picked = null;         // the date open below the calendar

  // ---------------------------------------------------------------- storage

  async function loadIndex() {
    index ??= (await getFile('days/index')) || { days: {}, lastT: 0, hemi: null };
    shared ??= (await getFile('days/shared')) || { list: [] };
    return index;
  }
  const saveIndex = () => putFile('days/index', index);
  const getDay = date => getFile(`days/${date}`);

  /** Add fixes (any days, oldest first) to the stored days. */
  async function addFixes(fixes) {
    await loadIndex();
    const byDay = new Map();
    for (const f of fixes) {
      if (!(f.t > index.lastT) || !(Math.abs(f.lat) <= 90)) continue;
      const d = localDate(f.t);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push({ t: f.t, lat: f.lat, lon: f.lon, acc: f.acc, ...(f.alt != null && { alt: f.alt }), ...(f.spd != null && { spd: f.spd }), ...(f.baro != null && { baro: f.baro }) });
      index.lastT = Math.max(index.lastT, f.t);
    }
    for (const [date, add] of byDay) {
      const rec = (await getDay(date)) || { date, area: areaFor(add[0]), fixes: [] };
      rec.fixes.push(...add);
      rec.area ||= areaFor(add[0]);
      await putFile(`days/${date}`, rec);
      index.days[date] = { area: rec.area, n: rec.fixes.length };   // totals recomputed when next shown
      index.hemi ??= hemisphere(navigator.language, add[0].lat);
      cache.delete(date);
    }
    if (byDay.size) await saveIndex();
    return byDay.size;
  }
  const areaFor = f => ctx.catalog().find(a => f.lon >= a.bbox[0] - MARGIN_DEG && f.lon <= a.bbox[2] + MARGIN_DEG && f.lat >= a.bbox[1] - MARGIN_DEG && f.lat <= a.bbox[3] + MARGIN_DEG)?.id || '';

  /** A day worked out: segments, smoothed track, totals. null when its map is not on the phone. */
  async function dayData(date, rec = null) {
    if (!rec && cache.has(date)) return cache.get(date);
    rec ||= await getDay(date);
    if (!rec || !rec.fixes.length) return null;
    const A = await ctx.areaData(rec.area || areaFor(rec.fixes[0]));
    if (!A) return { rec, missing: true };
    const segs = segmentDay(rec.fixes, A.prep.lifts, { elev: A.elev });
    const out = { rec, A, segs, track: smoothTrack(rec.fixes, A.elev), totals: { ...dayTotals(segs), date, v: STATS_V } };
    if (!rec.from) {
      cache.set(date, out);
      if (index.days[date]) { index.days[date].totals = out.totals; saveIndex(); }
    }
    return out;
  }

  // ---------------------------------------------------------------- recording

  let webWatch = null, lastWeb = 0;
  const today = () => localDate(Date.now());
  const armed = () => { try { return localStorage.getItem(ARMED_KEY) === today(); } catch { return false; } };
  const setArmed = on => { try { localStorage.setItem(ARMED_KEY, on ? today() : ''); } catch { /* not kept */ } };

  /** At the day's first launch: ask whether to record today. Tracking is never on without a yes that day. */
  async function askToday() {
    let asked = null;
    try { asked = localStorage.getItem(ASKED_KEY); localStorage.setItem(ASKED_KEY, today()); } catch { /* asks each launch */ }
    if (asked === today() || armed()) { showRecState(); return; }
    const go = await ask('Records your runs and lifts today while you are on a mapped mountain. It stays off until you say yes, and turns off at the end of the day. You can change it under Menu > Days.',
      'Start', 'Not today', 'Start Run Tracking?');
    if (go) await arm(true, true);
    else if (native()) { setArmed(false); await call('disarm'); showRecState(); }
  }
  const boxes = () => ctx.catalog().map(a => [a.bbox[1], a.bbox[0], a.bbox[3], a.bbox[2]]);   // [s, w, n, e]

  async function arm(on, sure = false) {
    if (on && !native() && !sure) {
      const go = await ask('In the web preview, runs are recorded only while this page is open on screen. The app records them in the background, with the phone in your pocket.', 'Record while open', 'Cancel', 'Run tracking');
      if (!go) { $('cTrack').checked = false; return; }
    }
    setArmed(on);
    if (native()) {
      if (on) {
        const { auth } = await call('arm', { boxes: boxes() });
        if (auth !== 'always') {
          await tell(auth === 'denied'
            ? 'Location is off for this app. To record runs, allow location "Always" in Settings.'
            : 'To record runs with the phone in your pocket, allow location "Always" in Settings. Until then runs are recorded only while the app is open.', 'Run tracking');
        }
      } else await call('disarm');
    } else webRecord(on);
    showRecState();
  }

  function webRecord(on) {
    if (webWatch != null) { navigator.geolocation.clearWatch(webWatch); webWatch = null; }
    if (!on || !navigator.geolocation) return;
    webWatch = navigator.geolocation.watchPosition(p => {
      const now = Date.now(), h = new Date(now).getHours();
      if (now - lastWeb < EVERY_MS || h < FROM_H || h >= TO_H || document.hidden) return;
      const c = p.coords, f = { t: p.timestamp || now, lat: c.latitude, lon: c.longitude, acc: c.accuracy, alt: c.altitude ?? undefined, spd: c.speed ?? undefined };
      if (!areaFor(f) || f.acc > 100) return;
      lastWeb = now;
      pending.push(f);
      if (pending.length >= 15) flush();
    }, () => {}, { enableHighAccuracy: true, maximumAge: 0 });
  }
  let pending = [];
  async function flush() {
    const p = pending; pending = [];
    if (p.length) { await addFixes(p); if (!$('dayPane').hidden) render(); }
  }

  /** Bring in what the native recorder logged, then drop its old files. */
  async function pull() {
    await loadIndex();
    if (native()) {
      try {
        const { fixes = [] } = await call('read', { after: index.lastT || 0 });
        await addFixes(fixes);
        await call('prune', { before: localDate(Date.now() - 2 * 86400e3) });
        if (armed()) call('areas', { boxes: boxes() });
      } catch (e) { console.warn('days: read', e); }
    } else await flush();
  }

  async function showRecState() {
    const on = armed();
    $('cTrack').checked = on;
    let hint = 'Records your runs on a mapped mountain, 6 am to 6 pm, on the days you turn it on. Everything stays on this phone unless you share it.';
    if (on && native()) {
      try {
        const s = await call('status');
        hint = s.recording ? 'Recording now.' : s.auth === 'always' ? 'On today. Starts by itself on a mapped mountain, 6 am to 6 pm.' : 'On, while the app is open. Allow location "Always" in Settings to record with the phone in your pocket.';
      } catch { /* keep the general text */ }
    } else if (on) hint = 'Recording while this page is open.';
    $('dayRecHint').textContent = hint;
  }

  // ---------------------------------------------------------------- the tab

  const statGrid = (el, t, extra = []) => {
    if (!t || (!t.runs && !t.rides)) { el.innerHTML = '<p class="legend">No runs yet.</p>'; return; }
    const cells = [['Runs', t.runs], ['Vertical', fmtH(t.vertical)], ['Distance', fmtD(t.distance)], ['Top speed', fmtV(t.top)],
      ['On runs', fmtT(t.runSecs)], ['On lifts', fmtT(t.liftSecs)], ...extra];
    el.replaceChildren(...cells.map(([k, v]) => { const d = document.createElement('div'); d.innerHTML = `<b></b><small></small>`; d.firstChild.textContent = v; d.lastChild.textContent = k; return d; }));
    const lifts = Object.entries(t.lifts).sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n} ×${c}`).join(', ');
    if (lifts) { const p = document.createElement('p'); p.className = 'legend lifts'; p.textContent = `Lifts: ${lifts}`; el.append(p); }
  };

  async function render() {
    await loadIndex();
    const today = localDate(Date.now());
    month ??= (index.days[today] ? today : Object.keys(index.days).sort().at(-1) || today).slice(0, 7);   // the latest day recorded
    // today
    const td = index.days[today] ? await dayData(today) : null;
    $('dayTodayHead').textContent = 'Today';
    statGrid($('dayToday'), td?.totals);
    drawCalendar();
    // season and all time, from each day's totals (worked out once, then kept)
    const hemi = index.hemi || hemisphere();
    const season = seasonOf(today, hemi);
    const all = [];
    for (const date of Object.keys(index.days).sort()) {
      if (index.days[date].totals?.v !== STATS_V) await dayData(date);
      if (index.days[date].totals) all.push({ ...index.days[date].totals, date });
    }
    $('daySeasonHead').textContent = `Season ${season.label}`;
    const inSeason = all.filter(d => d.date >= season.from && d.date <= season.to), ts = addTotals(inSeason), ta = addTotals(all);
    statGrid($('daySeason'), ts, [['Days', ts.days], ['Longest run', ts.longest ? fmtD(ts.longest.distance) : '–']]);
    statGrid($('dayAll'), ta, [['Days', ta.days], ['Longest run', ta.longest ? fmtD(ta.longest.distance) : '–']]);
    // from others
    $('dayOthers').replaceChildren(...shared.list.map(s => {
      const row = document.createElement('div'); row.className = 'other';
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = `${s.from || 'Someone'} · ${niceDate(s.date)}`;
      b.onclick = () => openDay(s.date, s.id);
      const x = document.createElement('button'); x.className = 'btn danger'; x.textContent = 'Remove';
      x.onclick = async () => {
        if (!(await ask(`Remove ${s.from || 'this'}'s day from this phone?`, 'Remove', 'Keep'))) return;
        shared.list = shared.list.filter(o => o.id !== s.id); await putFile('days/shared', shared); await delFile(`days/shared/${s.id}`); render();
      };
      row.append(b, x);
      return row;
    }));
    $('dayOthersHead').hidden = !shared.list.length;
    if (picked) showPicked();
  }
  const niceDate = d => new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

  function drawCalendar() {
    const [y, m] = month.split('-').map(Number), first = new Date(y, m - 1, 1), days = new Date(y, m, 0).getDate();
    $('calMonth').textContent = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const grid = $('calDays'), cells = [];
    const startDow = (first.getDay() + 6) % 7;         // weeks start on Monday
    for (let i = 0; i < startDow; i++) cells.push(document.createElement('span'));
    const sharedDates = new Set(shared.list.map(s => s.date));
    for (let d = 1; d <= days; d++) {
      const date = `${month}-${String(d).padStart(2, '0')}`, b = document.createElement('button');
      b.textContent = d;
      const own = !!index.days[date];
      if (own) b.classList.add('has');
      if (sharedDates.has(date)) b.classList.add('shared');
      if (date === picked) b.setAttribute('aria-pressed', 'true');
      b.disabled = !own && !sharedDates.has(date);
      b.onclick = () => { picked = date; drawCalendar(); showPicked(); };
      cells.push(b);
    }
    grid.replaceChildren(...cells);
  }

  async function showPicked() {
    const box = $('dayPick');
    box.hidden = false;
    $('dayPickHead').textContent = niceDate(picked);
    if (!index.days[picked]) { $('dayPickStats').innerHTML = '<p class="legend">Only a shared day: open it under From others.</p>'; $('dayPickActs').hidden = true; return; }
    const d = await dayData(picked);
    $('dayPickActs').hidden = !d || d.missing;
    if (!d) { $('dayPickStats').innerHTML = '<p class="legend">Nothing recorded.</p>'; return; }
    if (d.missing) { $('dayPickStats').innerHTML = '<p class="legend">The map for this day is not on this phone. Add it under Maps to see the day.</p>'; return; }
    statGrid($('dayPickStats'), d.totals, [['Longest run', d.totals.longest ? fmtD(d.totals.longest.distance) : '–']]);
  }

  // ---------------------------------------------------------------- replay

  let play = null;
  async function openDay(date, sharedId = null) {
    let main;
    if (sharedId) {
      const rec = await getFile(`days/shared/${sharedId}`);
      main = rec && await dayData(rec.date, rec);
      if (main && !main.missing) main.name = rec.from;
    } else main = await dayData(date);
    if (!main || main.missing) { await tell('The map for this day is not on this phone. Add it under Maps first.', 'Replay'); return; }
    const tracks = [{ name: main.name || 'You', color: TRACK_COLORS[0], track: main.track, segs: main.segs }];
    // others' days on the same date and mountain, to show beside it
    const others = [];
    if (!sharedId && index.days[date]) for (const s of shared.list.filter(o => o.date === date)) others.push(s);
    if (sharedId && index.days[date]) others.push({ own: true });
    ctx.drawer.close();
    const el = $('dayPlayer'), cv = el.querySelector('canvas');
    el.hidden = false;
    const P = { el, cv, main, tracks, extra: [], t: null, playing: false };
    play = P;
    $('dpTitle').textContent = `${main.name && main.name !== 'You' ? `${main.name} · ` : ''}${niceDate(date)}`;
    $('dpWith').replaceChildren(...others.map((o, i) => {
      const b = document.createElement('button'); b.className = 'btn'; b.setAttribute('aria-pressed', 'false');
      b.textContent = o.own ? '+ You' : `+ ${o.from || 'Someone'}`;
      b.onclick = async () => {
        const on = b.getAttribute('aria-pressed') !== 'true';
        b.setAttribute('aria-pressed', on);
        const key = o.own ? 'own' : o.id;
        if (on) {
          const d = o.own ? await dayData(date) : await (async () => { const r = await getFile(`days/shared/${o.id}`); return r && dayData(r.date, r); })();
          if (d && !d.missing) P.extra.push({ key, name: o.own ? 'You' : o.from || 'Someone', color: TRACK_COLORS[(i + 1) % TRACK_COLORS.length], track: d.track, segs: d.segs });
        } else P.extra = P.extra.filter(x => x.key !== key);
        P.player = null; drawNow();
      };
      return b;
    }));
    $('dpWith').hidden = !others.length;
    const r = $('dpTime');
    r.min = 0; r.max = 1000; r.value = 1000;
    P.t = main.track.at(-1).t;
    drawNow();
  }

  function playerFor(P) {
    if (P.player) return P.player;
    const tracks = [...P.tracks, ...P.extra];
    return (P.player = new DayPlayer(P.main.A.grid, P.main.A.prep, tracks));
  }
  function drawNow() {
    const P = play; if (!P) return;
    const pl = playerFor(P), cv = P.cv, dpr = Math.min(2, devicePixelRatio || 1);
    const W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    if (P.trim) { drawTrim(P, pl, cv, W, H, dpr); return; }
    pl.draw(cv.getContext('2d'), W, H, P.t, { dpr });
    const t0 = pl.t0, t1 = pl.t1;
    $('dpTime').value = Math.round(1000 * (P.t - t0) / Math.max(1, t1 - t0));
    $('dpClock').textContent = new Date(P.t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const seg = P.main.segs.find(s => P.t >= s.t0 && P.t <= s.t1);
    $('dpWhat').textContent = seg ? (seg.type === 'run' ? `Run ${seg.n} · ${fmtH(seg.vertical)}` : `Lift: ${seg.lift}`) : '';
  }

  function togglePlay() {
    const P = play; if (!P) return;
    P.playing = !P.playing;
    $('dpPlay').setAttribute('aria-pressed', P.playing);
    $('dpPlay').setAttribute('aria-label', P.playing ? 'Pause' : 'Play');
    $('dpPlay').firstElementChild.dataset.icon = P.playing ? 'pause' : 'play';
    if (!P.playing) return;
    // plays like the video: runs at about 1.5 s each, lifts quick, breaks cut
    const pl = playerFor(P), tl = videoTimeline(P.main.segs);
    if (P.t >= pl.t1 - 1000) P.t = pl.t0;
    let v = tl.parts.find(p => P.t <= p.t1);
    v = v ? v.v0 + (P.t - v.t0) / Math.max(1, v.t1 - v.t0) * (v.v1 - v.v0) : 0;
    let last = performance.now();
    const step = now => {
      if (!P.playing || play !== P) return;
      v += (now - last) / 1000; last = now;
      if (v >= tl.total) { P.t = pl.t1; drawNow(); togglePlay(); return; }
      P.t = tl.map(v); drawNow();
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // ---------------------------------------------------------------- trim (like Strava's crop)

  // Cut the start or end off a day: home, the drive, or a ride down the canyon with tracking still on.
  // The fixes outside the kept part are deleted from the phone, so nothing shared or exported has them.
  const clock = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  async function trimDay(date) {
    await openDay(date);
    const P = play; if (!P || P.main.rec.from) return;
    const times = P.main.rec.fixes.map(f => f.t);
    P.trim = { times, a: 0, b: times.length - 1 };
    $('dayPlayer').classList.add('trim'); $('dpTrim').hidden = false;
    $('dpTitle').textContent = `Trim · ${niceDate(date)}`;
    for (const id of ['dtFrom', 'dtTo']) { $(id).max = times.length - 1; }
    $('dtFrom').value = 0; $('dtTo').value = times.length - 1;
    drawNow();
  }
  function drawTrim(P, pl, cv, W, H, dpr) {
    const { times, a, b } = P.trim;
    pl.draw(cv.getContext('2d'), W, H, times[b], { dpr, from: times[a] });
    $('dtFromT').textContent = clock(times[a]); $('dtToT').textContent = clock(times[b]);
    const cut = a + (times.length - 1 - b);
    $('dtHint').textContent = cut ? `${cut} of ${times.length} points will be removed (grey).` : 'Drag Start or End to cut off part of the day.';
    $('dtSave').disabled = !cut;
  }
  function trimInput(which) {
    const P = play; if (!P?.trim) return;
    const T = P.trim, gap = Math.min(10, T.times.length - 1);
    if (which === 'a') T.a = Math.min(+$('dtFrom').value, T.b - gap); else T.b = Math.max(+$('dtTo').value, T.a + gap);
    $('dtFrom').value = T.a; $('dtTo').value = T.b;
    drawNow();
  }
  async function saveTrim() {
    const P = play; if (!P?.trim) return;
    const { times, a, b } = P.trim, date = P.main.rec.date;
    const what = [a && `before ${clock(times[a])}`, b < times.length - 1 && `after ${clock(times[b])}`].filter(Boolean).join(' and ');
    if (!(await ask(`Remove the track ${what}? This cannot be undone.`, 'Remove', 'Cancel', 'Trim'))) return;
    const rec = await getDay(date);
    rec.fixes = rec.fixes.filter(f => f.t >= times[a] && f.t <= times[b]);
    await putFile(`days/${date}`, rec);
    index.days[date] = { area: rec.area, n: rec.fixes.length };   // totals worked out again
    cache.delete(date); await saveIndex();
    closePlayer();

  }

  function closePlayer() {
    if (play) play.playing = false;
    play = null;
    $('dayPlayer').classList.remove('trim'); $('dpTrim').hidden = true;
    $('dayPlayer').hidden = true;
    ctx.drawer.open(); ctx.showTab('days');
  }

  // ---------------------------------------------------------------- video, CSV, share file

  // Before a video: the day's map with all its runs, and the video's frame over it. The user picks
  // the shape and moves, zooms and turns the map under the frame; the video is drawn as framed.
  const SHAPES = { portrait: [1080, 1920], landscape: [1920, 1080], square: [1080, 1080] };
  const SHAPE_KEY = 'ridgeline.videoShape';
  const TEXT_KEY = 'ridgeline.videoText';    // which text parts are on (the words are per video)
  const INTRO = 2.5, CARD = 3;               // seconds: the title card at the start, the card at the end
  const FRAME_HINT = 'Drag to move, pinch to zoom, twist to turn, slide two fingers up to tilt.';
  let fr = null;             // the framing screen: {date, d, pl, shape, view: {cx, cy, k, rot}, moved, busy}

  async function frameVideo(date) {
    const d = await dayData(date);
    if (!d || d.missing) { await tell('The map for this day is not on this phone. Add it under Maps first.', 'Video'); return; }
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
      await tell('Videos cannot be made here: this browser has no video recorder.', 'Video'); return;
    }
    if (!videoTimeline(d.segs).parts.length) { await tell('No runs on this day to make a video of.', 'Video'); return; }
    let shape = 'portrait';
    try { shape = SHAPES[localStorage.getItem(SHAPE_KEY)] ? localStorage.getItem(SHAPE_KEY) : shape; } catch { /* default */ }
    ctx.drawer.close();
    $('dayFrame').hidden = false;
    fr = { date, d, pl: new DayPlayer(d.A.grid, d.A.prep, [{ name: 'You', color: TRACK_COLORS[0], track: d.track, segs: d.segs }]), shape, view: null, moved: false, busy: false };
    // the height the framing is measured at: the middle of the day's ground, so the view does not jump about
    const zs = d.track.map(p => d.A.grid.sample(p.lon, p.lat)).filter(Number.isFinite).sort((a, b) => a - b);
    fr.z0 = zs.length ? zs[zs.length >> 1] : 0;
    // the video's words: the mountain and the date by default, any of them changed or cleared by the user
    let on = {};
    try { on = JSON.parse(localStorage.getItem(TEXT_KEY)) || {}; } catch { /* defaults */ }
    const area = d.A.name || '', day = niceDate(date);
    fr.text = { intro: on.intro ?? true, names: on.names ?? true, stats: on.stats ?? true,
      introTitle: area, introSub: day, corner: day, cornerSub: area, endTitle: day, endSub: area };
    fr.pane = 'frame'; fr.focus = 'mid';
    showTextPane();
    setShape(shape);
  }

  const TEXT_IDS = { introTitle: 'dtxIntroTitle', introSub: 'dtxIntroSub', corner: 'dtxCorner', cornerSub: 'dtxCornerSub', endTitle: 'dtxEndTitle', endSub: 'dtxEndSub' };
  const TEXT_SW = { intro: 'dtxIntro', names: 'dtxNames', stats: 'dtxStats' };
  function showTextPane() {
    const T = fr.text;
    for (const [k, id] of Object.entries(TEXT_IDS)) $(id).value = T[k];
    for (const [k, id] of Object.entries(TEXT_SW)) $(id).checked = T[k];
    $('dtxIntroTitle').disabled = $('dtxIntroSub').disabled = !T.intro;
    for (const b of $('dfPane').children) b.setAttribute('aria-pressed', b.dataset.pane === fr.pane);
    $('dfFrameOpts').hidden = fr.pane !== 'frame'; $('dfText').hidden = fr.pane !== 'text';
    if (!fr.busy) $('dfHint').textContent = fr.pane === 'text' ? 'Leave a box empty to leave that line out.' : FRAME_HINT;
  }
  function textInput(e) {
    if (!fr || fr.busy) return;
    const k = Object.keys(TEXT_IDS).find(x => TEXT_IDS[x] === e.target.id) || Object.keys(TEXT_SW).find(x => TEXT_SW[x] === e.target.id);
    if (!k) return;
    fr.text[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    fr.focus = /^intro/.test(k) ? 'intro' : /^end|^stats/.test(k) ? 'end' : 'mid';
    if (e.target.type === 'checkbox') {
      try { localStorage.setItem(TEXT_KEY, JSON.stringify({ intro: fr.text.intro, names: fr.text.names, stats: fr.text.stats })); } catch { /* not kept */ }
      showTextPane();
    }
    drawFrame();
  }

  /** What the video shows at each moment: the title card, the day on the map, the card at the end. */
  function videoPlan(g, W, H, frame) {
    const { d, pl } = fr, T = fr.text, tl = videoTimeline(d.segs);
    const intro = T.intro && (T.introTitle.trim() || T.introSub.trim()) ? INTRO : 0;
    const t = d.totals;
    const nums = T.stats ? [['Runs', String(t.runs)], ['Vertical', fmtH(t.vertical)], ['Distance', fmtD(t.distance)], ['Top speed', fmtV(t.top)]] : [];
    const end = nums.length || T.endTitle.trim() || T.endSub.trim() ? CARD : 0;
    const total = intro + tl.total + end;
    const corner = { frame, label: T.corner.trim() };
    const frameAt = v => {
      if (v < intro) {
        pl.draw(g, W, H, pl.t0 - 1, { frame });
        drawCard(g, W, H, T.introTitle.trim(), T.introSub.trim(), [], Math.min(1, (intro - v) / 0.5));
      } else if (v < intro + tl.total) {
        const real = tl.map(v - intro), seg = T.names && tl.parts.find(p => v - intro < p.v1)?.seg;
        const name = seg ? (seg.type === 'run' ? `Run ${seg.n}` : seg.lift) : '';
        pl.draw(g, W, H, real, { ...corner, sub: [T.cornerSub.trim(), name].filter(Boolean).join(' · ') });
      } else {
        pl.draw(g, W, H, pl.t1, { ...corner, sub: T.cornerSub.trim() });
        drawCard(g, W, H, T.endTitle.trim(), T.endSub.trim(), nums, Math.min(1, (v - intro - tl.total) / 0.5));
      }
    };
    // the moment the Text pane previews: inside the title card, mid-run, or the end card
    const sample = f => f === 'intro' && intro ? intro * 0.4 : f === 'end' && end ? total - 0.05 : intro + tl.total * 0.45;
    return { total, frameAt, sample };
  }

  /** The frame's box on screen: as large as fits between the top and bottom bars. */
  function frameBox() {
    const cv = $('dayFrame').querySelector('canvas'), W = cv.clientWidth, H = cv.clientHeight;
    const top = $('dayFrame').querySelector('.dpTop').getBoundingClientRect().bottom + 12;
    const bottom = $('dayFrame').querySelector('.dfBar').getBoundingClientRect().top - 12;
    const [vw, vh] = SHAPES[fr.shape], room = { w: W - 24, h: Math.max(80, bottom - top) };
    const q = Math.min(room.w / vw, room.h / vh), w = vw * q, h = vh * q;
    return { W, H, x: (W - w) / 2, y: top + (room.h - h) / 2, w, h };
  }
  /** The screen view: the framing's center sits at the frame's center. */
  const screenFrame = b => ({ cx: fr.view.cx, cy: fr.view.cy, rot: fr.view.rot, span: fr.view.k * b.W, ox: b.x + b.w / 2, oy: b.y + b.h / 2, tilt: fr.view.tilt, fw: b.w, fh: b.h, z0: fr.z0 });
  const screenView = b => fr.pl.framed(b.W, b.H, screenFrame(b));

  function setShape(shape) {
    fr.shape = shape;
    try { localStorage.setItem(SHAPE_KEY, shape); } catch { /* not kept */ }
    for (const b of $('dfShape').children) b.setAttribute('aria-pressed', b.dataset.shape === shape);
    if (!fr.moved) fitFrame();
    fr.boxW = null;
    drawFrame();
  }
  function fitFrame() {
    const b = frameBox(), v = fr.pl.fit(b.w, b.h);
    fr.view = { cx: v.cx, cy: v.cy, k: v.k, rot: 0, tilt: 0 }; fr.boxW = b.w;
    $('dfTilt').value = 0;
    fr.moved = false;
  }
  function drawFrame() {
    if (!fr) return;
    const cv = $('dayFrame').querySelector('canvas'), dpr = Math.min(2, devicePixelRatio || 1);
    const b = frameBox(), { W, H } = b;
    // the frame on screen changed size (Frame or Text, the keyboard, turning the phone): same framing
    if (fr.boxW && fr.boxW !== b.w) fr.view.k *= fr.boxW / b.w;
    fr.boxW = b.w;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d');
    // the map and every run of the day, drawn for the whole screen around the frame
    fr.pl.draw(g, W, H, fr.pl.t1, { dpr, frame: screenFrame(b) });
    g.save();
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = 'rgba(6, 14, 20, 0.62)';
    g.beginPath(); g.rect(0, 0, W, H); g.rect(b.x, b.y, b.w, b.h); g.fill('evenodd');
    g.strokeStyle = '#fff'; g.lineWidth = 2; g.strokeRect(b.x, b.y, b.w, b.h);
    g.restore();
    if (fr.pane === 'text' && !fr.busy) {
      // a still of the video with its words, at half size, in the frame
      const [VW, VH] = SHAPES[fr.shape], w = VW / 2, h = VH / 2, pv = (fr.pv ??= document.createElement('canvas'));
      if (pv.width !== w || pv.height !== h) { pv.width = w; pv.height = h; }
      const plan = videoPlan(pv.getContext('2d'), w, h, { cx: fr.view.cx, cy: fr.view.cy, rot: fr.view.rot, span: fr.view.k * b.w, tilt: fr.view.tilt, fw: w, fh: h, z0: fr.z0 });
      plan.frameAt(plan.sample(fr.focus));
      g.drawImage(pv, b.x * dpr, b.y * dpr, b.w * dpr, b.h * dpr);
    }
  }

  // moving the map: fingers and mouse (mapgest.js), and the Tilt slider
  function setTilt(t) {
    fr.view.tilt = Math.min(MAX_TILT, Math.max(0, t));
    $('dfTilt').value = Math.round(fr.view.tilt * 180 / Math.PI);
    fr.moved = true;
    drawFrame();
  }
  function moveView(from, to, scale = 1, turn = 0) {
    const b = frameBox(), m = fr.pl.box, g = fr.d.A.grid;
    const settle = () => {
      // the center stays on the map, whatever the gesture did
      fr.view.cx = Math.min(g.east, Math.max(g.west, fr.view.cx));
      fr.view.cy = Math.min(g.north, Math.max(g.south, fr.view.cy));
      fr.moved = true;
      drawFrame();
    };
    if (fr.view.tilt > 0.01) {
      // tilted: zoom and turn about the frame's middle; a drag moves the map at the middle's scale
      // (anchoring on the place under a finger fails toward the horizon, where it is kilometers off)
      const mE = 111320 * Math.cos(m.lat0 * Math.PI / 180), mN = 110540, r = fr.view.rot, k = fr.view.k;
      const dx = (to.x - from.x) * k, dy = (to.y - from.y) * k / Math.cos(fr.view.tilt);
      const e = -dx * Math.cos(r) - dy * Math.sin(r), n = -dx * Math.sin(r) + dy * Math.cos(r);
      fr.view.cx += e / mE; fr.view.cy += n / mN;
      fr.view.k = Math.min(200, Math.max(0.3, k / scale));
      fr.view.rot = (r + turn) % (2 * Math.PI);
      return settle();
    }
    const at = fr.pl.at(screenView(b), from.x, from.y);
    if (!at) return;         // above the horizon
    const keep = { ...fr.view };
    fr.view.k = Math.min(200, Math.max(0.3, fr.view.k / scale));
    fr.view.rot = (fr.view.rot + turn) % (2 * Math.PI);
    // the place under the finger stays under it: work out the center that puts it there
    const off = fr.pl.at({ ...screenView(b), cx: 0, cy: 0 }, to.x, to.y);
    if (!off) { fr.view = keep; return; }
    fr.view.cx = at.lon - off.lon; fr.view.cy = at.lat - off.lat;
    settle();
  }
  const forgetFingers = wireMapGestures($('dayFrame').querySelector('canvas'), {
    on: () => !!fr && !fr.busy,
    center: () => { const b = frameBox(); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; },
    move: moveView, tilt: d => setTilt(fr.view.tilt + d),
  });

  function closeFrame() {
    if (!fr || fr.busy) return;
    fr = null; forgetFingers();
    $('dayFrame').hidden = true;
    ctx.drawer.open(); ctx.showTab('days');
  }

  async function makeVideo() {
    const { date, d, pl } = fr, [W, H] = SHAPES[fr.shape], b = frameBox();
    // the framing, scaled from the frame on screen to the video
    const frame = { cx: fr.view.cx, cy: fr.view.cy, rot: fr.view.rot, span: fr.view.k * b.w, tilt: fr.view.tilt, fw: W, fh: H, z0: fr.z0 };
    const mime = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    pl._base = null;
    const { total, frameAt } = videoPlan(g, W, H, frame);
    fr.busy = true;
    const lock = $('dfBar').querySelectorAll('button, input');
    for (const x of lock) x.disabled = true;
    $('dfClose').disabled = true;
    const msg = $('dfHint');
    try {
      frameAt(0);
      const stream = cv.captureStream(30), rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8e6 }), parts = [];
      rec.ondataavailable = e => e.data.size && parts.push(e.data);
      const done = new Promise(res => { rec.onstop = res; });
      rec.start(500);
      const t0 = performance.now();
      await new Promise(res => {
        const tick = () => {
          const v = (performance.now() - t0) / 1000;
          frameAt(Math.min(v, total));
          // the video as it is made, in the frame on screen
          const sc = $('dayFrame').querySelector('canvas'), q = sc.width / b.W;
          sc.getContext('2d').drawImage(cv, b.x * q, b.y * q, b.w * q, b.h * q);
          msg.textContent = `Making the video… ${Math.min(100, Math.round(100 * v / total))}%`;
          if (v >= total) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      rec.stop(); await done;
      stream.getTracks().forEach(x => x.stop());
      const blob = new Blob(parts, { type: mime.split(';')[0] });
      await shareFile(blob, `${APP_NAME}-${date}.${mime.includes('mp4') ? 'mp4' : 'webm'}`, 'Video of the day');
    } finally {
      if (fr) fr.busy = false;
      for (const x of lock) x.disabled = false;
      $('dfClose').disabled = false;
      if (fr) showTextPane();
      drawFrame();
    }
    closeFrame();
  }

  async function csvFor(dates, name) {
    const days = [];
    for (const date of dates) { const d = await dayData(date); if (d && !d.missing) days.push({ date, area: d.A.name || '', segs: d.segs }); }
    if (!days.length) { await tell('Nothing to export yet.', 'Export'); return; }
    await shareFile(new Blob([toCsv(days, units())], { type: 'text/csv' }), name, 'Ski days');
  }

  async function shareDays(dates, name) {
    const days = [];
    for (const date of dates) { const r = await getDay(date); if (r) days.push({ date, area: r.area, fixes: r.fixes }); }
    let from = '';
    try { from = localStorage.getItem('ridgeline.myName') || ''; } catch { /* none */ }
    if (!from) {
      from = (prompt('Your name, shown to whoever opens this:', '') || '').trim().slice(0, 40);
      try { localStorage.setItem('ridgeline.myName', from); } catch { /* asked again next time */ }
    }
    const body = JSON.stringify(packDays(days, from));
    await shareFile(new Blob([body], { type: 'application/json' }), name, `${APP_NAME} days`);
  }

  /** Share or save a file: the native share sheet in the apps; the Web Share API, else a download. */
  async function shareFile(blob, name, title) {
    if (hasShare()) {
      const b64 = await new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
      try { await C().nativePromise('ShareFile', 'share', { name, data: b64, title }); } catch (e) { if (!/cancel/i.test(e?.message || '')) ctx.status(`Could not share: ${e.message || e}`, 'bad'); }
      return;
    }
    const file = new File([blob], name, { type: blob.type });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30e3);
  }

  async function importFile(file) {
    let got;
    try { got = unpackDays(JSON.parse(await file.text())); } catch (e) {
      await tell(`That file could not be opened: ${e.message}`, 'Open a shared day'); return;
    }
    await loadIndex();
    for (const d of got.days) {
      const id = `${got.from || 'someone'}-${d.date}-${d.fixes[0]?.t || 0}`.replace(/[^\w-]+/g, '_');
      await putFile(`days/shared/${id}`, { ...d, from: got.from });
      shared.list = shared.list.filter(s => s.id !== id);
      shared.list.push({ id, from: got.from, date: d.date, area: d.area });
    }
    shared.list.sort((a, b) => (a.date < b.date ? 1 : -1));
    await putFile('days/shared', shared);
    render();
    if (got.days.length === 1) openDay(got.days[0].date, shared.list.find(s => s.date === got.days[0].date && s.from === got.from)?.id);
  }

  // ---------------------------------------------------------------- wiring

  $('cTrack').onchange = e => arm(e.target.checked);
  $('calPrev').onclick = () => { const [y, m] = month.split('-').map(Number), d = new Date(y, m - 2, 1); month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; drawCalendar(); };
  $('calNext').onclick = () => { const [y, m] = month.split('-').map(Number), d = new Date(y, m, 1); month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; drawCalendar(); };
  $('dayPlay').onclick = () => picked && openDay(picked);
  $('dayVideo').onclick = () => picked && frameVideo(picked);
  for (const b of $('dfShape').children) b.onclick = () => fr && !fr.busy && setShape(b.dataset.shape);
  $('dfTilt').oninput = e => fr && !fr.busy && setTilt(e.target.value * Math.PI / 180);
  for (const b of $('dfPane').children) b.onclick = () => { if (!fr || fr.busy) return; fr.pane = b.dataset.pane; showTextPane(); drawFrame(); };
  $('dfText').addEventListener('input', textInput);
  $('dfText').addEventListener('focusin', e => { const k = Object.keys(TEXT_IDS).find(x => TEXT_IDS[x] === e.target.id); if (fr && k) { fr.focus = /^intro/.test(k) ? 'intro' : /^end/.test(k) ? 'end' : 'mid'; drawFrame(); } });
  $('dfReset').onclick = () => { if (fr && !fr.busy) { fitFrame(); drawFrame(); } };
  $('dfGo').onclick = () => fr && !fr.busy && makeVideo();
  $('dfClose').onclick = closeFrame;
  $('dayTrim').onclick = () => picked && trimDay(picked);
  $('dtFrom').oninput = () => trimInput('a');
  $('dtTo').oninput = () => trimInput('b');
  $('dtCancel').onclick = closePlayer;
  $('dtSave').onclick = saveTrim;
  $('dayCsv').onclick = () => picked && csvFor([picked], `${APP_NAME}-${picked}.csv`);
  $('dayShare').onclick = () => picked && shareDays([picked], `${APP_NAME}-${picked}.${SHARE_EXT}`);
  $('dayDel').onclick = async () => {
    if (!picked || !(await ask(`Delete ${niceDate(picked)} from this phone? This cannot be undone.`, 'Delete', 'Keep'))) return;
    await delFile(`days/${picked}`); delete index.days[picked]; cache.delete(picked); await saveIndex();
    picked = null; $('dayPick').hidden = true; render();
  };
  $('dayCsvAll').onclick = () => csvFor(Object.keys(index?.days || {}).sort(), `${APP_NAME}-all-days.csv`);
  $('dayShareSeason').onclick = async () => {
    await loadIndex();
    const s = seasonOf(localDate(Date.now()), index.hemi || hemisphere());
    const dates = Object.keys(index.days).filter(d => d >= s.from && d <= s.to).sort();
    if (!dates.length) { await tell('No days recorded this season yet.', 'Share'); return; }
    shareDays(dates, `${APP_NAME}-season-${s.label}.${SHARE_EXT}`);
  };
  $('dayOpen').onclick = () => $('dayFile').click();
  $('dayFile').onchange = e => { const f = e.target.files[0]; if (f) importFile(f); e.target.value = ''; };
  $('dpClose').onclick = closePlayer;
  $('dpPlay').onclick = togglePlay;
  $('dpTime').oninput = e => {
    const P = play; if (!P) return;
    if (P.playing) togglePlay();
    const pl = playerFor(P);
    P.t = pl.t0 + (pl.t1 - pl.t0) * e.target.value / 1000; drawNow();
  };
  addEventListener('resize', () => { if (play) drawNow(); if (fr) drawFrame(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pull().then(() => !$('dayPane').hidden && render()); else flush(); });

  if (armed() && !native()) webRecord(true);
  pull();

  return {
    show: async () => { await pull(); await showRecState(); render(); },
    askToday,
    /** The app's live GPS feed, for the web (the apps record natively). */
    fix: () => {},
  };
}
