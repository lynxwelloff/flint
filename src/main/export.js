'use strict';

/**
 * Writing this browser's own data back out.
 *
 * Import without export is a one-way door: a browser that will take your
 * bookmarks and history but never give them back is asking for trust it has not
 * earned. Both writers use formats other software already reads — the Netscape
 * bookmarks file every browser imports, and plain CSV — so the way out needs no
 * special tool and no second copy of this browser.
 *
 * Nothing here touches the disk: the store's records go in, text comes out.
 */

/** HTML text: the characters an export has to escape to stay readable. */
function escapeText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** The same, for a value inside quotes. */
function escapeAttribute(value) {
  return escapeText(value).replace(/"/g, '&quot;');
}

/** Seconds since the epoch, the unit the Netscape format stores dates in. */
function seconds(now) {
  const value = new Date(now).getTime();
  return Number.isFinite(value) ? Math.max(0, Math.floor(value / 1000)) : 0;
}

/**
 * The kept bookmarks as a `bookmarks.html` file.
 *
 * Folders are written as folders rather than flattened: that is the format's own
 * structure, and another browser reading the file will show the same groups. An
 * empty folder is still written, because a folder the user made is not the same
 * as one that is missing.
 *
 * A bookmark naming a folder that is no longer in the profile is written with
 * the ungrouped pages, which is where the page lists it too.
 */
function bookmarksHtml({ folders = [], bookmarks = [], now = new Date() } = {}) {
  const stamp = seconds(now);
  const byFolder = new Map(folders.map((folder) => [folder.id, []]));
  const loose = [];

  for (const bookmark of bookmarks) {
    if (!bookmark || typeof bookmark.url !== 'string' || !bookmark.url) continue;
    const list = byFolder.get(bookmark.folderId);
    (list ?? loose).push(bookmark);
  }

  const line = (bookmark) =>
    `        <DT><A HREF="${escapeAttribute(bookmark.url)}" ADD_DATE="${stamp}">${escapeText(
      bookmark.title || bookmark.url,
    )}</A>`;

  const blocks = [];
  for (const folder of folders) {
    const list = byFolder.get(folder.id) ?? [];
    blocks.push(
      [
        `    <DT><H3 ADD_DATE="${stamp}" LAST_MODIFIED="${stamp}">${escapeText(folder.name)}</H3>`,
        '    <DL><p>',
        ...list.map(line),
        '    </DL><p>',
      ].join('\n'),
    );
  }
  blocks.push(...loose.map(line));

  return [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. It will be read and overwritten. DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
    ...blocks,
    '</DL><p>',
    '',
  ].join('\n');
}

/**
 * Neutralise a value a spreadsheet would run as a formula.
 *
 * A page title is data, but Excel and LibreOffice treat a cell beginning with
 * `=`, `+`, `-`, `@`, a tab or a carriage return as a formula, so a title like
 * `=HYPERLINK(...)` (or the older DDE form) executes when the exported history
 * is opened. Quoting does not help: the quotes are only CSV delimiters. The
 * apostrophe is the spreadsheet convention for "this is text", and every
 * major one hides it from the cell's display.
 */
function formulaSafe(text) {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** One CSV field, quoted only when it has to be (RFC 4180). */
function csvField(value) {
  const text = formulaSafe(String(value ?? ''));
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Every history entry as CSV, one row per page.
 *
 * The header names the columns, so the file is readable in a spreadsheet as it
 * is; a title with a comma, a quote or a newline is quoted rather than broken.
 */
function historyCsv(entries = []) {
  const lines = ['url,title,last_visit,visits'];
  for (const entry of entries) {
    if (!entry || typeof entry.url !== 'string' || !entry.url) continue;
    const visitedAt = new Date(Number(entry.visitedAt) || 0).toISOString();
    const visits = Number(entry.visits) > 0 ? Math.round(Number(entry.visits)) : 1;
    lines.push([entry.url, entry.title ?? '', visitedAt, visits].map(csvField).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = {
  bookmarksHtml,
  csvField,
  escapeAttribute,
  escapeText,
  historyCsv,
};
