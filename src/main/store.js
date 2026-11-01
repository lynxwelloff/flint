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
const { hostFromUrl, isWebUrl } = require('./policy');
const { isSettingName, normalizeSettings } = require('./settings');

const MAX_HISTORY = 3000;
const MAX_BOOKMARKS = 2000;
const MAX_SITES = 500;

function emptyData() {
  return { version: 1, bookmarks: [], history: [], sites: {}, settings: {} };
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
