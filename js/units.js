// units.js -- metric or imperial for everything the app shows (Menu > Look). The first time,
// it goes by the phone's region: imperial for the US, Liberia and Myanmar.

const KEY = 'ridgeline.units';
const FT = 3.28084, MI = 1609.344;

export function defaultUnits(lang = globalThis.navigator?.language) {
  let region = null;
  try { region = new Intl.Locale(lang).maximize().region; } catch { /* none */ }
  return ['US', 'LR', 'MM'].includes(region) ? 'imperial' : 'metric';
}

let current = null;
export function units() {
  if (current) return current;
  try { current = localStorage.getItem(KEY); } catch { /* not kept */ }
  if (current !== 'metric' && current !== 'imperial') current = defaultUnits();
  return current;
}
export function setUnits(u) {
  current = u === 'imperial' ? 'imperial' : 'metric';
  try { localStorage.setItem(KEY, current); } catch { /* this session only */ }
}
const imp = () => units() === 'imperial';

/** A height or a height difference: "3,250 ft" / "991 m". */
export const fmtHeight = m => (imp() ? `${Math.round(m * FT).toLocaleString()} ft` : `${Math.round(m).toLocaleString()} m`);
/** A peak's height in a label: 10,561' / 3,219 m. */
export const fmtElev = m => (imp() ? `${Math.round(m * FT).toLocaleString()}'` : `${Math.round(m).toLocaleString()} m`);
/** A distance on the hill: short ones rounded (to 10 m or 50 ft), long ones in km or miles. */
export function fmtDist(m) {
  if (imp()) {
    const ft = m * FT;
    return ft >= 1000 ? `${(m / MI).toFixed(1)} mi` : `${Math.max(50, Math.round(ft / 50) * 50)} ft`;
  }
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.max(10, Math.round(m / 10) * 10)} m`;
}
/** A long distance (a day's skiing): "3.7 mi" / "6.0 km". */
export const fmtKm = m => (imp() ? `${(m / MI).toFixed(1)} mi` : `${(m / 1000).toFixed(1)} km`);
/** A speed: "33 mph" / "53 km/h". */
export const fmtSpeed = v => (imp() ? `${Math.round(v * 2.236936)} mph` : `${Math.round(v * 3.6)} km/h`);
