'use strict';

/**
 * Browser chrome UI.
 *
 * Everything rendered here originates in web pages (titles, blocked host names,
 * the URL), so it is written with `textContent` only — never `innerHTML`.
 */

const api = window.flint;

/**
 * One element of the chrome's own markup, typed as what its id is. The cast is
 * the point: `getElementById` can only promise an `HTMLElement`, and a `.value`
 * on the wrong element is a bug that otherwise shows up as a click that does
 * nothing. The map lives in `flint.d.ts` beside the bridge it belongs to.
 *
 * @template {keyof FlintChromeElements} K
 * @param {K} id
 * @returns {FlintChromeElements[K]}
 */
function byId(id) {
  return /** @type {FlintChromeElements[K]} */ (
    /** @type {unknown} */ (document.getElementById(id))
  );
}

const tabsEl = byId('tabs');
const newTabButton = byId('new-tab');
const backButton = byId('back');
const forwardButton = byId('forward');
const reloadButton = byId('reload');
const omnibox = byId('omnibox');
const address = byId('address');
const security = byId('security');
const bookmarkButton = byId('bookmark');
const shieldButton = byId('shield');
const shieldCount = byId('shield-count');
const shieldPanel = byId('shield-panel');
const shieldList = byId('shield-list');
const shieldTotal = byId('shield-total');
const shieldNote = byId('shield-note');
const resumeBlocking = byId('resume-blocking');
const toast = byId('toast');
const statusLine = byId('statusbar');
const chromeEl = byId('chrome');
const findbar = byId('findbar');
const findInput = byId('find-input');
const findCount = byId('find-count');
const privateBadge = byId('private-badge');
const riskBadge = byId('host-risk');
const settingsButton = byId('settings');
const addonsButton = byId('addons');
const homeButton = byId('home');
const bookmarksButton = byId('bookmarks');
const bookmarksBar = byId('bookmarks-bar');
const historyButton = byId('history');
const zoomButton = byId('zoom');
const downloadsButton = byId('downloads');
const downloadsDot = byId('downloads-dot');
const downloadsPanel = byId('downloads-panel');
const downloadsList = byId('downloads-list');
const downloadsTotal = byId('downloads-total');
const menuButton = byId('menu');
const defaultbar = byId('defaultbar');
const defaultQuestion = byId('default-question');
const defaultNotNow = byId('default-not-now');
const defaultSet = byId('default-set');
const closedButton = byId('closed');
const closedPanel = byId('closed-panel');
const tabSearchButton = byId('tab-search');
const tabSearchPanel = byId('tab-search-panel');
const tabSearchInput = byId('tab-search-input');
const tabSearchList = byId('tab-search-list');
const tabSearchTotal = byId('tab-search-total');
const closedList = byId('closed-list');
const closedTotal = byId('closed-total');
const suggestionsEl = byId('suggestions');
const permissionbar = byId('permissionbar');
const permissionHost = byId('permission-host');
const permissionWant = byId('permission-want');
const permissionBlock = byId('permission-block');
const permissionOnce = byId('permission-once');
const permissionSite = byId('permission-site');
const authbar = byId('authbar');
const authHost = byId('auth-host');
const authNote = byId('auth-note');
const authForm = byId('auth-form');
const authUser = byId('auth-user');
const authPass = byId('auth-pass');
const authCancel = byId('auth-cancel');
const bookmarkbar = byId('bookmarkbar');
const bookmarkTitle = byId('bookmark-title');
const bookmarkHost = byId('bookmark-host');
const bookmarkForm = byId('bookmark-form');
const bookmarkName = byId('bookmark-name');
const bookmarkFolder = byId('bookmark-folder');
const bookmarkNewFolder = byId('bookmark-new-folder');
const bookmarkRemove = byId('bookmark-remove');
const bookmarkCancel = byId('bookmark-cancel');
const assistantButton = byId('assistant');
const assistantPanel = byId('assistant-panel');
const assistantMessages = byId('assistant-messages');
const assistantForm = byId('assistant-form');
const assistantInput = byId('assistant-input');
const assistantSend = byId('assistant-send');
const assistantStop = byId('assistant-stop');
const assistantClear = byId('assistant-clear');
const assistantSetup = byId('assistant-setup');
const assistantStatus = byId('assistant-status');

const isPrivate = new URLSearchParams(window.location.search).get('private') === '1';

let state = { tabs: [], active: null, find: { open: false, matches: 0, active: 0 }, theme: null };
let editing = false;
let toastTimeout = null;
let panelOpen = false;
let downloadsOpen = false;
let closedOpen = false;
let tabSearchOpen = false;
let tabSearchIndex = 0;
let assistantOpen = false;
let assistantEntries = [];
let assistantBusy = false;
let findOpen = false;
let downloads = [];
let closedTabs = [];
let bookmarks = [];
let bookmarkFolders = [];
let bookmarksBarEnabled = false;
let bookmarksSignature = '';
let appliedTheme = '';

/** Icons arrive per host, once, instead of riding along in every state message. */
const favicons = new Map();

if (isPrivate) {
  document.body.dataset.private = '1';
  privateBadge.hidden = false;
}

/**
 * Apply the resolved theme. Neutral surfaces come from CSS (driven by
 * `prefers-color-scheme`, which the main process sets from the user's choice),
 * so only the accent has to be written here — it is a computed set of variables
 * that depends on both the accent and the mode.
 */
/** Live shortcut labels, so a tooltip never advertises a key the user moved. */
const shortcutLabels = {};
function shortcutTitle(base, command) {
  const key = shortcutLabels[command];
  return key ? `${base} (${key})` : base;
}

function applyTheme(theme) {
  if (!theme) return;
  // Every state message carries the theme, but only a real change should touch
  // the stylesheet: rewriting the custom properties restyles the whole chrome.
  let signature = '';
  try {
    signature = JSON.stringify(theme);
  } catch {
    signature = '';
  }
  if (signature && signature === appliedTheme) return;
  appliedTheme = signature;
  for (const key of Object.keys(shortcutLabels)) delete shortcutLabels[key];
  if (theme.shortcuts && typeof theme.shortcuts === 'object') {
    for (const [command, label] of Object.entries(theme.shortcuts)) {
      if (/^[A-Za-z]{1,16}$/.test(command) && typeof label === 'string' && label.length <= 24) {
        shortcutLabels[command] = label;
      }
    }
  }
  newTabButton.title = shortcutTitle('New tab', 'newTab');
  backButton.title = shortcutTitle('Back', 'back');
  forwardButton.title = shortcutTitle('Forward', 'forward');
  reloadButton.title = shortcutTitle('Reload', 'reload');
  bookmarkButton.title = shortcutTitle('Bookmark this page', 'bookmark');
  const title = (id, base, command) => {
    const node = document.getElementById(id);
    if (node) node.title = shortcutTitle(base, command);
  };
  title('zoom', 'Reset zoom to 100%', 'zoomReset');
  title('downloads', 'Downloads', 'downloads');
  title('closed', 'Recently closed tabs', 'reopenTab');
  title('bookmarks', 'Bookmarks', 'bookmarks');
  title('history', 'History', 'history');
  title('addons', 'Add-ons', 'addons');
  title('settings', 'Settings', 'settings');
  // Tabs already drawn keep their old tooltip unless it is rewritten here: a
  // remap must not leave a row advertising the key it just moved away from.
  for (const close of document.querySelectorAll('.tab-close')) {
    close.setAttribute('title', shortcutTitle('Close tab', 'closeTab'));
  }
  document.documentElement.dataset.mode = theme.mode === 'light' ? 'light' : 'dark';
  // Drives the chrome metrics in chrome.css. The ResizeObserver below reports the
  // new height, so the page view is re-offset when this changes.
  document.documentElement.dataset.density = theme.density === 'compact' ? 'compact' : 'comfortable';
  document.documentElement.dataset.motion = theme.reduceMotion ? 'reduced' : '';
  document.documentElement.dataset.tabIcons = theme.showTabIcons === false ? 'off' : 'on';
  document.documentElement.dataset.tabClose =
    theme.showAllTabCloseButtons === false ? 'active' : 'all';
  document.documentElement.dataset.tabShape = theme.roundedTabs ? 'rounded' : 'attached';
  // In the vertical layout the tab strip is a separate full-height view, so the
  // toolbar keeps the top edge and the page starts below it.
  document.documentElement.dataset.tabs = theme.verticalTabs === true ? 'vertical' : 'horizontal';
  settingsButton.hidden = theme.showSettingsButton === false;
  addonsButton.hidden = theme.showAddonsButton === false;
  homeButton.hidden = theme.showHomeButton === false;
  bookmarksButton.hidden = theme.showBookmarksButton !== true;
  historyButton.hidden = theme.showHistoryButton !== true;
  // Surfaces come from the active theme (including a saved palette), then the
  // accent is computed against those surfaces so its tints stay in step.
  for (const [name, value] of Object.entries(theme.surfaces ?? {})) {
    document.documentElement.style.setProperty(name, value);
  }
  for (const [name, value] of Object.entries(theme.accentTokens ?? {})) {
    document.documentElement.style.setProperty(name, value);
  }
  // An empty setting removes the property, so the stylesheet's own stack is
  // what the chrome uses again.
  if (theme.fontStack) {
    document.documentElement.style.setProperty('--app-font', theme.fontStack);
  } else {
    document.documentElement.style.removeProperty('--app-font');
  }
  if (theme.searchLabel) address.placeholder = `Search ${theme.searchLabel} or type a URL`;
  bookmarksBarEnabled = theme.showBookmarksBar === true;
  renderBookmarksBar();
}

/**
 * One node of the chrome's own invention, with its class and text set in the
 * call that makes it. The tag is what decides the element's type, so a
 * `button` made here is a `HTMLButtonElement` and `.type` on it is checked.
 *
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[T]}
 */
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return /** @type {HTMLElementTagNameMap[T]} */ (node);
}

// ---------- bookmarks bar ----------

/**
 * The optional row under the toolbar. A folder is one chip that opens its own
 * pages, and the bookmarks in no folder sit beside it: a grouped bar stays a row
 * of names instead of a copy of every bookmark in every group.
 *
 * It is rebuilt only when the list itself changes, so a page load does not touch
 * it, and it disappears rather than sitting there empty when there is nothing to
 * show.
 */
function renderBookmarksBar() {
  const loose = bookmarks.filter((bookmark) => !bookmark.folderId);
  const show = bookmarksBarEnabled && (loose.length > 0 || bookmarkFolders.length > 0);
  bookmarksBar.hidden = !show;
  if (!show) return;

  const signature = [
    ...bookmarkFolders.map((folder) => `f\u0000${folder.id}\u0000${folder.name}`),
    ...loose.map((b) => `b\u0000${b.id}\u0000${b.title}\u0000${b.url}`),
  ].join('\u0001');
  if (signature === bookmarksSignature) return;
  bookmarksSignature = signature;
  bookmarksBar.replaceChildren();

  for (const folder of bookmarkFolders) {
    const chip = element('button', 'bookmark-chip folder-chip', folder.name);
    chip.type = 'button';
    chip.title = `Open the ${folder.name} folder`;
    chip.addEventListener('click', () => api.openBookmarks(folder.id));
    bookmarksBar.append(chip);
  }

  for (const bookmark of loose) {
    const label = bookmark.title || bookmark.url;
    const chip = element('button', 'bookmark-chip', label);
    chip.type = 'button';
    chip.title = `${label}\n${bookmark.url}`;
    chip.addEventListener('click', (event) => {
      // Ctrl+click (or Cmd+click) follows the browser convention: open the page
      // in a background tab and leave the page you are reading in front.
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        api.openBookmark(bookmark.url, { background: true });
        return;
      }
      api.openBookmark(bookmark.url);
    });
    chip.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      api.openBookmark(bookmark.url, { background: true });
    });
    bookmarksBar.append(chip);
  }
}

// ---------- tabs ----------

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A small line icon: one filled body, then outline strokes. */
function svgIcon(className, paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const [d, pathClass] of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    if (pathClass) path.setAttribute('class', pathClass);
    svg.append(path);
  }
  svg.setAttribute('class', className);
  return svg;
}

/**
 * The speaker on a tab that is making noise — or was silenced.
 *
 * A muted tab keeps the button even when it is quiet, so the state is visible
 * and undoable before the page plays anything again.
 */
function audioButton() {
  const button = element('button', 'tab-audio');
  button.type = 'button';
  button.append(
    svgIcon('tab-audio-speaker', [
      ['M4 9.5h3.2L12 6v12l-4.8-3.5H4Z', 'tab-audio-body'],
      ['M15.5 9.2a4 4 0 0 1 0 5.6', 'tab-audio-wave'],
      ['M18 7a7.5 7.5 0 0 1 0 10', 'tab-audio-wave'],
      ['M16 9.5l4.5 5', 'tab-audio-cross'],
      ['M20.5 9.5l-4.5 5', 'tab-audio-cross'],
    ]),
  );
  return button;
}

/**
 * Tabs are reconciled, not rebuilt. A page load pushes half a dozen state
 * updates (start, title, each block-event burst, stop); replacing the whole tab
 * strip on every one of them threw away focus, restarted CSS transitions and
 * made the UI do work proportional to the tab count on every tick.
 */
const tabNodes = new Map();
/** Child elements of each tab node, so a state update does not query the DOM again. */
const tabParts = new Map();

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

function setTitle(node, value) {
  if (node.title !== value) node.title = value;
}

function createTabNode(tab) {
  const parts = {};
  const node = element('div', 'tab');
  node.dataset.id = String(tab.id);
  node.setAttribute('role', 'tab');
  // Reordering by drag uses the platform's own drag events; the chrome never
  // sees where the pointer is once the drop leaves the strip, which is all a
  // reorder needs.
  node.draggable = true;
  // One tab in the strip takes the Tab stop; the arrow keys move between tabs.
  node.tabIndex = -1;

  // Always present, so a tab does not shift sideways when its icon arrives.
  const icon = element('img', 'tab-icon placeholder');
  icon.alt = '';
  icon.decoding = 'async';
  icon.draggable = false;
  const title = element('span', 'tab-title', tab.title || 'New tab');
  node.append(icon, title);
  parts.icon = icon;
  parts.title = title;

  const audio = audioButton();
  parts.audio = audio;
  audio.addEventListener('click', (event) => {
    // Muting is not selecting: the page you are reading stays in front. The
    // button's own appearance comes from the next state message, not from here.
    event.stopPropagation();
    api.toggleMute(Number(node.dataset.id));
  });
  node.append(audio);

  const close = element('button', 'tab-close', '\u00d7');
  close.type = 'button';
  close.title = shortcutTitle('Close tab', 'closeTab');
  parts.close = close;
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    api.closeTab(Number(node.dataset.id));
  });
  node.append(close);
  tabParts.set(node, parts);

  node.addEventListener('click', () => api.selectTab(Number(node.dataset.id)));
  node.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      api.closeTab(Number(node.dataset.id));
    }
  });
  // Duplicate, move, mute and close live in a platform menu rather than a
  // panel: the strip is inside the chrome's own view and cannot cover a tab
  // that sits beside it.
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    api.tabMenu(Number(node.dataset.id));
  });

  // Only a node that was just created gets the entrance animation. The class is
  // gone before any later insertBefore can move this node and replay it; the
  // timer covers a stylesheet or platform where `animationend` never arrives.
  node.classList.add('entering');
  const settle = () => node.classList.remove('entering');
  node.addEventListener('animationend', settle, { once: true });
  window.setTimeout(settle, 250);

  return node;
}

function updateTabNode(node, tab) {
  const parts = tabParts.get(node);
  if (!parts) return;
  const label = tab.title || 'New tab';
  const { title, icon, audio, close } = parts;
  setText(title, label);
  // A sleeping tab has no page behind it until it is clicked, so say so rather
  // than letting it look like a tab that simply will not respond.
  const tooltip = tab.sleeping ? `${label} — sleeping, click to reload` : label;
  setTitle(node, tooltip);

  const data = (tab.host && favicons.get(tab.host)) || '';
  if (data) {
    if (icon.getAttribute('src') !== data) icon.setAttribute('src', data);
    if (icon.classList.contains('placeholder')) icon.classList.remove('placeholder');
  } else {
    if (icon.hasAttribute('src')) icon.removeAttribute('src');
    if (!icon.classList.contains('placeholder')) icon.classList.add('placeholder');
  }

  node.classList.toggle('active', Boolean(tab.active));
  node.classList.toggle('loading', Boolean(tab.loading));
  node.classList.toggle('sleeping', Boolean(tab.sleeping));
  node.classList.toggle('pinned', Boolean(tab.pinned));
  setAttr(node, 'aria-selected', tab.active ? 'true' : 'false');
  // A pinned tab draws no title, so its name has to come from somewhere.
  if (tab.pinned) setAttr(node, 'aria-label', `${label}, pinned`);
  else if (node.hasAttribute('aria-label')) node.removeAttribute('aria-label');

  const muted = Boolean(tab.muted);
  audio.classList.toggle('on', Boolean(tab.audible) || muted);
  audio.classList.toggle('muted', muted);
  setAttr(audio, 'aria-pressed', muted ? 'true' : 'false');
  setTitle(audio, muted ? 'Unmute tab' : 'Mute tab');
  setAttr(audio, 'aria-label', `${muted ? 'Unmute' : 'Mute'} ${label}`);

  setAttr(close, 'aria-label', `Close ${label}`);
}

let tabsOrderKey = '';
let scrolledActiveId = null;

/** Keep one visible tab in the Tab order: the focused one, else the active one. */
function syncTabStops() {
  const focused =
    document.activeElement instanceof Element ? document.activeElement.closest('.tab') : null;
  const stop =
    focused && tabsEl.contains(focused) ? focused : tabsEl.querySelector('.tab.active');
  for (const node of tabNodes.values()) node.tabIndex = node === stop ? 0 : -1;
}

/** Fade an edge of the strip only while tabs are hidden past that edge. */
function updateTabScrollFades() {
  const max = tabsEl.scrollWidth - tabsEl.clientWidth;
  tabsEl.classList.toggle('can-left', max > 1 && tabsEl.scrollLeft > 1);
  tabsEl.classList.toggle('can-right', max > 1 && tabsEl.scrollLeft < max - 1);
}
tabsEl.addEventListener('scroll', updateTabScrollFades, { passive: true });
window.addEventListener('resize', updateTabScrollFades);

// Arrow keys move focus, Enter or Space selects, Delete closes. The buttons inside
// a tab keep their own keys: only a key that lands on the tab itself is handled.
tabsEl.addEventListener('keydown', (event) => {
  const node = event.target instanceof Element ? event.target.closest('.tab') : null;
  if (!node || event.target !== node || !tabsEl.contains(node)) return;
  const nodes = Array.from(tabsEl.children).filter((child) => child.classList.contains('tab'));
  const index = nodes.indexOf(node);
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    api.selectTab(Number(node.dataset.id));
    return;
  }
  if (event.key === 'Delete') {
    event.preventDefault();
    api.closeTab(Number(node.dataset.id));
    return;
  }
  let next = null;
  if (event.key === 'ArrowRight') next = nodes[(index + 1) % nodes.length];
  else if (event.key === 'ArrowLeft') next = nodes[(index - 1 + nodes.length) % nodes.length];
  else if (event.key === 'Home') next = nodes[0];
  else if (event.key === 'End') next = nodes[nodes.length - 1];
  if (!next) return;
  event.preventDefault();
  for (const item of nodes) item.tabIndex = item === next ? 0 : -1;
  next.focus();
  next.scrollIntoView({ inline: 'nearest', block: 'nearest' });
});

function renderTabs() {
  const seen = new Set();

  state.tabs.forEach((tab, index) => {
    seen.add(tab.id);
    let node = tabNodes.get(tab.id);
    if (!node) {
      node = createTabNode(tab);
      tabNodes.set(tab.id, node);
    }
    updateTabNode(node, tab);
    if (tabsEl.children[index] !== node) {
      tabsEl.insertBefore(node, tabsEl.children[index] ?? null);
    }
  });

  for (const [id, node] of tabNodes) {
    if (seen.has(id)) continue;
    node.remove();
    tabNodes.delete(id);
    tabParts.delete(node);
  }
  syncTabStops();

  // The strip scrolls once the tabs no longer fit, and the new-tab button now
  // sits against the last tab instead of the far edge: activating a tab that is
  // scrolled out of sight would hide the very tab the button sits next to, so
  // bring it back into view. Only when it is actually outside, so a click on a
  // visible tab never nudges the strip. Measuring forces a layout, so do it only
  // when the active tab or the order changed, not on every title or shield tick.
  const activeId = state.active ? state.active.id : null;
  const orderKey = state.tabs.map((tab) => tab.id).join(',');
  const activeNode = activeId != null ? tabNodes.get(activeId) : null;
  if (activeNode && (activeId !== scrolledActiveId || orderKey !== tabsOrderKey)) {
    const nodeRect = activeNode.getBoundingClientRect();
    const listRect = tabsEl.getBoundingClientRect();
    if (nodeRect.left < listRect.left - 1 || nodeRect.right > listRect.right + 1) {
      activeNode.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }
  scrolledActiveId = activeId;
  tabsOrderKey = orderKey;
  updateTabScrollFades();
}

// ---------- dragging tabs ----------

const tabStrip = document.getElementById('tabstrip');
let draggingTabId = null;
let dropTarget = null;
let dragDropped = false;
let foreignDrag = false;
const TAB_DRAG_TYPE = 'application/x-flint-tab';

function clearDropMarker() {
  dropTarget?.node.classList.remove('drop-before', 'drop-after');
  dropTarget = null;
}

function markDrop(node, before) {
  if (dropTarget?.node === node && dropTarget.before === before) return;
  clearDropMarker();
  node.classList.add(before ? 'drop-before' : 'drop-after');
  dropTarget = { node, before };
}

function endTabDrag() {
  clearDropMarker();
  draggingTabId = null;
  for (const node of tabNodes.values()) node.classList.remove('dragging');
}

tabStrip.addEventListener('dragstart', (event) => {
  const node = /** @type {HTMLElement | null} */ (
    /** @type {HTMLElement} */ (event.target).closest('.tab')
  );
  if (!node || !tabsEl.contains(node)) return;
  draggingTabId = Number(node.dataset.id);
  dragDropped = false;
  foreignDrag = false;
  node.classList.add('dragging');
  if (event.dataTransfer) {
    event.dataTransfer.setData(
      TAB_DRAG_TYPE,
      JSON.stringify({ windowId: state.windowId, id: draggingTabId }),
    );
    event.dataTransfer.effectAllowed = 'move';
  }
});

tabStrip.addEventListener('dragover', (event) => {
  const types = event.dataTransfer?.types;
  foreignDrag = draggingTabId == null && Boolean(types?.includes(TAB_DRAG_TYPE));
  if (draggingTabId == null && !foreignDrag) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  const node = /** @type {HTMLElement | null} */ (
    /** @type {HTMLElement} */ (event.target).closest('.tab')
  );
  if (!node || Number(node.dataset.id) === draggingTabId) {
    clearDropMarker();
    return;
  }
  const rect = node.getBoundingClientRect();
  markDrop(node, event.clientX < rect.left + rect.width / 2);
});

tabStrip.addEventListener('dragleave', (event) => {
  if (!tabStrip.contains(/** @type {Node} */ (event.relatedTarget))) clearDropMarker();
});

tabStrip.addEventListener('drop', (event) => {
  const target = dropTarget;
  if (draggingTabId == null) {
    if (!foreignDrag) return;
    event.preventDefault();
    foreignDrag = false;
    let data = null;
    try {
      data = JSON.parse(event.dataTransfer?.getData(TAB_DRAG_TYPE) || '');
    } catch {
      data = null;
    }
    endTabDrag();
    if (!data || !Number.isInteger(data.windowId) || !Number.isInteger(data.id)) return;
    const targetIndex = target ? state.tabs.findIndex((tab) => tab.id === Number(target.node.dataset.id)) : -1;
    const to = targetIndex === -1 ? state.tabs.length : targetIndex + (target.before ? 0 : 1);
    api.adoptTab(data.windowId, data.id, to);
    return;
  }
  event.preventDefault();
  const fromId = draggingTabId;
  dragDropped = true;
  endTabDrag();
  if (!target) return;

  // The position comes from the live strip, not from the drop marker's offset:
  // another state update may have landed while the drag was in flight.
  const ids = state.tabs.map((tab) => tab.id);
  const fromIndex = ids.indexOf(fromId);
  const targetIndex = ids.indexOf(Number(target.node.dataset.id));
  if (fromIndex === -1 || targetIndex === -1) return;
  let to = targetIndex + (target.before ? 0 : 1);
  if (fromIndex < to) to -= 1;
  if (to !== fromIndex) api.moveTabTo(fromId, to);
});

tabStrip.addEventListener('dragend', () => {
  const detachedId = draggingTabId;
  const dropped = dragDropped;
  foreignDrag = false;
  endTabDrag();
  // A drag with no drop in the strip is the tear-off gesture. The main process
  // checks the pointer is actually outside the window, so releasing over the
  // toolbar or page area remains a cancelled drag.
  if (!dropped && detachedId != null) api.detachTab(detachedId);
});

// ---------- tab search ----------

/** Tabs matching what is typed, by title, address or host. */
function tabSearchMatches() {
  const query = tabSearchInput.value.trim().toLowerCase();
  if (!query) return state.tabs;
  return state.tabs.filter((tab) =>
    [tab.title, tab.url, tab.host].some((value) =>
      String(value ?? '')
        .toLowerCase()
        .includes(query),
    ),
  );
}

function chooseTabSearchResult(id) {
  setTabSearchOpen(false);
  api.selectTab(id);
}

function renderTabSearch() {
  const matches = tabSearchMatches();
  tabSearchIndex = Math.max(0, Math.min(tabSearchIndex, matches.length - 1));
  tabSearchTotal.textContent = matches.length
    ? matches.length === state.tabs.length
      ? `${matches.length} tab${matches.length === 1 ? '' : 's'}`
      : `${matches.length} of ${state.tabs.length}`
    : '';

  if (matches.length === 0) {
    tabSearchList.replaceChildren(element('li', 'panel-empty', 'No matching tabs.'));
    return;
  }

  tabSearchList.replaceChildren(
    ...matches.map((tab, index) => {
      const row = element('li', 'ts-item');
      row.dataset.tabId = String(tab.id);
      if (tab.active) row.classList.add('current');

      const button = element('button', 'ts-row');
      button.type = 'button';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', index === tabSearchIndex ? 'true' : 'false');

      const icon = element('img', 'ts-icon');
      icon.alt = '';
      icon.draggable = false;
      const data = (tab.host && favicons.get(tab.host)) || '';
      if (data) icon.src = data;
      else icon.classList.add('placeholder');

      const meta = closedHost(tab.url);
      button.append(
        icon,
        element('span', 'ts-title', tab.title || 'New tab'),
        element('span', 'ts-host', tab.active ? `${meta} · current` : meta),
      );
      button.addEventListener('click', () => chooseTabSearchResult(tab.id));
      row.append(button);
      return row;
    }),
  );
  tabSearchList.children[tabSearchIndex]?.scrollIntoView({ block: 'nearest' });
}

function setTabSearchOpen(open) {
  tabSearchOpen = open;
  tabSearchPanel.hidden = !open;
  tabSearchButton.classList.toggle('open', open);
  tabSearchButton.setAttribute('aria-expanded', String(open));
  // Escape is arbitrated in the main process, which has to know an overlay is
  // up for a keystroke that arrives while a page has focus.
  api.setTabSearchState(open);
  if (open) {
    if (panelOpen) setPanelOpen(false);
    if (downloadsOpen) setDownloadsOpen(false);
    if (closedOpen) setClosedOpen(false);
    if (assistantOpen) setAssistantOpen(false);
    tabSearchInput.value = '';
    tabSearchIndex = 0;
    renderTabSearch();
    tabSearchInput.focus();
    tabSearchInput.select();
  }
}

tabSearchButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setTabSearchOpen(!tabSearchOpen);
});

document.getElementById('tab-search-close').addEventListener('click', () => setTabSearchOpen(false));

tabSearchInput.addEventListener('input', () => {
  tabSearchIndex = 0;
  renderTabSearch();
});

tabSearchInput.addEventListener('keydown', (event) => {
  const count = tabSearchList.querySelectorAll('.ts-row').length;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!count) return;
    const step = event.key === 'ArrowDown' ? 1 : -1;
    tabSearchIndex = (tabSearchIndex + step + count) % count;
    renderTabSearch();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const row = /** @type {HTMLElement | undefined} */ (tabSearchList.children[tabSearchIndex]);
    const id = Number(row?.dataset.tabId);
    if (Number.isInteger(id)) chooseTabSearchResult(id);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    setTabSearchOpen(false);
    api.focusPage();
  }
});

// ---------- toolbar ----------

function renderToolbar() {
  const active = state.active;

  // Focus can leave this document without the input firing `blur` (a tab view
  // taking focus is a different web contents). Without this, the address bar
  // stayed in "editing" mode and stopped following the page.
  if (editing && !document.hasFocus()) editing = false;
  if (!editing) closeSuggestions();

  backButton.disabled = !active?.canGoBack;
  forwardButton.disabled = !active?.canGoForward;

  reloadButton.classList.toggle('stop', Boolean(active?.loading));
  setTitle(reloadButton, active?.loading ? 'Stop (Esc)' : 'Reload (Ctrl+R)');
  setAttr(reloadButton, 'aria-label', active?.loading ? 'Stop loading' : 'Reload');

  if (!editing) {
    const value = active?.displayUrl ?? '';
    if (address.value !== value) address.value = value;
  }

  // Internal pages are local files with no network at all; they get no
  // connection indicator, because "not encrypted" would be misleading.
  // A hostname that mixes Latin with a confusable script is shown in punycode
  // (the URL already is) and flagged, so `apple.com` and `аpple.com` cannot be
  // confused at a glance.
  const homograph = active?.hostRisk === 'homograph';
  riskBadge.classList.toggle('on', homograph);
  setAttr(riskBadge, 'aria-label', homograph ? 'Suspicious address: mixed alphabets' : '');

  // A failed load shows an error page; the address in the bar is the one that
  // failed, so no verdict about its connection can be given — reporting "not
  // encrypted" there would be a claim about a page that never loaded.
  const level = !active?.url
    ? 'none'
    : active.failed
      ? 'failed'
      : active.internal
        ? 'local'
        : active.secure
          ? 'secure'
          : 'insecure';
  if (omnibox.dataset.security !== level) omnibox.dataset.security = level;
  setTitle(
    security,
    level === 'secure'
      ? 'Encrypted connection (HTTPS) with a valid certificate'
      : level === 'insecure'
        ? 'Not encrypted — this page is served over plain HTTP'
        : level === 'local'
          ? 'Flint page stored on this machine — no network access'
          : level === 'failed'
            ? 'This page did not load'
            : 'No page loaded',
  );

  bookmarkButton.hidden = !active?.canBookmark;
  bookmarkButton.disabled = !active?.canBookmark;
  bookmarkButton.classList.toggle('on', Boolean(active?.bookmarked));
  setAttr(bookmarkButton, 'aria-pressed', active?.bookmarked ? 'true' : 'false');
  setTitle(
    bookmarkButton,
    active?.bookmarked ? 'Edit bookmark (Ctrl+D)' : 'Bookmark this page (Ctrl+D)',
  );

  // Zoom is per site and remembered, so the chip doubles as the way to undo it.
  const zoom = Number(active?.zoom ?? 1);
  const zoomOff = !Number.isFinite(zoom) || Math.abs(zoom - 1) < 0.001;
  zoomButton.hidden = zoomOff;
  setText(zoomButton, zoomOff ? '' : `${Math.round(zoom * 100)}%`);
  setTitle(zoomButton, `Page zoom ${Math.round(zoom * 100)}% — click to reset (Ctrl+0)`);

  renderDownloadsButton();
  renderClosedButton();

  const blocked = active?.blocked ?? 0;
  const paused = Boolean(active?.blockingPaused);
  // A paused site has a zero count, which would otherwise hide the shield and
  // leave the pause with no visible state anywhere in the chrome.
  shieldButton.hidden = blocked === 0 && !paused && !panelOpen;
  if (shieldButton.dataset.paused !== (paused ? 'true' : 'false')) {
    shieldButton.dataset.paused = paused ? 'true' : 'false';
  }
  setText(shieldCount, paused ? '×' : String(blocked));
  setTitle(
    shieldButton,
    paused
      ? 'Ad blocking is paused on this site — click to resume'
      : `${blocked} tracker${blocked === 1 ? '' : 's'} and ad request${
          blocked === 1 ? '' : 's'
        } blocked on this page`,
  );
  setAttr(
    shieldButton,
    'aria-label',
    paused ? 'Ad blocking paused on this site' : `${blocked} requests blocked on this page`,
  );
}

// ---------- blocked requests panel ----------

function renderPanel() {
  const active = state.active;
  const hosts = active?.blockedHosts ?? [];
  const paused = Boolean(active?.blockingPaused);

  shieldTotal.textContent = paused
    ? 'Paused on this site'
    : active
      ? `${active.blocked} request${active.blocked === 1 ? '' : 's'} stopped`
      : '';
  // The resume action only means something where there is a pause to undo.
  resumeBlocking.hidden = !paused;
  shieldNote.textContent = paused
    ? 'This site is unfiltered; everywhere else is unchanged.'
    : 'Stopped before they leave Flint. Same blocklist that keeps pages fast.';

  if (hosts.length === 0) {
    shieldList.replaceChildren(
      element(
        'li',
        'panel-empty',
        paused
          ? 'Ad and tracker blocking is paused on this site.'
          : active?.blocked
            ? 'Collecting…'
            : 'Nothing blocked on this page.',
      ),
    );
    return;
  }

  shieldList.replaceChildren(
    ...hosts.map(({ host, count }) => {
      const row = element('li', 'panel-row');
      row.append(element('span', 'panel-host', host), element('span', 'panel-count', String(count)));
      return row;
    }),
  );
}

/** Tell the main process whether a toolbar panel is open, for Escape handling. */
function reportChromePanel() {
  api.setChromePanel(panelOpen || downloadsOpen || closedOpen || assistantOpen);
}

/** Close whichever toolbar panel is open. Focus goes back to its button when asked,
 * or to the address bar when closing hides that button (an empty downloads list). */
function closeChromePanels({ focus = false } = {}) {
  let button = null;
  if (panelOpen) {
    setPanelOpen(false);
    button = shieldButton;
  }
  if (downloadsOpen) {
    setDownloadsOpen(false);
    button = downloadsButton;
  }
  if (closedOpen) {
    setClosedOpen(false);
    button = closedButton;
  }
  if (assistantOpen) {
    setAssistantOpen(false);
    button = assistantButton;
  }
  if (!focus) return;
  if (button && !button.hidden) button.focus();
  else address.focus();
}

function setPanelOpen(open) {
  panelOpen = open;
  shieldPanel.hidden = !open;
  shieldButton.setAttribute('aria-expanded', String(open));
  if (open) {
    if (downloadsOpen) setDownloadsOpen(false);
    if (closedOpen) setClosedOpen(false);
    if (assistantOpen) setAssistantOpen(false);
    if (tabSearchOpen) setTabSearchOpen(false);
    renderPanel();
  }
  reportChromePanel();
  renderToolbar();
}

shieldButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setPanelOpen(!panelOpen);
});

document.getElementById('shield-close').addEventListener('click', () => setPanelOpen(false));

document.getElementById('site-settings').addEventListener('click', () => {
  setPanelOpen(false);
  api.siteSettings();
});

// Resuming reloads the page (already-allowed requests will not be asked for
// again), and the open panel then fills in with what the reload blocks.
resumeBlocking.addEventListener('click', () => api.resumeBlocking());

document.addEventListener('click', (event) => {
  const target = /** @type {Node} */ (event.target);
  if (panelOpen && !shieldPanel.contains(target) && !shieldButton.contains(target)) {
    setPanelOpen(false);
  }
  if (downloadsOpen && !downloadsPanel.contains(target) && !downloadsButton.contains(target)) {
    setDownloadsOpen(false);
  }
  if (closedOpen && !closedPanel.contains(target) && !closedButton.contains(target)) {
    setClosedOpen(false);
  }
  if (assistantOpen && !assistantPanel.contains(target) && !assistantButton.contains(target)) {
    setAssistantOpen(false);
  }
  if (tabSearchOpen && !tabSearchPanel.contains(target) && !tabSearchButton.contains(target)) {
    setTabSearchOpen(false);
  }
});

// Escape closes an open toolbar panel and returns focus to its button, so a
// keyboard user is not left on a control that is now hidden.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !(panelOpen || downloadsOpen || closedOpen || assistantOpen)) return;
  event.preventDefault();
  closeChromePanels({ focus: true });
});
api.onClosePanels(() => closeChromePanels());

homeButton.addEventListener('click', () => api.home());
bookmarksButton.addEventListener('click', () => api.openBookmarks());
historyButton.addEventListener('click', () => api.openHistory());

// ---------- browser menu ----------

// The menu lives in a view layered over the page, so opening it never makes the
// chrome taller. The main process owns its placement and dismissal.
// Toggle on press: by mouse-up the menu has lost focus, and a delay there would
// make the same click read as a fresh open.
let pointerToggleAt = 0;

menuButton.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  pointerToggleAt = Date.now();
  event.preventDefault();
  event.stopPropagation();
  api.toggleMenu();
});
menuButton.addEventListener('click', (event) => {
  event.stopPropagation();
  // A pointer already toggled on press. Some input paths still send a click with
  // no pointerType and detail 0, so the press timestamp catches those too.
  if (event.pointerType || Date.now() - pointerToggleAt < 1000) {
    pointerToggleAt = 0;
    return;
  }
  // Keyboard activation (and a programmatic click) has no pointerdown first.
  api.toggleMenu();
});

// ---------- default browser ----------

/**
 * The one-time "make Flint your default browser" bar.
 *
 * Either answer hides it immediately and tells the main process, which writes
 * the answer into the profile so the question is not asked again.
 */
api.onDefaultPrompt((payload) => {
  const asking = Boolean(payload);
  if (asking && typeof payload.name === 'string') {
    defaultQuestion.textContent = `Make ${payload.name} your default browser?`;
  }
  defaultbar.hidden = !asking;
});

defaultNotNow.addEventListener('click', () => {
  defaultbar.hidden = true;
  api.dismissDefaultPrompt();
});

defaultSet.addEventListener('click', () => {
  // Immediate feedback: the platform's answer arrives as a toast.
  defaultbar.hidden = true;
  api.setDefaultBrowser();
});

// ---------- downloads ----------

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** How long the rest will take at the rate it is arriving, for the panel. */
function formatRemaining(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s left`;
  if (whole < 3600) {
    const minutes = Math.floor(whole / 60);
    return `${minutes}m ${String(whole % 60).padStart(2, '0')}s left`;
  }
  const hours = Math.floor(whole / 3600);
  return `${hours}h ${String(Math.floor((whole % 3600) / 60)).padStart(2, '0')}m left`;
}

/** One line describing where a download stands, assembled from its state. */
function downloadMeta(record) {
  const parts = record.host ? [record.host] : [];
  const done = formatBytes(record.received);

  if (record.state === 'progress') {
    const total = formatBytes(record.total);
    const percent =
      Number(record.total) > 0
        ? `${Math.min(100, Math.round((Number(record.received) / Number(record.total)) * 100))}%`
        : '';
    parts.push(
      total
        ? `${percent ? `${percent} · ` : ''}${done || '0 B'} of ${total}`
        : done || 'Starting…',
    );
    // How fast it is arriving, as the main process last measured it. A paused
    // or finished row has no rate to show.
    const speed = Number(record.speed) || 0;
    if (speed > 0) {
      parts.push(`${formatBytes(speed)}/s`);
      // What is left, at that rate. A rate without a total is a rate with no
      // honest answer to how long it will take, so there is nothing to say.
      const left = formatRemaining((Number(record.total) - Number(record.received)) / speed);
      if (left) parts.push(left);
    }
  } else if (record.state === 'paused') {
    parts.push(`Paused at ${done || '0 B'}`);
  } else if (record.state === 'done') {
    parts.push(done || 'Saved');
  } else if (record.state === 'blocked') {
    parts.push(`Blocked — ${record.reason || 'dangerous file'}`);
  } else if (record.state === 'cancelled') {
    parts.push('Cancelled');
  } else {
    parts.push('Failed');
  }

  return parts.join(' · ');
}

function downloadRow(record) {
  const row = element('li', 'dl-row');
  row.dataset.state = String(record.state || '');

  const main = element('div', 'dl-main');
  const name = element('span', 'dl-name', String(record.name ?? 'Download'));
  name.title = String(record.name ?? '');
  main.append(name, element('span', 'dl-meta', downloadMeta(record)));
  row.append(main);

  if (record.state === 'progress' || record.state === 'paused') {
    const total = Number(record.total) || 0;
    const received = Number(record.received) || 0;
    const bar = element('span', 'dl-bar');
    const fill = element('span', 'dl-fill');
    fill.style.width = total > 0 ? `${Math.min(100, Math.round((received / total) * 100))}%` : '8%';
    bar.append(fill);
    row.append(bar);
  }

  const actions = element('div', 'dl-actions');
  if (record.state === 'done' && record.savePath) {
    const open = element('button', 'link dl-open', 'Open');
    open.type = 'button';
    open.title = 'Open this file';
    open.addEventListener('click', () => api.openDownload(record.id));
    actions.append(open);
    // Double-clicking anywhere on a finished download does the same thing.
    row.addEventListener('dblclick', () => api.openDownload(record.id));
  }
  if (record.state === 'progress') {
    const pause = element('button', 'link dl-pause', 'Pause');
    pause.type = 'button';
    pause.title = 'Pause this download';
    pause.addEventListener('click', () => api.pauseDownload(record.id));
    actions.append(pause);
  }
  if (record.state === 'paused') {
    const resume = element('button', 'link dl-resume', 'Resume');
    resume.type = 'button';
    resume.title = 'Resume this download';
    resume.addEventListener('click', () => api.resumeDownload(record.id));
    actions.append(resume);
  }
  if ((record.state === 'cancelled' || record.state === 'failed') && record.url) {
    // Only a download from this session has an address to ask for again; a row
    // restored after a restart is history.
    const retry = element('button', 'link dl-retry', 'Retry');
    retry.type = 'button';
    retry.title = 'Download this file again';
    retry.addEventListener('click', () => api.retryDownload(record.id));
    actions.append(retry);
  }
  if (record.state === 'progress' || record.state === 'paused') {
    const cancel = element('button', 'link dl-cancel', 'Cancel');
    cancel.type = 'button';
    cancel.title = 'Cancel this download and delete the partial file';
    cancel.addEventListener('click', () => api.cancelDownload(record.id));
    actions.append(cancel);
  }
  // A refusal the user can decide about: the row already names the file, the
  // host it came from and why it was stopped, and this is the one way past it.
  // The byte check still runs when the file arrives, so this is not a promise
  // that the file is what its name says.
  if (record.state === 'blocked' && record.canKeep) {
    const keep = element('button', 'link dl-keep', 'Download anyway');
    keep.type = 'button';
    keep.title =
      'Download this installer once anyway — the file is still checked for what it really is';
    keep.addEventListener('click', () => api.keepDownload(record.id));
    actions.append(keep);
  }
  // The rule and the one exception to it are explained on the settings page.
  if (record.state === 'blocked') {
    const why = element('button', 'link dl-why', 'Settings');
    why.type = 'button';
    why.title = 'Download settings';
    why.setAttribute('aria-label', 'Download settings');
    why.addEventListener('click', () => api.openSettings());
    actions.append(why);
  }
  if (record.savePath) {
    const show = element('button', 'link dl-show', 'Show');
    show.type = 'button';
    show.title = 'Show this file in your file manager';
    show.addEventListener('click', () => api.showDownload(record.id));
    actions.append(show);
  }
  if (actions.childElementCount > 0) row.append(actions);

  return row;
}

/** What to say about the downloads in the toolbar, with the time left if known. */
function downloadSummary() {
  const running = downloads.filter((record) => record.state === 'progress');
  if (running.length === 0) return '';
  if (running.length > 1) return `${running.length} files`;
  const record = running[0];
  const speed = Number(record.speed) || 0;
  const left = formatRemaining((Number(record.total) - Number(record.received)) / speed);
  if (!left) return String(record.name ?? '');
  return `${record.name} — ${left}`;
}

function renderDownloadsButton() {
  // A paused download is not moving, so it stops the dot: the dot says
  // "something is arriving", which a pause has made untrue.
  const busy = downloads.some((record) => record.state === 'progress');
  downloadsButton.hidden =
    state.theme?.showDownloadsButton === false || (downloads.length === 0 && !downloadsOpen);
  downloadsButton.classList.toggle('busy', busy);
  downloadsDot.hidden = !busy;
  const summary = busy ? downloadSummary() : '';
  downloadsButton.title = busy
    ? `${summary ? `Downloading ${summary}` : 'Downloading…'} (Ctrl+J)`
    : 'Downloads (Ctrl+J)';
  downloadsButton.setAttribute('aria-expanded', String(downloadsOpen));
}

function renderDownloads() {
  const busy = downloads.filter((record) => record.state === 'progress').length;
  downloadsTotal.textContent = busy
    ? `${busy} in progress`
    : downloads.length
      ? `${downloads.length} file${downloads.length === 1 ? '' : 's'}`
      : '';

  downloadsList.replaceChildren(
    ...(downloads.length
      ? downloads.map(downloadRow)
      : [element('li', 'panel-empty', 'Nothing downloaded yet.')]),
  );
  renderDownloadsButton();
}

function setDownloadsOpen(open) {
  downloadsOpen = open;
  downloadsPanel.hidden = !open;
  downloadsButton.setAttribute('aria-expanded', String(open));
  if (open) {
    if (panelOpen) setPanelOpen(false);
    if (closedOpen) setClosedOpen(false);
    if (assistantOpen) setAssistantOpen(false);
    if (tabSearchOpen) setTabSearchOpen(false);
    renderDownloads();
  }
  reportChromePanel();
  renderDownloadsButton();
}

downloadsButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setDownloadsOpen(!downloadsOpen);
});

document.getElementById('downloads-close').addEventListener('click', () => setDownloadsOpen(false));
document.getElementById('downloads-clear').addEventListener('click', () => api.clearDownloads());

// ---------- recently closed ----------

/** "example.com", "Flint page" or the raw value if it is not a URL we know. */
function closedHost(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol === 'flint:') return 'Flint page';
    return parsed.host || parsed.protocol.replace(':', '');
  } catch {
    return String(url);
  }
}

function closedTime(at) {
  return new Date(Number(at) || Date.now()).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function closedRow(record) {
  const row = element('li', 'cl-row');
  // A window brings back every tab it had, so the row says how many.
  const tabs = Number(record.tabs) || 0;

  const main = element('div', 'cl-main');
  const title = element('span', 'cl-title', String(record.title || record.url || 'Untitled'));
  title.title = String(record.url ?? '');
  main.append(
    title,
    element('span', 'cl-meta', `${tabs > 1 ? `${tabs} tabs · ` : ''}${closedHost(record.url)} · ${closedTime(record.at)}`),
  );

  const reopen = element('button', 'link cl-reopen', 'Reopen');
  reopen.type = 'button';
  reopen.title = tabs > 1 ? 'Reopen this window (Ctrl+Shift+T)' : 'Reopen this tab (Ctrl+Shift+T)';
  reopen.addEventListener('click', () => {
    api.reopenClosed(record.id);
    setClosedOpen(false);
  });

  row.append(main, reopen);
  return row;
}

function renderClosedButton() {
  closedButton.hidden =
    state.theme?.showClosedButton === false || (closedTabs.length === 0 && !closedOpen);
  closedButton.title =
    closedTabs.length === 1
      ? 'Recently closed tab (Ctrl+Shift+T)'
      : 'Recently closed tabs (Ctrl+Shift+T)';
  closedButton.setAttribute('aria-expanded', String(closedOpen));
}

function renderClosedPanel() {
  closedTotal.textContent = closedTabs.length
    ? `${closedTabs.length} tab${closedTabs.length === 1 ? '' : 's'}`
    : '';

  closedList.replaceChildren(
    ...(closedTabs.length
      ? closedTabs.map(closedRow)
      : [element('li', 'panel-empty', 'No recently closed tabs.')]),
  );
  renderClosedButton();
}

function setClosedOpen(open) {
  closedOpen = open;
  closedPanel.hidden = !open;
  closedButton.setAttribute('aria-expanded', String(open));
  if (open) {
    if (panelOpen) setPanelOpen(false);
    if (downloadsOpen) setDownloadsOpen(false);
    if (assistantOpen) setAssistantOpen(false);
    if (tabSearchOpen) setTabSearchOpen(false);
    renderClosedPanel();
  }
  reportChromePanel();
  renderClosedButton();
}

closedButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setClosedOpen(!closedOpen);
});

document.getElementById('closed-close').addEventListener('click', () => setClosedOpen(false));

// ---------- find in page ----------

function renderFind() {
  const find = state.find ?? { open: false, matches: 0, active: 0 };

  // The main process owns "find is open": it can be closed from page content
  // with Escape, which the UI never sees, so state is the source of truth both
  // ways rather than only on the way in.
  if (!find.open) {
    if (findOpen) {
      findOpen = false;
      findbar.hidden = true;
      findCount.textContent = '';
    }
    return;
  }

  if (!findOpen) {
    findOpen = true;
    findbar.hidden = false;
    findInput.focus();
    findInput.select();
  }

  if (!findInput.value) findCount.textContent = '';
  else if (find.matches === 0) findCount.textContent = 'No matches';
  else findCount.textContent = `${find.active}/${find.matches}`;
}

function closeFind() {
  findOpen = false;
  findbar.hidden = true;
  findCount.textContent = '';
  api.findStop();
  api.focusPage();
}

function runFind(findNext, forward = true) {
  const text = findInput.value;
  if (!text) {
    findCount.textContent = '';
    api.findStop();
    return;
  }
  api.find(text, { findNext, forward });
}

findInput.addEventListener('input', () => runFind(false));

findInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    runFind(true, !event.shiftKey);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    closeFind();
  }
});

document.getElementById('find-next').addEventListener('click', () => runFind(true, true));
document.getElementById('find-prev').addEventListener('click', () => runFind(true, false));
document.getElementById('find-close').addEventListener('click', closeFind);

api.onFindOpen(() => {
  findOpen = true;
  findbar.hidden = false;
  findInput.focus();
  findInput.select();
});

// ---------- address bar suggestions ----------

// Rows for what is being typed, built from history and bookmarks in the main
// process. Nothing leaves the machine and nothing is stored about the query.
let suggestionItems = [];
let suggestionIndex = -1;
let suggestTimer = 0;

/** Fewer characters match nearly everything, which is noise rather than help. */
const SUGGEST_MIN_LENGTH = 2;

function closeSuggestions() {
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = 0;
  }
  const wasOpen = !suggestionsEl.hidden;
  suggestionItems = [];
  suggestionIndex = -1;
  if (wasOpen) {
    suggestionsEl.hidden = true;
    suggestionsEl.replaceChildren();
  }
  address.setAttribute('aria-expanded', 'false');
  address.removeAttribute('aria-activedescendant');
}

function renderSuggestions() {
  if (suggestionItems.length === 0) {
    closeSuggestions();
    return;
  }

  suggestionsEl.replaceChildren(
    ...suggestionItems.map((item, index) => {
      const row = element('li', 'sug-row');
      row.id = `suggestion-${index}`;
      row.dataset.index = String(index);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', index === suggestionIndex ? 'true' : 'false');
      row.classList.toggle('active', index === suggestionIndex);

      // A star is the only difference the user needs: a bookmark is a page they
      // chose to keep, a plain row is somewhere they have been.
      row.append(
        element('span', 'sug-kind', item.kind === 'bookmark' ? '\u2605' : ''),
        element('span', 'sug-title', String(item.title || item.host || item.url)),
        element('span', 'sug-url', String(item.url)),
      );

      // mousedown, not click: the address bar's blur would close the list first.
      row.addEventListener('mousedown', (event) => {
        event.preventDefault();
        navigateTo(String(item.url));
      });
      return row;
    }),
  );
  suggestionsEl.hidden = false;
  address.setAttribute('aria-expanded', 'true');
  if (suggestionIndex >= 0) {
    address.setAttribute('aria-activedescendant', `suggestion-${suggestionIndex}`);
  } else {
    address.removeAttribute('aria-activedescendant');
  }
}

function moveSuggestion(delta) {
  const count = suggestionItems.length;
  if (count === 0) return;
  // Past either end is "what I typed", which is what Enter falls back to.
  let next = suggestionIndex + delta;
  if (next < -1) next = count - 1;
  if (next >= count) next = -1;
  suggestionIndex = next;
  renderSuggestions();
}

function navigateTo(url) {
  closeSuggestions();
  api.navigate(url);
  address.blur();
}

function requestSuggestions() {
  if (suggestTimer) clearTimeout(suggestTimer);
  const text = address.value.trim();
  if (!editing || text.length < SUGGEST_MIN_LENGTH) {
    closeSuggestions();
    return;
  }
  // `window.setTimeout` in a document returns the numeric handle this file
  // already stores; the bare name would be Node's timer type in this project.
  suggestTimer = window.setTimeout(() => {
    suggestTimer = 0;
    api.suggest(text);
  }, 70);
}

api.onSuggestions((payload) => {
  const query = String(payload?.query ?? '');
  // A reply for text the user has already typed past is stale: dropping it keeps
  // the list from flickering back to an older query.
  if (!editing || query !== address.value.trim()) return;
  suggestionItems = Array.isArray(payload?.items) ? payload.items : [];
  suggestionIndex = -1;
  renderSuggestions();
});

// ---------- permission prompts ----------

let permissionPrompt = null;

function renderPermission() {
  if (!permissionPrompt) {
    permissionbar.hidden = true;
    delete permissionbar.dataset.id;
    return;
  }

  permissionHost.textContent = permissionPrompt.host;
  permissionWant.textContent = ` wants ${permissionPrompt.label}`;
  permissionbar.hidden = false;
  permissionbar.dataset.id = permissionPrompt.id;

  // The safe answer takes focus. A prompt the user did not open should not make
  // Enter mean "allow", and someone typing in a page that suddenly asks should
  // have to move deliberately to grant it.
  permissionBlock.focus();
}

function answerPermission(answer) {
  const prompt = permissionPrompt;
  if (!prompt) return;
  // Clear first: the main process may hand us the next prompt before this click
  // finishes, and it must not be answered with this decision.
  permissionPrompt = null;
  renderPermission();
  api.answerPermission(prompt.id, answer);
  // The question came from the page, so the page gets focus back either way.
  api.focusPage();
}

permissionBlock.addEventListener('click', () => answerPermission('block'));
permissionOnce.addEventListener('click', () => answerPermission('allow-once'));
permissionSite.addEventListener('click', () => answerPermission('allow-site'));

api.onPermission((prompt) => {
  const valid =
    prompt &&
    typeof prompt.id === 'string' &&
    typeof prompt.host === 'string' &&
    typeof prompt.label === 'string';
  permissionPrompt = valid ? prompt : null;
  renderPermission();
});

// ---------- sign-in prompt ----------

let authPrompt = null;

function renderAuth() {
  if (!authPrompt) {
    authbar.hidden = true;
    delete authbar.dataset.id;
    return;
  }

  authHost.textContent = authPrompt.host;
  // The realm is the server's own name for the area being protected, so it is
  // shown as it arrived (textContent, never markup). The unencrypted warning is
  // this process's own wording, and only appears when the URL really is http.
  authNote.textContent = authPrompt.insecure
    ? ' wants you to sign in. This connection is not encrypted.'
    : ` wants you to sign in${authPrompt.realm ? ` (${authPrompt.realm})` : ''}.`;
  authbar.hidden = false;
  authbar.dataset.id = authPrompt.id;

  // Nothing here is a destructive answer, and the user started the navigation,
  // so the first field to fill takes focus rather than the cancel button.
  authUser.value = '';
  authPass.value = '';
  authUser.focus();
}

function answerAuth(answer) {
  const prompt = authPrompt;
  if (!prompt) return;
  // Clear first, like the permission prompt: the main process may hand over the
  // next question before this answer has finished crossing the bridge.
  authPrompt = null;
  renderAuth();
  api.answerAuth(prompt.id, answer);
  api.focusPage();
}

authForm.addEventListener('submit', (event) => {
  event.preventDefault();
  answerAuth({ username: authUser.value, password: authPass.value });
});

authCancel.addEventListener('click', () => answerAuth({ cancel: true }));

authbar.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  answerAuth({ cancel: true });
});

api.onAuth((prompt) => {
  const valid =
    prompt &&
    typeof prompt.id === 'string' &&
    typeof prompt.host === 'string';
  authPrompt = valid ? prompt : null;
  renderAuth();
});

// ---------- bookmark editor ----------

/** The payload the editor was opened with: the page it describes, and its groups. */
let bookmarkDraft = null;
/** The folder value that means "the reader is typing a new folder name". */
const NEW_FOLDER = '__new';

function closeBookmarkEditor() {
  bookmarkDraft = null;
  bookmarkbar.hidden = true;
}

function optionFor(value, label) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  return option;
}

function renderBookmarkEditor() {
  if (!bookmarkDraft) {
    bookmarkbar.hidden = true;
    return;
  }

  bookmarkTitle.textContent = bookmarkDraft.bookmarked ? 'Edit bookmark' : 'Bookmark this page';
  bookmarkHost.textContent = ` ${closedHost(bookmarkDraft.url)}`;
  bookmarkName.value = bookmarkDraft.title;
  // No folder, the folders that exist, and the one answer that asks for a name.
  bookmarkFolder.replaceChildren(
    optionFor('', 'No folder'),
    ...bookmarkDraft.folders.map((folder) => optionFor(folder.id, folder.name)),
    optionFor(NEW_FOLDER, 'New folder…'),
  );
  bookmarkFolder.value = bookmarkDraft.folderId || '';
  bookmarkNewFolder.hidden = true;
  bookmarkNewFolder.value = '';
  bookmarkRemove.hidden = !bookmarkDraft.bookmarked;
  bookmarkbar.hidden = false;
  // The name is what the reader is most likely to change, and Enter saves.
  bookmarkName.focus();
  bookmarkName.select();
}

api.onBookmarkEditor((payload) => {
  const valid =
    payload &&
    typeof payload.url === 'string' &&
    typeof payload.title === 'string' &&
    Array.isArray(payload.folders) &&
    payload.url.startsWith('http');
  if (!valid) {
    closeBookmarkEditor();
    return;
  }
  bookmarkDraft = {
    url: payload.url,
    title: payload.title,
    folderId: typeof payload.folderId === 'string' ? payload.folderId : '',
    bookmarked: payload.bookmarked === true,
    folders: payload.folders.filter(
      (folder) => folder && typeof folder.id === 'string' && typeof folder.name === 'string',
    ),
  };
  renderBookmarkEditor();
});

bookmarkFolder.addEventListener('change', () => {
  const wantsNew = bookmarkFolder.value === NEW_FOLDER;
  bookmarkNewFolder.hidden = !wantsNew;
  if (wantsNew) bookmarkNewFolder.focus();
  else bookmarkNewFolder.value = '';
});

bookmarkForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!bookmarkDraft) return;
  const wantsNew = bookmarkFolder.value === NEW_FOLDER;
  // "New folder…" with nothing typed yet asks for the name instead of saving a
  // page into a folder that does not exist.
  if (wantsNew && !bookmarkNewFolder.value.trim()) {
    bookmarkNewFolder.focus();
    return;
  }
  api.saveBookmark({
    title: bookmarkName.value,
    folderId: wantsNew ? '' : bookmarkFolder.value,
    newFolder: wantsNew ? bookmarkNewFolder.value : '',
  });
  closeBookmarkEditor();
  api.focusPage();
});

bookmarkRemove.addEventListener('click', () => {
  if (!bookmarkDraft?.bookmarked) return;
  api.removeBookmark();
  closeBookmarkEditor();
  api.focusPage();
});

bookmarkCancel.addEventListener('click', () => {
  closeBookmarkEditor();
  api.focusPage();
});

// Escape leaves the page as it was: nothing has been written until Save.
bookmarkbar.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeBookmarkEditor();
  api.focusPage();
});

// ---------- render ----------

function render() {
  renderTabs();
  renderToolbar();
  renderFind();
  if (panelOpen) renderPanel();
  if (downloadsOpen) renderDownloads();
  if (tabSearchOpen) renderTabSearch();
  if (closedOpen) renderClosedPanel();
  if (assistantOpen) renderAssistant();
}

// ---------- assistant ----------

const ASSISTANT_KIND_CLASS = {
  user: 'assistant-message user',
  say: 'assistant-message say',
  action: 'assistant-message action',
  error: 'assistant-message error',
};

const ASSISTANT_SUGGESTIONS = [
  'Read this page',
  'Search the web',
  'Find a bookmark',
  'Bookmark this page',
];

function renderAssistant() {
  const rows = assistantEntries.map((entry) => {
    let className = ASSISTANT_KIND_CLASS[entry.kind] || 'assistant-message say';
    if (entry.kind === 'action' && entry.ok === false) className += ' failed';
    return element('div', className, String(entry.text ?? ''));
  });
  if (assistantBusy) rows.push(element('div', 'assistant-message pending', 'Thinking…'));
  if (rows.length === 0) {
    const empty = element('div', 'assistant-empty');
    empty.append(
      element(
        'p',
        'assistant-empty-text',
        'Ask the assistant to open a page, search, read the current page, switch tabs or save a bookmark.',
      ),
    );
    const chips = element('div', 'assistant-suggestions');
    for (const text of ASSISTANT_SUGGESTIONS) {
      const chip = element('button', 'assistant-suggest', text);
      chip.type = 'button';
      chip.title = text;
      chip.addEventListener('click', () => {
        if (assistantBusy) return;
        api.assistantAsk(text);
      });
      chips.append(chip);
    }
    empty.append(chips);
    rows.push(empty);
  }
  assistantMessages.replaceChildren(...rows);
  assistantMessages.scrollTop = assistantMessages.scrollHeight;
  assistantStatus.textContent = assistantBusy ? 'Working…' : '';
  assistantSend.disabled = assistantBusy;
  assistantStop.hidden = !assistantBusy;
  assistantClear.disabled = assistantBusy;
}

function setAssistantOpen(open) {
  assistantOpen = open;
  assistantPanel.hidden = !open;
  assistantButton.setAttribute('aria-expanded', String(open));
  if (open) {
    if (panelOpen) setPanelOpen(false);
    if (downloadsOpen) setDownloadsOpen(false);
    if (closedOpen) setClosedOpen(false);
    if (tabSearchOpen) setTabSearchOpen(false);
    renderAssistant();
    assistantInput.focus();
  }
  reportChromePanel();
}

assistantButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setAssistantOpen(!assistantOpen);
});

document.getElementById('assistant-close').addEventListener('click', () => setAssistantOpen(false));

assistantSetup.addEventListener('click', () => {
  api.assistantSetup();
  setAssistantOpen(false);
});

assistantClear.addEventListener('click', () => {
  api.assistantClear();
});

assistantStop.addEventListener('click', () => {
  api.assistantStop();
});

assistantForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = assistantInput.value.trim();
  if (!text || assistantBusy) return;
  assistantInput.value = '';
  api.assistantAsk(text);
});

api.onAssistant((payload) => {
  assistantEntries = Array.isArray(payload?.entries) ? payload.entries : [];
  assistantBusy = payload?.busy === true;
  if (assistantOpen) renderAssistant();
});

function showToast({ kind = 'ok', message = '' } = {}) {
  if (!message) return;
  toast.textContent = message;
  toast.title = message;
  statusLine.className = `statusbar ${kind}`;
  statusLine.hidden = false;
  clearTimeout(toastTimeout);
  toastTimeout = window.setTimeout(() => {
    statusLine.hidden = true;
  }, 6000);
}

// One paint per frame, no matter how many state messages land in it. A timer is
// the fallback for a window that is not on screen, where rAF does not fire.
let renderFrame = 0;
let renderTimer = 0;
function scheduleRender() {
  if (renderFrame || renderTimer) return;
  const run = () => {
    cancelAnimationFrame(renderFrame);
    clearTimeout(renderTimer);
    renderFrame = 0;
    renderTimer = 0;
    render();
  };
  renderFrame = requestAnimationFrame(run);
  renderTimer = window.setTimeout(run, 50);
}

api.onBookmarks((payload) => {
  const list = payload?.bookmarks;
  const folders = payload?.folders;
  bookmarks = Array.isArray(list)
    ? list.filter(
        (bookmark) =>
          bookmark && typeof bookmark.url === 'string' && typeof bookmark.title === 'string',
      )
    : [];
  bookmarkFolders = Array.isArray(folders)
    ? folders.filter((folder) => folder && typeof folder.id === 'string' && typeof folder.name === 'string')
    : [];
  renderBookmarksBar();
});

api.onState((next) => {
  state = next ?? { tabs: [], active: null, find: { open: false, matches: 0, active: 0 }, theme: null };
  applyTheme(state.theme);
  if (state.toast) showToast({ kind: 'ok', message: state.toast });
  // The editor describes one page: once that page is no longer in front, its row
  // closes rather than saving a name for somewhere the reader has left.
  if (bookmarkDraft && state.active?.url && state.active.url !== bookmarkDraft.url) {
    closeBookmarkEditor();
  }
  scheduleRender();
});

api.onSettings(applyTheme);

api.onFavicon((payload) => {
  const host = payload?.host;
  const data = payload?.data;
  // Only a data URL that is really an image reaches an <img>; the cache is ours,
  // but the UI does not have to take that on trust.
  if (typeof host !== 'string' || typeof data !== 'string' || !data.startsWith('data:image/')) return;
  if (favicons.get(host) === data) return;
  favicons.set(host, data);
  scheduleRender();
});

api.onDownloads((list) => {
  downloads = Array.isArray(list) ? list : [];
  renderDownloadsButton();
  if (downloadsOpen) renderDownloads();
});

api.onToggleDownloads(() => setDownloadsOpen(!downloadsOpen));
api.onToggleAssistant(() => setAssistantOpen(!assistantOpen));

api.onOpenTabSearch(() => setTabSearchOpen(true));
api.onCloseTabSearch(() => setTabSearchOpen(false));

api.onClosedTabs((list) => {
  closedTabs = Array.isArray(list) ? list : [];
  renderClosedButton();
  if (closedOpen) renderClosedPanel();
});

api.onFocusAddress(() => {
  address.value = editableAddress();
  address.focus();
  address.select();
});

api.onToast(showToast);

/**
 * What the address bar should hold when it takes focus. The new tab page has no
 * address of its own, so the bar stays empty and shows the search placeholder
 * instead of `flint://newtab`.
 */
function editableAddress() {
  const active = state.active;
  if (!active || active.internal === 'newtab') return '';
  return active.url ?? '';
}

newTabButton.addEventListener('click', () => api.newTab());
backButton.addEventListener('click', () => api.back());
forwardButton.addEventListener('click', () => api.forward());
reloadButton.addEventListener('click', () => {
  if (state.active?.loading) api.stop();
  else api.reload();
});
bookmarkButton.addEventListener('click', () => api.bookmark());
settingsButton.addEventListener('click', () => api.openSettings());
addonsButton.addEventListener('click', () => api.openAddons());
zoomButton.addEventListener('click', () => api.zoomReset());

byId('tabstrip').addEventListener('dblclick', (event) => {
  const target = /** @type {HTMLElement} */ (event.target);
  if (target === tabsEl || target.id === 'tabstrip') api.newTab();
});

address.addEventListener('focus', () => {
  editing = true;
  address.value = editableAddress();
  address.select();
});

address.addEventListener('input', () => {
  editing = true;
  requestSuggestions();
});

address.addEventListener('blur', () => {
  editing = false;
  address.value = state.active?.displayUrl ?? '';
  closeSuggestions();
});

address.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (suggestionItems.length === 0) return;
    event.preventDefault();
    moveSuggestion(event.key === 'ArrowDown' ? 1 : -1);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const chosen = suggestionItems[suggestionIndex]?.url;
    const value = String(chosen ?? address.value).trim();
    if (!value) return;
    navigateTo(value);
  } else if (event.key === 'Escape') {
    // First Escape closes the list; a second one leaves the address bar.
    if (suggestionItems.length > 0) {
      event.preventDefault();
      closeSuggestions();
      return;
    }
    event.preventDefault();
    address.value = state.active?.displayUrl ?? '';
    address.blur();
    api.focusPage();
  }
});

// Keep the page view aligned with the real height of the chrome UI.
const reportHeight = () => api.setChromeHeight(Math.round(chromeEl.getBoundingClientRect().height));
new ResizeObserver(reportHeight).observe(chromeEl);
reportHeight();

render();
