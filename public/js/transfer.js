/**
 * Giao thức truyền file qua RTCDataChannel (ordered, reliable).
 *
 * ┌─ Kênh điều khiển: JSON (string)            ┌─ Kênh dữ liệu: nhị phân (ArrayBuffer)
 * │  S→R  info    {id,name,size,mime,chunk,hash}│  S→R  chunk liên tiếp, không header
 * │  S→R  end     {id,hash}                     │       (kênh ordered nên thứ tự được đảm bảo;
 * │  R→S  request {id,offset}  (bắt đầu/resume) │        vị trí = offset đã commit + số byte đã nhận)
 * │  R→S  ack     {offset}     (đã ghi xong)    │
 * │  R→S  done    {id,ok,hash,stats}            │
 * │  R→S  abort                                  │
 *
 * KIỂM SOÁT LUỒNG (2 tầng):
 *  Tầng 1 – bộ đệm gửi cục bộ: dừng khi channel.bufferedAmount > HIGH_WATER, chạy lại khi sự kiện
 *           'bufferedamountlow' (ngưỡng LOW_WATER). Tránh nhồi hàng trăm MB vào hàng đợi SCTP của trình duyệt.
 *  Tầng 2 – cửa sổ ACK đầu-cuối: số byte "đã gửi nhưng người nhận chưa ghi xong" không vượt WINDOW.
 *           Người nhận chỉ ACK sau khi ghi chunk xuống sink (đĩa) → người nhận chậm sẽ làm người gửi chậm lại,
 *           RAM phía nhận luôn bị chặn trên bởi WINDOW.
 *
 * CHỊU LỖI: nếu kênh đứt giữa chừng, người nhận giữ nguyên trạng thái (offset đã ghi + trạng thái băm),
 *           kết nối lại rồi gửi request{offset} → người gửi tiếp tục từ đúng offset đó.
 */
import { Emitter, randomId, now } from './util.js';
import { Sha256 } from './sha256.js';

export const KB = 1024;
export const DEFAULT_OPTS = {
  chunkSize: 64 * KB,
  highWater: 1024 * KB,       // dừng gửi khi bufferedAmount vượt mức này
  lowWater: 256 * KB,         // chạy tiếp khi hạ xuống mức này (đặt qua bufferedAmountLowThreshold)
  window: 8 * 1024 * KB,      // tối đa 8 MB chưa được ACK
  ackEvery: 512 * KB,         // người nhận ACK sau mỗi 512 KB đã ghi
  readBlock: 1024 * KB,       // đọc file theo khối 1 MB rồi cắt thành chunk
  hash: true,
  rateLimit: 0,               // byte/s; 0 = không giới hạn (chỉ dùng để mô phỏng mạng yếu khi benchmark)
  stallMs: 12000,             // người nhận coi là "đứng" nếu không có byte nào trong 12 s
};

const ABORTED = Symbol('aborted');

/** Chunk không được vượt maxMessageSize mà hai bên đã thương lượng trong SDP. */
export function effectiveChunk(requested, pc) {
  const max = pc?.sctp?.maxMessageSize;
  const limit = Number.isFinite(max) && max > 0 ? max : 64 * KB;
  return Math.max(1 * KB, Math.min(requested, limit, 256 * KB));
}

// ======================================================================= SENDER
export class FileSender extends Emitter {
  /** @param {{source:any, opts?:object}} o */
  constructor({ source, opts = {} }) {
    super();
    this.source = source;
    this.opts = { ...DEFAULT_OPTS, ...opts };
    this.info = {
      t: 'info', id: randomId(6),
      name: source.name, size: source.size, mime: source.type,
      chunk: this.opts.chunkSize, hash: null, hashing: this.opts.hash,
    };
    this.ctxs = new Map(); // clientId -> ctx
    this.hashReady = new Promise(r => { this._hashResolve = r; });
    if (!this.opts.hash) this._hashResolve(null);
  }

  /** Băm SHA-256 toàn bộ file một lần (nền), kết quả dùng cho mọi người nhận. */
  async computeHash(onProgress) {
    if (!this.opts.hash) return null;
    const h = new Sha256();
    const B = 4 * 1024 * KB;
    for (let o = 0; o < this.source.size; o += B) {
      const len = Math.min(B, this.source.size - o);
      h.update(new Uint8Array(await this.source.read(o, len)));
      onProgress?.(o + len, this.source.size);
    }
    const hex = h.hex();
    this.info.hash = hex;
    this.info.hashing = false;
    this._hashResolve(hex);
    this._broadcastInfo();
    return hex;
  }

  /** Bắt đầu một "lượt" truyền mới (dùng cho benchmark: đổi chunk size rồi truyền lại). */
  newRun(patch = {}) {
    Object.assign(this.opts, patch);
    this.info = { ...this.info, id: randomId(6), chunk: this.opts.chunkSize, run: (this.info.run || 0) + 1 };
    this._broadcastInfo();
  }

  _broadcastInfo() { for (const c of this.ctxs.values()) this._sendInfo(c); }

  _sendInfo(ctx) {
    if (ctx.channel.readyState === 'open') ctx.channel.send(JSON.stringify(this.info));
  }

  /** Gắn một DataChannel (của một người nhận) vào bộ gửi. Gọi ngay khi tạo channel. */
  attach({ clientId, channel, pc }) {
    const old = this.ctxs.get(clientId);
    if (old) { old.token = null; old.wake?.(); }
    const ctx = {
      clientId, channel, pc, token: null, wake: null,
      sent: 0, acked: old ? old.acked : 0,
      pauses: { buffer: 0, window: 0 }, maxBuffered: 0,
      startedAt: 0, resumes: old ? old.resumes : 0,
    };
    this.ctxs.set(clientId, ctx);

    channel.addEventListener('open', () => this._sendInfo(ctx));
    channel.addEventListener('message', e => this._onMessage(ctx, e));
    channel.addEventListener('bufferedamountlow', () => ctx.wake?.());
    channel.addEventListener('close', () => { ctx.token = null; ctx.wake?.(); this.emit('closed', ctx); });
    if (channel.readyState === 'open') this._sendInfo(ctx);
    return ctx;
  }

  _onMessage(ctx, e) {
    if (typeof e.data !== 'string') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }

    if (m.t === 'request') {
      if (m.id !== this.info.id) return this._sendInfo(ctx); // người nhận giữ info cũ
      const offset = Number(m.offset) || 0;
      if (offset < 0 || offset > this.source.size) return;
      if (offset > 0) ctx.resumes++;
      this._start(ctx, offset);
    } else if (m.t === 'ack') {
      ctx.acked = Math.max(ctx.acked, Number(m.offset) || 0);
      ctx.wake?.();
      this.emit('progress', ctx);
    } else if (m.t === 'done') {
      this.emit('done', ctx, m);
    } else if (m.t === 'abort') {
      ctx.token = null; ctx.wake?.();
      this.emit('aborted', ctx);
    }
  }

  _start(ctx, offset) {
    const token = ctx.token = {};
    ctx.sent = ctx.acked = offset;
    ctx.startedAt = now();
    if (offset === 0) { ctx.pauses = { buffer: 0, window: 0 }; ctx.maxBuffered = 0; ctx.resumes = 0; }
    this.emit('start', ctx, offset);
    this._pump(ctx, token, offset).then(
      () => this.emit('sent', ctx),
      err => { if (err !== ABORTED) this.emit('error', ctx, err); }
    );
  }

  async _gate(ctx, token) {
    const { channel: ch } = ctx, o = this.opts;
    for (;;) {
      if (ctx.token !== token) throw ABORTED;
      if (ch.readyState !== 'open') throw ABORTED;
      const bufOk = ch.bufferedAmount <= o.highWater;
      const winOk = ctx.sent - ctx.acked < o.window;
      if (bufOk && winOk) return;
      if (!bufOk) ctx.pauses.buffer++; else ctx.pauses.window++;
      // Đợi 'bufferedamountlow' hoặc ACK mới (ctx.wake); timeout 250 ms phòng trình duyệt bỏ lỡ sự kiện.
      await new Promise(res => {
        const t = setTimeout(res, 250);
        ctx.wake = () => { clearTimeout(t); res(); };
      });
    }
  }

  async _pump(ctx, token, offset) {
    const { source, opts } = this, ch = ctx.channel;
    const size = source.size;
    const chunk = effectiveChunk(this.info.chunk, ctx.pc);
    const block = Math.max(chunk, Math.floor(opts.readBlock / chunk) * chunk);

    let pos = offset;
    let next = pos < size ? source.read(pos, Math.min(block, size - pos)) : null;

    while (pos < size) {
      const blockLen = Math.min(block, size - pos);
      const buf = await next;                       // khối hiện tại
      const np = pos + blockLen;
      next = np < size ? source.read(np, Math.min(block, size - np)) : null; // đọc trước khối kế (prefetch)

      for (let o = 0; o < blockLen; o += chunk) {
        if (ch.bufferedAmount > opts.highWater || ctx.sent - ctx.acked >= opts.window) {
          await this._gate(ctx, token);
        } else if (ctx.token !== token || ch.readyState !== 'open') throw ABORTED;

        const len = Math.min(chunk, blockLen - o);
        ch.send(new Uint8Array(buf, o, len));
        ctx.sent += len;
        if (opts.rateLimit > 0) {
          const ahead = (ctx.sent - offset) / opts.rateLimit * 1000 - (now() - ctx.startedAt);
          if (ahead > 5) await new Promise(r => setTimeout(r, ahead));
        }
        if (ch.bufferedAmount > ctx.maxBuffered) ctx.maxBuffered = ch.bufferedAmount;
      }
      pos = np;
      this.emit('progress', ctx);
    }

    const hash = await this.hashReady;
    if (ctx.token !== token || ch.readyState !== 'open') throw ABORTED;
    ch.send(JSON.stringify({ t: 'end', id: this.info.id, size, hash }));
  }

  abortAll() { for (const c of this.ctxs.values()) { c.token = null; c.wake?.(); } }
}

// ===================================================================== RECEIVER
export class FileReceiver extends Emitter {
  /** @param {{opts?:object}} o */
  constructor({ opts = {} } = {}) {
    super();
    this.opts = { ...DEFAULT_OPTS, ...opts };
    this.state = 'waiting';  // waiting → ready → receiving ⇄ interrupted → verifying → done | error
    this.info = null;
    this.sink = null;
    this.channel = null;
    this.autoSink = null;    // (info) => sink  : dùng khi benchmark để tự động nhận
    this._reset();
  }

  _reset() {
    this.committed = 0;     // số byte đã ghi xong, theo đúng thứ tự
    this.received = 0;      // số byte đã nhận từ kênh (≥ committed)
    this.lastAck = 0;
    this.queue = Promise.resolve();
    this.hasher = null;
    this.t0 = 0; this.tEnd = 0; this.lastRx = 0;
    this.interruptions = [];
    this.lostAt = 0;
    this.started = false;
    this.failed = false;
    this.windowPeak = 0;
  }

  _setState(s, extra) { this.state = s; this.emit('state', s, extra); }

  /** Gắn DataChannel mới (lần đầu hoặc sau khi tái kết nối). */
  attach(channel) {
    if (this.channel && this.channel !== channel) {
      this.channel.onmessage = null; // bỏ kênh cũ
    }
    this.channel = channel;
    channel.onmessage = e => this._onMessage(e);
    channel.addEventListener('close', () => {
      if (this.channel !== channel) return;
      if (this.state === 'receiving') {
        this.lostAt = now();
        this.lastRxAtLoss = this.lastRx;
        this._setState('interrupted');
      }
    });
    const onOpen = () => {
      if (this.started && (this.state === 'interrupted' || this.state === 'receiving')) {
        this._resume();
      }
    };
    if (channel.readyState === 'open') onOpen(); else channel.addEventListener('open', onOpen);
  }

  /** Người dùng bấm "Tải xuống": truyền vào sink đã chọn (đĩa/bộ nhớ). */
  start(sink) {
    if (!this.info || this.state === 'receiving') return;
    this.sink = sink;
    this._reset();
    this.started = true;
    if (this.opts.hash && (this.info.hash || this.info.hashing)) this.hasher = new Sha256();
    this._setState('receiving');
    this.lastRx = now();
    this._startWatchdog();
    this._request(0);
  }

  _request(offset) {
    if (this.channel?.readyState === 'open') {
      this.channel.send(JSON.stringify({ t: 'request', id: this.info.id, offset }));
    }
  }

  async _resume() {
    await this.queue;                   // chờ ghi nốt các chunk đã nhận trước khi đứt
    if (this.failed) return;
    if (this.lostAt) {
      const t = now();
      this.interruptions.push({
        at: this.lostAt, offset: this.committed,
        ms: t - this.lostAt,                                  // thời gian dựng lại kết nối (sau khi phát hiện)
        outageMs: t - (this.lastRxAtLoss || this.lostAt),     // từ byte cuối cùng nhận được đến khi truyền tiếp
      });
      this.lostAt = 0;
    }
    this.received = this.committed;
    this.lastRx = now();
    this._setState('receiving', { resumed: true });
    this._request(this.committed);      // xin tiếp từ đúng offset đã ghi
  }

  /** Tầng kết nối báo: kênh vừa mất -> ghi nhận thời điểm gián đoạn (để đo thời gian phục hồi). */
  markLost() {
    if (this.state === 'receiving' && !this.lostAt) {
      this.lostAt = now();
      this.lastRxAtLoss = this.lastRx;
      this._setState('interrupted');
    }
  }

  _startWatchdog() {
    clearInterval(this._wd);
    this._wd = setInterval(() => {
      if (this.state === 'receiving' && now() - this.lastRx > this.opts.stallMs) {
        this.lastRx = now();
        this.emit('stalled');           // tầng trên sẽ buộc kết nối lại
      }
    }, 1000);
  }

  _onMessage(e) {
    if (e.data instanceof ArrayBuffer) return this._onChunk(e.data);
    if (typeof e.data !== 'string') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }

    if (m.t === 'info') {
      const same = this.info && this.info.id === m.id;
      if (!same && this.state === 'receiving') {
        if (!this.autoSink) return this._fail(new Error('Người gửi đổi file giữa chừng'));
        // chế độ benchmark: người gửi bỏ lượt cũ và bắt đầu lượt mới
        clearInterval(this._wd);
        try { this.sink?.abort(); } catch {}
      }
      this.info = m;
      if (!same) {
        this._reset();
        this._setState('ready');
      }
      this.emit('info', m, same);
      if (!same && this.autoSink && m.run != null) this.start(this.autoSink(m));
    } else if (m.t === 'end') {
      this.queue = this.queue.then(() => this._finish(m));
    } else if (m.t === 'err') {
      this._fail(new Error(m.message || 'Người gửi báo lỗi'));
    }
  }

  _onChunk(buf) {
    if (this.state !== 'receiving' || this.failed) return;
    if (!this.t0) this.t0 = now();
    this.lastRx = now();
    this.received += buf.byteLength;
    if (this.received > this.info.size) return this._fail(new Error('Nhận vượt dung lượng đã khai báo'));
    const pending = this.received - this.committed;
    if (pending > this.windowPeak) this.windowPeak = pending;

    const u8 = new Uint8Array(buf);
    this.queue = this.queue.then(async () => {
      if (this.failed) return;
      const pos = this.committed;
      this.hasher?.update(u8);
      await this.sink.write(u8, pos);
      this.committed += u8.byteLength;
      if (this.committed - this.lastAck >= this.opts.ackEvery || this.committed === this.info.size) {
        this.lastAck = this.committed;
        if (this.channel?.readyState === 'open') {
          this.channel.send(JSON.stringify({ t: 'ack', offset: this.committed }));
        }
      }
      this.emit('progress', this.committed, this.info.size);
    }).catch(err => this._fail(err));
  }

  async _finish(m) {
    if (this.failed || this.state !== 'receiving') return;
    this.tEnd = now();
    this._setState('verifying');
    clearInterval(this._wd);

    const ok = { size: this.committed === this.info.size, hash: null };
    let localHash = null, expected = m.hash || this.info.hash || null;
    if (this.hasher) {
      localHash = this.hasher.hex();
      ok.hash = expected ? localHash === expected : null; // null = người gửi tắt băm
    }
    let result = {};
    try { result = await this.sink.close(); } catch (e) { return this._fail(e); }

    const durationMs = this.tEnd - this.t0;
    const report = {
      name: this.info.name, size: this.info.size, chunk: this.info.chunk,
      sizeOk: ok.size, hashOk: ok.hash, localHash, expectedHash: expected,
      durationMs, avgBps: this.info.size / (durationMs / 1000),
      interruptions: this.interruptions, windowPeak: this.windowPeak,
      sink: this.sink.kind,
      ...(this.reportExtra ? this.reportExtra() : {}),
    };
    const good = ok.size && ok.hash !== false;
    if (this.channel?.readyState === 'open') {
      this.channel.send(JSON.stringify({ t: 'done', id: this.info.id, ok: good, report }));
    }
    this._setState(good ? 'done' : 'error', { report, blob: result.blob });
    this.emit(good ? 'complete' : 'error', good ? { report, blob: result.blob } : new Error(
      ok.size ? 'SHA-256 KHÔNG khớp – file bị hỏng' : 'Thiếu dữ liệu'));
  }

  _fail(err) {
    if (this.failed) return;
    this.failed = true;
    clearInterval(this._wd);
    try { this.sink?.abort(); } catch {}
    this._setState('error', { error: err });
    this.emit('error', err);
  }

  cancel() {
    clearInterval(this._wd);
    if (this.channel?.readyState === 'open') this.channel.send(JSON.stringify({ t: 'abort' }));
    this.failed = true;
    try { this.sink?.abort(); } catch {}
    this._setState('waiting');
  }
}
