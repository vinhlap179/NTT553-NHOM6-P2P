/**
 * Nơi ghi dữ liệu phía người nhận. Giao diện: write(u8, position), close() -> {blob?}, abort()
 * Thêm read(position, length) để có thể chia sẻ lại (Seed) sau khi tải xong.
 */

export class MemorySink {
  kind = 'memory';
  constructor(mime) {
    this.mime = mime;
    this.parts = new Map(); // position -> Uint8Array (mảnh về không theo thứ tự)
    this.blob = null;
  }
  async write(u8, position) { this.parts.set(position, u8); }

  async close() {
    // Ghép lại đúng thứ tự vị trí trong file, không theo thứ tự mảnh đến
    const ordered = [...this.parts.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, u8]) => u8);
    this.blob = new Blob(ordered, { type: this.mime });
    this.parts.clear();
    return { blob: this.blob };
  }

  async abort() {
    this.parts.clear();
    this.blob = null;
  }

  /** Đọc lại mảnh từ RAM để gửi cho peer khác */
  async read(position, length) {
    if (!this.blob) throw new Error('Chưa close() - không thể đọc');
    return await this.blob.slice(position, position + length).arrayBuffer();
  }
}

export class DiscardSink {
  kind = 'discard';
  async write() {}
  async close() { return {}; }
  async abort() {}
  // Cố tình KHÔNG thêm read() vì benchmark không cần chia sẻ lại
}

export class FileSystemSink {
  kind = 'disk';
  constructor(writable, handle = null) {
    this.writable = writable;
    this.handle = handle; // [NEW] Giữ lại handle để lấy File sau khi đóng
    this.parts = []; this.partsSize = 0; this.partsPos = 0;
    this._file = null; // [NEW]
  }

  static async pick(name) {
    const handle = await window.showSaveFilePicker({ suggestedName: name });
    return new FileSystemSink(await handle.createWritable(), handle);
  }

  async write(u8, position) {
    // Chỉ gộp các mảnh liền kề; mảnh lệch vị trí thì ghi phần đang gộp xuống trước
    if (this.parts.length && position !== this.partsPos + this.partsSize) await this._flush();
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

  async close() { 
    await this._flush(); 
    await this.writable.close(); 
    
    // [NEW] Lấy lại File object từ ổ cứng để có thể đọc
    if (this.handle) {
      try { this._file = await this.handle.getFile(); } catch (e) { console.warn('Không thể đọc lại file', e); }
    }
    return {}; 
  }

  async abort() { try { await this.writable.abort(); } catch { /* đã đóng */ } }

  /** [NEW] Đọc lại mảnh từ đĩa cứng để gửi cho peer khác */
  async read(position, length) {
    if (!this._file) throw new Error('Chưa close() hoặc không có quyền đọc');
    return await this._file.slice(position, position + length).arrayBuffer();
  }
}

export const canStreamToDisk = () => typeof window !== 'undefined' && 'showSaveFilePicker' in window;