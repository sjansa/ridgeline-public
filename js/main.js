// main.js -- app shell: modes (camera / demo / photo), the frame loop, and
// the alignment state that ties the sensors to the terrain model.

import { buildPano, chainCrests, panoLook, D2R } from './terrain.js?v=1216.1843-d863677';
import { loadPack, prepareFeatures, buildOwnership, buildSlope, SLOPE_SCALES, slopeColor, MAX_REACH } from './runs.js?v=1216.1843-d863677';
import { Camera, IDENT, matMul, matT, rotFromYPR, yprFromRot, yawMat, pitchRollMat, orthonormalize } from './camera.js?v=1216.1843-d863677';
import { analyzeFrame, alignModel, solveAlignment } from './align.js?v=1216.1843-d863677';
import { renderSim } from './sim.js?v=1216.1843-d863677';
import { PhotoPano, ALTA, minFn, clampView } from './photodemo.js?v=1216.1843-d863677';
import { LiftRide } from './liftride.js?v=1216.1843-d863677';
import { LIVE, ZOOMS, liveSolveOpts, applySolve, solveEvery, StandFollow, metersApart } from './live.js?v=1216.1843-d863677';
import { Barometer } from './barometer.js?v=1216.1843-d863677';
import { watchScreenshots, stack } from './screenshot.js?v=1216.1843-d863677';
import { Drawer } from './drawer.js?v=1216.1843-d863677';
import { ask } from './ask.js?v=1216.1843-d863677';
import { Shader, buildScene, drawOverlay, aimLifts, sceneRoute, scenePlaces } from './render.js?v=1216.1843-d863677';
import { buildNetwork, planRoute, routeProgress, legText, featKey, OFF_ROUTE_M, ARRIVED_M, CLS_WORD } from './route.js?v=1216.1843-d863677';
import { ICONS, loadPlaces, savePlaces, newPlace, shareLinks, parseShare } from './places.js?v=1216.1843-d863677';
import { startCamera, listCameras, cameraZoom, Orientation, watchPosition } from './sensors.js?v=1216.1843-d863677';
import { photoLens, describeCamera, zoomSteps } from './lens.js?v=1216.1843-d863677';
import { pickOnMap } from './mappick.js?v=1216.1843-d863677';
import { relocate } from './relocate.js?v=1216.1843-d863677';
import { parseExif } from './exif.js?v=1216.1843-d863677';
import { PowerLog } from './power.js?v=1216.1843-d863677';
import { loadCatalog, savedAreas, areaAt, openArea, saveBuilt, removeArea, storageUse } from './store.js?v=1216.1843-d863677';
import { in3dep, nearRadius, tilesFor, tilesInBox, ensureTiles, haveTiles, nearGrid, saveBox, unpin, pinned, boxAround as nearBox, SAVE_KM, TILE_BYTES, ATTRIBUTION as NEAR_ATTRIBUTION } from './near.js?v=1216.1843-d863677';
import { sendFeedback, feedbackStatus, flushFeedback, shrink, MAX_SHOTS } from './feedback.js?v=1216.1843-d863677';
import { buildArea, checkBbox, estimate, bboxKm, AREA_MIN_KM, AREA_MAX_KM } from './build.js?v=1216.1843-d863677';
import { initIcons } from './icons.js?v=1216.1843-d863677';
import { useNativeLocation } from './geoloc.js?v=1216.1843-d863677';
import { initDays } from './days.js?v=1216.1843-d863677';
import { initAreaView } from './areaview.js?v=1216.1843-d863677';
import { units, setUnits, fmtDist, fmtHeight } from './units.js?v=1216.1843-d863677';

// Standard icons (~/.claude/app-dev.md, Icons): meaning -> SF Symbol (iOS app) and Material Symbol (web, Android)
const ICON_MAP = {
  runs: { sf: 'figure.skiing.downhill', md: 'downhill_skiing' },
  lifts: { sf: 'cablecar', md: 'gondola_lift' },
  ridges: { sf: 'mountain.2', md: 'landscape' },
  labels: { sf: 'tag', md: 'label' },
  menu: { sf: 'slider.horizontal.3', md: 'tune' },
  close: { sf: 'xmark', md: 'close' },
  layers: { sf: 'square.3.layers.3d', md: 'layers' },
  share: { sf: 'square.and.arrow.up', md: 'ios_share' },
  toward: { sf: 'location.north.fill', md: 'navigation' },
  play: { sf: 'play.fill', md: 'play_arrow' },
  pause: { sf: 'pause.fill', md: 'pause' },
};
initIcons(ICON_MAP);
useNativeLocation();

if ('serviceWorker' in navigator) {
  addEventListener('load', async () => {
    try {
      await navigator.serviceWorker.register('./sw.js');
      // The worker starts after this page has already loaded its files, so on
      // a first visit it has seen none of them. Hand it the list, or one visit
      // would not be enough to work offline.
      const reg = await navigator.serviceWorker.ready;
      const mine = performance.getEntriesByType('resource').map(e => e.name)
        .filter(u => u.startsWith(location.origin) && !u.includes('/packs/'));
      reg.active?.postMessage({ cache: [location.href.split('?')[0], ...mine] });
    } catch { /* no offline shell; the app still works online */ }
  });
}

const $ = id => document.getElementById(id);
const fixBar = document.getElementById('fixBar');
const FOV_MIN = 4, FOV_MAX = 110;    // long telephoto to ultra-wide
const SOFT_ZOOM_MAX = 5;             // on-screen zoom where the camera offers none of its own
const DEFAULT_HFOV = 64;      // phone main camera, video mode, along the long side of the frame
const ANALYSIS_W = 320;
const PHOTO_ACC_UNKNOWN = 10;  // meters: a photo's GPS fix when it does not say how good it is
const RELOCATE_RADIUS = 250;   // meters: how far 'fix a line' may move a photo's spot
const RELOCATE_LIFT = 60;      // meters: how far above the ground it may put the camera (a chairlift, a cliff top)
const PHOTO_ACC_POOR = 25;     // meters: worse than this, suggest setting the spot on the map

const S = {
  mode: null, pack: null, prep: null, own: null, pending: [],
  pano: null, model: null, scene: null, origin: null, building: false,
  source: null,                         // video or canvas being shown
  sensorR: rotFromYPR(170, 8, 0),       // world -> camera straight from sensors
  yawCorr: 0, camCorr: IDENT,           // alignment: R = camCorr * sensorR * yaw(yawCorr)
  cam: new Camera(IDENT, Camera.hfovToFn(DEFAULT_HFOV), 0),
  opts: { runs: false, lifts: true, ridges: true, labels: true, peaks: true, runLines: true, snowMask: true, snowThr: 0.55, alpha: 0.65, shade: 'rating', slopeScale: 'full', outline: false, near: true },
  auto: true, lens: true, lensKnown: false, chair: false,
  // live camera: which one, what its name says about the lens, its own zoom if exposed
  camera: { key: 'default', label: '', mult: 1, zoom: null, zoomValue: 1 }, softZoom: 1, photoZooms: null,
  locked: false, misses: 0, settled: 0, lastSolve: 0, holdUntil: 0, lastSol: null,
  demo: { yaw: 170, pitch: 8, err: { yaw: 9, pitch: -1.6, roll: 1.3, fScale: 0.93, k1: 0.03 }, dirty: true, dragging: false },
  gps: null, spots: [], view: { sw: 1, sh: 1, fw: 1, fh: 1, dpr: 1 },
  places: loadPlaces(), route: null, ride: null, net: null, maxCls: 2, avoid: [],
};

const video = $('video'), glCanvas = $('gl'), ovCanvas = $('ov');
const octx = ovCanvas.getContext('2d');
const simCanvas = document.createElement('canvas'), simCtx = simCanvas.getContext('2d');
const photoCanvas = document.createElement('canvas');
const anaCanvas = document.createElement('canvas'), anaCtx = anaCanvas.getContext('2d', { willReadFrequently: true });
const orient = new Orientation();
let liftRide = null;
// live: the viewpoint follows GPS by the shared rules (live.js)
const stand = new StandFollow(() => (S.mode === 'live' && !S.building && !S.switching ? S.origin : null), p => setViewpoint(p.lat, p.lon));
const baro = new Barometer();
let shader, stopGps = null, stream = null, photoPano = null;
// Development logs: the power log (power.js, Documents/power-log.csv). false for a release.
const DEV_LOGS = true;
// power profiling (power.js): frames drawn, time in each part, and what is switched on
const power = new PowerLog('ridgeline', ['draw', 'demo', 'solve'], () => {
  const [vw, vh] = S.source ? sourceSize() : [0, 0];
  return { mode: S.mode, camera: stream ? 1 : 0, gps: stopGps ? 1 : 0, compass: performance.now() - (orient.lastT || -1e9) < 2000 ? 1 : 0,
    baro: baro.on ? 1 : 0, locked: S.locked ? 1 : 0, video: vw ? `${vw}x${vh}` : '', canvas: `${S.view.sw}x${S.view.sh}`, sheet: $('sheet').hidden ? 0 : 1, ride: S.ride ? 1 : 0, route: S.route ? 1 : 0 };
}, { on: DEV_LOGS });

// The menu: a drawer on the bottom edge; on its side, a panel at the right (sized by CSS).
const portrait = () => matchMedia('(orientation: portrait)').matches;
const drawer = new Drawer($('sheet'), $('sheetGrip'), {
  stops: () => [innerHeight * 0.46, innerHeight - 60],   // half height, or up to just under the status bar
  ignore: '#picker',
  enabled: portrait,
});

function status(text, cls = '') {
  $('statText').textContent = text;
  $('status').className = 'chip ' + cls;
}

// ----------------------------------------------------------------- loading

async function boot() {
  try { shader = new Shader(glCanvas); } catch (e) { status(e.message, 'bad'); }
  startLoad('Loading the map list…');
  S.catalog = await loadCatalog();
  let want = null;
  try { want = localStorage.getItem('ridgeline.area'); } catch { /* no saved choice */ }
  await useArea(S.catalog.find(a => a.id === want) || S.catalog[0]);
  status('Ready');
  startLoad(null);
  for (const p of S.pending.splice(0)) p();
  days = initDays({ $, catalog: () => S.catalog || [], areaData, status, drawer, showTab });
}

// Run tracking (days.js): an area's map for a recorded day, the open one or one saved on the phone.
let days = null, otherArea = null;
async function areaData(id) {
  const of = (pack, area) => ({ grid: pack.terrain.fine, prep: pack === S.pack ? S.prep : prepareFeatures(pack.features, pack.terrain), elev: (lat, lon) => pack.terrain.elev(lon, lat), name: area.name });
  if (S.pack && S.area?.id === id) return of(S.pack, S.area);
  if (otherArea?.id === id) return otherArea.data;
  const area = S.catalog?.find(a => a.id === id);
  if (!area || !(await savedAreas(S.catalog))[id]) return null;
  const src = await openArea(area, null), pack = await loadPack(src.base, src.fetchBin, src.fetchJson);
  await src.finish();
  otherArea = { id, data: of(pack, area) };
  return otherArea.data;
}

/** The loading line on the start screen: text and a fraction (null: indeterminate), or null when done. */
function startLoad(text, f = null) {
  const el = $('startLoad');
  el.hidden = text == null;
  if (text == null) return;
  el.querySelector('span').textContent = text;
  const bar = el.querySelector('i');
  bar.classList.toggle('busy', f == null);
  bar.style.width = f == null ? '' : `${Math.round(f * 100)}%`;
}

/** Load a map area (from the device if saved, else download and save it) and make it current. */
async function useArea(area) {
  if (S.area?.id === area.id) return;
  S.switching = true;
  try {
    startLoad(`Loading the ${area.name} map…`);
    const src = await openArea(area, f => {
      status(`Downloading the ${area.name} map… ${Math.round(f * 100)}%`);
      startLoad(`Downloading the ${area.name} map… ${Math.round(f * 100)}%`, f);
    });
    if (src.saved) { status(`Opening the ${area.name} map…`); startLoad(`Opening the ${area.name} map…`); }
    const pack = await loadPack(src.base, src.fetchBin, src.fetchJson);
    await src.finish();
    S.pack = pack; S.area = area;
    S.prep = prepareFeatures(pack.features, pack.terrain);
    S.own = buildOwnership(pack.terrain.fine, S.prep.runs);
    S.slope = buildSlope(pack.terrain.fine);
    S.pano = S.scene = S.model = null; S.origin = null;
    S.net = null; if (S.route) endRoute();
    liftRide = new LiftRide(S.prep.lifts); S.ride = null; syncRide();
    S.avoid = loadAvoid(area.id);
    orient.declination = pack.meta.declination ?? 0;
    $('attrib').textContent = pack.meta.attribution;
    try { localStorage.setItem('ridgeline.area', area.id); } catch { /* not remembered */ }
    buildSpots();
    await listAreas();
  } finally { S.switching = false; }
}

async function listAreas() {
  const saved = await savedAreas(S.catalog), sel = $('area');
  sel.innerHTML = '';
  for (const a of S.catalog) sel.add(new Option(`${a.name} · ${saved[a.id] ? 'saved' : `${(a.bytes / 1e6).toFixed(0)} MB`}`, a.id));
  sel.value = S.area.id;
  $('covers').textContent = `Covers ${S.catalog.map(a => a.name).join(', ')}.`;
  // Menu > Maps: what is on the phone, with Use and Delete
  $('areas').replaceChildren(...S.catalog.map(a => {
    const row = document.createElement('div'), txt = document.createElement('div'), name = document.createElement('b'), sub = document.createElement('small');
    row.className = 'area';
    name.textContent = a.name;
    const cur = a.id === S.area.id, mb = `${(a.bytes / 1e6).toFixed(0)} MB`;
    sub.textContent = (cur ? `${mb} · in use` : saved[a.id] ? `${mb} · on this phone` : `${mb} · not downloaded`) + (a.near ? ' · 1 m middle' : '');
    txt.append(name, sub);
    const acts = document.createElement('div'), open = document.createElement('button'), use = document.createElement('button'), del = document.createElement('button');
    acts.className = 'acts';
    open.className = 'btn'; open.textContent = 'Open'; open.hidden = !saved[a.id];
    open.setAttribute('aria-label', `Open ${a.name} in 3D`);
    open.onclick = () => openAreaMap(a, open);
    use.className = 'btn'; use.textContent = saved[a.id] ? 'Use' : 'Get'; use.disabled = cur;
    use.onclick = () => chooseArea(a);
    del.className = 'btn danger'; del.textContent = 'Delete'; del.disabled = cur || !saved[a.id];
    del.onclick = async () => {
      // two taps: the first arms it for a few seconds
      if (del.dataset.armed !== '1') {
        del.dataset.armed = '1'; del.textContent = 'Sure?';
        setTimeout(() => { del.dataset.armed = ''; del.textContent = 'Delete'; }, 3500);
        return;
      }
      await removeArea(a);
      unpin(a.id).catch(() => {});
      if (a.custom) S.catalog = S.catalog.filter(x => x.id !== a.id);
      await listAreas();
    };
    acts.append(open, use, del);
    row.append(txt, acts);
    return row;
  }));
  const use = await storageUse();
  $('storage').textContent = use?.used != null
    ? `Saved maps and app data use ${(use.used / 1e6).toFixed(0)} MB on this phone. The map in use cannot be deleted; switch to another first.`
    : 'The map in use cannot be deleted; switch to another first.';
}
/** Menu > Maps > Open: look over a saved area in 3D (areaview.js), without switching to it. */
let areaView = null;
async function openAreaMap(a, btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const data = await areaData(a.id);
    if (!data) throw new Error('This map is not on this phone.');
    areaView ??= initAreaView({ $, freeCamera, onClose: () => { drawer.open(); showTab('maps'); } });
    drawer.close();
    await areaView(data);
  } catch (err) { status(`Could not open that map: ${err.message || err}`, 'bad'); }
  finally { btn.disabled = false; }
}
/** AR needs the phone's camera: stop the live view's; the function returned starts it again. */
async function freeCamera() {
  if (S.mode !== 'live' || !stream) return () => {};
  stream.getTracks().forEach(t => t.stop()); stream = null;
  return async () => {
    if (S.mode !== 'live') return;
    try { await openCamera(); syncZoom(); } catch (err) { status(`Could not open the camera: ${err.message || err}`, 'bad'); }
  };
}
async function chooseArea(a) {
  try {
    await useArea(a);
    if (S.mode === 'live') { if (S.gps) onFix(S.gps); } else useSpot();
  } catch (err) { status(`Could not load that map: ${err.message}`, 'bad'); listAreas(); }
}

// -------------------------------------------------- adding an area of your own

const hasNativePicker = () => !!window.Capacitor?.PluginHeaders?.some(h => h.name === 'AreaPicker');
const boxAround = (lat, lon, km) => {
  const dLat = km / 2 / 110.54, dLon = km / 2 / (111.32 * Math.cos(lat * D2R));
  return [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
};
function addState(which, err = '') {
  for (const id of ['addForm', 'addConfirm', 'addProg']) $(id).hidden = id !== which;
  $('addArea').hidden = which != null;
  $('addErr').textContent = err;
}

/** Start choosing an area: on the phone's own map where there is one, else by name or position. */
async function pickArea() {
  if (!hasNativePicker()) { addState('addForm'); return; }
  const c = S.gps ? [S.gps.lat, S.gps.lon] : S.origin ? [S.origin.lat, S.origin.lon]
    : [(S.area.bbox[1] + S.area.bbox[3]) / 2, (S.area.bbox[0] + S.area.bbox[2]) / 2];
  try {
    const r = await window.Capacitor.nativePromise('AreaPicker', 'pick', {
      lat: c[0], lon: c[1], minKm: AREA_MIN_KM, maxKm: AREA_MAX_KM, saved: S.catalog.map(a => a.bbox),
    });
    if (!r || r.canceled) return;
    proposeArea([r.west, r.south, r.east, r.north], r.name);
  } catch (e) { addState('addForm', `The map could not be opened: ${e.message || e}`); }
}

/** Show what a box would cost and ask for a name before downloading. then: what to do once it is saved, instead of opening it as usual. */
function proposeArea(bbox, name, then = null) {
  const bad = checkBbox(bbox);
  if (bad) { addState(hasNativePicker() ? null : 'addForm', bad); return; }
  const [kx, ky] = bboxKm(bbox), est = estimate(bbox);
  S.adding = { bbox, then };
  addState('addConfirm');
  // 1 m terrain where the US has it: for the middle of the area only, SAVE_KM a side, to keep the download sane
  const c = [(bbox[1] + bbox[3]) / 2, (bbox[0] + bbox[2]) / 2], fine1 = in3dep(c[0], c[1]);
  S.adding.nearBox = fine1 ? nearBox(c[0], c[1], SAVE_KM, bbox) : null;
  const extra = fine1 ? tilesInBox(S.adding.nearBox).length * TILE_BYTES : 0;
  $('addDetailRow').hidden = !fine1;
  const what = () => {
    const one = S.adding?.detail === 1, nb = S.adding?.nearBox;
    const [nx, ny] = nb ? bboxKm(nb) : [0, 0];
    $('addWhat').textContent = `${kx.toFixed(0)} × ${ky.toFixed(0)} km at 10 m${one ? `, plus 1 m for the middle ${nx.toFixed(0)} × ${ny.toFixed(0)} km` : ''}. About ${((est.downloadBytes + (one ? extra : 0)) / 1e6).toFixed(0)} MB to download and ${((est.storeBytes + (one ? extra : 0)) / 1e6).toFixed(0)} MB on the phone. Best done on Wi-Fi before the trip.`;
    for (const b of $('addDetail').children) b.setAttribute('aria-pressed', +b.dataset.d === (one ? 1 : 10));
  };
  S.adding.detail = 10;
  for (const b of $('addDetail').children) b.onclick = () => { if (S.adding) { S.adding.detail = +b.dataset.d; what(); } };
  what();
  $('addName').value = (name || '').slice(0, 40);
  drawer.open(); showTab('maps');
}

async function downloadArea() {
  const name = $('addName').value.trim() || 'My map area', { bbox, then, detail, nearBox: nb } = S.adding;
  const ctl = new AbortController();
  S.adding.stop = () => ctl.abort();
  addState('addProg');
  try {
    const one = detail === 1 && nb, share = one ? 0.7 : 1;
    const { area, files } = await buildArea({ id: `my-${Date.now().toString(36)}`, name, bbox }, (f, msg) => {
      $('addBar').value = f * share; $('addMsg').textContent = `${msg} ${Math.round(f * share * 100)}%`;
    }, ctl.signal);
    if (one) {
      const got = await saveBox(nb, area.id, (f, bytes) => {
        $('addBar').value = share + (1 - share) * f; $('addMsg').textContent = `1 m terrain… ${(bytes / 1e6).toFixed(0)} MB`;
      }, ctl.signal);
      area.near = { bbox: nb, tiles: got.tiles };
      area.bytes += got.bytes;
    }
    await saveBuilt(area, files);
    S.catalog.push(area);
    addState(null);
    $('getHere').hidden = true;
    status(`${name}: ${area.lifts} lifts and ${area.runs} runs saved.`, 'ok');
    if (then) { drawer.close(); await useArea(area); then(); } else await chooseArea(area);
  } catch (e) {
    addState(null, ctl.signal.aborted ? 'Download canceled.' : e.message || String(e));
  } finally { S.adding = null; }
}

/** A place by name, from OpenStreetMap: {lat, lon, name}, or null. */
async function geocode(q) {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`);
  const hit = (await r.json())[0];
  return hit ? { lat: +hit.lat, lon: +hit.lon, name: hit.name } : null;
}

/** A map on the phone (or published) covers this spot. */
const covered = (lat, lon) => S.pack?.terrain.fine.contains(lon, lat) || !!areaAt(S.catalog, lat, lon);

/** The photo was taken where there is no map yet: offer the area around it, then carry on with then(). */
function offerPhotoArea(lat, lon, then, name = null) {
  S.pano = S.scene = null;
  const msg = 'This photo was taken outside your maps. Download the area around it to see it.';
  S.photoNote = msg; status(msg, 'bad');
  proposeArea(boxAround(lat, lon, 14), name || `Map at ${lat.toFixed(2)}, ${lon.toFixed(2)}`, then);
}

/** Fallback where there is no native map: find a place by name. */
async function findPlace() {
  const q = $('addPlace').value.trim();
  if (!q) { $('addErr').textContent = 'Type a place name first.'; return; }
  $('addErr').textContent = 'Searching…';
  try {
    const hit = await geocode(q);
    if (!hit) { $('addErr').textContent = 'Nothing found by that name.'; return; }
    proposeArea(boxAround(+hit.lat, +hit.lon, +$('addSize').value), hit.name || q);
  } catch { $('addErr').textContent = 'Search failed. Check the connection.'; }
}
function aroundMe() {
  const go = (lat, lon) => proposeArea(boxAround(lat, lon, +$('addSize').value), `Map at ${lat.toFixed(2)}, ${lon.toFixed(2)}`);
  if (S.gps) { go(S.gps.lat, S.gps.lon); return; }
  $('addErr').textContent = 'Finding your current location…';
  navigator.geolocation.getCurrentPosition(p => go(p.coords.latitude, p.coords.longitude),
    () => { $('addErr').textContent = 'Could not get your position. Search for the place instead.'; }, { enableHighAccuracy: true, timeout: 15000 });
}

/** Switch to the area covering a position, if there is one and it is not the current one. */
async function areaFor(lat, lon) {
  if (S.pack.terrain.fine.contains(lon, lat)) return true;
  const a = areaAt(S.catalog, lat, lon);
  if (!a) return false;
  await useArea(a);
  return true;
}

function buildSpots() {
  const spots = [];
  const bearing = (a, b) => Math.atan2((b[1] - a[1]) * Math.cos(a[0] * D2R), b[0] - a[0]) / D2R;
  for (const l of S.prep.lifts) {
    if (!l.name || l.type === 'magic_carpet' || l.type === 'rope_tow') continue;
    const a = l.pts[0], b = l.pts[l.pts.length - 1];
    if (!S.pack.terrain.fine.contains(a[1], a[0]) || !S.pack.terrain.fine.contains(b[1], b[0])) continue;
    // stand 15 m to the side so the cable is not directly overhead
    const side = (p, hd) => [p[0] + 15 * Math.cos((hd + 90) * D2R) / 110540, p[1] + 15 * Math.sin((hd + 90) * D2R) / (111320 * Math.cos(p[0] * D2R))];
    const up = bearing(a, b);
    spots.push({ label: `${l.name} — bottom`, pos: side(a, up), yaw: up, pitch: 12 });
    spots.push({ label: `${l.name} — top`, pos: side(b, up + 180), yaw: up + 180, pitch: -8 });
  }
  spots.sort((x, y) => x.label.localeCompare(y.label));
  if (!spots.length) {
    // an area with no lifts mapped: stand in the middle of it
    spots.push({ label: 'Center of the map', pos: [(S.area.bbox[1] + S.area.bbox[3]) / 2, (S.area.bbox[0] + S.area.bbox[2]) / 2], yaw: 0, pitch: 5 });
  }
  // a real photograph to look around in, where there is one for this area
  if (S.area?.id === 'cottonwoods') spots.unshift({ label: ALTA.label, pos: [ALTA.lat, ALTA.lon], yaw: ALTA.yaw, pitch: 0, photo: ALTA });
  S.spots = spots;
  const sel = $('spot');
  sel.innerHTML = '';
  spots.forEach((s, i) => sel.add(new Option(s.label, i)));
  const def = spots.findIndex(s => /tram.*bottom/i.test(s.label));
  sel.value = spots[0].photo ? 0 : def >= 0 ? def : 0;
}

/** (Re)build everything that depends on where the viewer stands. */
function setViewpoint(lat, lon) {
  if (S.building) return;
  if (!S.pack.terrain.fine.contains(lon, lat)) {
    // On the hill with a signal: offer to fetch a map for right here.
    const canGet = S.mode === 'live' && navigator.onLine !== false;
    status(canGet ? 'No map on this phone for your current location.' : 'No map on this phone for your current location, and no connection to get one.', 'bad');
    $('getHere').hidden = !canGet;
    return;
  }
  $('getHere').hidden = true;
  S.building = true;
  status('Reading the terrain…');
  setTimeout(() => {
    try {
      const t0 = performance.now();
      attachNear(lat, lon);
      const pano = buildPano(S.pack.terrain, lat, lon, {
        eye: eyeHeight(lat, lon), maxDist: LIVE.MAX_DIST_M, ownerGrid: S.pack.terrain.fine, owner: S.own.owner, ownerCost: S.own.cost, reach: MAX_REACH, slope: S.slope,
      });
      const chains = chainCrests(pano);
      S.pano = pano; S.model = alignModel(pano, chains); S.scene = buildScene(pano, chains, S.prep);
      S.origin = { lat, lon };
      refreshScene();
      if (S.route && S.mode !== 'live') updateRoute(S.origin);
      if (S.mode === 'live' && S.gps) aimFromFix(S.gps);
      else if (S.mode === 'photo') S.scene.acc = S.photoAcc || 0;
      shader?.setPano(pano, S.prep.runs);
      S.buildMs = performance.now() - t0;
      if (S.mode === 'demo' && S.demo.autoPitch) {
        // frame the skyline in the upper part of the picture
        const col = ((Math.round(S.demo.yaw / 360 * pano.na) % pano.na) + pano.na) % pano.na;
        const vfov = DEFAULT_HFOV * Math.min(1.4, S.view.sh / S.view.sw);
        // upright, the menu takes the lower part of the screen: put the skyline higher
        const drop = S.view.sh > S.view.sw ? 0.24 : 0.12;
        S.demo.pitch = Math.max(-5 - 30 * (drop - 0.12), Math.atan(pano.skyT[col]) / D2R - drop * vfov);
        S.demo.autoPitch = false;
      }
      S.demo.dirty = true; S.lastSolve = 0;
      if (S.afterBuild) { const f = S.afterBuild; S.afterBuild = null; f(); }
      else status(S.mode === 'demo' ? 'Demo view. Drag to look around.'
        : S.mode === 'photo' && S.photoAcc > PHOTO_ACC_POOR ? `Looking for the skyline… This photo's GPS is only good to ±${fmtDist(S.photoAcc)}: Menu > View sets the spot on a map.`
          : 'Looking for the skyline…');
    } catch (e) { status(e.message, 'bad'); }
    S.building = false;
    fetchNear(lat, lon);
  }, 30);
}

// ------------------------------------------------ 1 m terrain near the viewer

const near10 = (lon, lat) => { const t = S.pack.terrain, z = t.fine.sample(lon, lat); return z === z ? z : t.coarse.sample(lon, lat); };
const nearWanted = (lat, lon) => S.opts.near && in3dep(lat, lon);
// out to where a meter shrinks to a screen pixel with this lens and zoom
const nearR = () => nearRadius(S.cam.fn, S.view.fw || 1200);

/** Put the 1 m terrain in hand around a spot under the map, or take it away. */
function attachNear(lat, lon) {
  const t = S.pack.terrain;
  t.near = null; S.near = null;
  if (nearWanted(lat, lon)) {
    const r = nearR(), ng = nearGrid(lat, lon, r, near10);
    if (ng) { t.near = ng.grid; S.near = { r, cover: Math.round(ng.cover * 100) / 100, cols: ng.grid.cols, rows: ng.grid.rows }; }
  }
  $('attrib').textContent = S.pack.meta.attribution + (S.near ? ` ${NEAR_ATTRIBUTION}` : '');
}

/** Fetch the 1 m tiles a spot needs in the background (from the device or the network), then rebuild the view on them. */
async function fetchNear(lat, lon) {
  if (!S.pack || !nearWanted(lat, lon)) return;
  const list = tilesFor(lat, lon, nearR());
  if (haveTiles(list)) {
    // in hand but not in use (the lens widened the radius, say): rebuild once
    if (S.near?.cover < 0.99 || !S.near || S.near.r < nearR()) { if (S.nearTried !== list.join()) { S.nearTried = list.join(); rebuildForNear(lat, lon); } }
    return;
  }
  const job = list.join();
  if (S.nearJob === job) return;
  S.nearJob = job;
  let got = 0;
  try { got = await ensureTiles(list, { net: navigator.onLine !== false }); } catch { /* the 10 m map will do */ }
  if (S.nearJob === job) S.nearJob = null;
  if (got) rebuildForNear(lat, lon);
}
function rebuildForNear(lat, lon) {
  const o = S.origin;
  // the view moved on: its own build asks for what it needs
  if (!o || Math.abs(o.lat - lat) > 1e-7 || Math.abs(o.lon - lon) > 1e-7) return;
  if (S.building) { setTimeout(() => rebuildForNear(lat, lon), 400); return; }
  if (!S.afterBuild) S.afterBuild = () => { if (S.near) status(`1 m terrain in use within ${S.near.r} m.`, 'ok'); };
  setViewpoint(lat, lon);
}

/** The Maps pane's line about saved 1 m terrain. */
async function nearInfo() {
  const p = await pinned('here').catch(() => ({ tiles: 0 }));
  const areas = S.catalog?.filter(a => a.near).length || 0;
  $('nearInfo').textContent = (p.tiles ? `Saved 1 m terrain: ${p.tiles} tiles, about ${(p.bytes / 1e6).toFixed(0)} MB. ` : '')
    + (areas ? `${areas} map area${areas > 1 ? 's' : ''} carry 1 m for their middle. ` : '')
    + `"Save 1 m here" keeps ${SAVE_KM} × ${SAVE_KM} km around the current spot on the phone for use offline. Seen once, nearby 1 m stays on the phone for a while anyway.`;
  $('nearDel').disabled = !p.tiles;
}
async function saveNearHere() {
  const b = $('nearSave'), o = S.origin;
  if (!o) { $('nearInfo').textContent = 'No spot yet: wait for the view to load.'; return; }
  if (!in3dep(o.lat, o.lon)) { $('nearInfo').textContent = 'There is no 1 m terrain here: USGS lidar covers the US only.'; return; }
  const box = nearBox(o.lat, o.lon, SAVE_KM), mb = tilesInBox(box).length * TILE_BYTES / 1e6;
  // two taps: the first says what it costs
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1'; b.textContent = `Download ~${mb.toFixed(0)} MB?`;
    setTimeout(() => { if (b.dataset.armed === '1') { b.dataset.armed = ''; b.textContent = 'Save 1 m here'; } }, 4000);
    return;
  }
  b.dataset.armed = 'busy'; b.disabled = true;
  try {
    await saveBox(box, 'here', (f, bytes) => { b.textContent = `${Math.round(f * 100)}%`; $('nearInfo').textContent = `Saving 1 m terrain… ${(bytes / 1e6).toFixed(0)} MB`; });
    await nearInfo();
  } catch (e) { $('nearInfo').textContent = `Could not save the 1 m terrain: ${e.message || e}`; }
  b.dataset.armed = ''; b.disabled = false; b.textContent = 'Save 1 m here';
}

// ------------------------------------------------------------------- modes

// The lens is a property of the phone, not of the moment: once the solver has
// found the focal length and distortion for a given video format, keep them
// for next time. Stored per frame size, which also separates portrait from
// landscape.
// The stored figure is for the camera's zoom at 1; the live zoom multiplies it.
const lensKey = (w, h) => `ridgeline.lens.${S.camera.key}.${w}x${h}`;
const hwZoom = () => (S.mode === 'live' && S.camera.zoom ? S.camera.zoomValue : 1);
function recallLens(w, h) {
  // first guess: a main camera's field of view along the long side of the
  // frame, scaled by what the camera's name says about its lens
  S.cam.fn = Camera.hfovToFn(DEFAULT_HFOV) * Math.max(w, h) / w * S.camera.mult * hwZoom(); S.cam.k1 = 0; S.lensKnown = false;
  try {
    const v = JSON.parse(localStorage.getItem(lensKey(w, h)));
    if (v && v.fn > 0.1 && v.fn < 30 && Math.abs(v.k1) < 0.3) { S.cam.fn = v.fn * hwZoom(); S.cam.k1 = v.k1; S.lensKnown = true; }
  } catch { /* private window, or nothing stored: the guess stands */ }
  clampFn(); syncFov();
}
function rememberLens() {
  if (S.mode !== 'live') return;
  const [w, h] = sourceSize();
  try { localStorage.setItem(lensKey(w, h), JSON.stringify({ fn: S.cam.fn / hwZoom(), k1: S.cam.k1 })); } catch { /* not kept */ }
  S.lensKnown = true;
}
function clampFn() {
  S.cam.fn = Math.min(Camera.hfovToFn(FOV_MIN), Math.max(Camera.hfovToFn(FOV_MAX), S.cam.fn));
}

// ---------------------------------------------------- live camera: lens, zoom

// Zoom is shown the way the phone's camera app shows it: 1x is the main
// camera. S.camera.mult converts the camera's own zoom scale to that.
const zoomShown = () => S.camera.mult * (S.camera.zoom ? S.camera.zoomValue : S.softZoom);
function zoomLimits() {
  const z = S.camera.zoom, m = S.camera.mult;
  return z ? [m * z.min, m * z.max] : [m, m * SOFT_ZOOM_MAX];
}
function setZoom(shown) {
  if (S.mode !== 'live') return;
  const [lo, hi] = zoomLimits(), z = S.camera.zoom;
  const v = Math.min(hi, Math.max(lo, shown)) / S.camera.mult;
  try { localStorage.setItem('ridgeline.zoom', String(Math.min(hi, Math.max(lo, shown)))); } catch { /* not kept */ }
  if (z) {
    // The camera crops (or changes lens); the overlay's focal length follows.
    S.cam.fn *= v / S.camera.zoomValue; S.camera.zoomValue = v; z.set(v);
    clampFn(); syncFov();
    S.holdUntil = Math.max(S.holdUntil, performance.now() + 700);   // let the picture catch up before solving
  } else S.softZoom = v;          // no camera zoom: enlarge picture and overlay together
  S.settled = 0;
  syncZoom();
}
function syncZoom() {
  const el = $('zoom'), live = S.mode === 'live';
  el.hidden = !live;
  if (!live) return;
  const [lo, hi] = zoomLimits(), now = zoomShown();
  const steps = zoomSteps(lo, hi), key = steps.join();
  if (el.dataset.steps !== key) {
    el.dataset.steps = key;
    el.replaceChildren(...steps.map(z => {
      const b = document.createElement('button');
      b.dataset.z = z; b.onclick = () => setZoom(z);
      return b;
    }));
  }
  // The step at or below the current zoom carries the readout, as on the phone's own camera.
  let cur = 0;
  steps.forEach((z, i) => { if (z <= now * 1.03) cur = i; });
  [...el.children].forEach((b, i) => {
    const on = i === cur, z = on ? now : steps[i];
    b.setAttribute('aria-pressed', on);
    b.textContent = `${z < 1 ? z.toFixed(1).replace(/^0/, '') : z.toFixed(Math.abs(z - Math.round(z)) < 0.05 ? 0 : 1)}${on ? '×' : ''}`;
    b.setAttribute('aria-label', `Zoom ${z.toFixed(1)} times`);
  });
}

/** Open a back camera and read what it can do. The given one; else, on a cold start or after 15
 *  minutes away, the widest lens at its widest; else the lens and zoom used last. */
let wideNext = true;
const WIDE_AFTER_MS = 15 * 60e3;
async function openCamera(deviceId) {
  stream?.getTracks().forEach(t => t.stop());
  stream = await startCamera(video, deviceId);
  let track = stream.getVideoTracks()[0];
  const cams = await listCameras();
  const wide = !deviceId && wideNext;
  if (!deviceId) {
    // Names are readable only now.
    let want = null;
    if (wide) {
      // the camera with the widest view; of equals, one that spans several lenses (it can zoom in)
      const rank = c => describeCamera(c.label).mult - (/triple|dual wide/i.test(c.label) ? 0.01 : 0);
      want = cams.slice().sort((a, b) => rank(a) - rank(b))[0];
    } else {
      let label = null;
      try { label = localStorage.getItem('ridgeline.camera'); } catch { /* no memory */ }
      want = label && cams.find(c => c.label === label);
    }
    if (want && want.deviceId !== track.getSettings().deviceId) {
      try {
        stream.getTracks().forEach(t => t.stop());
        stream = await startCamera(video, want.deviceId);
      } catch { stream = await startCamera(video); }
      track = stream.getVideoTracks()[0];
    }
  }
  wideNext = false;
  const id = track.getSettings().deviceId, idx = Math.max(0, cams.findIndex(c => c.deviceId === id));
  const label = cams[idx]?.label || track.label || '';
  const d = describeCamera(label, idx), zoom = cameraZoom(stream);
  S.camera = { key: (label || 'default').replace(/[^\w]+/g, '_'), label, mult: d.mult, zoom, zoomValue: zoom ? zoom.value : 1 };
  S.softZoom = 1; S.lensFor = null;
  if (zoom) {
    // widest: the camera's least zoom; else the zoom used last (as shown, 0.5x, 1x, 2x...)
    let shown = null;
    if (!wide && !deviceId) { try { shown = +localStorage.getItem('ridgeline.zoom') || null; } catch { /* none */ } }
    const v = wide ? zoom.min : shown ? Math.min(zoom.max, Math.max(zoom.min, shown / d.mult)) : zoom.value;
    if (Math.abs(v - zoom.value) > 0.01) { S.camera.zoomValue = v; zoom.set(v); }
  }
  // what is on screen now is "the view used last"
  try { localStorage.setItem('ridgeline.camera', label); localStorage.setItem('ridgeline.zoom', String(S.camera.zoomValue * d.mult)); } catch { /* not kept */ }
  const sel = $('lens');
  sel.replaceChildren(...cams.map((c, i) => {
    const o = document.createElement('option');
    o.value = c.deviceId; o.textContent = describeCamera(c.label, i).name; o.selected = c.deviceId === id;
    return o;
  }));
  $('lensRow').hidden = cams.length < 2;
}

function resetAlignment() {
  S.yawCorr = 0; S.camCorr = IDENT; S.locked = false; S.misses = 0; S.lastSolve = 0; S.lastSol = null; S.settled = 0;
  if (S.mode !== 'photo') { S.cam.fn = Camera.hfovToFn(DEFAULT_HFOV); S.cam.k1 = 0; S.lensKnown = false; S.photoZooms = null; }
  S.lensFor = null;            // live view: pick the lens up again for the current frame size
  S.demo.base = 0; S.demo.zoom = 1; S.demo.dirty = true;       // demo photo: the window starts over too
  syncFov();
}

function stopLive() {
  orient.stop(); stopGps?.(); stopGps = null;
  liftRide?.end(); S.ride = null; syncRide(); stand.stop();
  baro.stop(); syncBaro();
  stream?.getTracks().forEach(t => t.stop()); stream = null;
}

async function setMode(mode) {
  if (mode !== 'live') stopLive();
  setFix(false);
  S.mode = mode;
  $('statMode').textContent = { live: 'Camera', demo: 'Demo', photo: 'Photo' }[mode];
  for (const b of $('modes').children) b.setAttribute('aria-pressed', b.dataset.mode === mode);
  $('spotRow').hidden = mode === 'live';
  $('photoPosRow').hidden = mode !== 'photo';
  $('getHere').hidden = true;
  if (mode !== 'demo') $('credit').hidden = true;   // the demo photo's credit
  if (mode !== 'live') { $('lensRow').hidden = true; S.softZoom = 1; }
  resetAlignment(); syncZoom();
  if (mode === 'demo') {
    S.source = simCanvas;
    useSpot();
  } else if (mode === 'live') {
    S.source = video; S.pano = S.scene = S.model = null; S.origin = null;
    status('Waiting for GPS…');
    stopGps = watchPosition(onFix, msg => status(msg, 'bad'));
    baro.start().then(syncBaro);
  }
}

function useSpot() {
  const s = S.spots[+$('spot').value] || S.spots[0];
  if (!s) return;
  if (S.mode === 'demo') {
    S.demo.yaw = s.yaw; S.demo.pitch = s.pitch; S.demo.autoPitch = !s.photo; S.demo.zoom = 1;
    S.demo.photo = null; S.source = simCanvas;
    $('credit').hidden = true;
    resetAlignment();
    if (s.photo) {
      const want = s;
      (async () => {
        photoPano = photoPano || new PhotoPano();
        await photoPano.load(s.photo);
        if (S.mode !== 'demo' || (S.spots[+$('spot').value] || S.spots[0]) !== want) return;   // moved on while it loaded
        S.demo.photo = s.photo; S.source = photoPano.canvas; S.demo.dirty = true;
        $('credit').textContent = s.photo.credit; $('credit').hidden = false;
      })().catch(e => status(`Could not load the demo photo: ${e.message}`, 'bad'));
    }
  }
  setViewpoint(s.pos[0], s.pos[1]);
}

function onFix(fix) {
  S.gps = fix;
  if (S.mode === 'live' && liftRide) {
    const was = S.ride?.lift.index, rel = baro.rel();
    const anchor = S.ride?.anchor;
    S.ride = liftRide.update({ ...fix, climb: baro.climb() });
    if (S.ride) {
      // height: the cable model where the ride was noticed, then the barometer from there
      S.ride.anchor = S.ride.lift.index === was && anchor ? anchor : { z: S.ride.cableZ, rel };
      const a = S.ride.anchor;
      const zb = rel != null && a.rel != null ? a.z + rel - a.rel : NaN;
      S.ride.z = Math.abs(zb - S.ride.cableZ) <= 50 ? zb : S.ride.cableZ;
    } else {
      const z = S.pack.terrain.elev(fix.lon, fix.lat);
      if (z === z && (fix.acc || 99) < 30) baro.note(z + 1.5);   // on the snow: a known height for the weather trend
    }
    syncRide(); syncBaro();
    // getting on or off moves the eye between the snow and the chair
    if (S.ride?.lift.index !== was && S.origin && !S.building && !S.switching) {
      if (S.ride) followRide(performance.now(), true);
      else setViewpoint(fix.lat, fix.lon);
    }
  }
  if (S.route && S.mode === 'live' && S.net) updateRoute(fix);
  if (S.mode !== 'live' || S.building || S.switching) return;
  if (!S.pack.terrain.fine.contains(fix.lon, fix.lat) && areaAt(S.catalog, fix.lat, fix.lon)) {
    // walked (or drove) into another area: fetch its map, then carry on
    areaFor(fix.lat, fix.lon).then(() => onFix(fix)).catch(e => status(`Could not load that map: ${e.message}`, 'bad'));
    return;
  }
  const o = S.origin;
  if (!o) { setViewpoint(fix.lat, fix.lon); return; }
  if (S.ride) return;      // on a lift the frame loop carries the view along the line (followRide)
  // a good fix, once it has stayed put a moment, 4 m or more from where the view is drawn from
  stand.fix(fix);
  aimFromFix(fix);
}

/** Lifts are close enough that every fix moves them: aim them from it (cheap), and drop the ones nearer than GPS can place. */
// On a lift the position comes from the ride's tracking along the line (liftride.js), not the
// latest fix: GPS jitter sideways is gone, along the line it is smoothed, and between fixes
// the rider is carried on at the lift's speed. The view is rebuilt every RIDE_STEP_M, for where
// the rider will be once the build is done.
const RIDE_STEP_M = 20;
let rideAimT = 0;
/** Where the rider is at t (ms, performance clock): on the line, at the barometer's height where there is one. */
function rideSpot(t) {
  const q = liftRide?.at(t / 1000);
  if (!q || !S.ride) return null;
  const a = S.ride.anchor, rel = baro.rel(), ahead = Math.max(0, (t - performance.now()) / 1000);
  const zb = rel != null && a?.rel != null ? a.z + rel - a.rel + (baro.climb() || 0) * ahead : NaN;
  // the barometer, unless it has wandered off the cable model by more than a sag and a tower could
  q.z = Math.abs(zb - q.cableZ) <= 50 ? zb : q.cableZ;
  return q;
}
function followRide(now, force = false) {
  if (S.building || S.switching || !S.scene) return;
  const q = rideSpot(now);
  if (!q) return;
  if (force || metersApart(q, S.origin) > RIDE_STEP_M) {
    const lead = Math.min(3000, Math.max(300, S.buildMs || 500));
    const ql = rideSpot(now + lead);
    S.rideAt = ql; setViewpoint(ql.lat, ql.lon);
    return;
  }
  if (now - rideAimT < 250) return;
  rideAimT = now; S.rideAt = q;
  aimLifts(S.scene, q.lat, q.lon, q.z, 0);
}

function aimFromFix(fix) {
  if (!S.scene || !(fix.lat === fix.lat)) return;
  const z = S.pack.terrain.elev(fix.lon, fix.lat);
  if (!(z === z)) return;
  aimLifts(S.scene, fix.lat, fix.lon, S.ride ? Math.max(z + 1.7, S.ride.z) : z + (S.chair ? 9 : 1.7), fix.acc || 0);
}

async function loadPhoto(file) {
  const buf = await file.arrayBuffer();
  const exif = parseExif(buf);
  S.photoFile = file;
  // the photo's own fix, wherever it is (S.photoFix below only when a map covers it)
  S.photoGps = exif?.lat != null && exif?.lon != null ? { lat: exif.lat, lon: exif.lon, acc: exif.hError > 0 ? exif.hError : PHOTO_ACC_UNKNOWN } : null;
  if (exif?.lat != null) await areaFor(exif.lat, exif.lon).catch(() => false);
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
  const sc = Math.min(1, 1600 / bmp.width);
  photoCanvas.width = Math.round(bmp.width * sc); photoCanvas.height = Math.round(bmp.height * sc);
  photoCanvas.getContext('2d').drawImage(bmp, 0, 0, photoCanvas.width, photoCanvas.height);
  await setMode('photo');
  S.source = photoCanvas;
  const spot = S.spots[+$('spot').value] || S.spots[0];
  const inMap = exif?.lat != null && exif?.lon != null && S.pack.terrain.fine.contains(exif.lon, exif.lat);
  // The photo's own fix and how far off it may be (iPhones record that; 0 or
  // missing means unknown, so assume a typical phone fix).
  S.photoFix = inMap ? { lat: exif.lat, lon: exif.lon, acc: exif.hError > 0 ? exif.hError : null } : null;
  let pos = spot.pos, yaw = spot.yaw, note = 'No GPS in this photo: tap where it was taken.';
  S.photoAcc = 0; S.photoUp = 0; S.anchors = []; setFix(false);
  if (inMap) {
    pos = [exif.lat, exif.lon]; S.photoAcc = S.photoFix.acc ?? PHOTO_ACC_UNKNOWN;
    note = S.photoFix.acc != null ? `Photo location read from EXIF (±${fmtDist(S.photoFix.acc)}).` : 'Photo location read from EXIF.';
    if (S.photoAcc > PHOTO_ACC_POOR) note += ' That is rough: set the spot on the map under Menu > View.';
    yaw = exif.direction != null ? exif.direction + (exif.directionRef === 'M' ? orient.declination : 0) : 0;
  }
  // Focal length, digital zoom and any crop, from EXIF; the solver refines it.
  const lens = photoLens(exif, photoCanvas.width, photoCanvas.height);
  S.cam.fn = lens.known ? lens.fn : Camera.hfovToFn(DEFAULT_HFOV) * Math.max(photoCanvas.width, photoCanvas.height) / photoCanvas.width;
  S.cam.k1 = 0; S.lensKnown = lens.known; S.photoZooms = lens.zooms;
  clampFn();
  S.photoLensNote = lens.known ? ` Lens: ${lens.why}.` : ' Lens unknown: trying wide, main and telephoto.';
  note += S.photoLensNote;
  S.photoHasCompass = exif?.direction != null && inMap;
  S.sensorR = rotFromYPR(yaw, 0, 0);
  syncFov();
  S.photoNote = note;
  photoPosText(inMap ? 'GPS' : 'spot');
  // Taken where there is no map yet: offer one, then read the photo again.
  if (exif?.lat != null && !inMap) {
    offerPhotoArea(exif.lat, exif.lon, () => { if (S.photoFile === file && S.mode === 'photo') loadPhoto(file); });
    return;
  }
  setViewpoint(pos[0], pos[1]);
  // No position at all: a spot from the list is surely wrong, so ask straight away.
  if (exif?.lat == null) pickPhotoSpot({ lat: pos[0], lon: pos[1] });
}

function photoPosText(how) {
  const f = S.photoFix;
  $('photoPosVal').textContent = how === 'fixed' ? 'spot moved to fit pinned lines' : how === 'map' ? 'spot set on the map'
    : how === 'GPS' ? `GPS${f?.acc != null ? ` ±${fmtDist(f.acc)}` : ''}` : 'no GPS: list spot';
}

// ------------------------------------------- photo: fix a line, move the spot

/** Eye height above the ground: a chair rider sits higher; a photo may have been taken from above the ground. */
const eyeHeight = (lat, lon) => {
  if (S.mode === 'live' && S.ride && S.rideAt) {
    const z = S.pack.terrain.elev(lon, lat);
    if (z === z) return Math.max(1.7, S.rideAt.z - z);
  }
  return (S.chair ? 9 : 1.7) + (S.mode === 'photo' ? S.photoUp || 0 : 0);
};

function setFix(on) {
  S.fixing = !!on && S.mode === 'photo';
  S.grab = null;
  const b = $('fixBtn');
  b.setAttribute('aria-pressed', S.fixing);
  b.textContent = S.fixing ? 'Done' : 'Fix a line';
  $('fixUndo').hidden = !S.fixing || !S.anchors?.length;
  if (S.fixing) status('Drag a lift or run line onto where it really is in the photo. Two lines at different distances work best.');
}

/** The lift or run point drawn nearest to (x, y), device pixels on the overlay. */
function grabAt(x, y) {
  const v = S.view, ox = (v.fw - v.sw) / 2, oy = (v.fh - v.sh) / 2, o = [0, 0];
  let best = null, bd = 28 * v.dpr;
  const near = (f, dirs, vis) => {
    for (let i = 0; i < vis.length; i++) {
      if (!vis[i] || !S.cam.project(dirs[i * 3], dirs[i * 3 + 1], dirs[i * 3 + 2], v.fw, v.fh, o)) continue;
      const d = Math.hypot(o[0] - ox - x, o[1] - oy - y);
      if (d < bd) { bd = d; best = { lat: f.pts[i][0], lon: f.pts[i][1], z: f.z[i], name: f.name || (f.kind === 'lift' ? 'lift' : 'run') }; }
    }
  };
  if (S.opts.lifts) for (const l of S.scene.lifts) near(l.f, l.dirs, l.ok);
  for (const r of S.scene.runs) near(r.f, r.dirs, r.vis);
  return best;
}

/** Where a world point lands on the overlay now, device pixels, or null. */
function onScreen(p) {
  const v = S.view, look = panoLook(S.pano, p.lat, p.lon, p.z, {}), c = 1 / Math.hypot(1, look.t), o = [0, 0];
  if (!S.cam.project(Math.sin(look.az) * c, Math.cos(look.az) * c, look.t * c, v.fw, v.fh, o)) return null;
  return [o[0] - (v.fw - v.sw) / 2, o[1] - (v.fh - v.sh) / 2];
}

/** The pinned lines: where each is drawn now, a ring where it belongs, a band between. */
function drawAnchors() {
  const v = S.view, s = v.dpr, ox = (v.fw - v.sw) / 2, oy = (v.fh - v.sh) / 2;
  const pair = (from, to, live) => {
    octx.strokeStyle = 'rgba(8,16,22,0.6)'; octx.lineWidth = 4 * s;
    octx.beginPath(); octx.moveTo(...from); octx.lineTo(...to); octx.stroke();
    octx.strokeStyle = live ? '#3fb6ff' : '#ffd84a'; octx.lineWidth = 2 * s;
    octx.beginPath(); octx.moveTo(...from); octx.lineTo(...to); octx.stroke();
    octx.fillStyle = octx.strokeStyle; octx.beginPath(); octx.arc(from[0], from[1], 3.5 * s, 0, Math.PI * 2); octx.fill();
    octx.strokeStyle = '#fff'; octx.lineWidth = 2.2 * s; octx.beginPath(); octx.arc(to[0], to[1], 8 * s, 0, Math.PI * 2); octx.stroke();
  };
  for (const a of S.anchors) { const at = onScreen(a); if (at) pair(at, [a.u * v.fw - ox, a.v * v.fh - oy], false); }
  if (S.grab) { const at = onScreen(S.grab); if (at) pair(at, [S.grab.x, S.grab.y], true); }
}

/** Search spots (and heights) nearby for one that puts every pinned line where it belongs. */
function runRelocate() {
  if (!S.pano || !S.anchors.length) return;
  const v = S.view;
  const r = relocate(S.pano, S.cam, v.fh / v.fw, S.anchors, S.pack.terrain, S.chair ? 9 : 1.7, { radius: RELOCATE_RADIUS, lift: RELOCATE_LIFT });
  if (!r) { status('Could not search around this spot.', 'bad'); return; }
  S.photoUp = r.up;
  // the rotation that keeps the skyline in place from the new spot; hold it there
  S.yawCorr = 0; S.camCorr = orthonormalize(matMul(r.R, matT(S.sensorR)));
  S.locked = true; S.settled = 3; S.holdUntil = 0;
  const px = Math.round(r.after * v.fw / v.dpr);
  const msg = `Moved the spot ${fmtDist(r.moved)}${r.up >= 3 ? `, ${fmtHeight(r.up)} above the ground (taken from a lift?)` : ''}. `
    + `${S.anchors.length > 1 ? 'Pinned lines are' : 'The pinned line is'} ${px <= 2 ? 'on target' : `within ${px} px`}.`;
  S.photoNote = msg;
  photoPosText('fixed');
  S.afterBuild = () => status(msg, 'ok');
  setViewpoint(r.lat, r.lon);
}

/** Say where the photo was taken by tapping a map. The compass tag goes with a bad fix, so search every heading. */
async function pickPhotoSpot(start) {
  if (S.mode !== 'photo' || !S.pack) return;
  drawer.close();
  const o = start?.lat != null ? start : S.photoGps && !S.photoFix ? S.photoGps : S.origin;
  if (!o) return;
  $('pickHint').textContent = 'Tap where the photo was taken. Drag to move, pinch to zoom, twist to turn.'
    + (S.photoGps ? ' The yellow circle is where the photo\'s own GPS put it.' : '');
  // Once the skyline has been matched, show the view it found: every spot along
  // its center line sees the far ridges the same way, so that is where to slide.
  const view = S.locked && S.origin ? { lat: S.origin.lat, lon: S.origin.lon, yaw: yprFromRot(S.cam.R).yaw, hfov: S.cam.hfov } : null;
  if (view) $('pickHint').textContent += ' The white wedge is the view matched to the skyline: spots along its dashed line keep the ridges lined up, and a tap near the line lands on it.';
  $('pickHint').textContent += ' Anywhere works: outside your maps, it offers to download the area.';
  let place = null;   // the last place searched for, to name a new map after
  const got = await pickOnMap($('picker'), S.pack.terrain.fine, S.prep, o, S.photoGps, view,
    covered, async q => (place = await geocode(q)));
  if (!got || got === 'photo' || S.mode !== 'photo') return;   // 'photo': the library is open for another one
  if (!S.pack.terrain.fine.contains(got.lon, got.lat)) {
    const file = S.photoFile, again = () => { if (S.photoFile === file && S.mode === 'photo') usePhotoSpot(got); };
    if (!areaAt(S.catalog, got.lat, got.lon)) {
      const near = place && Math.hypot(place.lat - got.lat, (place.lon - got.lon) * Math.cos(got.lat * D2R)) < 0.05;
      offerPhotoArea(got.lat, got.lon, again, near ? place.name : null);
      return;
    }
    try { await areaFor(got.lat, got.lon); } catch (e) { status(`Could not load that map: ${e.message}`, 'bad'); return; }
  }
  usePhotoSpot(got);
}

/** Look from a spot picked on the map. */
function usePhotoSpot(got) {
  S.photoFix = S.photoFix && S.pack.terrain.fine.contains(S.photoFix.lon, S.photoFix.lat) ? S.photoFix : null;
  S.photoAcc = got.acc; S.photoUp = 0;
  S.photoHasCompass = false;
  resetAlignment();
  S.photoNote = `Spot set on the map (±${fmtDist(got.acc)}); searching every direction for the skyline.${S.photoLensNote || ''}`;
  photoPosText('map');
  setViewpoint(got.lat, got.lon);
}

// ------------------------------------------------------------ spots and routes

const mk = (tag, cls = '', text = '') => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
const placeView = () => S.places.map(p => ({ ...p, emoji: ICONS[p.icon]?.emoji || '📍' }));
const slopeAt = (lon, lat) => { const c = S.pack.terrain.fine.cell(lon, lat); return c < 0 ? NaN : S.slope[c]; };
const network = () => (S.net ||= buildNetwork(S.prep, S.pack.terrain, slopeAt));
/** Where you are: the GPS fix in camera mode, else the spot you are looking from. */
const hereNow = () => (S.mode === 'live' && S.gps ? { lat: S.gps.lat, lon: S.gps.lon } : S.origin);
const fmtM = fmtDist;
const fmtT = t => (t < 90 ? '1 min' : t < 3600 ? `${Math.round(t / 60)} min` : `${Math.floor(t / 3600)} h ${Math.round((t % 3600) / 60)} min`);
const flatM = (a, b) => Math.hypot((b.lat - a.lat) * 110540, (b.lon - a.lon) * 111320 * Math.cos(a.lat * D2R));
const placeMsg = t => { $('placeMsg').textContent = t; };

/** Spots and the route in the 3D view, after either changes. */
function refreshScene() {
  if (!S.scene || !S.pano) return;
  scenePlaces(S.scene, S.pano, placeView(), (lon, lat) => S.pack.terrain.elev(lon, lat));
  sceneRoute(S.scene, S.pano, S.route?.r.pts || null);
}
function storePlaces() {
  if (!savePlaces(S.places)) placeMsg('Could not save spots on this phone.');
  listPlaces(); refreshScene();
}

function listPlaces() {
  const box = $('places'), here = hereNow();
  if (!S.places.length) { box.replaceChildren(mk('p', 'legend', 'No spots yet. Save where you parked, or where to meet.')); return; }
  box.replaceChildren(...S.places.map(p => {
    const row = mk('div', 'place'), txt = mk('div', 'name'), acts = mk('div', 'acts');
    const ico = mk('span', 'ico', ICONS[p.icon]?.emoji || '📍');
    let sub = '';
    if (here) {
      const d = flatM(here, p), z0 = S.pack.terrain.elev(here.lon, here.lat), z1 = S.pack.terrain.elev(p.lon, p.lat), dz = z1 - z0;
      sub = fmtM(d) + (dz === dz && Math.abs(dz) >= 10 ? ` · ${dz > 0 ? '↑' : '↓'}${fmtHeight(Math.abs(dz))}` : '');
    }
    txt.append(mk('b', '', p.name), mk('small', '', sub || `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`));
    const arrow = mk('i', 'ic arrow'); arrow.dataset.icon = 'toward'; arrow.dataset.id = p.id; arrow.setAttribute('aria-hidden', 'true');
    const go = mk('button', 'btn go', 'Route'), share = mk('button', 'btn', 'Share'), edit = mk('button', 'btn', 'Edit');
    go.onclick = () => startRoute({ kind: 'place', lat: p.lat, lon: p.lon, name: p.name, id: p.id });
    share.onclick = () => sharePlace(p);
    edit.onclick = () => openPlaceForm(p, p);
    acts.append(go, share, edit);
    row.append(ico, txt, arrow, acts);
    return row;
  }));
  syncArrows();
}
/** Point each spot's arrow at it, relative to where the view faces. */
function syncArrows() {
  const here = hereNow();
  if (!here || $('places').closest('.pane').hidden) return;
  const hd = yprFromRot(S.cam.R).yaw;
  for (const a of $('places').querySelectorAll('.arrow')) {
    const p = S.places.find(q => q.id === a.dataset.id);
    if (!p) continue;
    const b = Math.atan2((p.lon - here.lon) * Math.cos(here.lat * D2R), p.lat - here.lat) / D2R;
    a.style.transform = `rotate(${(b - hd).toFixed(1)}deg)`;
  }
}

let editing = null;
function openPlaceForm(pos, existing = null) {
  editing = { lat: pos.lat, lon: pos.lon, id: existing?.id || null, icon: existing?.icon || pos.icon || 'car' };
  $('placeName').value = existing?.name || '';
  $('placeName').placeholder = `e.g. ${ICONS[editing.icon].name}`;
  const seg = $('placeIcon');
  seg.replaceChildren(...Object.entries(ICONS).map(([k, v]) => {
    const b = mk('button', '', `${v.emoji} ${v.name}`);
    b.dataset.icon = k; b.setAttribute('aria-pressed', k === editing.icon);
    b.onclick = () => { editing.icon = k; for (const o of seg.children) o.setAttribute('aria-pressed', o === b); $('placeName').placeholder = `e.g. ${v.name}`; };
    return b;
  }));
  $('placeDel').hidden = !existing; $('placeDel').textContent = 'Delete this spot'; $('placeDel').dataset.armed = '';
  $('placeForm').hidden = false;
  drawer.open(); showTab('go');
  $('placeForm').scrollIntoView({ block: 'nearest' });
}
function closePlaceForm() { editing = null; $('placeForm').hidden = true; }
function savePlaceForm() {
  if (!editing) return;
  const name = $('placeName').value.trim() || ICONS[editing.icon].name;
  const old = editing.id && S.places.find(p => p.id === editing.id);
  if (old) { old.name = name; old.icon = editing.icon; } else S.places.push(newPlace(editing.lat, editing.lon, name, editing.icon));
  closePlaceForm(); storePlaces();
  placeMsg(old ? 'Spot updated.' : `Saved "${name}".`);
}
function saveHere() {
  if (S.mode === 'live') {
    if (S.gps) { openPlaceForm(S.gps); return; }
    placeMsg('Finding your position…');
    navigator.geolocation.getCurrentPosition(p => { placeMsg(''); openPlaceForm({ lat: p.coords.latitude, lon: p.coords.longitude }); },
      () => placeMsg('Could not get your position. Use Map… to place the spot.'), { enableHighAccuracy: true, timeout: 15000 });
    return;
  }
  if (!S.origin) { placeMsg('Choose a viewpoint first, or use Map….'); return; }
  openPlaceForm(S.origin);
  placeMsg('Outside camera mode this saves the viewpoint you are looking from.');
}
async function placesMap() {
  if (!S.pack) return;
  const o = hereNow() || { lat: (S.pack.terrain.fine.north + S.pack.terrain.fine.south) / 2, lon: (S.pack.terrain.fine.west + S.pack.terrain.fine.east) / 2 };
  drawer.close();
  $('pickHint').textContent = 'Your spots' + (S.route ? ' and route' : '') + '. To add a spot, tap or long-press where it is, then Save. Drag to move, pinch to zoom.';
  const got = await pickOnMap($('picker'), S.pack.terrain.fine, S.prep, o, S.mode === 'live' && S.gps ? S.gps : null, null, null, geocode,
    { places: placeView(), route: S.route?.r.pts || null, okText: 'Save spot here', photo: false, long: true });
  if (got && got !== 'photo') openPlaceForm({ ...got, icon: 'pin' });
  else { drawer.open(); showTab('go'); }
}
async function sharePlace(p) {
  const l = shareLinks(p), text = `${ICONS[p.icon]?.emoji || ''} ${p.name}\nOpen in Ridgeline: ${l.app}\nOn a map: ${l.map}`;
  if (navigator.share) {
    try { await navigator.share({ title: p.name, text }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(text); placeMsg('Link copied: paste it into a message.'); } catch { prompt('Copy this link:', l.app); }
}
function addShared(g, via = '') {
  if (S.places.some(p => Math.abs(p.lat - g.lat) < 1e-5 && Math.abs(p.lon - g.lon) < 1e-5)) { status(`"${g.name}" is already in your spots.`); return; }
  S.places.push(newPlace(g.lat, g.lon, g.name, g.icon));
  storePlaces();
  status(`Added the shared spot "${g.name}"${via}. Menu > Go lists it.`, 'ok');
}
async function pasteShared() {
  let t = '';
  try { t = await navigator.clipboard.readText(); } catch { /* ask below */ }
  let g = parseShare(t);
  if (!g) { t = prompt('Paste the spot link someone sent you:') || ''; g = parseShare(t); }
  if (!g) { if (t) placeMsg('That is not a Ridgeline spot link.'); return; }
  addShared(g);
}

// -- route options: hardest runs allowed, and lifts and runs to stay off (per map area)
const avoidKey = id => `ridgeline.avoid.${id}`;
function loadAvoid(id) { try { const v = JSON.parse(localStorage.getItem(avoidKey(id)) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
function storeAvoid() { try { localStorage.setItem(avoidKey(S.area.id), JSON.stringify(S.avoid)); } catch { /* not kept */ } }
/** Every mapped piece of each avoided lift or run. */
function avoidKeys() {
  const set = new Set();
  for (const a of S.avoid) for (const f of a.kind === 'lift' ? S.prep.lifts : S.prep.runs) if (f.name === a.name) set.add(featKey(a.kind, f.index));
  return set;
}
function listAvoid() {
  $('avoidList').replaceChildren(...S.avoid.map((a, i) => {
    const b = mk('button', 'btn', `✕ ${a.name}`);
    b.setAttribute('aria-label', `Stop avoiding ${a.name}`);
    b.onclick = () => { S.avoid.splice(i, 1); storeAvoid(); listAvoid(); replanIfRouting(); };
    return b;
  }));
}
/** Named runs (and lifts) matching some text, one entry per name. */
function findFeatures(q, withLifts) {
  q = q.trim().toLowerCase();
  if (q.length < 2) return [];
  const out = new Map();
  const add = (kind, f) => {
    if (!f.name || !f.name.toLowerCase().includes(q)) return;
    const k = `${kind}:${f.name}`;
    const e = out.get(k) || { kind, name: f.name, cls: f.cls || 0, indices: [] };
    e.indices.push(f.index); e.cls = Math.max(e.cls, f.cls || 0);
    out.set(k, e);
  };
  if (withLifts) for (const l of S.prep.lifts) add('lift', l);
  for (const r of S.prep.runs) if (!r.area) add('run', r);
  return [...out.values()].sort((a, b) => a.name.toLowerCase().indexOf(q) - b.name.toLowerCase().indexOf(q) || a.name.localeCompare(b.name)).slice(0, 8);
}
const hitLabel = (e, b) => { b.textContent = e.name; b.append(mk('small', '', ` ${e.kind === 'lift' ? 'lift' : CLS_WORD[e.cls]}`)); return b; };
function setMaxCls(c) {
  S.maxCls = c;
  for (const b of $('maxCls').children) b.setAttribute('aria-pressed', +b.dataset.c === c);
  try { localStorage.setItem('ridgeline.maxCls', c); } catch { /* not kept */ }
}
function replanIfRouting() { if (S.route) startRoute(S.route.target, true); }

// -- routing
const ROUTE_FAIL = {
  start: () => (S.mode === 'live' ? 'You are not near a mapped run or lift.' : 'This viewpoint is not near a mapped run or lift.'),
  end: t => (t.kind === 'run' ? `${t.name} is not joined to the mapped lifts and runs.` : `${t.name} is not near a mapped run or lift.`),
  'harder-end': t => `${t.name} is harder than your route setting (${CLS_WORD[S.maxCls]}); change it under Route options.`,
  none: () => 'No route found on the mapped runs and lifts.',
};
function startRoute(target, quiet = false) {
  // on a lift there is no getting off until the top: plan from there
  const from = S.ride ? { lat: S.ride.top[0], lon: S.ride.top[1] } : hereNow();
  if (!from || !S.pack) { placeMsg('Choose where you are first: camera mode with GPS, or a viewpoint.'); return false; }
  const r = planRoute(network(), from, target, { maxCls: S.maxCls, avoid: avoidKeys() });
  if (r.fail) {
    const why = r.fail === 'harder'
      ? (r.avoided ? `The only way to ${target.name} uses a lift or run you are staying off.` : `No route to ${target.name} on ${CLS_WORD[S.maxCls]} runs or easier; allowing ${CLS_WORD[r.need]} runs finds one.`)
      : ROUTE_FAIL[r.fail](target);
    placeMsg(why); status(why, 'bad');
    if (quiet && S.route) endRoute();
    return false;
  }
  S.route = { target, r, hint: 0, leg: -1, at: performance.now(), said: '' };
  syncRide();
  document.body.classList.add('routing');
  refreshScene();
  updateRoute(from);
  showRouteSteps();
  if (!quiet) { drawer.close(); status(`Route to ${target.name}: ${fmtT(r.t)}, ${fmtM(r.len)}.`, 'ok'); }
  return true;
}
/** Riding a lift: hide its line and say which lift it is (the route banner says it when routing). */
function syncRide() {
  const r = S.ride;
  S.opts.hideLift = r ? r.lift.index : -1;
  document.body.classList.toggle('riding', !!r);
  $('liftBar').hidden = !r || !!S.route;
  if (!r) return;
  $('liftName').textContent = `🚡 On ${r.lift.name || 'a lift'}`;
  $('liftLeft').textContent = `${fmtM(r.left)} to the top · about ${fmtT(r.tLeft)}`;
}
/** Air pressure, when the phone has a barometer and the reading is wanted on screen. */
function syncBaro() {
  $('baroRow').hidden = !baro.available;
  const w = $('cBaro').checked && baro.on ? baro.weather() : null;
  $('baroChip').hidden = !w;
  if (!w) return;
  const d = w.d3h == null ? 'trend after an hour' : `${w.word} ${w.d3h < 0 ? '−' : '+'}${Math.abs(w.d3h * 0.02953).toFixed(2)} in 3 h`;
  $('baroChip').textContent = `${w.inHg.toFixed(2)} inHg · ${d}`;
}
function endRoute() {
  S.route = null;
  document.body.classList.remove('routing');
  $('routeBar').hidden = true; syncRide();
  refreshScene(); showRouteSteps();
}
function speak(text) {
  if (!$('cSpeak').checked || !window.speechSynthesis) return;
  try { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(text)); } catch { /* no voice */ }
}
/** Follow along: which step you are on, how far is left, and plan again once well off the route. */
function updateRoute(pos) {
  const R = S.route;
  if (!R || !pos || !S.net) return;
  let pr = routeProgress(S.net, R.r, pos.lat, pos.lon, R.hint);
  // riding a lift the route starts at the top of: nothing to do but ride
  const top = S.ride && R.r.pts.length && routeProgress(S.net, R.r, S.ride.top[0], S.ride.top[1], 0);
  if (pr.off > OFF_ROUTE_M && top && top.i === 0 && top.off < OFF_ROUTE_M) {
    const first = R.r.legs[0], name = S.ride.lift.name || 'the lift';
    $('routeStep').textContent = `Ride ${name} to the top`;
    $('routeThen').textContent = `Then ${legText(first)} · ${fmtT(S.ride.tLeft + R.r.t)} to ${R.target.name}`;
    $('routeBar').hidden = false;
    if (R.leg !== -2) { R.leg = -2; speak(`Ride ${name} to the top, then ${legText(first)}.`); }
    return;
  }
  if (pr.off > OFF_ROUTE_M && performance.now() - R.at > 4000) {
    R.at = performance.now();
    const from = S.ride ? { lat: S.ride.top[0], lon: S.ride.top[1] } : pos;
    const r = planRoute(S.net, from, R.target, { maxCls: S.maxCls, avoid: avoidKeys() });
    if (!r.fail) {
      R.r = r; R.hint = 0; R.leg = -1;
      refreshScene(); showRouteSteps();
      pr = routeProgress(S.net, r, pos.lat, pos.lon, 0);
      speak('Route updated.');
    }
  }
  R.hint = pr.i;
  if (pr.toEnd < ARRIVED_M) {
    const msg = R.target.kind === 'run' ? `You are at ${R.target.name}.` : `You have arrived at ${R.target.name}.`;
    status(msg, 'ok'); speak(msg); endRoute();
    return;
  }
  const legs = R.r.legs, leg = legs[pr.leg], next = legs[pr.leg + 1];
  const step = leg.kind === 'lift' ? `${legText(leg)} to the top` : `${legText(leg)}${leg.kind === 'run' ? ` · ${fmtM(pr.left)}` : ''}`;
  $('routeStep').textContent = (leg.kind === 'traverse' ? '⚠ ' : '') + step;
  $('routeThen').textContent = (pr.off > OFF_ROUTE_M ? `Off the route by ${fmtM(pr.off)} · ` : '')
    + (next ? `Then ${legText(next)} · ` : '') + `${fmtT(pr.tLeft)} to ${R.target.name}`;
  $('routeBar').hidden = false;
  if (pr.leg !== R.leg) {
    R.leg = pr.leg;
    speak(next ? `${legText(leg)}, then ${legText(next)}.` : `${legText(leg)} to ${R.target.name}.`);
    if (!$('sheet').hidden) showRouteSteps();
  }
}
function showRouteSteps() {
  const R = S.route;
  $('routeNow').hidden = !R;
  if (!R) return;
  $('routeSum').textContent = `To ${R.target.name}: about ${fmtT(R.r.t)}, ${fmtM(R.r.len)}, hardest runs ${CLS_WORD[S.maxCls]}.`;
  $('routeSteps').replaceChildren(...R.r.legs.map((l, k) => {
    const li = mk('li', k === R.leg ? 'now' : '', legText(l));
    const note = l.kind === 'lift' ? ` ${fmtM(l.len)}, ↑${fmtHeight(-l.drop)}` : l.kind === 'traverse' ? ' over open ground, not a mapped run' : ` ${fmtM(l.len)}${l.drop > 10 ? `, ↓${fmtHeight(l.drop)}` : ''}`;
    li.append(mk('small', '', note));
    return li;
  }));
}

// -------------------------------------------------------------- frame loop

function resize() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const sw = Math.round(innerWidth * dpr), sh = Math.round(innerHeight * dpr);
  for (const c of [glCanvas, ovCanvas]) { if (c.width !== sw) c.width = sw; if (c.height !== sh) c.height = sh; }
  S.view.sw = sw; S.view.sh = sh; S.view.dpr = dpr;
}

function sourceSize() {
  const s = S.source;
  return s === video ? [video.videoWidth, video.videoHeight] : [s.width, s.height];
}

function renderDemo(now) {
  const d = S.demo;
  if (d.photo) return renderPhotoDemo();
  // Coarse while dragging, sharp once the view settles.
  const settled = !d.dragging && now - (d.lastMove || 0) > 140;
  const w = settled ? 560 : 256, h = Math.round(w * S.view.sh / S.view.sw);
  if (!d.dirty && d.w === w && d.h === h) return;
  const truth = new Camera(rotFromYPR(d.yaw + d.err.yaw, d.pitch + d.err.pitch, d.err.roll), Camera.hfovToFn(DEFAULT_HFOV) * d.err.fScale, d.err.k1);
  const frame = renderSim({ pano: S.pano, terrain: S.pack.terrain, ownerCost: S.own.cost }, truth, w, h);
  simCanvas.width = w; simCanvas.height = h;
  simCtx.putImageData(new ImageData(frame.data, w, h), 0, 0);
  d.w = w; d.h = h; d.dirty = false; d.ver = (d.ver || 0) + 1;
  S.sensorR = rotFromYPR(d.yaw, d.pitch, 0);
}

// The demo on a real photo: the "camera" is a window into the panorama. Zoom
// narrows the window; the view is kept inside the photo.
const demoBaseFn = () => Math.max(Camera.hfovToFn(DEFAULT_HFOV), minFn(S.demo.photo, S.view.sh / S.view.sw));
function renderPhotoDemo() {
  const d = S.demo, shape = S.view.sh / S.view.sw;
  const base = demoBaseFn();
  if (d.base !== base) {
    // first frame, or the screen turned: the lens guess follows the window
    S.cam.fn *= base / (d.base || Camera.hfovToFn(DEFAULT_HFOV));
    d.base = base; d.dirty = true; syncFov();
    // the window's lens is known to within the demo's small error: no wide or tele guesses
    S.lensKnown = true; S.photoZooms = null;
  }
  if (!d.dirty) return;
  const fn = base * d.zoom;
  // what must stay inside the photo is the true view, sensor and lens errors included
  const v = clampView(d.photo, d.yaw + d.err.yaw, d.pitch + d.err.pitch, fn * d.err.fScale, shape);
  d.yaw = v.yaw - d.err.yaw; d.pitch = v.pitch - d.err.pitch;
  const w = Math.min(S.view.sw, 1280), h = Math.round(w * shape);
  // the same deliberate sensor and lens errors as the drawn demo, for the solver to find
  const truth = new Camera(rotFromYPR(d.yaw + d.err.yaw, d.pitch + d.err.pitch, d.err.roll), fn * d.err.fScale, d.err.k1);
  photoPano.render(truth, w, h);
  d.w = w; d.h = h; d.dirty = false; d.ver = (d.ver || 0) + 1;
  S.sensorR = rotFromYPR(d.yaw, d.pitch, 0);
}

function currentR() {
  return matMul(matMul(S.camCorr, S.sensorR), yawMat(S.yawCorr));
}

function trySolve(now) {
  const [vw, vh] = sourceSize();
  if (!vw || !S.model) return;
  if (S.mode === 'live' && orient.rate > LIVE.SWING_DEG_S) return;           // phone is swinging
  if (S.mode === 'demo' && (S.demo.dragging || S.demo.w < 400)) return;
  S.lastSolve = now;
  const ah = Math.round(ANALYSIS_W * vh / vw);
  anaCanvas.width = ANALYSIS_W; anaCanvas.height = ah;
  anaCtx.imageSmoothingQuality = 'high';     // a 5x shrink without it aliases, and aliasing reads as edges
  anaCtx.drawImage(S.source, 0, 0, ANALYSIS_W, ah);
  const an = analyzeFrame({ w: ANALYSIS_W, h: ah, data: anaCtx.getImageData(0, 0, ANALYSIS_W, ah).data });
  S.opts.snowThr += (an.snowThr - S.opts.snowThr) * 0.5;
  if (!S.auto || now < S.holdUntil) return;
  const t0 = performance.now();
  const base = new Camera(currentR(), S.cam.fn, S.cam.k1);
  // live: the shared rules (live.js). A photo or the demo has no compass to trust: search
  // the whole horizon, and a photo says nothing about tilt.
  const sol = solveAlignment(S.model, base, an, S.mode === 'live' ? { ...liveSolveOpts({ locked: S.locked, lensKnown: S.lensKnown }), lens: S.lens } : {
    maxYaw: S.locked ? LIVE.MAX_YAW_LOCKED : 180, lens: S.lens,
    // unknown lens: try wide and tele too; a photo whose EXIF leaves the zoom unclear: try both readings
    zooms: S.locked ? null : S.lensKnown ? S.photoZooms : ZOOMS,
    maxPitch: S.mode === 'photo' && !S.locked ? 35 : 12,
    strict: S.mode !== 'photo',
  });
  S.solveMs = performance.now() - t0;
  S.lastSol = sol;
  const c = { yawCorr: S.yawCorr, camCorr: S.camCorr, fn: S.cam.fn, k1: S.cam.k1, locked: S.locked, misses: S.misses };
  const took = applySolve(c, sol, { fnMin: Camera.hfovToFn(FOV_MAX), fnMax: Camera.hfovToFn(FOV_MIN), lens: S.lens });
  S.yawCorr = c.yawCorr; S.camCorr = c.camCorr; S.cam.fn = c.fn; S.cam.k1 = c.k1; S.locked = c.locked; S.misses = c.misses;
  if (took.ok) {
    if (S.lens) syncFov();
    if (took.remember) rememberLens();      // second agreeing solve: worth keeping
    S.settled++;
    status(S.mode === 'photo' && !S.photoHasCompass ? 'Aligned to the skyline' : `Aligned to the skyline (compass was ${Math.abs(S.yawCorr).toFixed(0)}° off)`, 'ok');
  } else {
    if (!S.locked || sol?.hidden) {
      status(sol?.hidden ? 'Mountains hidden: going by the compass. Drag to adjust.'
        : sol ? 'Skyline match is weak. Drag to line it up.' : 'No skyline in view. Tilt up, or drag to line it up.');
    }
  }
}

let lastKey = '', lastDrawT = 0, videoFrames = 0;
// count camera frames as they arrive (Safari, Chrome); elsewhere the video's clock stands in
if (video.requestVideoFrameCallback) { const onVf = () => { videoFrames++; video.requestVideoFrameCallback(onVf); }; video.requestVideoFrameCallback(onVf); }
/** What the drawn picture depends on, as a string: changes whenever it must be redrawn. */
function drawKey(vw, vh) {
  const c = S.cam, v = S.view, g = S.grab;
  const src = S.source === video ? (video.requestVideoFrameCallback ? videoFrames : video.currentTime) : S.source === simCanvas ? `s${S.demo.ver}` : `p${S.demo.ver}`;
  return [src, vw, vh, ...c.R.map(x => x.toFixed(5)), c.fn.toFixed(5), c.k1.toFixed(4), v.sw, v.sh, v.fw.toFixed(1), v.fh.toFixed(1),
    JSON.stringify(S.opts), S.anchors?.length || 0, g ? `${g.x},${g.y}` : '', sceneVer(S.scene)].join('|');
}
const sceneIds = new WeakMap();
let sceneN = 0;
const sceneVer = sc => (sc ? (sceneIds.get(sc) ?? (sceneIds.set(sc, ++sceneN), sceneN)) : 0);

function tick(now) {
  requestAnimationFrame(tick);
  if (!S.source || !shader || !$('areaView').hidden) return;   // nothing to see behind the map viewer
  resize();
  if (S.mode === 'live' && orient.R) S.sensorR = orient.R;
  orient.hold = !!S.ride;   // on a lift the cabin and cable pull the compass: keep the heading it had
  if (S.mode === 'live' && S.ride) followRide(now);
  if (S.mode === 'demo' && S.pano) power.time('demo', () => renderDemo(now));
  const [vw, vh] = sourceSize();
  if (!vw) return;
  if (S.mode === 'live' && S.lensFor !== `${vw}x${vh}`) { S.lensFor = `${vw}x${vh}`; recallLens(vw, vh); syncZoom(); }
  const v = S.view;
  const sc = (S.mode === 'photo' ? Math.min(v.sw / vw, v.sh / vh) : Math.max(v.sw / vw, v.sh / vh)) * S.softZoom;
  v.fw = vw * sc; v.fh = vh * sc;
  S.cam.R = currentR();
  // Draw only when the picture would change: a new camera frame, a move, a different layer
  // or scene; else at most once a second (anything not in the key). The screen refreshes up
  // to 120 times a second; the camera gives 30 frames.
  const key = drawKey(vw, vh);
  if (key !== lastKey || now - lastDrawT > 1000 || snapWant) {
    lastKey = key; lastDrawT = now;
    power.frame();
    power.time('draw', () => {
      shader.draw(S.source, S.cam, v, S.opts);
      if (S.scene) drawOverlay(octx, S.scene, S.cam, v, S.opts);
      else octx.clearRect(0, 0, v.sw, v.sh);
      if (S.mode === 'photo' && S.pano && (S.anchors?.length || S.grab)) drawAnchors();
    });
    // A snapshot has to be read in the same frame it was drawn: WebGL clears its canvas after.
    if (snapWant) { const f = snapWant; snapWant = null; f(); }
  }
  const fixOff = S.mode !== 'photo' || !S.scene;
  if (fixBar.hidden !== fixOff) fixBar.hidden = fixOff;
  // a photo does not move: once it has settled, further solves can only disturb it
  const still = S.mode === 'photo' && S.settled >= 3;
  if (S.pano && !still && now - S.lastSolve > solveEvery(S.locked)) power.time('solve', () => trySolve(now));
  if (!$('sheet').hidden && now - (S.lastDebug || 0) > 400) { S.lastDebug = now; debug(); syncArrows(); }
}

function debug() {
  const y = yprFromRot(S.cam.R), sol = S.lastSol;
  $('debug').textContent = [
    `heading ${y.yaw.toFixed(1)}°  pitch ${y.pitch.toFixed(1)}°  roll ${y.roll.toFixed(1)}°`,
    `correction: yaw ${S.yawCorr.toFixed(1)}°  fov ${S.cam.hfov.toFixed(1)}°  k1 ${S.cam.k1.toFixed(3)}`,
    sol ? `last solve: sky ${sol.sky.toFixed(2)} ridges ${sol.crest.toFixed(2)} conf ${sol.confidence.toFixed(2)} ${sol.ok ? 'ok' : 'rejected'} (${S.solveMs?.toFixed(0)} ms)` : 'last solve: none',
    S.mode === 'live' && orient.raw ? `compass ${orient.raw.heading.toFixed(0)}°${orient.raw.firm ? '' : ' (near vertical)'}  alpha ${orient.raw.alpha.toFixed(0)} beta ${orient.raw.beta.toFixed(0)} gamma ${orient.raw.gamma.toFixed(0)}  offset ${(orient.offset ?? 0).toFixed(0)}°` : '',
    S.gps ? `gps ${S.gps.lat.toFixed(5)}, ${S.gps.lon.toFixed(5)} ±${Math.round(S.gps.acc)} m` : '',
    S.pano ? `terrain build ${S.buildMs?.toFixed(0)} ms, eye ${S.pano.hEye.toFixed(0)} m` : '',
    S.photoNote && S.mode === 'photo' ? S.photoNote : '',
  ].filter(Boolean).join('\n');
}

// ------------------------------------------------- feedback: live snapshot

let snapWant = null;
const SNAP_MAX = 2000;        // pixels on the long side of a snapshot picture

/** Everything worth knowing to reproduce what is on screen, as plain data. */
function telemetry() {
  const r = (v, k = 5) => (typeof v === 'number' && isFinite(v) ? +v.toFixed(k) : v ?? null);
  const ypr = R => { const y = yprFromRot(R); return { yaw: r(y.yaw, 2), pitch: r(y.pitch, 2), roll: r(y.roll, 2) }; };
  const [vw, vh] = S.source ? sourceSize() : [0, 0], sol = S.lastSol, a = S.area;
  return {
    time: new Date().toISOString(), version: document.querySelector('.ver')?.textContent || 'dev',
    mode: S.mode, area: a ? { id: a.id, name: a.name } : null, status: $('statText').textContent,
    screen: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio, orientation: screen.orientation?.type || null },
    view: { sw: S.view.sw, sh: S.view.sh, fw: r(S.view.fw, 1), fh: r(S.view.fh, 1) }, source: { w: vw, h: vh }, softZoom: S.softZoom,
    camera: { ...ypr(S.cam.R), hfov: r(S.cam.hfov, 3), fn: r(S.cam.fn, 5), k1: r(S.cam.k1, 5), R: S.cam.R.map(v => r(v, 6)) },
    sensors: { ...ypr(S.sensorR || IDENT), yawCorr: r(S.yawCorr, 3), camCorr: S.camCorr.map(v => r(v, 6)),
      compass: orient.raw ? { native: orient.native, north: r(orient.raw.north, 1), cal: orient.raw.acc ?? null, held: orient.hold, heading: r(orient.raw.heading, 1), firm: orient.raw.firm, alpha: r(orient.raw.alpha, 1), beta: r(orient.raw.beta, 1), gamma: r(orient.raw.gamma, 1) } : null,
      offset: r(orient.offset, 2), declination: orient.declination },
    lens: { label: S.camera.label, mult: S.camera.mult, zoom: r(S.camera.zoomValue, 3), known: S.lensKnown, solveLens: S.lens },
    align: { auto: S.auto, locked: S.locked, settled: S.settled, misses: S.misses,
      last: sol ? { ok: sol.ok, sky: r(sol.sky, 3), crest: r(sol.crest, 3), confidence: r(sol.confidence, 3), inliers: r(sol.inliers, 3), solid: r(sol.solid, 3), contrast: r(sol.contrast, 1), ms: r(S.solveMs, 0) } : null },
    position: {
      origin: S.origin ? { lat: r(S.origin.lat, 6), lon: r(S.origin.lon, 6) } : null,
      ground: S.pano ? r(S.pano.z0, 1) : null, eye: S.pano ? r(S.pano.hEye, 1) : null, chair: S.chair,
      gps: S.gps ? { lat: r(S.gps.lat, 6), lon: r(S.gps.lon, 6), acc: r(S.gps.acc, 1), alt: r(S.gps.alt, 1) } : null,
    },
    photo: S.mode === 'photo' ? { fix: S.photoFix, acc: S.photoAcc, up: S.photoUp, compass: S.photoHasCompass, note: S.photoNote,
      pins: (S.anchors || []).map(p => ({ name: p.name, lat: r(p.lat, 6), lon: r(p.lon, 6), z: r(p.z, 1), u: r(p.u, 4), v: r(p.v, 4) })) } : null,
    near: S.near, layers: S.opts, places: S.places.length,
    baro: baro.on ? { kPa: baro.last?.kPa ?? null, climb: baro.climb(), weather: baro.weather() } : { available: baro.available },
    ride: S.ride ? { z: Math.round(S.ride.z), cableZ: Math.round(S.ride.cableZ), lift: S.ride.lift.name, left: Math.round(S.ride.left), speed: +S.ride.speed.toFixed(1) } : null,
    route: S.route ? { to: S.route.target.kind, steps: S.route.r.legs.map(legText), min: Math.round(S.route.r.t / 60), leg: S.route.leg, maxCls: S.maxCls, avoid: S.avoid.length } : null, scene: S.scene ? { lifts: S.scene.lifts.length, runs: S.scene.runs.length, peaks: S.scene.peaks.length, liftAcc: S.scene.acc } : null,
    build: { ms: r(S.buildMs, 0) }, ua: navigator.userAgent,
  };
}

/** Draw the view as it is now, picture and overlay, without any of the controls. Call from tick only. */
function captureView() {
  // the part of the screen the picture covers (a letterboxed photo leaves bars)
  const v = S.view, x0 = Math.max(0, Math.round((v.sw - v.fw) / 2)), y0 = Math.max(0, Math.round((v.sh - v.fh) / 2));
  const cw = Math.min(glCanvas.width, glCanvas.width - 2 * x0) || glCanvas.width, ch = Math.min(glCanvas.height, glCanvas.height - 2 * y0) || glCanvas.height;
  const k = Math.min(1, SNAP_MAX / Math.max(cw, ch));
  const c = document.createElement('canvas');
  c.width = Math.round(cw * k); c.height = Math.round(ch * k);
  const ctx = c.getContext('2d');
  ctx.drawImage(glCanvas, x0, y0, cw, ch, 0, 0, c.width, c.height);
  ctx.drawImage(ovCanvas, x0, y0, cw, ch, 0, 0, c.width, c.height);
  // a caption with the essentials, in case the text of the message goes missing
  const t = telemetry(), cam = t.camera, pos = t.position.origin;
  const lines = [
    `${t.version}  ${t.mode}  ${t.area?.name || ''}  ${t.time.slice(0, 19).replace('T', ' ')}Z`,
    `heading ${cam.yaw}°  pitch ${cam.pitch}°  roll ${cam.roll}°  fov ${cam.hfov}°  k1 ${cam.k1}`,
    `${pos ? `spot ${pos.lat}, ${pos.lon}` : 'no spot'}  eye ${t.position.eye ?? '?'} m${t.position.gps ? `  gps ±${Math.round(t.position.gps.acc)} m` : ''}`,
    t.status,
  ];
  const fs = Math.max(11, Math.round(c.width / 46));
  ctx.font = `500 ${fs}px ui-monospace, Menlo, monospace`;
  const lh = fs * 1.3, hgt = lines.length * lh + fs * 0.8;
  ctx.fillStyle = 'rgba(8,16,22,0.72)'; ctx.fillRect(0, c.height - hgt, c.width, hgt);
  ctx.fillStyle = '#e8f0f4'; ctx.textBaseline = 'top';
  lines.forEach((l, i) => ctx.fillText(l, fs * 0.5, c.height - hgt + fs * 0.4 + i * lh, c.width - fs));
  // and the picture the overlay was matched against, with nothing drawn on it
  let raw = null;
  if (S.source) {
    const [w, h] = sourceSize(), q = Math.min(1, SNAP_MAX / Math.max(w, h));
    raw = document.createElement('canvas'); raw.width = Math.round(w * q); raw.height = Math.round(h * q);
    try { raw.getContext('2d').drawImage(S.source, 0, 0, raw.width, raw.height); } catch { raw = null; }
  }
  return { view: c, raw, telemetry: t };
}

const toJpeg = c => new Promise(done => c.toBlob(done, 'image/jpeg', 0.88));

/** The picture and its overlay at full size, cropped to the picture, nothing else. Call from tick only. */
function cleanView() {
  const v = S.view, kx = glCanvas.width / (v.sw || glCanvas.width), ky = glCanvas.height / (v.sh || glCanvas.height);
  const x = Math.max(0, Math.round((v.sw - v.fw) / 2 * kx)), y = Math.max(0, Math.round((v.sh - v.fh) / 2 * ky));
  return stack([glCanvas, ovCanvas], { x, y, w: glCanvas.width - 2 * x, h: glCanvas.height - 2 * y });
}

// A phone screenshot also leaves a clean copy in Photos: the view without menus, messages or buttons.
// Only while the camera view is live; a screenshot of the map or any other screen saves nothing extra.
function wireScreenshots() {
  const live = () => S.mode === 'live' && S.source && video.videoWidth && $('picker').hidden
    && ($('dayPlayer')?.hidden ?? true) && $('areaView').hidden;
  watchScreenshots(() => (live() ? new Promise(done => {
    const want = () => done(cleanView()); snapWant = want;
    setTimeout(() => { if (snapWant === want) { snapWant = null; done(null); } }, 1500);
  }) : null), {
    app: 'Ridgeline',
    where: () => (S.mode === 'live' ? S.gps : S.origin),
    done: (ok, err) => status(ok ? 'Clean copy of the screenshot saved to Photos.' : `Clean copy not saved: ${err}`, ok ? 'ok' : 'bad'),
  });
}

// Beta feedback: notes and screenshots, sent to support (through Resend in the iOS app, else the mail app).
function wireFeedback() {
  const notes = $('fbNotes'), box = $('fbShots'), msg = $('fbMsg'), shots = [], snaps = [];
  const say = (text, cls = '') => { msg.textContent = text; msg.className = `legend ${cls}`; };
  try { notes.value = localStorage.getItem('fbNotes') || ''; } catch { /* no saved draft */ }
  notes.oninput = () => { try { localStorage.setItem('fbNotes', notes.value); } catch { /* draft not kept */ } };
  const draw = () => {
    box.textContent = '';
    shots.forEach((s, i) => {
      const b = document.createElement('button');
      b.style.backgroundImage = `url(${s.url})`;
      b.setAttribute('aria-label', `Remove screenshot ${i + 1}`);
      b.onclick = () => { URL.revokeObjectURL(s.url); shots.splice(i, 1); draw(); };
      box.append(b);
    });
    $('fbAdd').disabled = shots.length >= MAX_SHOTS;
    $('fbSnap').disabled = shots.length > MAX_SHOTS - 2 || !S.source;
  };
  const clear = () => {
    for (const s of shots) URL.revokeObjectURL(s.url);
    shots.length = 0; snaps.length = 0; notes.value = ''; draw();
    try { localStorage.removeItem('fbNotes'); } catch { /* nothing kept */ }
  };
  $('fbAdd').onclick = () => $('fbFile').click();
  $('fbSnap').onclick = async () => {
    if (!S.source) { say('Nothing on screen to capture yet.', 'bad'); return; }
    if (shots.length > MAX_SHOTS - 2) { say(`Up to ${MAX_SHOTS} pictures per message.`, 'bad'); return; }
    $('fbSnap').disabled = true;
    try {
      const got = await new Promise((done, fail) => { const want = () => done(captureView()); snapWant = want; setTimeout(() => { if (snapWant === want) { snapWant = null; fail(new Error('the view is not drawing')); } }, 1500); });
      const n = snaps.length + 1;
      snaps.push(got.telemetry);
      for (const [c, name] of [[got.view, `snapshot-${n}.jpg`], [got.raw, `snapshot-${n}-plain.jpg`]]) {
        if (!c) continue;
        const blob = await toJpeg(c);
        if (blob) shots.push({ blob, url: URL.createObjectURL(blob), snap: n, name });
      }
      say(`Snapshot ${n} added: the view without the menu, the plain ${S.mode === 'photo' ? 'photo' : 'camera frame'}, and the app's settings and readings.`, 'ok');
    } catch (e) { say(`Could not capture the view: ${e.message || e}`, 'bad'); }
    draw();
  };
  $('fbFile').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    const room = MAX_SHOTS - shots.length;
    let bad = 0;
    for (const f of files.slice(0, room)) {
      try { shots.push(await shrink(f)); } catch { bad++; }
    }
    draw();
    say(bad ? `${bad} picture${bad > 1 ? 's' : ''} could not be read.` : files.length > room ? `Up to ${MAX_SHOTS} screenshots per message.` : '', bad ? 'bad' : '');
  };
  const showPending = async () => {
    const st = await feedbackStatus();
    $('fbMail').hidden = !st.direct;          // without direct sending, Send already opens the mail app
    $('fbSend').textContent = st.direct ? 'Send feedback' : 'Email feedback';
    if (st.pending && !msg.textContent) say(`${st.pending} report${st.pending > 1 ? 's' : ''} waiting to send: ${st.pending > 1 ? 'they go' : 'it goes'} out once the phone is online.`);
  };
  const send = async mail => {
    if (!notes.value.trim() && !shots.length) { say('Add a note, a snapshot or a screenshot first.', 'bad'); notes.focus(); return; }
    debug();
    const kept = new Set(shots.map(s => s.snap).filter(Boolean)), version = document.querySelector('.ver')?.textContent || 'dev';
    const a = S.area, details = [
      `version ${version}`,
      `mode ${S.mode || 'none'}  area ${a?.name || a?.id || 'none'}  screen ${innerWidth}x${innerHeight} @${devicePixelRatio}`,
      `status: ${$('statText').textContent}`,
      $('debug').textContent,
      navigator.userAgent,
    ].filter(Boolean).join('\n');
    // full readings, as data: the state at sending, then each snapshot still attached
    const files = [{ filename: 'readings.json', text: JSON.stringify({ atSend: telemetry(), snapshots: snaps.map((t, i) => (kept.has(i + 1) ? { snapshot: i + 1, ...t } : null)).filter(Boolean) }, null, 1) }];
    for (const b of [$('fbSend'), $('fbMail')]) b.disabled = true;
    say($('fbMail').hidden || mail ? 'Opening your mail app…' : 'Sending…');
    try {
      const r = await sendFeedback({ notes: notes.value, shots, files, details, version, mail });
      if (r.via === 'direct') { clear(); say('Sent. Thank you.', 'ok'); }
      else if (r.via === 'queued') { clear(); say('No connection right now: the report is kept on the phone and goes out once it is online.', 'ok'); }
      else if (r.sent === true) { clear(); say('Sent. Thank you.', 'ok'); }
      else if (r.sent === false) say('Not sent. Your notes are still here.');
      else if (r.dropped) say('A browser cannot attach pictures to an email: attach your screenshots in the mail app before sending.', 'bad');
      else say(r.via === 'share' ? 'Choose your mail app, and check the address before sending.' : 'Press Send in your mail app. Your notes stay here until you clear them.');
    } catch (e) { say(`Not sent: ${e.message || e}`, 'bad'); }
    for (const b of [$('fbSend'), $('fbMail')]) b.disabled = false;
  };
  $('fbSend').onclick = () => send(false);
  $('fbMail').onclick = () => send(true);
  showPending();
  // reports kept on the phone go out when the app is back online (the native side also tries by itself)
  addEventListener('online', () => flushFeedback().then(showPending));
  // keep the panel above the on-screen keyboard where the page is not resized for it
  const vv = window.visualViewport;
  if (vv) {
    const lift = () => document.documentElement.style.setProperty('--kb', `${Math.max(0, innerHeight - vv.height - vv.offsetTop)}px`);
    vv.addEventListener('resize', lift); vv.addEventListener('scroll', lift);
  }
}

function syncFov() {
  $('fov').value = S.cam.hfov;
  $('fovVal').textContent = `${S.cam.hfov.toFixed(0)}°`;
}

// ---------------------------------------------------------------------- UI

function showTab(name) {
  for (const b of $('tabs').children) b.setAttribute('aria-selected', b.dataset.tab === name);
  for (const p of document.querySelectorAll('.pane')) p.hidden = p.dataset.pane !== name;
  if (name === 'maps') nearInfo();
  if (name === 'go') { listPlaces(); listAvoid(); showRouteSteps(); }
  if (name === 'days') days?.show();
}

function wire() {
  // Layer switches live in two places (the dock and the menu); keep them in step.
  const setLayer = (k, on) => {
    S.opts[k] = on;
    document.querySelector(`.tog[data-k="${k}"]`)?.setAttribute('aria-pressed', on);
    const box = document.querySelector(`.sw input[data-k="${k}"]`);
    if (box) box.checked = on;
  };
  for (const b of document.querySelectorAll('.tog[data-k]')) b.onclick = () => setLayer(b.dataset.k, !S.opts[b.dataset.k]);
  for (const c of document.querySelectorAll('.sw input[data-k]')) c.onchange = () => setLayer(c.dataset.k, c.checked);
  const setAlpha = v => {
    S.opts.alpha = v;
    $('alpha').value = v; $('alphaVal').textContent = `${Math.round(v * 100)}%`;
    // lines and names fade with the shading, but stay readable a little longer
    ovCanvas.style.opacity = Math.min(1, v * 1.6);
  };
  $('alpha').oninput = e => setAlpha(+e.target.value);
  setAlpha(S.opts.alpha);
  // the slope legend: the scale's range, sampled finely so the hard steps stay sharp
  const setSlopeScale = key => {
    const sc = SLOPE_SCALES[key] || SLOPE_SCALES.full, span = sc.hi - sc.lo, at = d => `${((d - sc.lo) / span * 100).toFixed(1)}%`;
    S.opts.slopeScale = key;
    for (const o of $('slopeScale').children) o.setAttribute('aria-pressed', o.dataset.scale === key);
    const g = [];
    for (let i = 0; i <= 120; i++) { const d = sc.lo + span * i / 120, c = slopeColor(d, sc.stops); g.push(`rgba(${c.slice(0, 3).map(Math.round)},${Math.max(0.15, c[3])}) ${at(d)}`); }
    $('legendBar').style.background = `linear-gradient(90deg, ${g.join(', ')})`;
    $('legendTicks').replaceChildren(...sc.ticks.map(d => { const t = document.createElement('span'); t.textContent = `${d}°`; t.style.left = at(d); t.style.transform = d <= sc.lo ? 'none' : d >= sc.hi ? 'translateX(-100%)' : ''; return t; }));
    try { localStorage.setItem('ridgeline.slopeScale', key); } catch { /* not kept */ }
  };
  for (const b of $('slopeScale').children) b.onclick = () => setSlopeScale(b.dataset.scale);
  let savedScale = 'full';
  try { savedScale = localStorage.getItem('ridgeline.slopeScale') || 'full'; } catch { /* default */ }
  setSlopeScale(savedScale);
  for (const b of $('shade').children) b.onclick = () => {
    S.opts.shade = b.dataset.shade;
    for (const o of $('shade').children) o.setAttribute('aria-pressed', o === b);
    $('legend').hidden = $('slopeRow').hidden = S.opts.shade !== 'slope';
  };
  $('cOutline').onchange = e => { S.opts.outline = e.target.checked; };
  const sheet = $('sheet');
  for (const b of $('tabs').children) b.onclick = () => showTab(b.dataset.tab);
  const showUnits = () => { for (const b of $('units').children) b.setAttribute('aria-pressed', b.dataset.u === units()); };
  for (const b of $('units').children) b.onclick = () => {
    setUnits(b.dataset.u); showUnits();
    listPlaces(); if (S.route) showRouteSteps();   // what is on screen now follows; labels redraw each frame
  };
  showUnits();
  $('more').onclick = () => { if (drawer.isOpen) drawer.close(); else drawer.open(); };
  // Full screen in a browser. Android browsers can be asked for it on a tap.
  // iPhone Safari generally cannot: there the app runs full screen only when it is
  // opened from a Home Screen icon, so the start screen says how to add one.
  const native = !!window.Capacitor?.isNativePlatform?.();
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
  $('a2hs').hidden = native || !ios || standalone;
  const goFull = () => {
    if (native || standalone || document.fullscreenElement || document.webkitFullscreenElement) return;
    // tried on iPhone too, in case its Safari allows it; where it does not, nothing happens
    const el = document.documentElement;
    try {
      if (el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' })?.catch(() => {});
      else el.webkitRequestFullscreen?.();
    } catch { /* stays in the browser window */ }
  };
  // A tap while the map is still loading shows on its button, and goes on once it is in.
  const enter = enterView = async (fn, btn, early) => {
    $('startErr').textContent = '';
    btn?.setAttribute('aria-busy', 'true');
    try {
      const first = early?.();   // permission prompts right away, not after the download
      if (!S.pack) await new Promise(res => S.pending.push(res));
      await fn(await first);
      const st = $('start');
      st.classList.add('gone');   // fades out over the camera
      setTimeout(() => { st.hidden = true; }, 450);
      $('bar').hidden = false;
      started();
    } catch (e) { $('startErr').textContent = e.message || String(e); document.documentElement.classList.remove('auto'); }
    finally { btn?.removeAttribute('aria-busy'); }
  };
  $('goLive').onclick = () => {
    // Ask for motion access synchronously in the tap, before any await.
    orient.stop();
    const p = orient.start();
    goFull();
    enter(() => setMode('live'), $('goLive'), async () => { await p; await openCamera(); });
  };
  // Once the view is up, and again when the app comes back on a later day: record runs today?
  let isStarted = false;
  const started = () => {
    if (isStarted) return;
    isStarted = true;
    days.askToday();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) days.askToday(); });
  };
  window.appReady = true;
  // a tap made before this code arrived (index.html kept it)
  const early = window.earlyTap;
  window.earlyTap = null;
  if (early === 'goLive') $(early).click();
  // The app opens straight into the camera: the app runs the start for the page (a call from the
  // app counts as a tap for motion access). If that fails, the start button shows instead.
  else if (native && window.Capacitor?.PluginHeaders?.some(h => h.name === 'Launch')) {
    window.nativeStart = () => { window.nativeStart = null; $('goLive').click(); };
    window.Capacitor.nativePromise('Launch', 'start').catch(() => document.documentElement.classList.remove('auto'));
  } else document.documentElement.classList.remove('auto');
  $('file').onchange = e => { const f = e.target.files[0]; if (f) enter(() => loadPhoto(f)); e.target.value = ''; };
  for (const b of $('modes').children) b.onclick = async () => {
    try {
      if (b.dataset.mode === 'photo') $('file').click();
      else if (b.dataset.mode === 'live') { orient.stop(); const p = orient.start(); await p; await openCamera(); await setMode('live'); }
      else await setMode('demo');
      drawer.close();
    } catch (e) { status(e.message || String(e), 'bad'); }
  };
  $('area').onchange = e => chooseArea(S.catalog.find(x => x.id === e.target.value));
  $('addArea').onclick = pickArea;
  $('addFind').onclick = findPlace;
  $('addPlace').onkeydown = e => { if (e.key === 'Enter') findPlace(); };
  $('addHere').onclick = aroundMe;
  $('addGo').onclick = downloadArea;
  $('addCancel').onclick = () => { S.adding = null; addState(null); };
  $('addStop').onclick = () => S.adding?.stop?.();
  $('getHere').onclick = () => { if (S.gps) proposeArea(boxAround(S.gps.lat, S.gps.lon, 14), `Map at ${S.gps.lat.toFixed(2)}, ${S.gps.lon.toFixed(2)}`); };
  // Back after 15 minutes or more: the camera view opens on its widest lens again.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (!hiddenAt || Date.now() - hiddenAt < WIDE_AFTER_MS) return;
    wideNext = true;
    if (S.mode !== 'live') return;
    try { await openCamera(); resetAlignment(); syncZoom(); } catch (err) { status(`Could not open the camera: ${err.message || err}`, 'bad'); }
  });
  $('lens').onchange = async e => {
    const id = e.target.value;
    try {
      await openCamera(id);
      try { localStorage.setItem('ridgeline.camera', S.camera.label); } catch { /* not kept */ }
      resetAlignment(); syncZoom(); status('Lens changed. Lining up…');
    } catch (err) { status(`Could not open that lens: ${err.message || err}`, 'bad'); }
  };
  $('spot').onchange = () => { if (S.mode !== 'live') { if (S.mode === 'photo') { S.photoAcc = 0; S.photoUp = 0; S.photoHasCompass = false; resetAlignment(); photoPosText('spot'); } useSpot(); } };
  $('photoPick').onclick = () => pickPhotoSpot();
  $('fixBtn').onclick = () => setFix(!S.fixing);
  $('fixUndo').onclick = () => {
    S.anchors.pop();
    $('fixUndo').hidden = !S.anchors.length;
    if (S.anchors.length) runRelocate(); else status('No lines pinned.');
  };
  $('fov').oninput = e => { S.cam.fn = Camera.hfovToFn(+e.target.value); $('fovVal').textContent = `${(+e.target.value).toFixed(0)}°`; S.holdUntil = performance.now() + 1500; };
  $('cAuto').onchange = e => { S.auto = e.target.checked; };
  $('cLens').onchange = e => { S.lens = e.target.checked; };
  $('cSnow').onchange = e => { S.opts.snowMask = e.target.checked; };
  try { S.opts.near = localStorage.getItem('ridgeline.near') !== '0'; } catch { /* default on */ }
  $('cNear').checked = S.opts.near;
  $('cNear').onchange = e => {
    S.opts.near = e.target.checked;
    try { localStorage.setItem('ridgeline.near', S.opts.near ? '1' : '0'); } catch { /* not kept */ }
    if (S.origin && S.pack) { S.nearTried = null; setViewpoint(S.origin.lat, S.origin.lon); }
  };
  $('nearSave').onclick = saveNearHere;
  $('nearDel').onclick = async () => { await unpin('here'); nearInfo(); };
  $('cLines').onchange = e => { S.opts.runLines = e.target.checked; };
  $('cPeaks').onchange = e => { S.opts.peaks = e.target.checked; };
  $('cChair').onchange = e => { S.chair = e.target.checked; if (S.origin) setViewpoint(S.origin.lat, S.origin.lon); };
  // Sensor recorder: a short log of raw readings and what the app made of
  // them, as text the user can copy out of the phone.
  $('rec').onclick = () => {
    if (S.mode !== 'live') { status('Sensor recording needs camera mode.', 'bad'); return; }
    const rows = [], t0 = performance.now(), SECS = 12;
    let lastT = -1e9;
    const f = (v, d = 1) => (typeof v === 'number' ? v.toFixed(d) : '');
    orient.tap = (ev, R) => {
      const t = performance.now() - t0;
      if (t - lastT < 100) return;
      lastT = t;
      const y = yprFromRot(R), sa = screen.orientation?.angle ?? window.orientation ?? 0;
      rows.push([Math.round(t), f(ev.alpha), f(ev.beta), f(ev.gamma), f(ev.webkitCompassHeading), f(ev.webkitCompassAccuracy, 0), ev.absolute ? 1 : 0, sa,
        f(orient.offset), f(y.yaw), f(y.pitch), f(y.roll), f(S.yawCorr), S.locked ? 1 : 0].join(','));
    };
    $('rec').disabled = true; drawer.close();
    const tick = setInterval(() => {
      const left = SECS - (performance.now() - t0) / 1000;
      if (left > 0) { status(`Recording sensors… ${Math.ceil(left)} s. Tip the phone slowly down, then up.`); return; }
      clearInterval(tick); orient.tap = null; $('rec').disabled = false;
      const g = S.gps, [vw, vh] = sourceSize();
      $('recText').value = [
        `# ridgeline sensor log, version ${document.querySelector('.ver')?.textContent}`,
        `# ${navigator.userAgent}`,
        `# gps ${g ? `${g.lat.toFixed(5)},${g.lon.toFixed(5)} acc ${Math.round(g.acc)}` : 'none'}  declination ${orient.declination}  video ${vw}x${vh}  fov ${S.cam.hfov.toFixed(1)}`,
        't_ms,alpha,beta,gamma,compass,compassAcc,absolute,screenAngle,offset,appHeading,appPitch,appRoll,yawCorr,locked',
        ...rows,
      ].join('\n');
      $('recOut').hidden = false; drawer.open(); showTab('help');
      $('recShare').hidden = !navigator.share;
      status(`Recorded ${rows.length} samples. Copy or share them from Menu > Info.`, 'ok');
    }, 250);
  };
  $('recCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('recText').value); status('Sensor log copied.', 'ok'); }
    catch { $('recText').select(); status('Select all and copy the log by hand.', 'bad'); }
  };
  $('recShare').onclick = () => navigator.share({ title: 'Ridgeline sensor log', text: $('recText').value }).catch(() => {});
  // spots and routes
  $('placeHere').onclick = saveHere;
  $('placeMap').onclick = placesMap;
  $('routeShow').onclick = placesMap;
  $('placePaste').onclick = pasteShared;
  $('placeSave').onclick = savePlaceForm;
  $('placeCancel').onclick = closePlaceForm;
  $('placeName').onkeydown = e => { if (e.key === 'Enter') savePlaceForm(); };
  $('placeDel').onclick = async () => {
    const id = editing?.id;
    if (!id || !(await ask(`Delete "${$('placeName').value.trim() || 'this spot'}" from your spots?`, 'Delete', 'Keep'))) return;
    S.places = S.places.filter(p => p.id !== id);
    if (S.route?.target.id === id) endRoute();
    closePlaceForm(); storePlaces();
  };
  $('runFind').oninput = () => {
    $('runHits').replaceChildren(...findFeatures($('runFind').value, false).map(e => {
      const b = hitLabel(e, mk('button', 'btn'));
      b.onclick = () => { if (startRoute({ kind: 'run', indices: e.indices, name: e.name })) { $('runFind').value = ''; $('runHits').replaceChildren(); } };
      return b;
    }));
  };
  $('avoidFind').oninput = () => {
    $('avoidHits').replaceChildren(...findFeatures($('avoidFind').value, true).map(e => {
      const b = hitLabel(e, mk('button', 'btn'));
      b.onclick = () => {
        if (!S.avoid.some(a => a.kind === e.kind && a.name === e.name)) S.avoid.push({ kind: e.kind, name: e.name });
        storeAvoid(); listAvoid(); $('avoidFind').value = ''; $('avoidHits').replaceChildren(); replanIfRouting();
      };
      return b;
    }));
  };
  for (const b of $('maxCls').children) b.onclick = () => { setMaxCls(+b.dataset.c); replanIfRouting(); };
  let maxCls = 2;
  try { maxCls = +localStorage.getItem('ridgeline.maxCls') || 2; } catch { /* default blue */ }
  setMaxCls(Math.min(4, Math.max(1, maxCls)));
  try { $('cSpeak').checked = localStorage.getItem('ridgeline.speak') === '1'; } catch { /* off */ }
  try { $('cBaro').checked = localStorage.getItem('ridgeline.baroShow') === '1'; } catch { /* off */ }
  $('cBaro').onchange = e => { try { localStorage.setItem('ridgeline.baroShow', e.target.checked ? '1' : '0'); } catch { /* not kept */ } syncBaro(); };
  $('cSpeak').onchange = e => { try { localStorage.setItem('ridgeline.speak', e.target.checked ? '1' : '0'); } catch { /* not kept */ } };
  $('routeOpen').onclick = () => { drawer.open(); showTab('go'); };
  $('routeEnd').onclick = $('routeStop').onclick = () => { endRoute(); status('Route ended.'); };
  wireFeedback();
  wireScreenshots();
  $('reset').onclick = () => {
    const [w, h] = S.source ? sourceSize() : [0, 0];
    try { localStorage.removeItem(lensKey(w, h)); } catch { /* nothing to forget */ }
    resetAlignment(); status('Alignment reset.');
  };

  // Hand alignment. One finger (or the mouse) slides the overlay; two fingers
  // twist it (roll) and pinch it (zoom). With a mouse: Shift-drag rolls about
  // the center of the picture, the wheel zooms. In the demo a plain drag looks
  // around instead.
  const stage = $('stage'), pts = new Map();
  const hold = () => {
    // live (shared rule): the hand wins for a few seconds, then the full search resumes;
    // a photo keeps the hand's alignment as a lock, so the match only refines it
    if (S.mode === 'live') S.holdUntil = performance.now() + LIVE.HOLD_MS;
    else { S.holdUntil = performance.now() + 6000; S.locked = true; }
    S.settled = 0;
    status('Lined up by hand. Auto-align resumes in a few seconds.');
  };
  const nudge = (dxPx, dyPx, rollDeg, zoom) => {
    const degPerPx = S.cam.hfov / (S.view.fw / S.view.dpr);
    if (S.mode === 'demo' && !rollDeg && (zoom === 1 || S.demo.photo)) {
      if (zoom !== 1) {
        // the demo photo zooms like a camera: picture and overlay together
        const z = Math.max(1, Math.min(8, S.demo.zoom * zoom));
        S.cam.fn *= z / S.demo.zoom; S.demo.zoom = z; syncFov();
      }
      S.demo.yaw -= dxPx * degPerPx; S.demo.pitch = Math.max(-35, Math.min(40, S.demo.pitch + dyPx * degPerPx));
      S.demo.dirty = true; S.demo.lastMove = performance.now();
      return;
    }
    S.yawCorr -= dxPx * degPerPx;
    S.camCorr = orthonormalize(matMul(pitchRollMat(dyPx * degPerPx, rollDeg), S.camCorr));
    // Live, a pinch zooms the camera itself and the overlay follows; on a
    // photo or the demo it rescales the overlay against the picture.
    if (zoom !== 1 && S.mode === 'live') { setZoom(zoomShown() * zoom); if (!dxPx && !dyPx && !rollDeg) return; }
    else if (zoom !== 1) { S.cam.fn *= zoom; clampFn(); syncFov(); }
    hold();
  };
  const centerAngle = e => Math.atan2(e.clientY - innerHeight / 2, e.clientX - innerWidth / 2);
  stage.addEventListener('pointerdown', e => {
    if (S.fixing && S.scene && !pts.size && !S.grab) {
      // fixing a line: grab the nearest lift or run, never slide the overlay
      const x = e.clientX * S.view.dpr, y = e.clientY * S.view.dpr, g = grabAt(x, y);
      if (g) { S.grab = { ...g, x, y, id: e.pointerId }; stage.setPointerCapture(e.pointerId); }
      else status('Start the drag on a lift or run line.');
      return;
    }
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    stage.setPointerCapture(e.pointerId);
    if (S.mode === 'demo') S.demo.dragging = true;
  });
  stage.addEventListener('pointermove', e => {
    if (S.grab && e.pointerId === S.grab.id) { S.grab.x = e.clientX * S.view.dpr; S.grab.y = e.clientY * S.view.dpr; return; }
    const was = pts.get(e.pointerId);
    if (!was) return;
    const now = [e.clientX, e.clientY];
    if (pts.size === 1) {
      if (e.shiftKey) {
        let d = centerAngle(e) - Math.atan2(was[1] - innerHeight / 2, was[0] - innerWidth / 2);
        d = Math.atan2(Math.sin(d), Math.cos(d));
        nudge(0, 0, d / D2R, 1);
      } else nudge(now[0] - was[0], now[1] - was[1], 0, 1);
    } else if (pts.size === 2) {
      // the other finger stays put for this event: twist and pinch are measured about it
      let other;
      for (const [id, p] of pts) if (id !== e.pointerId) other = p;
      const a0 = Math.atan2(was[1] - other[1], was[0] - other[0]), a1 = Math.atan2(now[1] - other[1], now[0] - other[0]);
      const d0 = Math.hypot(was[0] - other[0], was[1] - other[1]), d1 = Math.hypot(now[0] - other[0], now[1] - other[1]);
      const twist = Math.atan2(Math.sin(a1 - a0), Math.cos(a1 - a0));
      nudge((now[0] - was[0]) / 2, (now[1] - was[1]) / 2, twist / D2R, d0 > 20 && d1 > 20 ? d1 / d0 : 1);
    }
    pts.set(e.pointerId, now);
  });
  const up = e => {
    if (S.grab && e.pointerId === S.grab.id) {
      const g = S.grab, v = S.view; S.grab = null;
      const from = onScreen(g);
      if (e.type === 'pointerup' && from && Math.hypot(from[0] - g.x, from[1] - g.y) > 6 * v.dpr) {
        // one pin per point: dragging the same spot again replaces it
        S.anchors = S.anchors.filter(a => Math.hypot(a.lat - g.lat, a.lon - g.lon) > 1e-6);
        S.anchors.push({ lat: g.lat, lon: g.lon, z: g.z, name: g.name,
          u: (g.x + (v.fw - v.sw) / 2) / v.fw, v: (g.y + (v.fh - v.sh) / 2) / v.fh });
        $('fixUndo').hidden = false;
        status('Finding the spot that fits…');
        setTimeout(runRelocate, 20);
      }
      return;
    }
    pts.delete(e.pointerId);
    if (!pts.size && S.demo.dragging) { S.demo.dragging = false; S.demo.dirty = true; S.demo.lastMove = performance.now(); }
  };
  stage.addEventListener('pointerup', up); stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', e => {
    e.preventDefault();
    if (e.shiftKey) nudge(0, 0, (e.deltaY || e.deltaX) * 0.02, 1);
    else nudge(0, 0, 0, Math.exp(-e.deltaY * 0.0008));
  }, { passive: false });
  addEventListener('resize', () => { S.demo.dirty = true; });
}

let enterView = null;   // wire()'s enter: leave the start screen for a view
wire();
syncFov();
requestAnimationFrame(tick);
power.start();
boot().then(() => {
  // URL switches for testing: ?demo&slope&outline&nosnow&alpha=0.4, ?photo=<url>
  const q = new URLSearchParams(location.search);
  if (q.has('demo')) enterView(() => setMode('demo'));
  if (q.has('debug')) { drawer.open(); showTab(q.get('debug') || 'help'); }
  if (q.has('photo')) fetch(q.get('photo')).then(r => r.blob()).then(b => loadPhoto(b)).then(() => { $('start').hidden = true; $('bar').hidden = false; });
  if (q.has('slope')) $('shade').children[1].click();
  if (q.has('outline')) $('cOutline').click();
  if (q.has('nosnow')) $('cSnow').click();
  if (q.has('alpha')) { $('alpha').value = q.get('alpha'); $('alpha').oninput({ target: $('alpha') }); }
  // a shared spot: ?spot=lat,lon&name=…&icon=…
  const shared = q.has('spot') && parseShare(location.href);
  if (shared) {
    addShared(shared);
    q.delete('spot'); q.delete('name'); q.delete('icon');
    try { history.replaceState(null, '', location.pathname + (q.size ? `?${q}` : '') + location.hash); } catch { /* stays in the address bar */ }
  }
}).catch(e => { startLoad(null); status(`Could not load the map: ${e.message}`, 'bad'); $('startErr').textContent = `Could not load the map: ${e.message}`; });
// Test hook: lets a headless run drive the app.
window.__ridgeline = { S, setMode, setViewpoint, proposeArea, startRoute, endRoute, updateRoute, network, onFix };
