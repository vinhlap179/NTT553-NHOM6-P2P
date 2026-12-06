/**
 * Thu thập số liệu từ RTCPeerConnection.getStats() mỗi giây (STT 16):
 *   - RTT (candidate-pair.currentRoundTripTime)
 *   - Bitrate (chênh lệch bytesSent / bytesReceived của data-channel theo thời gian)
 *   - Loại candidate đang dùng: host / srflx / prflx / relay
 *     → host-host = LAN, srflx = P2P qua NAT (STUN), relay = đi vòng qua TURN
 *
 * Dùng:  const m = P2PStats.start(peerConnection);  ...  m.summary(sinceMs)
 */
(function () {
  "use strict";

  function classify(localType, remoteType) {
    if (!localType && !remoteType) return { path: "unknown", label: "Đang xác định…" };
    if (localType === "relay" || remoteType === "relay") return { path: "relay", label: "TURN relay" };
    if (localType === "host" && remoteType === "host") return { path: "p2p-lan", label: "P2P trực tiếp (LAN)" };
    return { path: "p2p-nat", label: "P2P trực tiếp qua NAT (STUN)" };
  }

  class Monitor {
    constructor(pc, interval = 1000) {
      this.pc = pc;
      this.samples = [];
      this.last = null;
      this.latest = null;
      this.onsample = null;
      this.timer = setInterval(() => this.poll(), interval);
      setTimeout(() => this.poll(), 150); // lấy mẫu sớm để truyền nhanh vẫn có số liệu
    }

    async poll() {
      if (this.pc.connectionState === "closed") return this.stop();
      let report;
      try { report = await this.pc.getStats(); } catch { return; }

      const byId = new Map();
      let transport = null, pair = null, dc = null;
      report.forEach(r => {
        byId.set(r.id, r);
        if (r.type === "transport" && r.selectedCandidatePairId) transport = r;
        if (r.type === "data-channel") dc = r;
      });
      if (transport) pair = byId.get(transport.selectedCandidatePairId);
      if (!pair) {
        report.forEach(r => {
          if (r.type === "candidate-pair" && (r.selected || (r.nominated && r.state === "succeeded"))) pair = r;
        });
      }
      if (!pair) return;

      const local = byId.get(pair.localCandidateId) || {};
      const remote = byId.get(pair.remoteCandidateId) || {};
      const t = performance.now();
      const sent = dc ? dc.bytesSent : pair.bytesSent;
      const recv = dc ? dc.bytesReceived : pair.bytesReceived;

      let outRate = 0, inRate = 0;
      if (this.last) {
        const dt = (t - this.last.t) / 1000;
        if (dt > 0) {
          outRate = (sent - this.last.sent) / dt;
          inRate = (recv - this.last.recv) / dt;
        }
      }
      this.last = { t, sent, recv };

      const cls = classify(local.candidateType, remote.candidateType);
      const s = {
        t,
        rttMs: pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
        outRate, inRate,
        localType: local.candidateType, remoteType: remote.candidateType,
        protocol: local.protocol, relayProtocol: local.relayProtocol,
        path: cls.path, pathLabel: cls.label,
      };
      this.samples.push(s);
      this.latest = s;
      if (this.onsample) this.onsample(s);
    }

    /** Tổng hợp các mẫu từ mốc thời gian `sinceT` (performance.now()) để đưa vào bảng benchmark. */
    summary(sinceT = 0) {
      const s = this.samples.filter(x => x.t >= sinceT);
      const rtts = s.map(x => x.rttMs).filter(v => v != null);
      const rates = s.map(x => Math.max(x.inRate, x.outRate)).filter(v => v > 0);
      const cur = this.latest || {};
      const avg = a => (a.length ? a.reduce((p, c) => p + c, 0) / a.length : null);
      return {
        path: cur.path || "unknown", pathLabel: cur.pathLabel || "—",
        localType: cur.localType, remoteType: cur.remoteType,
        protocol: cur.protocol, relayProtocol: cur.relayProtocol,
        rttAvgMs: avg(rtts),
        rttMinMs: rtts.length ? Math.min(...rtts) : null,
        rttMaxMs: rtts.length ? Math.max(...rtts) : null,
        peakBps: rates.length ? Math.max(...rates) : null,
      };
    }

    stop() { clearInterval(this.timer); }
  }

  let current = null;
  window.P2PStats = {
    classify,
    start(pc) {
      if (current && current.pc === pc) return current;
      if (current) current.stop();
      current = new Monitor(pc);
      return current;
    },
    get current() { return current; },
  };
})();
