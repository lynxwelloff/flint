'use strict';

/**
 * Minimal ZIP reader for add-on archives (`.xpi` is a ZIP).
 *
 * Written here rather than pulled in as a dependency: the parser only has to do
 * one thing, and every rule in it is a security rule — no path traversal, no
 * absolute paths, a hard ceiling on entry count and unpacked size, and no zip64
 * (which would let a small file claim a huge size). Anything unexpected throws
 * instead of being guessed at.
 */

const zlib = require('node:zlib');

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

const MAX_ENTRIES = 4000;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_NAME_BYTES = 255;

/** A path inside an archive must stay inside the directory we unpack to. */
function safeName(name) {
  if (!name || name.length > MAX_NAME_BYTES) return false;
  if (name.startsWith('/') || name.includes('\\')) return false;
  if (/^[a-zA-Z]:/.test(name)) return false;
  if (name.split('/').some((segment) => segment === '..' || segment === '.')) return false;
  if (/[\u0000-\u001f]/.test(name)) return false;
  return true;
}

function findEndOfCentralDirectory(buffer) {
  const earliest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

/**
 * Read every file in a ZIP archive.
 * @param {Buffer} buffer
 * @param {{maxUnpackedBytes?: number}} [options] Total inflation budget.
 * @returns {Map<string, Buffer>} entry name -> contents
 */
function readEntries(buffer, { maxUnpackedBytes = MAX_UNPACKED_BYTES } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('not a zip archive');
  }

  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) throw new Error('not a zip archive (no end record)');

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount > MAX_ENTRIES) throw new Error('archive contains too many files');

  const entries = new Map();
  let cursor = directoryOffset;
  let unpacked = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error('damaged zip directory');
    }

    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);

    if (
      cursor + 46 + nameLength > buffer.length ||
      localOffset + 30 > buffer.length
    ) {
      throw new Error('damaged zip directory');
    }

    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue; // directory entry
    if (!safeName(name)) throw new Error(`unsafe path in archive: ${name}`);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error('zip64 archives are not supported');
    }

    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error('damaged zip entry');
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    if (start + compressedSize > buffer.length) throw new Error('truncated zip entry');

    // The size in the header is a claim made by the archive, so it can be a lie
    // in either direction. What bounds the allocation is the budget that is
    // actually left, never the number the archive put in the directory: a 32 MB
    // package claiming a 4 GB entry must not be handed a 4 GB buffer to fill.
    const budget = maxUnpackedBytes - unpacked;
    if (budget <= 0) throw new Error('archive is too large once unpacked');
    const declared = uncompressedSize > 0 ? Math.min(uncompressedSize, budget) : budget;

    const raw = buffer.subarray(start, start + compressedSize);
    let data;
    if (method === 0) {
      if (compressedSize > budget) throw new Error('archive is too large once unpacked');
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(declared, 1) });
      } catch (error) {
        // Inflating past the budget (or past what the header promised) is a
        // refusal, not a crash.
        if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(error?.message ?? '')) {
          throw new Error('archive is too large once unpacked');
        }
        throw new Error(`damaged zip entry: ${error.message}`);
      }
    } else {
      throw new Error(`unsupported compression method ${method}`);
    }

    unpacked += data.length;
    if (unpacked > maxUnpackedBytes) throw new Error('archive is too large once unpacked');

    entries.set(name, data);
  }

  return entries;
}

module.exports = { MAX_UNPACKED_BYTES, readEntries, safeName };
