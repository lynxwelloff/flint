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
const {
  DEFAULT_ENDPOINT: DEFAULT_ASSISTANT_ENDPOINT,
  listModels,
  normalizeEndpoint,
  runAssistant,
} = require('./assistant');
const profiles = require('./profiles');
const { AddonManager, isAddonPackageUrl } = require('./addons');
const { credentialsFrom, describeAuth } = require('./auth');
const { getActiveLists, installBlocker, registerBlockedSink } = require('./blocker');
const { createDefaultBrowser } = require('./default-browser');
const { InstallerAllowance, markUntrusted, removeIfExecutable } = require('./downloads');
const { FaviconCache } = require('./favicons');
const { shouldUpgradeRequest } = require('./https');
const { tabMenuItems } = require('./menu');
const { buildSuggestions } = require('./omnibox');
const { phishingEntryFor } = require('./phishing');
const {
  registerFingerprintChannel,
  setFingerprintSettingsSource,
} = require('./fingerprint');
const { unsafeUrlFor } = require('./reputation');
const { lookupUrl, safeBrowsingConfigured } = require('./safebrowsing');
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
const { uninstallFlint } = require('./uninstall');
const { attachShortcuts } = require('./shortcuts');
const { resolveShortcuts, shortcutParts } = require('./keybindings');
const { timeoutMs: sleepTimeout, underMemoryPressure } = require('./sleep');
const { Store } = require('./store');
const { DEFAULT_CHROME_HEIGHT, TabManager } = require('./tabs');
const {
  accentHue,
  accentTokens,
  fontStack,
  resolveTheme,
  themeMode,
  windowBackgroundFor,
} = require('./theme');

const CHROME_HTML = path.join(__dirname, '..', 'renderer', 'index.html');
const CHROME_PRELOAD = path.join(__dirname, '..', 'preload', 'chrome.js');
const VERTICAL_HTML = path.join(__dirname, '..', 'renderer', 'vertical.html');
const MENU_HTML = path.join(__dirname, '..', 'renderer', 'menu.html');
const MENU_PRELOAD = path.join(__dirname, '..', 'preload', 'menu.js');
// The page preload asks this channel for the current setting; registering once
// per process keeps a second window from adding a rival `event.returnValue`.
setFingerprintSettingsSource(() => getStore().settings());
registerFingerprintChannel();

const MENU_WIDTH = 324;
const VERTICAL_TABS_WIDTH = 220;
const MENU_HEIGHT = 650;
// The command palette is the same view in a wider, shorter shape: it is a
// search field over the menu's verbs, not a second surface with its own rules.
const PALETTE_WIDTH = 480;
const PALETTE_HEIGHT = 560;
const MENU_GAP = 8;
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
    defaultBrowserInstance = createDefaultBrowser({ isPackaged: app.isPackaged });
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
/** Live DownloadItems by record id, so a running download can be paused or cancelled. */
const downloadItems = new Map();
let downloadSeq = 0;
let downloadPushTimer = null;

/** The single-use permission behind a "Download anyway" row. */
const installerAllowance = new InstallerAllowance();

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

/** A byte count the way a person reads it, for the start page's download line. */
function byteLabel(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** A wait the way a person reads it, for the start page's download line. */
function waitLabel(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s left`;
  if (whole < 3600) {
    return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s left`;
  }
  return `${Math.floor(whole / 3600)}h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')}m left`;
}

function downloadLineText(running) {
  if (running.length === 0) return '';
  if (running.length > 1) return `${running.length} downloads in progress`;
  const record = running[0];
  const total = Number(record.total) || 0;
  const received = Number(record.received) || 0;
  const speed = Number(record.speed) || 0;
  const percent = total > 0 ? `${Math.min(100, Math.round((received / total) * 100))}%` : '';
  return [
    `Downloading ${record.name}`,
    percent,
    speed > 0 ? `${byteLabel(speed)}/s` : '',
    speed > 0 ? waitLabel((total - received) / speed) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Keep a new tab page's download line in step with the panel.
 *
 * Internal pages have no bridge of their own, so the line is written into the
 * element the page already carries. Only tabs showing a new tab page are
 * touched, and only for downloads their own window is allowed to see.
 */
function updateStartDownloadLines() {
  for (const created of openWindows) {
    if (created.chrome.isDestroyed() || created.window.isDestroyed()) continue;
    const text = downloadLineText(
      listDownloads({ isPrivate: created.isPrivate }).filter(
        (record) => record.state === 'progress',
      ),
    );
    for (const tab of created.tabs.tabs) {
      const wc = tab.view?.webContents ?? null;
      if (!wc || wc.isDestroyed()) continue;
      const url = String(wc.getURL?.() ?? '');
      if (!url.startsWith(internalUrl('newtab'))) continue;
      wc.executeJavaScript(
        `(function (text) {
          var line = document.getElementById('start-download');
          if (!line) return;
          line.textContent = text;
          line.hidden = !text;
        })(${JSON.stringify(text)})`,
      ).catch(() => {});
    }
  }
}

function pushDownloads() {
  for (const created of openWindows) {
    if (created.chrome.isDestroyed()) continue;
    created.chrome.send('chrome:downloads', listDownloads({ isPrivate: created.isPrivate }));
  }
  updateStartDownloadLines();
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

/** Drop one record, e.g. the refusal a retry replaces with the real download. */
function forgetDownload(id) {
  if (!downloadRecords.delete(id)) return;
  pushDownloads();
  persistDownloads();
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
    [...downloadRecords.values()]
      .filter(
        (record) =>
          !record.private && record.state !== 'progress' && record.state !== 'paused',
      )
      // The address a refusal can be retried from and the rate it was moving at
      // belong to this session's panel, not to the profile: a row restored after
      // a restart is history, not a live download.
      .map(({ url, canKeep, speed, ...record }) => record),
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
      // A whole window is not a tab the store knows how to keep; it lives as
      // long as the session that could reopen it.
      .filter((tab) => !tab.private && !tab.window)
      .map((tab) => ({ ...tab, trail: savedTrail(tab.trail, budget) })),
  );
}

/** What the UI and the history page need: the trail never leaves this process. */
function closedPayload({ isPrivate = false } = {}) {
  restoreClosedTabs();
  return closedTabs
    .filter((tab) => Boolean(tab.private) === Boolean(isPrivate))
    .map(({ id, url, title, at, window: group }) => ({
      id,
      url,
      title,
      at,
      // How many tabs a window entry brings back; a single tab has none.
      tabs: group ? group.tabs.length : 0,
    }));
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

/**
 * Record a window that closed, so Ctrl+Shift+T can bring the whole thing back.
 *
 * A window whose last tab was the only tab is recorded as that tab: there is no
 * set to restore, and reopening it in the window still on screen is what anyone
 * would expect from closing the last thing they had open.
 */
function recordClosedWindow(snapshot, { windowId = 0, isPrivate = false } = {}) {
  const entries = snapshot?.tabs ?? [];
  if (!entries.length) return;
  if (entries.length === 1) {
    const [tab] = entries;
    recordClosedTab(
      { url: tab.url, title: tab.title, index: 0, trail: tab.trail },
      { isPrivate, windowId },
    );
    return;
  }

  restoreClosedTabs();
  const active = Math.min(Math.max(0, snapshot.activeIndex ?? 0), entries.length - 1);
  closedTabs.unshift({
    id: `w${++closedSeq}`,
    url: entries[active].url,
    title: entries[active].title || `${entries.length} tabs`,
    at: Date.now(),
    index: active,
    trail: null,
    state: null,
    private: Boolean(isPrivate),
    windowId,
    // The one shape in this list that is a whole window rather than a tab.
    window: { tabs: entries, activeIndex: active },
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
async function reopenClosedTab(id = null, { isPrivate = false } = {}) {
  restoreClosedTabs();
  const matches = (tab) => Boolean(tab.private) === Boolean(isPrivate);
  const index = id
    ? closedTabs.findIndex((tab) => tab.id === id && matches(tab))
    : closedTabs.findIndex(matches);
  if (index === -1) return false;

  const [tab] = closedTabs.splice(index, 1);

  // A window comes back as a window, with its tabs in the order they were in, so
  // restoring one is not a handful of tabs dropped into whatever is on screen.
  if (tab.window) {
    persistClosedTabs();
    pushClosedTabs();
    try {
      const created = await openWindow({
        restore: false,
        initialTabs: tab.window.tabs.map((entry) => ({
          url: entry.url,
          title: entry.title,
          pinned: entry.pinned,
          history: entry.trail,
        })),
        activeIndex: tab.window.activeIndex,
      });
      if (!created.window.isDestroyed()) created.window.focus();
      return true;
    } catch {
      // A window that could not be opened restored nothing, so the entry is put
      // back rather than lost.
      closedTabs.splice(index, 0, tab);
      persistClosedTabs();
      pushClosedTabs();
      return false;
    }
  }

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
let themePayloadCache = { key: '', value: null };

function themePayload(settings) {
  // Every state message asks for the theme, but settings and the OS mode change
  // rarely. Resolving custom palettes and shortcuts on each tick was repeated work.
  const key = JSON.stringify([
    settings.theme,
    settings.customThemes,
    settings.accent,
    settings.accentCustom,
    nativeTheme.shouldUseDarkColors,
    settings.density,
    settings.shortcuts,
    settings.searchEngine,
    settings.searchTemplate,
    settings.dnsMode,
    settings.showAddonsButton,
    settings.showSettingsButton,
    settings.showDownloadsButton,
    settings.showClosedButton,
    settings.showHomeButton,
    settings.showBookmarksButton,
    settings.showBookmarksBar,
    settings.showHistoryButton,
    settings.showTabIcons,
    settings.showAllTabCloseButtons,
    settings.roundedTabs,
    settings.reduceMotion,
    settings.fontFamily,
    settings.verticalTabs === true,
  ]);
  if (key === themePayloadCache.key && themePayloadCache.value) return themePayloadCache.value;
  const resolved = resolveTheme(
    settings.theme,
    settings.customThemes,
    nativeTheme.shouldUseDarkColors,
  );
  // A custom engine is named after the host it searches, so the address bar
  // placeholder says the truth in both cases.
  const custom = settings.searchEngine === 'custom' && isSearchTemplate(settings.searchTemplate);
  const engine = SEARCH_ENGINES[settings.searchEngine] ?? SEARCH_ENGINES.duckduckgo;
  const searchLabel = custom
    ? hostFromUrl(settings.searchTemplate.replace('%s', '')) || engine.label
    : engine.label;
  const payload = {
    theme: settings.theme,
    themeLabel: resolved.label,
    mode: resolved.mode,
    surfaces: resolved.surfaces,
    background: resolved.surfaces['--bg'],
    density: settings.density,
    accent: settings.accent,
    accentTokens: accentTokens(
      resolved.mode,
      settings.accent,
      settings.accentCustom,
      resolved.surfaces,
    ),
    // The chrome's own tooltips must show the live binding, not the default a
    // remap left behind.
    shortcuts: Object.fromEntries(
      [...resolveShortcuts(settings.shortcuts).specs].map(([id, spec]) => [
        id,
        shortcutParts(spec).join('+'),
      ]),
    ),
    searchEngine: settings.searchEngine,
    searchLabel,
    dnsMode: settings.dnsMode,
    showAddonsButton: settings.showAddonsButton,
    showSettingsButton: settings.showSettingsButton,
    showDownloadsButton: settings.showDownloadsButton,
    showClosedButton: settings.showClosedButton,
    showHomeButton: settings.showHomeButton,
    showBookmarksButton: settings.showBookmarksButton,
    showBookmarksBar: settings.showBookmarksBar,
    showHistoryButton: settings.showHistoryButton,
    showTabIcons: settings.showTabIcons,
    showAllTabCloseButtons: settings.showAllTabCloseButtons,
    roundedTabs: settings.roundedTabs,
    reduceMotion: settings.reduceMotion,
    fontFamily: settings.fontFamily,
    fontStack: fontStack(settings.fontFamily),
    verticalTabs: settings.verticalTabs === true,
  };
  themePayloadCache = { key, value: payload };
  return payload;
}

/** Push the current theme to every open window, e.g. when the OS flips mode. */
function refreshTheme() {
  const payload = themePayload(getStore().settings());
  broadcast('chrome:settings', payload);
  for (const created of openWindows) {
    if (!created.window.isDestroyed()) {
      created.window.setBackgroundColor(payload.background);
      created.chromeView.setBackgroundColor(payload.background);
      created.tabs.setBackground(payload.background);
      const side = created.getSidebar?.();
      if (side && !side.webContents.isDestroyed()) {
        side.webContents.send('chrome:settings', payload);
      }
      const menu = created.getMenuView?.();
      if (menu && !menu.webContents.isDestroyed()) menu.setBackgroundColor(payload.background);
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
  const source = themeMode(settings.theme, settings.customThemes);
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  if (dns) configureEncryptedDns({ mode: settings.dnsMode });
  // Dictionaries are session-wide, so this takes effect in open tabs too.
  for (const created of openWindows) {
    try {
      created.session.setSpellCheckerEnabled(settings.spellcheck);
    } catch {
      /* a window on its way out */
    }
    // The reading font is a page style, so it is re-applied to every open tab
    // rather than waiting for the next navigation.
    created.tabs.setPageFont(fontStack(settings.fontFamily));
    // Creating or hiding the rail is a window operation, not a page reload, so
    // the setting takes effect in the open windows too.
    created.setVerticalTabs?.(settings.verticalTabs === true);
  }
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

async function createBrowserWindow({
  show = true,
  isPrivate = false,
  restore = null,
  initialTabs = null,
  activeIndex = 0,
  windowPlacement = null,
} = {}) {
  const store = getStore();
  const settings = store.settings();
  const profileName = profiles.currentProfile().name;
  // Only the first normal window is offered the saved session; a second window
  // opened by hand should not be a duplicate of the first. The startup choice
  // decides whether that first window restores at all. A tear-off already says
  // exactly which tab to open, so it ignores both.
  const wantsRestore = initialTabs?.length
    ? false
    : restore ??
      (isPrivate ? false : !sessionRestored && settings.startupMode === 'restore');
  if (!isPrivate && restore !== true) sessionRestored = true;
  const windowId = ++windowSeq;
  restoreDownloads();
  restoreClosedTabs();
  const background = windowBackgroundFor(
    settings.theme,
    settings.customThemes,
    nativeTheme.shouldUseDarkColors,
  );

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
  const placement = windowPlacement ?? rememberedPlacement(remembered);

  const win = new BaseWindow({
    width: 1280,
    height: 860,
    ...placement,
    minWidth: 720,
    minHeight: 480,
    show: false,
    backgroundColor: background,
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
  chromeView.setBackgroundColor(background);
  win.contentView.addChildView(chromeView);
  const chrome = chromeView.webContents;

  hardenSession(chrome.session);
  chrome.setWindowOpenHandler(() => ({ action: 'deny' }));
  chrome.on('will-navigate', (event) => event.preventDefault());

  let chromeHeight = DEFAULT_CHROME_HEIGHT;
  let verticalTabs = settings.verticalTabs === true;
  let sideView = null;
  let tabs;
  let blockerReady = Promise.resolve();
  let menuView = null;
  /** Which surface the menu view is currently showing: the menu or the palette. */
  let menuMode = 'menu';
  /** The query the menu view was last loaded with, so an unchanged menu can be shown without reloading. */
  let menuQuery = null;
  /** The in-flight menu load, so an early open can wait for it instead of starting another. */
  let menuLoading = null;
  let menuLoadToken = 0;
  /** True while one of the toolbar panels (shield, downloads, recently closed) is open. */
  let chromePanelOpen = false;

  const send = (channel, payload) => {
    if (!chrome.isDestroyed()) chrome.send(channel, payload);
  };

  // A toolbar panel is a popover: focus moving to the page, the menu or another
  // window is a dismissal, like a click outside it. The page's click never
  // reaches the chrome's own document, so the blur has to be seen here.
  chrome.on('blur', () => {
    if (!chromePanelOpen) return;
    chromePanelOpen = false;
    send('chrome:close-panels');
  });

  const sendSidebar = (channel, payload) => {
    const side = sideView?.webContents;
    if (side && !side.isDestroyed()) side.send(channel, payload);
  };

  /**
   * The vertical rail is its own view because it runs the full window height,
   * while the toolbar stays in the chrome view at the top of the page column.
   * It gets the same bridge and the same in-memory session as the chrome; it is
   * not page content and has no access to page webContents.
   */
  const ensureSidebar = () => {
    if (sideView) return sideView;
    sideView = new WebContentsView({
      webPreferences: secureWebPreferences({
        preload: CHROME_PRELOAD,
        partition: brand.chromePartition,
        backgroundThrottling: false,
      }),
    });
    sideView.setBackgroundColor(background);
    const wc = sideView.webContents;
    hardenSession(wc.session);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event) => event.preventDefault());
    wc.on('did-finish-load', () => {
      sendSidebar('chrome:settings', themePayload(store.settings()));
      if (tabs) sendSidebar('chrome:state', {
        ...tabs.state(),
        windowId,
        theme: themePayload(store.settings()),
        profile: profileName,
        isPrivate,
      });
    });
    win.contentView.addChildView(sideView);
    wc.loadFile(VERTICAL_HTML).catch((error) => {
      console.error(`[${brand.slug}] vertical tabs failed to load:`, error);
    });
    return sideView;
  };

  const applyVerticalTabs = (enabled) => {
    const wanted = enabled === true;
    if (wanted === verticalTabs) return;
    verticalTabs = wanted;
    if (wanted) {
      const view = ensureSidebar();
      view.setVisible(true);
    } else if (sideView) {
      sideView.setVisible(false);
    }
    layout();
  };

  const layout = () => {
    if (win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    const side = verticalTabs ? VERTICAL_TABS_WIDTH : 0;
    chromeView.setBounds({
      x: side,
      y: 0,
      width: Math.max(0, width - side),
      height: chromeHeight,
    });
    if (sideView) {
      sideView.setBounds({ x: 0, y: 0, width: VERTICAL_TABS_WIDTH, height });
      sideView.setVisible(verticalTabs);
    }
    tabs.setChromeLeft(side);
    tabs.layout();
    if (menuView) {
      const palette = menuMode === 'palette';
      const menuWidth = Math.min(
        palette ? PALETTE_WIDTH : MENU_WIDTH,
        Math.max(0, width - side),
      );
      menuView.setBounds({
        // The menu hangs from the button that opened it; the palette is a
        // search surface, so it sits in the middle of the window instead.
        x: palette
          ? side + Math.max(0, Math.floor((width - side - menuWidth) / 2))
          : Math.max(side, width - menuWidth - MENU_GAP),
        y: chromeHeight + 4,
        width: menuWidth,
        height: Math.max(
          0,
          Math.min(palette ? PALETTE_HEIGHT : MENU_HEIGHT, height - chromeHeight - MENU_GAP),
        ),
      });
    }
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

  /**
   * The tab search panel is drawn by the chrome, so this only brings that view
   * forward and asks it to open: typing the filter has to land in the input.
   */
  const openTabSearch = () => {
    if (win.isDestroyed()) return;
    win.focus();
    chrome.focus();
    send('chrome:open-tab-search');
  };

  const openInternal = (page, params) => {
    const id = tabs.add(internalUrl(page, params));
    win.focus();
    return id;
  };

  /** The address the bookmark editor is open for, so a save lands on that page. */
  let bookmarkEditorUrl = '';

  /**
   * Ask for the bookmark's name and folder before it is saved. Choosing a group
   * is part of saving, not a trip to the bookmarks page afterwards, and the same
   * panel edits an existing bookmark instead of silently removing it.
   */
  const editBookmark = () => {
    const url = tabs.contents?.getURL() ?? '';
    if (!isWebUrl(url)) {
      tabs.notify('Only web pages can be bookmarked');
      return;
    }
    const existing = store.bookmarkFor(url);
    bookmarkEditorUrl = url;
    // The row is drawn by the chrome, so that view takes focus: the name it
    // selects on opening has to be the field the next keystroke lands in.
    win.focus();
    chrome.focus();
    send('chrome:bookmark-editor', {
      url,
      title: existing?.title ?? (tabs.active?.title || hostFromUrl(url)),
      folderId: existing?.folderId ?? '',
      bookmarked: Boolean(existing),
      folders: store.listFolders().map((folder) => ({ id: folder.id, name: folder.name })),
    });
  };

  /**
   * Save what the editor holds. A name typed into the folder field is made first,
   * so "new folder" and "save" are one action rather than two dialogs.
   */
  const saveBookmark = (payload) => {
    if (!isWebUrl(bookmarkEditorUrl)) return;
    let folderId = String(payload?.folderId ?? '');
    const newFolder = String(payload?.newFolder ?? '').trim();
    if (newFolder) {
      const folder = store.addFolder(newFolder);
      if (folder) folderId = folder.id;
    }
    const title = String(payload?.title ?? '');
    const existing = store.bookmarkFor(bookmarkEditorUrl);
    const saved = existing
      ? store.updateBookmark(existing.id, { title, folderId })
      : store.addBookmark({ url: bookmarkEditorUrl, title, folderId });
    if (!saved) {
      tabs.notify('Only web pages can be bookmarked');
      return;
    }
    broadcastBookmarks();
    sendState(tabs.state());
    const folder = store.listFolders().find((entry) => entry.id === saved.folderId);
    tabs.notify(folder ? `Saved in ${folder.name}` : 'Bookmarked');
  };

  const removeBookmarkedPage = () => {
    if (!isWebUrl(bookmarkEditorUrl)) return;
    const existing = store.bookmarkFor(bookmarkEditorUrl);
    if (!existing) return;
    store.removeBookmark(existing.id);
    broadcastBookmarks();
    sendState(tabs.state());
    tabs.notify('Bookmark removed');
  };

  // ------------------------------------------------------------ assistant

  /** Conversation state for this window's assistant panel. */
  const assistant = {
    entries: [],
    history: [],
    busy: false,
    controller: null,
  };

  const sendAssistant = () => {
    send('chrome:assistant', {
      entries: assistant.entries.slice(-80),
      busy: assistant.busy,
    });
  };

  const pushAssistantEntry = (entry) => {
    assistant.entries.push(entry);
    if (assistant.entries.length > 120) assistant.entries.splice(0, assistant.entries.length - 120);
  };

  const assistantPageContext = () => {
    const state = tabs.state();
    return {
      page: state.active ? { url: state.active.url, title: tabs.active?.title || '' } : null,
      tabs: state.tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        url: tab.url,
        active: tab.active,
      })),
    };
  };

  /** Run one validated assistant action against this window. */
  const runAssistantAction = async (type, args = {}) => {
    const settings = store.settings();
    const text = (value, max = 2000) => String(value ?? '').trim().slice(0, max);
    const activeContents = () => {
      const wc = tabs.contents;
      return wc && !wc.isDestroyed() ? wc : null;
    };
    switch (type) {
      case 'open_url': {
        const url = text(args.url);
        if (!isWebUrl(url)) return { ok: false, error: 'Not a valid http(s) web address' };
        tabs.navigate(url);
        tabs.contents?.focus();
        return { ok: true, url };
      }
      case 'search': {
        const query = text(args.query, 500);
        if (!query) return { ok: false, error: 'The search query is empty' };
        const url = resolveAddressInput(query, {
          engine: settings.searchEngine,
          template: settings.searchTemplate,
        });
        if (!url) return { ok: false, error: 'Could not build a search address' };
        tabs.navigate(url);
        return { ok: true, url };
      }
      case 'new_tab': {
        const raw = text(args.url);
        if (!raw) {
          actions.newTab();
          return { ok: true };
        }
        const url = resolveAddressInput(raw, {
          engine: settings.searchEngine,
          template: settings.searchTemplate,
        });
        const id = tabs.add(url || undefined);
        return { ok: true, tabId: id, url };
      }
      case 'list_tabs': {
        return {
          ok: true,
          tabs: tabs.state().tabs.map((tab) => ({
            id: tab.id,
            title: tab.title,
            url: tab.url,
            active: tab.active,
          })),
        };
      }
      case 'switch_tab': {
        const id = Number(args.id);
        if (!Number.isInteger(id) || !tabs.tabs.some((tab) => tab.id === id)) {
          return { ok: false, error: 'No open tab has that id' };
        }
        tabs.activate(id);
        return { ok: true, tabId: id };
      }
      case 'close_tab': {
        const state = tabs.state();
        const id = args.id === undefined || args.id === null ? state.active?.id : Number(args.id);
        if (!Number.isInteger(id) || !tabs.tabs.some((tab) => tab.id === id)) {
          return { ok: false, error: 'No open tab has that id' };
        }
        tabs.close(id);
        return { ok: true, tabId: id };
      }
      case 'back':
        tabs.back();
        return { ok: true };
      case 'forward':
        tabs.forward();
        return { ok: true };
      case 'reload':
        tabs.reload();
        return { ok: true };
      case 'open_page': {
        const page = text(args.page, 30);
        if (page === 'downloads') {
          send('chrome:toggle-downloads');
          return { ok: true };
        }
        if (!['newtab', 'history', 'bookmarks', 'settings', 'addons', 'about'].includes(page)) {
          return { ok: false, error: 'Unknown internal page' };
        }
        openInternal(page);
        return { ok: true, page };
      }
      case 'read_page': {
        const wc = activeContents();
        const url = wc?.getURL() ?? '';
        if (!wc || !isWebUrl(url)) {
          return { ok: false, error: 'No web page is open in the active tab' };
        }
        const data = await wc.executeJavaScript(
          `(() => ({
            title: document.title,
            url: location.href,
            text: (document.body && document.body.innerText ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 6000)
          }))()`,
          false,
        );
        return { ok: true, ...data };
      }
      case 'read_links': {
        const wc = activeContents();
        const url = wc?.getURL() ?? '';
        if (!wc || !isWebUrl(url)) {
          return { ok: false, error: 'No web page is open in the active tab' };
        }
        const links = await wc.executeJavaScript(
          `(() => {
            const seen = new Set();
            const out = [];
            for (const node of document.querySelectorAll('a[href]')) {
              const label = (node.innerText || node.getAttribute('aria-label') || node.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
              let href = '';
              try { href = new URL(node.href, location.href).href; } catch { continue; }
              if (!/^https?:/i.test(href) || seen.has(href)) continue;
              seen.add(href);
              out.push({ text: label || href, url: href });
              if (out.length >= 40) break;
            }
            return out;
          })()`,
          false,
        );
        return { ok: true, links: Array.isArray(links) ? links : [] };
      }
      case 'fill_field': {
        const wc = activeContents();
        if (!wc || !isWebUrl(wc.getURL() ?? '')) {
          return { ok: false, error: 'No web page is open in the active tab' };
        }
        const needle = text(args.label ?? args.name ?? args.placeholder, 200);
        const value = String(args.text ?? '').slice(0, 4000);
        if (!needle) return { ok: false, error: 'No field label given' };
        const filled = await wc.executeJavaScript(
          `(() => {
            const needle = ${JSON.stringify(needle)}.toLowerCase();
            // Secrets and payment details are never typed by the assistant: page
            // text is untrusted and can try to steer the model. The main
            // process checks this here, not only in the prompt.
            const sensitive = (el) => {
              if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password') return true;
              const auto = (el.getAttribute('autocomplete') || '').toLowerCase();
              return /(?:^|\\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(?:\\s|$)/.test((" " + auto + " ").trim());
            };
            const fields = [...document.querySelectorAll('input, textarea, [contenteditable="true"]')].filter((el) => {
              if (el.disabled || el.readOnly) return false;
              if (el.tagName === 'INPUT') {
                const type = (el.getAttribute('type') || 'text').toLowerCase();
                if (['hidden', 'file', 'submit', 'button', 'checkbox', 'radio', 'image', 'reset'].includes(type)) return false;
              }
              const labels = el.labels ? [...el.labels].map((l) => l.innerText || '').join(' ') : '';
              const hint = [el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || '', el.getAttribute('name') || '', el.id || '', labels].join(' ').toLowerCase();
              return hint.includes(needle);
            });
            const el = fields[0];
            if (!el) return { found: false };
            const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id || 'field').slice(0, 80);
            if (sensitive(el)) return { found: true, blocked: true, field: label };
            el.scrollIntoView({ block: 'center' });
            el.focus();
            const text = ${JSON.stringify(value)};
            if (el.isContentEditable) {
              el.textContent = text;
            } else {
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, text); else el.value = text;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { found: true, blocked: false, field: label };
          })()`,
          false,
        );
        if (!filled || !filled.found) {
          return { ok: false, error: 'No visible input field matches that label' };
        }
        if (filled.blocked) {
          return { ok: false, error: 'The assistant does not type into password or payment fields' };
        }
        return { ok: true, field: filled.field };
      }
      case 'scroll_page': {
        const wc = activeContents();
        if (!wc || !isWebUrl(wc.getURL() ?? '')) {
          return { ok: false, error: 'No web page is open in the active tab' };
        }
        const direction = text(args.direction, 10).toLowerCase();
        const ratio = { up: -0.8, down: 0.8, top: null, bottom: null }[direction];
        if (!(direction in { up: 1, down: 1, top: 1, bottom: 1 })) {
          return { ok: false, error: 'Direction must be up, down, top or bottom' };
        }
        await wc.executeJavaScript(
          `(() => {
            const dir = ${JSON.stringify(direction)};
            if (dir === 'top') window.scrollTo({ top: 0 });
            else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight });
            else window.scrollBy({ top: window.innerHeight * ${JSON.stringify(ratio)} });
            return true;
          })()`,
          false,
        );
        return { ok: true, direction };
      }
      case 'click_text': {
        const wc = activeContents();
        if (!wc || !isWebUrl(wc.getURL() ?? '')) {
          return { ok: false, error: 'No web page is open in the active tab' };
        }
        const needle = text(args.text, 200);
        if (!needle) return { ok: false, error: 'No text given to click' };
        const clicked = await wc.executeJavaScript(
          `(() => {
            const needle = ${JSON.stringify(needle)}.toLowerCase();
            const nodes = [...document.querySelectorAll('a, button, [role="button"], summary, input[type="submit"]')];
            const el = nodes.find((node) => {
              const label = (node.innerText || node.value || node.getAttribute('aria-label') || '').toLowerCase();
              return !node.disabled && label.includes(needle);
            });
            if (!el) return false;
            el.scrollIntoView({ block: 'center' });
            el.click();
            return true;
          })()`,
          false,
        );
        return clicked
          ? { ok: true, clicked: needle }
          : { ok: false, error: 'No visible link or button with that text' };
      }
      case 'bookmark_page': {
        const wc = activeContents();
        const url = wc?.getURL() ?? '';
        if (!wc || !isWebUrl(url)) {
          return { ok: false, error: 'Only web pages can be bookmarked' };
        }
        if (store.bookmarkFor(url)) return { ok: true, already: true };
        const title = wc.getTitle() || tabs.active?.title || hostFromUrl(url);
        const saved = store.addBookmark({ url, title });
        if (!saved) return { ok: false, error: 'Could not save the bookmark' };
        broadcastBookmarks();
        sendState(tabs.state());
        return { ok: true, title: saved.title };
      }
      case 'list_bookmarks': {
        return {
          ok: true,
          bookmarks: store
            .listBookmarks(text(args.query, 200))
            .slice(0, 30)
            .map((bookmark) => ({ title: bookmark.title, url: bookmark.url })),
        };
      }
      case 'search_history': {
        return {
          ok: true,
          entries: store
            .searchHistory(text(args.query, 200), 15)
            .map((entry) => ({ title: entry.title, url: entry.url })),
        };
      }
      default:
        return { ok: false, error: `Unknown action: ${text(type, 40)}` };
    }
  };

  const assistantAsk = async (rawText) => {
    const userText = String(rawText ?? '').trim().slice(0, 4000);
    if (!userText || assistant.busy) return;
    pushAssistantEntry({ kind: 'user', text: userText });
    assistant.busy = true;
    assistant.controller = new AbortController();
    sendAssistant();

    const settings = store.settings();
    const endpoint =
      normalizeEndpoint(settings.assistantEndpoint) || DEFAULT_ASSISTANT_ENDPOINT;
    try {
      let model = settings.assistantModel;
      if (!model) {
        const models = await listModels(endpoint, assistant.controller.signal);
        model = models[0] || '';
      }
      if (!model) {
        throw new Error(
          'No local model is configured. Start Ollama, pull a model, and name it in Settings.',
        );
      }
      const result = await runAssistant({
        endpoint,
        model,
        history: assistant.history,
        userText,
        execute: runAssistantAction,
        context: assistantPageContext(),
        signal: assistant.controller.signal,
        onStep: (step) => {
          pushAssistantEntry({
            kind: step.kind,
            text: step.text,
            ...(step.kind === 'action' ? { ok: step.ok !== false } : {}),
          });
          sendAssistant();
        },
      });
      assistant.history = result.history;
    } catch (error) {
      const stopped = assistant.controller?.signal?.aborted === true;
      pushAssistantEntry({
        kind: 'error',
        text: stopped
          ? 'Stopped.'
          : String(error?.message || error || 'The assistant could not run'),
      });
    } finally {
      assistant.busy = false;
      assistant.controller = null;
      sendAssistant();
    }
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
    // A private window never writes a site exception into the normal profile:
    // the host would then be remembered there after the private window closes.
    // In a private window "allow for this site" applies to this request only.
    if (granted && answer === 'allow-site' && !isPrivate) {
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
   * Whatever the desktop says, the bar comes down and the outcome is reported:
   * a refusal is a desktop that did not keep the entry, and reporting it as
   * success would leave the user wondering why links still open elsewhere.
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

  // Tab search can be open while the page has focus (the panel stays up when
  // the user clicks through to the page), so Escape has to be arbitrated here.
  let tabSearchOpen = false;

  const actions = {
    // A new tab starts with the address bar focused, so the first thing typed
    // goes where the user meant it to go.
    newTab: () => {
      const afterCurrent = getStore().settings().newTabPosition === 'after-current';
      const index =
        afterCurrent && tabs.active
          ? tabs.tabs.findIndex((tab) => tab.id === tabs.active.id) + 1
          : null;
      tabs.requestAddressFocus();
      tabs.add(undefined, { focusPage: false, index });
      focusAddress();
    },
    home: () => {
      const url = getStore().settings().homepage;
      tabs.navigate(url || internalUrl('newtab'));
    },
    settings: () => openInternal('settings'),
    newPrivateWindow: () => openWindow({ isPrivate: true }),
    closeTab: () => {
      if (tabs.active) tabs.close(tabs.active.id);
    },
    reopenTab: () => {
      reopenClosedTab(null, { isPrivate }).then((reopened) => {
        if (!reopened) tabs.notify('No recently closed tab to reopen');
      });
    },
    nextTab: () => tabs.cycle(1),
    prevTab: () => tabs.cycle(-1),
    selectIndex: (index) => tabs.selectIndex(index),
    moveTab: (delta) => tabs.move(tabs.activeId, delta),
    togglePin: () => {
      if (tabs.active) tabs.setPinned(tabs.active.id, !tabs.active.pinned);
    },
    tabSearch: openTabSearch,
    focusAddress,
    find: openFind,
    /** @param {{hard?: boolean}} [options] */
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
      else if (menuOpen) hideMenu({ focusPage: true });
      else if (tabSearchOpen) {
        // The chrome draws it, but Escape can arrive while a page has focus;
        // closing it should also put typing back in the page.
        send('chrome:close-tab-search');
        tabs.contents?.focus();
      } else if (tabs.findState.open) tabs.stopFind();
      // A toolbar panel closes on Escape before Escape reaches "stop loading".
      // With focus in the chrome the UI closes it itself and keeps focus on
      // its button; with focus in the page that keystroke never arrives there.
      else if (chromePanelOpen) {
        chromePanelOpen = false;
        if (!chrome.isFocused()) send('chrome:close-panels');
      }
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
    bookmark: editBookmark,
    history: () => openInternal('history'),
    // The clearing itself is a form on the settings page, so this only takes the
    // user to the right card; no keystroke can wipe cookies on its own.
    clearData: () => openInternal('settings', { data: '1' }),
    bookmarks: () => openInternal('bookmarks'),
    addons: () => openInternal('addons'),
    assistant: () => send('chrome:toggle-assistant'),
    downloads: () => send('chrome:toggle-downloads'),
    print: () => printPage(),
    printToPdf: () => savePageAsPdf(),
    devTools: () => {
      const wc = tabs.contents;
      if (!wc || wc.isDestroyed()) return;
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      else wc.openDevTools({ mode: 'detach' });
    },
    // Alt+E is the menu key everywhere else.
    menu: () => showBrowserMenu(),
    // The palette runs the same verb list the menu does; it only adds a search
    // field, so a command that is not in the menu cannot be run from here.
    palette: () => showCommandPalette(),
  };

  /** Messages that describe one window's activity go only to that window. */
  const notify = (toast) => send('chrome:toast', toast);

  /**
   * The browser menu lives in a small WebContentsView pinned to the right of the
   * toolbar. It is a sibling of the page view, so it floats above the page; the
   * chrome's own height never changes, and the page does not move down.
   */
  const BROWSER_MENU_ACTIONS = {
    'new-tab': actions.newTab,
    'reopen-tab': () => actions.reopenTab(),
    home: () => actions.home(),
    'search-tabs': openTabSearch,
    'new-private-window': actions.newPrivateWindow,
    history: () => openInternal('history'),
    bookmarks: () => openInternal('bookmarks'),
    downloads: () => send('chrome:toggle-downloads'),
    find: openFind,
    'zoom-in': () => tabs.zoomBy(1),
    'zoom-out': () => tabs.zoomBy(-1),
    'zoom-reset': () => tabs.resetZoom(),
    fullscreen: () => {
      if (!win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
    },
    print: printPage,
    'print-pdf': savePageAsPdf,
    'clear-data': () => openInternal('settings', { data: '1' }),
    'set-default': makeDefaultBrowser,
    addons: () => openInternal('addons'),
    assistant: () => send('chrome:toggle-assistant'),
    about: () => openInternal('about'),
    settings: () => openInternal('settings'),
    quit: () => app.quit(),
  };

  let menuOpen = false;
  /**
   * A blur hides the menu after a short pause. The click that took focus away
   * usually arrives in that window: if it was the menu button, it can close the
   * menu itself, instead of hiding it and immediately opening it again.
   */
  let menuBlurTimer = null;
  /** When the current menu was opened, so the opening click's blur is ignored. */
  let menuShownAt = 0;

  const hideMenu = ({ focusPage = false } = {}) => {
    clearTimeout(menuBlurTimer);
    menuBlurTimer = null;
    if (!menuOpen) return;
    menuOpen = false;
    menuView?.setVisible(false);
    if (focusPage) tabs.contents?.focus();
  };

  const ensureMenuView = () => {
    if (menuView && !menuView.webContents.isDestroyed()) return menuView;
    // A fresh view has no loaded menu yet.
    menuQuery = null;
    menuLoading = null;
    menuView = new WebContentsView({
      webPreferences: secureWebPreferences({
        preload: MENU_PRELOAD,
        partition: brand.chromePartition,
        backgroundThrottling: false,
      }),
    });
    menuView.setBackgroundColor(background);
    menuView.setVisible(false);
    const contents = menuView.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    // A click on the page or the toolbar takes focus away from the menu. The
    // click is the dismissal, so focus must stay where the user put it.
    contents.on('blur', () => {
      // The press that opens the menu can move focus through the chrome before
      // the menu gets it, which arrives here as a blur. Ignore that transient
      // loss; a real click elsewhere happens after the window is settled.
      if (!menuOpen || !win.isFocused() || Date.now() - menuShownAt < 500) return;
      clearTimeout(menuBlurTimer);
      menuBlurTimer = setTimeout(hideMenu, 220);
    });
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = typeof input.key === 'string' ? input.key.toLowerCase() : '';
      const mod = input.control;
      if (input.key === 'Escape' || (input.alt && key === 'e')) {
        event.preventDefault();
        hideMenu({ focusPage: true });
        return;
      }
      // The palette chord works while the field has focus, so it is both the way
      // in and the way back to the menu's own keystrokes.
      if (mod && input.shift && key === 'y') {
        event.preventDefault();
        openMenu('palette');
      }
    });
    win.contentView.addChildView(menuView);
    layout();
    return menuView;
  };

  /** The query values the menu view needs for one mode. */
  const menuQueryFor = (mode) => {
    const settings = getStore().settings();
    // The menu shows the binding that is actually live, including a remap.
    const shortcutLabels = Object.fromEntries(
      [...resolveShortcuts(settings.shortcuts).specs].map(([id, spec]) => [
        id,
        shortcutParts(spec),
      ]),
    );
    const resolved = resolveTheme(
      settings.theme,
      settings.customThemes,
      nativeTheme.shouldUseDarkColors,
    );
    return {
      zoom: String(Math.round(Number(tabs.active?.zoom ?? 1) * 100)),
      accent: accentHue(settings.accent, settings.accentCustom),
      surfaceTokens: JSON.stringify(resolved.surfaces),
      accentTokens: JSON.stringify(
        accentTokens(resolved.mode, settings.accent, settings.accentCustom, resolved.surfaces),
      ),
      font: fontStack(settings.fontFamily),
      shortcuts: JSON.stringify(shortcutLabels),
      palette: mode === 'palette' ? '1' : '0',
    };
  };

  const loadMenuView = (view, query) => {
    const token = ++menuLoadToken;
    menuQuery = query;
    menuLoading = view.webContents
      .loadFile(MENU_HTML, { query })
      .then(() => {
        if (token !== menuLoadToken) return;
        menuLoading = null;
        if (menuOpen && !view.webContents.isDestroyed()) view.webContents.focus();
      })
      .catch(() => {
        if (token !== menuLoadToken) return;
        menuLoading = null;
        menuQuery = null;
        hideMenu();
      });
    return menuLoading;
  };

  /**
   * Open the menu view in one of its two modes, or close it when that mode is
   * already showing. The button, Alt+E and the palette chord each toggle the
   * surface they own; switching from one to the other reloads the same view
   * with a different query, so there is one bridge and one verb list.
   */
  const openMenu = (mode = 'menu') => {
    if (win.isDestroyed()) return;
    if (menuOpen && menuMode === mode) {
      hideMenu({ focusPage: true });
      return;
    }
    // A pending blur from the previous close must not fire into this opening.
    clearTimeout(menuBlurTimer);
    menuBlurTimer = null;
    menuShownAt = Date.now();
    menuMode = mode;
    const view = ensureMenuView();
    menuOpen = true;
    // Re-adding moves it above the page after another tab has been added.
    win.contentView.addChildView(view);
    view.setVisible(true);
    layout();
    const query = menuQueryFor(mode);
    const sameQuery = menuQuery !== null && JSON.stringify(query) === JSON.stringify(menuQuery);
    if (!sameQuery) {
      loadMenuView(view, query);
    } else if (menuLoading) {
      // The warm load is still finishing; focus it once it lands.
      menuLoading.then(() => {
        if (menuOpen && menuMode === mode && !view.webContents.isDestroyed()) {
          view.webContents.focus();
        }
      });
    } else if (!view.webContents.isDestroyed()) {
      view.webContents.focus();
    }
  };

  const showBrowserMenu = () => openMenu('menu');
  const showCommandPalette = () => openMenu('palette');

  const onMenuCommand = (event, payload) => {
    if (!menuView || event.sender !== menuView.webContents) return;
    const command = String(payload?.cmd ?? '');
    hideMenu({ focusPage: true });
    BROWSER_MENU_ACTIONS[command]?.();
  };

  const onMenuClose = (event) => {
    if (menuView && event.sender === menuView.webContents) hideMenu({ focusPage: true });
  };

  ipcMain.on('chrome:menu-command', onMenuCommand);
  ipcMain.on('chrome:menu-close', onMenuClose);

  /**
   * The right-click menu for one tab, drawn by the platform because a tab is a
   * browser surface the chrome cannot overlay from inside its own view.
   *
   * Every row runs in this process on the tab that was clicked: duplicating
   * opens the address the tab stands for next to it, moving keeps the same tab
   * active, and closing other tabs leaves the one that was clicked behind.
   */
  const showTabMenu = (id) => {
    const details = tabs.tabDetails(id);
    if (!details || win.isDestroyed()) return;

    const run = {
      'duplicate-tab': () => {
        if (!details.url) return;
        tabs.add(details.url, { index: details.index + 1 });
      },
      'open-tab-window': async () => {
        const snapshot = await tabs.snapshotForDetach(id);
        if (!snapshot) return;
        const wasOnly = tabs.tabs.length === 1;
        try {
          await openWindow({ isPrivate, restore: false, initialTabs: [snapshot] });
        } catch {
          return;
        }
        tabs.removeDetached(id);
        if (wasOnly && !win.isDestroyed()) win.close();
      },
      'move-tab-left': () => tabs.move(id, -1),
      'move-tab-right': () => tabs.move(id, 1),
      'pin-tab': () => tabs.setPinned(id, !details.pinned),
      'toggle-mute': () => tabs.toggleMute(id),
      'close-tab': () => tabs.close(id),
      'close-other-tabs': () => tabs.closeOthers(id),
    };

    /** @type {import('electron').MenuItemConstructorOptions[]} */
    const template = tabMenuItems(details).map((item) =>
      item.separator
        ? { type: 'separator' }
        : {
            label: item.label,
            enabled: item.enabled !== false,
            click: () => run[item.id]?.(),
          },
    );
    Menu.buildFromTemplate(template).popup({ window: win });
  };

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

  let lastWindowTitle = '';
  let lastDefaultAskKey = '';
  const sendState = (state) => {
    const payload = {
      ...state,
      windowId,
      theme: themePayload(store.settings()),
      profile: profileName,
      isPrivate,
    };
    send('chrome:state', payload);
    sendSidebar('chrome:state', payload);
    if (win.isDestroyed()) return;
    const nextTitle = windowTitle(state.tabs.find((tab) => tab.active)?.title, isPrivate);
    if (nextTitle !== lastWindowTitle) {
      lastWindowTitle = nextTitle;
      win.setTitle(nextTitle);
    }
    persistSessionSoon();
    // Leaving the welcome page without answering is the moment the bar is the
    // only offer left, so it is asked then rather than at startup. Only a change
    // of tab or address can reach that moment; a title or shield tick cannot.
    const active = state.tabs.find((tab) => tab.active);
    const askKey = `${active?.id ?? ''}|${active?.url ?? ''}|${state.tabs.length}`;
    if (askKey !== lastDefaultAskKey) {
      lastDefaultAskKey = askKey;
      maybeAskDefaultBrowser().catch(() => {});
    }
  };

  tabs = new TabManager({
    window: win,
    chromeView,
    session: tabSession,
    background,
    pageFont: fontStack(store.settings().fontFamily),
    onChange: sendState,
    onContents: (webContents) =>
      attachShortcuts(webContents, actions, {
        getShortcuts: () => getStore().settings().shortcuts,
      }),
    onVisit: isPrivate ? undefined : (entry) => store.recordVisit(entry),
    isBookmarked: (url) => store.isBookmarked(url),
    // A private window starts clean: the normal profile's paused site or saved
    // zoom for a host is not read there, just as it is not written there.
    isBlockingPaused: isPrivate ? () => false : (host) => store.isBlockingDisabled(host),
    ready: () => blockerReady,
    zoomFor: isPrivate ? () => 1 : (host) => store.siteZoom(host),
    // Zoom is still applied in the tab; a private window just does not write
    // the host into the normal profile's site map.
    onZoom: isPrivate ? () => {} : (host, factor) => store.setSiteZoom(host, factor),
    favicons,
    onFavicon: (host, data) => {
      const payload = { host, data };
      send('chrome:favicon', payload);
      sendSidebar('chrome:favicon', payload);
    },
    onAddressFocus: focusAddress,
    onClosed: (entry) => recordClosedTab(entry, { isPrivate, windowId }),
    isPhishing: (url) => phishingEntryFor(url) || unsafeUrlFor(url),
    // Opt-in: without a key the tab manager keeps the fully synchronous local
    // path, so a link click never waits on a service that is not configured.
    // Private windows never take the live path: their pages are supposed to
    // leave as little behind as possible, and the local lists still apply.
    isUnsafe: !isPrivate && safeBrowsingConfigured()
      ? async (url) =>
          phishingEntryFor(url) || unsafeUrlFor(url) || (await lookupUrl(url))
      : undefined,
    onSearchSelection: (text) => {
      const chosen = store.settings();
      return searchUrl(text.slice(0, 200), chosen.searchEngine, chosen.searchTemplate);
    },
  });

  attachShortcuts(chrome, actions, {
    getShortcuts: () => getStore().settings().shortcuts,
  });

  /**
   * Turn a tab dragged beyond this window into a window of its own. The new
   * window opens first, so a failure leaves the original tab untouched.
   */
  const detachTab = async (id) => {
    if (!Number.isInteger(id)) return;
    const bounds = win.getBounds();
    const point = screen.getCursorScreenPoint();
    const inside =
      point.x >= bounds.x &&
      point.x <= bounds.x + bounds.width &&
      point.y >= bounds.y &&
      point.y <= bounds.y + bounds.height;
    if (inside) return; // released over the page or toolbar: a cancelled drag

    // A drop into another window is handled there and removes this tab. Give
    // that command a moment to arrive before opening a window of our own: native
    // drag-and-drop delivers the target's drop before the source's dragend, but
    // the two cross the process boundary in either order.
    await new Promise((resolve) => setTimeout(resolve, 120));
    if (!tabs.tabs.some((tab) => tab.id === id)) return;

    const snapshot = await tabs.snapshotForDetach(id);
    if (!snapshot) return;
    const wasOnly = tabs.tabs.length === 1;
    const area = screen.getDisplayNearestPoint(point).workArea;
    const width = Math.min(1280, area.width);
    const height = Math.min(860, area.height);
    const placement = {
      width,
      height,
      x: Math.max(area.x, Math.min(point.x - 80, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(point.y - 24, area.y + area.height - height)),
    };
    try {
      await openWindow({
        isPrivate,
        restore: false,
        initialTabs: [snapshot],
        windowPlacement: placement,
      });
    } catch {
      return;
    }
    tabs.removeDetached(id);
    if (wasOnly && !win.isDestroyed()) win.close();
  };

  /**
   * Move a tab dragged from another window into this window's strip.
   *
   * @param {{sourceWindowId?: number, id?: number, to?: number}} [drag]
   */
  const adoptTab = async ({ sourceWindowId, id, to } = {}) => {
    if (!Number.isInteger(sourceWindowId) || !Number.isInteger(id) || !Number.isInteger(to)) {
      return;
    }
    if (sourceWindowId === windowId) return;
    const source = [...openWindows].find((created) => created.windowId === sourceWindowId);
    if (!source || source.isPrivate !== isPrivate || source.window.isDestroyed()) return;

    const snapshot = await source.tabs.snapshotForDetach(id);
    if (!snapshot) return;
    const wasOnly = source.tabs.tabs.length === 1;
    tabs.add(snapshot.url, {
      index: to,
      history: snapshot.history,
      viewState: snapshot.viewState,
      title: snapshot.title,
      focusPage: false,
      pinned: snapshot.pinned === true,
    });
    source.tabs.removeDetached(id);
    if (wasOnly && !source.window.isDestroyed()) source.window.close();
    if (!win.isDestroyed()) {
      win.focus();
      tabs.contents?.focus();
    }
  };

  /**
   * A live page in this window's session. A refused download was cancelled, so
   * the item is gone; asking again is a fresh request, and it has to come from a
   * page in the same session (and therefore the same cookies and privacy mode).
   */
  const sessionPage = () => {
    for (const tab of tabs.tabs) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed() && wc.session === tabSession) return wc;
    }
    return null;
  };

  const onCommand = (event, payload) => {
    // Only this window's browser UI may command this window. The vertical rail
    // is the other piece of that UI; page content has no bridge at all.
    if (event.sender !== chrome && (!sideView || event.sender !== sideView.webContents)) return;
    if (!payload || typeof payload !== 'object' || typeof payload.cmd !== 'string') return;

    switch (payload.cmd) {
      case 'new-tab':
        actions.newTab();
        break;
      case 'home':
        actions.home();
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
      case 'tab-menu':
        if (Number.isInteger(payload.id)) showTabMenu(payload.id);
        break;
      case 'move-tab':
        if (Number.isInteger(payload.id) && Number.isInteger(payload.to)) {
          tabs.moveTo(payload.id, payload.to);
        }
        break;
      case 'detach-tab':
        detachTab(payload.id).catch(() => {});
        break;
      case 'adopt-tab':
        adoptTab({
          sourceWindowId: payload.sourceWindowId,
          id: payload.id,
          to: payload.to,
        }).catch(() => {});
        break;
      case 'search-tabs':
        openTabSearch();
        break;
      case 'tab-search-state':
        tabSearchOpen = payload.open === true;
        break;
      case 'suggest': {
        // Local only: history and bookmarks already on this machine. A private
        // window gets neither, so typing there cannot reveal the normal
        // profile's history in the address bar. The reply is tagged with the
        // text it answers, so the UI can drop a late one.
        const text = String(payload.text ?? '').slice(0, 200);
        send('chrome:suggestions', {
          query: text.trim(),
          items: buildSuggestions(text, {
            history: isPrivate ? [] : store.searchHistory('', 600),
            bookmarks: isPrivate ? [] : store.listBookmarks(),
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
        editBookmark();
        break;
      case 'save-bookmark':
        saveBookmark(payload);
        break;
      case 'remove-bookmark':
        removeBookmarkedPage();
        break;
      case 'open-bookmark': {
        // The bar sends the address it drew; it is still checked here, because
        // a browser command must never load something a tab could not.
        const url = String(payload.url ?? '');
        if (!isWebUrl(url)) break;
        if (payload.background === true) tabs.add(url, { activate: false });
        else tabs.navigate(url);
        break;
      }
      case 'open-bookmarks':
        openInternal('bookmarks', payload.folder ? { folder: String(payload.folder) } : undefined);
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
        showBrowserMenu();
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
          reopenClosedTab(payload.id, { isPrivate }).catch(() => {});
        }
        break;
      case 'assistant-ask':
        assistantAsk(payload.text).catch(() => {});
        break;
      case 'assistant-stop':
        assistant.controller?.abort();
        break;
      case 'assistant-clear':
        if (!assistant.busy) {
          assistant.entries = [];
          assistant.history = [];
          sendAssistant();
        }
        break;
      case 'assistant-setup':
        openInternal('assistant');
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
      case 'open-download': {
        const record = downloadRecords.get(String(payload.id ?? ''));
        if (
          !record ||
          record.state !== 'done' ||
          !record.savePath ||
          !fs.existsSync(record.savePath)
        ) {
          tabs.notify('That file is no longer on disk');
          break;
        }
        // The file already passed the content check when it landed, so opening
        // it is the user asking the system to run the same kind of file they
        // chose to download. The answer is a message, not a dialog.
        shell
          .openPath(record.savePath)
          .then((error) => {
            if (error) tabs.notify(`Could not open the file: ${error}`);
          })
          .catch((error) => tabs.notify(`Could not open the file: ${error.message}`));
        break;
      }
      case 'keep-download': {
        const record = downloadRecords.get(String(payload.id ?? ''));
        if (
          !record ||
          record.state !== 'blocked' ||
          !record.canKeep ||
          Boolean(record.private) !== isPrivate
        ) {
          break;
        }
        const wc = sessionPage();
        if (!wc) {
          tabs.notify('That download needs an open page to start again');
          break;
        }
        try {
          // The refusal is replaced by the real download rather than left
          // beside it, and the address is allowed exactly once.
          forgetDownload(record.id);
          installerAllowance.grant(tabSession, record.url);
          wc.downloadURL(record.url);
        } catch {
          tabs.notify('That download could not be started again');
        }
        break;
      }
      case 'retry-download': {
        const record = downloadRecords.get(String(payload.id ?? ''));
        if (
          !record ||
          (record.state !== 'cancelled' && record.state !== 'failed') ||
          !record.url ||
          Boolean(record.private) !== isPrivate
        ) {
          break;
        }
        const wc = sessionPage();
        if (!wc) {
          tabs.notify('That download needs an open page to start again');
          break;
        }
        try {
          // The stopped row is replaced by the new attempt, which goes through
          // the same name rule and byte check as the first one did.
          forgetDownload(record.id);
          wc.downloadURL(record.url);
        } catch {
          tabs.notify('That download could not be started again');
        }
        break;
      }
      case 'cancel-download': {
        const item = downloadItems.get(String(payload.id ?? ''));
        if (!item) {
          tabs.notify('That download has already finished');
          break;
        }
        try {
          item.cancel();
        } catch {
          tabs.notify('That download had already finished');
        }
        break;
      }
      case 'pause-download': {
        const id = String(payload.id ?? '');
        const item = downloadItems.get(id);
        if (!item) {
          tabs.notify('That download has already finished');
          break;
        }
        try {
          item.pause();
        } catch {
          tabs.notify('That download could not be paused');
          break;
        }
        // The state is written here as well as from the item's update event: a
        // pause can land between two events, and the button has to change now.
        updateDownloadRecord(id, {
          state: 'paused',
          received: item.getReceivedBytes(),
          total: item.getTotalBytes(),
        });
        break;
      }
      case 'resume-download': {
        const id = String(payload.id ?? '');
        const item = downloadItems.get(id);
        if (!item) {
          tabs.notify('That download has already finished');
          break;
        }
        try {
          item.resume();
        } catch {
          tabs.notify('That download could not be resumed');
          break;
        }
        updateDownloadRecord(id, {
          state: 'progress',
          received: item.getReceivedBytes(),
          total: item.getTotalBytes(),
        });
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
        // A private window does not change the stored site exception.
        if (!isPrivate) store.setSiteBlocking(site, true);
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
      case 'chrome-panel':
        chromePanelOpen = payload.open === true;
        break;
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
      ownerWindow: win,
      siteContext,
      onChangeSetting: changeSetting,
      // Restoring a backup replaces many settings at once; apply them together
      // instead of one changeSetting per key.
      onSettingsRestored: (settings) => applySettings(settings, { dns: true }),
      // A bookmark added, removed or imported on an internal page reaches the
      // bar in every window, not only the one that changed it.
      bookmarksChanged: broadcastBookmarks,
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
      // The Settings uninstall page removes all data and the per-user AppImage
      // integration after the user confirms; the page exits the app afterwards.
      onUninstall: () =>
        uninstallFlint({ appImagePath: process.env.APPIMAGE ?? '', packaged: app.isPackaged }),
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
      // Stored camera, microphone or notification grants belong to the normal
      // profile; a private window asks again instead of reusing them.
      permissionsForSite: isPrivate
        ? () => null
        : (host) => (host ? store.site(host).permissions : null),
      requestPermission: askPermission,
      spellcheck: settings.spellcheck,
    });

    if (!downloadSessions.has(tabSession)) {
      downloadSessions.add(tabSession);
      setupDownloads(tabSession, {
        installAddon: isPrivate ? undefined : installAddonFromDownload,
        isPrivate,
        notify: downloadNotify,
        getSettings: () => store.settings(),
        ownerWindow: win,
        windowId,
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
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let geometryTimer;
  const saveGeometry = () => {
    if (isPrivate || win.isDestroyed() || win.isFullScreen()) return;
    // `getNormalBounds` is the rectangle the window would return to, so a
    // maximized window still contributes a useful size, and the flag says to
    // open it maximized again.
    store.saveWindowBounds({ ...win.getNormalBounds(), maximized: win.isMaximized() });
  };
  const rememberGeometry = () => {
    geometryTimer = undefined;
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
  // Taken while the views still exist: at `closed` there is nothing left to ask,
  // and Ctrl+Shift+T should be able to bring the whole window back.
  let closingTabs = null;
  win.on('close', () => {
    clearTimeout(sessionTimer);
    clearTimeout(geometryTimer);
    // Read the rectangle now: once `closed` fires there is nothing to ask.
    saveGeometry();
    persistSession();
    closingTabs = tabs.snapshotWindow();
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
    ipcMain.removeListener('chrome:menu-command', onMenuCommand);
    ipcMain.removeListener('chrome:menu-close', onMenuClose);
    clearTimeout(menuBlurTimer);
    if (menuView && !menuView.webContents.isDestroyed()) menuView.webContents.close();
    tabs.destroy();
    if (!isPrivate && closingTabs) recordClosedWindow(closingTabs, { windowId });
    if (isPrivate) {
      forgetClosedTabs(windowId);
      // Private download rows belong to this window and go with it.
      for (const [id, record] of downloadRecords) {
        if (record.private && record.ownerWindowId === windowId) downloadRecords.delete(id);
      }
      tabSession.clearStorageData().catch(() => {});
      tabSession.clearCache().catch(() => {});
    }
  });

  chrome.on('did-finish-load', () => {
    layout();
    // A reloaded chrome starts with every overlay closed, so Escape must not
    // spend its first press closing a panel that is no longer on screen.
    tabSearchOpen = false;
    sendState(tabs.state());
    send('chrome:downloads', listDownloads({ isPrivate }));
    send('chrome:closed-tabs', closedPayload({ isPrivate }));
    send('chrome:bookmarks', {
      bookmarks: store.listBookmarks(),
      folders: store.listFolders(),
    });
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
  // links should come here — are asked once and then left alone. It comes before
  // the startup choice, so a new profile still gets its onboarding.
  const firstRun = !initialTabs?.length && !isPrivate && isFirstRun(store);
  const homepage = settings.startupMode === 'homepage' ? settings.homepage : '';

  if (initialTabs?.length) {
    for (const entry of initialTabs) {
      tabs.add(entry.url, {
        focusPage: false,
        history: entry.history ?? null,
        viewState: entry.viewState ?? null,
        title: entry.title ?? null,
        pinned: entry.pinned === true,
      });
    }
    const target =
      tabs.tabs[Math.min(Math.max(0, activeIndex), tabs.tabs.length - 1)] ?? tabs.tabs[0];
    if (target) tabs.activate(target.id, { focus: false });
    if (show) {
      win.show();
      tabs.contents?.focus();
    }
  } else if (firstRun) {
    store.markWelcomed();
    tabs.add(internalUrl('welcome'), { focusPage: false });
    if (show) win.show();
  } else if (savedSession) {
    // Restore the strip first and give a renderer only to the tab that will be
    // shown. The rest are asleep placeholders: selecting one wakes it through
    // the same path as any other sleeping tab. A 20-tab session therefore does
    // not spawn 20 renderers before the window is usable. Someone who would rather
    // pay that cost up front can ask for every restored tab to be loaded.
    const awake = store.settings().restoreTabsAwake;
    for (const entry of savedSession.tabs) {
      // A pinned tab is the one the user asked to keep at hand, so it comes back
      // loaded: it is never released once the window is running.
      tabs.add(entry.url, {
        activate: false,
        focusPage: false,
        defer: !awake && entry.pinned !== true,
        title: entry.title,
        pinned: entry.pinned === true,
      });
    }
    const target = tabs.tabs[Math.min(savedSession.active, tabs.tabs.length - 1)];
    if (target) tabs.activate(target.id, { focus: false });
    if (show) {
      win.show();
      tabs.contents?.focus();
    }
  } else if (homepage) {
    tabs.add(homepage, { focusPage: false });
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
  if (verticalTabs) ensureSidebar();
  layout();
  // Maximized is a state the window has to be asked for; the rectangle alone
  // would only make it look like a maximized window without being one.
  if (remembered?.maximized) win.maximize();
  // Warm the hidden menu after the window has painted. Most opens show the
  // same theme, shortcuts and zoom, so they only have to show an already
  // loaded view instead of paying for a reload first.
  const warmTimer = setTimeout(() => {
    if (win.isDestroyed() || menuQuery !== null) return;
    const view = ensureMenuView();
    loadMenuView(view, menuQueryFor('menu'));
  }, 900);
  warmTimer.unref?.();

  return {
    window: win,
    chrome,
    chromeView,
    setVerticalTabs: applyVerticalTabs,
    getSidebar: () => sideView,
    tabs,
    blockerReady,
    session: tabSession,
    isPrivate,
    windowId,
    getMenuView: () => menuView,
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

/** Ask every window's chrome to redraw the bookmarks bar. */
function broadcastBookmarks() {
  broadcast('chrome:bookmarks', {
    bookmarks: getStore().listBookmarks(),
    folders: getStore().listFolders(),
  });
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

/**
 * Watch one session's downloads: refuse what policy says is dangerous, inspect
 * the bytes of what is kept, and hand an add-on package to the installer.
 *
 * @param {import('electron').Session} ses
 * @param {object} [options]
 * @param {((url: string, name: string) => void) | undefined} [options.installAddon]
 * @param {boolean} [options.isPrivate]
 * @param {(toast: object) => void} [options.notify]
 * @param {() => object} [options.getSettings]
 * @param {import('electron').BaseWindow | null} [options.ownerWindow]
 */
function setupDownloads(
  ses,
  {
    installAddon,
    isPrivate = false,
    notify = (toast) => broadcast('chrome:toast', toast),
    getSettings = () => getStore().settings(),
    ownerWindow = null,
    windowId = 0,
  } = {},
) {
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

    // This browser never hands an executable or a macro document to the OS on
    // its own. The one way past it is a refusal the user deliberately retried
    // from the downloads panel, which arrives here with a single-use allowance
    // for this exact address — and the byte check when it finishes still runs.
    if (isDangerousDownload(rawName) && !installerAllowance.take(ses, url)) {
      event.preventDefault();
      item.cancel();
      const name = normalizeDownloadName(rawName);
      addDownloadRecord({
        id: `d${++downloadSeq}`,
        name,
        host: hostFromUrl(url),
        // Kept so the row can ask again; a refusal with no address to retry
        // cannot be offered.
        url: isWebUrl(url) ? url : '',
        canKeep: isWebUrl(url),
        state: 'blocked',
        reason: 'executable or macro document',
        received: 0,
        total: 0,
        savePath: '',
        startedAt: Date.now(),
        private: isPrivate,
        ownerWindowId: windowId,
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
      if (getSettings().downloadAsk) {
        const owner =
          ownerWindow && !ownerWindow.isDestroyed() ? ownerWindow : undefined;
        const options = {
          defaultPath: path.join(directory, name),
          showOverwriteConfirmation: true,
        };
        const chosen = owner
          ? dialog.showSaveDialogSync(owner, options)
          : dialog.showSaveDialogSync(options);
        if (!chosen) {
          event.preventDefault();
          item.cancel();
          return;
        }
        target = chosen;
      } else {
        target = uniquePath(directory, name);
      }
    } catch (error) {
      console.error(`[${brand.slug}] download path unavailable:`, error);
      event.preventDefault();
      item.cancel();
      return;
    }

    item.setSavePath(target);

    const record = addDownloadRecord({
      id: `d${++downloadSeq}`,
      name,
      host: hostFromUrl(url),
      // Kept for this session only (persistDownloads drops it), so a stopped
      // download can be started again from its row.
      url: isWebUrl(url) ? url : '',
      state: 'progress',
      received: 0,
      total: item.getTotalBytes(),
      savePath: target,
      startedAt: Date.now(),
      private: isPrivate,
      ownerWindowId: windowId,
    });
    downloadItems.set(record.id, item);

    // How fast it is going, measured from the bytes that arrived between two
    // samples rather than from one interval: a single one is too jittery to show,
    // so each reading is blended with the one before it.
    const sampleEvery = 400;
    let sample = { received: 0, at: Date.now(), speed: 0 };
    item.on('updated', (_event, state) => {
      const received = item.getReceivedBytes();
      const total = item.getTotalBytes();
      const now = Date.now();
      if (item.isPaused() || state !== 'progressing') {
        // A pause is not slow, it is stopped; resuming measures from here.
        sample = { received, at: now, speed: 0 };
      } else if (now - sample.at >= sampleEvery) {
        const instant = Math.max(0, (received - sample.received) / ((now - sample.at) / 1000));
        const speed = sample.speed ? sample.speed * 0.5 + instant * 0.5 : instant;
        sample = { received, at: now, speed };
      }
      updateDownloadRecord(record.id, {
        received,
        total,
        speed: Math.round(sample.speed),
        state: state === 'interrupted' ? 'failed' : item.isPaused() ? 'paused' : 'progress',
      });
    });

    item.once('done', async (_event, state) => {
      downloadItems.delete(record.id);
      if (state !== 'completed') {
        settleDownloadRecord(record.id, {
          state: state === 'cancelled' ? 'cancelled' : 'failed',
          received: item.getReceivedBytes(),
          speed: 0,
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
          // What was found, not just that something was: the row says the file
          // was deleted because it is really this kind.
          reason: `the file is a ${kind}`,
          savePath: '',
          received: item.getReceivedBytes(),
          speed: 0,
        });
        notify({
          kind: 'danger',
          message: `Deleted ${name}: the file is a ${kind}, not what the name claimed`,
        });
        return;
      }

      // The file is what its name claimed. Mark it for the OS as well, so the
      // desktop, Office and the loader treat it as something that came from the
      // internet even though the browser has finished with it.
      await markUntrusted(target, { hostUrl: isWebUrl(url) ? url : '' });

      settleDownloadRecord(record.id, {
        state: 'done',
        savePath: target,
        received: item.getReceivedBytes(),
        total: item.getTotalBytes() || item.getReceivedBytes(),
        speed: 0,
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
