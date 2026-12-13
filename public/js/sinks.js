/**
 * Nơi ghi dữ liệu phía người nhận. Giao diện: write(u8, position), close() -> {blob?}, abort()
 * Thêm read(position, length) để có thể chia sẻ lại (Seed) sau khi tải xong.
 */

export class MemorySink {
  kind = 'memory';
  constructor(mime) { 
    this.mime = mime; 
    this.chunks = []; 
    this.blob = null; 
  }
  async write(u8) { this.chunks.push(u8); }
  
  async close() { 
    this.blob = new Blob(this.chunks, { type: this.mime }); 
    return { blob: this.blob }; 
  }
  
  async abort() { 
    this.chunks = []; 
    this.blob = null; 
  }

  /** [NEW] Đọc lại mảnh từ RAM để gửi cho peer khác */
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