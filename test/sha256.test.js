const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

test('SHA-256 tăng dần khớp với crypto của Node (nhiều kích thước, chia mảnh ngẫu nhiên)', async () => {
  const { Sha256 } = await import('../public/js/sha256.js');
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 65536, 100001]) {
    const data = crypto.randomBytes(n);
    const expected = crypto.createHash('sha256').update(data).digest('hex');
    const h = new Sha256();
    for (let i = 0; i < n;) {
      const k = 1 + Math.floor(Math.random() * 300);
      h.update(new Uint8Array(data.buffer, data.byteOffset + i, Math.min(k, n - i)));
      i += k;
    }
    assert.strictEqual(h.hex(), expected, `sai với n=${n}`);
  }
});

test('Nguồn dữ liệu tổng hợp: đọc theo mảnh == đọc một lần (tính lặp lại được)', async () => {
  const { SyntheticSource } = await import('../public/js/sources.js');
  const src = new SyntheticSource(300000);
  const whole = new Uint8Array(await src.read(0, 300000));
  const parts = [];
  for (let o = 0; o < 300000; o += 70001) {
    parts.push(new Uint8Array(await src.read(o, Math.min(70001, 300000 - o))));
  }
  assert.ok(Buffer.concat(parts).equals(Buffer.from(whole)), 'nội dung phụ thuộc cách chia khối');
});
