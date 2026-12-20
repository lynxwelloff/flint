'use strict';

/**
 * Favicons.
 *
 * The engine reports the icon URLs a page declares; this fetches one, checks that
 * it really is an image, and keeps it as a data URL so the tab strip and the
 * bookmarks page can show it without a network request of their own.
 *
 * The rules are the security-relevant part: only http(s) sources, a hard size
 * ceiling, the type sniffed from the bytes instead of trusted from the response
 * header, and a bounded, expiring cache. Icons are stored per host, so a later
 * visit shows the icon before the page has finished loading.
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 64 * 1024;
const MAX_ENTRIES = 250;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const SAVE_DELAY_MS = 1500;

const CACHE_FILE = 'favicons.json';

function isFaviconUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Identify an image from its first bytes. The content-type header is a claim. */
function sniffImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return '';

  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00) {
    return 'image/x-icon';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }

  // SVG is text. It is safe in an <img>: no scripts run and nothing external loads.
  const head = buffer.subarray(0, 1024).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml';
  }

  return '';
}

function toDataUrl(buffer, type) {
  return `data:${type};base64,${buffer.toString('base64')}`;
}

class FaviconCache {
  /**
   * @param {{directory?: string|null, log?: Console}} options
   *   `directory: null` keeps the cache in memory only (private windows).
   */
  constructor({ directory = null, log = console } = {}) {
    this.directory = directory;
    this.file = directory ? path.join(directory, CACHE_FILE) : null;
    this.log = log;
    /** @type {Map<string, {data: string, at: number}>} */
    this.entries = new Map();
    /** @type {Map<string, Promise<string>>} */
    this.pending = new Map();
    this.saveTimer = null;
    this.#read();
  }

  #read() {
    if (!this.file) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const entries = parsed?.entries ?? {};
      const now = Date.now();
      for (const [host, entry] of Object.entries(entries)) {
        if (!entry || typeof entry.data !== 'string') continue;
        if (!entry.data.startsWith('data:image/')) continue;
        if (!(now - Number(entry.at ?? 0) < MAX_AGE_MS)) continue;
        if (entry.data.length > MAX_BYTES * 2) continue;
        this.entries.set(host, { data: entry.data, at: Number(entry.at ?? now) });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.log.warn?.(`[flint] unreadable favicon cache, starting fresh: ${error.message}`);
      }
    }
  }

  #scheduleSave() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.#save();
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  /** Write immediately, e.g. on quit, instead of waiting for the debounce. */
  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.#save();
  }

  #save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      const entries = Object.fromEntries(this.entries);
      const temporary = `${this.file}.tmp`;
      // The cache names the sites that were visited, so only the user may read it.
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, entries }), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      this.log.warn?.(`[flint] could not save favicons: ${error.message}`);
    }
  }

  #remember(host, data) {
    this.entries.set(host, { data, at: Date.now() });
    if (this.entries.size > MAX_ENTRIES) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [victim] of oldest.slice(0, this.entries.size - MAX_ENTRIES)) {
        this.entries.delete(victim);
      }
    }
    this.#scheduleSave();
  }

  /** Cached icon for a host, or '' when there is none. */
  get(host) {
    const entry = this.entries.get(String(host ?? '').toLowerCase());
    if (!entry) return '';
    if (Date.now() - entry.at > MAX_AGE_MS) return '';
    return entry.data;
  }

  getForUrl(url) {
    try {
      return this.get(new URL(String(url)).hostname.toLowerCase());
    } catch {
      return '';
    }
  }

  /**
   * Resolve (and cache) the icon for a host from the URLs the page declared.
   * Returns '' rather than throwing: a missing favicon is not an error.
   */
  async record(host, candidates, session) {
    const key = String(host ?? '').toLowerCase();
    if (!key) return '';

    const cached = this.get(key);
    if (cached) return cached;
    if (this.pending.has(key)) return this.pending.get(key);

    const url = (Array.isArray(candidates) ? candidates : []).find(isFaviconUrl);
    if (!url) return '';

    const promise = (async () => {
      try {
        const response = await session.fetch(url, {
          headers: { accept: 'image/*' },
          // An icon a page names is not a reason to send it this site's cookies
          // or to tell a third-party icon host which page asked.
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) return cached;

        const declared = Number(response.headers.get('content-length') ?? 0);
        if (declared > MAX_BYTES) return cached;

        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length === 0 || buffer.length > MAX_BYTES) return cached;

        const type = sniffImage(buffer);
        if (!type) return cached;

        const data = toDataUrl(buffer, type);
        this.#remember(key, data);
        return data;
      } catch {
        // Offline, blocked, timed out: no icon is a normal outcome.
        return cached;
      } finally {
        this.pending.delete(key);
      }
    })();

    this.pending.set(key, promise);
    return promise;
  }
}

module.exports = { FaviconCache, MAX_BYTES, MAX_ENTRIES, isFaviconUrl, sniffImage, toDataUrl };
