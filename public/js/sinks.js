/**
 * Nơi ghi dữ liệu phía người nhận. Giao diện: write(u8, position), close() -> {blob?}, abort()
 *  - FileSystemSink: ghi thẳng ra đĩa bằng File System Access API (Chrome/Edge) → file 1 GB+ không tốn RAM
 *  - MemorySink: gom chunk rồi tạo Blob (Firefox/Safari/điện thoại) → bị giới hạn bởi RAM
 *  - DiscardSink: chỉ đếm byte, bỏ dữ liệu (dùng khi benchmark)
 */

export class MemorySink {
  kind = 'memory';
  constructor(mime) { this.mime = mime; this.chunks = []; }
  async write(u8) { this.chunks.push(u8); }
  async close() { return { blob: new Blob(this.chunks, { type: this.mime }) }; }
  async abort() { this.chunks = []; }
}

export class DiscardSink {
  kind = 'discard';
  async write() {}
  async close() { return {}; }
  async abort() {}
}

export class FileSystemSink {
  kind = 'disk';
  constructor(writable) {
    this.writable = writable;
    this.parts = []; this.partsSize = 0; this.partsPos = 0; // gộp chunk nhỏ thành khối 1 MB cho đỡ tốn IPC
  }

  /** PHẢI gọi trực tiếp trong sự kiện click (cần user gesture). */
  static async pick(name) {
    const handle = await window.showSaveFilePicker({ suggestedName: name });
    return new FileSystemSink(await handle.createWritable());
  }
  async write(u8, position) {
    if (!this.parts.length) this.partsPos = position;
    this.parts.push(u8); this.partsSize += u8.byteLength;
    if (this.partsSize >= 1024 * 1024) await this._flush();
  }
  async _flush() {
    if (!this.parts.length) return;
    const out = new Uint8Array(this.partsSize);
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.byteLength; }
    const pos = this.partsPos;
    this.parts = []; this.partsSize = 0;
    await this.writable.write({ type: 'write', position: pos, data: out });
  }
  async close() { await this._flush(); await this.writable.close(); return {}; }
  async abort() { try { await this.writable.abort(); } catch { /* đã đóng */ } }
}

export const canStreamToDisk = () => typeof window !== 'undefined' && 'showSaveFilePicker' in window;
