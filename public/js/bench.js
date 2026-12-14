/**
 * Công cụ benchmark. Máy gửi điều khiển, máy nhận tự động nhận và đo.
 * Đã cập nhật để tương thích với kiến trúc FileSender/FileReceiver mới.
 */
import { formatBytes, formatRate, formatDuration, loadIceConfig, randomId, MB, sleep } from './util.js';
import { SenderHub, ReceiverLink } from './peer.js';
import { FileSender, FileReceiver } from './transfer.js';
import { SyntheticSource } from './sources.js';
import { DiscardSink } from './sinks.js';
import { StatsMonitor } from './stats.js';

const $ = id => document.getElementById(id);
const socket = io();
const ice = await loadIceConfig();
const match = location.hash.match(/^#bench-([A-Za-z0-9_-]{1,128})$/);
window.addEventListener('hashchange', () => location.reload());

const setStatus = t => { $('status').textContent = t; };
const raf = fn => { let p = false, a; return (...x) => { a = x; if (p) return; p = true; requestAnimationFrame(() => { p = false; fn(...a); }); }; };
function badge(s) {
  const b = $('pathBadge'); b.hidden = false;
  b.textContent = s.path === 'relay' ? '🔁 TURN relay' : s.path === 'unknown' ? '…' : '⚡ P2P trực tiếp';
  b.className = 'badge ' + (s.path === 'relay' ? 'relay' : s.path === 'unknown' ? '' : 'p2p');
}

// ====================================================================== GUEST (MÁY NHẬN)
function initGuest(fileId) {
  $('hostView').hidden = true; $('guestView').hidden = false;
  const link = new ReceiverLink({ socket, ice, fileId, clientId: randomId(9), forceRelay: null });
  const receiver = new FileReceiver();
  let monitor = null, startTime = 0, endTime = 0;
  
  window.__p2p = { link, receiver };

  const ban = (t, k = '') => { const b = $('gBanner'); b.hidden = !t; b.textContent = t || ''; b.className = 'banner ' + k; };
  
  link.join().catch(e => { ban(e.message, 'bad'); setStatus('Lỗi'); });
  
  link.on('channel', ch => receiver.attach(ch));
  
  link.on('open', c => {
    monitor?.stop(); monitor = new StatsMonitor(c.pc);
    monitor.on('sample', badge);
    setStatus('Đã kết nối P2P – đang chờ máy gửi...');
  });

  // Chỉ bắt đầu tải khi đã có info VÀ máy gửi đã bấm "Chạy" (bench:go),
  // để thời gian đo của hai bên khớp nhau.
  let infoReady = false, goReceived = false;
  const tryStart = () => {
    if (!infoReady || !goReceived || receiver.state !== 'ready') return;
    ban('Bắt đầu nhận dữ liệu...', 'ok');
    setStatus('Đang nhận...');
    startTime = performance.now();
    receiver.start(new DiscardSink());   // bỏ dữ liệu ngay sau khi đếm, không tốn RAM/đĩa
  };
  receiver.on('info', () => {
    infoReady = true;
    if (!goReceived) { ban('Đã nhận thông tin file. Chờ máy gửi bấm "Chạy bài đo"…', 'ok'); setStatus('Sẵn sàng - chờ máy gửi'); }
    tryStart();
  });
  socket.on('bench:go', () => { goReceived = true; tryStart(); });

  const show = raf((done, total) => {
    $('gProgress').value = total ? Math.floor(done * 100 / total) : 100;
    $('gStat').innerHTML = `<span><b>${formatBytes(done)}</b> / ${formatBytes(total)}</span>`;
  });
  receiver.on('progress', show);

  receiver.on('complete', () => {
    endTime = performance.now();
    const durationMs = endTime - startTime;
    const avgBps = (receiver.info.size / durationMs) * 1000;
    
    setStatus('Hoàn tất');
    ban('Tải xong ✔', 'ok');
    
    const L = $('gLog'); L.hidden = false;
    L.insertAdjacentHTML('afterbegin',
      `<p>Hoàn thành: <b>${formatRate(avgBps)}</b> – ${formatDuration(durationMs)} (File: ${formatBytes(receiver.info.size)})</p>`);
      
    // Gửi kết quả ngược lại cho Host (thông qua Socket.io signaling)
    socket.emit('bench:result', { avgBps, durationMs });
  });

  receiver.on('error', e => ban('Lỗi: ' + e.message, 'bad'));
}

// ======================================================================= HOST (MÁY GỬI)
const COLS = [
  ['ts', 'Thời gian'], ['scenario', 'Kịch bản'], ['sizeMB', 'MB'], ['chunkKB', 'Chunk'],
  ['avgMBps', 'Tốc độ TB (MB/s)'], ['durationS', 'Thời gian (s)'],
  ['path', 'Đường truyền'], ['cand', 'Candidate'], ['rtt', 'RTT TB (ms)'], ['proto', 'Giao thức'], ['ok', 'Kết quả'],
];
const STORE = 'p2pshare-bench-v1';
const loadRows = () => { try { return JSON.parse(localStorage.getItem(STORE) || '[]'); } catch { return []; } };
const saveRows = r => { try { localStorage.setItem(STORE, JSON.stringify(r)); } catch {} };

function initHost() {
  let rows = loadRows();
  let sender = null, hub = null, monitor = null, source = null, running = false;
  let startTime = 0, faultCount = 0;

  const fmt = v => v == null ? '' : typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(2)) : v;
  function renderTable() {
    $('resTable').innerHTML = '<tr>' + COLS.map(c => `<th>${c[1]}</th>`).join('') + '</tr>' +
      rows.map(r => '<tr>' + COLS.map(c => `<td>${fmt(r[c[0]])}</td>`).join('') + '</tr>').join('');
  }
  renderTable();

  const toTSV = () => [COLS.map(c => c[1]).join('\t'), ...rows.map(r => COLS.map(c => fmt(r[c[0]])).join('\t'))].join('\n');
  $('btnCopy').onclick = () => navigator.clipboard?.writeText(toTSV()).then(() => { $('btnCopy').textContent = 'Đã sao chép ✔'; setTimeout(() => $('btnCopy').textContent = 'Sao chép', 1800); });
  $('btnCsv').onclick = () => {
    const csv = '\ufeff' + [COLS.map(c => c[1]).join(','), ...rows.map(r => COLS.map(c => `"${String(fmt(r[c[0]])).replace(/"/g, '""')}"`).join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `benchmark-${Date.now()}.csv`; a.click();
  };
  $('btnClear').onclick = () => { if (confirm('Xoá toàn bộ bảng kết quả?')) { rows = []; saveRows(rows); renderTable(); } };

  const num = (id, d) => { const v = parseFloat($(id).value.replace(',', '.')); return Number.isFinite(v) && v >= 0 ? v : d; };

  // Lắng nghe kết quả do máy Guest gửi về
  socket.on('bench:result', ({ avgBps, durationMs }) => {
    if (!running) return;
    running = false;
    $('btnRun').disabled = $('btnFault').disabled = false;
    
    const sum = monitor ? monitor.summary(startTime) : {};
    const row = {
      ts: new Date().toLocaleTimeString('vi-VN'),
      scenario: $('cScenario').value + (faultCount > 0 ? ' (đứt kết nối)' : ''),
      sizeMB: Math.round(source.size / MB), 
      chunkKB: 64, // Cố định 64KB trong bản rút gọn này
      avgMBps: avgBps / MB,
      durationS: durationMs / 1000,
      path: sum.pathLabel || '—', 
      cand: `${sum.localType || '?'}→${sum.remoteType || '?'}`,
      rtt: sum.rttAvgMs,
      proto: (sum.protocol || '?').toUpperCase(),
      ok: 'Đạt',
    };
    rows.push(row); saveRows(rows); renderTable();
    setStatus('Hoàn tất bài đo ✔');
    $('runProgress').value = 100;
  });

  $('btnCreate').onclick = async () => {
    $('btnCreate').disabled = true;
    const sizeMB = num('cSize', 100);
    const forceRelay = $('cRelay').checked;
    
    source = new SyntheticSource(Math.round(sizeMB * MB));
    sender = new FileSender({ source, opts: { chunkSize: 65536 } });
    hub = new SenderHub({ socket, ice, forceRelay });
    window.__p2p = { sender, hub };

    hub.on('peer', peer => sender.attach(peer));
    hub.on('peer-open', peer => {
      monitor?.stop(); monitor = new StatsMonitor(peer.pc);
      monitor.on('sample', badge);
      const l = $('peerLine'); l.hidden = false; l.className = 'banner ok';
      l.textContent = 'Máy nhận đã kết nối P2P ✔';
      setStatus('Sẵn sàng chạy bài đo');
      $('btnRun').disabled = $('btnFault').disabled = false;
    });
    hub.on('peer-close', () => { 
        if (!running) { 
            $('peerLine').className = 'banner'; 
            $('peerLine').textContent = 'Máy nhận ngắt kết nối – chờ nối lại…'; 
            $('btnRun').disabled = $('btnFault').disabled = true;
        } 
    });

    try {
      const id = await hub.start({ name: source.name, size: source.size }, { forceRelay });
      const link = `${location.origin}${location.pathname}#bench-${id}`;
      $('shareLink').value = link; $('linkBox').hidden = false; $('runCard').hidden = false;
      const qr = qrcode(0, 'M'); qr.addData(link); qr.make();
      $('qrCode').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
      $('copyBtn').onclick = () => navigator.clipboard?.writeText(link);
      setStatus('Đang chờ máy nhận mở link…');
      const pl = $('peerLine'); pl.hidden = false; pl.className = 'banner'; pl.textContent = 'Đang chờ máy nhận mở link…';
    } catch (e) { setStatus('Lỗi: ' + e.message); return; }

    // Chờ quá trình băm SHA-256 hoàn tất
    $('hashRow').hidden = false; $('hashProgress').hidden = false;
    sender.on('ready', () => {
        $('hashText').textContent = "Đã sẵn sàng (Piece Hashes)";
        $('hashProgress').hidden = true;
    });
  };

  // Theo dõi tiến trình gửi để kích hoạt ngắt kết nối giả lập
  let lastFrac = 0;
  const checkFault = (ctx) => {
    if (!running) return;
    const frac = ctx.sent / source.size;
    $('runProgress').value = Math.floor(frac * 100);
    
    // Kịch bản đứt kết nối: ngắt ở 30% và 60%
    if (faultCount === 1 && frac >= 0.3) { 
        faultCount++; 
        setStatus(`⚡ Đang ngắt kết nối (${Math.round(frac * 100)}%)…`); 
        hub.dropAll(); 
    }
    if (faultCount === 2 && frac >= 0.6) { 
        faultCount++; 
        setStatus(`⚡ Đang ngắt kết nối (${Math.round(frac * 100)}%)…`); 
        hub.dropAll(); 
    }
    lastFrac = frac;
  };

  $('btnRun').onclick = () => {
    if (running) return;
    running = true; faultCount = 0;
    $('btnRun').disabled = $('btnFault').disabled = true;
    $('runProgress').value = 0;
    startTime = performance.now();
    setStatus('Đang đo…');
    socket.emit('bench:go');   // báo máy nhận bắt đầu tải
    
    // Kích hoạt chế độ đo ở máy Guest (gửi một sự kiện qua DataChannel hoặc chỉ cần thả cho nó tự chạy)
    // Vì FileReceiver tự nhận 'info' và start, ta không cần làm gì cả.
  };

  $('btnFault').onclick = () => {
    if (running) return;
    running = true; faultCount = 1; // Bật cờ báo hiệu sẽ có đứt kết nối
    $('btnRun').disabled = $('btnFault').disabled = true;
    $('runProgress').value = 0;
    startTime = performance.now();
    setStatus('Đang đo kịch bản đứt kết nối…');
    socket.emit('bench:go');
  };
  
  $('btnStop').onclick = () => { 
      running = false; 
      sender?.abortAll(); 
      $('btnRun').disabled = $('btnFault').disabled = false;
      setStatus('Đã dừng');
  };

  // Gắn hàm theo dõi tiến trình vào sự kiện progress của sender (được gọi liên tục)
  setInterval(() => {
      if (!running || !sender) return;
      for (const ctx of sender.ctxs.values()) checkFault(ctx);
  }, 100);
}

if (match) initGuest(match[1]); else initHost();