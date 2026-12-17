// geoloc.js -- in the iOS app, the phone's location straight from iOS (GeoPlugin.swift) in place of
// the web view's own. The web view asks a second time, as a website called "localhost", after the
// person has already allowed the app; this way only the app's own question is asked.
// navigator.geolocation is replaced, so everything that uses it carries on unchanged.

const HAS = () => !!window.Capacitor?.nativeCallback && !!window.Capacitor.PluginHeaders?.some(h => h.name === 'Geo');

export function useNativeLocation() {
  if (!HAS()) return false;
  const C = window.Capacitor, watches = new Map();
  let next = 1;
  const stop = id => {
    const w = watches.get(id); if (!w) return;
    watches.delete(id); clearTimeout(w.timer);
    C.nativePromise('Geo', 'clear', { id }).catch(() => {});
  };
  const watch = (ok, err, o = {}, once = false) => {
    const id = next++, w = { timer: 0 };
    const arm = () => {
      clearTimeout(w.timer);
      if (Number.isFinite(o.timeout)) w.timer = setTimeout(() => { if (once) stop(id); err?.({ code: 3, message: 'No position in time.' }); }, o.timeout);
    };
    watches.set(id, w);
    arm();
    C.nativeCallback('Geo', 'watch', { id }, r => {
      if (!watches.has(id) || !r) return;
      if (r.code) { clearTimeout(w.timer); if (once) stop(id); err?.({ code: r.code, message: r.message || '' }); return; }
      if (once) stop(id); else arm();
      ok({ timestamp: r.t, coords: { latitude: r.lat, longitude: r.lon, accuracy: r.acc, altitude: r.alt ?? null, altitudeAccuracy: r.altAcc ?? null, heading: r.heading ?? null, speed: r.speed ?? null } });
    });
    return id;
  };
  const geo = {
    watchPosition: (ok, err, o) => watch(ok, err, o),
    getCurrentPosition: (ok, err, o) => { watch(ok, err, o, true); },
    clearWatch: stop,
  };
  Object.defineProperty(navigator, 'geolocation', { configurable: true, get: () => geo });
  return true;
}
