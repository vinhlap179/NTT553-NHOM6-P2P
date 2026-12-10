/**
 * Công cụ benchmark. Máy gửi điều khiển, máy nhận (mở link #bench-<id>) tự động nhận và đo.
 * Số đo chính (tốc độ) lấy ở PHÍA NHẬN: byte cuối cùng đã ghi / thời gian từ chunk đầu đến chunk cuối.
 */
import { formatBytes, formatRate, formatDuration, loadIceConfig, randomId, toMBps, MB, sleep } from './util.js';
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

// ====================================================================== GUEST
function initGuest(fileId) {
  $('hostView').hidden = true; $('guestView').hidden = false;
  const link = new ReceiverLink({ socket, ice, fileId, clientId: randomId(9), forceRelay: null });
  const receiver = new FileReceiver();
  receiver.autoSink = () => new DiscardSink();
  let monitor = null, runNo = 0;
  window.__p2p = { link, receiver };

  const ban = (t, k = '') => { const b = $('gBanner'); b.hidden = !t; b.textContent = t || ''; b.className = 'banner ' + k; };
  link.join().catch(e => { ban(e.message, 'bad'); setStatus('Lỗi'); });
  link.on('channel', ch => receiver.attach(ch));
  link.on('open', c => {
    monitor?.stop(); monitor = new StatsMonitor(c.pc);
    monitor.on('sample', badge);
    setStatus('Đã kết nối P2P – đang chờ máy gửi bắt đầu');
  });
  link.on('reconnecting', ({ reason, attempt }) => {
    receiver.markLost();
    ban(`Mất kết nối (${reason}) – đang nối lại, lần ${attempt}…`);
  });
  link.on('failed', () => ban('Không nối lại được.', 'bad'));
  link.on('closed', () => ban('Máy gửi đã đóng phiên.', 'bad'));
  receiver.on('stalled', () => link.reconnect('stalled'));
  receiver.reportExtra = () => ({ rx: monitor ? monitor.summary(receiver.t0) : {} });

  const show = raf((done, total) => {
    $('gProgress').value = total ? Math.floor(done * 100 / total) : 100;
    $('gStat').innerHTML = `<span>Lượt <b>${runNo}</b></span><span><b>${formatBytes(done)}</b> / ${formatBytes(total)}</span>`;
  });
  receiver.on('progress', show);
  receiver.on('state', (s, x) => {
    if (s === 'receiving' && x?.resumed) ban('Đã nối lại – tiếp tục nhận ✔', 'ok');
    else if (s === 'receiving') { runNo++; ban(''); setStatus('Đang nhận…'); }
  });
  receiver.on('complete', ({ report }) => {
    setStatus('Hoàn tất lượt ' + runNo);
    const L = $('gLog'); L.hidden = false;
    L.insertAdjacentHTML('afterbegin',
      `<p>Lượt ${runNo}: chunk ${report.chunk / 1024} KB – <b>${formatRate(report.avgBps)}</b> – ${formatDuration(report.durationMs)} – ` +
      `${report.hashOk === true ? 'SHA-256 ✔' : report.hashOk === false ? 'SHA-256 ✘' : 'không băm'}` +
      `${report.interruptions.length ? ' – gián đoạn ' + report.interruptions.length + ' lần' : ''}</p>`);
  });
  receiver.on('error', e => ban('Lỗi: ' + e.message, 'bad'));
}

// ======================================================================= HOST
const COLS = [
  ['ts', 'Thời gian'], ['scenario', 'Kịch bản'], ['sizeMB', 'MB'], ['chunkKB', 'Chunk'], ['run', 'Lần'],
  ['mode', 'Loại'], ['avgMBps', 'Tốc độ TB (MB/s)'], ['peakMBps', 'Đỉnh (MB/s)'], ['durationS', 'Thời gian (s)'],
  ['path', 'Đường truyền'], ['cand', 'Candidate'], ['proto', 'Giao thức'], ['rttMs', 'RTT TB (ms)'],
  ['hash', 'SHA-256'], ['interruptions', 'Gián đoạn'], ['recoverS', 'Gián đoạn TB (s)'],
  ['pauseBuf', 'Dừng (bộ đệm)'], ['pauseWin', 'Dừng (cửa sổ)'], ['maxBufKB', 'Bộ đệm tối đa (KB)'], ['ok', 'Kết quả'],
];
const STORE = 'p2pshare-bench-v1';
const loadRows = () => { try { return JSON.parse(localStorage.getItem(STORE) || '[]'); } catch { return []; } };
const saveRows = r => { try { localStorage.setItem(STORE, JSON.stringify(r)); } catch {} };

function initHost() {
  let rows = loadRows();
  let sender = null, hub = null, monitor = null, source = null, stopFlag = false, running = false;

  const fmt = v => v == null ? '' : typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(2)) : v;
  function renderTable() {
    $('resTable').innerHTML = '<tr>' + COLS.map(c => `<th>${c[1]}</th>`).join('') + '</tr>' +
      rows.map(r => '<tr>' + COLS.map(c => `<td>${fmt(r[c[0]])}</td>`).join('') + '</tr>').join('');
  }
  renderTable();

  const toTSV = () => [COLS.map(c => c[1]).join('\t'), ...rows.map(r => COLS.map(c => fmt(r[c[0]])).join('\t'))].join('\n');
  $('btnCopy').onclick = () => navigator.clipboard?.writeText(toTSV()).then(() => { $('btnCopy').textContent = 'Đã sao chép ✔'; setTimeout(() => $('btnCopy').textContent = 'Sao chép (dán vào Excel)', 1800); });
  $('btnCsv').onclick = () => {
    const csv = '\ufeff' + [COLS.map(c => c[1]).join(','), ...rows.map(r => COLS.map(c => `"${String(fmt(r[c[0]])).replace(/"/g, '""')}"`).join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `benchmark-${Date.now()}.csv`; a.click();
  };
  $('btnClear').onclick = () => { if (confirm('Xoá toàn bộ bảng kết quả?')) { rows = []; saveRows(rows); renderTable(); } };

  const num = (id, d) => { const v = parseFloat($(id).value.replace(',', '.')); return Number.isFinite(v) && v >= 0 ? v : d; };

  $('btnCreate').onclick = async () => {
    $('btnCreate').disabled = true;
    const sizeMB = num('cSize', 100);
    const forceRelay = $('cRelay').checked;
    const hash = $('cHash').checked;
    source = new SyntheticSource(Math.round(sizeMB * MB));
    sender = new FileSender({ source, opts: { chunkSize: 65536, hash } });
    hub = new SenderHub({ socket, ice, forceRelay });
    window.__p2p = { sender, hub };

    hub.on('peer', peer => sender.attach(peer));
    hub.on('peer-open', peer => {
      monitor?.stop(); monitor = new StatsMonitor(peer.pc);
      monitor.on('sample', badge);
      const l = $('peerLine'); l.hidden = false; l.className = 'banner ok';
      l.textContent = 'Máy nhận đã kết nối P2P ✔';
      setStatus('Sẵn sàng chạy bài đo');
      $('btnRun').disabled = $('btnFault').disabled = !sender.ctxs.size;
    });
    hub.on('peer-close', () => { if (!running) { $('peerLine').className = 'banner'; $('peerLine').textContent = 'Máy nhận ngắt kết nối – chờ nối lại…'; } });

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

    if (hash) {
      $('hashRow').hidden = false; $('hashProgress').hidden = false;
      await sender.computeHash(raf((d, t) => { $('hashProgress').value = Math.floor(d * 100 / t); }));
      $('hashText').textContent = sender.info.hash; $('hashProgress').hidden = true;
    }
  };

  // ---- Chạy một lượt truyền, trả về hàng kết quả ------------------------
  function once(emitter, ev, timeoutMs) {
    return new Promise((resolve, reject) => {
      const off = emitter.on(ev, (...a) => { off(); clearTimeout(t); resolve(a); });
      const t = setTimeout(() => { off(); reject(new Error('Hết thời gian chờ')); }, timeoutMs);
    });
  }

  async function runOne({ chunkKB, runNo, scenario, mode, faultAt = [] }) {
    const rateMBps = num('cRate', 0);
    sender.newRun({ chunkSize: chunkKB * 1024, rateLimit: rateMBps * MB });
    const sizeMB = source.size / MB;
    const timeout = Math.max(120000, source.size / (0.3 * MB) * 1000);

    // Đợi người nhận bắt đầu (receiver autoSink) rồi theo dõi tiến độ
    const ctx0 = [...sender.ctxs.values()][0];
    const faults = [...faultAt];
    const offProg = sender.on('progress', ctx => {
      const frac = ctx.acked / source.size;
      $('runProgress').value = Math.floor(frac * 100);
      if (faults.length && frac >= faults[0]) { faults.shift(); setStatus(`⚡ Đang ngắt kết nối (${Math.round(frac * 100)}%)…`); hub.dropAll(); }
    });
    const donePromise = once(sender, 'done', timeout);
    let m;
    try { [, m] = await donePromise; } finally { offProg(); }
    const rep = m.report || {};
    const ctx = [...sender.ctxs.values()][0] || ctx0;
    const sum = monitor ? monitor.summary(ctx.startedAt || 0) : {};
    const rx = rep.rx || {};
    const inter = rep.interruptions || [];
    const row = {
      ts: new Date().toLocaleTimeString('vi-VN'),
      scenario, sizeMB: Math.round(sizeMB), chunkKB, run: runNo, mode,
      avgMBps: toMBps(rep.avgBps), peakMBps: sum.peakRate != null ? toMBps(sum.peakRate) : null,
      durationS: rep.durationMs / 1000,
      path: sum.pathLabel || rx.pathLabel, cand: `${sum.localType || '?'}→${sum.remoteType || '?'}`,
      proto: (sum.protocol || '?').toUpperCase() + (sum.relayProtocol ? '/' + sum.relayProtocol.toUpperCase() : ''),
      rttMs: sum.rttAvgMs != null ? sum.rttAvgMs : rx.rttAvgMs,
      hash: rep.hashOk === true ? 'khớp' : rep.hashOk === false ? 'KHÔNG khớp' : 'tắt',
      interruptions: inter.length,
      recoverS: inter.length ? inter.reduce((a, i) => a + (i.outageMs ?? i.ms), 0) / inter.length / 1000 : null,
      pauseBuf: ctx.pauses.buffer, pauseWin: ctx.pauses.window, maxBufKB: Math.round(ctx.maxBuffered / 1024),
      ok: m.ok ? 'Đạt' : 'Không đạt',
    };
    if (rateMBps > 0) row.scenario += ` (giới hạn ${rateMBps} MB/s)`;
    return row;
  }

  async function runMatrix({ fault }) {
    if (running || !sender) return;
    running = true; stopFlag = false;
    $('btnRun').disabled = $('btnFault').disabled = true; $('btnStop').disabled = false;
    const chunks = [[16, 'c16'], [32, 'c32'], [64, 'c64']].filter(([, id]) => $(id).checked).map(c => c[0]);
    if (!chunks.length) chunks.push(64);
    const repeat = Math.max(1, Math.round(num('cRepeat', 3)));
    const scenario = fault ? ($('cScenario').value + ' + đứt kết nối') : $('cScenario').value;
    const total = chunks.length * repeat; let k = 0;
    try {
      if ($('cWarm').checked && !fault) {
        // Lượt khởi động: đưa SCTP qua giai đoạn slow-start & để JIT nóng máy; kết quả bị bỏ.
        $('runStat').innerHTML = '<span>Đang chạy lượt khởi động (warm-up)…</span>';
        setStatus('Warm-up…');
        await runOne({ chunkKB: chunks[0], runNo: 0, scenario, mode: 'warm-up' });
      }
      for (const ck of chunks) {
        for (let r = 1; r <= repeat; r++) {
          if (stopFlag) throw new Error('Đã dừng');
          k++;
          $('runProgress').value = 0;
          $('runStat').innerHTML = `<span>Lượt <b>${k}/${total}</b></span><span>Chunk <b>${ck} KB</b></span><span>Lần <b>${r}/${repeat}</b></span>`;
          setStatus(`Đang đo ${k}/${total}…`);
          const row = await runOne({ chunkKB: ck, runNo: r, scenario, mode: fault ? 'đứt kết nối' : 'bình thường', faultAt: fault ? [0.3, 0.6] : [] });
          rows.push(row); saveRows(rows); renderTable();
          await sleep(500);
        }
      }
      setStatus('Hoàn tất bài đo ✔');
    } catch (e) {
      setStatus('Dừng: ' + e.message);
      sender.abortAll();
    } finally {
      running = false; $('btnRun').disabled = $('btnFault').disabled = false; $('btnStop').disabled = true;
    }
  }
  $('btnRun').onclick = () => runMatrix({ fault: false });
  $('btnFault').onclick = () => runMatrix({ fault: true });
  $('btnStop').onclick = () => { stopFlag = true; sender?.abortAll(); };
}

if (match) initGuest(match[1]); else initHost();
