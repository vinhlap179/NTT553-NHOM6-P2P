/**
 * SHA-256 tăng dần (streaming) – dùng cho kiểm tra toàn vẹn file ở hai đầu (STT 11).
 * crypto.subtle.digest bắt buộc có CẢ file trong RAM nên không dùng được với file 1 GB;
 * ở đây băm từng chunk nên RAM luôn ở mức hằng số.
 *
 * Dùng:  const h = new Sha256(); h.update(uint8Array); ... h.hex();
 */
(function (root) {
  "use strict";

  // K = 32 bit đầu phần thập phân của căn bậc 3 của 64 số nguyên tố đầu; H0 = căn bậc 2 của 8 số đầu
  const K = new Int32Array(64);
  const H0 = new Int32Array(8);
  (function init() {
    const primes = [];
    for (let n = 2; primes.length < 64; n++) {
      if (primes.every(p => n % p !== 0)) primes.push(n);
    }
    const frac = x => Math.floor((x - Math.floor(x)) * 4294967296);
    primes.forEach((p, i) => { K[i] = frac(Math.cbrt(p)) | 0; });
    primes.slice(0, 8).forEach((p, i) => { H0[i] = frac(Math.sqrt(p)) | 0; });
  })();

  const W = new Int32Array(64);

  class Sha256 {
    constructor() {
      this.h = new Int32Array(H0);
      this.buf = new Uint8Array(64);
      this.bufLen = 0;
      this.total = 0;
    }

    _block(d, o) {
      const w = W, h = this.h;
      for (let t = 0; t < 16; t++, o += 4) {
        w[t] = (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3];
      }
      for (let t = 16; t < 64; t++) {
        const x = w[t - 15], y = w[t - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      let a = h[0], b = h[1], c = h[2], d_ = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (let t = 0; t < 64; t++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (hh + S1 + ch + K[t] + w[t]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        hh = g; g = f; f = e; e = (d_ + t1) | 0;
        d_ = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d_) | 0;
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
    }

    /** @param {Uint8Array} data */
    update(data) {
      let i = 0;
      const n = data.length;
      this.total += n;
      if (this.bufLen) {
        const take = Math.min(64 - this.bufLen, n);
        this.buf.set(data.subarray(0, take), this.bufLen);
        this.bufLen += take; i = take;
        if (this.bufLen < 64) return this;
        this._block(this.buf, 0);
        this.bufLen = 0;
      }
      for (; i + 64 <= n; i += 64) this._block(data, i);
      if (i < n) { this.buf.set(data.subarray(i), 0); this.bufLen = n - i; }
      return this;
    }

    /** Chuỗi hex 64 ký tự. Không dùng lại đối tượng sau khi gọi. */
    hex() {
      const bits = this.total * 8;
      const padLen = (this.bufLen < 56 ? 56 : 120) - this.bufLen;
      const pad = new Uint8Array(padLen + 8);
      pad[0] = 0x80;
      const dv = new DataView(pad.buffer);
      dv.setUint32(padLen, Math.floor(bits / 4294967296));
      dv.setUint32(padLen + 4, bits >>> 0);
      const total = this.total;
      this.update(pad);
      this.total = total;
      let out = "";
      for (let i = 0; i < 8; i++) out += (this.h[i] >>> 0).toString(16).padStart(8, "0");
      return out;
    }
  }

  root.Sha256 = Sha256;
  if (typeof module !== "undefined" && module.exports) module.exports = { Sha256 };
})(typeof window !== "undefined" ? window : globalThis);
