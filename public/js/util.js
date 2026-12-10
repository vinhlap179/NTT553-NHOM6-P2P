/** Tiện ích dùng chung. */

export class Emitter {
  constructor() { this._h = new Map(); }
  on(ev, fn) {
    if (!this._h.has(ev)) this._h.set(ev, new Set());
    this._h.get(ev).add(fn);
    return () => this._h.get(ev)?.delete(fn);
  }
  emit(ev, ...args) {
    for (const fn of this._h.get(ev) || []) {
      try { fn(...args); } catch (e) { console.error(`[${ev}]`, e); }
    }
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const now = () => performance.now();

/** Chuỗi ngẫu nhiên an toàn (base64url) – dùng cho File-ID, clientId, token. */
export function randomId(bytes = 12) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const MB = 1024 * 1024;

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4);
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 2 : 1)} ${u[i - 1]}`;
}

/** Tốc độ theo MB/s (1 MB = 1.048.576 B) */
export const toMBps = bps => bps / MB;
export function formatRate(bps) {
  return Number.isFinite(bps) ? `${(bps / MB).toFixed(2)} MB/s` : '—';
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)} p ${Math.round(s % 60)} s`;
}

/** Gọi socket.io với ack + timeout, trả Promise. */
export function emitAck(socket, event, data, timeout = 8000) {
  return new Promise((resolve, reject) => {
    socket.timeout(timeout).emit(event, data, (err, res) => err ? reject(err) : resolve(res));
  });
}

export async function loadIceConfig() {
  try {
    const r = await fetch('/api/ice', { cache: 'no-store' });
    if (r.ok) return await r.json();
  } catch { /* rơi xuống cấu hình mặc định */ }
  return { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], hasTurn: false };
}
