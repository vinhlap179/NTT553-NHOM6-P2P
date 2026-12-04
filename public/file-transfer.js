
(() => {
  "use strict";

  const oldSetup = window.setupDataChannel;
  const ui = window.P2PFileUI;

  if (typeof oldSetup !== "function" || !ui) {
    console.error("Chua tim thay WebRTC core hoac P2PFileUI");
    return;
  }

  const receiver = /^#file-[a-zA-Z0-9_-]+$/.test(location.hash);

  const CHUNK = 16 * 1024;
  const LOW = 128 * 1024;
  const HIGH = 512 * 1024;
  const MAX_DEMO = 50 * 1024 * 1024;

  function note(message) {
    const id = receiver ? "receiveNote" : "status";
    const target = document.getElementById(id);
    if (target) target.textContent = message;
  }

  function waitForBuffer(channel) {
    if (channel.readyState !== "open") {
      return Promise.reject(new Error("DataChannel da ngat"));
    }

    if (channel.bufferedAmount <= HIGH) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      let timer;

      const cleanup = () => {
        clearTimeout(timer);
        channel.removeEventListener("bufferedamountlow", ready);
        channel.removeEventListener("close", closed);
      };

      const ready = () => {
        if (channel.bufferedAmount <= LOW) {
          cleanup();
          resolve();
        }
      };

      const closed = () => {
        cleanup();
        reject(new Error("Mat ket noi khi gui file"));
      };

      channel.addEventListener("bufferedamountlow", ready);
      channel.addEventListener("close", closed);

      timer = setTimeout(() => {
        cleanup();
        reject(new Error("Cho buffer qua 30 giay"));
      }, 30000);

      ready();
    });
  }

  async function sendFile(channel) {
    const file = ui.getSelectedFile();

    if (!file) {
      throw new Error("Nguoi gui chua chon file");
    }

    if (file.size > MAX_DEMO) {
      throw new Error("Ban demo chi ho tro file toi da 50 MB");
    }

    channel.send(JSON.stringify({
      type: "file-start",
      name: file.name,
      size: file.size,
      mime: file.type || "application/octet-stream"
    }));

    for (let offset = 0; offset < file.size; offset += CHUNK) {
      await waitForBuffer(channel);

      if (channel.readyState !== "open") {
        throw new Error("DataChannel da dong");
      }

      const bytes = await file
        .slice(offset, offset + CHUNK)
        .arrayBuffer();

      channel.send(bytes);

      const sent = Math.min(
        offset + bytes.byteLength,
        file.size
      );

      note(
        `Dang gui ${Math.floor(sent * 100 / file.size)}%`
      );
    }

    await waitForBuffer(channel);

    channel.send(JSON.stringify({
      type: "file-end"
    }));

    note("Da gui het du lieu. Cho nguoi nhan tai file.");
  }

  window.setupDataChannel = function (channel) {
    oldSetup(channel);

    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = LOW;

    let sending = false;
    let incoming = null;

    channel.addEventListener("open", () => {
      if (receiver) {
        channel.send(JSON.stringify({
          type: "file-request"
        }));
      }
    });

    channel.addEventListener("message", async (event) => {

      // NHAN CHUNK DU LIEU
      if (event.data instanceof ArrayBuffer) {
        if (!receiver || !incoming) return;

        incoming.chunks.push(event.data);
        incoming.received += event.data.byteLength;

        if (incoming.received > incoming.size) {
          note("Loi: nhan vuot dung luong da khai bao");
          incoming = null;
          return;
        }

        const percent = incoming.size === 0
          ? 100
          : Math.floor(
              incoming.received * 100 / incoming.size
            );

        ui.setReceiveProgress(percent);

        note(
          `Dang nhan ${incoming.received}/${incoming.size} bytes`
        );

        return;
      }

      if (typeof event.data !== "string") return;

      let msg;

      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      // NGUOI NHAN YEU CAU GUI FILE
      if (
        msg.type === "file-request" &&
        !receiver &&
        !sending
      ) {
        sending = true;

        try {
          await sendFile(channel);
        } catch (error) {
          note(`Loi gui: ${error.message}`);

          if (channel.readyState === "open") {
            channel.send(JSON.stringify({
              type: "file-error",
              message: error.message
            }));
          }
        }
      }

      // NGUOI NHAN BAT DAU NHAN
      if (msg.type === "file-start" && receiver) {
        const size = Number(msg.size);

        if (
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > MAX_DEMO
        ) {
          note("Dung luong khong hop le hoac qua 50 MB");
          incoming = null;
          return;
        }

        incoming = {
          name: String(msg.name || "download"),
          mime: String(
            msg.mime || "application/octet-stream"
          ),
          size,
          received: 0,
          chunks: []
        };

        ui.setReceiveProgress(0);
        note("Dang nhan du lieu file...");
      }

      // NHAN FILE HOAN CHINH
      if (msg.type === "file-end" && receiver) {

        if (!incoming || incoming.received !== incoming.size) {
          note("Loi: file nhan chua du byte");
          return;
        }

        const blob = new Blob(incoming.chunks, {
          type: incoming.mime
        });

        ui.setReceivedFile(blob, incoming.name);
        ui.setReceiveProgress(100);

        incoming = null;
      }

      if (msg.type === "file-error" && receiver) {
        note(`Nguoi gui bao loi: ${msg.message}`);
        incoming = null;
      }
    });
  };

  console.log("P2P demo file transfer ready");
})();
