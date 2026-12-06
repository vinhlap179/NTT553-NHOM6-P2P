/**
 * Truyền file qua RTCDataChannel – phần của Anh Duy (STT 8, 9, 10, 11, 16 + test file 1 GB).
 *
 *  STT 8  Sender : chia file thành chunk 16/32/64 KB bằng File.slice()
 *  STT 9  Backpressure : bufferedAmount + bufferedamountlow (+ cửa sổ ACK đầu–cuối)
 *  STT 10 Receiver : nhận metadata, ghép chunk, tải file (ghi ra đĩa qua OPFS nên file lớn không tràn RAM)
 *  STT 11 SHA-256 : băm tăng dần ở hai đầu, so khớp khi kết thúc
 *  STT 16 getStats: xem stats.js
 *
 * Gắn vào code của nhóm bằng cách bọc window.setupDataChannel (giống bản demo cũ) và dùng
 * window.P2PFileUI của index.html → KHÔNG phải sửa client.js / server / giao diện của các bạn.
 *
 * Giao thức (kênh DataChannel ordered, JSON cho điều khiển, ArrayBuffer cho dữ liệu):
 *   R→S file-request                      người nhận xin file (tự gửi khi kênh mở)
 *   S→R file-start {name,size,mime,chunk,sha}
 *   S→R <chunk nhị phân> ...
 *   R→S ack {offset}                      đã GHI XONG đến offset  → mở rộng cửa sổ
 *   S→R file-end {size,sha256}
 *   R→S file-done {ok,report}             kết quả xác minh + số liệu đo
 *
 * Tuỳ chọn trên URL của TRANG NGƯỜI GỬI:  /?chunk=16384|32768|65536   /?hash=0 (tắt SHA-256)
 */
(() => {
  "use strict";

  const oldSetup = window.setupDataChannel;
  const ui = window.P2PFileUI;

  if (typeof oldSetup !== "function" || !ui) {
    console.error("Chua tim thay WebRTC core hoac P2PFileUI");
    return;
  }

  const receiver = /^#file-[a-zA-Z0-9_-]+$/.test(location.hash);
  const params = new URLSearchParams(location.search);

  const KB = 1024;
  const MB = 1024 * KB;

  const CFG = {
    chunk: [16 * KB, 32 * KB, 64 * KB].includes(Number(params.get("chunk")))
      ? Number(params.get("chunk")) : 16 * KB,
    high: 1 * MB,        // bufferedAmount vượt mức này → dừng gửi
    low: 256 * KB,       // hạ xuống mức này → gửi tiếp (bufferedAmountLowThreshold)
    window: 8 * MB,      // tối đa 8 MB "đã gửi nhưng người nhận chưa ghi xong"
    ackEvery: 512 * KB,  // người nhận ACK sau mỗi 512 KB đã ghi
    readBlock: 1 * MB,   // đọc file theo khối 1 MB rồi cắt thành chunk
    hash: params.get("hash") !== "0",
  };

  // ------------------------------------------------------------ tiện ích UI
  const fmtBytes = n => {
    if (!Number.isFinite(n)) return "—";
    if (n < 1024) return n + " B";
    const u = ["KB", "MB", "GB", "TB"];
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4);
    return (n / 1024 ** i).toFixed(i >= 3 ? 2 : 1) + " " + u[i - 1];
  };
  const fmtRate = bps => (Number.isFinite(bps) ? (bps / MB).toFixed(2) + " MB/s" : "—");
  const fmtSec = ms => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) + " s" : "—");

  function note(message) {
    const target = document.getElementById(receiver ? "receiveNote" : "status");
    if (target) target.textContent = message;
  }

  const getPc = () => (typeof peerConnection !== "undefined" ? peerConnection : null);

  // Khung hiển thị số liệu (tự chèn vào trang, không sửa index.html)
  let live = { buffered: 0, pauses: { buffer: 0, window: 0 }, rate: 0 };
  let resultHtml = "";
  let lastReport = null;

  function panel() {
    let el = document.getElementById("p2p-metrics");
    if (!el) {
      el = document.createElement("div");
      el.id = "p2p-metrics";
      el.style.cssText = "max-width:800px;margin:18px auto;padding:14px 18px;background:#fff;" +
        "border:1px solid #e1e8f2;border-radius:14px;font-size:14px;color:#15233b;line-height:1.7";
      (document.querySelector("main") || document.body).appendChild(el);
    }
    return el;
  }

  function renderPanel() {
    const s = window.P2PStats && window.P2PStats.current && window.P2PStats.current.latest;
    const rows = [];
    if (s) {
      rows.push(`Đường truyền: <b>${s.pathLabel}</b> (${s.localType || "?"} → ${s.remoteType || "?"}, ` +
        `${(s.protocol || "?").toUpperCase()}${s.relayProtocol ? " / relay " + s.relayProtocol.toUpperCase() : ""})`);
      rows.push(`RTT: <b>${s.rttMs != null ? s.rttMs.toFixed(0) + " ms" : "—"}</b> &nbsp; ` +
        `Tốc độ (getStats): vào <b>${fmtRate(s.inRate)}</b> / ra <b>${fmtRate(s.outRate)}</b>`);
    }
    if (!receiver) {
      rows.push(`Bộ đệm gửi: <b>${fmtBytes(live.buffered)}</b> &nbsp; ` +
        `Số lần tạm dừng (bộ đệm / cửa sổ ACK): <b>${live.pauses.buffer} / ${live.pauses.window}</b> &nbsp; ` +
        `Chunk: <b>${CFG.chunk / KB} KB</b>`);
    }
    if (!rows.length && !resultHtml) return;
    panel().innerHTML = "<b>Số liệu kết nối</b><br>" + rows.join("<br>") + resultHtml;
  }

  setInterval(renderPanel, 500);

  // ===================================================================== SENDER
  function waitForRoom(channel, st) {
    // Chờ 'bufferedamountlow' / ACK mới (st.wake); timer 250 ms phòng trình duyệt bỏ lỡ sự kiện
    return new Promise(res => {
      const t = setTimeout(res, 250);
      st.wake = () => { clearTimeout(t); res(); };
    });
  }

  async function gate(channel, st) {
    for (;;) {
      if (st.aborted || channel.readyState !== "open") throw new Error("Kết nối đã đóng giữa chừng");
      const bufOk = channel.bufferedAmount <= CFG.high;
      const winOk = st.sent - st.acked < CFG.window;
      if (bufOk && winOk) return;
      if (!bufOk) st.pauses.buffer++; else st.pauses.window++;
      live.pauses = st.pauses;
      await waitForRoom(channel, st);
    }
  }

  async function sendFile(channel, st) {
    const file = ui.getSelectedFile();
    if (!file) throw new Error("Người gửi chưa chọn file");

    const pc = getPc();
    const maxMsg = pc && pc.sctp && Number.isFinite(pc.sctp.maxMessageSize) ? pc.sctp.maxMessageSize : 64 * KB;
    const chunk = Math.max(1 * KB, Math.min(CFG.chunk, maxMsg));
    const block = Math.max(chunk, Math.floor(CFG.readBlock / chunk) * chunk);
    const hasher = CFG.hash && window.Sha256 ? new window.Sha256() : null;

    channel.send(JSON.stringify({
      type: "file-start",
      name: file.name,
      size: file.size,
      mime: file.type || "application/octet-stream",
      chunk,
      sha: !!hasher,
    }));

    st.startedAt = performance.now();
    let pos = 0;
    let next = file.size > 0 ? file.slice(0, Math.min(block, file.size)).arrayBuffer() : null;

    while (pos < file.size) {
      const blockLen = Math.min(block, file.size - pos);
      const buf = await next;
      const np = pos + blockLen;
      // đọc trước khối kế tiếp trong lúc gửi khối hiện tại
      next = np < file.size ? file.slice(np, Math.min(np + block, file.size)).arrayBuffer() : null;

      if (hasher) hasher.update(new Uint8Array(buf));

      for (let o = 0; o < blockLen; o += chunk) {
        if (channel.bufferedAmount > CFG.high || st.sent - st.acked >= CFG.window) {
          await gate(channel, st);
        } else if (st.aborted || channel.readyState !== "open") {
          throw new Error("Kết nối đã đóng giữa chừng");
        }
        const len = Math.min(chunk, blockLen - o);
        channel.send(new Uint8Array(buf, o, len));   // view → chỉ gửi đúng vùng này
        st.sent += len;
        live.buffered = channel.bufferedAmount;
      }
      pos = np;
      note(`Đang gửi ${Math.floor(pos * 100 / file.size)}% (${fmtBytes(pos)} / ${fmtBytes(file.size)})`);
    }

    channel.send(JSON.stringify({ type: "file-end", size: file.size, sha256: hasher ? hasher.hex() : null }));
    note("Đã gửi hết dữ liệu. Chờ người nhận xác nhận…");
  }

  // ===================================================================== RECEIVER
  /** Ghi ra đĩa bằng OPFS (Origin Private File System) – không cần user gesture, không tốn RAM. */
  let fallbackReason = "";
  async function createSink(name, mime, size) {
    if (navigator.storage && navigator.storage.getDirectory) {
      try {
        // Cửa ngầm ẩn danh / ổ đĩa gần đầy có hạn mức OPFS nhỏ → kiểm tra trước, thiếu thì dùng RAM
        if (navigator.storage.estimate) {
          const { quota, usage } = await navigator.storage.estimate();
          if (Number.isFinite(quota) && quota - (usage || 0) < size * 1.05 + 64 * MB) {
            throw new Error(`hạn mức lưu trữ còn ${fmtBytes(quota - (usage || 0))}, không đủ cho ${fmtBytes(size)}`);
          }
        }
        const root = await navigator.storage.getDirectory();
        // dọn file của lần nhận trước
        for await (const [n] of root.entries()) {
          if (n.startsWith("p2p-recv-")) { try { await root.removeEntry(n); } catch {} }
        }
        const handle = await root.getFileHandle("p2p-recv-" + Date.now(), { create: true });
        const writable = await handle.createWritable();
        let parts = [], acc = 0, partPos = 0;
        const flush = async () => {
          if (!parts.length) return;
          const out = new Uint8Array(acc);
          let o = 0;
          for (const p of parts) { out.set(p, o); o += p.byteLength; }
          const at = partPos;
          parts = []; acc = 0;
          await writable.write({ type: "write", position: at, data: out });
        };
        return {
          kind: "disk (OPFS)",
          async write(u8, position) {
            if (!parts.length) partPos = position;
            parts.push(u8); acc += u8.byteLength;
            if (acc >= 1 * MB) await flush();   // gộp chunk nhỏ thành khối 1 MB cho đỡ tốn IPC
          },
          async close() { await flush(); await writable.close(); return handle.getFile(); },
          async abort() { try { await writable.abort(); } catch {} },
        };
      } catch (e) {
        console.warn("OPFS không dùng được, chuyển sang RAM:", e);
        fallbackReason = e.message;
      }
    }
    const chunks = [];
    return {
      kind: "RAM",
      async write(u8) { chunks.push(u8); },
      async close() { return new Blob(chunks, { type: mime }); },
      async abort() { chunks.length = 0; },
    };
  }

  // ============================================================ gắn vào DataChannel
  window.setupDataChannel = function (channel) {
    oldSetup(channel);

    // client.js gán onmessage để in "Hello World" lên màn hình; với chunk nhị phân nó sẽ ghi DOM
    // hàng nghìn lần/giây → gỡ ra, dùng addEventListener bên dưới.
    channel.onmessage = null;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = CFG.low;

    const st = { sent: 0, acked: 0, aborted: false, wake: null, pauses: { buffer: 0, window: 0 }, startedAt: 0 };
    let sending = false;
    let inc = null;   // trạng thái đang nhận

    channel.addEventListener("bufferedamountlow", () => st.wake && st.wake());
    channel.addEventListener("open", () => {
      const pc = getPc();
      if (window.P2PStats && pc) window.P2PStats.start(pc);
      if (receiver) channel.send(JSON.stringify({ type: "file-request" }));
    });
    // Watchdog (người nhận): đường truyền "chết" mà trình duyệt không báo đóng kênh → báo lỗi sau 10 giây
    const watchdog = receiver ? setInterval(() => {
      if (inc && !inc.failed && !inc.finished && performance.now() - inc.lastRx > 10000) {
        fail(new Error(`không nhận được dữ liệu trong 10 giây, có thể đã mất kết nối (đã ghi ${fmtBytes(inc.committed)} / ${fmtBytes(inc.size)})`));
      }
    }, 1000) : null;

    channel.addEventListener("close", () => {
      clearInterval(watchdog);
      st.aborted = true;
      if (st.wake) st.wake();
      if (receiver && inc && !inc.finished) {
        inc.failed = true;
        if (inc.sink) inc.sink.abort();
        note(`Lỗi: mất kết nối khi đang nhận (đã ghi ${fmtBytes(inc.committed)} / ${fmtBytes(inc.size)}). Hãy tải lại trang để nhận lại.`);
      } else if (!receiver && sending && !st.done) {
        note("Kết nối với người nhận bị đóng giữa chừng.");
      }
    });

    function fail(err) {
      if (!inc || inc.failed) return;
      inc.failed = true;
      if (inc.sink) inc.sink.abort();
      note("Lỗi: " + err.message);
      if (channel.readyState === "open") channel.send(JSON.stringify({ type: "abort", reason: err.message }));
    }

    async function finish(msg) {
      const i = inc;
      if (!i || i.failed || i.finished) return;
      i.tEnd = performance.now();
      const sizeOk = i.committed === i.size;
      const localHash = i.hasher ? i.hasher.hex() : null;
      const hashOk = i.hasher && msg.sha256 ? localHash === msg.sha256 : null;   // null = không kiểm tra
      let file;
      try { file = await i.sink.close(); } catch (e) { return fail(e); }
      i.finished = true;

      const durationMs = i.tEnd - i.t0;
      const mon = window.P2PStats && window.P2PStats.current;
      const net = mon ? mon.summary(i.t0) : {};
      const report = {
        name: i.name, size: i.size, chunkKB: i.chunk / KB, sink: i.sink.kind,
        sizeOk, hashOk, sha256: localHash,
        durationS: +(durationMs / 1000).toFixed(2),
        avgMBps: +(i.size / MB / (durationMs / 1000)).toFixed(2),
        path: net.pathLabel, candidate: `${net.localType || "?"}→${net.remoteType || "?"}`,
        protocol: net.protocol, rttAvgMs: net.rttAvgMs != null ? +net.rttAvgMs.toFixed(1) : null,
        peakMBps: net.peakBps != null ? +(net.peakBps / MB).toFixed(2) : null,
        maxPendingMB: +(i.maxPending / MB).toFixed(2),
      };
      lastReport = report;
      const good = sizeOk && hashOk !== false;
      if (channel.readyState === "open") channel.send(JSON.stringify({ type: "file-done", ok: good, report }));

      if (!good) {
        note(sizeOk ? "Lỗi: SHA-256 KHÔNG khớp – file bị hỏng." : "Lỗi: thiếu dữ liệu.");
        return;
      }
      ui.setReceivedFile(file, i.name);
      ui.setReceiveProgress(100);
      note(hashOk === true ? "Tải xong. SHA-256 hai đầu khớp ✔ – bấm \"Tải file xuống\" để lưu."
                           : "Tải xong (không kiểm tra SHA-256) – bấm \"Tải file xuống\" để lưu.");
      showResult(report);
    }

    function showResult(r) {
      resultHtml = `<hr style="border:0;border-top:1px solid #e1e8f2;margin:10px 0">` +
        `<b>Kết quả</b><br>Thời gian: <b>${r.durationS} s</b> &nbsp; Tốc độ TB: <b>${r.avgMBps} MB/s</b> &nbsp; ` +
        `Chunk: <b>${r.chunkKB} KB</b> &nbsp; Ghi vào: <b>${r.sink}</b><br>` +
        `SHA-256: <b>${r.hashOk === true ? "khớp ✔" : r.hashOk === false ? "KHÔNG khớp ✘" : "không kiểm tra"}</b>` +
        ` &nbsp; Dữ liệu chờ ghi tối đa: <b>${r.maxPendingMB} MB</b><br>` +
        `<button id="p2pCopyResult" style="margin-top:8px;border:0;border-radius:8px;padding:8px 14px;background:#2563eb;color:#fff;cursor:pointer">Sao chép kết quả (JSON)</button>`;
      renderPanel();
      const b = document.getElementById("p2pCopyResult");
      if (b) b.onclick = () => {
        const text = JSON.stringify(lastReport, null, 2);
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject())
          .then(() => { b.textContent = "Đã sao chép ✔"; }, () => { console.log(text); b.textContent = "Xem kết quả ở Console (F12)"; });
      };
    }

    channel.addEventListener("message", event => {
      // ---- chunk dữ liệu (người nhận) ----
      if (event.data instanceof ArrayBuffer) {
        if (!receiver || !inc || inc.failed) return;
        const i = inc;
        if (!i.t0) i.t0 = performance.now();
        i.lastRx = performance.now();
        i.received += event.data.byteLength;
        if (i.received > i.size) return fail(new Error("Nhận vượt dung lượng đã khai báo"));
        i.maxPending = Math.max(i.maxPending, i.received - i.committed);

        const u8 = new Uint8Array(event.data);
        i.queue = i.queue.then(async () => {
          if (i.failed) return;
          if (i.hasher) i.hasher.update(u8);
          await i.sink.write(u8, i.committed);
          if (i.failed) return;   // đã lỗi/đóng kênh trong lúc đang ghi → không ghi đè thông báo lỗi
          i.committed += u8.byteLength;
          // ACK sau khi đã GHI XONG: người nhận/đĩa chậm → người gửi tự chậm lại
          if (i.committed - i.lastAck >= CFG.ackEvery || i.committed === i.size) {
            i.lastAck = i.committed;
            if (channel.readyState === "open") channel.send(JSON.stringify({ type: "ack", offset: i.committed }));
          }
          ui.setReceiveProgress(i.size === 0 ? 100 : Math.floor(i.committed * 100 / i.size));
          note(`Đang nhận ${fmtBytes(i.committed)} / ${fmtBytes(i.size)}`);
        }).catch(fail);
        return;
      }

      if (typeof event.data !== "string") return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      // ---- người gửi: xử lý yêu cầu / ACK / kết quả ----
      if (!receiver) {
        if (msg.type === "file-request" && !sending) {
          sending = true;
          sendFile(channel, st).catch(error => {
            note("Lỗi gửi: " + error.message);
            if (channel.readyState === "open") channel.send(JSON.stringify({ type: "file-error", message: error.message }));
          });
        } else if (msg.type === "ack") {
          st.acked = Math.max(st.acked, Number(msg.offset) || 0);
          if (st.wake) st.wake();
        } else if (msg.type === "file-done") {
          st.done = true;
          const r = msg.report || {};
          lastReport = r;
          note(msg.ok ? `Hoàn tất ✔ Người nhận đã nhận đủ${r.hashOk === true ? ", SHA-256 khớp" : ""} – ${r.avgMBps} MB/s trong ${r.durationS} s`
                      : "Người nhận báo lỗi khi xác minh file.");
          if (r.name) showResult(r);
        } else if (msg.type === "abort") {
          st.aborted = true;
          if (st.wake) st.wake();
          note("Người nhận dừng nhận file" + (msg.reason ? ": " + msg.reason : "") + ".");
        }
        return;
      }

      // ---- người nhận ----
      if (msg.type === "file-start") {
        const size = Number(msg.size);
        if (!Number.isSafeInteger(size) || size < 0) { note("Dung lượng không hợp lệ"); return; }
        const name = String(msg.name || "download");
        const mime = String(msg.mime || "application/octet-stream");
        inc = {
          name, mime, size, chunk: Number(msg.chunk) || 16 * KB,
          received: 0, committed: 0, lastAck: 0, maxPending: 0,
          hasher: msg.sha && window.Sha256 ? new window.Sha256() : null,
          t0: 0, tEnd: 0, failed: false, finished: false, sink: null, lastRx: performance.now(),
        };
        const i = inc;
        // Tạo nơi ghi (async) – các chunk đến sớm sẽ tự xếp hàng phía sau nhờ chuỗi i.queue
        i.queue = createSink(name, mime, size).then(sink => {
          i.sink = sink;
          if (sink.kind === "RAM" && size > 512 * MB) {
            note(`Cảnh báo: file ${fmtBytes(size)} sẽ được giữ trong RAM (${fallbackReason || "trình duyệt không hỗ trợ OPFS"}). ` +
                 "Nên dùng Chrome/Edge thường (không ẩn danh) để ghi ra đĩa.");
          }
        }).catch(fail);
        ui.setReceiveProgress(0);
        note("Đang nhận dữ liệu file…");
      } else if (msg.type === "file-end") {
        if (inc) inc.queue = inc.queue.then(() => finish(msg)).catch(fail);
      } else if (msg.type === "file-error") {
        if (inc && inc.failed) return;   // giữ nguyên nhân gốc đã hiển thị
        note("Người gửi báo lỗi: " + msg.message);
        if (inc) { inc.failed = true; if (inc.sink) inc.sink.abort(); }
      }
    });
  };

  console.log("P2P file transfer ready (chunk " + CFG.chunk / KB + " KB, sha256 " + (CFG.hash ? "on" : "off") + ")");
})();
