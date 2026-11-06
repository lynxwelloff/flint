'use strict';

/**
 * Phishing and malware hosts.
 *
 * The tracker engine stops third-party requests, but it says nothing about the
 * page you *asked* for: `apple-id-verify.example` serving a login form is a
 * top-level navigation, and no tracker list has heard of it. This module keeps
 * that other list — a hosts list of sites that distribute malware or collect
 * credentials — and answers one question: is this host on it?
 *
 * The list is fetched once from a maintained source, cached on disk and reused
 * for a week. Nothing is fetched at startup, so the browser never waits for it;
 * with no network it simply stays empty and the browser behaves as before rather
 * than pretending to be protected.
 */

const fs = require('node:fs');
const path = require('node:path');

const brand = require('./brand');
const { hostFromUrl } = require('./policy');

const LIST_URL = 'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts';
const CACHE_FILE = `${brand.slug}-phishing-hosts.txt`;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_HOSTS = 400_000;
/** Names every hosts file carries and that are never a site to block. */
const NOT_BLOCKABLE = new Set([
  'localhost',
  'localhost.localdomain',
  'local',
  'broadcasthost',
  'ip6-localhost',
  'ip6-loopback',
  '0.0.0.0',
]);

let hosts = new Set();
let loadedAt = 0;
let loading = null;
/** A test or caller supplied a list; a background refresh must not replace it. */
let injected = false;

function normalizeHost(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\.+/, '');
}

function isPlausibleHost(host) {
  if (!host || host.length > 253) return false;
  if (NOT_BLOCKABLE.has(host)) return false;
  if (!host.includes('.')) return false;
  // `0.0.0.0` and friends are addresses, not names.
  return /^[a-z0-9.*_-]+$/.test(host) && /[a-z]/.test(host);
}

/**
 * Parse a hosts file, an adblock-style `||host^` list, or one domain per line.
 *
 * Being generous about the format is deliberate: the list a user pastes in is
 * almost never in exactly the format we would have chosen, and refusing it would
 * leave them unprotected for a spelling difference.
 */
function parseHostList(text) {
  const found = new Set();
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!') || line.startsWith('//')) continue;

    let host = '';
    if (line.includes('||')) {
      const match = /\|\|([a-z0-9.*_-]+)\^?/i.exec(line);
      host = match ? match[1] : '';
    } else {
      const fields = line.split(/\s+/);
      // A hosts line is `address name [alias...]`; a bare list is one name.
      host = fields.length > 1 ? fields[1] : fields[0];
    }

    host = normalizeHost(host).replace(/^\*\./, '');
    if (!isPlausibleHost(host)) continue;
    found.add(host);
    if (found.size >= MAX_HOSTS) break;
  }
  return found;
}

/**
 * The entry that flags this host, if any. A list entry also covers its
 * subdomains (`evil.example` blocks `login.evil.example`) — that is how a
 * phishing campaign reuses a domain it has already burned.
 */
function matchHost(host, list = hosts) {
  let current = normalizeHost(host);
  if (!current) return '';
  while (current && current.includes('.')) {
    if (list.has(current)) return current;
    current = current.slice(current.indexOf('.') + 1);
  }
  // A bare `com` or `co.uk` entry would block the whole internet, so the loop
  // stops before the last label; a name with no dot cannot match at all.
  return '';
}

/** Is this URL on the list? Returns the matched entry, or '' when it is not. */
function phishingEntryFor(url) {
  if (hosts.size === 0) return '';
  return matchHost(hostFromUrl(url));
}

/** How many hosts are being checked, for the settings page and tests. */
function phishingSize() {
  return hosts.size;
}

function cachePath(directory) {
  return path.join(directory, CACHE_FILE);
}

function readCache(directory) {
  try {
    const stat = fs.statSync(cachePath(directory));
    return { text: fs.readFileSync(cachePath(directory), 'utf8'), mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

function writeCache(directory, text) {
  try {
    const target = cachePath(directory);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.tmp`;
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, target);
  } catch (error) {
    console.warn(`[${brand.slug}] could not cache the phishing list:`, error.message);
  }
}

/**
 * Read the cached list, then refresh it in the background when it is older than
 * a week. Never awaited by a window: a stale list is better than a slow start.
 */
function warmPhishingList(directory, { url = LIST_URL, fetchImpl = fetch } = {}) {
  if (loading) return loading;

  const cached = directory ? readCache(directory) : null;
  if (cached) {
    hosts = parseHostList(cached.text);
    loadedAt = cached.mtimeMs;
  }

  const stale = !cached || Date.now() - (cached.mtimeMs || 0) > REFRESH_MS;
  if (!stale || injected) {
    loading = Promise.resolve({ hosts: hosts.size, fetched: false });
    return loading;
  }

  loading = (async () => {
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: 'text/plain' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const parsed = parseHostList(text);
      // An empty or truncated answer is worse than the cached list.
      if (parsed.size === 0) throw new Error('the list was empty');
      if (injected) return { hosts: hosts.size, fetched: false };

      hosts = parsed;
      loadedAt = Date.now();
      if (directory) writeCache(directory, text);
      return { hosts: hosts.size, fetched: true };
    } catch (error) {
      // Offline, blocked, or the source moved: keep whatever was cached.
      console.warn(`[${brand.slug}] phishing list unavailable: ${error.message}`);
      return { hosts: hosts.size, fetched: false };
    }
  })();

  return loading;
}

/**
 * Supply the list directly — a test seam, and the way a caller that already has
 * a list (packaged build, offline mirror) avoids the download.
 */
function setPhishingList(text) {
  injected = true;
  hosts = parseHostList(text);
  loadedAt = Date.now();
  return hosts.size;
}

/** Drop every loaded list. Tests need a cold module; production warms once. */
function resetPhishingList() {
  hosts = new Set();
  loadedAt = 0;
  loading = null;
  injected = false;
}

module.exports = {
  LIST_URL,
  cachePath,
  isPlausibleHost,
  matchHost,
  normalizeHost,
  parseHostList,
  phishingEntryFor,
  phishingSize,
  resetPhishingList,
  setPhishingList,
  warmPhishingList,
};
