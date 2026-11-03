'use strict';

/**
 * Bookmarks exported by another browser.
 *
 * Every mainstream browser writes the same file: the Netscape bookmark format,
 * a nested `<DL>` of `<DT><A HREF="…">Title</A>`. Chrome, Firefox, Edge, Opera
 * and Safari all produce it from their bookmark manager, which makes it the one
 * import format worth supporting — it needs no per-browser parser, no database
 * driver and no dependency.
 *
 * Nothing here touches the disk or the store: a file's text goes in, links come
 * out. That is what makes the rules below testable without a browser, and it
 * keeps the file of somebody else's data away from everything that decides what
 * a tab may load.
 */

const { isWebUrl } = require('./policy');

/** The store keeps 2000 bookmarks; a file is not allowed to ask for more. */
const MAX_IMPORTED = 2000;
const TITLE_LIMIT = 300;

/** The named entities an exported title actually contains, and no more. */
const NAMED_ENTITIES = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

/** A numeric entity, or null when it names something that is not a character. */
function fromCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return null;
  // Surrogates are not characters on their own; `&#xD800;` is malformed.
  if (code >= 0xd800 && code <= 0xdfff) return null;
  return String.fromCodePoint(code);
}

/**
 * `&amp;` and `&#233;` back into text.
 *
 * The export is HTML, so an address containing `&` arrives as `&amp;` and a
 * title in French arrives with entities in it. Unknown names are left as they
 * came rather than guessed at.
 */
function decodeEntities(text) {
  return String(text ?? '').replace(
    /&(#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
    (match, name) => {
      if (name[0] === '#') {
        const hex = name[1] === 'x' || name[1] === 'X';
        const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        return fromCodePoint(code) ?? match;
      }
      return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    },
  );
}

/** A title as plain text: tags dropped, entities decoded, whitespace collapsed. */
function cleanTitle(value) {
  const text = decodeEntities(String(value ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, TITLE_LIMIT);
}

// One link, with the address in any of the three quoting styles an exporter may
// have used, and the title up to its closing tag. `s` in the title half keeps a
// newline inside it from ending the match.
const LINK = /<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;

/**
 * The web pages in an exported bookmarks file, in the order the file lists them.
 *
 * Folders are flattened: the file nests them, the store has one list, and a
 * bookmark nobody can find in a folder is worse than one that is simply there.
 * An address that is not http(s) is dropped — browsers export `javascript:`
 * bookmarklets and Firefox exports `place:` queries for smart folders, neither
 * of which is a page a tab may load. Duplicates are dropped too, so the same
 * page saved in two folders arrives once.
 */
function parseBookmarksHtml(html) {
  const entries = [];
  const seen = new Set();

  for (const match of String(html ?? '').matchAll(LINK)) {
    const url = decodeEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!isWebUrl(url) || seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, title: cleanTitle(match[4]) });
    if (entries.length >= MAX_IMPORTED) break;
  }

  return entries;
}

module.exports = {
  MAX_IMPORTED,
  TITLE_LIMIT,
  cleanTitle,
  decodeEntities,
  parseBookmarksHtml,
};
