const fs = require('fs');
const zlib = require('zlib');
const { Transform } = require('stream');

// IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(dateInput) {
  const d = dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = d.getSeconds();

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function writeBuffer(stream, buf) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('error', onErr);
      stream.removeListener('drain', onDrain);
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    stream.once('error', onErr);
    if (stream.write(buf)) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

function closeStream(stream) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('error', onErr);
      stream.removeListener('close', onClose);
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    stream.once('error', onErr);
    stream.once('close', onClose);
    stream.end();
  });
}

function buildLocalHeader({ nameBuf, method, flags, dosTime, dosDate, useZip64Sizes }) {
  const extraLen = useZip64Sizes ? 20 : 0;
  const buf = Buffer.alloc(30 + nameBuf.length + extraLen);
  buf.writeUInt32LE(0x04034b50, 0);
  buf.writeUInt16LE(useZip64Sizes ? 45 : 20, 4);
  buf.writeUInt16LE(flags, 6);
  buf.writeUInt16LE(method, 8);
  buf.writeUInt16LE(dosTime, 10);
  buf.writeUInt16LE(dosDate, 12);
  buf.writeUInt32LE(0, 14);
  buf.writeUInt32LE(0, 18);
  buf.writeUInt32LE(0, 22);
  buf.writeUInt16LE(nameBuf.length, 26);
  buf.writeUInt16LE(extraLen, 28);
  nameBuf.copy(buf, 30);

  if (useZip64Sizes) {
    const eo = 30 + nameBuf.length;
    buf.writeUInt16LE(0x0001, eo);
    buf.writeUInt16LE(16, eo + 2);
    buf.writeBigUInt64LE(0n, eo + 4);
    buf.writeBigUInt64LE(0n, eo + 12);
  }
  return buf;
}

function buildDataDescriptor(crc, compressedSize, uncompressedSize, useZip64Sizes) {
  if (useZip64Sizes) {
    const dd = Buffer.alloc(24);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc >>> 0, 4);
    dd.writeBigUInt64LE(BigInt(compressedSize), 8);
    dd.writeBigUInt64LE(BigInt(uncompressedSize), 16);
    return dd;
  }
  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(crc >>> 0, 4);
  dd.writeUInt32LE(compressedSize >>> 0, 8);
  dd.writeUInt32LE(uncompressedSize >>> 0, 12);
  return dd;
}

function buildCentralRecord(rec) {
  const MAX32 = 0xffffffff;
  const needUncomp64 = rec.useZip64Sizes || rec.uncompressedSize >= MAX32;
  const needComp64 = rec.useZip64Sizes || rec.compressedSize >= MAX32;
  const needOffset64 = rec.localHeaderOffset >= MAX32;
  const needAny64 = needUncomp64 || needComp64 || needOffset64;

  const extraFields = [];
  if (needUncomp64) extraFields.push(BigInt(rec.uncompressedSize));
  if (needComp64) extraFields.push(BigInt(rec.compressedSize));
  if (needOffset64) extraFields.push(BigInt(rec.localHeaderOffset));

  let extraBuf = Buffer.alloc(0);
  if (needAny64) {
    extraBuf = Buffer.alloc(4 + extraFields.length * 8);
    extraBuf.writeUInt16LE(0x0001, 0);
    extraBuf.writeUInt16LE(extraFields.length * 8, 2);
    for (let i = 0; i < extraFields.length; i++) {
      extraBuf.writeBigUInt64LE(extraFields[i], 4 + i * 8);
    }
  }

  const cd = Buffer.alloc(46 + rec.nameBuf.length + extraBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(needAny64 ? 0x032d : 0x0314, 4);
  cd.writeUInt16LE(needAny64 ? 45 : 20, 6);
  cd.writeUInt16LE(rec.flags, 8);
  cd.writeUInt16LE(rec.method, 10);
  cd.writeUInt16LE(rec.dosTime, 12);
  cd.writeUInt16LE(rec.dosDate, 14);
  cd.writeUInt32LE(rec.crc >>> 0, 16);
  cd.writeUInt32LE(needComp64 ? MAX32 : (rec.compressedSize >>> 0), 20);
  cd.writeUInt32LE(needUncomp64 ? MAX32 : (rec.uncompressedSize >>> 0), 24);
  cd.writeUInt16LE(rec.nameBuf.length, 28);
  cd.writeUInt16LE(extraBuf.length, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE(rec.extAttr >>> 0, 38);
  cd.writeUInt32LE(needOffset64 ? MAX32 : (rec.localHeaderOffset >>> 0), 42);

  rec.nameBuf.copy(cd, 46);
  if (extraBuf.length > 0) {
    extraBuf.copy(cd, 46 + rec.nameBuf.length);
  }
  return cd;
}

/**
 * Pure Node.js streaming UTF-8 NFC ZIP creator (zero external npm dependencies).
 * Always sets GPBF UTF-8 bit (0x0800) so macOS and Windows read Japanese filenames identically.
 */
async function createCleanZip({ files, emptyDirs, outPath, zlibLevel = 6, onProgress }) {
  const output = fs.createWriteStream(outPath);
  let offset = 0;
  const records = [];

  const writeAndTrack = async (buf) => {
    await writeBuffer(output, buf);
    offset += buf.length;
  };

  try {
    // 1. Empty directories
    for (const dirRel of (emptyDirs || [])) {
      const cleanDir = (dirRel.endsWith('/') ? dirRel : `${dirRel}/`).normalize('NFC').replace(/\\/g, '/');
      const nameBuf = Buffer.from(cleanDir, 'utf8');
      const { dosTime, dosDate } = toDosDateTime(new Date());
      const localHeaderOffset = offset;
      const flags = 0x0800; // UTF-8
      const lfh = buildLocalHeader({ nameBuf, method: 0, flags, dosTime, dosDate, useZip64Sizes: false });
      await writeAndTrack(lfh);

      records.push({
        nameBuf,
        method: 0,
        flags,
        dosTime,
        dosDate,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        extAttr: ((0o040755 << 16) | 0x10) >>> 0,
        localHeaderOffset,
        useZip64Sizes: false
      });
    }

    // 2. Files (streaming 256KB chunks -> CRC32 -> DeflateRaw -> output)
    for (const f of (files || [])) {
      const cleanName = f.arcName.normalize('NFC').replace(/\\/g, '/');
      const nameBuf = Buffer.from(cleanName, 'utf8');
      const mtime = f.stats && f.stats.mtime ? f.stats.mtime : new Date();
      const { dosTime, dosDate } = toDosDateTime(mtime);
      const localHeaderOffset = offset;
      const fileSize = typeof f.size === 'number' ? f.size : 0;

      if (onProgress) onProgress(0, cleanName);

      // 0-byte file: STORE with UTF-8 flag, no data descriptor
      if (fileSize === 0) {
        const flags = 0x0800;
        const lfh = buildLocalHeader({ nameBuf, method: 0, flags, dosTime, dosDate, useZip64Sizes: false });
        await writeAndTrack(lfh);

        records.push({
          nameBuf,
          method: 0,
          flags,
          dosTime,
          dosDate,
          crc: 0,
          compressedSize: 0,
          uncompressedSize: 0,
          extAttr: (0o100644 << 16) >>> 0,
          localHeaderOffset,
          useZip64Sizes: false
        });
        continue;
      }

      // Use ZIP64 sizes if file is >= 3.75GB (prevents 32-bit overflow even on incompressible media)
      const useZip64Sizes = fileSize >= 0xf0000000;
      const flags = 0x0808; // Bit 3 (Data Descriptor) + Bit 11 (UTF-8)
      const lfh = buildLocalHeader({ nameBuf, method: 8, flags, dosTime, dosDate, useZip64Sizes });
      await writeAndTrack(lfh);

      let crc = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;

      const readStream = fs.createReadStream(f.absPath, { highWaterMark: 256 * 1024 });
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          crc = crc32Update(crc, chunk);
          uncompressedSize += chunk.length;
          if (onProgress) onProgress(chunk.length, cleanName);
          cb(null, chunk);
        }
      });
      const deflate = zlib.createDeflateRaw({ level: zlibLevel });

      readStream.on('error', (err) => deflate.destroy(err));
      meter.on('error', (err) => deflate.destroy(err));
      readStream.pipe(meter).pipe(deflate);

      for await (const compChunk of deflate) {
        compressedSize += compChunk.length;
        await writeAndTrack(compChunk);
      }

      const dd = buildDataDescriptor(crc, compressedSize, uncompressedSize, useZip64Sizes);
      await writeAndTrack(dd);

      records.push({
        nameBuf,
        method: 8,
        flags,
        dosTime,
        dosDate,
        crc,
        compressedSize,
        uncompressedSize,
        extAttr: (0o100644 << 16) >>> 0,
        localHeaderOffset,
        useZip64Sizes
      });
    }

    // 3. Central Directory
    const cdOffset = offset;
    for (const rec of records) {
      await writeAndTrack(buildCentralRecord(rec));
    }
    const cdSize = offset - cdOffset;

    const MAX16 = 0xffff;
    const MAX32 = 0xffffffff;
    const needZip64Eocd = records.length >= MAX16 || cdSize >= MAX32 || cdOffset >= MAX32;

    if (needZip64Eocd) {
      const z64Offset = offset;
      const z64Eocd = Buffer.alloc(56);
      z64Eocd.writeUInt32LE(0x06064b50, 0);
      z64Eocd.writeBigUInt64LE(44n, 4);
      z64Eocd.writeUInt16LE(0x032d, 12);
      z64Eocd.writeUInt16LE(45, 14);
      z64Eocd.writeUInt32LE(0, 16);
      z64Eocd.writeUInt32LE(0, 20);
      z64Eocd.writeBigUInt64LE(BigInt(records.length), 24);
      z64Eocd.writeBigUInt64LE(BigInt(records.length), 32);
      z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
      z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);
      await writeAndTrack(z64Eocd);

      const z64Loc = Buffer.alloc(20);
      z64Loc.writeUInt32LE(0x07064b50, 0);
      z64Loc.writeUInt32LE(0, 4);
      z64Loc.writeBigUInt64LE(BigInt(z64Offset), 8);
      z64Loc.writeUInt32LE(1, 16);
      await writeAndTrack(z64Loc);
    }

    // 4. End of Central Directory Record (22 bytes)
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(Math.min(records.length, MAX16), 8);
    eocd.writeUInt16LE(Math.min(records.length, MAX16), 10);
    eocd.writeUInt32LE(Math.min(cdSize, MAX32), 12);
    eocd.writeUInt32LE(Math.min(cdOffset, MAX32), 16);
    eocd.writeUInt16LE(0, 20);
    await writeAndTrack(eocd);

    await closeStream(output);
    return offset;
  } catch (err) {
    try { output.destroy(); } catch (_) {}
    try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch (_) {}
    throw err;
  }
}

module.exports = { createCleanZip };
