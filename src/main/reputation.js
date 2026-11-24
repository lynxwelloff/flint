'use strict';

/**
 * URL reputation, Safe Browsing style.
 *
 * The phishing list answers "is this host known bad". It cannot say anything
 * about one path on an otherwise ordinary host, which is exactly how a
 * credential-harvesting page is usually served. This module keeps the other
 * list: full URLs of pages currently distributing malware, fetched from
 * URLhaus, cached on disk, and matched by host and path.
 *
 * It is deliberately local after the weekly refresh: a page load never waits
 * for a network lookup, and no address the user types is sent to the list
 * provider. With no list the browser behaves as before rather than pretending
 * to have checked anything.
 *
 * The feed is currently frozen. abuse.ch retired every keyless URLhaus download
 * on 2026-10-21, so LIST_URL answers 410 and only a cache or an injected list
 * reaches `keys`; the fetch is kept so a keyless feed can be used again. A
 * distribution cannot ship the Auth-Key the replacements require, and the
 * keyless lists that remain are host-level or licence-restricted, so the
 * documents say the path-level list is frozen rather than claiming coverage
 * that no longer exists. `PRIVACY.md` and the README *Honest limits* carry that
 * boundary; if a keyless feed returns, point LIST_URL at it and drop the note.
 */

const fs = require('node:fs');
const path = require('node:path');

const brand = require('./brand');
const { browserFetch } = require('./http');

// Dead since 2026-10-21 (HTTP 410): every keyless URLhaus download was retired.
// Kept so a restored feed needs only a URL change; see the module comment.
const LIST_URL = 'https://urlhaus.abuse.ch/downloads/text_recent/';
const CACHE_FILE = `${brand.slug}-unsafe-urls.txt`;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_URLS = 50_000;

/** @type {Set<string>} host + path, lowercased host, no query or fragment */
let keys = new Set();
let loading = null;
/** A caller supplied a list; a background refresh must not replace it. */
let injected = false;

const URL_PATTERN = /^https?:\/\//i;

/**
 * A stable key for a page: host and path only. Query strings change between
 * victims of the same campaign, and a match that ignored them catches the next
 * page from the same kit.
 */
function urlKey(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  const pathname = url.pathname || '/';
  return `${url.host.toLowerCase()}${pathname}`;
}

/** Parse a URLhaus text list into keys. Comments and non-web URLs are ignored. */
function parseUrlList(text) {
  const parsed = new Set();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith('#') || !URL_PATTERN.test(value)) continue;
    const key = urlKey(value);
    if (!key) continue;
    parsed.add(key);
    if (parsed.size >= MAX_URLS) break;
  }
  return parsed;
}

/** The key this URL matched, or '' when it is not on the list. */
function unsafeUrlFor(url) {
  if (keys.size === 0) return '';
  const key = urlKey(url);
  return key && keys.has(key) ? key : '';
}

function reputationSize() {
  return keys.size;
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
    console.warn(`[${brand.slug}] could not cache the URL reputation list:`, error.message);
  }
}

/**
 * Read the cached list, then refresh in the background when it is older than a
 * week. Never awaited by a window: a stale list is better than a slow start.
 */
function warmUnsafeUrlList(directory, { url = LIST_URL, fetchImpl = browserFetch } = {}) {
  if (loading) return loading;

  const cached = directory ? readCache(directory) : null;
  if (cached) keys = parseUrlList(cached.text);

  const stale = !cached || Date.now() - (cached.mtimeMs || 0) > REFRESH_MS;
  if (!stale || injected) {
    loading = Promise.resolve({ urls: keys.size, fetched: false });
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
      const parsed = parseUrlList(text);
      if (parsed.size === 0) throw new Error('the list was empty');
      if (injected) return { urls: keys.size, fetched: false };

      keys = parsed;
      if (directory) writeCache(directory, text);
      return { urls: keys.size, fetched: true };
    } catch (error) {
      console.warn(`[${brand.slug}] URL reputation list unavailable: ${error.message}`);
      return { urls: keys.size, fetched: false };
    }
  })();

  return loading;
}

/** Supply a list directly — a test seam and the way to ship one offline. */
function setUnsafeUrlList(text) {
  injected = true;
  keys = parseUrlList(text);
  return keys.size;
}

/** Drop every loaded list. Tests need a cold module; production warms once. */
function resetUnsafeUrlList() {
  keys = new Set();
  loading = null;
  injected = false;
}

module.exports = {
  CACHE_FILE,
  LIST_URL,
  MAX_URLS,
  parseUrlList,
  reputationSize,
  resetUnsafeUrlList,
  setUnsafeUrlList,
  unsafeUrlFor,
  urlKey,
  warmUnsafeUrlList,
};
