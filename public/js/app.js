/**
 * Giao diện chính: trang người gửi (kéo thả → link + QR) và trang người nhận (#file-<id>).
 */
import {
  randomId, formatBytes, formatRate, formatDuration, loadIceConfig, MB,
} from './util.js';
import { SenderHub, ReceiverLink } from './peer.js';
import { FileSender, FileReceiver } from './transfer.js';
import { FileSource } from './sources.js';
import { FileSystemSink, MemorySink, canStreamToDisk } from './sinks.js';
import { StatsMonitor } from './stats.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const match = location.hash.match(/^#file-([A-Za-z0-9_-]{1,128})$/);

const socket = io();
const ice = await loadIceConfig();

window.addEventListener('hashchange', () => location.reload());

// ------------------------------------------------------------------ helpers
const rafThrottle = fn => {
  let pending = false, lastArgs;
  return (...a) => {
    lastArgs = a;
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; fn(...lastArgs); });
  };
};

/** Tốc độ trượt trong ~2 s gần nhất. */
class RateMeter {
  constructor() { this.pts = []; }
  add(bytes) {
    const t = performance.now();
    this.pts.push([t, bytes]);
    while (this.pts.length > 2 && t - this.pts[0][0] > 2000) this.pts.shift();
  }
  rate() {
    if (this.pts.length < 2) return 0;
    const [t0, b0] = this.pts[0], [t1, b1] = this.pts[this.pts.length - 1];
    return t1 > t0 ? (b1 - b0) / ((t1 - t0) / 1000) : 0;
  }
  reset() { this.pts = []; }
}

function setStatus(text) { $('status').textContent = text; }

function updateTech(s) {
  if (!s) return;
  $('sPath').textContent = s.pathLabel;
  $('sCand').textContent = `${s.localType || '?'} → ${s.remoteType || '?'}`;
  $('sProto').textContent = (s.protocol || '?').toUpperCase() + (s.relayProtocol ? ` (relay qua ${s.relayProtocol.toUpperCase()})` : '');
  $('sRtt').textContent = s.rttMs != null ? `${s.rttMs.toFixed(0)} ms` : '—';
  $('sRate').textContent = `${formatRate(s.inRate)} / ${formatRate(s.outRate)}`;
  const b = $('pathBadge');
  b.hidden = false;
  b.textContent = s.path === 'relay' ? '🔁 TURN relay' : s.path === 'unknown' ? '…' : '⚡ P2P trực tiếp';
  b.className = 'badge ' + (s.path === 'relay' ? 'relay' : s.path === 'unknown' ? '' : 'p2p');
}

function copyText(text, onOk, onFail) {
  (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(onOk, onFail);
}

// ================================================================== NGƯỜI GỬI
function initSender() {
  $('senderView').hidden = false;
  if (params.get('chunk')) $('optChunk').value = params.get('chunk');
  if (params.get('hash') === '0') $('optHash').checked = false;
  if (params.get('relay') === '1') $('optRelay').checked = true;
  if (params.get('debug') === '1') { $('tech').open = true; $('advOpts').open = true; }

  let sender = null, hub = null, started = false;
  const peerRows = new Map();   // clientId -> {el, meter}
  const monitors = new Map();   // clientId -> StatsMonitor
  let n = 0;

  const zone = $('dropZone');
  zone.addEventListener('click', () => $('fileInput').click());
  zone.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click(); }
  });
  $('fileInput').addEventListener('change', e => selectFile(e.target.files[0]));
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', e => {
    e.preventDefault(); zone.classList.remove('over');
    selectFile(e.dataTransfer.files[0]);
  });

  window.addEventListener('beforeunload', e => {
    if (started) { e.preventDefault(); e.returnValue = ''; }
  });

  async function selectFile(file) {
    if (!file || started) return;
    started = true;
    zone.classList.add('disabled');
    $('advOpts').hidden = true;

    const forceRelay = $('optRelay').checked;
    const opts = { chunkSize: Number($('optChunk').value) || 65536, hash: $('optHash').checked };
    sender = new FileSender({ source: new FileSource(file), opts });
    hub = new SenderHub({ socket, ice, forceRelay });

    $('fileName').textContent = file.name;
    $('fileSize').textContent = formatBytes(file.size);
    $('sharePanel').hidden = false;
    setStatus('Đang tạo phiên…');

    wire();

    try {
      const fileId = await hub.start({ name: file.name, size: file.size }, { forceRelay });
      const link = `${location.origin}${location.pathname}#file-${fileId}`;
      $('shareLink').value = link;
      $('copyBtn').disabled = false;
      renderQr(link);
      setStatus('Đang chờ người nhận mở link…');
    } catch (e) {
      setStatus('Lỗi: ' + e.message);
      return;
    }

    if (opts.hash) {
      $('hashRow').hidden = false; $('hashProgress').hidden = false;
      sender.computeHash(rafThrottle((done, total) => {
        $('hashProgress').value = Math.floor(done * 100 / Math.max(total, 1));
      })).then(h => {
        $('hashText').textContent = h;
        $('hashProgress').hidden = true;
      });
    }
    window.__p2p = { sender, hub, socket };
  }

  function renderQr(link) {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(link); qr.make();
      $('qrCode').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    } catch { $('qrCode').textContent = 'Không tạo được mã QR.'; }
  }

  $('copyBtn').addEventListener('click', () => {
    const input = $('shareLink');
    copyText(input.value,
      () => { $('copyBtn').textContent = 'Đã sao chép ✔'; setTimeout(() => $('copyBtn').textContent = 'Sao chép', 2000); },
      () => { input.focus(); input.select(); $('copyBtn').textContent = 'Hãy nhấn Ctrl+C'; });
  });

  function peerRow(clientId) {
    let r = peerRows.get(clientId);
    if (r) return r;
    if (!peerRows.size) $('peers').innerHTML = '';
    const el = document.createElement('div');
    el.className = 'peer';
    el.innerHTML = `<div class="top"><b>Người nhận #${++n}</b><span class="st">Đang kết nối…</span></div>
      <progress max="100" value="0"></progress><div class="statline"></div>`;
    $('peers').appendChild(el);
    r = { el, meter: new RateMeter(), st: el.querySelector('.st'), bar: el.querySelector('progress'), info: el.querySelector('.statline') };
    peerRows.set(clientId, r);
    return r;
  }

  function wire() {
    const refreshPeer = rafThrottle(ctx => {
      const r = peerRow(ctx.clientId), size = sender.source.size;
      r.meter.add(ctx.acked);
      r.bar.value = size ? Math.floor(ctx.acked * 100 / size) : 100;
      r.info.innerHTML = `<span><b>${formatBytes(ctx.acked)}</b> / ${formatBytes(size)}</span><span>Tốc độ: <b>${formatRate(r.meter.rate())}</b></span>`;
    });

    hub.on('peer', peer => { peerRow(peer.clientId); sender.attach(peer); });
    hub.on('peer-open', peer => {
      const r = peerRow(peer.clientId);
      r.st.textContent = 'Đã kết nối P2P';
      monitors.get(peer.clientId)?.stop();
      const m = new StatsMonitor(peer.pc);
      monitors.set(peer.clientId, m);
      m.on('sample', s => { updateTech(s); r.pathLabel = s.pathLabel; r.rtt = s.rttMs; });
      $('btnDrop').disabled = false;
      setStatus('Kết nối P2P thành công!');
    });
    hub.on('peer-state', (peer, st) => {
      if (st === 'failed' || st === 'disconnected') peerRow(peer.clientId).st.textContent = 'Mất kết nối – chờ người nhận nối lại…';
    });
    hub.on('peer-close', peer => {
      const r = peerRow(peer.clientId);
      if (!/Hoàn tất/.test(r.st.textContent)) r.st.textContent = 'Kênh đã đóng – chờ nối lại…';
    });
    hub.on('signaling', st => {
      if (st === 'offline') setStatus('Mất kết nối tới Signaling Server (các kết nối P2P đang chạy vẫn tiếp tục)');
      else if (st === 'online') setStatus('Đã kết nối lại Signaling Server');
      else setStatus('Không lấy lại được phiên – hãy tạo link mới');
    });

    sender.on('start', (ctx, offset) => {
      const r = peerRow(ctx.clientId);
      r.st.textContent = offset > 0 ? `Tiếp tục gửi từ ${formatBytes(offset)}` : 'Đang gửi…';
    });
    sender.on('progress', refreshPeer);
    sender.on('done', (ctx, m) => {
      const r = peerRow(ctx.clientId);
      r.bar.value = 100;
      const rep = m.report || {};
      r.st.textContent = m.ok ? 'Hoàn tất ✔' : 'Thất bại ✘';
      r.info.innerHTML = `<span>Người nhận xác nhận: <b>${m.ok ? 'đủ dữ liệu' : 'LỖI'}</b>${rep.hashOk === true ? ', SHA-256 khớp ✔' : ''}</span>` +
        `<span>Tốc độ TB: <b>${formatRate(rep.avgBps)}</b></span><span>Thời gian: <b>${formatDuration(rep.durationMs)}</b></span>` +
        (rep.interruptions?.length ? `<span>Gián đoạn: <b>${rep.interruptions.length}</b> lần</span>` : '');
    });
    sender.on('error', (ctx, err) => { peerRow(ctx.clientId).st.textContent = 'Lỗi gửi: ' + err.message; });

    // Số liệu kiểm soát luồng
    setInterval(() => {
      let buf = 0, pb = 0, pw = 0, res = 0;
      for (const c of sender.ctxs.values()) {
        if (c.channel.readyState === 'open') buf += c.channel.bufferedAmount;
        pb += c.pauses.buffer; pw += c.pauses.window; res += c.resumes;
      }
      $('sBuf').textContent = formatBytes(buf);
      $('sPause').textContent = `${pb} / ${pw}`;
      $('sResume').textContent = String(res);
    }, 500);

    $('btnDrop').addEventListener('click', () => hub.dropAll());
  }

}

// ================================================================ NGƯỜI NHẬN
function initReceiver(fileId) {
  $('senderView').hidden = true;
  $('receiverView').hidden = false;
  $('receiverRoom').textContent = fileId;
  $('tech').open = params.get('debug') === '1';

  const clientId = randomId(9);
  const link = new ReceiverLink({
    socket, ice, fileId, clientId, forceRelay: params.get('relay') === '1' ? true : null,
  });
  const receiver = new FileReceiver();
  let monitor = null, sinkInfo = null, savedBlob = null, resumes = 0, reconnects = 0;
  const meter = new RateMeter();

  window.__p2p = { link, receiver, socket, get monitor() { return monitor; } };

  const banner = (text, kind = '') => {
    const b = $('recvBanner');
    b.hidden = !text; b.textContent = text || ''; b.className = 'banner ' + kind;
  };
  const note = t => { $('receiveNote').textContent = t; };

  // --- Tín hiệu & kết nối --------------------------------------------------
  link.join().then(res => {
    $('incomingName').textContent = res.meta.name;
    $('incomingSize').textContent = formatBytes(res.meta.size);
    note(res.senderOnline ? 'Đang thiết lập kết nối P2P với người gửi…' : 'Người gửi đang ngoại tuyến, đang chờ…');
    setStatus('Đang bắt tay WebRTC…');
  }).catch(e => { banner(e.message, 'bad'); setStatus('Lỗi'); note(''); });

  link.on('channel', ch => receiver.attach(ch));
  link.on('open', c => {
    monitor?.stop();
    monitor = new StatsMonitor(c.pc);
    monitor.on('sample', updateTech);
    $('btnDrop').disabled = false;
    setStatus('Kết nối P2P thành công!');
    if (receiver.state === 'waiting' || receiver.state === 'ready') note('Đã kết nối P2P. Đang nhận thông tin file…');
  });
  link.on('reconnecting', ({ reason, attempt }) => {
    reconnects++;
    receiver.markLost();
    $('sResume').textContent = `${reconnects} / ${resumes}`;
    setStatus('Mất kết nối – đang nối lại…');
    if (receiver.started && receiver.state !== 'done') {
      banner(`Mất kết nối P2P (${reason}). Đang thử nối lại, lần ${attempt}… Phần đã nhận (${formatBytes(receiver.committed)}) được giữ nguyên.`);
    }
  });
  link.on('sender', st => {
    if (st === 'offline') banner('Người gửi tạm mất kết nối tới server. Đang chờ họ quay lại…');
  });
  link.on('failed', () => { banner('Không thể nối lại sau nhiều lần thử. Hãy tải lại trang hoặc xin link mới.', 'bad'); setStatus('Thất bại'); });
  link.on('closed', () => {
    if (receiver.state !== 'done') { banner('Người gửi đã đóng phiên chia sẻ.', 'bad'); setStatus('Phiên đã đóng'); }
  });
  link.on('signaling', st => { if (st === 'offline') setStatus('Mất kết nối Signaling (P2P đang chạy vẫn tiếp tục)'); });
  receiver.on('stalled', () => { banner('Không nhận được dữ liệu trong 12 giây – đang dựng lại kết nối…'); link.reconnect('stalled'); });

  // --- Thông tin file ------------------------------------------------------
  receiver.on('info', info => {
    $('incomingName').textContent = info.name;
    $('incomingSize').textContent = formatBytes(info.size);
    $('incomingHash').textContent = info.hash || (info.hashing ? 'người gửi đang tính…' : 'không dùng');
    if (receiver.state === 'ready') {
      note('Sẵn sàng. Bấm "Tải file xuống" để nhận trực tiếp từ máy người gửi.');
      $('downloadBtn').disabled = false;
    }
  });

  // --- Tiến trình ----------------------------------------------------------
  const showProgress = rafThrottle((done, total) => {
    $('receiveProgress').hidden = false;
    $('receiveProgress').value = total ? Math.floor(done * 100 / total) : 100;
    meter.add(done);
    const rate = meter.rate();
    const eta = rate > 0 ? (total - done) / rate * 1000 : NaN;
    const st = $('recvStat'); st.hidden = false;
    st.innerHTML = `<span><b>${formatBytes(done)}</b> / ${formatBytes(total)} (${Math.floor(done * 100 / Math.max(total, 1))}%)</span>` +
      `<span>Tốc độ: <b>${formatRate(rate)}</b></span><span>Còn lại: <b>${formatDuration(eta)}</b></span>`;
  });
  receiver.on('progress', showProgress);
  receiver.on('state', (s, extra) => {
    if (s === 'receiving' && extra?.resumed) {
      resumes++;
      $('sResume').textContent = `${reconnects} / ${resumes}`;
      banner(`Đã nối lại thành công – tiếp tục từ ${formatBytes(receiver.committed)} ✔`, 'ok');
      setStatus('Đang nhận file…');
      meter.reset();
    } else if (s === 'receiving') {
      banner(''); setStatus('Đang nhận file…'); note('Đang nhận dữ liệu qua P2P…');
    } else if (s === 'verifying') {
      note('Đã nhận đủ. Đang kiểm tra SHA-256…');
    }
  });

  receiver.on('complete', async ({ report, blob }) => {
    if (monitor) await monitor.poll();
    savedBlob = blob || null;
    $('receiveProgress').value = 100;
    banner('');
    setStatus('Hoàn tất');
    note(report.hashOk === true ? 'Tải xong. SHA-256 hai đầu khớp ✔' :
         report.hashOk === null ? 'Tải xong (người gửi tắt kiểm tra SHA-256).' : '');
    const sum = monitor ? monitor.summary(0) : {};
    const R = $('recvResult'); R.hidden = false;
    R.innerHTML = `<p><b>Kết quả</b></p>
      <p>Thời gian: <b>${formatDuration(report.durationMs)}</b> – Tốc độ trung bình: <b>${formatRate(report.avgBps)}</b></p>
      <p>Đường truyền: <b>${sum.pathLabel || '—'}</b> (${sum.localType || '?'} → ${sum.remoteType || '?'}, ${(sum.protocol || '?').toUpperCase()})</p>
      <p>RTT trung bình: <b>${sum.rttAvgMs != null ? sum.rttAvgMs.toFixed(0) + ' ms' : '—'}</b> – Chunk: <b>${report.chunk / 1024} KB</b></p>
      <p>SHA-256 cục bộ: <code>${report.localHash || '—'}</code></p>
      <p>Số lần gián đoạn được phục hồi: <b>${report.interruptions.length}</b>${report.interruptions.length ? ' (' + report.interruptions.map(i => formatDuration(i.outageMs ?? i.ms)).join(', ') + ')' : ''}</p>`;
    $('downloadBtn').disabled = true;
    if (blob) { $('saveBtn').hidden = false; triggerSave(); }
  });
  receiver.on('error', err => {
    banner('Lỗi: ' + err.message, 'bad'); setStatus('Lỗi'); note('');
    $('downloadBtn').disabled = false;
  });

  function triggerSave() {
    if (!savedBlob) return;
    const url = URL.createObjectURL(savedBlob);
    const a = document.createElement('a');
    a.href = url; a.download = receiver.info.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  $('saveBtn').addEventListener('click', triggerSave);

  // --- Bấm tải -------------------------------------------------------------
  $('downloadBtn').addEventListener('click', async () => {
    const info = receiver.info;
    if (!info) return;
    let sink = null;
    if (canStreamToDisk()) {
      try { sink = await FileSystemSink.pick(info.name); }
      catch (e) { if (e.name === 'AbortError') return; /* lỗi khác → dùng RAM */ }
    }
    if (!sink) {
      if (info.size > 1.5 * 1024 * MB &&
          !confirm('File này rất lớn và trình duyệt sẽ giữ toàn bộ trong RAM, có thể làm tab bị treo. Vẫn tiếp tục?')) return;
      $('memWarn').hidden = false;
      sink = new MemorySink(info.mime);
    }
    $('downloadBtn').disabled = true;
    meter.reset();
    receiver.start(sink);
  });

  $('btnDrop').addEventListener('click', () => link.simulateDrop());

  // Số liệu flow-control phía nhận
  setInterval(() => {
    $('sBuf').textContent = `cửa sổ đang chờ ghi: ${formatBytes(receiver.received - receiver.committed)} (đỉnh ${formatBytes(receiver.windowPeak)})`;
  }, 500);
}

if (match) initReceiver(match[1]); else initSender();
