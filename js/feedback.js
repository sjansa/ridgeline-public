// feedback.js -- beta testers' notes, snapshots and screenshots, emailed to support.
//
// In the iOS app the report goes straight out through Resend (ios/App/App/FeedbackPlugin.swift); a
// report that cannot go out yet is kept on the phone and sent once there is a connection. An iOS
// build without the Resend key, the Android app and the web version open the phone's mail app (or a
// mailto: link) instead, and the tester presses Send.

import { APP_NAME } from './runlog.js?v=1216.1843-d863677';

export const FEEDBACK_EMAIL = 'support@lstsoftware-llc.com';
export const MAX_SHOTS = 6;
const MAX_SIDE = 2000;        // screenshots are shrunk to this many pixels on the long side
const MAILTO_BODY = 1800;     // longest body a mailto: link carries reliably

const native = () => !!window.Capacitor?.PluginHeaders?.some(h => h.name === 'Feedback');
const ios = () => native() && window.Capacitor.getPlatform?.() === 'ios';
const call = (m, o = {}) => window.Capacitor.nativePromise('Feedback', m, o);

/** Re-encode a picked picture as a JPEG no larger than MAX_SIDE. Returns {blob, url}. */
export async function shrink(file) {
  const img = new Image(), src = URL.createObjectURL(file);
  try {
    img.src = src;
    await img.decode();
    const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(done => c.toBlob(done, 'image/jpeg', 0.85));
    if (!blob) throw new Error('That picture could not be read.');
    return { blob, url: URL.createObjectURL(blob) };
  } finally { URL.revokeObjectURL(src); }
}

const base64 = blob => new Promise((done, fail) => {
  const r = new FileReader();
  r.onload = () => done(String(r.result).split(',')[1]);
  r.onerror = () => fail(r.error);
  r.readAsDataURL(blob);
});
const b64text = s => base64(new Blob([s], { type: 'text/plain' }));

/** {direct: true when reports go straight out, pending: reports waiting to be sent} */
export async function feedbackStatus() {
  if (!ios()) return { direct: false, pending: 0 };
  try { const r = await call('status'); return { direct: !!r.configured, pending: r.pending || 0 }; } catch { return { direct: false, pending: 0 }; }
}

/** Send what is waiting. Returns the number still waiting. */
export async function flushFeedback() {
  if (!ios()) return 0;
  try { return (await call('flush')).pending || 0; } catch { return 0; }
}

/**
 * Send a report. shots: [{blob}] JPEGs; files: [{filename, text}] text attachments (readings).
 * mail: true opens the phone's mail app instead of sending directly.
 * Resolves {via, sent, pending, dropped}:
 *   via: 'direct' (sent), 'queued' (kept on the phone for later), 'mail' (a mail message was
 *        opened), 'share' (the share sheet was opened instead)
 *   sent: true or false where known, null where the phone does not say
 *   dropped: pictures that could not be attached (a browser's mail link carries none)
 */
export async function sendFeedback({ notes, shots = [], files = [], details, version, mail = false }) {
  const subject = `${APP_NAME} feedback (version ${version})`;
  const text = `${notes.trim()}\n\n--- app details ---\n${details}\n`;
  files = files.filter(f => f.text);
  if (ios()) {
    const att = [
      ...await Promise.all(shots.map(async (s, i) => ({ filename: s.name || `screenshot-${i + 1}.jpg`, content: await base64(s.blob) }))),
      ...await Promise.all(files.map(async f => ({ filename: f.filename, content: await b64text(f.text) }))),
    ];
    const st = await feedbackStatus();
    if (st.direct && !mail) {
      const r = await call('send', { subject, text, attachments: att });
      return r.sent ? { via: 'direct', sent: true, pending: r.pending || 0, dropped: 0 }
        : { via: 'queued', sent: false, pending: r.pending || 1, error: r.error, dropped: 0 };
    }
    const r = await call('compose', { subject, text, attachments: att });
    return { via: r?.via || 'mail', sent: r?.sent ?? null, pending: st.pending, dropped: 0 };
  }
  // Android's mail intent carries pictures only, so the readings go in the text
  const long = `${text}${files.map(f => `\n--- ${f.filename} ---\n${f.text}\n`).join('')}`;
  if (native()) {
    const images = await Promise.all(shots.map(s => base64(s.blob)));
    const r = await call('send', { to: FEEDBACK_EMAIL, subject, body: long, images });
    return { via: r?.via || 'mail', sent: r?.sent ?? null, pending: 0, dropped: 0 };
  }
  // the web: a mail link carries no attachments; the share sheet can pass them to a mail app
  const fl = [...shots.map((s, i) => new File([s.blob], s.name || `screenshot-${i + 1}.jpg`, { type: 'image/jpeg' })),
    ...files.map(f => new File([f.text], f.filename, { type: 'text/plain' }))];
  if (fl.length && navigator.canShare?.({ files: fl })) {
    try {
      await navigator.share({ title: subject, text: `Send to: ${FEEDBACK_EMAIL}\n\n${text}`, files: fl });
      return { via: 'share', sent: null, pending: 0, dropped: 0 };
    } catch (e) {
      if (e.name === 'AbortError') return { via: 'share', sent: false, pending: 0, dropped: 0 };
    }
  }
  const short = long.length > MAILTO_BODY ? `${long.slice(0, MAILTO_BODY)}…` : long;
  location.href = `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(short)}`;
  return { via: 'mail', sent: null, pending: 0, dropped: shots.length };
}
