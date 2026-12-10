const test = require('node:test');
const assert = require('node:assert');
const { io: connect } = require('socket.io-client');

process.env.TURN_URLS = 'turn:turn.example.com:3478';
process.env.TURN_SECRET = 'secret';
const { httpServer, sessions, buildIceServers } = require('../server/index.js');

let url;
const open = () => new Promise(res => {
  const s = connect(url, { transports: ['websocket'], forceNew: true });
  s.on('connect', () => res(s));
});
const ack = (s, ev, data) => new Promise(res => s.emit(ev, data, res));
const once = (s, ev) => new Promise(res => s.once(ev, res));

test.before(() => new Promise(res => httpServer.listen(0, () => {
  url = `http://localhost:${httpServer.address().port}`; res();
})));
test.after(() => { httpServer.closeAllConnections?.(); httpServer.close(); });

test('ICE config: có STUN và TURN với credential tạm thời', () => {
  const c = buildIceServers();
  assert.ok(c.hasTurn);
  const turn = c.iceServers.find(s => s.username);
  assert.match(turn.username, /^\d+:p2pshare$/);
  assert.ok(turn.credential.length > 10);
});

test('Tạo phiên → người nhận vào bằng File-ID → relay signaling hai chiều', async () => {
  const sender = await open(), recv = await open();
  const created = await ack(sender, 'session:create', { token: 'x'.repeat(24), meta: { name: 'a.bin', size: 5 } });
  assert.ok(created.ok);
  assert.match(created.fileId, /^[A-Za-z0-9_-]{16}$/);

  const joined = once(sender, 'peer:joined');
  const j = await ack(recv, 'session:join', { fileId: created.fileId, clientId: 'client1' });
  assert.ok(j.ok); assert.strictEqual(j.meta.name, 'a.bin'); assert.ok(j.senderOnline);
  const { peerId } = await joined;

  const got = once(recv, 'signal');
  sender.emit('signal', { to: recv.id, data: { offer: 'o' } });
  assert.deepStrictEqual((await got).data, { offer: 'o' });
  const back = once(sender, 'signal');
  recv.emit('signal', { to: peerId === recv.id ? sender.id : sender.id, data: { answer: 'a' } });
  assert.deepStrictEqual((await back).data, { answer: 'a' });
  sender.close(); recv.close();
});

test('File-ID sai bị từ chối; socket ngoài phiên không chen vào được signaling', async () => {
  const a = await open(), b = await open(), intruder = await open();
  const c = await ack(a, 'session:create', { token: 'y'.repeat(24), meta: {} });
  const bad = await ack(b, 'session:join', { fileId: 'khongtontai', clientId: 'c' });
  assert.strictEqual(bad.ok, false);
  let leaked = false;
  a.on('signal', () => { leaked = true; });
  intruder.emit('signal', { to: a.id, data: { evil: 1 } });
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(leaked, false);
  [a, b, intruder].forEach(s => s.close());
});

test('Sender rớt mạng rồi lấy lại phiên bằng token; sai token bị từ chối', async () => {
  const token = 'z'.repeat(24);
  const s1 = await open();
  const { fileId } = await ack(s1, 'session:create', { token, meta: { name: 'f', size: 1 } });
  const recv = await open();
  await ack(recv, 'session:join', { fileId, clientId: 'cl' });
  const offline = once(recv, 'sender:offline');
  s1.close();
  await offline;
  assert.ok(sessions.has(fileId), 'phiên vẫn được giữ trong thời gian ân hạn');

  const online = once(recv, 'sender:online');
  const s2 = await open();
  const bad = await ack(s2, 'session:create', { fileId, token: 'w'.repeat(24), meta: {} });
  assert.strictEqual(bad.ok, false);
  const peerAgain = once(s2, 'peer:joined');
  const ok = await ack(s2, 'session:create', { fileId, token, meta: {} });
  assert.ok(ok.ok && ok.reclaimed);
  await online; await peerAgain;
  s2.close(); recv.close();
});
