/**
 * Thu thập số liệu từ RTCPeerConnection.getStats() mỗi giây:
 *  - RTT hiện tại (candidate-pair.currentRoundTripTime)
 *  - Bitrate (chênh lệch bytesSent/bytesReceived của data-channel theo thời gian)
 *  - Loại candidate đang dùng (host / srflx / prflx / relay) -> phân biệt P2P trực tiếp và TURN relay
 */
import { Emitter } from './util.js';

export function classifyPath(localType, remoteType) {
  if (!localType && !remoteType) return { path: 'unknown', label: 'Đang xác định…' };
  if (localType === 'relay' || remoteType === 'relay') {
    return { path: 'relay', label: 'TURN relay' };
  }
  if (localType === 'host' && remoteType === 'host') {
    return { path: 'p2p-lan', label: 'P2P trực tiếp (LAN / host)' };
  }
  return { path: 'p2p-nat', label: 'P2P trực tiếp qua NAT (STUN)' };
}

export class StatsMonitor extends Emitter {
  constructor(pc, { interval = 1000 } = {}) {
    super();
    this.pc = pc;
    this.interval = interval;
    this.samples = [];
    this.last = null;
    this.timer = setInterval(() => this.poll(), interval);
    setTimeout(() => this.poll(), 150); // lấy mẫu sớm để truyền nhanh vẫn có số liệu
  }

  async poll() {
    if (this.pc.connectionState === 'closed') return this.stop();
    let report;
    try { report = await this.pc.getStats(); } catch { return; }

    const byId = new Map();
    let transport = null, pair = null, dc = null;
    report.forEach(r => {
      byId.set(r.id, r);
      if (r.type === 'transport' && r.selectedCandidatePairId) transport = r;
      if (r.type === 'data-channel') dc = r;
    });
    if (transport) pair = byId.get(transport.selectedCandidatePairId);
    if (!pair) {
      report.forEach(r => {
        if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))) pair = r;
      });
    }
    if (!pair) return;

    const local = byId.get(pair.localCandidateId) || {};
    const remote = byId.get(pair.remoteCandidateId) || {};
    const t = performance.now();
    const bytesSent = dc ? dc.bytesSent : pair.bytesSent;
    const bytesRecv = dc ? dc.bytesReceived : pair.bytesReceived;

    let outRate = 0, inRate = 0;
    if (this.last) {
      const dt = (t - this.last.t) / 1000;
      if (dt > 0) {
        outRate = (bytesSent - this.last.bytesSent) / dt;
        inRate = (bytesRecv - this.last.bytesRecv) / dt;
      }
    }
    this.last = { t, bytesSent, bytesRecv };

    const cls = classifyPath(local.candidateType, remote.candidateType);
    const sample = {
      t,
      rttMs: pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
      outRate, inRate,
      availableOut: pair.availableOutgoingBitrate ?? null,
      localType: local.candidateType, remoteType: remote.candidateType,
      protocol: local.protocol, relayProtocol: local.relayProtocol,
      path: cls.path, pathLabel: cls.label,
    };
    this.samples.push(sample);
    this.emit('sample', sample);
  }

  /** Tổng hợp để đưa vào bảng benchmark. */
  summary(sinceT = 0) {
    const s = this.samples.filter(x => x.t >= sinceT);
    const rtts = s.map(x => x.rttMs).filter(v => v != null);
    const rates = s.map(x => Math.max(x.inRate, x.outRate)).filter(v => v > 0);
    const lastS = this.samples[this.samples.length - 1] || {};
    const avg = a => a.length ? a.reduce((p, c) => p + c, 0) / a.length : null;
    return {
      path: lastS.path || 'unknown', pathLabel: lastS.pathLabel || '—',
      localType: lastS.localType, remoteType: lastS.remoteType,
      protocol: lastS.protocol, relayProtocol: lastS.relayProtocol,
      rttAvgMs: avg(rtts), rttMinMs: rtts.length ? Math.min(...rtts) : null,
      rttMaxMs: rtts.length ? Math.max(...rtts) : null,
      peakRate: rates.length ? Math.max(...rates) : null,
      samples: s.length,
    };
  }

  stop() { clearInterval(this.timer); }
}
