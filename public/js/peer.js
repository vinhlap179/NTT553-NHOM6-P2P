/**
 * Lớp kết nối WebRTC: Mạng lưới đầy đủ (Full Mesh).
 * Các Peer có thể chủ động kết nối với tất cả các Peer khác trong phòng.
 */
import { Emitter, randomId, emitAck } from './util.js';

export const LOW_WATER = 256 * 1024;       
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

// ====================================================================== SENDER (SEEDER)
export class SenderHub extends Emitter {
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

  _bind() {
    const s = this.socket;
    s.on('disconnect', () => this.emit('signaling', 'offline'));
    s.on('peer:joined', ({ peerId, clientId }) => this._connectPeer(peerId, clientId));
    s.on('signal', ({ from, data }) => this._onSignal(from, data));
    
    // [NEW] Dọn dẹp kết nối khi Leecher rời phòng
    s.on('peer:left', ({ peerId }) => {
      for (const p of [...this.peers.values()]) {
        if (p.peerId === peerId) {
          this._closePeer(p);
          this.emit('peer-close', p); // Báo cho app.js biết
        }
      }
    });
  }

  _connectPeer(peerId, clientId) {
    const old = this.peers.get(clientId);
    if (old && old.peerId === peerId && old.pc.connectionState === 'connected' && old.channel.readyState === 'open') return;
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

    this.emit('peer', peer);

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

  dropAll() { for (const p of [...this.peers.values()]) { try { p.pc.close(); } catch {} } }
  close() {
    this.socket.emit('session:close');
    for (const p of [...this.peers.values()]) this._closePeer(p);
  }
}

// ==================================================================== RECEIVER (MESH NODE)
export class ReceiverLink extends Emitter {
  constructor({ socket, ice, fileId, clientId, forceRelay = null }) {
    super();
    this.socket = socket;
    this.ice = ice;
    this.fileId = fileId;
    this.clientId = clientId;
    this.forceRelayOverride = forceRelay;
    this.connections = new Map(); // peerId -> conn
    this.stopped = false;
    this.attempt = 0;             // số lần đã thử nối lại liên tiếp
    this.maxAttempts = 40;
    this._joined = false;
    this._rejoinTimer = null;
    this._verifyTimer = null;
    this._bind();
  }

  async join() {
    if (!this.socket.connected) await new Promise(r => this.socket.once('connect', r));
    const res = await emitAck(this.socket, 'session:join', { fileId: this.fileId, clientId: this.clientId });
    if (!res.ok) throw new Error(res.error || 'Không vào được phiên');
    
    this.meta = res.meta;
    this.options = res.options;
    if (this.forceRelayOverride !== null) this.forceRelay = this.forceRelayOverride;
    else this.forceRelay = !!res.options?.forceRelay;
    
    this._joined = true;
    // KẾT NỐI TỚI TẤT CẢ CÁC PEER ĐANG CÓ MẶT TRONG PHÒNG
    if (res.peers && res.peers.length > 0) {
        for (const peerId of res.peers) {
            if (peerId !== this.socket.id) this._connectToPeer(peerId);
        }
    }
    
    this.emit('joined', res);
    return res;
  }

  _bind() {
    const s = this.socket;
    s.on('signal', ({ from, data }) => this._onSignal(from, data));

    // Signaling tự nối lại (server coi như ta đã rời phòng) -> vào lại phòng, P2P đang sống thì giữ nguyên
    s.on('connect', () => { if (this._joined && !this.stopped) this._scheduleRejoin('signaling-reconnect', 300); });

    // Khi có người mới vào phòng, chủ động kết nối tới họ
    s.on('peer:joined', ({ peerId }) => {
        this._connectToPeer(peerId);
    });

    // [NEW] Khi có người rời phòng, đóng kết nối WebRTC với người đó
    s.on('peer:left', ({ peerId }) => {
        this._removeConnection(peerId);
        this.emit('peer-left', peerId); 
    });

    // [NEW] Lắng nghe sự kiện Sender rớt mạng / quay lại
    s.on('sender:offline', () => this.emit('sender-offline'));
    s.on('sender:online', () => this.emit('sender-online'));

    s.on('session:closed', ({ reason }) => { 
        this.stopped = true; 
        this.emit('closed', reason); 
    });
  }

  // Hàm tạo kết nối Mesh (Có cơ chế chống xung đột)
  async _connectToPeer(peerId) {
    if (this.connections.has(peerId) || this.stopped) return;
    
    // QUY TẮC CHỐNG XUNG ĐỘT (GLARE): 
    // Chỉ máy có socket.id nhỏ hơn mới được quyền chủ động gửi Offer.
    // Máy có ID lớn hơn sẽ ngồi chờ nhận Offer.
    if (this.socket.id > peerId) return;

    const cid = randomId(6);
    const pc = new RTCPeerConnection(rtcConfig(this.ice, this.forceRelay));
    const channel = setupChannel(pc.createDataChannel(DC_LABEL, { ordered: true }));
    
    const conn = { peerId, cid, pc, channel, pending: [], remoteSet: false };
    this.connections.set(peerId, conn);

    pc.onicecandidate = e => e.candidate && this._signal(peerId, { cid, candidate: e.candidate.toJSON() });
    channel.addEventListener('open', () => { this.attempt = 0; this.emit('open', conn); });
    channel.addEventListener('close', () => this._onChannelClosed(peerId, conn));
    this._watchPc(peerId, conn);
    
    // Báo cho tầng truyền file (transfer.js) biết có kênh mới
    this.emit('channel', channel, peerId);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this._signal(peerId, { cid, offer: pc.localDescription.toJSON() });
  }

  async _onSignal(from, data) {
    if (!data || this.stopped) return;
    try {
      if (data.offer) {
        // Nhận Offer -> Tạo Answer
        let conn = this.connections.get(from);
        if (conn && conn.cid !== data.cid) { this._removeConnection(from); conn = null; } // đối phương dựng lại kết nối
        if (!conn) {
            const pc = new RTCPeerConnection(rtcConfig(this.ice, this.forceRelay));
            conn = { peerId: from, cid: data.cid, pc, channel: null, pending: [], remoteSet: false };
            this.connections.set(from, conn);
            this._watchPc(from, conn);
            
            pc.onicecandidate = e => e.candidate && this._signal(from, { cid: data.cid, candidate: e.candidate.toJSON() });
            pc.ondatachannel = e => {
                conn.channel = setupChannel(e.channel);
                conn.channel.addEventListener('open', () => { this.attempt = 0; this.emit('open', conn); });
                conn.channel.addEventListener('close', () => this._onChannelClosed(from, conn));
                this.emit('channel', conn.channel, from);
            };
        }
        
        await conn.pc.setRemoteDescription(data.offer);
        conn.remoteSet = true;
        for (const x of conn.pending.splice(0)) await conn.pc.addIceCandidate(x);
        
        const answer = await conn.pc.createAnswer();
        await conn.pc.setLocalDescription(answer);
        this._signal(from, { cid: data.cid, answer: conn.pc.localDescription.toJSON() });
        
      } else if (data.answer) {
        // Nhận Answer (Dành cho bên chủ động gọi)
        const conn = this.connections.get(from);
        if (conn && conn.cid === data.cid) {
            await conn.pc.setRemoteDescription(data.answer);
            conn.remoteSet = true;
            for (const c of conn.pending.splice(0)) await conn.pc.addIceCandidate(c);
        }
      } else if (data.candidate) {
        const conn = this.connections.get(from);
        if (conn && conn.cid === data.cid) {
            if (conn.remoteSet) await conn.pc.addIceCandidate(data.candidate);
            else conn.pending.push(data.candidate);
        }
      }
    } catch (e) { console.warn('signal lỗi', e); }
  }

  _signal(to, payload) {
    this.socket.emit('signal', { to, data: payload });
  }

  _removeConnection(peerId) {
    const conn = this.connections.get(peerId);
    if (conn) {
        conn.closing = true;
        clearTimeout(conn.discTimer);
        try { conn.channel?.close(); } catch {}
        try { conn.pc.close(); } catch {}
        this.connections.delete(peerId);
    }
  }

  // ---------------------------------------------------------------- Tự nối lại
  _watchPc(peerId, conn) {
    conn.pc.addEventListener('connectionstatechange', () => {
      const st = conn.pc.connectionState;
      clearTimeout(conn.discTimer);
      if (st === 'failed') this._onChannelClosed(peerId, conn);
      else if (st === 'disconnected') {
        conn.discTimer = setTimeout(() => {
          if (conn.pc.connectionState !== 'connected') this._onChannelClosed(peerId, conn);
        }, 6000);
      }
    });
  }

  /** Kênh/PC chết ngoài ý muốn -> bỏ kết nối và vào lại phòng để dựng lại. */
  _onChannelClosed(peerId, conn) {
    if (this.connections.get(peerId) !== conn) return;   // đã bị thay thế hoặc xoá chủ động
    const unexpected = !conn.closing;
    this._removeConnection(peerId);
    if (unexpected && !this.stopped) {
      this.emit('lost', peerId);
      this._scheduleRejoin('channel-closed');
    }
  }

  _anyOpen() {
    for (const c of this.connections.values()) if (c.channel?.readyState === 'open') return true;
    return false;
  }

  /** Dùng cho nút "Giả lập đứt kết nối" và khi watchdog báo treo. */
  simulateDrop() {
    for (const peerId of [...this.connections.keys()]) this._removeConnection(peerId);
    this.emit('lost', 'simulated');
    this._scheduleRejoin('simulated', 300);
  }
  rejoin(reason = 'manual') { this._scheduleRejoin(reason, 0); }

  _scheduleRejoin(reason, delay) {
    if (this.stopped || this._rejoinTimer) return;
    this.attempt++;
    if (this.attempt > this.maxAttempts) { this.emit('failed', reason); return; }
    const wait = delay ?? Math.min(500 * this.attempt, 5000);   // backoff 0.5 s -> tối đa 5 s
    this.emit('reconnecting', { reason, attempt: this.attempt, wait });
    this._rejoinTimer = setTimeout(async () => {
      this._rejoinTimer = null;
      if (this.stopped) return;
      try {
        if (!this.socket.connected) await new Promise(r => this.socket.once('connect', r));
        const res = await emitAck(this.socket, 'session:join', { fileId: this.fileId, clientId: this.clientId });
        if (!res.ok) throw new Error(res.error || 'join thất bại');
        // Peer khác trong phòng: dựng lại những kết nối còn thiếu (kết nối đang sống được giữ nguyên).
        // Người gửi gốc sẽ tự dựng lại vì server báo peer:joined cho họ.
        for (const peerId of res.peers || []) if (peerId !== this.socket.id) this._connectToPeer(peerId);
        this.emit('rejoined', res);
      } catch (e) {
        this._scheduleRejoin('join-failed');
        return;
      }
      clearTimeout(this._verifyTimer);
      this._verifyTimer = setTimeout(() => { if (!this.stopped && !this._anyOpen()) this._scheduleRejoin('no-channel'); }, 8000);
    }, wait);
  }

  close() {
    this.stopped = true;
    clearTimeout(this._rejoinTimer); clearTimeout(this._verifyTimer);
    for (const peerId of this.connections.keys()) this._removeConnection(peerId);
  }
}