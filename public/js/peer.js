/**
 * Lớp kết nối WebRTC: signaling qua Socket.io + RTCPeerConnection + RTCDataChannel.
 *
 *  - SenderHub:    người gửi, mỗi người nhận có một RTCPeerConnection riêng (theo clientId).
 *  - ReceiverLink: người nhận, tự động nối lại (backoff) khi ICE failed / mất kênh / sender online lại.
 *
 * Mọi gói signaling mang theo "cid" (mã của lần kết nối) để bỏ qua các ICE candidate muộn
 * thuộc về kết nối cũ sau khi đã tái kết nối.
 */
import { Emitter, randomId, emitAck } from './util.js';

export const LOW_WATER = 256 * 1024;       // bufferedAmountLowThreshold
export const DC_LABEL = 'file';

export function rtcConfig(ice, forceRelay) {
  return {
    iceServers: ice.iceServers,
    iceTransportPolicy: forceRelay ? 'relay' : 'all',
  };
}

function setupChannel(ch) {
  ch.binaryType = 'arraybuffer';
  ch.bufferedAmountLowThreshold = LOW_WATER;
  return ch;
}

// ====================================================================== SENDER
export class SenderHub extends Emitter {
  /**
   * @param {{socket:any, ice:any, forceRelay?:boolean}} o
   */
  constructor({ socket, ice, forceRelay = false }) {
    super();
    this.socket = socket;
    this.ice = ice;
    this.forceRelay = forceRelay;
    this.token = randomId(24);
    this.fileId = null;
    this.peers = new Map(); // clientId -> peer
    this._bind();
  }

  async start(meta, options = {}) {
    this.meta = meta;
    this.options = options;
    if (!this.socket.connected) await new Promise(r => this.socket.once('connect', r));
    const res = await this._create();
    if (!res.ok) throw new Error(res.error || 'Không tạo được phiên');
    this.fileId = res.fileId;
    // Rớt signaling rồi tự nối lại -> lấy lại phiên bằng token
    this.socket.on('connect', async () => {
      try {
        const r = await this._create();
        this.emit('signaling', r.ok ? 'online' : 'lost');
      } catch { this.emit('signaling', 'lost'); }
    });
    return this.fileId;
  }

  _create() {
    return emitAck(this.socket, 'session:create', {
      fileId: this.fileId, token: this.token, meta: this.meta, options: this.options,
    });
  }

  updateMeta(meta) {
    this.meta = meta;
    if (this.fileId && this.socket.connected) this._create().catch(() => {});
  }

  _bind() {
    const s = this.socket;
    s.on('disconnect', () => this.emit('signaling', 'offline'));
    s.on('peer:joined', ({ peerId, clientId }) => this._connectPeer(peerId, clientId));
    s.on('signal', ({ from, data }) => this._onSignal(from, data));
  }

  _connectPeer(peerId, clientId) {
    const old = this.peers.get(clientId);
    if (old && old.peerId === peerId &&
        old.pc.connectionState === 'connected' && old.channel.readyState === 'open') {
      return; // P2P vẫn sống, signaling chỉ vừa nối lại
    }
    if (old) this._closePeer(old);

    const cid = randomId(6);
    const pc = new RTCPeerConnection(rtcConfig(this.ice, this.forceRelay));
    const channel = setupChannel(pc.createDataChannel(DC_LABEL, { ordered: true }));
    const peer = { clientId, peerId, cid, pc, channel, pending: [], remoteSet: false };
    this.peers.set(clientId, peer);

    pc.onicecandidate = e => e.candidate && this._signal(peer, { candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => this.emit('peer-state', peer, pc.connectionState);
    channel.addEventListener('open', () => this.emit('peer-open', peer));
    channel.addEventListener('close', () => this.emit('peer-close', peer));

    this.emit('peer', peer); // để tầng truyền file gắn handler ngay

    pc.createOffer()
      .then(o => pc.setLocalDescription(o))
      .then(() => this._signal(peer, { offer: pc.localDescription.toJSON() }))
      .catch(e => this.emit('error', e));
  }

  _signal(peer, payload) {
    this.socket.emit('signal', { to: peer.peerId, data: { cid: peer.cid, ...payload } });
  }

  async _onSignal(from, data) {
    if (!data) return;
    let peer = null;
    for (const p of this.peers.values()) if (p.peerId === from && p.cid === data.cid) peer = p;
    if (!peer) return;
    try {
      if (data.answer) {
        await peer.pc.setRemoteDescription(data.answer);
        peer.remoteSet = true;
        for (const c of peer.pending.splice(0)) await peer.pc.addIceCandidate(c);
      } else if (data.candidate) {
        if (peer.remoteSet) await peer.pc.addIceCandidate(data.candidate);
        else peer.pending.push(data.candidate);
      }
    } catch (e) { console.warn('signal lỗi', e); }
  }

  _closePeer(peer) {
    this.peers.delete(peer.clientId);
    try { peer.channel.close(); } catch {}
    try { peer.pc.close(); } catch {}
  }

  /** Dùng cho kịch bản kiểm thử: giả lập đứt P2P phía người gửi */
  dropAll() { for (const p of [...this.peers.values()]) { try { p.pc.close(); } catch {} } }

  close() {
    this.socket.emit('session:close');
    for (const p of [...this.peers.values()]) this._closePeer(p);
  }
}

// ==================================================================== RECEIVER
export class ReceiverLink extends Emitter {
  /**
   * @param {{socket:any, ice:any, fileId:string, clientId:string, forceRelay?:boolean|null}} o
   */
  constructor({ socket, ice, fileId, clientId, forceRelay = null }) {
    super();
    this.socket = socket;
    this.ice = ice;
    this.fileId = fileId;
    this.clientId = clientId;
    this.forceRelayOverride = forceRelay;
    this.cur = null;            // kết nối hiện tại {pc, cid, peerId, channel, ...}
    this.attempt = 0;
    this.maxAttempts = 40;
    this.joined = false;
    this.stopped = false;
    this.senderOnline = false;
    this._bind();
  }

  async join() {
    if (!this.socket.connected) await new Promise(r => this.socket.once('connect', r));
    const res = await emitAck(this.socket, 'session:join', { fileId: this.fileId, clientId: this.clientId });
    if (!res.ok) throw new Error(res.error || 'Không vào được phiên');
    this.meta = res.meta;
    this.options = res.options;
    this.forceRelay = this.forceRelayOverride ?? !!res.options?.forceRelay;
    this.senderOnline = res.senderOnline;
    this.joined = true;
    this.emit('joined', res);
    this._armJoinTimer();
    return res;
  }

  _bind() {
    const s = this.socket;
    s.on('signal', ({ from, data }) => this._onSignal(from, data));
    s.on('sender:offline', () => { this.senderOnline = false; this.emit('sender', 'offline'); });
    s.on('sender:online', () => {
      this.senderOnline = true; this.emit('sender', 'online');
      if (!this._alive()) this._rejoin('sender-online', 0);
    });
    s.on('session:closed', ({ reason }) => { this.stopped = true; this.emit('closed', reason); });
    s.on('disconnect', () => this.emit('signaling', 'offline'));
    s.on('connect', () => {
      this.emit('signaling', 'online');
      // Chỉ cần vào lại phiên nếu P2P đã chết; nếu P2P còn sống thì cứ để nó chạy tiếp
      if (this.joined && !this._alive()) this._rejoin('signaling-back', 0);
    });
  }

  _alive() {
    return !!(this.cur && this.cur.channel && this.cur.channel.readyState === 'open' &&
              this.cur.pc.connectionState !== 'failed');
  }

  async _onSignal(from, data) {
    if (!data || this.stopped) return;
    try {
      if (data.offer) return await this._accept(from, data.cid, data.offer);
      const c = this.cur;
      if (data.candidate && c && c.cid === data.cid && c.peerId === from) {
        if (c.remoteSet) await c.pc.addIceCandidate(data.candidate);
        else c.pending.push(data.candidate);
      }
    } catch (e) { console.warn('signal lỗi', e); }
  }

  async _accept(from, cid, offer) {
    this._closeCurrent();
    const pc = new RTCPeerConnection(rtcConfig(this.ice, this.forceRelay));
    const c = this.cur = { pc, cid, peerId: from, channel: null, pending: [], remoteSet: false, discTimer: null };

    pc.ondatachannel = e => {
      const ch = c.channel = setupChannel(e.channel);
      ch.addEventListener('open', () => { this.attempt = 0; clearTimeout(this._joinTimer); this.emit('open', c); });
      ch.addEventListener('close', () => {
        if (this.cur === c && !this.stopped) { this.emit('channel-close', c); this._rejoin('channel-closed'); }
      });
      this.emit('channel', ch, c);
    };
    pc.onicecandidate = e => e.candidate &&
      this.socket.emit('signal', { to: from, data: { cid, candidate: e.candidate.toJSON() } });
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (this.cur !== c) return;
      this.emit('state', st);
      clearTimeout(c.discTimer);
      if (st === 'failed') this._rejoin('ice-failed');
      else if (st === 'disconnected') c.discTimer = setTimeout(() => {
        if (this.cur === c && pc.connectionState !== 'connected') this._rejoin('disconnected');
      }, 6000);
    };

    await pc.setRemoteDescription(offer);
    c.remoteSet = true;
    for (const x of c.pending.splice(0)) await pc.addIceCandidate(x);
    await pc.setLocalDescription(await pc.createAnswer());
    this.socket.emit('signal', { to: from, data: { cid, answer: pc.localDescription.toJSON() } });
  }

  _closeCurrent() {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    clearTimeout(c.discTimer);
    try { c.channel?.close(); } catch {}
    try { c.pc.close(); } catch {}
  }

  _armJoinTimer() {
    clearTimeout(this._joinTimer);
    // Nếu 15 s sau khi vào phiên mà kênh vẫn chưa mở -> thử lại
    this._joinTimer = setTimeout(() => {
      if (!this._alive() && !this.stopped) this._rejoin('join-timeout', 0);
    }, 15000);
  }

  /** Huỷ kết nối hiện tại và xin người gửi dựng kết nối mới. */
  _rejoin(reason, delay) {
    if (this.stopped || this._rejoining) return;
    this._rejoining = true;
    this._closeCurrent();
    this.attempt++;
    if (this.attempt > this.maxAttempts) {
      this._rejoining = false;
      this.stopped = true;
      return this.emit('failed', reason);
    }
    const wait = delay ?? Math.min(1000 * this.attempt, 5000);
    this.emit('reconnecting', { reason, attempt: this.attempt, wait });
    setTimeout(async () => {
      this._rejoining = false;
      if (this.stopped) return;
      try {
        if (this.socket.connected) {
          await emitAck(this.socket, 'session:join', { fileId: this.fileId, clientId: this.clientId });
        }
      } catch { /* signaling chưa sẵn sàng: lần thử sau */ }
      this._armJoinTimer();
    }, wait);
  }

  /** Buộc dựng lại kết nối P2P (dùng khi phát hiện treo/stall). */
  reconnect(reason = 'manual', delay = 0) { this._rejoin(reason, delay); }

  /** Dùng cho kịch bản kiểm thử: giả lập đứt P2P phía người nhận (kích hoạt cơ chế tự nối lại) */
  simulateDrop() {
    const c = this.cur;
    if (!c) return;
    try { c.pc.close(); } catch {}   // close() không phát sự kiện connectionstatechange -> tự xử lý
    this._rejoin('simulated-drop', 500);
  }

  close() {
    this.stopped = true;
    clearTimeout(this._joinTimer);
    this._closeCurrent();
  }
}
