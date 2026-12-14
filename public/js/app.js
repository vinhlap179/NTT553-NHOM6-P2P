/**
 * Giao diện chính: Đã nâng cấp lên kiến trúc Mạng lưới (Mesh/Swarm).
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
  if (params.get('relay') === '1') $('optRelay').checked = true;
  if (params.get('debug') === '1') { $('tech').open = true; $('advOpts').open = true; }

  let sender = null, hub = null, started = false;
  const peerRows = new Map();   
  const monitors = new Map();   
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
    const opts = { chunkSize: Number($('optChunk').value) || 65536 };
    
    // Sender bây giờ là Seeder (chỉ phục vụ các mảnh)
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
      setStatus('Đang chờ người nhận kết nối...');
    } catch (e) {
      setStatus('Lỗi: ' + e.message);
      return;
    }

    $('hashRow').hidden = false; $('hashProgress').hidden = false;
    sender.on('ready', () => {
        $('hashText').textContent = "Đã sẵn sàng (Piece Hashes)";
        $('hashProgress').hidden = true;
    });
    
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
    el.innerHTML = `<div class="top"><b>Leecher #${++n}</b><span class="st">Đang kết nối…</span></div>
      <progress max="100" value="0"></progress><div class="statline"></div>`;
    $('peers').appendChild(el);
    r = { el, meter: new RateMeter(), st: el.querySelector('.st'), bar: el.querySelector('progress'), info: el.querySelector('.statline') };
    peerRows.set(clientId, r);
    return r;
  }

  function wire() {
    const refreshPeer = rafThrottle(ctx => {
      const r = peerRow(ctx.clientId);
      r.meter.add(ctx.sent);
      r.info.innerHTML = `<span>Đã gửi: <b>${formatBytes(ctx.sent)}</b></span><span>Tốc độ: <b>${formatRate(r.meter.rate())}</b></span>`;
    });

    hub.on('peer', peer => { 
        peerRow(peer.clientId); 
        sender.attach(peer); 
    });
    
    hub.on('peer-open', peer => {
      const r = peerRow(peer.clientId);
      r.st.textContent = 'Đã kết nối P2P (Seeder)';
      monitors.get(peer.clientId)?.stop();
      const m = new StatsMonitor(peer.pc);
      monitors.set(peer.clientId, m);
      m.on('sample', s => { updateTech(s); r.pathLabel = s.pathLabel; r.rtt = s.rttMs; });
      $('btnDrop').disabled = false;
      setStatus('Có Leecher kết nối. Đang phục vụ...');
    });
    
    hub.on('peer-state', (peer, st) => {
      if (st === 'failed' || st === 'disconnected') {
        peerRow(peer.clientId).st.textContent = 'Mất kết nối – chờ nối lại…';
      } else if (st === 'connected') {
        peerRow(peer.clientId).st.textContent = 'Đã kết nối P2P (Seeder)';
      }
    });

    // [NEW] Xử lý khi Leecher đóng tab
    hub.on('peer-close', peer => {
      const r = peerRow(peer.clientId);
      r.st.textContent = 'Đã ngắt kết nối (Leecher rời đi)';
      r.st.style.color = '#dc2626'; // Màu đỏ
      monitors.get(peer.clientId)?.stop();
      monitors.delete(peer.clientId);
    });
    
    sender.on('progress', refreshPeer);
    
    $('btnDrop').addEventListener('click', () => {
      hub.dropAll();
      setStatus('Đã ngắt kết nối P2P. Người nhận sẽ tự nối lại, không cần F5.');
    });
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
  let monitor = null, savedBlob = null;
  const meter = new RateMeter();

  window.__p2p = { link, receiver, socket, get monitor() { return monitor; } };

  const banner = (text, kind = '') => {
    const b = $('recvBanner');
    b.hidden = !text; b.textContent = text || ''; b.className = 'banner ' + kind;
  };
  const note = t => { $('receiveNote').textContent = t; };

  // --- Kết nối mạng lưới ---------------------------------------------------
  link.join().then(res => {
    $('incomingName').textContent = res.meta.name;
    $('incomingSize').textContent = formatBytes(res.meta.size);
    
    if (res.senderOnline) {
      note('Đang tìm kiếm các Peer trong mạng lưới...');
    } else {
      note('Máy gửi gốc đang offline. Đang tìm Peer khác có file...');
      banner('Máy gửi gốc đã rời đi, đang kết nối với các Seeder khác', 'bad');
    }
    setStatus('Đang bắt tay WebRTC (Mesh)...');
  }).catch(e => { banner(e.message, 'bad'); setStatus('Lỗi'); note(''); });

  // Khi có kênh kết nối mới (từ Sender hoặc từ một Leecher khác)
  link.on('channel', (ch, peerId) => {
      receiver.attach(ch, peerId);
  });

  link.on('open', c => {
    monitor?.stop();
    monitor = new StatsMonitor(c.pc);
    monitor.on('sample', updateTech);
    $('btnDrop').disabled = false;
    
    // Nếu chưa tải hoặc đang tải thì cập nhật status
    if (receiver.state !== 'done' && receiver.state !== 'receiving') {
      setStatus('Đã kết nối vào mạng lưới!');
      note('Sẵn sàng nhận dữ liệu từ Swarm.');
    }
  });

  // --- [NEW] Các sự kiện sinh tồn của Swarm --------------------------------
  
  // Báo cho người dùng biết họ đã thành Seeder
  receiver.on('seeding', () => {
    banner('🌱 Bạn đang chia sẻ file cho mạng lưới!', 'ok');
    note('Đã tải xong 100%. Bạn trở thành Seeder thay thế cho máy gốc.');
    setStatus('Hoạt động như Seeder');
  });

  // Khi Sender gốc rớt mạng
  link.on('sender-offline', () => {
    if (receiver.state === 'done' || receiver.isComplete()) {
      note('Người gửi gốc đã rời đi. Bạn vẫn đang chia sẻ file này cho người khác.');
    } else {
      note('⚠️ Người gửi gốc đã rời đi. Đang tải nốt từ các Peer khác (nếu có)...');
      banner('Mất kết nối với máy gửi gốc. Swarm vẫn đang hoạt động.', 'bad');
    }
  });

  // Khi Sender gốc quay lại
  link.on('sender-online', () => {
    note('Người gửi gốc đã quay trở lại.');
    if (receiver.state !== 'done' && !receiver.isComplete()) {
      banner('', ''); // Xoá banner lỗi
    }
  });

  // Khi một Peer khác (Leecher) rời đi
  link.on('peer-left', (peerId) => {
    console.log(`Peer ${peerId} đã rời mạng lưới.`);
  });

  // --- Gián đoạn & tự nối lại ---------------------------------------------
  let reconnects = 0, resumes = 0;
  const updResume = () => { $('sResume').textContent = `${reconnects} / ${resumes}`; };
  receiver.on('interrupted', ({ receivedBytes }) => {
    reconnects++; updResume();
    banner(`Mất kết nối P2P. Đang thử nối lại… Phần đã nhận (${formatBytes(receivedBytes)}) được giữ nguyên.`, 'bad');
    setStatus('Mất kết nối – đang nối lại…');
  });
  receiver.on('resumed', ({ receivedBytes, outageMs }) => {
    resumes++; updResume();
    banner(`Đã nối lại thành công – tiếp tục từ ${formatBytes(receivedBytes)} ✔ (gián đoạn ${formatDuration(outageMs)})`, 'ok');
    setStatus('Đang tải song song (Swarm)...');
  });
  receiver.on('stalled', ({ count }) => {
    // Lần đầu chỉ xin lại; từ lần thứ hai mới dựng lại kết nối
    if (count >= 2) {
      banner('Không nhận được dữ liệu trong 12 giây – đang dựng lại kết nối…', 'bad');
      link.simulateDrop();
    }
  });
  receiver.on('starved', () => {
    banner('Chưa có peer nào đang giữ phần dữ liệu còn thiếu (người gửi gốc đã rời đi và các peer khác chưa tải xong). Hãy chờ người gửi quay lại hoặc có Seeder.', 'bad');
    setStatus('Chờ nguồn dữ liệu…');
  });
  link.on('reconnecting', ({ attempt }) => {
    if (receiver.state === 'receiving') note(`Đang nối lại (lần ${attempt})…`);
  });
  link.on('failed', () => {
    banner('Không thể nối lại sau nhiều lần thử. Hãy tải lại trang hoặc xin link mới.', 'bad');
    setStatus('Thất bại');
  });

  // --- Thông tin file ------------------------------------------------------
  receiver.on('info', info => {
    $('incomingName').textContent = info.name;
    $('incomingSize').textContent = formatBytes(info.size);
    $('incomingHash').textContent = `Đã xác thực ${info.totalChunks} mảnh`;
    if (receiver.state === 'ready') {
      note('Sẵn sàng. Bấm "Tải file xuống" để bắt đầu tải song song.');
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
  
  receiver.on('state', (s) => {
    if (s === 'receiving') {
      banner(''); setStatus('Đang tải song song (Swarm)...'); note('Nhận dữ liệu từ nhiều nguồn...');
    } else if (s === 'verifying') {
      note('Đã nhận đủ. Đang ghép file...');
    }
  });

  receiver.on('complete', async ({ blob }) => {
    if (monitor) await monitor.poll();
    savedBlob = blob || null;
    $('receiveProgress').value = 100;
    
    // Không xoá banner nếu đang có thông báo seeding
    if (receiver.state !== 'done') banner('');
    
    setStatus('Hoàn tất');
    note('Tải xong. Toàn vẹn dữ liệu (Piece Hashes) đã được xác thực ✔');
    
    const R = $('recvResult'); R.hidden = false;
    R.innerHTML = `<p><b>Kết quả:</b> Đã tải thành công từ mạng lưới P2P.</p>`;
    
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
      catch (e) { if (e.name === 'AbortError') return; }
    }
    if (!sink) {
      if (info.size > 1.5 * 1024 * MB &&
          !confirm('File rất lớn, trình duyệt có thể giữ trong RAM. Vẫn tiếp tục?')) return;
      $('memWarn').hidden = false;
      sink = new MemorySink(info.mime);
    }
    $('downloadBtn').disabled = true;
    meter.reset();
    receiver.start(sink);
  });

  // Nút giả lập rớt mạng
  $('btnDrop').addEventListener('click', () => {
      // Đóng toàn bộ kết nối WebRTC; ReceiverLink sẽ tự nối lại, FileReceiver giữ phần đã nhận
      link.simulateDrop();
      setStatus('Đã ngắt kết nối – đang tự nối lại…');
  });
}

if (match) initReceiver(match[1]); else initSender();