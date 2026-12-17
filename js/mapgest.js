// mapgest.js -- fingers and mouse on a framed map (the video's framing screen, the map viewer):
// one finger drags; two pinch and turn, or tilt when both slide up or down together; a mouse
// wheel zooms, Shift-drag turns.

/**
 * cv: the canvas. o: {on() (whether gestures count now), center() -> {x, y} (what Shift-drag turns about),
 * move(from, to, scale, turn) (canvas points, zoom factor, radians), tilt(d) (radians)}.
 * Returns a function that forgets any fingers still down.
 */
export function wireMapGestures(cv, o) {
  const ptrs = new Map();
  let two = null;            // what a two-finger gesture turned out to be: 'tilt' or 'pinch'
  cv.onpointerdown = e => {
    if (!o.on()) return;
    cv.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.offsetX, y: e.offsetY, mx: 0, my: 0 });
    two = null; for (const p of ptrs.values()) p.mx = p.my = 0;
  };
  cv.onpointermove = e => {
    const p = ptrs.get(e.pointerId); if (!p || !o.on()) return;
    const q = { x: e.offsetX, y: e.offsetY };
    if (ptrs.size === 1) {
      if (e.shiftKey) {
        const c = o.center();
        o.move(c, c, 1, Math.atan2(q.y - c.y, q.x - c.x) - Math.atan2(p.y - c.y, p.x - c.x));
      } else o.move(p, q, 1, 0);
    } else if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()], r = a === p ? b : a;
      p.mx += q.x - p.x; p.my += q.y - p.y;
      if (!two && Math.hypot(p.mx, p.my) + Math.hypot(r.mx, r.my) > 14) {
        // both fingers sliding the same way up or down, side by side: tilt; anything else: pinch and turn
        const vert = f => Math.abs(f.my) > 2 * Math.abs(f.mx) && Math.abs(f.my) > 4;
        two = vert(p) && vert(r) && Math.sign(p.my) === Math.sign(r.my) && Math.abs(p.y - r.y) < Math.abs(p.x - r.x) ? 'tilt' : 'pinch';
      }
      if (two === 'tilt') o.tilt(-(q.y - p.y) * 0.004);
      else if (two) {
        const mid0 = { x: (p.x + r.x) / 2, y: (p.y + r.y) / 2 }, mid1 = { x: (q.x + r.x) / 2, y: (q.y + r.y) / 2 };
        const d0 = Math.hypot(p.x - r.x, p.y - r.y), d1 = Math.hypot(q.x - r.x, q.y - r.y);
        o.move(mid0, mid1, d0 > 4 ? d1 / d0 : 1, Math.atan2(q.y - r.y, q.x - r.x) - Math.atan2(p.y - r.y, p.x - r.x));
      }
    }
    p.x = q.x; p.y = q.y;
  };
  cv.onpointerup = cv.onpointercancel = e => { ptrs.delete(e.pointerId); if (ptrs.size < 2) two = null; };
  cv.onwheel = e => {
    e.preventDefault(); if (!o.on()) return;
    const at = { x: e.offsetX, y: e.offsetY };
    o.move(at, at, Math.exp(-e.deltaY / 400), 0);
  };
  return () => { ptrs.clear(); two = null; };
}
