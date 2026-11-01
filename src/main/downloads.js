'use strict';

/**
 * Download content inspection.
 *
 * The extension check in policy.js stops the obvious cases (`setup.exe`,
 * `invoice.docm`). This is the second line: a `.pdf` that is really a Windows
 * executable, or a `.txt` with a script shebang, still gets deleted after it
 * lands. Only the first bytes are read, so a large download costs one tiny read.
 */

const fs = require('node:fs');

// 64 bytes is enough for every magic below and for a DOS header ("MZ").
const HEAD_BYTES = 64;

const MAGIC = [
  { label: 'ELF executable', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { label: 'Mach-O executable', bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { label: 'Mach-O executable', bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { label: 'Mach-O executable', bytes: [0xce, 0xfa, 0xed, 0xfe] },
  { label: 'Mach-O executable', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { label: 'Java class file', bytes: [0xca, 0xfe, 0xba, 0xbe] },
  { label: 'Windows executable', bytes: [0x4d, 0x5a] }, // "MZ"
];

/**
 * Identify a binary payload from its first bytes. Returns a human-readable kind
 * or `null` when the file looks like ordinary data.
 */
function looksExecutable(buffer) {
  if (!buffer || buffer.length < 2) return null;

  for (const magic of MAGIC) {
    if (buffer.length < magic.bytes.length) continue;
    if (magic.bytes.every((byte, index) => buffer[index] === byte)) {
      // "MZ" alone is two bytes and could open a text file; require a plausible
      // DOS header length so ordinary prose is not deleted.
      if (magic.label === 'Windows executable' && buffer.length < 0x40) return null;
      return magic.label;
    }
  }

  const start = buffer.subarray(0, 2).toString('latin1');
  if (start === '#!') return 'script with a shebang';
  return null;
}

/** Read the head of a saved file and classify it. Never throws. */
async function inspectFile(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return looksExecutable(buffer.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Delete a download that turned out to be an executable. Returns the kind found. */
async function removeIfExecutable(file) {
  const kind = await inspectFile(file);
  if (!kind) return null;
  try {
    await fs.promises.rm(file, { force: true });
  } catch {
    return kind;
  }
  return kind;
}

module.exports = { inspectFile, looksExecutable, removeIfExecutable };
