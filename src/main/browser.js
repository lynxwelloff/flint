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
  session,
  shell,
} = require('electron');

const brand = require('./brand');
const { AddonManager, isAddonPackageUrl } = require('./addons');
const { installBlocker, registerBlockedSink } = require('./blocker');
const { removeIfExecutable } = require('./downloads');
const { FaviconCache } = require('./favicons');
const { shouldUpgradeRequest } = require('./https');
const { registerInternalPages } = require('./internal');
const { configureEncryptedDns } = require('./net');
const { getPageHost } = require('./page-registry');
const {
  SEARCH_ENGINES,
  hostFromUrl,
  internalUrl,
  isDangerousDownload,
  isWebUrl,
  normalizeDownloadName,
  resolveAddressInput,
} = require('./policy');
const { hardenSession, secureWebPreferences } = require('./security');
const { attachShortcuts } = require('./shortcuts');
const { Store } = require('./store');
const { DEFAULT_CHROME_HEIGHT, TabManager } = require('./tabs');
const { accentTokens, resolveMode, windowBackground } = require('./theme');

const CHROME_HTML = path.join(__dirname, '..', 'renderer', 'index.html');
const CHROME_PRELOAD = path.join(__dirname, '..', 'preload', 'chrome.js');
const APP_ICON = path.join(__dirname, '..', '..', 'assets', brand.iconFile);

const openWindows = new Set();
const preparedSessions = new WeakSet();
const downloadSessions = new WeakSet();

let storeInstance = null;
let addonManagerInstance = null;
let faviconCacheInstance = null;

/**
 * Overridable consent prompt for add-on installs. The real one is a native modal;
 * the e2e harness swaps in a function so it can drive the install path.
 */
let addonConfirm = null;

function setAddonConfirm(fn) {
  addonConfirm = fn;
}

function getStore() {
  if (!storeInstance) {
    storeInstance = new Store(path.join(app.getPath('userData'), brand.dataFile));
  }
  return storeInstance;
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
  downloadRecords.set(record.id, record);
  while (downloadRecords.size > MAX_DOWNLOADS) {
    const oldest = [...downloadRecords.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    downloadRecords.delete(oldest.id);
  }
  pushDownloads();
  return record;
}

function updateDownloadRecord(id, patch) {
  const record = downloadRecords.get(id);
  if (!record) return;
  Object.assign(record, patch);
  pushDownloadsSoon();
}

/** A record that has reached its final state: tell the UI at once. */
function settleDownloadRecord(id, patch) {
  const record = downloadRecords.get(id);
  if (!record) return;
  Object.assign(record, patch);
  pushDownloads();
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
  const engine = SEARCH_ENGINES[settings.searchEngine] ?? SEARCH_ENGINES.duckduckgo;
  return {
    theme: settings.theme,
    mode,
    accent: settings.accent,
    accentTokens: accentTokens(mode, settings.accent, settings.accentCustom),
    searchEngine: settings.searchEngine,
    searchLabel: engine.label,
    dnsMode: settings.dnsMode,
  };
}

/** Push the current theme to every open window, e.g. when the OS flips mode. */
function refreshTheme() {
  const payload = themePayload(getStore().settings());
  broadcast('chrome:settings', payload);
  for (const created of openWindows) {
    if (!created.window.isDestroyed()) {
      created.window.setBackgroundColor(windowBackground(payload.mode));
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

async function createBrowserWindow({ show = true, isPrivate = false } = {}) {
  const store = getStore();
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

  const win = new BaseWindow({
    width: 1280,
    height: 860,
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
        tabs.notify('Add-on installation cancelled');
        return;
      }
      const addon = await getAddonManager().installFromUrl(url);
      tabs.notify(`Added ${addon.name} ${addon.version}`);
    } catch (error) {
      notify({ kind: 'danger', message: `Add-on not installed: ${error.message}` });
    }
  }

  const actions = {
    newTab: () => tabs.add(),
    settings: () => openInternal('settings'),
    newPrivateWindow: () => openWindow({ isPrivate: true }),
    closeTab: () => {
      if (tabs.active) tabs.close(tabs.active.id);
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
      if (tabs.findState.open) tabs.stopFind();
      else tabs.stop();
    },
    zoomIn: () => tabs.zoomBy(1),
    zoomOut: () => tabs.zoomBy(-1),
    zoomReset: () => tabs.resetZoom(),
    bookmark: toggleBookmark,
    history: () => openInternal('history'),
    bookmarks: () => openInternal('bookmarks'),
    addons: () => openInternal('addons'),
    downloads: () => send('chrome:toggle-downloads'),
    devTools: () => {
      const wc = tabs.contents;
      if (!wc || wc.isDestroyed()) return;
      if (wc.isDevToolsOpened()) wc.closeDevTools();
      else wc.openDevTools({ mode: 'detach' });
    },
  };

  /** Messages that describe one window's activity go only to that window. */
  const notify = (toast) => send('chrome:toast', toast);

  const sendState = (state) => {
    send('chrome:state', { ...state, theme: themePayload(store.settings()) });
    if (win.isDestroyed()) return;
    win.setTitle(windowTitle(state.tabs.find((tab) => tab.active)?.title, isPrivate));
  };

  tabs = new TabManager({
    window: win,
    chromeView,
    session: tabSession,
    onChange: sendState,
    onContents: (webContents) => attachShortcuts(webContents, actions),
    onVisit: isPrivate ? undefined : (entry) => store.recordVisit(entry),
    isBookmarked: (url) => store.isBookmarked(url),
    ready: () => blockerReady,
    zoomFor: (host) => store.siteZoom(host),
    onZoom: (host, factor) => store.setSiteZoom(host, factor),
    favicons,
    onFavicon: (host, data) => send('chrome:favicon', { host, data }),
  });

  attachShortcuts(chrome, actions);

  const onCommand = (event, payload) => {
    // Only this window's browser UI may command this window.
    if (event.sender !== chrome) return;
    if (!payload || typeof payload !== 'object' || typeof payload.cmd !== 'string') return;

    switch (payload.cmd) {
      case 'new-tab':
        tabs.add();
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
      case 'navigate': {
        const url = resolveAddressInput(payload.text, {
          engine: store.settings().searchEngine,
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
      case 'chrome-height': {
        const height = Math.round(Number(payload.height));
        if (Number.isFinite(height) && height > 0 && height < 600) {
          chromeHeight = height;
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
      // A private window lists no add-ons: Chromium cannot load extensions into a
      // throwaway session, so there is nothing truthful to show there.
      addons: isPrivate ? null : getAddonManager(),
      favicons,
      version: app.getVersion(),
    });

    hardenSession(tabSession, {
      permissionsForSite: (host) => (host ? store.site(host).permissions : null),
    });

    if (!downloadSessions.has(tabSession)) {
      downloadSessions.add(tabSession);
      setupDownloads(tabSession, {
        installAddon: isPrivate ? undefined : installAddonFromDownload,
        isPrivate,
        notify,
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
    isExcepted: (details) => {
      const pageHost = getPageHost(details.webContentsId);
      const requestHost = hostFromUrl(details.url);
      return Boolean(pageHost && requestHost && store.isBlockedHostExcepted(pageHost, requestHost));
    },
  }).catch((error) => {
    console.error(`[${brand.slug}] tracker blocking unavailable:`, error);
  });

  // ---- window lifecycle -----------------------------------------------------

  win.on('resize', layout);
  win.on('closed', () => {
    ipcMain.removeListener('chrome:command', onCommand);
    unregisterBlockedSink();
    tabs.destroy();
    if (isPrivate) {
      tabSession.clearStorageData().catch(() => {});
      tabSession.clearCache().catch(() => {});
    }
  });

  chrome.on('did-finish-load', () => {
    layout();
    sendState(tabs.state());
    send('chrome:downloads', listDownloads({ isPrivate }));
    if (process.argv.includes('--dev')) chrome.openDevTools({ mode: 'detach' });
  });

  await chrome.loadFile(CHROME_HTML, { query: isPrivate ? { private: '1' } : {} });
  tabs.add();
  layout();
  if (show) win.show();

  return { window: win, chrome, chromeView, tabs, blockerReady, session: tabSession, isPrivate };
}

async function openWindow(options = {}) {
  const created = await createBrowserWindow(options);
  openWindows.add(created);
  created.window.on('closed', () => openWindows.delete(created));
  return created;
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

module.exports = {
  applySettings,
  broadcast,
  changeSetting,
  createBrowserWindow,
  flushStore,
  focusExistingWindow,
  getAddonManager,
  getStore,
  openWindow,
  refreshTheme,
  setAddonConfirm,
  themePayload,
  windowCount,
};
