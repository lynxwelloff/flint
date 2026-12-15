'use strict';

/**
 * Tab management.
 *
 * Each tab is its own WebContentsView (and therefore its own renderer process)
 * with no Node and no IPC bridge. The one preload a page gets is
 * `preload/fingerprint.js`, which exposes nothing: it only perturbs the
 * fingerprinting APIs in the page's own world. Tabs talk to the browser through
 * the policies installed in security.js, so a compromised page cannot reach the
 * browser UI or the filesystem.
 */

const path = require('node:path');
const { Menu, WebContentsView, clipboard } = require('electron');

const FINGERPRINT_PRELOAD = path.join(__dirname, '..', 'preload', 'fingerprint.js');

/**
 * Read by the live renderer just before its tab is destroyed: scroll offset plus
 * the values of the fields the user had filled in. `pageState` alone does not
 * survive a restore into a fresh renderer, so this is what makes reopening a tab
 * land where the user left it.
 *
 * Password fields are never read, values are capped, and only fields the user
 * actually filled are kept.
 */
function captureViewState() {
  const fields = [];
  for (const node of globalThis.document.querySelectorAll('input, textarea, select')) {
    const key = node.id || node.name;
    if (!key) continue;
    if (node.tagName === 'SELECT') {
      if (node.value) fields.push([key, node.value.slice(0, 300)]);
    } else if (node.tagName === 'TEXTAREA') {
      if (node.value) fields.push([key, node.value.slice(0, 300)]);
    } else if (node.type === 'checkbox' || node.type === 'radio') {
      if (node.checked) fields.push([key, true]);
    } else if (
      ['text', 'search', 'email', 'url', 'tel', 'number', 'date', 'datetime-local'].includes(
        node.type,
      ) &&
      node.value
    ) {
      fields.push([key, node.value.slice(0, 300)]);
    }
  }
  return {
    scrollX: Math.round(globalThis.scrollX),
    scrollY: Math.round(globalThis.scrollY),
    fields: fields.slice(0, 40),
  };
}

/** `state` was produced by captureViewState in another renderer. */
function applyViewState(state) {
  if (!state) return;

  const apply = (notify) => {
    globalThis.scrollTo(
      Math.max(0, Number(state.scrollX) || 0),
      Math.max(0, Number(state.scrollY) || 0),
    );
    for (const [key, value] of state.fields || []) {
      const node =
        globalThis.document.getElementById(key) ||
        globalThis.document.querySelector(`[name="${globalThis.CSS.escape(String(key))}"]`);
      if (!node) continue;
      if (node.type === 'checkbox' || node.type === 'radio') node.checked = Boolean(value);
      else node.value = String(value);
      if (notify) node.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };

  // Now, and again once the page has had a chance to lay itself out. A timer as
  // well as a frame, because a window that is not on screen never paints and so
  // never runs requestAnimationFrame.
  apply(true);
  globalThis.setTimeout(() => apply(false), 60);
  globalThis.requestAnimationFrame(() => apply(false));
}

const brand = require('./brand');
const {
  canLoadInTab,
  clampZoom,
  displayUrl,
  hostFromUrl,
  hostRisk,
  internalUrl,
  isInternalUrl,
  isWebUrl,
  parseInternalUrl,
  stepZoom,
} = require('./policy');
const { isCertificateError, noteHttpsFailure } = require('./https');
const { contextMenuItems } = require('./menu');
const { setPageHost } = require('./page-registry');
const { hardenContent, secureWebPreferences } = require('./security');
const { planSleep } = require('./sleep');

/** Rendered height of the chrome before the UI reports its real size: tab
 * strip (44) + toolbar (50) + bottom border (1). Keep in step with chrome.css. */
const DEFAULT_CHROME_HEIGHT = 96;
const TOAST_MS = 3200;
const BLOCK_EMIT_MS = 200;

function defaultUrl() {
  return internalUrl('newtab');
}

/**
 * A page stylesheet that puts the chosen reading font in front of everything.
 *
 * The first rule covers the document and the second forces descendants to
 * inherit it, which is what overrides a site that names its own family. Code,
 * preformatted text and keyboard labels keep their monospace: a font chosen for
 * reading should not turn a code block into prose.
 */
function pageFontCss(stack) {
  const body = [
    'p', 'span', 'a', 'li', 'dt', 'dd', 'blockquote', 'figcaption', 'label',
    'button', 'input', 'select', 'textarea', 'td', 'th', 'div', 'summary',
    'legend', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  ].join(', ');
  return `html, body { font-family: ${stack} !important; }\n
body :where(${body}):not(:where(code, pre, kbd, samp, tt)) { font-family: inherit !important; }`;
}

/**
 * One tab in a window.
 *
 * `view` and `webContentsId` are empty exactly while the tab is asleep (or
 * deferred and not yet woken): a sleeping tab is a URL and a title with no
 * renderer behind it, which is what makes releasing it cheap.
 *
 * @typedef {object} Tab
 * @property {number} id
 * @property {import('electron').WebContentsView | null} view
 * @property {number} webContentsId
 * @property {Map<string, number>} blockedHosts
 * @property {string} title
 * @property {string} host
 * @property {{url: string, code: number, description: string, crashed?: boolean} | null} failed
 * @property {{url: string, entry: string} | null} phishing
 * @property {symbol | null} sleepToken
 * @property {{url: string, title: string, host: string, failed: object | null, trail: object | null, viewState: object | null} | null} asleep
 * @property {boolean} pinned
 * @property {number} lastActiveAt
 */

class TabManager {
  /**
   * @param {object} options
   * @param {import('electron').BaseWindow} options.window
   * @param {import('electron').WebContentsView} options.chromeView
   * @param {import('electron').Session} options.session
   * @param {string} options.background Colour behind a page before it paints.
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
   * @param {() => void} [options.onAddressFocus] Put focus back in the address bar,
   *   for a tab that was opened from there.
   * @param {(entry: object) => void} [options.onClosed] Hand the address, position
   *   and trail of a closed tab to the process that keeps the recently-closed list.
   * @param {(url: string) => string} [options.isPhishing] Returns the phishing-list
   *   entry for a URL, or ''. A listed page is never loaded: it is replaced by the
   *   interstitial, which keeps the address and offers a way back.
   * @param {(url: string) => Promise<string>} [options.isUnsafe] Optional async
   *   check, used after the local lists pass. A page it flags is also replaced by
   *   the interstitial before it is loaded.
   * @param {(text: string) => string} [options.onSearchSelection] Turns selected
   *   page text into the search URL the context menu opens.
   * @param {(host: string) => boolean} [options.isBlockingPaused] Whether the
   *   user paused ad blocking for this site.
   * @param {string} [options.pageFont] CSS family list a page is drawn in, or
   *   '' for whatever the page itself asks for.
   */
  constructor({
    window,
    chromeView,
    session,
    background,
    onChange,
    onVisit,
    isBookmarked,
    onContents,
    ready,
    zoomFor,
    onZoom,
    favicons,
    onFavicon,
    onAddressFocus,
    onClosed,
    isPhishing,
    isUnsafe,
    onSearchSelection,
    isBlockingPaused,
    pageFont,
  }) {
    this.window = window;
    this.chromeView = chromeView;
    this.session = session;
    // Without this a new WebContentsView paints white until its page has a
    // frame, which reads as a flash over a dark window.
    this.background = background || '#0b0d11';
    this.onChange = onChange;
    this.onVisit = onVisit;
    this.isBookmarked = isBookmarked || (() => false);
    this.onContents = onContents;
    this.ready = ready || (() => Promise.resolve());
    this.zoomFor = zoomFor || (() => 1);
    this.onZoom = onZoom || (() => {});
    this.favicons = favicons || null;
    this.onFavicon = onFavicon || null;
    this.onAddressFocus = onAddressFocus || (() => {});
    this.onClosed = onClosed || (() => {});
    this.isPhishing = isPhishing || (() => '');
    this.isUnsafe = isUnsafe || null;
    this.onSearchSelection = onSearchSelection || (() => '');
    // A site the user paused is still filtered when it is not this one, so the
    // shield has to be able to say "paused here" rather than "nothing blocked".
    this.isBlockingPaused = isBlockingPaused || (() => false);
    this.pageFont = String(pageFont ?? '');
    /** Inserted stylesheet key per live renderer, so a change replaces it. */
    this.fontKeys = new WeakMap();
    /**
     * Which application of the font a renderer is on. `insertCSS` can resolve
     * after the page navigated or the setting changed again, so a late result is
     * dropped (and its own rule removed) rather than stored as the live key.
     */
    this.fontTokens = new WeakMap();
    this.fontSeq = 0;
    /** A tab was opened from the address bar; it should own focus when ready. */
    this.addressFocusPending = false;

    /** @type {Tab[]} */
    this.tabs = [];
    this.activeId = null;
    /** The tab whose view is on screen; it may lag behind activeId until a new page paints. */
    this.shownId = null;
    this.nextId = 1;
    this.chromeHeight = DEFAULT_CHROME_HEIGHT;
    /** Width of the vertical tab rail; zero in the horizontal layout. */
    this.chromeLeft = 0;
    this.toast = null;
    this.toastTimer = null;
    this.emitTimer = null;
    this.findState = { open: false, matches: 0, active: 0 };
    /** WebContents ids with a browser-started internal navigation in flight. */
    this.internalLoads = new Set();
    /** Addresses this process is about to load, so its own load does not requeue. */
    this.pendingLoads = new Map();
    /** Per-renderer counter that drops a lookup the user navigated away from. */
    this.navigationSeq = new WeakMap();
  }

  // ---------------------------------------------------------------- lifecycle

  add(
    url = defaultUrl(),
    {
      activate = true,
      focusPage = true,
      index = null,
      history = null,
      viewState = null,
      defer = false,
      title = null,
      pinned = false,
    } = {},
  ) {
    const target = canLoadInTab(url) ? url : defaultUrl();
    const id = this.nextId++;
    const tab = {
      id,
      /** Null while the tab is asleep: there is no renderer to point at. */
      view: null,
      webContentsId: 0,
      blockedHosts: new Map(),
      title: 'New tab',
      host: '',
      /** The address this tab failed to load, while it shows the error page. */
      failed: null,
      /** The listed address this tab is refusing to load, and its list entry. */
      phishing: null,
      /** Set while a release is being prepared, so a click can cancel it. */
      sleepToken: null,
      /** What the page was showing, once its renderer has been released. */
      asleep: null,
      /** Kept at the front of the strip, and never released to save memory. */
      pinned: pinned === true,
      /** False until the page has painted its first frame, so a blank view never shows. */
      painted: false,
      lastActiveAt: Date.now(),
    };

    // Pinned tabs own the front of the strip, so a position outside their block
    // is clamped into it rather than splitting the group. A reopened tab goes
    // back where it was; a new one goes at the end of its own block.
    const pinnedCount = this.#pinnedCount();
    const lowest = tab.pinned ? 0 : pinnedCount;
    const highest = tab.pinned ? pinnedCount : this.tabs.length;
    const at = Number.isInteger(index)
      ? Math.max(lowest, Math.min(index, highest))
      : highest;
    this.tabs.splice(at, 0, tab);

    // A background new-tab page is generated locally and has no network or
    // page state to prepare. Starting it asleep avoids a whole renderer for a
    // tab that may not be looked at for a while; selecting it wakes it exactly
    // like any other sleeping tab. A restored session uses the same path for
    // every tab except the active one, so a restart does not spawn a renderer
    // for pages nobody has looked at yet.
    const deferred =
      defer || (!activate && !history && parseInternalUrl(target)?.page === 'newtab');
    if (deferred) {
      tab.asleep = {
        url: target,
        title: title || 'New tab',
        host: '',
        failed: null,
        trail: null,
        viewState: null,
      };
      tab.title = title || 'New tab';
      this.emit();
      return id;
    }

    const view = this.#openView(tab);
    this.#layout(tab);

    if (history?.entries?.length) {
      // Restoring the entries navigates to the active one itself, so there is no
      // second request for the same page. Only the addresses are kept (no
      // pageState), so going back or forward later re-requests that page.
      //
      // The contents are held in a local: `view.webContents` reads as undefined
      // once the view is gone, and a restore that settles after the tab was
      // closed would then throw out of the handler below as an unhandled
      // rejection. A destroyed WebContents object still answers `isDestroyed()`.
      const contents = view.webContents;
      const activeUrl = history.entries[history.index]?.url ?? history.entries.at(-1).url;
      if (parseInternalUrl(activeUrl)) this.internalLoads.add(contents.id);
      contents.navigationHistory
        .restore({ entries: history.entries, index: history.index })
        .then(() => {
          if (!contents.isDestroyed()) {
            contents
              .executeJavaScript(`(${applyViewState.toString()})(${JSON.stringify(viewState)})`, true)
              .catch(() => {});
          }
        })
        .catch(() => {
          // A rejection usually means the entry failed to load, which the
          // did-fail-load handler already turns into an error page. Only a tab
          // that committed nothing at all needs the plain load.
          if (!contents.isDestroyed() && !contents.getURL()) this.#load(contents, target);
        });
    } else {
      this.#load(view.webContents, target);
    }

    if (activate) this.activate(id, { focus: focusPage });
    else this.emit();
    return id;
  }

  close(id) {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return;

    // Work out what the tab was before its contents are gone. A tab showing an
    // error page belongs to the address that failed, not to our own page — and
    // replaying its error page as history would be nonsense.
    const closing = this.tabs[index];
    // A sleeping tab has no renderer, so its address and trail come from the
    // snapshot taken when it was released.
    const closingContents = closing.view?.webContents ?? null;
    const failedUrl = closing.failed?.url;
    const blockedUrl = closing.phishing?.url;
    const closedUrl =
      failedUrl || blockedUrl || closing.asleep?.url || closingContents?.getURL() || '';
    const record = canLoadInTab(closedUrl)
      ? {
          url: closedUrl,
          title: closing.title,
          index,
          at: Date.now(),
          trail: failedUrl || blockedUrl
            ? null
            : closing.asleep?.trail ??
              (closingContents
                ? {
                    entries: closingContents.navigationHistory.getAllEntries(),
                    index: Math.max(0, closingContents.navigationHistory.getActiveIndex()),
                  }
                : null),
        }
      : null;
    if (record && record.trail?.entries.length === 0) record.trail = null;

    const [tab] = this.tabs.splice(index, 1);
    if (tab.id === this.shownId) this.shownId = null;
    if (tab.view) {
      setPageHost(tab.webContentsId, '');
      try {
        this.window.contentView.removeChildView(tab.view);
      } catch {
        /* already detached */
      }
    }

    // The strip has already dropped the tab; the next one takes over now. The
    // renderer stays alive for a moment longer, because only it knows the scroll
    // position and what the user typed.
    if (this.tabs.length === 0) {
      // The replacement is a new tab page, so the address bar is what should
      // have focus — there is no page content to type into yet.
      this.add(undefined, { focusPage: false });
      this.onAddressFocus();
    } else if (this.activeId === id) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      this.activate(next.id);
    } else {
      this.emit();
    }

    this.#recordClosed(tab, record);
  }

  /**
   * Capture what the renderer knew, hand the entry over, and only then close it.
   * Keeping it alive for those few milliseconds is what makes scroll and form
   * values restorable — they exist nowhere outside the page.
   */
  async #recordClosed(tab, record) {
    const wc = tab.view?.webContents ?? null;
    // A tab that was asleep kept its scroll position and form values when it
    // was released; there is no renderer left to ask.
    let viewState = tab.asleep?.viewState ?? null;
    if (!viewState && wc && record?.trail && isWebUrl(record.url)) {
      viewState = await wc
        .executeJavaScript(`(${captureViewState.toString()})()`, true)
        .catch(() => null);
    }
    if (record) this.onClosed({ ...record, viewState });
    if (wc && !wc.isDestroyed()) wc.close();
  }

  activate(id, { focus = true } = {}) {
    const selected = this.tabs.find((tab) => tab.id === id);
    if (!selected) return;
    // A click on a tab outranks a release that is still gathering its snapshot.
    selected.sleepToken = null;
    if (selected.asleep) this.#wake(selected);
    this.activeId = id;
    selected.lastActiveAt = Date.now();

    // A view that has already painted can take the screen at once. A new or
    // woken one stays hidden until its first frame: showing an unpainted view
    // flashes its blank canvas, and the tab that was on screen covers that gap.
    if (!selected.view) {
      this.shownId = null;
    } else if (selected.painted) {
      this.shownId = id;
    }
    this.#syncVisibility();
    // The tab you switched to is what you type into next. Without this, focus
    // stayed on the view that was just hidden (or nowhere at all), so the
    // keyboard went to a page that was not on screen until you clicked one.
    const active = this.active;
    if (focus && active?.view && !active.view.webContents.isDestroyed()) {
      // A deliberate switch to a page cancels a pending "open from the address
      // bar" request: the user has just asked for page focus instead.
      this.addressFocusPending = false;
      active.view.webContents.focus();
    }
    this.emit();
  }

  cycle(delta) {
    if (this.tabs.length < 2) return;
    const index = this.tabs.findIndex((tab) => tab.id === this.activeId);
    const next = (index + delta + this.tabs.length) % this.tabs.length;
    this.activate(this.tabs[next].id);
  }

  /**
   * Move one tab within the strip, without dragging it. The active tab stays
   * active, the saved session follows the new order, and a move past either end
   * is a no-op rather than a wrap-around.
   */
  move(id, delta) {
    const from = this.tabs.findIndex((tab) => tab.id === id);
    if (from === -1 || !delta) return false;
    return this.moveTo(id, from + delta);
  }

  /**
   * Move one tab to a position in the strip, counted after the move. Dropping a
   * tab is an absolute destination rather than a step, and clamping here keeps
   * a stale drop index from either end of the strip harmless.
   */
  moveTo(id, index) {
    const from = this.tabs.findIndex((tab) => tab.id === id);
    if (from === -1 || !Number.isInteger(index)) return false;
    // Pinned and unpinned tabs are separate blocks: a move cannot carry one
    // across the boundary, so it stops at the edge of its own.
    const tab = this.tabs[from];
    const pinnedCount = this.#pinnedCount();
    const lowest = tab.pinned ? 0 : pinnedCount;
    const highest = tab.pinned ? pinnedCount - 1 : this.tabs.length - 1;
    const to = Math.max(lowest, Math.min(highest, index));
    if (to === from) return false;

    this.tabs.splice(from, 1);
    this.tabs.splice(to, 0, tab);
    this.emit();
    return true;
  }

  /** The tabs at the front of the strip: pinned, and never released. */
  #pinnedCount() {
    let count = 0;
    for (const tab of this.tabs) {
      if (!tab.pinned) break;
      count += 1;
    }
    return count;
  }

  /**
   * Pin or unpin one tab.
   *
   * A pinned tab sits at the front of the strip, is never released to save
   * memory, and is restored awake with the session. Unpinning puts it at the
   * head of the ordinary tabs. Returns whether anything changed.
   */
  setPinned(id, pinned = true) {
    const tab = this.tabs.find((entry) => entry.id === id);
    if (!tab) return false;
    const wanted = pinned === true;
    if (tab.pinned === wanted) return false;

    this.tabs.splice(this.tabs.indexOf(tab), 1);
    tab.pinned = wanted;
    // Either way it lands at the end of the pinned block: pinning joins it,
    // unpinning leaves the block for the head of the rest.
    this.tabs.splice(this.#pinnedCount(), 0, tab);
    // A tab being pinned is one the user asked to keep at hand, so it stops
    // being a sleeping placeholder now rather than on the next click.
    if (wanted && tab.asleep) this.#wake(tab);
    this.emit();
    return true;
  }

  /**
   * Close every tab except one, and except the pinned ones — a pin is the user
   * saying to keep that tab. The tab that was asked for ends up in front,
   * because closing the one in front activates a neighbour.
   */
  closeOthers(id) {
    if (!this.tabs.some((tab) => tab.id === id)) return false;
    for (const tab of [...this.tabs]) {
      if (tab.id !== id && !tab.pinned) this.close(tab.id);
    }
    this.activate(id);
    return true;
  }

  /**
   * Everything a new window needs to open the dragged tab again, captured while
   * its renderer still exists. The tab stays where it is until the new window is
   * ready, so a failed window does not lose the page.
   */
  async snapshotForDetach(id) {
    const tab = this.tabs.find((entry) => entry.id === id);
    if (!tab) return null;
    const wc = tab.view?.webContents ?? null;
    const alive = Boolean(wc) && !wc.isDestroyed();
    const url =
      tab.failed?.url ||
      tab.phishing?.url ||
      tab.asleep?.url ||
      (alive ? wc.getURL() : '') ||
      defaultUrl();
    if (!canLoadInTab(url)) return null;
    const trail =
      tab.failed || tab.phishing
        ? null
        : tab.asleep?.trail ??
          (alive
            ? {
                entries: wc.navigationHistory.getAllEntries(),
                index: Math.max(0, wc.navigationHistory.getActiveIndex()),
              }
            : null);
    let viewState = tab.asleep?.viewState ?? null;
    if (!viewState && alive && isWebUrl(url) && trail?.entries?.length) {
      viewState = await wc
        .executeJavaScript(`(${captureViewState.toString()})()`, true)
        .catch(() => null);
    }
    return {
      url,
      title: tab.title,
      history: trail?.entries?.length ? trail : null,
      viewState,
      pinned: Boolean(tab.pinned),
    };
  }

  /**
   * Remove a tab that a new window has taken over. It is not a close: there is
   * nothing for the recently-closed list, and no replacement tab is opened in a
   * window that is about to disappear.
   */
  removeDetached(id) {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return false;
    const [tab] = this.tabs.splice(index, 1);
    const wasActive = this.activeId === id;
    if (tab.id === this.shownId) this.shownId = null;

    if (tab.view) {
      setPageHost(tab.webContentsId, '');
      try {
        this.window.contentView.removeChildView(tab.view);
      } catch {
        /* already detached */
      }
      if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    }

    if (this.tabs.length === 0) {
      this.activeId = null;
      this.emit();
    } else if (wasActive) {
      // The new window owns focus now; selecting the next tab here is only so
      // the old window has something on screen, not so it can take it back.
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      this.activate(next.id, { focus: false });
    } else {
      this.emit();
    }
    return true;
  }

  /**
   * What a tab's right-click menu needs to know. `url` is the address the tab
   * stands for, including the one an error or warning page is standing in for,
   * so duplicating a tab that failed retries the address rather than reopening
   * our own error page.
   */
  tabDetails(id) {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index === -1) return null;
    const tab = this.tabs[index];
    const wc = tab.view?.webContents ?? null;
    const alive = Boolean(wc) && !wc.isDestroyed();
    const url =
      tab.failed?.url || tab.phishing?.url || tab.asleep?.url || (alive ? wc.getURL() : '');
    return {
      id,
      index,
      count: this.tabs.length,
      url,
      muted: alive && wc.isAudioMuted(),
      canMute: alive,
      canDuplicate: canLoadInTab(url),
      pinned: Boolean(tab.pinned),
      pinnedCount: this.#pinnedCount(),
    };
  }

  selectIndex(index) {
    const tab = index === -1 ? this.tabs[this.tabs.length - 1] : this.tabs[index];
    if (tab) this.activate(tab.id);
  }

  get active() {
    return this.tabs.find((tab) => tab.id === this.activeId) || null;
  }

  get contents() {
    return this.active?.view?.webContents || null;
  }

  // ----------------------------------------------------------------- sleeping

  /**
   * Release one background tab's renderer, keeping what it was showing.
   *
   * Scroll offset and form values exist nowhere but inside the page, so they are
   * captured first and re-applied by `#wake`; the trail comes from the
   * navigation history. Returns false when the tab cannot be released: it is on
   * screen, loading, making noise, or the user came back while the snapshot was
   * being taken.
   */
  async sleep(id) {
    const tab = this.tabs.find((entry) => entry.id === id);
    // A pinned tab is exactly what the user said to keep, whatever is pressing.
    if (!tab || tab.asleep || tab.pinned || tab.id === this.activeId) return false;
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed() || wc.isLoading() || wc.isCurrentlyAudible()) return false;
    // DevTools is attached to that renderer; releasing it would close them.
    if (wc.isDevToolsOpened()) return false;

    const failed = tab.failed ?? null;
    const url = failed?.url || wc.getURL();
    if (!url || !canLoadInTab(url)) return false;

    const trail = failed
      ? null
      : {
          entries: wc.navigationHistory.getAllEntries(),
          index: Math.max(0, wc.navigationHistory.getActiveIndex()),
        };

    const token = Symbol('sleep');
    tab.sleepToken = token;
    const viewState = isWebUrl(url)
      ? await wc.executeJavaScript(`(${captureViewState.toString()})()`, true).catch(() => null)
      : null;

    if (tab.sleepToken !== token || wc.isDestroyed() || tab.id === this.activeId) {
      tab.sleepToken = null;
      return false;
    }
    tab.sleepToken = null;

    const view = tab.view;
    if (tab.id === this.shownId) this.shownId = null;
    tab.asleep = {
      url,
      title: tab.title,
      host: tab.host,
      failed,
      trail: trail?.entries?.length ? trail : null,
      viewState,
    };
    tab.view = null;
    tab.webContentsId = 0;
    tab.failed = null;
    try {
      this.window.contentView.removeChildView(view);
    } catch {
      /* already detached */
    }
    wc.close();
    this.emit();
    return true;
  }

  /**
   * Release the background tabs that have been idle long enough — or, under
   * memory pressure, the oldest ones that are fair game at all. Oldest first,
   * so a tab you were just reading is the last to go.
   *
   * @param {object} [options]
   * @param {number} [options.now]
   * @param {number} [options.timeoutMs]
   * @param {boolean} [options.pressure]
   * @param {number} [options.max]
   */
  async sleepIdle({ now = Date.now(), timeoutMs = 0, pressure = false, max } = {}) {
    const live = (wc) => Boolean(wc) && !wc.isDestroyed();
    const ids = planSleep(
      this.tabs.map((tab) => ({
        id: tab.id,
        active: tab.id === this.activeId,
        asleep: Boolean(tab.asleep),
        pinned: Boolean(tab.pinned),
        loading: live(tab.view?.webContents) && tab.view.webContents.isLoading(),
        audible: live(tab.view?.webContents) && tab.view.webContents.isCurrentlyAudible(),
        lastActiveAt: tab.lastActiveAt,
      })),
      { now, timeoutMs, pressure, max },
    );

    let slept = 0;
    for (const id of ids) {
      if (await this.sleep(id)) slept += 1;
    }
    return slept;
  }

  /**
   * Rebuild a released tab. The trail is restored rather than replayed, so the
   * active page loads once, and then its scroll offset and form values are put
   * back where the user left them.
   */
  #wake(tab) {
    const snapshot = tab.asleep;
    tab.asleep = null;
    if (!snapshot) return;

    tab.title = snapshot.title || 'New tab';
    tab.host = snapshot.host ?? '';
    tab.failed = snapshot.failed ?? null;
    this.#openView(tab);
    const wc = tab.view.webContents;

    const restoreState = () => {
      if (!snapshot.viewState || wc.isDestroyed()) return;
      wc.executeJavaScript(
        `(${applyViewState.toString()})(${JSON.stringify(snapshot.viewState)})`,
        true,
      ).catch(() => {});
    };

    if (snapshot.trail?.entries?.length) {
      const active = snapshot.trail.entries[snapshot.trail.index]?.url ?? '';
      if (parseInternalUrl(active)) this.internalLoads.add(wc.id);
      wc.navigationHistory
        .restore({ entries: snapshot.trail.entries, index: snapshot.trail.index })
        .then(restoreState)
        .catch((error) => {
          console.warn(`[${brand.slug}] could not restore a woken tab:`, error?.message ?? error);
          // A failed entry is turned into an error page by did-fail-load; only a
          // tab that committed nothing at all needs the plain load.
          if (!wc.isDestroyed() && !wc.getURL()) this.#load(wc, snapshot.url);
        });
      return;
    }

    wc.once('did-finish-load', restoreState);
    this.#load(wc, snapshot.url);
  }

  /** Show only the painted tab that owns the screen; hide everything else. */
  #syncVisibility() {
    for (const tab of this.tabs) {
      if (!tab.view || tab.view.webContents.isDestroyed()) continue;
      const show = tab.id === this.shownId && tab.painted === true;
      tab.view.setVisible(show);
      if (show) this.#layout(tab);
    }
  }

  /**
   * Reveal a new view only after its document has painted. dom-ready fires once
   * the page is parsed and styled; two animation frames later the first frame has
   * reached the compositor. The timer is the fallback for a page that never
   * becomes ready, so a broken page cannot leave the view hidden forever.
   */
  #awaitFirstPaint(tab) {
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    let settled = false;
    const reveal = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      wc.removeListener('dom-ready', onDomReady);
      if (wc.isDestroyed() || tab.view?.webContents !== wc) return;
      tab.painted = true;
      if (tab.id === this.activeId && tab.id !== this.shownId) {
        this.shownId = tab.id;
        this.#syncVisibility();
        // A view that stayed hidden could not take focus when it was selected.
        // Hand it the keyboard now, unless the address bar was just asked for
        // focus or the user has already moved focus to the chrome.
        const chromeFocused = this.chromeView?.webContents?.isFocused?.() ?? false;
        if (!this.addressFocusPending && !chromeFocused && this.window.isFocused()) wc.focus();
      }
    };
    const onDomReady = () => {
      // The empty document a fresh view starts on can be ready before the real
      // navigation arrives; only the page that was asked for counts.
      if (!wc.getURL()) return;
      wc.executeJavaScript(
        'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
        true,
      ).then(reveal, reveal);
    };
    const fallback = setTimeout(reveal, 350);
    fallback.unref?.();
    wc.on('dom-ready', onDomReady);
  }

  /** Give a tab a renderer: create the view, harden it, put it in the window. */
  #openView(tab) {
    // Page content always lives in this window's session (the default session,
    // or the throwaway partition of a private window).
    const view = new WebContentsView({
      // Spelling is enabled on the view; the session-level switch in Settings is
      // what turns dictionaries on and off without rebuilding open tabs.
      webPreferences: secureWebPreferences({
        session: this.session,
        spellcheck: true,
        // The only page preload: local, fixed, and it exposes no bridge.
        preload: FINGERPRINT_PRELOAD,
      }),
    });
    view.setBackgroundColor(this.background);
    tab.view = view;
    tab.painted = false;
    tab.webContentsId = view.webContents.id;
    tab.blockedHosts = new Map();
    this.#wire(tab);
    this.#awaitFirstPaint(tab);
    // Hide before mounting: a view added visible can paint one frame of its
    // background before the new page has anything to show.
    view.setVisible(false);
    this.window.contentView.addChildView(view);
    return view;
  }

  /** Repaint the layer behind every page, e.g. after the theme mode flips. */
  setBackground(color) {
    this.background = color;
    for (const tab of this.tabs) {
      if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.setBackgroundColor(color);
    }
  }

  // ---------------------------------------------------------------- navigation

  navigate(url) {
    if (!canLoadInTab(url)) {
      this.notify(`Blocked navigation to ${String(url).slice(0, 60)}`);
      return;
    }
    // The user is driving now; a request to focus the address bar belonged to
    // the tab that was just opened, not to whatever they are navigating to.
    this.addressFocusPending = false;
    if (this.contents) this.#load(this.contents, url);
  }

  /**
   * What each tab is showing, for the saved session: address and title only.
   * Pages that are about another address (error, blocked) are the address they
   * describe, so a restart brings back where the user was trying to go.
   */
  sessionTabs() {
    const entries = [];
    for (const tab of this.tabs) {
      const wc = tab.view?.webContents ?? null;
      const alive = Boolean(wc) && !wc.isDestroyed();
      const url =
        tab.failed?.url || tab.phishing?.url || tab.asleep?.url || (alive ? wc.getURL() : '');
      if (!url || url.startsWith('data:')) continue;
      const internal = parseInternalUrl(url);
      if (internal && ['newtab', 'error', 'blocked'].includes(internal.page)) continue;
      if (!internal && !isWebUrl(url)) continue;
      entries.push({ url, title: tab.title, pinned: Boolean(tab.pinned) });
    }
    return entries;
  }

  /**
   * Load only once request filtering is live. The engine is warmed at startup,
   * so this normally costs nothing; on a cold start it is what stops the very
   * first page from loading with trackers and malware hosts unfiltered.
   */
  /** The local lists first, then the optional live lookup. Never throws. */
  async #listed(url) {
    const local = this.isPhishing(url);
    if (local) return local;
    if (!this.isUnsafe) return '';
    try {
      return (await this.isUnsafe(url)) || '';
    } catch {
      return '';
    }
  }

  #beginNavigation(webContents) {
    const token = (this.navigationSeq.get(webContents) ?? 0) + 1;
    this.navigationSeq.set(webContents, token);
    return token;
  }

  #currentNavigation(webContents) {
    return this.navigationSeq.get(webContents) ?? 0;
  }

  /**
   * A renderer-initiated navigation was held back so the live check could run.
   * Only the newest attempt may load: a result for a page the user has already
   * left must not replace what they are looking at now.
   */
  async #checkedLoad(tab, webContents, url) {
    const token = this.#beginNavigation(webContents);
    const entry = await this.#listed(url);
    if (this.#currentNavigation(webContents) !== token || webContents.isDestroyed()) return;
    if (entry) {
      this.#showBlocked(tab, url, entry);
      return;
    }
    await this.#load(webContents, url, { checked: true });
  }

  async #load(webContents, url, { checked = false } = {}) {
    const internal = parseInternalUrl(url);
    // A listed host is never loaded, however the navigation was started: an
    // address typed in, a restored history entry, or a link the page followed.
    let listed = '';
    if (internal) {
      listed = this.isPhishing(url);
    } else if (!checked) {
      const token = this.#beginNavigation(webContents);
      listed = await this.#listed(url);
      if (this.#currentNavigation(webContents) !== token || webContents.isDestroyed()) return;
    }
    if (listed) {
      const tab = this.tabs.find((entry) => entry.view?.webContents === webContents);
      if (tab) {
        this.#showBlocked(tab, url, listed);
        return;
      }
    }

    // Internal pages are generated by this process and their CSP allows no
    // network at all, so there is nothing for the filter engine to judge. Making
    // them wait for it left a cold start looking at a blank window until the
    // lists finished loading — or until the fetch timed out. Only content that
    // can actually request something waits.
    if (!internal) {
      try {
        await this.ready();
      } catch {
        /* filtering unavailable: policy in security.js still applies */
      }
    }
    if (webContents.isDestroyed()) return;

    // Marks a navigation this process started, so the internal page's own 302
    // back to a clean URL is not mistaken for a page trying to reach flint://.
    if (internal) this.internalLoads.add(webContents.id);
    else this.internalLoads.delete(webContents.id);

    this.pendingLoads.set(webContents.id, url);
    webContents.loadURL(url).catch((error) => {
      // -3/ERR_ABORTED means a newer navigation superseded this one, which is
      // normal clicking behaviour, not a failure.
      if (String(error?.message ?? '').includes('ERR_ABORTED')) return;
      console.warn(`[${brand.slug}] navigation failed:`, error?.message ?? error);
    });
  }

  /**
   * Replace a listed page with the warning page, keeping the address it stands
   * for so the bar, the reload button and the closed-tab record stay honest.
   */
  #showBlocked(tab, url, entry) {
    const wc = tab.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    tab.phishing = { url, entry };
    tab.blockedHosts.clear();
    tab.failed = null;
    this.internalLoads.add(wc.id);
    wc.loadURL(internalUrl('blocked', { url, entry, host: hostFromUrl(url) })).catch(() => {});
    this.emit();
  }

  /**
   * "Continue anyway" is the one navigation out of the warning page that is
   * allowed to reach a listed host. Nothing else can forge it: a page cannot put
   * itself on flint://blocked, so being there is proof this process wrote it.
   */
  #allowedThrough(tab, wc, url) {
    if (!tab.phishing || tab.phishing.url !== url) return false;
    return parseInternalUrl(wc.getURL())?.page === 'blocked';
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

  /**
   * Mute or unmute one tab. The flag lives on that tab's WebContents, so it
   * follows the page across navigations and is what every later play obeys.
   * Returns the new state, or null when there is no live page to mute.
   */
  toggleMute(id) {
    const tab = this.tabs.find((entry) => entry.id === id);
    const wc = tab?.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    wc.setAudioMuted(!wc.isAudioMuted());
    this.emit();
    return wc.isAudioMuted();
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

  /**
   * Ask for the address bar to keep focus for the tab that is about to open.
   *
   * Chromium gives a newly shown view focus a moment after it becomes visible,
   * which is after the command that opened the tab has returned. Remembering the
   * request and answering it from the tab's `did-finish-load` is what stops a new
   * tab from swallowing the keystroke the user is already typing.
   */
  requestAddressFocus() {
    this.addressFocusPending = true;
  }

  setChromeHeight(height) {
    const clamped = Math.max(40, Math.min(600, Math.round(height)));
    if (clamped === this.chromeHeight) return;
    this.chromeHeight = clamped;
    this.layout();
  }

  /** Move the page right when the tab rail takes the left edge. */
  setChromeLeft(left) {
    const clamped = Math.max(0, Math.min(600, Math.round(left)));
    if (clamped === this.chromeLeft) return;
    this.chromeLeft = clamped;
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
    // A released tab has no renderer, and 0 is not an id to match against.
    if (!webContentsId) return;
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
    const wc = tab?.view?.webContents ?? null;
    const url = wc && !wc.isDestroyed() ? wc.getURL() : '';
    const internal = parseInternalUrl(url);
    // On the error and warning pages, the address bar and the security indicator
    // describe the address they are about, not our own page.
    const failed = internal?.page === 'error' ? tab?.failed ?? null : null;
    const blockedPage = internal?.page === 'blocked' ? tab?.phishing ?? null : null;
    const shownUrl = blockedPage?.url ?? failed?.url ?? url;
    const site = internal ? '' : hostFromUrl(url);
    const blocked = this.#blockedSummary(tab);
    const blockingPaused = Boolean(site) && this.isBlockingPaused(site);

    return {
      tabs: this.tabs.map((entry) => {
        const entryContents = entry.view?.webContents ?? null;
        const alive = Boolean(entryContents) && !entryContents.isDestroyed();
        const entryUrl = alive ? entryContents.getURL() : entry.asleep?.url ?? '';
        return {
          id: entry.id,
          title: entry.title || 'New tab',
          // The address the tab stands for, so the tab search can match on it.
          url: entryUrl,
          active: entry.id === this.activeId,
          loading: alive && entryContents.isLoading(),
          internal: Boolean(parseInternalUrl(entryUrl)),
          host: parseInternalUrl(entryUrl) ? '' : hostFromUrl(entryUrl),
          /** Released to save memory: clicking it rebuilds the page. */
          sleeping: Boolean(entry.asleep),
          /** Kept at the front of the strip, and never released. */
          pinned: Boolean(entry.pinned),
          /** Playing sound right now, and whether that sound is silenced. */
          audible: alive && entryContents.isCurrentlyAudible(),
          muted: alive && entryContents.isAudioMuted(),
        };
      }),
      active: tab
        ? {
            id: tab.id,
            url: shownUrl,
            displayUrl: displayUrl(shownUrl),
            site,
            hostRisk: hostRisk(site),
            secure: url.startsWith('https://'),
            /** Nothing on an error page is a connection to read a verdict from. */
            failed: Boolean(failed),
            /** The page was replaced by the phishing warning. */
            phishing: Boolean(blockedPage),
            internal: internal?.page || null,
            loading: Boolean(wc?.isLoading()),
            canGoBack: Boolean(wc?.navigationHistory.canGoBack()),
            canGoForward: Boolean(wc?.navigationHistory.canGoForward()),
            zoom: Number(clampZoom(wc && !wc.isDestroyed() ? wc.getZoomFactor() : 1)),
            bookmarked: Boolean(site && isWebUrl(url) && this.isBookmarked(url)),
            canBookmark: Boolean(site && isWebUrl(url)),
            blocked: blocked.total,
            blockedHosts: blocked.hosts,
            /** The per-site pause, so the shield can show it instead of a zero. */
            blockingPaused,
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

  /**
   * The strip as restorable records, for a window that is closing.
   *
   * Taken while the views still exist, so every tab keeps its own trail and its
   * place in the strip. Scroll and form state are not captured: the window is
   * already on its way out and no renderer is going to answer in time, which is
   * a fair trade for bringing the whole set back.
   */
  snapshotWindow() {
    const activeAt = this.tabs.findIndex((tab) => tab.id === this.activeId);
    const taken = [];
    this.tabs.forEach((tab, place) => {
      const wc = tab.view?.webContents ?? null;
      const alive = Boolean(wc) && !wc.isDestroyed();
      // A tab whose page has not committed yet has no address to ask for, so it
      // comes back as the new tab page it was showing rather than vanishing.
      const url = (alive ? wc.getURL() : tab.asleep?.url ?? '') || defaultUrl();
      if (!canLoadInTab(url)) return;
      const trail =
        tab.asleep?.trail ??
        (alive
          ? {
              entries: wc.navigationHistory.getAllEntries(),
              index: Math.max(0, wc.navigationHistory.getActiveIndex()),
            }
          : null);
      taken.push({
        place,
        url,
        title: tab.title ?? '',
        pinned: tab.pinned === true,
        trail: trail?.entries?.length ? trail : null,
      });
    });
    const activeIndex = Math.max(
      0,
      taken.findIndex((entry) => entry.place === activeAt),
    );
    return {
      tabs: taken.map(({ place, ...entry }) => entry),
      activeIndex,
    };
  }

  /**
   * Put the reading font into one renderer, replacing the rule inserted into
   * the previous document. Internal pages are skipped: they follow the setting
   * in their own stylesheet, and it would flatten the monospace details they
   * deliberately keep.
   *
   * @param {import('electron').WebContents} wc
   */
  #applyPageFont(wc) {
    if (wc.isDestroyed()) return;
    const token = ++this.fontSeq;
    this.fontTokens.set(wc, token);
    const previous = this.fontKeys.get(wc);
    if (previous !== undefined) {
      wc.removeInsertedCSS(previous).catch(() => {});
      this.fontKeys.delete(wc);
    }
    if (!this.pageFont || isInternalUrl(wc.getURL())) return;
    wc.insertCSS(pageFontCss(this.pageFont))
      .then((key) => {
        // A newer document or a newer setting has taken over. The rule that just
        // landed belongs to neither, so remove it here instead of leaking it.
        if (wc.isDestroyed() || this.fontTokens.get(wc) !== token) {
          wc.removeInsertedCSS(key).catch(() => {});
          return;
        }
        this.fontKeys.set(wc, key);
      })
      .catch(() => {});
  }

  /**
   * Change the font every page in this window is drawn in, including the ones
   * already open. An empty value returns each page to its own typefaces.
   *
   * @param {string} stack CSS family list, or '' for the page's own font.
   */
  setPageFont(stack) {
    const next = String(stack ?? '');
    if (next === this.pageFont) return;
    this.pageFont = next;
    for (const tab of this.tabs) {
      const wc = tab.view?.webContents;
      if (wc && !wc.isDestroyed()) this.#applyPageFont(wc);
    }
  }

  destroy() {
    clearTimeout(this.toastTimer);
    clearTimeout(this.emitTimer);
    for (const tab of this.tabs) {
      if (!tab.view) continue; // already released, nothing to detach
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

  /**
   * Run one item from the context menu.
   *
   * `params` is Chromium's report of what was under the pointer, so a link or an
   * image address is checked again by menu.js before it is offered and arrives
   * here only when it is a real http(s) URL.
   */
  #contextAction(tab, wc, id, params, word = '') {
    if (!wc || wc.isDestroyed() || tab.id !== this.activeId) return;

    switch (id) {
      case 'spell-suggestion':
        if (word) wc.replaceMisspelling(word);
        break;
      case 'add-to-dictionary': {
        const entry = String(params.misspelledWord ?? '').trim();
        if (!entry) break;
        try {
          wc.session.addWordToSpellCheckerDictionary(entry.slice(0, 80));
        } catch {
          this.notify('That word could not be added');
        }
        break;
      }
      case 'back':
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'reload':
        this.reload();
        break;
      case 'open-link-tab':
        // A background tab, like every browser's "open in new tab": the page
        // the user was reading stays in front.
        this.add(params.linkURL, { activate: false, focusPage: false });
        break;
      case 'copy-link':
        clipboard.writeText(params.linkURL);
        break;
      case 'open-image-tab':
        this.add(params.srcURL, { activate: false, focusPage: false });
        break;
      case 'copy-image':
        wc.copyImageAt(params.x, params.y);
        break;
      case 'copy-image-address':
        clipboard.writeText(params.srcURL);
        break;
      case 'undo':
        wc.undo();
        break;
      case 'redo':
        wc.redo();
        break;
      case 'cut':
        wc.cut();
        break;
      case 'copy':
        wc.copy();
        break;
      case 'paste':
        wc.paste();
        break;
      case 'select-all':
        wc.selectAll();
        break;
      case 'search-selection': {
        const url = this.onSearchSelection(String(params.selectionText ?? ''));
        if (url) this.add(url);
        break;
      }
      case 'inspect':
        wc.inspectElement(params.x, params.y);
        break;
      default:
        break;
    }
  }

  /** Re-apply the remembered zoom for whatever this tab just navigated to. */
  #applyZoom(tab, url) {
    const wc = tab?.view?.webContents;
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

    // A document is replaced on every navigation, so the page font is put back
    // when the new one is ready rather than once per tab.
    wc.on('dom-ready', () => this.#applyPageFont(wc));

    // A right-click menu is the one browser surface the chrome cannot draw, so
    // it is built here from a description the unit suite can read. Every action
    // runs in this process: the page contributes coordinates and a link, never
    // code.
    wc.on('context-menu', (_event, params) => {
      const items = contextMenuItems(params, {
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
      /** @type {import('electron').MenuItemConstructorOptions[]} */
      const template = items.map((item) =>
        item.separator
          ? { type: 'separator' }
          : {
              label: item.label,
              enabled: item.enabled !== false,
              click: () => this.#contextAction(tab, wc, item.id, params, item.word),
            },
      );
      // The frame parameter is accepted on every platform and used where the
      // desktop supports attachable context menus.
      Menu.buildFromTemplate(template).popup({ window: this.window, frame: params.frame });
    });

    // Any of these means the marked navigation has resolved one way or another.
    wc.on('will-navigate', (event, url) => {
      this.internalLoads.delete(wc.id);
      // A link followed out of the new tab page is the user choosing a page,
      // not asking for the address bar.
      this.addressFocusPending = false;

      // A load this process started is already checked. It still gets the
      // local-list check below: that check is free, and a stale pending entry
      // must never be a way around a listed host.
      const ownLoad = this.pendingLoads.get(wc.id) === url;
      if (ownLoad) this.pendingLoads.delete(wc.id);

      if (this.#allowedThrough(tab, wc, url)) {
        tab.phishing = null;
        return;
      }
      const listed = this.isPhishing(url);
      if (listed) {
        event.preventDefault();
        this.#showBlocked(tab, url, listed);
        return;
      }
      if (!ownLoad && this.isUnsafe && isWebUrl(url)) {
        event.preventDefault();
        this.#checkedLoad(tab, wc, url);
      }
    });

    // A short-link service or an ad redirect is a common way to land on a listed
    // host without ever typing it: cancel the redirect and show the warning.
    wc.on('will-redirect', (event, url) => {
      const ownLoad = this.pendingLoads.get(wc.id) === url;
      if (ownLoad) this.pendingLoads.delete(wc.id);
      const listed = this.isPhishing(url);
      if (listed) {
        event.preventDefault();
        this.#showBlocked(tab, url, listed);
        return;
      }
      if (!ownLoad && this.isUnsafe && isWebUrl(url)) {
        event.preventDefault();
        this.#checkedLoad(tab, wc, url);
      }
    });
    wc.on('did-navigate', (_event, url) => {
      this.pendingLoads.delete(wc.id);
      if (!parseInternalUrl(url)) this.internalLoads.delete(wc.id);
    });

    wc.on('did-start-loading', () => {
      if (tab.id === this.activeId) this.emit();
    });

    wc.on('did-finish-load', () => {
      if (!this.addressFocusPending || tab.id !== this.activeId) return;
      this.addressFocusPending = false;
      // The request exists because a new tab page was opened; anything else
      // that finished loading here is something the user navigated to.
      if (parseInternalUrl(wc.getURL())?.page !== 'newtab') return;
      // Only if the page actually took it: re-focusing a bar that already has
      // focus would select the text again under the user's cursor.
      if (wc.isFocused()) this.onAddressFocus();
    });

    wc.on('did-stop-loading', () => {
      this.pendingLoads.delete(wc.id);
      this.internalLoads.delete(wc.id);
      if (tab.id === this.activeId) this.emit();
      const url = wc.getURL();
      if (this.onVisit && isWebUrl(url)) this.onVisit({ url, title: tab.title });
    });

    wc.on('did-navigate', (_event, url) => {
      tab.blockedHosts.clear(); // counters describe the page you are on
      // Anything that is not the error or warning page is a fresh start for this tab.
      const page = parseInternalUrl(url)?.page;
      if (page !== 'error') tab.failed = null;
      if (page !== 'blocked') tab.phishing = null;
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
      this.pendingLoads.delete(wc.id);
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

    /**
     * The renderer behind this tab is gone.
     *
     * The WebContents survives a crash — the next load starts a new process — so
     * the tab is not dead, it just has nothing in it. A crashed web page becomes
     * the error page for the address it was showing, which says what happened and
     * offers the reload; our own pages are reloaded directly, because they are
     * local and the error page about a `flint://` address would help nobody.
     */
    wc.on('render-process-gone', (_event, details) => {
      // Closing a tab, or releasing a sleeping one, ends its process on purpose.
      if (details.reason === 'clean-exit' || wc.isDestroyed()) return;
      const url = wc.getURL();
      if (!url) return;

      // Chromium is still tearing the dead renderer down while this event runs,
      // and a load started from inside it is swallowed — the tab then sits at
      // "loading" forever, because the navigation never begins. The replacement
      // page is loaded on the next turn of the loop, once that teardown is done.
      const replaceWith = (target) =>
        setTimeout(() => {
          if (!wc.isDestroyed()) this.#load(wc, target);
        }, 0);

      if (parseInternalUrl(url)) {
        replaceWith(url);
        this.notify('That page stopped and was reloaded');
        return;
      }

      tab.failed = { url, code: 0, description: details.reason, crashed: true };
      replaceWith(internalUrl('error', { url, crashed: '1' }));
      this.notify('This page stopped working');
    });

    // Playing or pausing sound is the only signal that the tab strip's speaker
    // needs; the state itself is read from the WebContents on every render.
    wc.on('audio-state-changed', () => this.emit());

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
    if (!tab || !tab.view) return;
    if (tab.id !== this.activeId && tab.id !== this.shownId) return;
    const [width, height] = this.window.getContentSize();
    const top = this.chromeHeight;
    const left = this.chromeLeft;
    tab.view.setBounds({
      x: left,
      y: top,
      width: Math.max(0, width - left),
      height: Math.max(0, height - top),
    });
  }
}

module.exports = { DEFAULT_CHROME_HEIGHT, TabManager, defaultUrl };
