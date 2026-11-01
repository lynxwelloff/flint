'use strict';

/**
 * Browser chrome UI.
 *
 * Everything rendered here originates in web pages (titles, blocked host names,
 * the URL), so it is written with `textContent` only — never `innerHTML`.
 */

const api = window.flint;

const tabsEl = document.getElementById('tabs');
const newTabButton = document.getElementById('new-tab');
const backButton = document.getElementById('back');
const forwardButton = document.getElementById('forward');
const reloadButton = document.getElementById('reload');
const omnibox = document.getElementById('omnibox');
const address = document.getElementById('address');
const security = document.getElementById('security');
const bookmarkButton = document.getElementById('bookmark');
const shieldButton = document.getElementById('shield');
const shieldCount = document.getElementById('shield-count');
const shieldPanel = document.getElementById('shield-panel');
const shieldList = document.getElementById('shield-list');
const shieldTotal = document.getElementById('shield-total');
const toast = document.getElementById('toast');
const statusbar = document.getElementById('statusbar');
const chromeEl = document.getElementById('chrome');
const findbar = document.getElementById('findbar');
const findInput = document.getElementById('find-input');
const findCount = document.getElementById('find-count');
const privateBadge = document.getElementById('private-badge');
const riskBadge = document.getElementById('host-risk');
const settingsButton = document.getElementById('settings');
const addonsButton = document.getElementById('addons');
const zoomButton = document.getElementById('zoom');
const downloadsButton = document.getElementById('downloads');
const downloadsDot = document.getElementById('downloads-dot');
const downloadsPanel = document.getElementById('downloads-panel');
const downloadsList = document.getElementById('downloads-list');
const downloadsTotal = document.getElementById('downloads-total');

const isPrivate = new URLSearchParams(window.location.search).get('private') === '1';

let state = { tabs: [], active: null, find: { open: false, matches: 0, active: 0 }, theme: null };
let editing = false;
let toastTimeout = null;
let panelOpen = false;
let downloadsOpen = false;
let findOpen = false;
let downloads = [];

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
function applyTheme(theme) {
  if (!theme) return;
  document.documentElement.dataset.mode = theme.mode === 'light' ? 'light' : 'dark';
  for (const [name, value] of Object.entries(theme.accentTokens ?? {})) {
    document.documentElement.style.setProperty(name, value);
  }
  if (theme.searchLabel) address.placeholder = `Search ${theme.searchLabel} or type a URL`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// ---------- tabs ----------

/**
 * Tabs are reconciled, not rebuilt. A page load pushes half a dozen state
 * updates (start, title, each block-event burst, stop); replacing the whole tab
 * strip on every one of them threw away focus, restarted CSS transitions and
 * made the UI do work proportional to the tab count on every tick.
 */
const tabNodes = new Map();

function createTabNode(tab) {
  const node = element('div', 'tab');
  node.dataset.id = String(tab.id);
  node.setAttribute('role', 'tab');

  // Always present, so a tab does not shift sideways when its icon arrives.
  const icon = element('img', 'tab-icon placeholder');
  icon.alt = '';
  icon.decoding = 'async';
  icon.draggable = false;
  node.append(icon, element('span', 'tab-title', tab.title || 'New tab'));

  const close = element('button', 'tab-close', '\u00d7');
  close.type = 'button';
  close.title = 'Close tab (Ctrl+W)';
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    api.closeTab(Number(node.dataset.id));
  });
  node.append(close);

  node.addEventListener('click', () => api.selectTab(Number(node.dataset.id)));
  node.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      api.closeTab(Number(node.dataset.id));
    }
  });

  return node;
}

function updateTabNode(node, tab) {
  const label = tab.title || 'New tab';
  const title = node.querySelector('.tab-title');
  if (title.textContent !== label) title.textContent = label;
  if (node.title !== label) node.title = label;

  const icon = node.querySelector('.tab-icon');
  const data = (tab.host && favicons.get(tab.host)) || '';
  if (data) {
    if (icon.getAttribute('src') !== data) icon.setAttribute('src', data);
    icon.classList.remove('placeholder');
  } else {
    if (icon.hasAttribute('src')) icon.removeAttribute('src');
    icon.classList.add('placeholder');
  }

  node.classList.toggle('active', Boolean(tab.active));
  node.classList.toggle('loading', Boolean(tab.loading));
  node.setAttribute('aria-selected', tab.active ? 'true' : 'false');

  const close = node.lastElementChild;
  const closeLabel = `Close ${label}`;
  if (close.getAttribute('aria-label') !== closeLabel) close.setAttribute('aria-label', closeLabel);
}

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
  }
}

// ---------- toolbar ----------

function renderToolbar() {
  const active = state.active;

  backButton.disabled = !active?.canGoBack;
  forwardButton.disabled = !active?.canGoForward;

  reloadButton.classList.toggle('stop', Boolean(active?.loading));
  reloadButton.title = active?.loading ? 'Stop (Esc)' : 'Reload (Ctrl+R)';
  reloadButton.setAttribute('aria-label', active?.loading ? 'Stop loading' : 'Reload');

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
  riskBadge.setAttribute('aria-label', homograph ? 'Suspicious address: mixed alphabets' : '');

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
  omnibox.dataset.security = level;
  security.title =
    level === 'secure'
      ? 'Encrypted connection (HTTPS) with a valid certificate'
      : level === 'insecure'
        ? 'Not encrypted — this page is served over plain HTTP'
        : level === 'local'
          ? 'Flint page stored on this machine — no network access'
          : level === 'failed'
            ? 'This page did not load'
            : 'No page loaded';

  bookmarkButton.hidden = !active?.canBookmark;
  bookmarkButton.disabled = !active?.canBookmark;
  bookmarkButton.classList.toggle('on', Boolean(active?.bookmarked));
  bookmarkButton.setAttribute('aria-pressed', active?.bookmarked ? 'true' : 'false');
  bookmarkButton.title = active?.bookmarked ? 'Remove bookmark (Ctrl+D)' : 'Bookmark this page (Ctrl+D)';

  // Zoom is per site and remembered, so the chip doubles as the way to undo it.
  const zoom = Number(active?.zoom ?? 1);
  const zoomOff = !Number.isFinite(zoom) || Math.abs(zoom - 1) < 0.001;
  zoomButton.hidden = zoomOff;
  zoomButton.textContent = zoomOff ? '' : `${Math.round(zoom * 100)}%`;
  zoomButton.title = `Page zoom ${Math.round(zoom * 100)}% — click to reset (Ctrl+0)`;

  renderDownloadsButton();

  const blocked = active?.blocked ?? 0;
  shieldButton.hidden = blocked === 0 && !panelOpen;
  shieldCount.textContent = String(blocked);
  shieldButton.title = `${blocked} tracker${blocked === 1 ? '' : 's'} and ad request${
    blocked === 1 ? '' : 's'
  } blocked on this page`;
}

// ---------- blocked requests panel ----------

function renderPanel() {
  const active = state.active;
  const hosts = active?.blockedHosts ?? [];

  shieldTotal.textContent = active ? `${active.blocked} request${active.blocked === 1 ? '' : 's'} stopped` : '';

  if (hosts.length === 0) {
    shieldList.replaceChildren(
      element('li', 'panel-empty', active?.blocked ? 'Collecting…' : 'Nothing blocked on this page.'),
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

function setPanelOpen(open) {
  panelOpen = open;
  shieldPanel.hidden = !open;
  shieldButton.setAttribute('aria-expanded', String(open));
  if (open) {
    if (downloadsOpen) setDownloadsOpen(false);
    renderPanel();
  }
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

document.addEventListener('click', (event) => {
  if (panelOpen && !shieldPanel.contains(event.target) && !shieldButton.contains(event.target)) {
    setPanelOpen(false);
  }
  if (
    downloadsOpen &&
    !downloadsPanel.contains(event.target) &&
    !downloadsButton.contains(event.target)
  ) {
    setDownloadsOpen(false);
  }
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

/** One line describing where a download stands, assembled from its state. */
function downloadMeta(record) {
  const parts = record.host ? [record.host] : [];
  const done = formatBytes(record.received);

  if (record.state === 'progress') {
    const total = formatBytes(record.total);
    parts.push(total ? `${done || '0 B'} of ${total}` : done || 'Starting…');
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

  if (record.state === 'progress') {
    const total = Number(record.total) || 0;
    const received = Number(record.received) || 0;
    const bar = element('span', 'dl-bar');
    const fill = element('span', 'dl-fill');
    fill.style.width = total > 0 ? `${Math.min(100, Math.round((received / total) * 100))}%` : '8%';
    bar.append(fill);
    row.append(bar);
  }

  if (record.savePath) {
    const show = element('button', 'link dl-show', 'Show');
    show.type = 'button';
    show.title = 'Show this file in your file manager';
    show.addEventListener('click', () => api.showDownload(record.id));
    row.append(show);
  }

  return row;
}

function renderDownloadsButton() {
  const busy = downloads.some((record) => record.state === 'progress' || record.state === 'paused');
  downloadsButton.hidden = downloads.length === 0 && !downloadsOpen;
  downloadsButton.classList.toggle('busy', busy);
  downloadsDot.hidden = !busy;
  downloadsButton.title = busy ? 'Downloading… (Ctrl+J)' : 'Downloads (Ctrl+J)';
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
      : [element('li', 'panel-empty', 'Nothing downloaded in this session yet.')]),
  );
  renderDownloadsButton();
}

function setDownloadsOpen(open) {
  downloadsOpen = open;
  downloadsPanel.hidden = !open;
  downloadsButton.setAttribute('aria-expanded', String(open));
  if (open) {
    if (panelOpen) setPanelOpen(false);
    renderDownloads();
  }
  renderDownloadsButton();
}

downloadsButton.addEventListener('click', (event) => {
  event.stopPropagation();
  setDownloadsOpen(!downloadsOpen);
});

document.getElementById('downloads-close').addEventListener('click', () => setDownloadsOpen(false));
document.getElementById('downloads-clear').addEventListener('click', () => api.clearDownloads());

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

// ---------- render ----------

function render() {
  renderTabs();
  renderToolbar();
  renderFind();
  if (panelOpen) renderPanel();
  if (downloadsOpen) renderDownloads();
}

function showToast({ kind = 'ok', message = '' } = {}) {
  if (!message) return;
  toast.textContent = message;
  toast.title = message;
  statusbar.className = `statusbar ${kind}`;
  statusbar.hidden = false;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    statusbar.hidden = true;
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
  renderTimer = setTimeout(run, 50);
}

api.onState((next) => {
  state = next ?? { tabs: [], active: null, find: { open: false, matches: 0, active: 0 }, theme: null };
  applyTheme(state.theme);
  if (state.toast) showToast({ kind: 'ok', message: state.toast });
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

api.onFocusAddress(() => {
  address.value = state.active?.url ?? '';
  address.focus();
  address.select();
});

api.onToast(showToast);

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

document.getElementById('tabstrip').addEventListener('dblclick', (event) => {
  if (event.target === tabsEl || event.target.id === 'tabstrip') api.newTab();
});

address.addEventListener('focus', () => {
  editing = true;
  address.value = state.active?.url ?? '';
  address.select();
});

address.addEventListener('blur', () => {
  editing = false;
  address.value = state.active?.displayUrl ?? '';
});

address.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    const value = address.value.trim();
    if (!value) return;
    api.navigate(value);
    address.blur();
  } else if (event.key === 'Escape') {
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
