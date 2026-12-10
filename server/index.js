'use strict';
/**
 * P2P Share - Signaling Server (Node.js + Express + Socket.io)
 *
 * Nhiệm vụ DUY NHẤT của server: điều phối bắt tay WebRTC (Offer/Answer/ICE).
 * Server KHÔNG nhận, KHÔNG lưu, KHÔNG chuyển tiếp dữ liệu file.
 *
 * - Phiên truyền được định danh bằng File-ID ngẫu nhiên (không dùng Room ID tĩnh).
 * - Người gửi giữ "ownerToken" bí mật để kết nối lại (reclaim) phiên khi rớt mạng.
 * - /api/ice trả về danh sách STUN/TURN (hỗ trợ credential tạm thời cho coturn).
 */

const express = require('express');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const SENDER_GRACE_MS = Number(process.env.SENDER_GRACE_MS) || 120_000; // chờ sender quay lại
const SESSION_MAX_AGE_MS = Number(process.env.SESSION_MAX_AGE_MS) || 24 * 3600_000;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// ---------------------------------------------------------------- ICE config
function buildIceServers() {
  const stunUrls = (process.env.STUN_URLS ||
    'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
    .split(',').map(s => s.trim()).filter(Boolean);
  const servers = stunUrls.length ? [{ urls: stunUrls }] : [];

  const turnUrls = (process.env.TURN_URLS || '')
    .split(',').map(s => s.trim()).filter(Boolean);

  if (turnUrls.length) {
    const entry = { urls: turnUrls };
    if (process.env.TURN_SECRET) {
      // coturn "use-auth-secret": username = <hết hạn>:<tên>, credential = HMAC-SHA1(secret, username)
      const ttl = Number(process.env.TURN_TTL) || 3600;
      entry.username = `${Math.floor(Date.now() / 1000) + ttl}:p2pshare`;
      entry.credential = crypto
        .createHmac('sha1', process.env.TURN_SECRET)
        .update(entry.username).digest('base64');
    } else if (process.env.TURN_USERNAME) {
      entry.username = process.env.TURN_USERNAME;
      entry.credential = process.env.TURN_CREDENTIAL || '';
    }
    servers.push(entry);
  }
  return { iceServers: servers, hasTurn: turnUrls.length > 0 };
}

// ------------------------------------------------------------------ Express
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { maxHttpBufferSize: 1e5 }); // signaling chỉ cần gói nhỏ

app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, '../public')));

app.get('/api/ice', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(buildIceServers());
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, sessions: sessions.size, uptime: Math.round(process.uptime()) });
});

// ----------------------------------------------------------------- Sessions
/** fileId -> { fileId, token, senderId|null, meta, options, receivers:Map(socketId->clientId), createdAt, timer } */
const sessions = new Map();

const newFileId = () => crypto.randomBytes(12).toString('base64url'); // 96 bit, 16 ký tự

function cleanMeta(m = {}) {
  return {
    name: String(m.name || 'file').slice(0, 255),
    size: Number.isFinite(Number(m.size)) ? Number(m.size) : 0,
  };
}

function dropSession(fileId, reason) {
  const s = sessions.get(fileId);
  if (!s) return;
  clearTimeout(s.timer);
  io.to(`s:${fileId}`).emit('session:closed', { reason });
  sessions.delete(fileId);
  console.log(`[session] đóng ${fileId} (${reason})`);
}

io.on('connection', (socket) => {
  console.log('[socket] kết nối', socket.id);

  // --- Người gửi tạo (hoặc lấy lại) phiên ---------------------------------
  socket.on('session:create', (req, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const { fileId, token, meta, options } = req || {};
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) {
      return ack({ ok: false, error: 'Token không hợp lệ' });
    }

    let s = fileId && sessions.get(fileId);
    if (s) {
      if (s.token !== token) return ack({ ok: false, error: 'Không có quyền với phiên này' });
      // Sender quay lại sau khi rớt mạng
      clearTimeout(s.timer);
      s.timer = null;
      s.senderId = socket.id;
      if (meta) s.meta = cleanMeta(meta);
      socket.join(`s:${s.fileId}`);
      socket.data.sessionId = s.fileId;
      socket.data.role = 'sender';
      socket.to(`s:${s.fileId}`).emit('sender:online');
      console.log(`[session] sender quay lại ${s.fileId}`);
      // báo cho sender biết các receiver đang chờ để nối lại
      for (const [peerId, clientId] of s.receivers) {
        socket.emit('peer:joined', { peerId, clientId });
      }
      return ack({ ok: true, fileId: s.fileId, reclaimed: true });
    }

    const id = fileId && ID_RE.test(fileId) ? fileId : newFileId();
    s = {
      fileId: id,
      token,
      senderId: socket.id,
      meta: cleanMeta(meta),
      options: { forceRelay: !!(options && options.forceRelay) },
      receivers: new Map(),
      createdAt: Date.now(),
      timer: null,
    };
    sessions.set(id, s);
    socket.join(`s:${id}`);
    socket.data.sessionId = id;
    socket.data.role = 'sender';
    console.log(`[session] tạo ${id} bởi ${socket.id} (${s.meta.name}, ${s.meta.size} B)`);
    ack({ ok: true, fileId: id, reclaimed: false });
  });

  // --- Người nhận vào phiên theo File-ID ----------------------------------
  socket.on('session:join', (req, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const { fileId, clientId } = req || {};
    const s = typeof fileId === 'string' && sessions.get(fileId);
    if (!s || typeof clientId !== 'string' || !ID_RE.test(clientId)) {
      return ack({ ok: false, error: 'Link không tồn tại hoặc đã hết hạn' });
    }
    // Nếu cùng clientId đã vào bằng socket cũ -> thay thế
    for (const [sid, cid] of s.receivers) {
      if (cid === clientId && sid !== socket.id) s.receivers.delete(sid);
    }
    s.receivers.set(socket.id, clientId);
    socket.join(`s:${fileId}`);
    socket.data.sessionId = fileId;
    socket.data.role = 'receiver';
    socket.data.clientId = clientId;

    ack({ ok: true, meta: s.meta, options: s.options, senderOnline: !!s.senderId });
    if (s.senderId) {
      io.to(s.senderId).emit('peer:joined', { peerId: socket.id, clientId });
      console.log(`[session] ${socket.id} (${clientId}) vào ${fileId}`);
    }
  });

  // --- Chuyển tiếp Offer / Answer / ICE -----------------------------------
  socket.on('signal', (msg) => {
    const { to, data } = msg || {};
    const sid = socket.data.sessionId;
    if (!sid || typeof to !== 'string') return;
    const target = io.sockets.sockets.get(to);
    // Chỉ cho phép trao đổi giữa các socket cùng một phiên
    if (!target || target.data.sessionId !== sid) return;
    target.emit('signal', { from: socket.id, data });
  });

  socket.on('session:close', () => {
    const s = sessions.get(socket.data.sessionId);
    if (s && s.senderId === socket.id) dropSession(s.fileId, 'sender-closed');
  });

  socket.on('disconnect', (reason) => {
    console.log('[socket] ngắt', socket.id, reason);
    const s = sessions.get(socket.data.sessionId);
    if (!s) return;

    if (socket.data.role === 'sender' && s.senderId === socket.id) {
      s.senderId = null;
      io.to(`s:${s.fileId}`).emit('sender:offline');
      // Giữ phiên một thời gian để sender có thể quay lại (fault tolerance)
      s.timer = setTimeout(() => dropSession(s.fileId, 'sender-timeout'), SENDER_GRACE_MS);
    } else if (socket.data.role === 'receiver') {
      s.receivers.delete(socket.id);
      if (s.senderId) {
        io.to(s.senderId).emit('peer:left', {
          peerId: socket.id, clientId: socket.data.clientId,
        });
      }
    }
  });
});

// Dọn phiên quá hạn
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.createdAt > SESSION_MAX_AGE_MS) dropSession(s.fileId, 'expired');
  }
}, 60_000).unref();

if (require.main === module) {
  httpServer.listen(PORT, () => {
    const ice = buildIceServers();
    console.log(`🚀 P2P Share signaling: http://localhost:${PORT}`);
    console.log(`   ICE: STUN ${ice.iceServers[0] ? 'OK' : 'không có'} | TURN ${ice.hasTurn ? 'OK' : 'CHƯA cấu hình (xem README)'}`);
  });
}

module.exports = { app, httpServer, io, sessions, buildIceServers };
