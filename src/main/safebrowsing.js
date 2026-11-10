'use strict';

/**
 * Live URL reputation, Safe Browsing style.
 *
 * Safe Browsing is a local database first: the client downloads hash prefixes,
 * checks a URL against them, and only asks the server when a prefix collides.
 * This module does the same. A Bloom filter of the downloaded prefixes is kept
 * on disk; a navigation that misses it is decided locally and never leaves the
 * machine. Only a possible match sends the 4-byte prefixes to Google, which
 * returns full hashes for confirmation. A prefix collision alone is not a
 * verdict.
 *
 * It is off unless `FLINT_SAFE_BROWSING_KEY` names a Safe Browsing API key.
 * Without the key no list is downloaded and no URL is checked live; the weekly
 * URLhaus list and the phishing hosts list keep working. Private windows and
 * loopback, link-local, private-network and single-label hosts never use the
 * live path at all, so the service does not learn about a private window or a
 * machine's own network.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isIP } = require('node:net');

const brand = require('./brand');
const { browserFetch } = require('./http');

const ENDPOINT = 'https://safebrowsing.googleapis.com/v4/fullHashes:find';
const LIST_ENDPOINT = 'https://safebrowsing.googleapis.com/v4/threatListUpdates:fetch';
const KEY_ENV = 'FLINT_SAFE_BROWSING_KEY';
const CACHE_FILE = `${brand.slug}-safebrowsing.bin`;
const CACHE_MAGIC = Buffer.from('FLINTSB1');
const REFRESH_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 2_500;
const LIST_TIMEOUT_MS = 30_000;
const PREFIX_BYTES = 4;
const BLOOM_BITS_PER_PREFIX = 24;
const BLOOM_HASHES = 8;
const MAX_BLOOM_BITS = 256 * 1024 * 1024;
const MAX_PREFIXES = 3 * (1 << 20);
const POSITIVE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE = 2_000;
const MAX_EXPRESSION_COUNT = 30;
const WARN_INTERVAL_MS = 60 * 1000;

/** Only identifies the client implementation to the service; not a user id. */
const CLIENT_VERSION = '1.0.0';

/** Lists a desktop browser can meaningfully check a URL against. */
const THREAT_TYPES = ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE'];

const THREAT_LABELS = {
  MALWARE: 'malware',
  SOCIAL_ENGINEERING: 'phishing',
  UNWANTED_SOFTWARE: 'unwanted software',
};

const PRIVATE_SUFFIXES = [
  '.localhost',
  '.local',
  '.lan',
  '.internal',
  '.home',
  '.corp',
  '.onion',
  '.test',
  '.invalid',
  '.example',
];

/** Positive full hashes, hex -> label and expiry. */
let positive = new Map();
/** Canonical URLs Google said were clean, with the expiry it gave. */
let negative = new Map();
let backoffUntil = 0;
let lastWarning = 0;

/** The downloaded prefix database. `null` means no live checking is possible. */
let bloom = null;
let prefixCount = 0;
let loading = null;
/** A test supplied prefixes; a background refresh must not replace them. */
let injected = false;

function keyFromEnv(env = process.env) {
  return String(env[KEY_ENV] ?? '').trim();
}

/** Whether live lookups are available in this process. */
function safeBrowsingConfigured(env = process.env) {
  return keyFromEnv(env).length > 0;
}

function safeBrowsingPrefixCount() {
  return prefixCount;
}

/**
 * Decode a percent-escape into bytes, once. Repeated calls implement the
 * standard's "repeatedly percent-unescape" step, including the odd case where
 * unescaping `%25` creates another escape.
 */
function decodeOnce(text) {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '%' && index + 2 < text.length) {
      const hex = text.slice(index + 1, index + 3);
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        index += 2;
        continue;
      }
    }
    const point = text.codePointAt(index);
    const symbol = String.fromCodePoint(point);
    out += Buffer.from(symbol, 'utf8').toString('latin1');
    index += symbol.length - 1;
  }
  return out;
}

function decodeRepeated(text) {
  let out = String(text ?? '');
  for (let pass = 0; pass < 6 && /%[0-9a-f]{2}/i.test(out); pass += 1) out = decodeOnce(out);
  return out;
}

/** Escape the bytes the standard requires, with uppercase hex. */
function escapeCanonical(text) {
  let out = '';
  for (const byte of Buffer.from(text, 'latin1')) {
    if (byte <= 0x20 || byte >= 0x7f || byte === 0x23 || byte === 0x25) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return out;
}

function resolvePath(pathname) {
  const trailing = pathname.endsWith('/');
  const parts = [];
  for (const part of pathname.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  let result = `/${parts.join('/')}`;
  if (trailing && result !== '/') result += '/';
  return result;
}

/**
 * Canonicalize a URL the way the Safe Browsing client is required to: no
 * fragment, no credentials or port, a normalized host, and a path and query
 * that are unescaped and then escaped again with uppercase hex.
 */
function canonicalUrl(value) {
  let text = String(value ?? '').trim();
  if (!text) return '';
  text = text.replace(/[\t\r\n]/g, '');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `http://${text}`;

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';

  let host = parsed.hostname.toLowerCase();
  if (!host.startsWith('[')) {
    host = host.replace(/^\.+|\.+$/g, '').replace(/\.{2,}/g, '.');
  }
  if (!host) return '';

  let pathname = parsed.pathname || '/';
  pathname = escapeCanonical(decodeRepeated(pathname));
  pathname = resolvePath(pathname.replace(/\/{2,}/g, '/'));

  let search = parsed.search;
  if (search) search = escapeCanonical(decodeRepeated(search));

  return `${parsed.protocol}//${host}${pathname}${search}`;
}

/**
 * A host worth asking a public service about. Loopback, RFC1918, link-local,
 * CGNAT, documentation and single-label names are not: sending their hashes
 * would leak the shape of the user's own network for no security benefit.
 */
function isPublicHost(host) {
  let value = String(host ?? '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!value) return false;
  if (value === 'localhost' || PRIVATE_SUFFIXES.some((suffix) => value.endsWith(suffix))) {
    return false;
  }

  const family = isIP(value);
  if (!family && !value.includes('.')) return false;

  if (family === 4) {
    const [a, b, c] = value.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && c === 0) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }

  if (family === 6) {
    if (value === '::' || value === '::1') return false;
    if (/^f[cd][0-9a-f]{2}:/.test(value)) return false;
    if (/^fe[89ab][0-9a-f]:/.test(value)) return false;
    if (value.startsWith('::ffff:')) return isPublicHost(value.slice(7));
    return true;
  }

  return true;
}

/** Full host, then suffixes of it, skipping the bare top-level domain. */
function hostVariants(host) {
  if (host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return [host];
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 3) return [host];

  const variants = [host];
  const start = parts.length > 5 ? parts.length - 5 : 1;
  for (let index = start; index < parts.length - 1; index += 1) {
    variants.push(parts.slice(index).join('.'));
  }
  return variants.slice(0, 5);
}

/**
 * The full path with its query, the full path alone, and root-relative prefixes
 * with a trailing slash. The scheme and credentials never take part: the list
 * stores host and path expressions, not whole URLs.
 */
function pathVariants(pathname, search) {
  const variants = [];
  if (search) variants.push(`${pathname}${search}`);
  variants.push(pathname);
  variants.push('/');

  const directories = pathname.endsWith('/')
    ? pathname.split('/').filter(Boolean)
    : pathname.split('/').slice(1, -1).filter(Boolean);
  let prefix = '/';
  for (const directory of directories.slice(0, 3)) {
    prefix += `${directory}/`;
    variants.push(prefix);
  }
  return [...new Set(variants)];
}

function hashPrefix(text) {
  return crypto
    .createHash('sha256')
    .update(String(text), 'utf8')
    .digest()
    .subarray(0, PREFIX_BYTES)
    .toString('base64');
}

/**
 * Every expression for a URL, each with its full hash and the 4-byte prefix
 * that may be sent. Expressions are capped at the protocol's 30.
 */
function hashExpressions(value) {
  const canonical = canonicalUrl(value);
  if (!canonical) return [];

  const parsed = new URL(canonical);
  const hosts = hostVariants(parsed.hostname.toLowerCase());
  const paths = pathVariants(parsed.pathname || '/', parsed.search || '');
  const expressions = [];
  for (const host of hosts) {
    for (const path of paths) expressions.push(`${host}${path}`);
  }

  return [...new Set(expressions)].slice(0, MAX_EXPRESSION_COUNT).map((expression) => {
    const digest = crypto.createHash('sha256').update(expression, 'utf8').digest();
    return {
      expression,
      fullHash: digest.toString('base64'),
      fullHashHex: digest.toString('hex'),
      prefix: digest.subarray(0, PREFIX_BYTES).toString('base64'),
    };
  });
}

/** Durations arrive as protobuf strings such as `300.000s`. */
function durationMs(value, fallback) {
  const match = /^(\d+(?:\.\d+)?)s$/.exec(String(value ?? ''));
  if (!match) return fallback;
  const milliseconds = Number(match[1]) * 1000;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return fallback;
  return Math.min(milliseconds, 24 * 60 * 60 * 1000);
}

/** Google uses URL-safe base64; compare decoded bytes, not spellings. */
function hashHex(value) {
  const text = String(value ?? '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  if (!text) return '';
  try {
    return Buffer.from(text, 'base64').toString('hex');
  } catch {
    return '';
  }
}

function mix32(value) {
  let x = value >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return x >>> 0;
}

function bloomSeeds(prefix) {
  const first = prefix.readUInt32LE(0);
  return [first, mix32(first ^ 0x9e3779b9)];
}

function bloomIndex(first, second, round, bitCount) {
  return mix32((first + Math.imul(round + 1, 0x85ebca6b)) ^ second) % bitCount;
}

function insertPrefix(bits, bitCount, prefix) {
  const [first, second] = bloomSeeds(prefix);
  for (let round = 0; round < BLOOM_HASHES; round += 1) {
    const bit = bloomIndex(first, second, round, bitCount);
    bits[bit >>> 3] |= 1 << (bit & 7);
  }
}

function bloomMayContain(prefix) {
  if (!bloom) return false;
  const [first, second] = bloomSeeds(prefix);
  for (let round = 0; round < bloom.hashCount; round += 1) {
    const bit = bloomIndex(first, second, round, bloom.bitCount);
    if (!(bloom.bits[bit >>> 3] & (1 << (bit & 7)))) return false;
  }
  return true;
}

/**
 * A Bloom filter, not a Set: a false positive costs one verification request,
 * and there are no false negatives. Twenty-four bits per entry keeps false
 * positives low enough that almost every navigation is decided locally.
 */
function buildBloom(chunks, total) {
  if (!total) return null;
  // The server caps each list at 2**20 entries; the extra cap here protects the
  // process if a response is malformed.
  const count = Math.min(total, MAX_PREFIXES);
  const bitCount = Math.min(MAX_BLOOM_BITS, count * BLOOM_BITS_PER_PREFIX);
  const bits = Buffer.alloc(Math.ceil(bitCount / 8));
  let inserted = 0;
  for (const { raw, size } of chunks) {
    for (let offset = 0; offset + size <= raw.length && inserted < count; offset += size) {
      insertPrefix(bits, bitCount, raw.subarray(offset, offset + PREFIX_BYTES));
      inserted += 1;
    }
  }
  return { bits, bitCount, hashCount: BLOOM_HASHES, prefixCount: inserted };
}

function cachePath(directory) {
  return path.join(directory, CACHE_FILE);
}

function readPrefixCache(directory) {
  try {
    const file = cachePath(directory);
    const stat = fs.statSync(file);
    const data = fs.readFileSync(file);
    if (data.length < 17 || !data.subarray(0, CACHE_MAGIC.length).equals(CACHE_MAGIC)) return null;

    const bitCount = data.readUInt32LE(8);
    const hashCount = data.readUInt8(12);
    const count = data.readUInt32LE(13);
    const bytes = Math.ceil(bitCount / 8);
    if (
      !bitCount ||
      bitCount > MAX_BLOOM_BITS ||
      hashCount < 1 ||
      hashCount > 32 ||
      data.length < 17 + bytes
    ) {
      return null;
    }
    return {
      bloom: {
        bits: data.subarray(17, 17 + bytes),
        bitCount,
        hashCount,
        prefixCount: count,
      },
      prefixCount: count,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function writePrefixCache(directory, next) {
  try {
    const header = Buffer.alloc(17);
    CACHE_MAGIC.copy(header, 0);
    header.writeUInt32LE(next.bitCount, 8);
    header.writeUInt8(next.hashCount, 12);
    header.writeUInt32LE(next.prefixCount, 13);
    const file = cachePath(directory);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, Buffer.concat([header, next.bits]));
    fs.renameSync(temporary, file);
  } catch (error) {
    console.warn(`[${brand.slug}] could not cache the Safe Browsing prefixes:`, error.message);
  }
}

function trimCache(cache) {
  while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
}

function warn(message) {
  const now = Date.now();
  if (now - lastWarning < WARN_INTERVAL_MS) return;
  lastWarning = now;
  console.warn(`[${brand.slug}] Safe Browsing unavailable: ${message}`);
}

function cachedMatch(hashes, now) {
  for (const hash of hashes) {
    const hit = positive.get(hash.fullHashHex);
    if (!hit) continue;
    if (hit.until > now) return hit.label;
    positive.delete(hash.fullHashHex);
  }
  return '';
}

function prefixMayMatch(hashes) {
  if (!bloom) return false;
  return hashes.some((hash) =>
    bloomMayContain(Buffer.from(hash.prefix, 'base64')),
  );
}

function rememberNegative(canonical, until) {
  negative.set(canonical, until);
  trimCache(negative);
}

function resetSafeBrowsing() {
  positive = new Map();
  negative = new Map();
  backoffUntil = 0;
  lastWarning = 0;
  bloom = null;
  prefixCount = 0;
  loading = null;
  injected = false;
}

/** Supply prefixes directly — a test seam and the way to ship a list offline. */
function setSafeBrowsingPrefixes(prefixes) {
  injected = true;
  const buffers = [];
  for (const value of Array.isArray(prefixes) ? prefixes : []) {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'base64');
    if (buffer.length === PREFIX_BYTES) buffers.push(buffer);
  }
  bloom = buffers.length
    ? buildBloom([{ raw: Buffer.concat(buffers), size: PREFIX_BYTES }], buffers.length)
    : null;
  prefixCount = buffers.length;
  return prefixCount;
}

/**
 * Load the cached prefix filter, then refresh it in the background when it is
 * old. Never awaited by a window: a stale list is still a local decision, and
 * with no key no update request is made at all.
 */
function warmSafeBrowsingPrefixes(
  directory,
  { key = keyFromEnv(), fetchImpl = browserFetch, now = Date.now() } = {},
) {
  if (loading) return loading;
  if (injected) return Promise.resolve({ prefixes: prefixCount, fetched: false });

  const cached = directory ? readPrefixCache(directory) : null;
  if (cached) {
    bloom = cached.bloom;
    prefixCount = cached.prefixCount;
  }

  const fresh = cached && now - cached.mtimeMs < REFRESH_MS;
  if (fresh || !key) return Promise.resolve({ prefixes: prefixCount, fetched: false });

  loading = (async () => {
    try {
      const body = {
        client: { clientId: brand.slug, clientVersion: CLIENT_VERSION },
        listUpdateRequests: THREAT_TYPES.map((threatType) => ({
          threatType,
          platformType: 'ANY_PLATFORM',
          threatEntryType: 'URL',
          state: '',
          constraints: {
            maxUpdateEntries: 1 << 20,
            maxDatabaseEntries: 1 << 20,
            supportedCompressions: ['RAW'],
          },
        })),
      };
      const response = await fetchImpl(`${LIST_ENDPOINT}?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      /** @type {any} */
      const data = await response.json();
      const chunks = [];
      let total = 0;
      for (const list of Array.isArray(data?.listUpdateResponses) ? data.listUpdateResponses : []) {
        // With no client state the server should send a full update. A partial
        // update cannot be applied to a database this client does not keep.
        if (list?.responseType !== 'FULL_UPDATE') continue;
        for (const addition of Array.isArray(list.additions) ? list.additions : []) {
          if (addition?.compressionType !== 'RAW' || !addition.rawHashes) continue;
          const raw = Buffer.from(String(addition.rawHashes.rawHashes ?? ''), 'base64');
          const size = Number(addition.rawHashes.prefixSize);
          if (!Number.isInteger(size) || size < PREFIX_BYTES || raw.length % size !== 0) continue;
          if (raw.length === 0) continue;
          chunks.push({ raw, size });
          total += raw.length / size;
        }
      }
      if (total === 0) throw new Error('the prefix lists were empty');

      const next = buildBloom(chunks, total);
      if (!next) throw new Error('the prefix filter could not be built');
      bloom = next;
      prefixCount = next.prefixCount;
      if (directory) writePrefixCache(directory, next);
      return { prefixes: prefixCount, fetched: true };
    } catch (error) {
      warn(error?.message ?? String(error));
      return { prefixes: prefixCount, fetched: false };
    }
  })().finally(() => {
    // A later refresh must be able to run once this one has settled.
    loading = null;
  });

  return loading;
}

/**
 * Check one URL. Returns the label to show on the warning page, or '' when it
 * is clean, not checked (no key, no local list), private, or the lookup failed.
 * Every failure is open: the local lists still decide, and a slow service never
 * holds up a page.
 */
async function lookupUrl(
  value,
  { key = keyFromEnv(), fetchImpl = browserFetch, now = Date.now(), timeout = TIMEOUT_MS } = {},
) {
  const canonical = canonicalUrl(value);
  if (!canonical) return '';

  let parsed;
  try {
    parsed = new URL(canonical);
  } catch {
    return '';
  }
  if (!isPublicHost(parsed.hostname)) return '';

  const hashes = hashExpressions(canonical);
  if (hashes.length === 0) return '';

  const cached = cachedMatch(hashes, now);
  if (cached) return cached;
  if (!key) return '';
  if (!prefixMayMatch(hashes)) return '';
  if (now < backoffUntil) return '';
  if ((negative.get(canonical) ?? 0) > now) return '';

  const prefixes = [...new Set(hashes.map((hash) => hash.prefix))];
  const body = {
    client: { clientId: brand.slug, clientVersion: CLIENT_VERSION },
    threatInfo: {
      threatTypes: THREAT_TYPES,
      platformTypes: ['ANY_PLATFORM'],
      threatEntryTypes: ['URL'],
      threatEntries: prefixes.map((prefix) => ({ hash: prefix })),
    },
  };

  try {
    const response = await fetchImpl(`${ENDPOINT}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    /** @type {any} */
    const data = await response.json();
    const byHash = new Map(hashes.map((hash) => [hash.fullHashHex, hash]));
    let found = '';

    for (const match of Array.isArray(data?.matches) ? data.matches : []) {
      const hex = hashHex(match?.threat?.hash);
      if (!hex || !byHash.has(hex)) continue;
      const label = THREAT_LABELS[match.threatType] || 'a threat';
      found = `Google Safe Browsing: ${label}`;
      const until = now + durationMs(match.cacheDuration, POSITIVE_TTL_MS);
      positive.set(hex, { label: found, until });
    }

    // The minimum wait applies to every answer, including a positive one.
    backoffUntil = Math.max(backoffUntil, now + durationMs(data?.minimumWaitDuration, 0));

    if (found) {
      trimCache(positive);
      return found;
    }

    rememberNegative(canonical, now + durationMs(data?.negativeCacheDuration, NEGATIVE_TTL_MS));
    return '';
  } catch (error) {
    warn(error?.message ?? String(error));
    return '';
  }
}

module.exports = {
  CACHE_FILE,
  ENDPOINT,
  KEY_ENV,
  LIST_ENDPOINT,
  REFRESH_MS,
  canonicalUrl,
  hashExpressions,
  hashPrefix,
  isPublicHost,
  lookupUrl,
  resetSafeBrowsing,
  safeBrowsingConfigured,
  safeBrowsingPrefixCount,
  setSafeBrowsingPrefixes,
  warmSafeBrowsingPrefixes,
};
