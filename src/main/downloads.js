'use strict';

/**
 * Download content inspection.
 *
 * The extension check in policy.js stops the obvious cases (`setup.exe`,
 * `invoice.docm`). This is the second line: a `.pdf` that is really a Windows
 * executable, or a `.txt` with a script shebang, still gets deleted after it
 * lands. Only the first bytes are read, so a large download costs one tiny read.
 */

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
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

/**
 * One download's permission to skip the installer name rule.
 *
 * The rule refuses a `.deb`/`.rpm`/`.exe` before anything is written, and the
 * one way past it is the row in the downloads panel that names the file and the
 * host. What that row grants is this: exactly one address, in exactly one
 * session, for a few seconds. A retry that never starts must not leave a
 * standing exception behind, and a download from anywhere else must not be able
 * to spend it.
 */
class InstallerAllowance {
  constructor({ ttlMs = 30_000 } = {}) {
    this.ttlMs = ttlMs;
    this.granted = null;
  }

  grant(session, url, now = Date.now()) {
    this.granted = { session, url: String(url), at: now };
  }

  /** Consume the permission if it names this session and address. */
  take(session, url, now = Date.now()) {
    const granted = this.granted;
    if (!granted || granted.session !== session || granted.url !== String(url)) return false;
    this.granted = null;
    return now - granted.at <= this.ttlMs;
  }
}

/**
 * The OS's own record that a file came from the internet.
 *
 * The browser refuses installers by name and deletes binaries whose extension
 * lies, but a file it does keep is still handed to the desktop looking like one
 * the user wrote. Windows and macOS both have a marker for "this arrived from
 * the web" that the shell, Office and the executable loader consult; writing it
 * is what makes the second line of defence reach past the browser.
 *
 * Linux has no flag the kernel enforces, but desktops keep a record of their
 * own: GNOME Files asks before opening a file whose GVFS metadata names a
 * download address, and the `user.xdg.origin.url` attribute is the convention
 * other file managers follow. Both are written when their tools are present.
 */
const WINDOWS_ZONE_STREAM = ':Zone.Identifier';

/** One value on its own line of a zone stream: no line breaks, bounded. */
function oneLine(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, '')
    .slice(0, 2048);
}

/** The Windows `Zone.Identifier` stream for a file downloaded from the web. */
function zoneIdentifier({ hostUrl = '', referrerUrl = '' } = {}) {
  const lines = ['[ZoneTransfer]', 'ZoneId=3'];
  const referrer = oneLine(referrerUrl);
  const host = oneLine(hostUrl);
  if (referrer) lines.push(`ReferrerUrl=${referrer}`);
  if (host) lines.push(`HostUrl=${host}`);
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * The macOS quarantine attribute value: `flags;seconds;agent;uuid`.
 *
 * `0081` is the flag set every browser writes (quarantined, and the origin is
 * recorded); the agent is what the Finder shows as the source of the download.
 */
function quarantineValue({ now = new Date(), uuid = crypto.randomUUID() } = {}) {
  const seconds = Math.max(0, Math.floor(new Date(now).getTime() / 1000)).toString(16);
  return `0081;${seconds};Flint;${String(uuid).toUpperCase()}`;
}

/** Run `xattr`, the only interface macOS gives Node for extended attributes. */
function runXattr(args) {
  return new Promise((resolve, reject) => {
    execFile('xattr', args, (error) => (error ? reject(error) : resolve()));
  });
}

/** Run `gio`, which writes the desktop's own record of where a file came from. */
function runGio(args) {
  return new Promise((resolve, reject) => {
    execFile('gio', args, { timeout: 5000 }, (error) => (error ? reject(error) : resolve()));
  });
}

/** Run `setfattr`, available where the `attr` package is installed. */
function runSetfattr(args) {
  return new Promise((resolve, reject) => {
    execFile('setfattr', args, { timeout: 5000 }, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Record on Linux that a file was downloaded from `url`.
 *
 * Two records, because two kinds of file manager read them: the GVFS metadata
 * is what GNOME Files consults before opening a downloaded file, and
 * `user.xdg.origin.url` is the convention the others follow (and the one that
 * travels with the file within the same filesystem). Neither is a security
 * boundary, so a missing tool is not an error.
 */
async function originUrl({ file, url, gio = runGio, setfattr = runSetfattr }) {
  let marked = false;
  try {
    await gio(['set', file, 'metadata::download-uri', url]);
    marked = true;
  } catch {
    // No gvfs (a minimal session, a container): the attribute below may still work.
  }
  try {
    await setfattr(['-n', 'user.xdg.origin.url', '-v', url, file]);
    marked = true;
  } catch {
    // No `attr` package; the desktop record above may still have been written.
  }
  return marked ? 'origin-url' : null;
}

/**
 * Mark a saved file as untrusted for the OS. Returns what was written, or null
 * where the platform has no such marker.
 *
 * The mark is defence in depth, never a reason to fail a download: a filesystem
 * that cannot carry it (FAT, a network share, a sandboxed directory) leaves the
 * file saved and unmarked rather than turning a successful download into an
 * error.
 */
async function markUntrusted(
  file,
  {
    platform = process.platform,
    hostUrl = '',
    referrerUrl = '',
    now = new Date(),
    writeFile = fs.promises.writeFile,
    xattr = runXattr,
    gio = runGio,
    setfattr = runSetfattr,
  } = {},
) {
  try {
    if (platform === 'win32') {
      await writeFile(`${file}${WINDOWS_ZONE_STREAM}`, zoneIdentifier({ hostUrl, referrerUrl }), 'utf8');
      return 'zone-identifier';
    }
    if (platform === 'darwin') {
      await xattr(['-w', 'com.apple.quarantine', quarantineValue({ now }), file]);
      return 'quarantine';
    }
    if (platform === 'linux') {
      // Nothing worth recording without an address; a `data:` URL has no origin.
      const origin = oneLine(hostUrl);
      if (!origin) return null;
      return await originUrl({ file, url: origin, gio, setfattr });
    }
  } catch {
    return null;
  }
  return null;
}

module.exports = {
  InstallerAllowance,
  inspectFile,
  looksExecutable,
  markUntrusted,
  originUrl,
  quarantineValue,
  removeIfExecutable,
  zoneIdentifier,
};
