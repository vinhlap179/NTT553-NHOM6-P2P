'use strict';
/**
 * P2P Share - Signaling Server (Node.js + Express + Socket.io)
 */

const express = require('express');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const open = require('open');

const PORT = Number(process.env.PORT) || 3000;
const SENDER_GRACE_MS = Number(process.env.SENDER_GRACE_MS) || 120_000;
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
const io = new Server(httpServer, { maxHttpBufferSize: 1e5 });

app.disable('x-powered-by');
// Sửa lỗi đường dẫn static trỏ thẳng vào thư mục public
app.use(express.static(path.join(__dirname, 'public')));

// Ép Server trả về index.html khi vào trang chủ
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/ice', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(buildIceServers());
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, sessions: sessions.size, uptime: Math.round(process.uptime()) });
});

// ----------------------------------------------------------------- Sessions
const sessions = new Map();

const newFileId = () => crypto.randomBytes(12).toString('base64url');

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

  socket.on('session:create', (req, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const { fileId, token, meta, options } = req || {};
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) {
      return ack({ ok: false, error: 'Token không hợp lệ' });
    }

    let s = fileId && sessions.get(fileId);
    if (s) {
      if (s.token !== token) return ack({ ok: false, error: 'Không có quyền với phiên này' });
      clearTimeout(s.timer);
      s.timer = null;
      s.senderId = socket.id;
      if (meta) s.meta = cleanMeta(meta);
      socket.join(`s:${s.fileId}`);
      socket.data.sessionId = s.fileId;
      socket.data.role = 'sender';
      
      socket.to(`s:${s.fileId}`).emit('sender:online');
      console.log(`[session] sender quay lại ${s.fileId}`);
      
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

  socket.on('session:join', (req, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const { fileId, clientId } = req || {};
    const s = typeof fileId === 'string' && sessions.get(fileId);
    
    if (!s || typeof clientId !== 'string' || !ID_RE.test(clientId)) {
      return ack({ ok: false, error: 'Link không tồn tại hoặc đã hết hạn' });
    }

    const peersInRoom = Array.from(s.receivers.keys());

    for (const [sid, cid] of s.receivers) {
      if (cid === clientId && sid !== socket.id) {
        s.receivers.delete(sid);
        io.to(`s:${fileId}`).emit('peer:left', { peerId: sid, clientId: cid });
      }
    }
    
    s.receivers.set(socket.id, clientId);
    socket.join(`s:${fileId}`);
    socket.data.sessionId = fileId;
    socket.data.role = 'receiver';
    socket.data.clientId = clientId;

    ack({ 
        ok: true, 
        meta: s.meta, 
        options: s.options, 
        senderOnline: !!s.senderId,
        peers: peersInRoom
    });

    socket.to(`s:${fileId}`).emit('peer:joined', { 
        peerId: socket.id, 
        clientId 
    });
    
    console.log(`[session] ${socket.id} (${clientId}) vào ${fileId}. Phòng hiện có ${s.receivers.size} receivers.`);
  });

  socket.on('signal', (msg) => {
    const { to, data } = msg || {};
    const sid = socket.data.sessionId;
    if (!sid || typeof to !== 'string') return;
    const target = io.sockets.sockets.get(to);
    if (!target || target.data.sessionId !== sid) return;
    target.emit('signal', { from: socket.id, data });
  });

  // ---- Benchmark: máy gửi bấm "Chạy" -> báo cho máy nhận bắt đầu; máy nhận gửi kết quả về máy gửi
  socket.on('bench:go', () => {
    const s = sessions.get(socket.data.sessionId);
    console.log('[bench] go từ', socket.id, s ? `(sender=${s.senderId})` : '(không có phiên)');
    if (!s || s.senderId !== socket.id) return;
    socket.to(`s:${s.fileId}`).emit('bench:go');
  });

  socket.on('bench:result', (r) => {
    const s = sessions.get(socket.data.sessionId);
    if (!s || !s.senderId) return;
    const avgBps = Number(r && r.avgBps), durationMs = Number(r && r.durationMs);
    if (!Number.isFinite(avgBps) || !Number.isFinite(durationMs)) return;
    console.log('[bench] kết quả', Math.round(avgBps / 1048576 * 100) / 100, 'MB/s,', Math.round(durationMs), 'ms');
    io.to(s.senderId).emit('bench:result', { avgBps, durationMs });
  });

  socket.on('session:close', () => {
    const s = sessions.get(socket.data.sessionId);
    if (s && s.senderId === socket.id) {
      socket.disconnect(true);
    }
  });

  socket.on('disconnect', (reason) => {
    console.log('[socket] ngắt', socket.id, reason);
    const s = sessions.get(socket.data.sessionId);
    if (!s) return;

    if (socket.data.role === 'sender' && s.senderId === socket.id) {
      s.senderId = null;
      io.to(`s:${s.fileId}`).emit('sender:offline');
      
      socket.to(`s:${s.fileId}`).emit('peer:left', {
        peerId: socket.id, 
        clientId: 'sender',
      });

      if (s.receivers.size === 0) {
        s.timer = setTimeout(() => dropSession(s.fileId, 'sender-timeout'), SENDER_GRACE_MS);
        console.log(`[session] Sender rời đi, không còn ai trong phòng. Sẽ xoá sau ${SENDER_GRACE_MS}ms`);
      } else {
        console.log(`[session] Sender rời đi, nhưng còn ${s.receivers.size} receivers. Duy trì Session.`);
      }

    } else if (socket.data.role === 'receiver') {
      s.receivers.delete(socket.id);
      socket.to(`s:${s.fileId}`).emit('peer:left', {
        peerId: socket.id, clientId: socket.data.clientId,
      });

      if (!s.senderId && s.receivers.size === 0) {
        dropSession(s.fileId, 'empty');
      }
    }
  });
});

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.createdAt > SESSION_MAX_AGE_MS) dropSession(s.fileId, 'expired');
  }
}, 60_000).unref();

// ----------------------------------------------------------------- Khởi chạy & Lấy IP thật
function getRealLanIp() {
  // Nếu bạn muốn tự nhập IP bằng tay, hãy thêm biến HOST_IP (VD: set HOST_IP=192.168.1.5 && npm start)
  if (process.env.HOST_IP) {
    console.log(`[Mạng] Sử dụng IP tự nhập từ biến môi trường: ${process.env.HOST_IP}`);
    return process.env.HOST_IP;
  }

  const nets = os.networkInterfaces();
  const candidates = [];

  console.log(`\n--- DANH SÁCH CARD MẠNG TRÊN MÁY BẠN ---`);
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(` + Tên Card: "${name}" | IP: ${net.address}`);
        
        const n = name.toLowerCase();
        const ip = net.address;

        // 1. BỎ QUA HOÀN TOÀN các card mạng ảo (VMware, VirtualBox, WSL, Docker)
        if (
          n.includes('vbox') || n.includes('vmnet') || n.includes('vethernet') || 
          n.includes('virtual') || n.includes('wsl') || n.includes('docker') || 
          n.includes('tap') || n.includes('tun')
        ) {
          continue;
        }

        // 2. BỎ QUA các dải IP mặc định của mạng ảo (VMware 128, Vbox 56)
        if (ip.startsWith('192.168.128.') || ip.startsWith('192.168.56.')) {
          continue;
        }

        let score = 0;

        // 3. Cộng điểm cho Wi-Fi / Ethernet thật
        if (n.includes('wi-fi') || n.includes('wlan') || n.includes('wireless') || n.includes('ethernet')) {
          score += 100;
        }

        // 4. Cộng điểm cho dải IP LAN tiêu chuẩn
        if (ip.startsWith('192.168.')) score += 50;
        else if (ip.startsWith('10.')) score += 50;
        else if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) score += 50;

        // 5. IP thường có đuôi .1 (thường là gateway của card ảo) -> Trừ điểm
        if (ip.endsWith('.1')) score -= 100;

        candidates.push({ address: ip, name, score });
      }
    }
  }
  console.log(`---------------------------------------\n`);

  // Sắp xếp giảm dần theo điểm số, chọn cái cao nhất
  candidates.sort((a, b) => b.score - a.score);
  
  if (candidates.length > 0) {
    return candidates[0].address;
  }
  return 'localhost';
}

if (require.main === module) {
  // Ép Server lắng nghe trên 0.0.0.0 để mọi thiết bị trong LAN kết nối được
  httpServer.listen(PORT, '0.0.0.0', () => {
    const ice = buildIceServers();
    const realIp = getRealLanIp();
    const url = `http://${realIp}:${PORT}`;

    console.log(`=================================================`);
    console.log(`🚀 P2P Share đang chạy!`);
    console.log(`💻 Máy tính truy cập: http://localhost:${PORT}`);
    console.log(`📱 Điện thoại truy cập: ${url}`);
    console.log(`⚠️ Nếu điện thoại không vào được, hãy TẮT TƯỜNG LỬA WINDOWS.`);
    console.log(`=================================================\n`);

    // Tự động mở trình duyệt bằng IP LAN thật
    open(url);
  });
}

module.exports = { app, httpServer, io, sessions, buildIceServers };