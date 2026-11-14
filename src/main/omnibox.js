'use strict';

/**
 * Address-bar suggestions, built only from what is already on this machine:
 * history and bookmarks.
 *
 * The ranking is a pure function so it can be tested without a browser: history
 * is already stored newest-first, so \"most recent\" is the order it arrives in,
 * and a bookmark outranks a plain visit at the same match quality because the
 * user said it mattered.
 */

const { CONTENT_SCHEMES } = require('./policy');

const MAX_SUGGESTIONS = 6;
/** Only the newest history entries are scored; older ones never win anyway. */
const MAX_HISTORY = 600;

/**
 * Typed text without ceremony: lower case, no scheme, no `www.`, no trailing
 * slash. `https://Example.com/` and `example.com` have to match the same page.
 */
function normalizeQuery(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
}

/**
 * One parse per stored page: its host, the compact address a person reads, and
 * whether it is a page a suggestion may offer at all.
 */
function describeEntry(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  if (!CONTENT_SCHEMES.has(url.protocol)) return null;
  if (url.username || url.password) return null;
  const rest = url.pathname === '/' ? '' : url.pathname;
  return {
    host: url.hostname.toLowerCase(),
    shown: normalizeQuery(url.host + rest + url.search + (url.hash || '')),
  };
}

/** How well one stored page answers what was typed; 0 means it does not. */
function scoreEntry(entry, needle) {
  const described = describeEntry(entry.url);
  if (!described) return 0;
  return scoreDescribed(entry, needle, described);
}

function scoreDescribed(entry, needle, { host, shown }) {
  const title = String(entry.title ?? '').toLowerCase();

  let score = 0;
  if (host === needle) score = 120;
  else if (shown.startsWith(needle)) score = 100;
  else if (host.startsWith(needle)) score = 90;
  // A word inside the hostname: typing \"mail\" should find mail.example.com.
  else if (host.split('.').some((label) => label.startsWith(needle))) score = 70;
  else if (title.startsWith(needle)) score = 60;
  else if (shown.includes(needle)) score = 40;
  else if (title.includes(needle)) score = 25;
  if (score === 0) return 0;

  // Frequency and kind only break ties; a poor match never beats a good one.
  return score + Math.min(6, Number(entry.visits) || 0);
}

/**
 * The short list for one typing session.
 *
 * `query` is whatever is in the address bar, `history` is newest-first and
 * `bookmarks` is in the order the page shows them. Returns
 * `{ url, title, host, kind }` entries, best first, deduplicated by URL.
 */
function buildSuggestions(query, { history = [], bookmarks = [], limit = MAX_SUGGESTIONS } = {}) {
  const needle = normalizeQuery(query);
  if (needle.length === 0) return [];

  const best = new Map();
  const consider = (entry, kind) => {
    if (!entry) return;
    const described = describeEntry(entry.url);
    if (!described) return;
    const score = scoreDescribed(entry, needle, described);
    if (score === 0) return;

    // A bookmark and a visit of the same page are one suggestion: it is the same
    // place, and showing it twice would push a different result off the list.
    const bookmarkBonus = kind === 'bookmark' ? 12 : 0;
    const total = score + bookmarkBonus;
    const existing = best.get(entry.url);
    if (existing && existing.score >= total) return;

    best.set(entry.url, {
      url: entry.url,
      title: String(entry.title ?? '') || described.host,
      host: described.host,
      kind,
      score: total,
    });
  };

  for (const bookmark of bookmarks) consider(bookmark, 'bookmark');
  for (const visit of history.slice(0, MAX_HISTORY)) consider(visit, 'history');

  return [...best.values()]
    .sort((a, b) => b.score - a.score || a.url.localeCompare(b.url))
    .slice(0, Math.max(1, limit))
    .map(({ url, title, host, kind }) => ({ url, title, host, kind }));
}

module.exports = { MAX_SUGGESTIONS, buildSuggestions, normalizeQuery, scoreEntry };
