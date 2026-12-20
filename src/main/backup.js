'use strict';

/**
 * One file that carries a Flint setup to another machine.
 *
 * A bookmarks.html only carries links; a new Flint also needs the folders and
 * the settings the person chose (theme, toolbar, start page, search engine).
 * This file is plain JSON so it is readable, needs no tool, and every value in
 * it goes through the same validation as a hand-edited profile: a backup from
 * somewhere else cannot add an unopenable address or an unknown setting.
 *
 * Nothing here touches the disk: the store's records go in, text comes out, and
 * text goes in, records come out.
 */

const { isWebUrl } = require('./policy');
const { cleanTitle, TITLE_LIMIT } = require('./bookmarks');
const { normalizeSettings } = require('./settings');
const { FOLDER_NAME_LIMIT, MAX_BOOKMARKS, MAX_FOLDERS, cleanFolderName } = require('./store');

const BACKUP_FORMAT = 'flint-backup';
const BACKUP_VERSION = 1;
/** A backup is text and links; anything larger than this is not one. */
const BACKUP_FILE_LIMIT = 8 * 1024 * 1024;

function cleanFolderLabel(value) {
  return cleanFolderName(value).slice(0, FOLDER_NAME_LIMIT);
}

/**
 * The whole setup as one JSON document.
 *
 * Folders are stored by name, not by id, because a new profile makes its own
 * ids; the name is what ties a restored bookmark back to its group.
 */
function backupJson({ folders = [], bookmarks = [], settings = {}, now = new Date() } = {}) {
  const folderName = new Map();
  const folderNames = [];
  for (const folder of folders) {
    const name = cleanFolderLabel(folder?.name);
    if (!name || folderName.has(folder?.id)) continue;
    folderName.set(folder?.id, name);
    if (!folderNames.some((entry) => entry.toLowerCase() === name.toLowerCase())) {
      folderNames.push(name);
    }
  }

  const links = [];
  const seen = new Set();
  for (const bookmark of bookmarks) {
    const url = typeof bookmark?.url === 'string' ? bookmark.url : '';
    if (!isWebUrl(url) || seen.has(url)) continue;
    seen.add(url);
    links.push({
      url,
      title: String(bookmark.title ?? '').slice(0, TITLE_LIMIT) || url,
      folder: folderName.get(bookmark.folderId) ?? '',
    });
    if (links.length >= MAX_BOOKMARKS) break;
  }

  const document = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date(now).toISOString(),
    folders: folderNames.map((name) => ({ name })),
    bookmarks: links,
    settings: normalizeSettings(settings),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Read a backup document back into records the store can apply.
 *
 * Anything malformed throws, so the page can say the file was not a backup
 * rather than silently restoring half of it. A missing or unknown version is
 * refused too: a future file is not safe to guess at.
 */
function parseBackup(text) {
  let raw;
  try {
    raw = JSON.parse(String(text ?? ''));
  } catch {
    throw new Error('not a Flint backup');
  }
  if (!raw || typeof raw !== 'object' || raw.format !== BACKUP_FORMAT) {
    throw new Error('not a Flint backup');
  }
  if (raw.version !== BACKUP_VERSION) {
    throw new Error('unsupported backup version');
  }

  const folders = [];
  const folderKeys = new Set();
  const addFolder = (value) => {
    const name = cleanFolderLabel(value);
    if (!name) return;
    const key = name.toLowerCase();
    if (folderKeys.has(key) || folders.length >= MAX_FOLDERS) return;
    folderKeys.add(key);
    folders.push({ name });
  };
  for (const folder of Array.isArray(raw.folders) ? raw.folders : []) {
    addFolder(typeof folder === 'string' ? folder : folder?.name);
  }

  const bookmarks = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.bookmarks) ? raw.bookmarks : []) {
    if (!entry || typeof entry !== 'object') continue;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!isWebUrl(url) || seen.has(url)) continue;
    const folder = cleanFolderLabel(entry.folder);
    if (folder) addFolder(folder);
    seen.add(url);
    bookmarks.push({
      url,
      title: cleanTitle(entry.title) || url,
      folder,
    });
    if (bookmarks.length >= MAX_BOOKMARKS) break;
  }

  const settings =
    raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
      ? normalizeSettings(raw.settings)
      : null;

  return { folders, bookmarks, settings };
}

module.exports = {
  BACKUP_FILE_LIMIT,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  backupJson,
  parseBackup,
};
