'use strict';

/**
 * Window orchestration: chrome view, tab session, downloads and the command
 * surface the UI is allowed to call.
 *
 * The browser UI and the page content live in two different sessions and two
 * different processes. The UI's only channel to this file is the fixed verb list
 * in preload/chrome.js, and every command is validated here again.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  BaseWindow,
  Menu,
  WebContentsView,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  screen,
  session,
  shell,
} = require('electron');

const brand = require('./brand');
const { AddonManager, isAddonPackageUrl } = require('./addons');
const { credentialsFrom, describeAuth } = require('./auth');
const { getActiveLists, installBlocker, registerBlockedSink } = require('./blocker');
const { createDefaultBrowser } = require('./default-browser');
const { removeIfExecutable } = require('./downloads');
const { FaviconCache } = require('./favicons');
const { shouldUpgradeRequest } = require('./https');
const { buildSuggestions } = require('./omnibox');
const { phishingEntryFor } = require('./phishing');
const { registerInternalPages } = require('./internal');
const { configureEncryptedDns } = require('./net');
const { getPageHost } = require('./page-registry');
const {
  SEARCH_ENGINES,
  hostFromUrl,
  internalUrl,
  isDangerousDownload,
  isSearchTemplate,
  isWebUrl,
  normalizeDownloadName,
  resolveAddressInput,
  searchUrl,
  urlFromArgs,
} = require('./policy');
const { hardenSession, secureWebPreferences } = require('./security');
const { attachShortcuts } = require('./shortcuts');
const { timeoutMs: sleepTimeout, underMemoryPressure } = require('./sleep');
const { Store } = require('./store');
const { DEFAULT_CHROME_HEIGHT, TabManager } = require('./tabs');
const { accentTokens, resolveMode, windowBackground } = require('./theme');

const CHROME_HTML = path.join(__dirname, '..', 'renderer', 'index.html');
const CHROME_PRELOAD = path.join(__dirname, '..', 'preload', 'chrome.js');
const APP_ICON = path.join(__dirname, '..', '..', 'assets', brand.iconFile);

const openWindows = new Set();
const preparedSessions = new WeakSet();
const downloadSessions = new WeakSet();

/** The saved session is offered to one window per process, not every window. */
let sessionRestored = false;

let storeInstance = null;
let addonManagerInstance = null;
let faviconCacheInstance = null;
let defaultBrowserInstance = null;

/**
 * True once one window has offered to become the default browser. The answer is
 * kept in the profile; this only stops a second window asking in the same run.
 */
let defaultPromptShown = false;

/**
 * Overridable consent prompt for add-on installs. The real one is a native modal;
 * the e2e harness swaps in a function so it can drive the install path.
 */
let addonConfirm = null;

function setAddonConfirm(fn) {
  addonConfirm = fn;
}

/**
 * Overridable "where should this PDF go" prompt, for the same reason as the
 * add-on one: a native save dialog cannot be driven from a test.
 */
let printTarget = null;

function setPrintTarget(fn) {
  printTarget = fn;
}

/** What a permission prompt says the site wants, in the user's words. */
function permissionLabel(permission, details) {
  if (permission === 'media') {
    const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
    const camera = types.includes('video');
    const microphone = types.includes('audio');
    if (camera && microphone) return 'your camera and microphone';
    if (camera) return 'your camera';
    if (microphone) return 'your microphone';
    return 'your camera or microphone';
  }
  if (permission === 'geolocation') return 'your location';
  if (permission === 'notifications') return 'to show notifications';
  if (permission === 'midi') return 'your MIDI devices';
  return permission;
}

/** A file name for a printed page: the title, cleaned, never empty. */
function printName(title) {
  const base = normalizeDownloadName(String(title ?? '').trim() || 'page')
    .replace(/\.pdf$/i, '')
    .slice(0, 80)
    .trim();
  return base || 'page';
}

function getStore() {
  if (!storeInstance) {
    storeInstance = new Store(path.join(app.getPath('userData'), brand.dataFile));
  }
  return storeInstance;
}

/** One answer for the process: the platform does not change under us. */
function getDefaultBrowser() {
  if (!defaultBrowserInstance) {
    defaultBrowserInstance = createDefaultBrowser({ app, isPackaged: app.isPackaged });
  }
  return defaultBrowserInstance;
}

/**
 * Replace the platform's answer to "is Flint the default browser". The real one
 * runs `xdg-settings` or asks Electron; the e2e harness has neither installed
 * and swaps in a fake, the same way it swaps in the add-on prompt.
 */
function setDefaultBrowserManager(manager) {
  defaultBrowserInstance = manager;
}

/**
 * Ask the platform to make this the default browser, once, for any surface that
 * offers it — the chrome's bar, the menu, the welcome page and Settings.
 *
 * The answer is written down whatever it was: a refusal is still an answer, and
 * the question should not be asked again on the next start. Returns whether the
 * change actually took effect.
 */
async function setDefaultBrowserOnce() {
  getStore().markDefaultAsked();
  const manager = getDefaultBrowser();
  if (!manager.canSet) return false;
  try {
    return Boolean(await manager.setDefault());
  } catch {
    return false;
  }
}

/**
 * A profile with nothing in it yet is a first run — including one that predates
 * the welcome page, as long as it has not collected anything.
 */
function isFirstRun(store) {
  if (store.setup().welcomed) return false;
  return store.listBookmarks('').length === 0 && store.searchHistory('', 1).length === 0;
}

/**
 * Icons are cached on disk for ordinary windows. A private window gets a cache
 * of its own that is never written, so its tab strip works without leaving a
 * record of where it has been.
 */
function getFavicons() {
  if (!faviconCacheInstance) {
    faviconCacheInstance = new FaviconCache({ directory: app.getPath('userData') });
  }
  return faviconCacheInstance;
}

// ---------------------------------------------------------------- downloads
//
// One list for the whole process: downloads belong to a session, not a window,
// so every window shows the same history.

const MAX_DOWNLOADS = 40;
const DOWNLOAD_PUSH_MS = 400;

/** @type {Map<string, object>} */
const downloadRecords = new Map();
let downloadSeq = 0;
let downloadPushTimer = null;

/**
 * Newest first, scoped to a kind of window.
 *
 * A download made in a private window is browsing data: it must never appear in
 * a normal window's panel (or the reverse), even though both windows share one
 * process and one list.
 */
function listDownloads({ isPrivate = false } = {}) {
  restoreDownloads();
  return [...downloadRecords.values()]
    .filter((record) => Boolean(record.private) === Boolean(isPrivate))
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** Send to every window of one kind only. */
function sendToWindows(channel, payload, { isPrivate = false } = {}) {
  for (const created of openWindows) {
    if (created.isPrivate !== Boolean(isPrivate)) continue;
    if (!created.chrome.isDestroyed()) created.chrome.send(channel, payload);
  }
}

function pushDownloads() {
  for (const created of openWindows) {
    if (created.chrome.isDestroyed()) continue;
    created.chrome.send('chrome:downloads', listDownloads({ isPrivate: created.isPrivate }));
  }
}

/** Progress can update dozens of times a second; the UI needs at most a few. */
function pushDownloadsSoon() {
  if (downloadPushTimer) return;
  downloadPushTimer = setTimeout(() => {
    downloadPushTimer = null;
    pushDownloads();
  }, DOWNLOAD_PUSH_MS);
  downloadPushTimer.unref?.();
}

function addDownloadRecord(record) {
  restoreDownloads();
  downloadRecords.set(record.id, record);
  while (downloadRecords.size > MAX_DOWNLOADS) {
    const oldest = [...downloadRecords.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    downloadRecords.delete(oldest.id);
  }
  pushDownloads();
  persistDownloads();
  return record;
}

function updateDownloadRecord(id, patch) {
  const record = downloadRecords.get(id);
  if (!record) return;
  Object.assign(record, patch);
  pushDownloadsSoon();
}

/** A record that has reached its final state: tell the UI at once, and keep it. */
function settleDownloadRecord(id, patch) {
  const record = downloadRecords.get(id);
  if (!record) return;
  Object.assign(record, patch);
  pushDownloads();
  persistDownloads();
}

/**
 * Downloads survive a restart, so the panel is not empty every time the browser
 * opens. Only finished, non-private records are saved — a download that was
 * still running when the process ended left an incomplete file behind — and the
 * record ids keep counting past the restored ones so a new download cannot
 * overwrite an old entry.
 */
let downloadsRestored = false;
function restoreDownloads() {
  if (downloadsRestored) return;
  downloadsRestored = true;
  for (const record of getStore().listDownloads()) {
    if (downloadRecords.has(record.id)) continue;
    downloadRecords.set(record.id, { ...record, private: false });
    const match = /^d(\d+)$/.exec(record.id);
    if (match) downloadSeq = Math.max(downloadSeq, Number(match[1]));
  }
}

function persistDownloads() {
  getStore().saveDownloads(
    [...downloadRecords.values()].filter(
      (record) =>
        !record.private && record.state !== 'progress' && record.state !== 'paused',
    ),
  );
}

// --------------------------------------------------------- recently closed tabs
//
// One list for the process, like downloads: Ctrl+Shift+T and the toolbar panel
// in any normal window see the same entries, and they are written to the profile
// so the list is still there after a restart. A private window gets a list of its
// own that never reaches the profile and is forgotten with the window.

const MAX_CLOSED_TABS = 25;
const MAX_TRAIL_ENTRIES = 30;
const MAX_SAVED_PAGE_STATE = 32 * 1024;
const MAX_SAVED_STATE_TOTAL = 1024 * 1024;

let closedSeq = 0;
let windowSeq = 0;
let closedRestored = false;

/** Newest first. */
const closedTabs = [];

/** Keep the newest entries of a trail, moving the active index with them. */
function trimTrail(trail) {
  if (!trail?.entries?.length) return null;
  const dropped = Math.max(0, trail.entries.length - MAX_TRAIL_ENTRIES);
  const entries = trail.entries.slice(dropped).map((entry) => ({
    url: String(entry.url ?? ''),
    title: String(entry.title ?? ''),
    ...(typeof entry.pageState === 'string' && entry.pageState
      ? { pageState: entry.pageState }
      : {}),
  }));
  const rawIndex = Number.isInteger(trail.index) ? trail.index : entries.length - 1;
  return {
    entries,
    index: Math.max(0, Math.min(entries.length - 1, rawIndex - dropped)),
  };
}

/**
 * A trail as it may be saved: page state is dropped when it is large, or when
 * the saved list is already at its budget. Navigation still restores; only that
 * entry's scroll and form state is lost.
 */
function savedTrail(trail, budget) {
  if (!trail) return null;
  return {
    index: trail.index,
    entries: trail.entries.map((entry) => {
      if (!entry.pageState) return entry;
      if (entry.pageState.length > MAX_SAVED_PAGE_STATE || entry.pageState.length > budget.left) {
        return { url: entry.url, title: entry.title };
      }
      budget.left -= entry.pageState.length;
      return entry;
    }),
  };
}

function restoreClosedTabs() {
  if (closedRestored) return;
  closedRestored = true;
  for (const tab of getStore().listClosedTabs()) {
    closedTabs.push({ ...tab, private: false, windowId: 0 });
    const match = /^c(\d+)$/.exec(tab.id);
    if (match) closedSeq = Math.max(closedSeq, Number(match[1]));
  }
  closedTabs.sort((a, b) => b.at - a.at);
}

function persistClosedTabs() {
  const budget = { left: MAX_SAVED_STATE_TOTAL };
  getStore().saveClosedTabs(
    closedTabs
      .filter((tab) => !tab.private)
      .map((tab) => ({ ...tab, trail: savedTrail(tab.trail, budget) })),
  );
}

/** What the UI and the history page need: the trail never leaves this process. */
function closedPayload({ isPrivate = false } = {}) {
  restoreClosedTabs();
  return closedTabs
    .filter((tab) => Boolean(tab.private) === Boolean(isPrivate))
    .map(({ id, url, title, at }) => ({ id, url, title, at }));
}

function pushClosedTabs() {
  for (const created of openWindows) {
    if (created.chrome.isDestroyed()) continue;
    created.chrome.send('chrome:closed-tabs', closedPayload({ isPrivate: created.isPrivate }));
  }
}

/** Record a tab a window just closed, before its contents are gone. */
function recordClosedTab(entry, { isPrivate = false, windowId = 0 } = {}) {
  restoreClosedTabs();
  closedTabs.unshift({
    id: `c${++closedSeq}`,
    url: entry.url,
    title: entry.title ?? '',
    at: entry.at ?? Date.now(),
    index: Number.isInteger(entry.index) ? entry.index : 0,
    trail: trimTrail(entry.trail),
    state: entry.viewState ?? null,
    private: Boolean(isPrivate),
    windowId,
  });
  if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.length = MAX_CLOSED_TABS;
  persistClosedTabs();
  pushClosedTabs();
}

/** A private window takes its closed tabs with it. */
function forgetClosedTabs(windowId) {
  for (let index = closedTabs.length - 1; index >= 0; index -= 1) {
    if (closedTabs[index].windowId === windowId) closedTabs.splice(index, 1);
  }
}

/**
 * Put a closed tab back in the window that closed it, with its trail. Without an
 * `id` the newest entry of this kind is used (Ctrl+Shift+T).
 */
function reopenClosedTab(id = null, { isPrivate = false } = {}) {
  restoreClosedTabs();
  const matches = (tab) => Boolean(tab.private) === Boolean(isPrivate);
  const index = id
    ? closedTabs.findIndex((tab) => tab.id === id && matches(tab))
    : closedTabs.findIndex(matches);
  if (index === -1) return false;

  const [tab] = closedTabs.splice(index, 1);
  const target =
    [...openWindows].find(
      (created) => created.isPrivate === Boolean(isPrivate) && created.windowId === tab.windowId,
    ) ?? [...openWindows].find((created) => created.isPrivate === Boolean(isPrivate));
  if (!target) {
    // Nothing to reopen it in: keep it for the next window.
    closedTabs.splice(index, 0, tab);
    return false;
  }

  persistClosedTabs();
  pushClosedTabs();
  if (!target.window.isDestroyed()) target.window.focus();
  target.tabs.add(tab.url, {
    index: Number.isInteger(tab.index) ? tab.index : null,
    history: tab.trail,
    viewState: tab.state ?? null,
    focusPage: true,
  });
  return true;
}

/**
 * Add-ons live on the persistent default session. Private windows get a
 * throwaway session, and Chromium refuses to load extensions into one, so an
 * add-on cannot run in a private window — which is the right default anyway.
 */
function getAddonManager() {
  if (!addonManagerInstance) {
    addonManagerInstance = new AddonManager({
      session: session.defaultSession,
      directory: path.join(app.getPath('userData'), 'addons'),
    });
  }
  return addonManagerInstance;
}

// ---------------------------------------------------------------- tab sleeping
//
// Chromium keeps every background tab's renderer alive, animated GIFs, timers
// and all. Releasing them is the one large memory saving available without
// weakening the site isolation the rest of this browser is built around, so idle
// background tabs give their renderer back and are rebuilt on demand.

/** How often the sweeper looks for tabs that have been idle long enough. */
const SLEEP_SWEEP_MS = 60_000;

let sleepTimer = null;

/** Free and total memory in bytes, or null when the platform will not say. */
function memoryState() {
  try {
    // Electron reports these in kibibytes on every platform.
    const { total, free } = process.getSystemMemoryInfo();
    return { total: total * 1024, free: free * 1024 };
  } catch {
    return null;
  }
}

/**
 * Release idle background tabs in every window. Returns how many went to sleep.
 *
 * Two reasons to sleep a tab: it has been in the background past the configured
 * timeout, or the machine is short of memory, in which case the timeout is
 * ignored (except for the one-minute floor in sleep.js, so a tab you just left
 * is not pulled out from under you) and the longest-idle tabs go first.
 */
async function sweepSleep({ now = Date.now(), memory = memoryState() } = {}) {
  const limit = sleepTimeout(getStore().settings().sleepMinutes);
  const pressure = underMemoryPressure(memory ?? {});
  if (!pressure && limit === 0) return 0;

  let slept = 0;
  for (const created of openWindows) {
    if (created.window.isDestroyed()) continue;
    slept += await created.tabs.sleepIdle({ now, timeoutMs: limit, pressure });
  }
  return slept;
}

/** One sweeper for the process, started with the first window. */
function startSleeper() {
  if (sleepTimer) return;
  sleepTimer = setInterval(() => {
    sweepSleep().catch(() => {});
  }, SLEEP_SWEEP_MS);
  sleepTimer.unref?.();
}

// ---------------------------------------------------------------- settings

/**
 * Everything the UI needs to paint the current theme.
 *
 * The mode is resolved here rather than in CSS so the chrome, the internal
 * pages and the window background all agree on one answer. Accent values are
 * computed from the neutral surfaces they sit on, which is why they are sent as
 * ready-made CSS variables instead of a bare colour.
 */
function themePayload(settings) {
  const mode = resolveMode(settings.theme, nativeTheme.shouldUseDarkColors);
  // A custom engine is named after the host it searches, so the address bar
  // placeholder says the truth in both cases.
  const custom = settings.searchEngine === 'custom' && isSearchTemplate(settings.searchTemplate);
  const engine = SEARCH_ENGINES[settings.searchEngine] ?? SEARCH_ENGINES.duckduckgo;
  const searchLabel = custom
    ? hostFromUrl(settings.searchTemplate.replace('%s', '')) || engine.label
    : engine.label;
  return {
    theme: settings.theme,
    mode,
    density: settings.density,
    accent: settings.accent,
    accentTokens: accentTokens(mode, settings.accent, settings.accentCustom),
    searchEngine: settings.searchEngine,
    searchLabel,
    dnsMode: settings.dnsMode,
  };
}

/** Push the current theme to every open window, e.g. when the OS flips mode. */
function refreshTheme() {
  const payload = themePayload(getStore().settings());
  broadcast('chrome:settings', payload);
  for (const created of openWindows) {
    if (!created.window.isDestroyed()) {
      const background = windowBackground(payload.mode);
      created.window.setBackgroundColor(background);
      created.chromeView.setBackgroundColor(background);
      created.tabs.setBackground(background);
    }
  }
}

/**
 * Apply settings to the running browser.
 *
 * `themeSource` drives `prefers-color-scheme` inside every renderer, so a theme
 * change restyles open chrome and internal pages without a reload.
 */
function applySettings(settings = getStore().settings(), { dns = true } = {}) {
  if (nativeTheme.themeSource !== settings.theme) nativeTheme.themeSource = settings.theme;
  if (dns) configureEncryptedDns({ mode: settings.dnsMode });
  refreshTheme();
  return settings;
}

/** Persist one setting (validated in the store) and apply it immediately. */
function changeSetting(name, value) {
  const settings = getStore().setSetting(name, value);
  applySettings(settings, { dns: name === 'dnsMode' });
  return settings;
}

nativeTheme.on('updated', () => refreshTheme());

/**
 * Where the last window was, if that place is still on a screen.
 *
 * Restoring an exact rectangle after a monitor was unplugged would put the
 * window where nobody can click it, so the position is kept only when a display
 * still overlaps it enough to take hold of the title bar; otherwise just the
 * size is restored and the platform picks a place.
 */
function rememberedPlacement(bounds) {
  if (!bounds) return {};
  const onScreen = screen.getAllDisplays().some(({ workArea }) => {
    const overlapX =
      Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
    const overlapY =
      Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
    return overlapX >= 160 && overlapY >= 80;
  });
  const size = { width: bounds.width, height: bounds.height };
  return onScreen ? { x: bounds.x, y: bounds.y, ...size } : size;
}

async function createBrowserWindow({ show = true, isPrivate = false, restore = null } = {}) {
  const store = getStore();
  // Only the first normal window is offered the saved session; a second window
  // opened by hand should not be a duplicate of the first.
  const wantsRestore = restore ?? (isPrivate ? false : !sessionRestored);
  if (!isPrivate && restore !== true) sessionRestored = true;
  const windowId = ++windowSeq;
  restoreDownloads();
  restoreClosedTabs();
  const settings = store.settings();
  const mode = resolveMode(settings.theme, nativeTheme.shouldUseDarkColors);

  // Private windows get a brand-new non-persistent partition: no cookies,
  // storage, cache or service workers survive the window.
  const tabSession = isPrivate
    ? session.fromPartition(`${brand.privatePartitionPrefix}${crypto.randomUUID()}`, {
        cache: false,
      })
    : session.defaultSession;

  // Nothing about a private window's icons is written to the profile.
  const favicons = isPrivate ? new FaviconCache() : getFavicons();

  // The window that picks up the last session also picks up where it was left.
  // A second window is placed by the platform, not on top of the first one.
  const remembered = wantsRestore && !isPrivate ? store.windowBounds() : null;
  const placement = rememberedPlacement(remembered);

  const win = new BaseWindow({
    width: 1280,
    height: 860,
    ...placement,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: windowBackground(mode),
    title: brand.name,
    icon: APP_ICON,
    autoHideMenuBar: true,
  });

  Menu.setApplicationMenu(null);

  // The browser UI lives in its own in-memory session: page cookies and storage
  // are never reachable from the shell, and vice versa.
  const chromeView = new WebContentsView({
    webPreferences: secureWebPreferences({
      preload: CHROME_PRELOAD,
      partition: brand.chromePartition,
      backgroundThrottling: false,
    }),
  });
  // The shell is its own view, so it has its own default white canvas before
  // chrome.css lands. Paint it the window colour for the same reason as tabs.
  chromeView.setBackgroundColor(windowBackground(mode));
  win.contentView.addChildView(chromeView);
  const chrome = chromeView.webContents;

  hardenSession(chrome.session);
  chrome.setWindowOpenHandler(() => ({ action: 'deny' }));
  chrome.on('will-navigate', (event) => event.preventDefault());

  let chromeHeight = DEFAULT_CHROME_HEIGHT;
  let tabs;
  let blockerReady = Promise.resolve();

  const send = (channel, payload) => {
    if (!chrome.isDestroyed()) chrome.send(channel, payload);
  };

  const layout = () => {
    if (win.isDestroyed()) return;
    const [width] = win.getContentSize();
    chromeView.setBounds({ x: 0, y: 0, width, height: chromeHeight });
    tabs.layout();
  };

  const focusAddress = () => {
    if (win.isDestroyed()) return;
    win.focus();
    chrome.focus();
    send('chrome:focus-address');
  };

  const openFind = () => {
    tabs.openFind();
    win.focus();
    chrome.focus();
    send('chrome:find-open');
  };

  const openInternal = (page, params) => {
    const id = tabs.add(internalUrl(page, params));
    win.focus();
    return id;
  };

  const toggleBookmark = () => {
    const url = tabs.contents?.getURL() ?? '';
    if (!isWebUrl(url)) {
      tabs.notify('Only web pages can be bookmarked');
      return;
    }
    const result = store.toggleBookmark({ url, title: tabs.active?.title ?? '' });
    tabs.notify(result.bookmarked ? 'Bookmarked' : 'Bookmark removed');
  };

  /** Ask before handing an add-on installation privileges inside the browser. */
  async function confirmAddon({ url, name }) {
    if (addonConfirm) return Boolean(await addonConfirm({ url, name }));
    const { response } = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Install', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Install add-on',
      message: `Install “${name}”?`,
      detail:
        'Add-ons run inside the browser and can read and change the pages you visit. ' +
        'Only install software you trust.\n\n' +
        url,
    });
    return response === 0;
  }

  async function installAddonFromDownload(url, name) {
    try {
      if (!(await confirmAddon({ url, name }))) {
        downloadNotify({ kind: 'warn', message: 'Add-on installation cancelled' });
        return;
      }
      const addon = await getAddonManager().installFromUrl(url);
      downloadNotify({ kind: 'ok', message: `Added ${addon.name} ${addon.version}` });
    } catch (error) {
      downloadNotify({ kind: 'danger', message: `Add-on not installed: ${error.message}` });
    }
  }

  /**
   * Permission prompts for this window.
   *
   * Chromium asks a page's question here and waits for the answer. The prompt
   * lives in the chrome, so the page can neither draw it nor forge the origin it
   * names: both come from this process. `allow-once` grants the request in front
   * of the user; `allow-site` also writes the exception the site page shows and
   * can revoke; `block` denies and records nothing.
   */
  const PERMISSION_PROMPT_TIMEOUT_MS = 30_000;
  const permissionQueue = [];
  let shownPermission = null;
  let permissionSeq = 0;

  const showPermission = () => {
    if (shownPermission || permissionQueue.length === 0 || win.isDestroyed()) return;
    shownPermission = permissionQueue.shift();
    send('chrome:permission', shownPermission.payload);
  };

  const askPermission = ({ webContents, permission, details }) =>
    new Promise((resolve) => {
      const host = hostFromUrl(details?.requestingUrl || webContents?.getURL?.() || '');
      // A session's own pages have no site to name, and a page that has asked
      // three times over before the first answer is a page trying it on.
      if (!host || win.isDestroyed() || permissionQueue.length + (shownPermission ? 1 : 0) >= 3) {
        resolve(false);
        return;
      }

      const request = {
        id: `p${++permissionSeq}`,
        host,
        permission,
        resolve,
        payload: {
          id: `p${permissionSeq}`,
          host,
          permission,
          label: permissionLabel(permission, details),
        },
      };
      request.timer = setTimeout(() => {
        answerPermission(request.id, 'block');
      }, PERMISSION_PROMPT_TIMEOUT_MS);
      request.timer.unref?.();
      permissionQueue.push(request);
      showPermission();
    });

  /** Settle one prompt; `answer` is `allow-once`, `allow-site` or `block`. */
  function answerPermission(id, answer) {
    const shown = shownPermission?.id === id;
    const request = shown
      ? shownPermission
      : permissionQueue.find((entry) => entry.id === id);
    if (!request) return;

    if (shown) {
      shownPermission = null;
    } else {
      permissionQueue.splice(permissionQueue.indexOf(request), 1);
    }
    clearTimeout(request.timer);

    const granted = answer !== 'block';
    if (granted && answer === 'allow-site') {
      store.setPermission(request.host, request.permission, true);
    }
    request.resolve(granted);

    if (!shown) return;
    if (permissionQueue.length > 0) showPermission();
    else if (!win.isDestroyed()) send('chrome:permission', null);
  }

  // ------------------------------------------------------------ HTTP auth

  /** The one sign-in prompt this window may be showing. */
  let shownAuthPrompt = null;
  let authSeq = 0;

  /**
   * Ask for a login, in the chrome.
   *
   * Chromium delivers a 401 here and waits: the answer decides whether the
   * request is retried with credentials or cancelled. The page never sees the
   * prompt, and its script never sees the password. A second 401 arriving while
   * the bar is up is the same page being told "not yet" — it is cancelled rather
   * than stacking a second question on top of the first.
   */
  const askCredentials = ({ webContents, details, authInfo }) =>
    new Promise((resolve) => {
      const url = details?.url || webContents?.getURL?.() || '';
      const prompt = describeAuth({ url, authInfo });
      if (!prompt || shownAuthPrompt || win.isDestroyed() || webContents?.isDestroyed?.()) {
        resolve(null);
        return;
      }

      const request = { id: `a${++authSeq}`, webContents, resolve };
      // The tab can be closed while the question is on screen: nobody is left
      // to answer it, so it resolves as a cancel instead of leaking a promise
      // and leaving the bar up for a page that no longer exists.
      const giveUp = () => answerAuth(request.id, { cancel: true });
      webContents.once('destroyed', giveUp);
      request.detach = () => webContents.removeListener('destroyed', giveUp);

      shownAuthPrompt = request;
      send('chrome:auth', { id: request.id, ...prompt });
      win.focus();
      chrome.focus();
    });

  /** Settle the prompt: `payload` is the typed pair, or `{ cancel: true }`. */
  function answerAuth(id, payload) {
    const request = shownAuthPrompt;
    if (!request || request.id !== id) return;
    shownAuthPrompt = null;
    request.detach();
    send('chrome:auth', null);

    const credentials = credentialsFrom(payload);
    const alive = request.webContents && !request.webContents.isDestroyed();
    request.resolve(credentials && alive ? credentials : null);

    // The question was asked about a page the user was looking at, so typing
    // belongs back in that page — unless they moved to another tab meanwhile.
    if (alive && tabs.contents === request.webContents) request.webContents.focus();
  }

  /**
   * Offer to become the default browser, once per profile.
   *
   * The question is asked in the chrome rather than as a native dialog: it can be
   * ignored, answered, or found again in the menu, and it never blocks a page
   * from loading. Either answer is written down, because a browser that asked on
   * every start until it was told yes would be worse than one that never asked.
   */
  const maybeAskDefaultBrowser = async () => {
    if (isPrivate || win.isDestroyed() || defaultPromptShown) return;
    if (store.setup().defaultAsked) return;
    // The welcome page asks the same question in its own words, with room to
    // explain it; a bar on top of that would be the same offer twice.
    if (welcomeShowing()) return;
    const manager = getDefaultBrowser();
    // An unpackaged build has no desktop entry to point the system at, so there
    // is nothing honest to ask for yet.
    if (!manager.canSet) return;
    if (await manager.isDefault()) {
      store.markDefaultAsked();
      return;
    }
    if (win.isDestroyed()) return;
    defaultPromptShown = true;
    send('chrome:default-prompt', { name: brand.name });
  };

  /**
   * The menu's "Make Flint the default browser", and the prompt's button.
   *
   * Whatever the platform says, the bar comes down and the outcome is reported:
   * a refusal is the normal case on Windows, where the change is offered in
   * Settings rather than made for the user.
   */
  const makeDefaultBrowser = async () => {
    const manager = getDefaultBrowser();
    send('chrome:default-prompt', null);

    if (!manager.canSet) {
      store.markDefaultAsked();
      notify({
        kind: 'warn',
        message: `Only an installed ${brand.name} can be the default browser`,
      });
      return;
    }

    const done = await setDefaultBrowserOnce();
    if (win.isDestroyed()) return;
    notify(
      done
        ? { kind: 'ok', message: `${brand.name} is now your default browser` }
        : {
            kind: 'warn',
            message: `Could not change the default browser — choose ${brand.name} in your system settings`,
          },
    );
  };

  const printPage = () => {
    const wc = tabs.contents;
    if (!wc || wc.isDestroyed()) return;
    wc.print({}, (success, reason) => {
      if (!success) tabs.notify(`Printing failed: ${reason || 'no printer available'}`);
    });
  };

  const savePageAsPdf = async () => {
    const wc = tabs.contents;
    if (!wc || wc.isDestroyed()) return;
    const suggested = path.join(app.getPath('downloads'), `${printName(tabs.active?.title)}.pdf`);

    let target = suggested;
    if (printTarget) {
      target = await printTarget({ suggested, title: tabs.active?.title ?? '' });
    } else {
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: 'Save as PDF',
        defaultPath: suggested,
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      target = canceled ? null : filePath;
    }
    if (!target || wc.isDestroyed()) return;

    try {
      const data = await wc.printToPDF({ printBackground: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      tabs.notify(`Saved ${path.basename(target)}`);
    } catch (error) {
      tabs.notify(`Could not save the PDF: ${error.message}`);
    }
  };

  // Whether the chrome's menu is down. Escape is arbitrated here because the
  // keystroke is answered before the UI sees it, so this process has to know an
  // overlay is up — otherwise Escape would close the menu *and* stop the load.
  let menuOpen = false;

  const actions = {
    // A new tab starts with the address bar focused, so the first thing typed
    // goes where the user meant it to go.
    newTab: () => {
      tabs.requestAddressFocus();
      tabs.add(undefined, { focusPage: false });
      focusAddress();
    },
    settings: () => openInternal('settings'),
    newPrivateWindow: () => openWindow({ isPrivate: true }),
    closeTab: () => {
      if (tabs.active) tabs.close(tabs.active.id);
    },
    reopenTab: () => {
      if (!reopenClosedTab(null, { isPrivate })) {
        tabs.notify('No recently closed tab to reopen');
      }
    },
    nextTab: () => tabs.cycle(1),
    prevTab: () => tabs.cycle(-1),
    selectIndex: (index) => tabs.selectIndex(index),
    focusAddress,
    find: openFind,
    reload: ({ hard } = {}) => (hard ? tabs.hardReload() : tabs.reload()),
    back: () => tabs.back(),
    forward: () => tabs.forward(),
    stop: () => tabs.stop(),
    /**
     * Escape: close the find bar if it is open, otherwise stop the load. Find
     * lives in this process, so this has to be decided here — the UI never sees
     * the keystroke when focus is inside page content.
     */
    dismiss: () => {
      // Escape answers an open prompt first: it is a question, and "no" is the
      // safe answer to a question you dismiss. That has to include the sign-in
      // bar, which may be on screen with focus in the page rather than in it.
      if (shownPermission) answerPermission(shownPermission.id, 'block');
      else if (shownAuthPrompt) answerAuth(shownAuthPrompt.id, { cancel: true });
      else if (menuOpen) send('chrome:close-menu');
      else if (tabs.findState.open) tabs.stopFind();
      // Fullscreen is a place you can get stuck in without a menu bar, so Escape
      // leaves it once there is no prompt or bar left to answer.
      else if (win.isFullScreen()) win.setFullScreen(false);
      else tabs.stop();
    },
    zoomIn: () => tabs.zoomBy(1),
    zoomOut: () => tabs.zoomBy(-1),
    zoomReset: () => tabs.resetZoom(),
    fullscreen: () => {
      if (!win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
    },
    bookmark: toggleBookmark,
    history: () => openInternal('history'),
    // The clearing itself is a form on the settings page, so this only takes the
    // user to the right card; no keystroke can wipe cookies on its own.
    clearData: () => openInternal('settings', { data: '1' }),
    bookmarks: () => openInternal('bookmarks'),
    addons: () => openInternal('addons'),
    downloads: () => send('chrome:toggle-downloads'),
    print: () => printPage(),
    printToPdf: () => savePageAsPdf(),
    devTools: () => {
      const wc = tabs.contents;
      if (!wc || wc.isDestroyed()) return;
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      else wc.openDevTools({ mode: 'detach' });
    },
    // Alt+E is the menu key everywhere else; the chrome owns the panel, so this
    // only asks it to toggle.
    menu: () => {
      if (win.isDestroyed()) return;
      win.focus();
      chrome.focus();
      send('chrome:toggle-menu');
    },
  };

  /** Messages that describe one window's activity go only to that window. */
  const notify = (toast) => send('chrome:toast', toast);

  /**
   * A normal window's downloads belong to a list every normal window shares, so
   * the toast belongs in all of them; a private window only ever sees its own.
   */
  const downloadNotify = isPrivate
    ? notify
    : (toast) => sendToWindows('chrome:toast', toast, { isPrivate: false });

  /**
   * Remember the open tabs so a restart — or a crash — can pick them up.
   *
   * Every state change schedules one save, so a burst of navigations writes the
   * file once, and a window that closes between two changes is flushed by the
   * close handler rather than losing the last second of browsing.
   */
  let sessionTimer = null;
  const persistSession = () => {
    if (isPrivate || win.isDestroyed()) return;
    const entries = tabs.sessionTabs();
    if (entries.length === 0) return;
    const active = Math.max(
      0,
      tabs.tabs.findIndex((tab) => tab.id === tabs.activeId),
    );
    store.saveSession({ tabs: entries, active });
  };
  const persistSessionSoon = () => {
    if (isPrivate || sessionTimer) return;
    sessionTimer = setTimeout(() => {
      sessionTimer = null;
      persistSession();
    }, 800);
    sessionTimer.unref?.();
  };

  /**
   * Whether the page in front already asks this question, or no page is up yet.
   *
   * The chrome finishes loading before the first tab is added, so "no tab" is a
   * moment to wait rather than a moment to ask: the first tab is either the
   * welcome page, which asks, or an ordinary page, which does not.
   */
  const welcomeShowing = () => {
    if (!tabs || tabs.tabs.length === 0) return true;
    const active = tabs.tabs.find((tab) => tab.id === tabs.activeId);
    const url = active?.view?.webContents.getURL?.() ?? '';
    return typeof url === 'string' && url.startsWith(internalUrl('welcome'));
  };

  const sendState = (state) => {
    send('chrome:state', { ...state, theme: themePayload(store.settings()) });
    if (win.isDestroyed()) return;
    win.setTitle(windowTitle(state.tabs.find((tab) => tab.active)?.title, isPrivate));
    persistSessionSoon();
    // Leaving the welcome page without answering is the moment the bar is the
    // only offer left, so it is asked then rather than at startup.
    maybeAskDefaultBrowser().catch(() => {});
  };

  tabs = new TabManager({
    window: win,
    chromeView,
    session: tabSession,
    background: windowBackground(mode),
    onChange: sendState,
    onContents: (webContents) => attachShortcuts(webContents, actions),
    onVisit: isPrivate ? undefined : (entry) => store.recordVisit(entry),
    isBookmarked: (url) => store.isBookmarked(url),
    isBlockingPaused: (host) => store.isBlockingDisabled(host),
    ready: () => blockerReady,
    zoomFor: (host) => store.siteZoom(host),
    onZoom: (host, factor) => store.setSiteZoom(host, factor),
    favicons,
    onFavicon: (host, data) => send('chrome:favicon', { host, data }),
    onAddressFocus: focusAddress,
    onClosed: (entry) => recordClosedTab(entry, { isPrivate, windowId }),
    isPhishing: (url) => phishingEntryFor(url),
    onSearchSelection: (text) => {
      const chosen = store.settings();
      return searchUrl(text.slice(0, 200), chosen.searchEngine, chosen.searchTemplate);
    },
  });

  attachShortcuts(chrome, actions);

  const onCommand = (event, payload) => {
    // Only this window's browser UI may command this window.
    if (event.sender !== chrome) return;
    if (!payload || typeof payload !== 'object' || typeof payload.cmd !== 'string') return;

    switch (payload.cmd) {
      case 'new-tab':
        tabs.requestAddressFocus();
        tabs.add(undefined, { focusPage: false });
        focusAddress();
        break;
      case 'new-private-window':
        openWindow({ isPrivate: true });
        break;
      case 'close-tab':
        if (Number.isInteger(payload.id)) tabs.close(payload.id);
        break;
      case 'select-tab':
        if (Number.isInteger(payload.id)) tabs.activate(payload.id);
        break;
      case 'suggest': {
        // Local only: history and bookmarks already on this machine. The reply is
        // tagged with the text it answers, so the UI can drop a late one.
        const text = String(payload.text ?? '').slice(0, 200);
        send('chrome:suggestions', {
          query: text.trim(),
          items: buildSuggestions(text, {
            history: store.searchHistory('', 600),
            bookmarks: store.listBookmarks(),
          }),
        });
        break;
      }
      case 'navigate': {
        const settings = store.settings();
        const url = resolveAddressInput(payload.text, {
          engine: settings.searchEngine,
          template: settings.searchTemplate,
        });
        if (url) {
          tabs.navigate(url);
          tabs.contents?.focus();
        }
        break;
      }
      case 'back':
        tabs.back();
        break;
      case 'forward':
        tabs.forward();
        break;
      case 'reload':
        if (payload.hard) tabs.hardReload();
        else tabs.reload();
        break;
      case 'stop':
        tabs.stop();
        break;
      case 'zoom-in':
        tabs.zoomBy(1);
        break;
      case 'zoom-out':
        tabs.zoomBy(-1);
        break;
      case 'zoom-reset':
        tabs.resetZoom();
        break;
      case 'find':
        tabs.findState.open = true;
        tabs.find(String(payload.text ?? '').slice(0, 500), {
          findNext: Boolean(payload.findNext),
          forward: payload.forward !== false,
        });
        break;
      case 'find-stop':
        tabs.stopFind();
        break;
      case 'focus-page':
        tabs.contents?.focus();
        break;
      case 'bookmark':
        toggleBookmark();
        break;
      case 'open-bookmarks':
        openInternal('bookmarks');
        break;
      case 'open-history':
        openInternal('history');
        break;
      case 'open-settings':
        openInternal('settings');
        break;
      case 'open-addons':
        openInternal('addons');
        break;
      case 'open-find':
        openFind();
        break;
      case 'toggle-downloads':
        send('chrome:toggle-downloads');
        break;
      case 'open-clear-data':
        // The clearing itself is a form; this only opens the card it lives on.
        openInternal('settings', { data: '1' });
        break;
      case 'fullscreen':
        if (!win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
        break;
      case 'set-default-browser':
        makeDefaultBrowser();
        break;
      case 'toggle-menu':
        send('chrome:toggle-menu');
        break;
      case 'menu-state':
        menuOpen = payload.open === true;
        break;
      case 'default-prompt-dismissed':
        if (!isPrivate) store.markDefaultAsked();
        send('chrome:default-prompt', null);
        break;
      case 'print':
        printPage();
        break;
      case 'print-pdf':
        savePageAsPdf();
        break;
      case 'permission-answer':
        if (
          typeof payload.id === 'string' &&
          ['allow-once', 'allow-site', 'block'].includes(payload.answer)
        ) {
          answerPermission(payload.id, payload.answer);
        }
        break;
      case 'toggle-mute':
        if (Number.isInteger(payload.id)) tabs.toggleMute(payload.id);
        break;
      case 'auth-answer':
        if (typeof payload.id === 'string' && payload.id) {
          answerAuth(payload.id, {
            username: payload.username,
            password: payload.password,
            cancel: payload.cancel,
          });
        }
        break;
      case 'reopen-closed':
        if (typeof payload.id === 'string' && payload.id) {
          reopenClosedTab(payload.id, { isPrivate });
        }
        break;
      case 'show-download': {
        const record = downloadRecords.get(String(payload.id ?? ''));
        if (record?.savePath && fs.existsSync(record.savePath)) {
          shell.showItemInFolder(record.savePath);
        } else {
          tabs.notify('That file is no longer on disk');
        }
        break;
      }
      case 'clear-downloads':
        for (const record of [...downloadRecords.values()]) {
          if (Boolean(record.private) !== isPrivate) continue; // not this window's list
          if (record.state !== 'progress' && record.state !== 'paused') {
            downloadRecords.delete(record.id);
          }
        }
        pushDownloads();
        persistDownloads();
        break;
      case 'site-settings': {
        const site = hostFromUrl(tabs.contents?.getURL() ?? '');
        if (!site) {
          tabs.notify('Site settings are only available on a web page');
          break;
        }
        openInternal('site', { site });
        break;
      }
      case 'resume-blocking': {
        const site = hostFromUrl(tabs.contents?.getURL() ?? '');
        if (!site) break;
        store.setSiteBlocking(site, true);
        // Requests already allowed on this page are gone and will not be asked
        // for again, so the page is reloaded to show the effect of resuming.
        tabs.contents.reload();
        tabs.notify('Ad blocking resumed for this site');
        break;
      }
      case 'chrome-height': {
        const height = Math.round(Number(payload.height));
        if (Number.isFinite(height) && height > 0 && height < 600) {
          chromeHeight = height;
          // Both owners of that number have to hear it: this one sizes the UI
          // view, the tab manager offsets page content from it. Updating only
          // the first left the page where it was, so an open panel covered the
          // top of the page instead of pushing it down.
          tabs.setChromeHeight(height);
          layout();
        }
        break;
      }
      default:
        break;
    }
  };

  ipcMain.on('chrome:command', onCommand);

  // ---- sessions -------------------------------------------------------------

  if (!preparedSessions.has(tabSession)) {
    preparedSessions.add(tabSession);

    // Extensions have to be loaded before the first page in this session is
    // created, or their content scripts miss the first navigation.
    if (!isPrivate) {
      await getAddonManager().loadEnabled();
    }

    const siteContext = (host) => {
      for (const created of openWindows) {
        for (const tab of created.tabs.tabs) {
          // A sleeping tab has no page and so nothing blocked on it.
          if (!tab.view) continue;
          if (hostFromUrl(tab.view.webContents.getURL()) !== host) continue;
          return {
            blockedHosts: [...tab.blockedHosts.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12)
              .map(([blockedHost, count]) => ({ host: blockedHost, count })),
          };
        }
      }
      return { blockedHosts: [] };
    };

    registerInternalPages(tabSession, {
      store,
      siteContext,
      onChangeSetting: changeSetting,
      // The engine reads its list set once, at startup; the settings page uses
      // this to show a restart only when the stored choice is not the live one.
      activeLists: () => getActiveLists() ?? 'standard',
      // A private window lists no add-ons: Chromium cannot load extensions into a
      // throwaway session, so there is nothing truthful to show there.
      addons: isPrivate ? null : getAddonManager(),
      // The history page can put a closed tab back without the shortcut, in
      // whichever window closed it.
      recentlyClosed: () => closedPayload({ isPrivate }),
      reopenClosed: (id) => reopenClosedTab(id, { isPrivate }),
      favicons,
      version: app.getVersion(),
      // The page cannot call the platform itself; it asks for the same action the
      // menu offers, and gets the answer back in the URL it lands on.
      defaultBrowser: {
        status: async () => {
          const manager = getDefaultBrowser();
          let isDefault = false;
          try {
            isDefault = Boolean(await manager.isDefault());
          } catch {
            isDefault = false;
          }
          return { isDefault, canSet: Boolean(manager.canSet) };
        },
        makeDefault: () => setDefaultBrowserOnce(),
      },
    });

    hardenSession(tabSession, {
      permissionsForSite: (host) => (host ? store.site(host).permissions : null),
      requestPermission: askPermission,
    });

    if (!downloadSessions.has(tabSession)) {
      downloadSessions.add(tabSession);
      setupDownloads(tabSession, {
        installAddon: isPrivate ? undefined : installAddonFromDownload,
        isPrivate,
        notify: downloadNotify,
      });
    }
  }

  // One engine per process, shared by every session; this window only receives
  // block events for its own tabs.
  const unregisterBlockedSink = registerBlockedSink((request) => {
    if (Number.isInteger(request.tabId) && request.tabId > 0) {
      tabs.noteBlocked(request.tabId, request.hostname);
    }
  });

  blockerReady = installBlocker(tabSession, {
    cacheDir: app.getPath('userData'),
    // Read at request time, so flipping the setting applies to the next page
    // rather than the next restart.
    onBefore: (details) =>
      shouldUpgradeRequest(details, { enabled: store.settings().httpsMode !== 'off' }),
    lists: store.settings().adBlockingLists,
    // Global pause, then the per-site one: a site the user paused stays
    // unfiltered without turning blocking off everywhere.
    isEnabled: (details) => {
      if (store.settings().adBlocking === false) return false;
      const pageHost = getPageHost(details.webContentsId);
      return !(pageHost && store.isBlockingDisabled(pageHost));
    },
    isExcepted: (details) => {
      const pageHost = getPageHost(details.webContentsId);
      const requestHost = hostFromUrl(details.url);
      return Boolean(pageHost && requestHost && store.isBlockedHostExcepted(pageHost, requestHost));
    },
  }).catch((error) => {
    console.error(`[${brand.slug}] tracker blocking unavailable:`, error);
  });

  // ---- window lifecycle -----------------------------------------------------

  // Dragging a window fires `resize` and `move` continuously, so the write is
  // debounced and only happens when the rectangle really changed. A private
  // window leaves no trace, and a fullscreen one says nothing about the window
  // someone chose, so it is left alone.
  let geometryTimer = 0;
  const saveGeometry = () => {
    if (isPrivate || win.isDestroyed() || win.isFullScreen()) return;
    // `getNormalBounds` is the rectangle the window would return to, so a
    // maximized window still contributes a useful size, and the flag says to
    // open it maximized again.
    store.saveWindowBounds({ ...win.getNormalBounds(), maximized: win.isMaximized() });
  };
  const rememberGeometry = () => {
    geometryTimer = 0;
    saveGeometry();
  };
  const scheduleGeometry = () => {
    if (isPrivate) return;
    clearTimeout(geometryTimer);
    geometryTimer = setTimeout(rememberGeometry, 400);
    geometryTimer.unref?.();
  };

  win.on('resize', () => {
    layout();
    scheduleGeometry();
  });
  win.on('move', scheduleGeometry);
  // Leaving fullscreen changes the content size on platforms that do not report
  // it as a resize.
  win.on('enter-full-screen', layout);
  win.on('leave-full-screen', layout);
  win.on('close', () => {
    clearTimeout(sessionTimer);
    clearTimeout(geometryTimer);
    // Read the rectangle now: once `closed` fires there is nothing to ask.
    saveGeometry();
    persistSession();
  });
  win.on('closed', () => {
    ipcMain.removeListener('chrome:command', onCommand);
    unregisterBlockedSink();
    // Nobody can answer a prompt in a window that is gone: deny them.
    for (const request of [shownPermission, ...permissionQueue].filter(Boolean)) {
      clearTimeout(request.timer);
      request.resolve(false);
    }
    shownPermission = null;
    permissionQueue.length = 0;
    // Same for a login: a window that is gone can neither show nor answer it.
    if (shownAuthPrompt) {
      shownAuthPrompt.detach();
      shownAuthPrompt.resolve(null);
      shownAuthPrompt = null;
    }
    tabs.destroy();
    if (isPrivate) {
      forgetClosedTabs(windowId);
      tabSession.clearStorageData().catch(() => {});
      tabSession.clearCache().catch(() => {});
    }
  });

  chrome.on('did-finish-load', () => {
    layout();
    sendState(tabs.state());
    send('chrome:downloads', listDownloads({ isPrivate }));
    send('chrome:closed-tabs', closedPayload({ isPrivate }));
    // A reloaded chrome draws its bar hidden again, so an offer it was already
    // given is re-sent rather than asked for a second time.
    if (defaultPromptShown) send('chrome:default-prompt', { name: brand.name });
    // Asked once the chrome can draw it, so a slow start is not spent looking at
    // a question that arrived before the window could show it.
    maybeAskDefaultBrowser().catch(() => {});
    if (process.argv.includes('--dev')) chrome.openDevTools({ mode: 'detach' });
  });

  await chrome.loadFile(CHROME_HTML, { query: isPrivate ? { private: '1' } : {} });

  // A normal window picks up the tabs the last one had open — after a restart or
  // a crash — once per process. Anything else starts on a new tab page.
  const savedSession = !isPrivate && wantsRestore ? store.session() : null;
  // A first run is offered the welcome page rather than a blank tab: it is where
  // the two questions worth asking — the pages you already have, and whether
  // links should come here — are asked once and then left alone.
  const firstRun = !savedSession && wantsRestore && !isPrivate && isFirstRun(store);

  if (firstRun) {
    store.markWelcomed();
    tabs.add(internalUrl('welcome'), { focusPage: false });
    if (show) win.show();
  } else if (savedSession) {
    for (const entry of savedSession.tabs) {
      tabs.add(entry.url, { activate: false, focusPage: false });
    }
    const target = tabs.tabs[Math.min(savedSession.active, tabs.tabs.length - 1)];
    if (target) tabs.activate(target.id, { focus: false });
    if (show) {
      win.show();
      tabs.contents?.focus();
    }
  } else {
    // The first tab is a new tab page, so the address bar is where typing should
    // land — the same place it lands after Ctrl+T.
    tabs.requestAddressFocus();
    tabs.add(undefined, { focusPage: false });
    if (show) {
      win.show();
      focusAddress();
    }
  }
  layout();
  // Maximized is a state the window has to be asked for; the rectangle alone
  // would only make it look like a maximized window without being one.
  if (remembered?.maximized) win.maximize();

  return {
    window: win,
    chrome,
    chromeView,
    tabs,
    blockerReady,
    session: tabSession,
    isPrivate,
    windowId,
    /** True when this window's tabs own that WebContents. */
    ownsContents: (contents) =>
      Boolean(contents) && tabs.tabs.some((tab) => tab.view?.webContents === contents),
    /** The sign-in prompt for one of this window's pages. */
    askCredentials,
  };
}

async function openWindow(options = {}) {
  const created = await createBrowserWindow(options);
  openWindows.add(created);
  created.window.on('closed', () => openWindows.delete(created));
  startSleeper();
  return created;
}

/**
 * Open the address the binary was launched with.
 *
 * The desktop entry passes a link as `%U`, and a running browser is handed one
 * through `second-instance`; both arrive here. Nothing else on the command line
 * is a candidate (see policy.urlFromArgs), so `--dev` and the app path are not
 * mistaken for a page. A normal window is preferred over a private one, because
 * a link opened from another application is not a request for a private window.
 */
function openFromCommandLine(argv = []) {
  const url = urlFromArgs(argv);
  if (!url) return false;

  const windows = [...openWindows];
  const target = windows.find((created) => !created.isPrivate) ?? windows[0];
  if (!target) return false;

  target.tabs.navigate(url);
  if (!target.window.isDestroyed()) {
    if (target.window.isMinimized()) target.window.restore();
    target.window.focus();
  }
  return true;
}

/** "Page — Flint", without repeating the brand on our own pages. */
function windowTitle(pageTitle, isPrivate) {
  if (isPrivate) return `${brand.name} — Private`;
  if (!pageTitle || pageTitle === brand.name) return brand.name;
  return `${pageTitle} — ${brand.name}`;
}

/** Send a message to the chrome UI of every open window. */
function broadcast(channel, payload) {
  for (const created of openWindows) {
    if (!created.chrome.isDestroyed()) created.chrome.send(channel, payload);
  }
}

function windowCount() {
  return BaseWindow.getAllWindows().length;
}

/**
 * A page wants HTTP credentials.
 *
 * Electron cancels every authentication nothing answers, so an unhandled 401 is
 * a router, NAS or intranet site that can be reached but never logged into. The
 * default is stopped unconditionally and the window that owns the page asks;
 * answering `callback()` with nothing is the cancel path.
 */
async function handleAuthentication(event, webContents, details, authInfo, callback) {
  event.preventDefault();

  for (const created of openWindows) {
    if (!created.ownsContents?.(webContents)) continue;

    let credentials = null;
    try {
      credentials = await created.askCredentials({ webContents, details, authInfo });
    } catch (error) {
      console.warn(`[${brand.slug}] sign-in prompt failed:`, error);
    }

    if (credentials) callback(credentials.username, credentials.password);
    else callback();
    return;
  }

  // Nothing in this process is showing that page, so there is nothing to ask.
  callback();
}

function focusExistingWindow() {
  const [existing] = BaseWindow.getAllWindows();
  if (!existing) return false;
  if (existing.isMinimized()) existing.restore();
  existing.focus();
  return true;
}

function flushStore() {
  storeInstance?.flush();
  faviconCacheInstance?.flush();
}

function setupDownloads(ses, { installAddon, isPrivate = false, notify = (toast) => broadcast('chrome:toast', toast) } = {}) {
  ses.on('will-download', (event, item) => {
    const rawName = item.getFilename();
    const url = item.getURL();

    // A package from addons.mozilla.org is installed, not saved. This is the path
    // an "Add to Firefox" button on the add-ons site takes.
    if (installAddon && isAddonPackageUrl(url)) {
      event.preventDefault();
      item.cancel();
      installAddon(url, normalizeDownloadName(rawName));
      return;
    }

    // This browser never hands an executable or a macro document to the OS.
    if (isDangerousDownload(rawName)) {
      event.preventDefault();
      item.cancel();
      const name = normalizeDownloadName(rawName);
      addDownloadRecord({
        id: `d${++downloadSeq}`,
        name,
        host: hostFromUrl(url),
        state: 'blocked',
        reason: 'executable or macro document',
        received: 0,
        total: 0,
        savePath: '',
        startedAt: Date.now(),
        private: isPrivate,
      });
      notify({
        kind: 'danger',
        message: `Blocked download: ${name} (executable or macro document)`,
      });
      return;
    }

    const name = normalizeDownloadName(rawName);
    const directory = app.getPath('downloads');
    let target;
    try {
      fs.mkdirSync(directory, { recursive: true });
      target = uniquePath(directory, name);
    } catch (error) {
      console.error(`[${brand.slug}] download path unavailable:`, error);
      return;
    }

    item.setSavePath(target);

    const record = addDownloadRecord({
      id: `d${++downloadSeq}`,
      name,
      host: hostFromUrl(url),
      state: 'progress',
      received: 0,
      total: item.getTotalBytes(),
      savePath: target,
      startedAt: Date.now(),
      private: isPrivate,
    });

    item.on('updated', (_event, state) => {
      updateDownloadRecord(record.id, {
        received: item.getReceivedBytes(),
        total: item.getTotalBytes(),
        state: state === 'interrupted' ? 'failed' : item.isPaused() ? 'paused' : 'progress',
      });
    });

    item.once('done', async (_event, state) => {
      if (state !== 'completed') {
        settleDownloadRecord(record.id, {
          state: state === 'cancelled' ? 'cancelled' : 'failed',
          received: item.getReceivedBytes(),
          savePath: '',
        });
        if (state === 'interrupted') {
          notify({ kind: 'warn', message: `Download failed: ${name}` });
        }
        return;
      }

      // The extension lied. Read the first bytes and drop the file if it is
      // really an executable or a script.
      const kind = await removeIfExecutable(target);
      if (kind) {
        settleDownloadRecord(record.id, {
          state: 'blocked',
          reason: kind,
          savePath: '',
          received: item.getReceivedBytes(),
        });
        notify({
          kind: 'danger',
          message: `Deleted ${name}: the file is a ${kind}, not what the name claimed`,
        });
        return;
      }

      settleDownloadRecord(record.id, {
        state: 'done',
        savePath: target,
        received: item.getReceivedBytes(),
        total: item.getTotalBytes() || item.getReceivedBytes(),
      });
      notify({ kind: 'ok', message: `Saved ${name}` });
    });
  });
}

function uniquePath(directory, name) {
  const { name: base, ext } = path.parse(name);
  let candidate = path.join(directory, name);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${base} (${counter})${ext}`);
    counter += 1;
  }
  return candidate;
}

// Registered here, not in index.js, so the e2e harness — which boots this module
// without the entry point — goes through the same handler the app does.
app.on('login', handleAuthentication);

module.exports = {
  applySettings,
  broadcast,
  changeSetting,
  createBrowserWindow,
  flushStore,
  focusExistingWindow,
  getAddonManager,
  getStore,
  handleAuthentication,
  openFromCommandLine,
  openWindow,
  refreshTheme,
  setAddonConfirm,
  setDefaultBrowserManager,
  setPrintTarget,
  sweepSleep,
  themePayload,
  windowCount,
};
