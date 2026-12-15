'use strict';

/**
 * URL reputation, Safe Browsing style.
 *
 * The phishing list answers "is this host known bad". It cannot say anything
 * about one path on an otherwise ordinary host, which is exactly how a
 * credential-harvesting page is usually served. This module keeps the other
 * list: full URLs of pages currently distributing malware, matched by host and
 * path.
 *
 * The feed is frozen. abuse.ch retired every keyless URLhaus download on
 * 2026-10-21, so `LIST_URL` answers 410 and there is no fetch to make. A
 * distribution cannot ship the Auth-Key the replacement feeds require, and the
 * keyless lists that remain are host-level or licence-restricted. So this
 * module now reads only a list that was cached by an older build or supplied
 * directly; a fresh profile matches nothing here. `PRIVACY.md` and the README
 * *Honest limits* carry that boundary.
 */

const fs = require('node:fs');
const path = require('node:path');

const brand = require('./brand');

// Dead since 2026-10-21 (HTTP 410): every keyless URLhaus download was retired.
const LIST_URL = 'https://urlhaus.abuse.ch/downloads/text_recent/';
const CACHE_FILE = `${brand.slug}-unsafe-urls.txt`;
const MAX_URLS = 50_000;

/** @type {Set<string>} host + path, lowercased host, no query or fragment */
let keys = new Set();
let loading = null;
/** A caller supplied a list directly. */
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
    return fs.readFileSync(cachePath(directory), 'utf8');
  } catch {
    return null;
  }
}

/**
 * Load a cached list if one exists. No network request is made: the feed is
 * known to be retired, so trying it only logs an error and sends an unneeded
 * request at every launch.
 */
function warmUnsafeUrlList(directory) {
  if (loading) return loading;

  const cached = !injected && directory ? readCache(directory) : null;
  if (cached) keys = parseUrlList(cached);

  loading = Promise.resolve({ urls: keys.size, fetched: false });
  return loading;
}

/** Supply a list directly — the way to ship one offline. */
function setUnsafeUrlList(text) {
  injected = true;
  keys = parseUrlList(text);
  return keys.size;
}

/** Drop every loaded list. Production warms once; this is for a cold restart. */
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
