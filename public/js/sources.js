/**
 * Nguồn dữ liệu cho người gửi. Giao diện chung: { name, size, type, read(offset, length) -> ArrayBuffer }
 * - FileSource: file thật người dùng chọn, đọc bằng File.slice() (không nạp cả file vào RAM)
 * - SyntheticSource: dữ liệu giả lập sinh tại chỗ → benchmark file 1 GB mà không cần có file trên đĩa
 */

export class FileSource {
  constructor(file) {
    this.file = file;
    this.name = file.name;
    this.size = file.size;
    this.type = file.type || 'application/octet-stream';
  }
  read(offset, length) {
    return this.file.slice(offset, offset + length).arrayBuffer();
  }
}

export class SyntheticSource {
  constructor(sizeBytes, name = null) {
    this.size = sizeBytes;
    this.name = name || `synthetic-${Math.round(sizeBytes / 1048576)}MB.bin`;
    this.type = 'application/octet-stream';
    // Mẫu 64 KB giả ngẫu nhiên (xorshift32, seed cố định → kết quả lặp lại được)
    this.pattern = new Uint8Array(65536);
    let x = 2463534242;
    for (let i = 0; i < this.pattern.length; i++) {
      x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
      this.pattern[i] = x & 0xff;
    }
  }
  async read(offset, length) {
    const out = new Uint8Array(length);
    const P = this.pattern, n = P.length;
    let pos = 0;
    while (pos < length) {
      const start = (offset + pos) % n;
      const take = Math.min(n - start, length - pos);
      out.set(P.subarray(start, start + take), pos);
      pos += take;
    }
    // Đóng dấu vị trí tuyệt đối (8 byte) ở đầu mỗi khối 4 KB để các khối khác nhau.
    // Ghi từng byte theo vị trí tuyệt đối → nội dung không phụ thuộc cách chia khối đọc.
    const end = offset + length;
    for (let abs = Math.ceil(offset / 4096) * 4096 - 4096; abs < end; abs += 4096) {
      if (abs + 8 <= offset) continue;
      const hi = Math.floor(abs / 4294967296), lo = abs >>> 0;
      for (let k = 0; k < 8; k++) {
        const pos = abs + k;
        if (pos < offset || pos >= end) continue;
        out[pos - offset] = k < 4 ? (hi >>> (24 - 8 * k)) & 255 : (lo >>> (24 - 8 * (k - 4))) & 255;
      }
    }
    return out.buffer;
  }
}
