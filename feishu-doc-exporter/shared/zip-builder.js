/**
 * Pure JavaScript PKZIP (Store mode, CRC-32, UTF-8 filename flag 0x0800) builder.
 * Zero external dependencies. Works in Browser (content script / popup / SW) and Node.js.
 */
(function initZipBuilder(root) {
  'use strict';

  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    return Uint8Array.from(Buffer.from(str, 'utf8'));
  }

  function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof data === 'string') return encodeUtf8(data);
    throw new TypeError('Unsupported ZIP entry data type');
  }

  function normalizeZipPath(rawPath) {
    return String(rawPath || 'file')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/{2,}/g, '/');
  }

  function getDosDateTime(date) {
    const d = date instanceof Date ? date : new Date();
    const year = Math.max(1980, d.getFullYear());
    const dosTime =
      ((d.getHours() & 0x1f) << 11) |
      ((d.getMinutes() & 0x3f) << 5) |
      ((d.getSeconds() >> 1) & 0x1f);
    const dosDate =
      (((year - 1980) & 0x7f) << 9) |
      (((d.getMonth() + 1) & 0x0f) << 5) |
      (d.getDate() & 0x1f);
    return { dosTime, dosDate };
  }

  function writeUint16LE(view, offset, value) {
    view.setUint16(offset, value & 0xffff, true);
  }

  function writeUint32LE(view, offset, value) {
    view.setUint32(offset, value >>> 0, true);
  }

  /**
   * Build a PKZIP archive in Store mode (method 0) with UTF-8 flag (0x0800).
   * @param {Array<{ name: string, data: string | Uint8Array | ArrayBuffer, date?: Date }>} entries
   * @returns {Uint8Array}
   */
  function buildZip(entries) {
    if (!Array.isArray(entries)) {
      throw new TypeError('entries must be an array');
    }

    const prepared = entries.map((entry) => {
      const name = normalizeZipPath(entry.name);
      const nameBytes = encodeUtf8(name);
      const dataBytes = toUint8Array(entry.data);
      const crc = crc32(dataBytes);
      const { dosTime, dosDate } = getDosDateTime(entry.date);
      return { nameBytes, dataBytes, crc, dosTime, dosDate, offset: 0 };
    });

    let localSize = 0;
    let centralSize = 0;
    for (const item of prepared) {
      item.offset = localSize;
      localSize += 30 + item.nameBytes.length + item.dataBytes.length;
      centralSize += 46 + item.nameBytes.length;
    }

    const eocdSize = 22;
    const totalSize = localSize + centralSize + eocdSize;
    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer);

    let pos = 0;

    // 1. Local File Headers + File Data
    for (const item of prepared) {
      writeUint32LE(view, pos, 0x04034b50); // Local file header signature
      writeUint16LE(view, pos + 4, 20);     // Version needed to extract (2.0)
      writeUint16LE(view, pos + 6, 0x0800); // General purpose bit flag: UTF-8
      writeUint16LE(view, pos + 8, 0);      // Compression method: 0 (store)
      writeUint16LE(view, pos + 10, item.dosTime);
      writeUint16LE(view, pos + 12, item.dosDate);
      writeUint32LE(view, pos + 14, item.crc);
      writeUint32LE(view, pos + 18, item.dataBytes.length);
      writeUint32LE(view, pos + 22, item.dataBytes.length);
      writeUint16LE(view, pos + 26, item.nameBytes.length);
      writeUint16LE(view, pos + 28, 0);     // Extra field length
      pos += 30;

      out.set(item.nameBytes, pos);
      pos += item.nameBytes.length;

      out.set(item.dataBytes, pos);
      pos += item.dataBytes.length;
    }

    // 2. Central Directory File Headers
    const centralDirOffset = pos;
    for (const item of prepared) {
      writeUint32LE(view, pos, 0x02014b50); // Central directory signature
      writeUint16LE(view, pos + 4, 20);     // Version made by
      writeUint16LE(view, pos + 6, 20);     // Version needed
      writeUint16LE(view, pos + 8, 0x0800); // UTF-8 filename flag
      writeUint16LE(view, pos + 10, 0);     // Compression method: store
      writeUint16LE(view, pos + 12, item.dosTime);
      writeUint16LE(view, pos + 14, item.dosDate);
      writeUint32LE(view, pos + 16, item.crc);
      writeUint32LE(view, pos + 20, item.dataBytes.length);
      writeUint32LE(view, pos + 24, item.dataBytes.length);
      writeUint16LE(view, pos + 28, item.nameBytes.length);
      writeUint16LE(view, pos + 30, 0);     // Extra field length
      writeUint16LE(view, pos + 32, 0);     // File comment length
      writeUint16LE(view, pos + 34, 0);     // Disk number start
      writeUint16LE(view, pos + 36, 0);     // Internal file attributes
      writeUint32LE(view, pos + 38, 0);     // External file attributes
      writeUint32LE(view, pos + 42, item.offset);
      pos += 46;

      out.set(item.nameBytes, pos);
      pos += item.nameBytes.length;
    }

    // 3. End of Central Directory Record (EOCD)
    writeUint32LE(view, pos, 0x06054b50);
    writeUint16LE(view, pos + 4, 0);
    writeUint16LE(view, pos + 6, 0);
    writeUint16LE(view, pos + 8, prepared.length);
    writeUint16LE(view, pos + 10, prepared.length);
    writeUint32LE(view, pos + 12, centralSize);
    writeUint32LE(view, pos + 16, centralDirOffset);
    writeUint16LE(view, pos + 20, 0);

    return out;
  }

  function sanitizeFilename(rawName, fallback) {
    const cleaned = String(rawName || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '');
    return (cleaned || fallback || 'feishu-doc').slice(0, 120);
  }

  const api = {
    crc32,
    buildZip,
    normalizeZipPath,
    sanitizeFilename
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.FeishuZipBuilder = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
