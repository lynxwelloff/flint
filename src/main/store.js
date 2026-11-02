'use strict';

/**
 * Local browsing data: bookmarks, history and per-site exceptions.
 *
 * Plain JSON on disk, written atomically (temp file + rename) and debounced so a
 * burst of navigations does not turn into a burst of writes. Nothing here ever
 * leaves the machine.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { hostFromUrl, isInternalUrl, isWebUrl } = require('./policy');
const { isSettingName, normalizeSettings } = require('./settings');

const MAX_HISTORY = 3000;
const MAX_BOOKMARKS = 2000;
const MAX_SITES = 500;
const MAX_DOWNLOADS = 40;
const MAX_CLOSED_TABS = 25;
const MAX_TRAIL_ENTRIES = 30;
const MAX_SESSION_TABS = 30;

function emptyData() {
  return {
    version: 1,
    bookmarks: [],
    history: [],
    sites: {},
    settings: {},
    downloads: [],
    closedTabs: [],
    session: null,
  };
}

/**
 * The tabs a window had open, as much as is worth keeping in a profile.
 *
 * Only addresses and titles: a page restored after a restart is loaded fresh, so
 * there is nothing else truthful to save. The new-tab, error and blocked pages
 * are about other addresses rather than pages of their own, so they are dropped.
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
    if (internal === 'newtab' || internal === 'error' || internal === 'blocked') continue;
    if (seen.has(url)) continue;
    seen.add(url);
    tabs.push({ url, title: typeof entry.title === 'string' ? entry.title.slice(0, 300) : '' });
    if (tabs.length >= MAX_SESSION_TABS) break;
  }

  if (tabs.length === 0) return null;
  const active = Number.isInteger(session.active) ? session.active : 0;
  return {
    tabs,
    active: Math.max(0, Math.min(tabs.length - 1, active)),
    at: Number(session.at) || Date.now(),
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
  if (!isWebUrl(tab.url) && !isInternalUrl(tab.url) && !tab.url.startsWith('data:')) return null;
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

class Store {
  constructor(file, { log = console } = {}) {
    this.file = file;
    this.log = log;
    this.data = this.#read();
    this.timer = null;
  }

  #read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        version: 1,
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
        history: Array.isArray(parsed.history) ? parsed.history : [],
        sites: parsed.sites && typeof parsed.sites === 'object' ? parsed.sites : {},
        settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
        downloads: Array.isArray(parsed.downloads)
          ? parsed.downloads.map(normalizeDownload).filter(Boolean).slice(0, MAX_DOWNLOADS)
          : [],
        closedTabs: Array.isArray(parsed.closedTabs)
          ? parsed.closedTabs.map(normalizeClosedTab).filter(Boolean).slice(0, MAX_CLOSED_TABS)
          : [],
        session: normalizeSession(parsed.session),
      };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.log.warn?.(`[flint] unreadable browsing data, starting fresh: ${error.message}`);
      }
      return emptyData();
    }
  }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 250);
    this.timer.unref?.();
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const temporary = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(this.data), 'utf8');
      fs.renameSync(temporary, this.file);
    } catch (error) {
      this.log.error?.(`[flint] could not save browsing data: ${error.message}`);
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
    const history = this.data.history;
    const index = history.findIndex((entry) => entry.url === url);

    if (index !== -1) {
      const [entry] = history.splice(index, 1);
      entry.visits = (entry.visits ?? 1) + 1;
      entry.visitedAt = at;
      if (title) entry.title = title;
      history.unshift(entry);
    } else {
      history.unshift({ url, title, visitedAt: at, visits: 1 });
      if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
    }
    this.scheduleSave();
  }

  searchHistory(query = '', limit = 200) {
    const needle = String(query).toLowerCase().trim();
    const source = this.data.history;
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
    this.data.history = this.data.history.filter((entry) => entry.url !== url);
    this.scheduleSave();
  }

  clearHistory() {
    this.data.history = [];
    this.scheduleSave();
  }

  // ---------- bookmarks ----------

  isBookmarked(url) {
    return this.data.bookmarks.some((bookmark) => bookmark.url === url);
  }

  toggleBookmark({ url, title = '' }) {
    if (!isWebUrl(url)) return { bookmarked: this.isBookmarked(url) };

    const index = this.data.bookmarks.findIndex((bookmark) => bookmark.url === url);
    if (index !== -1) {
      this.data.bookmarks.splice(index, 1);
      this.scheduleSave();
      return { bookmarked: false };
    }

    this.data.bookmarks.unshift({
      id: crypto.randomUUID().slice(0, 8),
      url,
      title: title || hostFromUrl(url),
      addedAt: Date.now(),
    });
    if (this.data.bookmarks.length > MAX_BOOKMARKS) this.data.bookmarks.length = MAX_BOOKMARKS;
    this.scheduleSave();
    return { bookmarked: true };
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

  // ---------- per-site exceptions ----------

  site(host) {
    const entry = this.data.sites[String(host ?? '').toLowerCase()];
    return {
      permissions: { ...(entry?.permissions ?? {}) },
      allowHosts: [...(entry?.allowHosts ?? [])],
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
        zoom: Number.isFinite(Number(entry.zoom)) && Number(entry.zoom) > 0 ? Number(entry.zoom) : 1,
      }))
      .filter((site) => site.permissions.length || site.allowHosts.length || site.zoom !== 1)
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
      entry.zoom == null;
    if (empty) delete this.data.sites[host];
  }
}

module.exports = { Store };
