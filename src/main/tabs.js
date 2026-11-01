'use strict';

/**
 * Tab management.
 *
 * Each tab is its own WebContentsView (and therefore its own renderer process)
 * with no preload, no Node and no IPC bridge. Tabs talk to the browser only
 * through the policies installed in security.js, so a compromised page cannot
 * reach the browser UI or the filesystem.
 */

const { WebContentsView } = require('electron');

const brand = require('./brand');
const {
  canLoadInTab,
  clampZoom,
  displayUrl,
  hostFromUrl,
  hostRisk,
  internalUrl,
  isWebUrl,
  parseInternalUrl,
  stepZoom,
} = require('./policy');
const { isCertificateError, noteHttpsFailure } = require('./https');
const { setPageHost } = require('./page-registry');
const { hardenContent, secureWebPreferences } = require('./security');

/** Rendered height of the chrome before the UI reports its real size: tab
 * strip (44) + toolbar (50) + bottom border (1). Keep in step with chrome.css. */
const DEFAULT_CHROME_HEIGHT = 96;
const TOAST_MS = 3200;
const BLOCK_EMIT_MS = 200;

function defaultUrl() {
  return internalUrl('newtab');
}

class TabManager {
  /**
   * @param {object} options
   * @param {import('electron').BaseWindow} options.window
   * @param {import('electron').WebContentsView} options.chromeView
   * @param {import('electron').Session} options.session
   * @param {(state: object) => void} options.onChange
   * @param {(entry: {url: string, title: string}) => void} [options.onVisit]
   * @param {(url: string) => boolean} [options.isBookmarked]
   * @param {(webContents: import('electron').WebContents) => void} [options.onContents]
   * @param {() => Promise<unknown>} [options.ready] Resolves when request filtering
   *   is live; web navigations wait for it so the first page is never unfiltered.
   * @param {(host: string) => number} [options.zoomFor] Remembered zoom for a host.
   * @param {(host: string, factor: number) => void} [options.onZoom] Persist zoom.
   * @param {import('./favicons').FaviconCache} [options.favicons] Icon cache, shared
   *   with the bookmarks page.
   * @param {(host: string, data: string) => void} [options.onFavicon] Hand an icon to
   *   the UI, which keeps its own copy keyed by host.
   */
  constructor({
    window,
    chromeView,
    session,
    onChange,
    onVisit,
    isBookmarked,
    onContents,
    ready,
    zoomFor,
    onZoom,
    favicons,
    onFavicon,
  }) {
    this.window = window;
    this.chromeView = chromeView;
    this.session = session;
    this.onChange = onChange;
    this.onVisit = onVisit;
    this.isBookmarked = isBookmarked || (() => false);
    this.onContents = onContents;
    this.ready = ready || (() => Promise.resolve());
    this.zoomFor = zoomFor || (() => 1);
    this.onZoom = onZoom || (() => {});
    this.favicons = favicons || null;
    this.onFavicon = onFavicon || null;

    /** @type {Array<{id: number, view: WebContentsView, webContentsId: number, blockedHosts: Map<string, number>, title: string, host: string, failed: null|{url: string, code: number, description: string}}>} */
    this.tabs = [];
    this.activeId = null;
    this.nextId = 1;
    this.chromeHeight = DEFAULT_CHROME_HEIGHT;
    this.toast = null;
    this.toastTimer = null;
    this.emitTimer = null;
    this.findState = { open: false, matches: 0, active: 0 };
    /** WebContents ids with a browser-started internal navigation in flight. */
    this.internalLoads = new Set();
  }

  // ---------------------------------------------------------------- lifecycle

  add(url = defaultUrl(), { activate = true } = {}) {
    const target = canLoadInTab(url) ? url : defaultUrl();
    const id = this.nextId++;
    // Page content always lives in this window's session (the default session, or
    // the throwaway partition of a private window).
    const view = new WebContentsView({
      webPreferences: secureWebPreferences({ session: this.session }),
    });
    const tab = {
      id,
      view,
      webContentsId: view.webContents.id,
      blockedHosts: new Map(),
      title: 'New tab',
      host: '',
      /** The address this tab failed to load, while it shows the error page. */
      failed: null,
    };

    this.tabs.push(tab);
    this.#wire(tab);

    this.window.contentView.addChildView(view);
    view.setVisible(false);
    this.#layout(tab);
    this.#load(view.webContents, target);

    if (activate) this.activate(id);
    else this.emit();
    return id;
  }

  close(id) {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;

    const [tab] = this.tabs.splice(index, 1);
    setPageHost(tab.webContentsId, '');
    try {
      this.window.contentView.removeChildView(tab.view);
    } catch {
      /* already detached */
    }
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();

    if (this.tabs.length === 0) {
      this.add();
      return;
    }
    if (this.activeId === id) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      this.activate(next.id);
      return;
    }
    this.emit();
  }

  activate(id) {
    if (!this.tabs.some((tab) => tab.id === id)) return;
    this.activeId = id;

    for (const tab of this.tabs) {
      const isActive = tab.id === id;
      tab.view.setVisible(isActive);
      if (isActive) this.#layout(tab);
    }
    this.emit();
  }

  cycle(delta) {
    if (this.tabs.length < 2) return;
    const index = this.tabs.findIndex((tab) => tab.id === this.activeId);
    const next = (index + delta + this.tabs.length) % this.tabs.length;
    this.activate(this.tabs[next].id);
  }

  selectIndex(index) {
    const tab = index === -1 ? this.tabs[this.tabs.length - 1] : this.tabs[index];
    if (tab) this.activate(tab.id);
  }

  get active() {
    return this.tabs.find((tab) => tab.id === this.activeId) || null;
  }

  get contents() {
    return this.active?.view.webContents || null;
  }

  // ---------------------------------------------------------------- navigation

  navigate(url) {
    if (!canLoadInTab(url)) {
      this.notify(`Blocked navigation to ${String(url).slice(0, 60)}`);
      return;
    }
    if (this.contents) this.#load(this.contents, url);
  }

  /**
   * Load only once request filtering is live. The engine is warmed at startup,
   * so this normally costs nothing; on a cold start it is what stops the very
   * first page from loading with trackers and malware hosts unfiltered.
   */
  async #load(webContents, url) {
    try {
      await this.ready();
    } catch {
      /* filtering unavailable: policy in security.js still applies */
    }
    if (webContents.isDestroyed()) return;

    // Marks a navigation this process started, so the internal page's own 302
    // back to a clean URL is not mistaken for a page trying to reach flint://.
    if (parseInternalUrl(url)) this.internalLoads.add(webContents.id);
    else this.internalLoads.delete(webContents.id);

    webContents.loadURL(url).catch((error) => {
      // -3/ERR_ABORTED means a newer navigation superseded this one, which is
      // normal clicking behaviour, not a failure.
      if (String(error?.message ?? '').includes('ERR_ABORTED')) return;
      console.warn(`[${brand.slug}] navigation failed:`, error?.message ?? error);
    });
  }

  back() {
    const wc = this.contents;
    if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
  }

  forward() {
    const wc = this.contents;
    if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
  }

  /**
   * Reload the page you are looking at — which, on an error page, is the address
   * that failed rather than the error page itself.
   */
  reload() {
    const tab = this.active;
    const wc = this.contents;
    if (!wc || wc.isDestroyed()) return;
    if (tab?.failed?.url) {
      this.#load(wc, tab.failed.url);
      return;
    }
    wc.reload();
  }

  hardReload() {
    const tab = this.active;
    const wc = this.contents;
    if (!wc || wc.isDestroyed()) return;
    if (tab?.failed?.url) {
      wc.session.clearCache().finally(() => this.#load(wc, tab.failed.url));
      return;
    }
    wc.reloadIgnoringCache();
  }

  stop() {
    this.contents?.stop();
  }

  // ------------------------------------------------------------------- zoom

  /**
   * Zoom is per site and remembered in the profile, so a site you always read at
   * 125% stays that way. Internal pages are never zoomed: they are part of the
   * browser UI, not content.
   */
  zoomBy(direction) {
    const wc = this.contents;
    if (!wc || wc.isDestroyed()) return;
    const url = wc.getURL();
    if (!isWebUrl(url)) {
      this.notify('Zoom applies to web pages');
      return;
    }
    const next = stepZoom(wc.getZoomFactor(), direction);
    wc.setZoomFactor(next);
    this.onZoom(hostFromUrl(url), next);
    this.emit();
  }

  resetZoom() {
    const wc = this.contents;
    if (!wc || wc.isDestroyed()) return;
    const url = wc.getURL();
    wc.setZoomFactor(1);
    if (isWebUrl(url)) this.onZoom(hostFromUrl(url), 1);
    this.emit();
  }

  async find(text, options = {}) {
    const wc = this.contents;
    if (!wc || !text) {
      wc?.stopFindInPage('clearSelection');
      this.findState = { open: this.findState.open, matches: 0, active: 0 };
      this.emit();
      return;
    }
    wc.findInPage(text, options);
  }

  /**
   * The bar is open from the moment it appears, before anything is typed: this
   * process is what closes it on Escape from page content, so it has to know.
   */
  openFind() {
    if (this.findState.open) return;
    this.findState = { ...this.findState, open: true };
    this.emit();
  }

  stopFind() {
    this.contents?.stopFindInPage('clearSelection');
    this.findState = { open: false, matches: 0, active: 0 };
    this.emit();
  }

  setChromeHeight(height) {
    const clamped = Math.max(40, Math.min(600, Math.round(height)));
    if (clamped === this.chromeHeight) return;
    this.chromeHeight = clamped;
    this.layout();
  }

  // ---------------------------------------------------------------- chrome/UI

  notify(message) {
    this.toast = message;
    this.emit();
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      this.emit();
    }, TOAST_MS);
  }

  /** Block events arrive in bursts; collapse them into one UI update. */
  noteBlocked(webContentsId, host) {
    const tab = this.tabs.find((entry) => entry.webContentsId === webContentsId);
    if (!tab || !host) return;
    tab.blockedHosts.set(host, (tab.blockedHosts.get(host) ?? 0) + 1);

    if (tab.id !== this.activeId || this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emit();
    }, BLOCK_EMIT_MS);
    this.emitTimer.unref?.();
  }

  emit() {
    this.onChange?.(this.state());
  }

  state() {
    const tab = this.active;
    const wc = tab?.view.webContents;
    const url = wc && !wc.isDestroyed() ? wc.getURL() : '';
    const internal = parseInternalUrl(url);
    // On the error page, the address bar and the security indicator describe the
    // address that failed, not our own page about it.
    const failed = internal?.page === 'error' ? tab?.failed ?? null : null;
    const site = internal ? '' : hostFromUrl(url);
    const blocked = this.#blockedSummary(tab);

    return {
      tabs: this.tabs.map((entry) => {
        const entryUrl = entry.view.webContents.getURL();
        return {
          id: entry.id,
          title: entry.title || 'New tab',
          active: entry.id === this.activeId,
          loading: entry.view.webContents.isLoading(),
          internal: Boolean(parseInternalUrl(entryUrl)),
          host: parseInternalUrl(entryUrl) ? '' : hostFromUrl(entryUrl),
        };
      }),
      active: tab
        ? {
            id: tab.id,
            url: failed?.url ?? url,
            displayUrl: displayUrl(failed?.url ?? url),
            site,
            hostRisk: hostRisk(site),
            secure: url.startsWith('https://'),
            /** Nothing on an error page is a connection to read a verdict from. */
            failed: Boolean(failed),
            internal: internal?.page || null,
            loading: Boolean(wc?.isLoading()),
            canGoBack: Boolean(wc?.navigationHistory.canGoBack()),
            canGoForward: Boolean(wc?.navigationHistory.canGoForward()),
            zoom: Number(clampZoom(wc && !wc.isDestroyed() ? wc.getZoomFactor() : 1)),
            bookmarked: Boolean(site && isWebUrl(url) && this.isBookmarked(url)),
            canBookmark: Boolean(site && isWebUrl(url)),
            blocked: blocked.total,
            blockedHosts: blocked.hosts,
          }
        : null,
      toast: this.toast,
      find: this.findState,
    };
  }

  layout() {
    if (!this.window || this.window.isDestroyed()) return;
    if (this.active) this.#layout(this.active);
  }

  destroy() {
    clearTimeout(this.toastTimer);
    clearTimeout(this.emitTimer);
    for (const tab of this.tabs) {
      setPageHost(tab.webContentsId, '');
      try {
        this.window.contentView.removeChildView(tab.view);
      } catch {
        /* window already gone */
      }
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    }
    this.tabs = [];
  }

  // ---------------------------------------------------------------- internals

  /** Re-apply the remembered zoom for whatever this tab just navigated to. */
  #applyZoom(tab, url) {
    const wc = tab?.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    const factor = isWebUrl(url) ? clampZoom(this.zoomFor(hostFromUrl(url))) : 1;
    if (Math.abs(wc.getZoomFactor() - factor) > 0.001) wc.setZoomFactor(factor);
  }

  /** Send a cached icon for a host to the UI. */
  #pushFavicon(host) {
    if (!host || !this.onFavicon || !this.favicons) return;
    const data = this.favicons.get(host);
    if (data) this.onFavicon(host, data);
  }

  #blockedSummary(tab) {
    const hosts = tab
      ? [...tab.blockedHosts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 100)
          .map(([host, count]) => ({ host, count }))
      : [];
    return { total: hosts.reduce((sum, entry) => sum + entry.count, 0), hosts };
  }

  #wire(tab) {
    const wc = tab.view.webContents;
    setPageHost(wc.id, '');
    this.onContents?.(wc);

    hardenContent(wc, {
      openInNewTab: (url, { background } = {}) => this.add(url, { activate: !background }),
      isTrustedInternalNavigation: () => this.internalLoads.has(wc.id),
    });

    // Any of these means the marked navigation has resolved one way or another.
    wc.on('will-navigate', () => this.internalLoads.delete(wc.id));
    wc.on('did-navigate', (_event, url) => {
      if (!parseInternalUrl(url)) this.internalLoads.delete(wc.id);
    });

    wc.on('did-start-loading', () => {
      if (tab.id === this.activeId) this.emit();
    });

    wc.on('did-stop-loading', () => {
      this.internalLoads.delete(wc.id);
      if (tab.id === this.activeId) this.emit();
      const url = wc.getURL();
      if (this.onVisit && isWebUrl(url)) this.onVisit({ url, title: tab.title });
    });

    wc.on('did-navigate', (_event, url) => {
      tab.blockedHosts.clear(); // counters describe the page you are on
      // Anything that is not the error page is a fresh start for this tab.
      if (parseInternalUrl(url)?.page !== 'error') tab.failed = null;
      tab.host = parseInternalUrl(url) ? '' : hostFromUrl(url);
      setPageHost(wc.id, tab.host);
      this.#applyZoom(tab, url);
      // A site seen before shows its icon straight away, before the page has
      // declared one, which is what stops the strip from flickering.
      this.#pushFavicon(tab.host);
      if (tab.id === this.activeId) this.emit();
    });

    wc.on('did-navigate-in-page', (_event, url) => {
      if (parseInternalUrl(url)) return;
      tab.host = hostFromUrl(url);
      setPageHost(wc.id, tab.host);
      if (tab.id === this.activeId) this.emit();
    });

    // The engine reports the icon URLs the page declares. Record resolves one of
    // them into the cache; the UI is told only when it is actually available.
    wc.on('page-favicon-updated', (_event, candidates) => {
      const host = tab.host;
      if (!this.favicons || !host) return;
      this.favicons
        .record(host, candidates, this.session)
        .then((data) => {
          if (data && !wc.isDestroyed()) this.onFavicon?.(host, data);
        })
        .catch(() => {});
    });

    wc.on('page-title-updated', (_event, title) => {
      tab.title = title || 'New tab';
      this.emit();
    });

    wc.on('did-fail-load', (_event, code, description, validatedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3 = aborted by the user
      if (parseInternalUrl(validatedUrl) || validatedUrl.startsWith('data:')) return;

      // A host we upgraded to HTTPS may simply not speak it. Retry the plain-http
      // URL it does serve — this happens at most once per host per hour, because
      // the failure is remembered and the retry is not upgraded again. A
      // certificate problem is never a reason to fall back: TLS failed on
      // purpose, so the error page is the honest answer.
      if (!isCertificateError(code)) {
        const fallback = noteHttpsFailure(validatedUrl);
        if (fallback) {
          this.notify(`${hostFromUrl(fallback) || 'This site'} without encryption`);
          this.#load(wc, fallback);
          return;
        }
      }

      // An internal page, not a `data:` one: the address bar keeps the address
      // that failed, reload retries it, and the tab has somewhere to go back to.
      tab.failed = { url: validatedUrl, code, description };
      this.#load(wc, internalUrl('error', { url: validatedUrl, code, description }));
    });

    wc.on('render-process-gone', (_event, details) => {
      this.notify(`Tab crashed (${details.reason}) — press Ctrl+R to reload`);
    });

    wc.on('found-in-page', (_event, result) => {
      this.findState = {
        open: this.findState.open,
        matches: result.matches,
        active: result.activeMatchOrdinal,
      };
      this.emit();
    });

    wc.on('destroyed', () => setPageHost(wc.id, ''));
  }

  #layout(tab) {
    if (!tab || tab.id !== this.activeId) return;
    const [width, height] = this.window.getContentSize();
    const top = this.chromeHeight;
    tab.view.setBounds({
      x: 0,
      y: top,
      width: Math.max(0, width),
      height: Math.max(0, height - top),
    });
  }
}

module.exports = { DEFAULT_CHROME_HEIGHT, TabManager, defaultUrl };
