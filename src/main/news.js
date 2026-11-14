'use strict';

/**
 * A very small RSS/Atom reader for the start page's optional headline widget.
 *
 * Feeds are fetched in the main process only when the widget is switched on;
 * the internal page's CSP still forbids network access. Parsing is deliberately
 * narrow: titles and links, no embedded HTML, no images, no scripts. Anything
 * that does not fit is dropped rather than passed through to the page.
 */

const { isWebUrl } = require('./policy');

const MAX_FEED_BYTES = 512 * 1024;
const MAX_STORIES = 8;
const CACHE_MS = 10 * 60 * 1000;

/** The picker's small, stable set of feeds; the URL field still takes any feed. */
const NEWS_FEEDS = [
  { id: 'bbc-world', label: 'BBC World', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  { id: 'npr', label: 'NPR News', url: 'https://feeds.npr.org/1001/rss.xml' },
  { id: 'guardian-world', label: 'Guardian World', url: 'https://www.theguardian.com/world/rss' },
  { id: 'al-jazeera', label: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml' },
];

/**
 * A numeric entity as a character, or nothing when it names something that is
 * not one. A feed containing `&#x110000;` is malformed, but it must not make the
 * whole widget unreadable: `String.fromCodePoint` would throw.
 */
function safeCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
  // Surrogates are not characters on their own; `&#xD800;` is malformed.
  if (code >= 0xd800 && code <= 0xdfff) return '';
  return String.fromCodePoint(code);
}

/** Decode the handful of entities a feed title can contain, then strip markup. */
function cleanText(value) {
  return String(value ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, number) => safeCodePoint(Number(number)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    // Entities can hide a tag (`&lt;em&gt;`); strip once more after decoding.
    .replace(/<[^>]+>/g, ' ')
    // Control characters are not text and have no place on the page. Tabs and
    // line breaks are controls too, and the whitespace collapse below turns
    // them into the same single space.
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstTag(block, name) {
  const match = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
  return match ? cleanText(match[1]) : '';
}

/** The attributes of one tag, lower-cased, without caring about their order. */
function attributes(text) {
  const found = {};
  for (const match of String(text).matchAll(/([a-zA-Z_:][-\w:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    found[match[1].toLowerCase()] = match[3] ?? match[4] ?? '';
  }
  return found;
}

/**
 * The story's address from an Atom entry. `rel` decides which link is the
 * story, so a `rel="self"` feed link listed before (or after) the alternate
 * must not be mistaken for it, and attribute order must not matter.
 */
function atomLink(block) {
  const links = [...String(block).matchAll(/<link\b([^>]*)>/gi)]
    .map((match) => attributes(match[1]))
    .filter((link) => link.href);
  const alternate = links.find((link) => !link.rel || link.rel.toLowerCase() === 'alternate');
  if (alternate) return alternate.href;
  const other = links.find(
    (link) => !['self', 'enclosure', 'replies', 'edit', 'hub', 'license'].includes(link.rel.toLowerCase()),
  );
  return (other ?? links[0])?.href ?? '';
}

/**
 * An address from the feed, kept only if it leads somewhere a tab may go.
 * Atom allows a link relative to the feed, so one is resolved against it.
 */
function resolveLink(value, baseUrl) {
  const link = String(value ?? '').trim();
  if (!link) return '';
  if (isWebUrl(link)) return link;
  if (!baseUrl) return '';
  try {
    const resolved = new URL(link, baseUrl).toString();
    return isWebUrl(resolved) ? resolved : '';
  } catch {
    return '';
  }
}

/** Parse RSS <item> and Atom <entry> blocks into a title and safe links. */
function parseFeed(xml, baseUrl = '') {
  const source = String(xml ?? '');
  const channelTitle = source.match(/<channel\b[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const feedTitle =
    cleanText(channelTitle?.[1] ?? '') ||
    cleanText(source.match(/<feed\b[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '') ||
    'Top stories';

  const blocks = [
    ...source.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi),
    ...source.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi),
  ];
  const items = [];
  const seen = new Set();

  for (const match of blocks) {
    const block = match[1];
    const title = firstTag(block, 'title').slice(0, 180);
    const rawLink = cleanText(atomLink(block) || firstTag(block, 'link')).slice(0, 500);
    const link = resolveLink(rawLink, baseUrl);
    if (!title || !link || seen.has(link)) continue;
    seen.add(link);
    items.push({ title, url: link });
    if (items.length >= MAX_STORIES) break;
  }

  return { title: feedTitle.slice(0, 80), items };
}

const cache = new Map();

/** Read a response body without letting it grow past the feed cap. */
async function readBounded(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('That feed is too large');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await Promise.resolve(reader.cancel()).catch(() => {});
      throw new Error('That feed is too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetch and cache one feed. A failure is not cached for as long as a success,
 * so a brief outage does not leave the widget empty for ten minutes.
 */
async function fetchNews(
  url,
  { fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 7000, fresh = false } = {},
) {
  const target = String(url ?? '').trim();
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error('That news feed is not a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('News feeds must be HTTPS URLs');
  }

  const hit = cache.get(target);
  if (!fresh && hit) {
    if (hit.ok && now - hit.at < CACHE_MS) return hit.value;
    // A remembered failure is rethrown, not returned as an empty feed: the start
    // page says the feed could not be loaded instead of claiming it had nothing.
    if (!hit.ok && now - hit.at < CACHE_MS / 5) throw new Error(hit.message);
  }
  if (typeof fetchImpl !== 'function') throw new Error('No network client available');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(target, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
      // A feed is not the start page: no cookies, and no referrer telling the
      // feed host which page is open in the browser.
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response.ok) throw new Error(`News feed returned ${response.status}`);
    const finalUrl = new URL(response.url || target);
    if (finalUrl.protocol !== 'https:') throw new Error('News feed redirected away from HTTPS');
    if (finalUrl.username || finalUrl.password) {
      throw new Error('News feed redirected with credentials');
    }
    const text = await readBounded(response, MAX_FEED_BYTES);
    const feed = parseFeed(text, finalUrl.toString());
    if (!feed.items.length) throw new Error('No stories were found in that feed');
    cache.set(target, { at: now, ok: true, value: feed });
    return feed;
  } catch (error) {
    cache.set(target, {
      at: now,
      ok: false,
      message: String(error?.message ?? 'That news feed could not be loaded'),
    });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { MAX_FEED_BYTES, MAX_STORIES, NEWS_FEEDS, fetchNews, parseFeed };
