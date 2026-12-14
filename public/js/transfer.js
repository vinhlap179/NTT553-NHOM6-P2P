/**
 * Giao thức truyền file P2P Song song (Swarm/BitTorrent-like).
 */
import { Emitter, randomId, now } from './util.js';
import { Sha256 } from './sha256.js';

export const KB = 1024;
export const DEFAULT_CHUNK_SIZE = 64 * KB;

// Giới hạn gói tin của DataChannel (Chrome/Brave ~256 KB) -> info và bitfield phải gửi theo đợt nhỏ.
const HASH_BATCH = 1500;    // 1500 hash * ~67 byte ~ 100 KB
const BITFIELD_BATCH = 20000;

export function sendInfo(channel, info) {
  const { pieceHashes = [], ...meta } = info;
  channel.send(JSON.stringify({ ...meta, hashesFollow: true }));
  for (let i = 0; i < pieceHashes.length; i += HASH_BATCH) {
    channel.send(JSON.stringify({ t: 'hashes', start: i, data: pieceHashes.slice(i, i + HASH_BATCH) }));
  }
}

export function sendBitfield(channel, bits) {
  if (bits.length === 0) return channel.send(JSON.stringify({ t: 'bitfield', start: 0, data: [] }));
  for (let i = 0; i < bits.length; i += BITFIELD_BATCH) {
    channel.send(JSON.stringify({ t: 'bitfield', start: i, data: bits.slice(i, i + BITFIELD_BATCH) }));
  }
}

// ======================================================================= SEEDER (NGƯỜI CÓ FILE GỐC)
export class FileSender extends Emitter {
  // (Giữ nguyên code FileSender cũ của bạn)
  constructor({ source, opts = {} }) {
    super();
    this.source = source;
    this.opts = opts;
    this.chunkSize = opts.chunkSize || DEFAULT_CHUNK_SIZE;
    this.totalChunks = Math.ceil(source.size / this.chunkSize);
    
    this.info = {
      t: 'info', id: randomId(6),
      name: source.name, size: source.size, mime: source.type,
      chunk: this.chunkSize, totalChunks: this.totalChunks
    };
    
    this.ctxs = new Map();
    this.pieceHashes = [];
    this.ready = false;
    this._computeHashes();
  }

  async _computeHashes() {
    for (let i = 0; i < this.totalChunks; i++) {
        const start = i * this.chunkSize;
        const end = Math.min(start + this.chunkSize, this.source.size);
        const buf = await this.source.read(start, end - start);
        const h = new Sha256();
        h.update(new Uint8Array(buf));
        this.pieceHashes.push(h.hex());
    }
    this.info.pieceHashes = this.pieceHashes;
    this.ready = true;
    this._broadcastInfo();
    this.emit('ready');
  }

  attach({ clientId, channel, pc }) {
    const ctx = { clientId, channel, pc, sent: 0 };
    this.ctxs.set(clientId, ctx);

    channel.addEventListener('open', () => {
        if (this.ready) this._sendInfo(ctx);
    });
    channel.addEventListener('message', e => this._onMessage(ctx, e));
    channel.addEventListener('close', () => { if (this.ctxs.get(clientId) === ctx) this.ctxs.delete(clientId); });
    
    if (channel.readyState === 'open' && this.ready) this._sendInfo(ctx);
  }

  _broadcastInfo() {
    for (const c of this.ctxs.values()) {
      try { this._sendInfo(c); } catch (e) { console.error('Gửi info lỗi:', e); }
    }
  }

  _sendInfo(ctx) {
    if (ctx.channel.readyState === 'open') {
        sendInfo(ctx.channel, this.info);
        sendBitfield(ctx.channel, new Array(this.totalChunks).fill(1));
    }
  }

  async _onMessage(ctx, e) {
    if (typeof e.data !== 'string') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }

    if (m.t === 'request') {
      const index = m.index;
      if (index < 0 || index >= this.totalChunks) return;

      const start = index * this.chunkSize;
      const end = Math.min(start + this.chunkSize, this.source.size);
      
      try {
        const buf = await this.source.read(start, end - start);
        ctx.channel.send(JSON.stringify({ t: 'piece', index }));
        ctx.channel.send(buf);
        ctx.sent += (end - start);
        this.emit('progress', ctx);
      } catch (err) {
        console.error("Lỗi đọc file để gửi mảnh:", err);
      }
    }
  }

  abortAll() {}
}

// ===================================================================== LEECHER (NGƯỜI TẢI FILE / SWARM NODE)
export class FileReceiver extends Emitter {
  constructor({ opts = {} } = {}) {
    super();
    this.opts = opts;
    this.state = 'waiting';
    this.info = null;
    this.sink = null;
    this.pieceSource = null; // [NEW] Dùng để đọc lại mảnh chia sẻ cho người khác
    
    this.myBitfield = [];
    this.peerBitfields = new Map();
    this.activeRequests = new Map(); // index mảnh -> peerId đang được hỏi
    this.lastRx = 0;
    this._lostAt = 0;
    this.interruptions = [];
    
    this.receivedBytes = 0;
    this.started = false;
    this.failed = false;
    this.queue = Promise.resolve();
    this.startTime = 0;
    
    this.channels = new Map();
    this.pendingPieces = new Map();
  }

  _setState(s, extra) { this.state = s; this.emit('state', s, extra); }

  // [NEW] Kiểm tra xem đã tải xong 100% chưa để làm Seeder
  isComplete() {
    return !!(this.info && this.myBitfield.length > 0 && this.receivedBytes === this.info.size);
  }

  attach(channel, peerId = 'sender') {
    this.channels.set(peerId, channel);
    channel.onmessage = e => this._onMessage(peerId, e);
    
    channel.addEventListener('close', () => {
        // Kênh cũ đóng muộn sau khi đã có kênh mới cùng peerId -> bỏ qua, đừng xoá nhầm kênh mới
        if (this.channels.get(peerId) !== channel) return;
        this.channels.delete(peerId);
        this.peerBitfields.delete(peerId);
        this.pendingPieces.delete(peerId);
        // Các yêu cầu đang bay tới peer này đã mất -> bỏ đánh dấu để xin lại (từ peer này khi nối lại, hoặc peer khác)
        for (const [idx, p] of [...this.activeRequests]) if (p === peerId) this.activeRequests.delete(idx);
        if (this.state === 'receiving') {
            if (this.channels.size === 0 && !this._lostAt) {
                this._lostAt = now();
                this.emit('interrupted', { receivedBytes: this.receivedBytes, total: this.info.size });
            }
            this._requestMissingPieces();   // thử xin từ peer khác nếu còn
        }
    });

    const onOpen = () => {
        // [NEW] Gửi info (chứa mã hash) cho peer mới để họ biết cách xác thực
        if (this.info) {
            sendInfo(channel, this.info);
        }
        // [NEW] Gửi bitfield hiện tại (những mảnh mình ĐÃ CÓ) để peer khác biết đường xin
        if (this.myBitfield.length > 0) {
            sendBitfield(channel, this.myBitfield);
        }
    };
    if (channel.readyState === 'open') onOpen(); else channel.addEventListener('open', onOpen);
  }

  start(sink) {
    if (!this.info || this.state === 'receiving') return;
    this.sink = sink;
    this.started = true;
    this.startTime = now();
    this._setState('receiving');
    this.lastRx = now();
    clearInterval(this._wd);
    this._wd = setInterval(() => {
        // Mạng treo mà không có sự kiện đóng kênh: 12 s không nhận được byte nào dù đang có yêu cầu chờ
        if (this.state === 'receiving' && this.activeRequests.size > 0 && now() - this.lastRx > 12000) {
            this.lastRx = now();
            this.activeRequests.clear();
            this.emit('stalled');
            this._requestMissingPieces();
        }
    }, 1000);
    this._requestMissingPieces();
  }

  async _onMessage(peerId, e) {
    if (e.data instanceof ArrayBuffer) {
        this.lastRx = now();
        const index = this.pendingPieces.get(peerId);
        if (index === undefined) return;
        this.pendingPieces.delete(peerId);
        await this._handlePieceReceived(peerId, index, e.data);
        return;
    }

    if (typeof e.data !== 'string') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }

    // [NEW] Trả lời yêu cầu xin mảnh từ Peer khác
    if (m.t === 'request') {
        await this._servePiece(peerId, m.index);
        return;
    }

    if (m.t === 'info') {
        if (this.started) return;
        if (m.hashesFollow) {
            // chờ đủ các đợt 'hashes' rồi mới coi là nhận xong info
            this._incoming = this._incoming || new Map();
            this._incoming.set(peerId, { meta: m, hashes: new Array(m.totalChunks), got: 0 });
            return;
        }
        this._acceptInfo(m);
    }
    else if (m.t === 'hashes') {
        const inc = this._incoming?.get(peerId);
        if (!inc || this.started) return;
        m.data.forEach((h, i) => {
            if (inc.hashes[m.start + i] === undefined) { inc.hashes[m.start + i] = h; inc.got++; }
        });
        if (inc.got >= inc.meta.totalChunks) {
            this._incoming.delete(peerId);
            const { hashesFollow, ...meta } = inc.meta;
            this._acceptInfo({ ...meta, pieceHashes: inc.hashes });
        }
    }
    else if (m.t === 'bitfield') {
        const start = m.start || 0;
        let bf = this.peerBitfields.get(peerId);
        if (!bf || start === 0) bf = [];
        for (let i = 0; i < m.data.length; i++) bf[start + i] = m.data[i];
        this.peerBitfields.set(peerId, bf);
        if (this._lostAt && this.state === 'receiving') {
            const outageMs = now() - this._lostAt;
            this._lostAt = 0;
            this.lastRx = now();
            this.interruptions.push({ receivedBytes: this.receivedBytes, outageMs });
            this.emit('resumed', { receivedBytes: this.receivedBytes, total: this.info.size, outageMs });
        }
        if (this.state === 'receiving') this._requestMissingPieces();
    }
    else if (m.t === 'have') {
        const bf = this.peerBitfields.get(peerId);
        if (bf) bf[m.index] = 1;
        if (this.state === 'receiving') this._requestMissingPieces();
    }
    else if (m.t === 'piece') {
        this.pendingPieces.set(peerId, m.index);
    }
  }

  _acceptInfo(m) {
    this.info = m;
    this.myBitfield = new Array(m.totalChunks).fill(0);
    this._setState('ready');
    this.emit('info', m);
  }

  // [NEW] Hàm phục vụ mảnh cho Peer khác (Đọc từ ổ cứng/RAM trả về)
  async _servePiece(peerId, index) {
    if (!this.pieceSource || typeof this.pieceSource.read !== 'function') return;
    if (!this.myBitfield[index]) return; // Không có mảnh này thì thôi
    
    const channel = this.channels.get(peerId);
    if (!channel || channel.readyState !== 'open') return;

    const start = index * this.info.chunk;
    const end = Math.min(start + this.info.chunk, this.info.size);
    
    try {
        const buf = await this.pieceSource.read(start, end - start);
        if (channel.readyState === 'open') {
            channel.send(JSON.stringify({ t: 'piece', index }));
            channel.send(buf);
        }
    } catch (err) {
        console.error("Lỗi khi chia sẻ lại mảnh:", err);
    }
  }

  async _handlePieceReceived(peerId, index, arrayBuffer) {
    if (this.failed || this.myBitfield[index] === 1) return;

    const u8 = new Uint8Array(arrayBuffer);
    const h = new Sha256();
    h.update(u8);
    const hash = h.hex();
    
    if (hash !== this.info.pieceHashes[index]) {
        console.warn(`Mảnh ${index} từ ${peerId} bị lỗi hash! Hủy và xin lại từ nguồn khác.`);
        // Ghi nhớ peer đã gửi mảnh sai để không xin lại từ chính nó
        if (!this.badSources) this.badSources = new Map();
        const bad = this.badSources.get(index) || new Set();
        bad.add(peerId);
        this.badSources.set(index, bad);
        this.activeRequests.delete(index);
        this._requestMissingPieces();
        return;
    }

    const position = index * this.info.chunk;
    this.queue = this.queue.then(async () => {
        await this.sink.write(u8, position);
        this.myBitfield[index] = 1;
        this.receivedBytes += u8.byteLength;
        this.activeRequests.delete(index);
        
        this.emit('progress', this.receivedBytes, this.info.size);
        this._broadcastHave(index);

        if (this.receivedBytes === this.info.size) {
            this._finish();
        } else {
            this._requestMissingPieces();
        }
    }).catch(err => this._fail(err));
  }

  _requestMissingPieces() {
    if (this.state !== 'receiving') return;
    const MAX_CONCURRENT = 20;
    if (this.activeRequests.size >= MAX_CONCURRENT) return;

    // Đếm số yêu cầu đang bay tới từng peer để chia đều tải giữa các nguồn
    const load = new Map();
    for (const p of this.activeRequests.values()) load.set(p, (load.get(p) || 0) + 1);

    for (let i = 0; i < this.info.totalChunks; i++) {
        if (this.myBitfield[i] !== 0 || this.activeRequests.has(i)) continue;

        let best = null;
        for (const [peerId, bf] of this.peerBitfields.entries()) {
            if (bf[i] !== 1) continue;
            const ch = this.channels.get(peerId);
            if (!ch || ch.readyState !== 'open') continue;
            if (this.badSources?.get(i)?.has(peerId)) continue;   // peer này từng gửi mảnh sai
            if (best === null || (load.get(peerId) || 0) < (load.get(best) || 0)) best = peerId;
        }
        if (best === null) continue;

        this.channels.get(best).send(JSON.stringify({ t: 'request', index: i }));
        this.activeRequests.set(i, best);
        load.set(best, (load.get(best) || 0) + 1);
        if (this.activeRequests.size >= MAX_CONCURRENT) break;
    }
  }

  _broadcastHave(index) {
    const msg = JSON.stringify({ t: 'have', index });
    for (const channel of this.channels.values()) {
        if (channel.readyState === 'open') channel.send(msg);
    }
  }

  async _finish() {
    clearInterval(this._wd);
    this._setState('verifying');
    try {
        const result = await this.sink.close();
        
        // [NEW] Kích hoạt chế độ Seeder nếu Sink hỗ trợ đọc lại
        if (typeof this.sink.read === 'function') {
            this.pieceSource = this.sink;
            this.emit('seeding', { info: this.info });
        }
        
        this._setState('done');
        this.emit('complete', { blob: result.blob });
    } catch (e) {
        this._fail(e);
    }
  }

  _fail(err) {
    if (this.failed) return;
    this.failed = true;
    clearInterval(this._wd);
    this._setState('error', { error: err });
    this.emit('error', err);
  }
}