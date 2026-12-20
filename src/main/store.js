'use strict';

/**
 * Local browsing data: bookmarks, history and per-site exceptions.
 *
 * Plain JSON on disk, written atomically (temp file + rename) and debounced so a
 * burst of navigations does not turn into a burst of writes. Nothing here ever
 * leaves the machine.
 *
 * History is kept in its own files, and deliberately not in one rewrite. At its
 * 3000-entry cap the list is a few hundred kilobytes, and a visit used to rewrite
 * all of it. Now a visit appends one line to a journal (`…-visits.log`) and the
 * list itself (`…-history.json`, the snapshot) is written only when something is
 * removed, or once per launch to fold the journal back in. Nothing else in the
 * profile is touched on the browsing path.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canLoadInTab, hostFromUrl, isInternalUrl, isWebUrl } = require('./policy');
const { isSettingName, normalizeSettings } = require('./settings');

const MAX_HISTORY = 3000;
const MAX_BOOKMARKS = 2000;
const MAX_FOLDERS = 60;
const FOLDER_NAME_LIMIT = 24;
const MAX_SITES = 500;
const MAX_DOWNLOADS = 40;
const MAX_CLOSED_TABS = 25;
const MAX_TRAIL_ENTRIES = 30;
const MAX_SESSION_TABS = 30;
const MIN_WINDOW_WIDTH = 720;
const MIN_WINDOW_HEIGHT = 480;
const MAX_WINDOW_SPAN = 10000;
const MAX_WINDOW_OFFSET = 32767;

/**
 * Where history goes, derived from the data file so the two stay together: a
 * profile passed to the constructor as `/x/flint-data.json` writes
 * `/x/flint-data-history.json`. A test that points two stores at the same
 * directory therefore still gets two histories.
 */
function historyFileFor(file) {
  const { dir, name } = path.parse(file);
  return path.join(dir, `${name}-history.json`);
}

/**
 * The visit journal, derived the same way: `/x/flint-data.json` appends to
 * `/x/flint-data-visits.log`, one JSON visit per line, oldest first.
 */
function journalFileFor(file) {
  const { dir, name } = path.parse(file);
  return path.join(dir, `${name}-visits.log`);
}

/**
 * The tabs a window had open, as much as is worth keeping in a profile.
 *
 * Only addresses, titles and whether the tab was pinned: a page restored after a
 * restart is loaded fresh, so there is nothing else truthful to save. The
 * new-tab, error and blocked pages are about other addresses rather than pages
 * of their own, so they are dropped.
 */
function normalizeSession(session) {
  if (!session || typeof session !== 'object' || !Array.isArray(session.tabs)) return null;
  const seen = new Set();
  const tabs = [];

  for (const entry of session.tabs) {
    if (!entry || typeof entry.url !== 'string') continue;
    const url = entry.url;
    if (!isWebUrl(url) && !isInternalUrl(url)) continue;
    const internal = isInternalUrl(url)
      ? String(url).replace(/^[a-z]+:\/\//i, '').split(/[/?#]/, 1)[0].toLowerCase()
      : '';
    // Pages that are about another address, and the welcome page, which is not a
    // place to return to: a restored session opens pages, not a first run.
    if (['newtab', 'error', 'blocked', 'welcome'].includes(internal)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    tabs.push({
      url,
      title: typeof entry.title === 'string' ? entry.title.slice(0, 300) : '',
      // Only a real boolean pins: a hand-edited file must not pin one by
      // writing "yes".
      pinned: entry.pinned === true,
    });
    if (tabs.length >= MAX_SESSION_TABS) break;
  }

  if (tabs.length === 0) return null;
  const savedActive = Number.isInteger(session.active) ? session.active : 0;
  // The tab that was in front is remembered by address, because the pinned block
  // is put back first and that moves every index after it.
  const activeUrl =
    tabs[Math.max(0, Math.min(tabs.length - 1, savedActive))]?.url ?? '';
  const ordered = [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
  return {
    tabs: ordered,
    active: Math.max(0, ordered.findIndex((tab) => tab.url === activeUrl)),
    at: Number(session.at) || Date.now(),
  };
}

/**
 * The last window's place on the desktop, or null when it is not usable.
 *
 * A saved rectangle is only a hint: a monitor can be gone, a scale factor can
 * change, a hand-edited file can say anything. Sizes below the window minimum
 * are refused rather than clamped, because a file claiming a 40px window is
 * broken, not asking for a small one.
 */
function normalizeWindowBounds(bounds) {
  if (!bounds || typeof bounds !== 'object') return null;
  const round = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : null);
  const x = round(bounds.x);
  const y = round(bounds.y);
  const width = round(bounds.width);
  const height = round(bounds.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < MIN_WINDOW_WIDTH || height < MIN_WINDOW_HEIGHT) return null;
  if (Math.abs(x) > MAX_WINDOW_OFFSET || Math.abs(y) > MAX_WINDOW_OFFSET) return null;
  return {
    x,
    y,
    width: Math.min(width, MAX_WINDOW_SPAN),
    height: Math.min(height, MAX_WINDOW_SPAN),
    // A window that was left maximized opens maximized again; the rectangle is
    // still kept, so leaving that state gives back the size it had before.
    maximized: bounds.maximized === true,
  };
}

/**
 * The questions the first run asked, so they are asked once and not again.
 *
 * Kept beside the browsing data rather than as a setting: it records what the
 * profile has been told, not a preference anyone would want to find in Settings.
 */
function normalizeSetup(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return {
    defaultAsked: raw.defaultAsked === true,
    // Set when the first window has been shown the welcome page, so it is shown
    // once rather than every time the profile is empty.
    welcomed: raw.welcomed === true,
  };
}

/** A tab's back/forward trail, small enough to keep in the profile. */
function normalizeTrail(trail) {
  if (!trail || !Array.isArray(trail.entries)) return null;
  const all = trail.entries
    .filter((entry) => entry && typeof entry.url === 'string' && entry.url)
    .map((entry) => {
      const normalized = {
        url: entry.url,
        title: typeof entry.title === 'string' ? entry.title : '',
      };
      if (typeof entry.pageState === 'string' && entry.pageState) {
        normalized.pageState = entry.pageState;
      }
      return normalized;
    });
  if (all.length === 0) return null;

  // Only the most recent entries are worth keeping; the active index moves with
  // them so reopening still lands on the page that was open.
  const dropped = Math.max(0, all.length - MAX_TRAIL_ENTRIES);
  const entries = all.slice(dropped);
  const rawIndex = Number.isInteger(trail.index) ? trail.index : all.length - 1;
  return {
    entries,
    index: Math.max(0, Math.min(entries.length - 1, rawIndex - dropped)),
  };
}

/** Scroll offset and filled-in fields captured when a tab was closed. */
function normalizeViewState(state) {
  if (!state || typeof state !== 'object') return null;
  const fields = Array.isArray(state.fields)
    ? state.fields
        .filter(
          (field) =>
            Array.isArray(field) &&
            typeof field[0] === 'string' &&
            (typeof field[1] === 'string' || typeof field[1] === 'boolean'),
        )
        .slice(0, 40)
        .map(([key, value]) => [
          key.slice(0, 120),
          typeof value === 'string' ? value.slice(0, 300) : value,
        ])
    : [];
  return {
    scrollX: Math.max(0, Number(state.scrollX) || 0),
    scrollY: Math.max(0, Number(state.scrollY) || 0),
    fields,
  };
}

/** One recently closed tab, or null if it could not be reopened safely. */
function normalizeClosedTab(tab) {
  if (!tab || typeof tab !== 'object') return null;
  if (typeof tab.id !== 'string' || !tab.id) return null;
  if (typeof tab.url !== 'string') return null;
  // Only a tab the browser could open again is worth keeping: the loader's own
  // gate decides, so a `data:` or `file:` address is not a closed tab.
  if (!canLoadInTab(tab.url)) return null;
  return {
    id: tab.id,
    url: tab.url,
    title: typeof tab.title === 'string' ? tab.title : '',
    at: Number(tab.at) || Date.now(),
    index: Number.isInteger(tab.index) ? tab.index : 0,
    trail: normalizeTrail(tab.trail),
    state: normalizeViewState(tab.state),
  };
}

/**
 * A folder name as the UI draws it: one line, no control characters, bounded.
 * The same rule a hand-edited profile and a typed name both go through.
 */
function cleanFolderName(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, FOLDER_NAME_LIMIT);
}

/** One bookmark folder, or null when it has no name to show. */
function normalizeFolder(folder) {
  if (!folder || typeof folder !== 'object') return null;
  const name = cleanFolderName(folder.name);
  if (!name) return null;
  return {
    id:
      typeof folder.id === 'string' && folder.id
        ? folder.id.slice(0, 40)
        : `f-${crypto.randomUUID().slice(0, 8)}`,
    name,
    createdAt: Number(folder.createdAt) || Date.now(),
  };
}

/** A bookmark's name as the UI draws it: one line, bounded, never empty. */
function cleanBookmarkTitle(value, url) {
  return (
    String(value ?? '')
      .replace(/\p{Cc}/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300) || hostFromUrl(url)
  );
}

/** One bookmark, or null when the entry cannot be listed or opened safely. */
function normalizeBookmark(bookmark) {
  if (!bookmark || typeof bookmark !== 'object') return null;
  if (typeof bookmark.url !== 'string' || !isWebUrl(bookmark.url)) return null;
  return {
    // The list removes by id, so an entry without a usable one would be
    // impossible to delete from the UI.
    id:
      typeof bookmark.id === 'string' && bookmark.id
        ? bookmark.id.slice(0, 40)
        : crypto.randomUUID().slice(0, 8),
    url: bookmark.url,
    title:
      typeof bookmark.title === 'string'
        ? bookmark.title.slice(0, 300)
        : hostFromUrl(bookmark.url),
    // An empty folder is the ungrouped list; an id naming a folder that is no
    // longer in the profile is treated the same way, below.
    folderId: typeof bookmark.folderId === 'string' ? bookmark.folderId.slice(0, 40) : '',
    addedAt: Number(bookmark.addedAt) || Date.now(),
  };
}

/** One history entry, or null. Order is the order it will be shown in. */
function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.url !== 'string' || !isWebUrl(entry.url)) return null;
  const visits = Number(entry.visits);
  return {
    url: entry.url,
    title: typeof entry.title === 'string' ? entry.title.slice(0, 300) : '',
    visitedAt: Number(entry.visitedAt) || Date.now(),
    visits: Number.isFinite(visits) && visits > 0 ? Math.round(visits) : 1,
  };
}

/**
 * One site's exceptions, reduced to what the policy understands. A hand-edited
 * file, or one written by an older version, must not be able to leave a
 * permission or an allow-rule in a shape the rest of the browser trips over.
 */
function normalizeSiteEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  const permissions = {};
  const raw = entry.permissions && typeof entry.permissions === 'object' ? entry.permissions : {};
  for (const [name, state] of Object.entries(raw)) {
    if (state === 'allow') permissions[String(name)] = 'allow';
  }

  const allowHosts = Array.isArray(entry.allowHosts)
    ? [
        ...new Set(
          entry.allowHosts
            .filter((host) => typeof host === 'string' && host)
            .map((host) => host.toLowerCase()),
        ),
      ]
    : [];

  const zoom = Number(entry.zoom);
  const clean = { permissions, allowHosts };
  // Only the paused state is stored; blocking on is the absence of a flag, so
  // `true` from a hand-edited file means nothing to keep.
  if (entry.blocking === false) clean.blocking = false;
  if (Number.isFinite(zoom) && zoom > 0 && zoom !== 1) clean.zoom = zoom;
  return clean;
}

/** Every site with something granted, keyed by host, pruned and capped. */
function normalizeSites(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const sites = {};
  for (const [host, entry] of Object.entries(value)) {
    const key = String(host ?? '').toLowerCase();
    const clean = normalizeSiteEntry(entry);
    if (!key || !clean) continue;
    // Nothing granted and nothing zoomed: the store would not keep it either.
    const empty =
      Object.keys(clean.permissions).length === 0 &&
      clean.allowHosts.length === 0 &&
      clean.blocking !== false &&
      clean.zoom == null;
    if (empty) continue;
    sites[key] = clean;
    if (Object.keys(sites).length >= MAX_SITES) break;
  }
  return sites;
}

/** One saved download, with every field the panel reads and nothing private. */
function normalizeDownload(record) {
  if (!record || typeof record !== 'object') return null;
  if (typeof record.id !== 'string' || !record.id) return null;
  if (typeof record.name !== 'string' || !record.name) return null;
  return {
    id: record.id,
    name: record.name,
    host: typeof record.host === 'string' ? record.host : '',
    state: typeof record.state === 'string' ? record.state : 'done',
    reason: typeof record.reason === 'string' ? record.reason : '',
    received: Number(record.received) || 0,
    total: Number(record.total) || 0,
    savePath: typeof record.savePath === 'string' ? record.savePath : '',
    startedAt: Number(record.startedAt) || Date.now(),
  };
}

/**
 * Fold one visit into a newest-first list: a repeat visit moves its entry to the
 * front and counts, a new URL is added. Live visits and the journal replay both
 * go through here, so the two can never disagree about ordering or counts.
 */
function foldVisit(history, { url, title, at }) {
  const index = history.findIndex((entry) => entry.url === url);
  if (index !== -1) {
    const [entry] = history.splice(index, 1);
    entry.visits = (entry.visits ?? 1) + 1;
    entry.visitedAt = at;
    if (title) entry.title = title;
    history.unshift(entry);
  } else {
    history.unshift({ url, title: title ?? '', visitedAt: at, visits: 1 });
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
  }
  return history;
}

class Store {
  constructor(file, { log = console } = {}) {
    this.file = file;
    this.historyFile = historyFileFor(file);
    this.journalFile = journalFileFor(file);
    this.log = log;
    // Existing profiles from before these files were owner-only get fixed here;
    // failures (a missing file, an unusual filesystem) are ignored.
    for (const path_ of [this.file, this.historyFile, this.journalFile]) {
      try {
        fs.chmodSync(path_, 0o600);
      } catch {
        /* not created yet */
      }
    }
    this.timer = null;
    this.historyTimer = null;
    /** Visits recorded since the journal was last written, oldest first. */
    this.pendingVisits = [];
    /** Lines in the journal, so it can be bounded without reading it back. */
    this.journalLines = 0;
    /** True when the list itself changed, which a journal cannot express. */
    this.historyDirty = false;
    const { data, legacyHistory } = this.#read();
    this.data = data;
    this.history = this.#readHistory(legacyHistory);
  }

  /** Parse one profile file, or null when it is missing or unreadable. */
  #readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.log.warn?.(
          `[flint] unreadable ${path.basename(file)}, starting fresh: ${error.message}`,
        );
      }
      return null;
    }
  }

  #read() {
    const parsed = this.#readJson(this.file) ?? {};
    const folders = Array.isArray(parsed.folders)
      ? parsed.folders.map(normalizeFolder).filter(Boolean).slice(0, MAX_FOLDERS)
      : [];
    // A bookmark whose folder is gone (a hand-edited file, or a folder removed
    // while the write was interrupted) belongs to the ungrouped list rather than
    // to no list at all.
    const folderIds = new Set(folders.map((folder) => folder.id));
    const data = {
      version: 1,
      folders,
      bookmarks: Array.isArray(parsed.bookmarks)
        ? parsed.bookmarks
            .map(normalizeBookmark)
            .filter(Boolean)
            .slice(0, MAX_BOOKMARKS)
            .map((bookmark) =>
              folderIds.has(bookmark.folderId) ? bookmark : { ...bookmark, folderId: '' },
            )
        : [],
      sites: normalizeSites(parsed.sites),
      settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
      downloads: Array.isArray(parsed.downloads)
        ? parsed.downloads.map(normalizeDownload).filter(Boolean).slice(0, MAX_DOWNLOADS)
        : [],
      closedTabs: Array.isArray(parsed.closedTabs)
        ? parsed.closedTabs.map(normalizeClosedTab).filter(Boolean).slice(0, MAX_CLOSED_TABS)
        : [],
      session: normalizeSession(parsed.session),
      window: normalizeWindowBounds(parsed.window),
      setup: normalizeSetup(parsed.setup),
    };
    return {
      data,
      // A profile written before history had a file of its own still carries the
      // list inside the data file; the caller adopts it once.
      legacyHistory: Array.isArray(parsed.history) ? parsed.history : [],
    };
  }

  /**
   * The saved history, newest first: the snapshot plus whatever the journal holds
   * since it was written. A profile from before history had files of its own has
   * the list inside the data file; it is adopted and written out here, so the
   * move costs nobody their history and only has to happen once.
   */
  #readHistory(legacy) {
    const snapshot = this.#readJson(this.historyFile);
    const saved = Array.isArray(snapshot?.history) ? snapshot.history : legacy;
    const history = (Array.isArray(saved) ? saved : [])
      .map(normalizeHistoryEntry)
      .filter(Boolean)
      .slice(0, MAX_HISTORY);

    // Oldest first, so folding puts the most recent visit in front.
    const journal = this.#readJournal();
    for (const visit of journal.visits) foldVisit(history, visit);
    this.journalLines = journal.count;

    // One write per launch at most: a migrated list, or a journal that has been
    // folded back into a fresh snapshot and emptied.
    const migrated = !Array.isArray(snapshot?.history) && history.length > 0;
    if (migrated || journal.count > 0) this.#compactHistory(history);
    return history;
  }

  /**
   * Visits recorded since the snapshot was written, oldest first. A line cut
   * short by a crash is skipped: its visit is lost, the journal is not.
   */
  #readJournal() {
    let text;
    try {
      text = fs.readFileSync(this.journalFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.log.warn?.(`[flint] unreadable visit journal, ignoring it: ${error.message}`);
      }
      return { visits: [], count: 0 };
    }

    const lines = text.split('\n').filter((line) => line.trim() !== '');
    const visits = [];
    for (const line of lines) {
      let visit;
      try {
        visit = JSON.parse(line);
      } catch {
        continue; // a partial line from a crash
      }
      const at = Number(visit?.visitedAt);
      if (!visit || !isWebUrl(visit.url) || !Number.isFinite(at) || at <= 0) continue;
      visits.push({
        url: visit.url,
        title: typeof visit.title === 'string' ? visit.title.slice(0, 300) : '',
        at,
      });
    }
    return { visits, count: lines.length };
  }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#writeData();
    }, 250);
    this.timer.unref?.();
  }

  /** History changes on every visit, so it keeps a timer of its own. */
  scheduleHistorySave() {
    if (this.historyTimer) return;
    this.historyTimer = setTimeout(() => {
      this.historyTimer = null;
      this.#saveHistory();
    }, 250);
    this.historyTimer.unref?.();
  }

  /** Write both profile files. Called on quit, so nothing is left in a timer. */
  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.historyTimer) {
      clearTimeout(this.historyTimer);
      this.historyTimer = null;
    }
    this.#writeData();
    this.#saveHistory();
  }

  #writeData() {
    this.#write(this.file, this.data);
  }

  /** Record what changed about history: appended visits, or a rewritten list. */
  #saveHistory() {
    if (this.historyDirty) this.#compactHistory(this.history);
    else this.#appendVisits();
  }

  /** One line per visit. This is the write that a page view costs. */
  #appendVisits() {
    if (this.pendingVisits.length === 0) return;
    const visits = this.pendingVisits;
    this.pendingVisits = [];
    const text = visits.map((visit) => `${JSON.stringify(visit)}\n`).join('');

    try {
      fs.mkdirSync(path.dirname(this.journalFile), { recursive: true });
      fs.appendFileSync(this.journalFile, text, { encoding: 'utf8', mode: 0o600 });
      this.journalLines += visits.length;
    } catch (error) {
      this.log.error?.(`[flint] could not append to the visit journal: ${error.message}`);
      return;
    }

    // Without this a long session would leave a journal that has to be replayed
    // in full at the next start; folding it back keeps both files bounded.
    if (this.journalLines > MAX_HISTORY * 2) this.#compactHistory(this.history);
  }

  /**
   * Write the list as the snapshot and empty the journal.
   *
   * The journal goes first: a crash between the two must not leave visits that
   * the snapshot has already been asked to forget (a page the user removed would
   * come back on the next start). Losing the most recent visits to that same
   * crash is the lesser cost, and the snapshot is still written atomically.
   */
  #compactHistory(history) {
    this.pendingVisits = [];
    this.historyDirty = false;
    try {
      fs.mkdirSync(path.dirname(this.journalFile), { recursive: true });
      fs.writeFileSync(this.journalFile, '', { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(this.journalFile, 0o600);
      } catch {
        /* keep going; the write itself worked */
      }
      this.journalLines = 0;
    } catch (error) {
      this.log.error?.(`[flint] could not reset the visit journal: ${error.message}`);
    }

    // Versioned like the data file, so a future format change has a marker even
    // though the variable name needs no key.
    this.#write(this.historyFile, { version: 1, history });
  }

  /** Atomic replace: a half-written profile is never what the next start reads. */
  #write(file, value) {
    const temporary = `${file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // The profile holds bookmarks, history and settings; only the user who
      // runs the browser may read it. The temp file carries the mode across the
      // rename, so an older file with wider permissions is fixed on next write.
      fs.writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      this.log.error?.(`[flint] could not save ${path.basename(file)}: ${error.message}`);
    }
  }

  // ---------- settings ----------

  /** Always returns a complete, validated settings object. */
  settings() {
    return normalizeSettings(this.data.settings);
  }

  setSetting(name, value) {
    if (!isSettingName(name)) return this.settings();
    const next = normalizeSettings({ ...this.data.settings, [name]: value });
    this.data.settings = next;
    this.scheduleSave();
    return next;
  }

  // ---------- history ----------

  recordVisit({ url, title = '', at = Date.now() }) {
    if (!isWebUrl(url)) return;
    foldVisit(this.history, { url, title, at });
    // The journal records the visit, not the list: a page view appends one line
    // instead of rewriting every entry there is.
    this.pendingVisits.push({ url, title, visitedAt: at });
    this.scheduleHistorySave();
  }

  searchHistory(query = '', limit = 200) {
    const needle = String(query).toLowerCase().trim();
    const source = this.history;
    const matches = needle
      ? source.filter(
          (entry) =>
            entry.url.toLowerCase().includes(needle) ||
            String(entry.title ?? '').toLowerCase().includes(needle),
        )
      : source;
    return matches.slice(0, limit);
  }

  removeHistory(url) {
    this.history = this.history.filter((entry) => entry.url !== url);
    // A removal is not a visit: it cannot be expressed as an append, so the list
    // is rewritten and the journal emptied with it.
    this.historyDirty = true;
    this.scheduleHistorySave();
  }

  clearHistory() {
    this.history = [];
    this.historyDirty = true;
    this.scheduleHistorySave();
  }

  // ---------- bookmarks ----------

  isBookmarked(url) {
    return this.data.bookmarks.some((bookmark) => bookmark.url === url);
  }

  /** The kept page at this address, or null when it is not bookmarked. */
  bookmarkFor(url) {
    return this.data.bookmarks.find((bookmark) => bookmark.url === url) ?? null;
  }

  /** A folder id that exists, or '' for the ungrouped list. */
  #folderOrNone(folderId) {
    const id = String(folderId ?? '');
    return id && this.data.folders.some((folder) => folder.id === id) ? id : '';
  }

  /**
   * Save a page, into a folder or into the ungrouped list. Returns the new
   * bookmark, or null for an address a tab may not open — the same rule the tab
   * strip applies, so nothing here can keep a page that cannot be opened again.
   */
  addBookmark({ url, title = '', folderId = '' }) {
    if (!isWebUrl(url)) return null;
    const bookmark = {
      id: crypto.randomUUID().slice(0, 8),
      url,
      title: cleanBookmarkTitle(title, url),
      folderId: this.#folderOrNone(folderId),
      addedAt: Date.now(),
    };
    this.data.bookmarks.unshift(bookmark);
    if (this.data.bookmarks.length > MAX_BOOKMARKS) this.data.bookmarks.length = MAX_BOOKMARKS;
    this.scheduleSave();
    return bookmark;
  }

  /**
   * Change a kept page's name, its folder, or both. A folder that no longer
   * exists means the ungrouped list, so a stale id cannot strand a bookmark in a
   * group the page cannot draw.
   *
   * @param {string} id
   * @param {{title?: string, folderId?: string}} [changes]
   */
  updateBookmark(id, { title, folderId } = {}) {
    const bookmark = this.data.bookmarks.find((entry) => entry.id === id);
    if (!bookmark) return null;
    if (title !== undefined) bookmark.title = cleanBookmarkTitle(title, bookmark.url);
    if (folderId !== undefined) bookmark.folderId = this.#folderOrNone(folderId);
    this.scheduleSave();
    return bookmark;
  }

  listBookmarks(query = '') {
    const needle = String(query).toLowerCase().trim();
    if (!needle) return this.data.bookmarks;
    return this.data.bookmarks.filter(
      (bookmark) =>
        bookmark.url.toLowerCase().includes(needle) ||
        String(bookmark.title ?? '').toLowerCase().includes(needle),
    );
  }

  removeBookmark(id) {
    this.data.bookmarks = this.data.bookmarks.filter((bookmark) => bookmark.id !== id);
    this.scheduleSave();
  }

  // ---------- bookmark folders ----------

  /**
   * The folders, in the order they were made. A bookmark with no folder is not
   * in any of them, and the page lists those on their own.
   */
  listFolders() {
    return this.data.folders;
  }

  /**
   * A new folder, or the one already carrying that name. Typing a name that
   * exists groups into it rather than failing: someone sorting twenty bookmarks
   * means the same group when they type the same word again.
   */
  addFolder(name) {
    const clean = cleanFolderName(name);
    if (!clean) return null;
    const existing = this.data.folders.find(
      (folder) => folder.name.toLowerCase() === clean.toLowerCase(),
    );
    if (existing) return existing;
    if (this.data.folders.length >= MAX_FOLDERS) return null;
    const folder = {
      id: `f-${crypto.randomUUID().slice(0, 8)}`,
      name: clean,
      createdAt: Date.now(),
    };
    this.data.folders.push(folder);
    this.scheduleSave();
    return folder;
  }

  renameFolder(id, name) {
    const folder = this.data.folders.find((entry) => entry.id === id);
    const clean = cleanFolderName(name);
    if (!folder || !clean) return false;
    folder.name = clean;
    this.scheduleSave();
    return true;
  }

  /** Removing a folder keeps its bookmarks: they move to the ungrouped list. */
  removeFolder(id) {
    const index = this.data.folders.findIndex((folder) => folder.id === id);
    if (index === -1) return false;
    this.data.folders.splice(index, 1);
    for (const bookmark of this.data.bookmarks) {
      if (bookmark.folderId === id) bookmark.folderId = '';
    }
    this.scheduleSave();
    return true;
  }

  /**
   * Add links that came from another browser's export.
   *
   * An address already kept is skipped, so importing the same file twice changes
   * nothing the second time, and the list stays bounded by the same cap a
   * bookmark made in the browser obeys. Returns what happened, because "added
   * 0" and "added 12" are different messages to the person who asked.
   */
  addBookmarks(entries) {
    const incoming = Array.isArray(entries) ? entries : [];
    const seen = new Set(this.data.bookmarks.map((bookmark) => bookmark.url));
    const added = [];
    let skipped = 0;

    for (const [index, entry] of incoming.entries()) {
      const url = typeof entry?.url === 'string' ? entry.url : '';
      if (!isWebUrl(url) || seen.has(url)) {
        skipped += 1;
        continue;
      }
      if (this.data.bookmarks.length + added.length >= MAX_BOOKMARKS) {
        // The rest of the file cannot fit: say so rather than reading on.
        skipped += incoming.length - index;
        break;
      }
      seen.add(url);
      added.push({
        id: crypto.randomUUID().slice(0, 8),
        url,
        title: String(entry.title ?? '').slice(0, 300) || hostFromUrl(url),
        // An import has no folders of its own yet: the pages arrive ungrouped
        // and are grouped afterwards, which is the one place they can be sorted.
        folderId: '',
        addedAt: Date.now(),
      });
    }

    if (added.length === 0) return { added: 0, skipped };
    // Newest first, like a bookmark made just now, but in the file's own order.
    this.data.bookmarks = [...added, ...this.data.bookmarks].slice(0, MAX_BOOKMARKS);
    this.scheduleSave();
    return { added: added.length, skipped };
  }

  /**
   * Apply a backup made on another device.
   *
   * Folders are matched by name, so restoring twice does not make a second copy
   * of a group, and a bookmark whose address is already kept is skipped. The
   * settings are replaced as one validated object, because a backup is a whole
   * setup rather than a patch. Returns what changed so the page can say so.
   */
  restoreBackup({ folders = [], bookmarks = [], settings = null } = {}) {
    const folderIds = new Map(
      this.data.folders.map((folder) => [folder.name.toLowerCase(), folder.id]),
    );
    let foldersAdded = 0;
    for (const folder of folders) {
      const name = cleanFolderName(typeof folder === 'string' ? folder : folder?.name);
      if (!name) continue;
      const key = name.toLowerCase();
      if (folderIds.has(key)) continue;
      if (this.data.folders.length >= MAX_FOLDERS) break;
      const created = {
        id: `f-${crypto.randomUUID().slice(0, 8)}`,
        name,
        createdAt: Date.now(),
      };
      this.data.folders.push(created);
      folderIds.set(key, created.id);
      foldersAdded += 1;
    }

    const seen = new Set(this.data.bookmarks.map((bookmark) => bookmark.url));
    const incoming = [];
    let skipped = 0;
    for (const entry of Array.isArray(bookmarks) ? bookmarks : []) {
      const url = typeof entry?.url === 'string' ? entry.url : '';
      if (!isWebUrl(url) || seen.has(url)) {
        skipped += 1;
        continue;
      }
      if (this.data.bookmarks.length + incoming.length >= MAX_BOOKMARKS) {
        skipped += 1;
        continue;
      }
      seen.add(url);
      const folderName = cleanFolderName(entry.folder ?? '');
      incoming.push({
        id: crypto.randomUUID().slice(0, 8),
        url,
        title: cleanBookmarkTitle(entry.title, url),
        folderId: folderName ? (folderIds.get(folderName.toLowerCase()) ?? '') : '',
        addedAt: Date.now(),
      });
    }
    if (incoming.length > 0) {
      this.data.bookmarks = [...incoming, ...this.data.bookmarks].slice(0, MAX_BOOKMARKS);
    }

    let settingsRestored = false;
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
      this.data.settings = normalizeSettings(settings);
      settingsRestored = true;
    }

    if (foldersAdded > 0 || incoming.length > 0 || settingsRestored) this.scheduleSave();
    return { added: incoming.length, skipped, foldersAdded, settingsRestored };
  }

  // ---------- downloads ----------

  /**
   * Finished downloads, newest first. The panel is a history, so it outlives the
   * process; a download that was still running when the browser quit is not kept,
   * because its file is incomplete.
   */
  listDownloads(limit = MAX_DOWNLOADS) {
    return this.data.downloads.slice(0, limit).map((record) => ({ ...record }));
  }

  /** Replace the saved list; `records` are already in the order to show them. */
  saveDownloads(records) {
    this.data.downloads = (Array.isArray(records) ? records : [])
      .map(normalizeDownload)
      .filter(Boolean)
      .slice(0, MAX_DOWNLOADS);
    this.scheduleSave();
  }

  // ---------- recently closed ----------

  /**
   * Closed tabs, newest first, with their trail. Only normal windows ever write
   * here: a private tab's address is browsing data like its history.
   */
  listClosedTabs(limit = MAX_CLOSED_TABS) {
    return this.data.closedTabs.slice(0, limit).map((tab) => ({
      ...tab,
      trail: tab.trail
        ? { entries: tab.trail.entries.map((entry) => ({ ...entry })), index: tab.trail.index }
        : null,
      state: tab.state
        ? { ...tab.state, fields: tab.state.fields.map((field) => [...field]) }
        : null,
    }));
  }

  /** Replace the saved list; `tabs` are already in the order to show them. */
  saveClosedTabs(tabs) {
    this.data.closedTabs = (Array.isArray(tabs) ? tabs : [])
      .map(normalizeClosedTab)
      .filter(Boolean)
      .slice(0, MAX_CLOSED_TABS);
    this.scheduleSave();
  }

  // ---------- open tabs ----------

  /** What the last window had open, or null when there is nothing worth it. */
  session() {
    const session = this.data.session;
    if (!session) return null;
    return {
      tabs: session.tabs.map((tab) => ({ ...tab })),
      active: session.active,
      at: session.at,
    };
  }

  /**
   * Remember the open tabs so a restart (or a crash) can pick them up. A window
   * with nothing but a new tab page clears the list instead of saving it: the
   * next start should be as clean as this one.
   */
  saveSession({ tabs = [], active = 0 } = {}) {
    const session = normalizeSession({ tabs, active, at: Date.now() });
    if (!session) {
      if (this.data.session) {
        this.data.session = null;
        this.scheduleSave();
      }
      return;
    }
    this.data.session = session;
    this.scheduleSave();
  }

  clearSession() {
    if (!this.data.session) return;
    this.data.session = null;
    this.scheduleSave();
  }

  // ---------- first run ----------

  /** What the first run has already asked, so a prompt is not a nag. */
  setup() {
    return { ...this.data.setup };
  }

  /** Record that the default-browser question has been answered either way. */
  markDefaultAsked() {
    if (this.data.setup.defaultAsked) return;
    this.data.setup.defaultAsked = true;
    this.scheduleSave();
  }

  /** Record that the first window has been offered the welcome page. */
  markWelcomed() {
    if (this.data.setup.welcomed) return;
    this.data.setup.welcomed = true;
    this.scheduleSave();
  }

  // ---------- window placement ----------

  /** Where the last window was, or null when nothing usable was saved. */
  windowBounds() {
    const bounds = this.data.window;
    return bounds ? { ...bounds } : null;
  }

  /**
   * Remember where the main window was left. Called while the user drags, so a
   * value equal to the saved one is not a change and does not schedule a write.
   */
  saveWindowBounds(bounds) {
    const next = normalizeWindowBounds(bounds);
    if (!next) return;
    const current = this.data.window;
    if (
      current &&
      current.x === next.x &&
      current.y === next.y &&
      current.width === next.width &&
      current.height === next.height &&
      current.maximized === next.maximized
    ) {
      return;
    }
    this.data.window = next;
    this.scheduleSave();
  }

  // ---------- per-site exceptions ----------

  site(host) {
    const entry = this.data.sites[String(host ?? '').toLowerCase()];
    return {
      permissions: { ...(entry?.permissions ?? {}) },
      allowHosts: [...(entry?.allowHosts ?? [])],
      blocking: entry?.blocking !== false,
    };
  }

  setPermission(host, permission, allow) {
    const key = String(host ?? '').toLowerCase();
    if (!key || !permission) return;

    const entry = this.#siteEntry(key);
    if (allow) entry.permissions[permission] = 'allow';
    else delete entry.permissions[permission];
    this.#pruneSite(key, entry);
    this.scheduleSave();
  }

  setBlockedHostException(host, blockedHost, allow) {
    const key = String(host ?? '').toLowerCase();
    const target = String(blockedHost ?? '').toLowerCase();
    if (!key || !target) return;

    const entry = this.#siteEntry(key);
    entry.allowHosts = entry.allowHosts.filter((candidate) => candidate !== target);
    if (allow) entry.allowHosts.push(target);
    this.#pruneSite(key, entry);
    this.scheduleSave();
  }

  /** Remember a site where the ad/tracker engine is deliberately paused. */
  setSiteBlocking(host, enabled) {
    const key = String(host ?? '').toLowerCase();
    if (!key) return;

    const entry = this.#siteEntry(key);
    if (enabled) delete entry.blocking;
    else entry.blocking = false;
    this.#pruneSite(key, entry);
    this.scheduleSave();
  }

  isBlockingDisabled(host) {
    const entry = this.data.sites[String(host ?? '').toLowerCase()];
    return entry?.blocking === false;
  }

  /** Every site with something granted, for the flint://sites overview. */
  listSites() {
    return Object.entries(this.data.sites)
      .map(([host, entry]) => ({
        host,
        permissions: Object.entries(entry.permissions ?? {})
          .filter(([, state]) => state === 'allow')
          .map(([name]) => name)
          .sort(),
        allowHosts: [...(entry.allowHosts ?? [])].sort(),
        blocking: entry.blocking !== false,
        zoom: Number.isFinite(Number(entry.zoom)) && Number(entry.zoom) > 0 ? Number(entry.zoom) : 1,
      }))
      .filter(
        (site) =>
          site.permissions.length || site.allowHosts.length || !site.blocking || site.zoom !== 1,
      )
      .sort((a, b) => a.host.localeCompare(b.host));
  }

  /** Drop every exception for one site. */
  clearSite(host) {
    const key = String(host ?? '').toLowerCase();
    if (!Object.hasOwn(this.data.sites, key)) return;
    delete this.data.sites[key];
    this.scheduleSave();
  }

  /** Drop every exception for every site. */
  clearSites() {
    if (Object.keys(this.data.sites).length === 0) return;
    this.data.sites = {};
    this.scheduleSave();
  }

  // ---------- page zoom ----------

  siteZoom(host) {
    const entry = this.data.sites[String(host ?? '').toLowerCase()];
    const zoom = Number(entry?.zoom);
    return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  }

  /** Remembered per site; 100% is stored as nothing at all. */
  setSiteZoom(host, factor) {
    const key = String(host ?? '').toLowerCase();
    const zoom = Math.round(Number(factor) * 100) / 100;
    if (!key || !Number.isFinite(zoom) || zoom <= 0) return;

    const entry = this.#siteEntry(key);
    if (zoom === 1) delete entry.zoom;
    else entry.zoom = zoom;
    this.#pruneSite(key, entry);
    this.scheduleSave();
  }

  /** Is a request to `requestHost` allowed because the user excepted it here? */
  isBlockedHostExcepted(siteHost, requestHost) {
    if (!siteHost || !requestHost) return false;
    const entry = this.data.sites[siteHost];
    if (!entry || !Array.isArray(entry.allowHosts)) return false;
    return entry.allowHosts.includes(requestHost);
  }

  siteKeysWithExceptions() {
    return Object.keys(this.data.sites);
  }

  #siteEntry(host) {
    if (!this.data.sites[host]) {
      this.data.sites[host] = { permissions: {}, allowHosts: [] };
      const keys = Object.keys(this.data.sites);
      if (keys.length > MAX_SITES) delete this.data.sites[keys[0]];
    }
    return this.data.sites[host];
  }

  #pruneSite(host, entry) {
    const empty =
      Object.keys(entry.permissions).length === 0 &&
      entry.allowHosts.length === 0 &&
      entry.blocking !== false &&
      entry.zoom == null;
    if (empty) delete this.data.sites[host];
  }
}

module.exports = {
  Store,
  FOLDER_NAME_LIMIT,
  MAX_BOOKMARKS,
  MAX_FOLDERS,
  cleanFolderName,
  foldVisit,
  historyFileFor,
  journalFileFor,
  normalizeBookmark,
  normalizeClosedTab,
  normalizeDownload,
  normalizeFolder,
  normalizeHistoryEntry,
  normalizeSession,
  normalizeSetup,
  normalizeSiteEntry,
  normalizeSites,
  normalizeTrail,
  normalizeViewState,
  normalizeWindowBounds,
};
