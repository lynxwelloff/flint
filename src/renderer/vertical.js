'use strict';

/**
 * The vertical tab rail.
 *
 * It is a second WebContentsView, so it can run the full height of the window
 * while the toolbar and page sit to its right. Like the chrome it receives page
 * titles and icons from the main process and writes them with `textContent`
 * only; it never sees page content.
 */

(() => {
const api = window.flint;

/** @param {string} id */
function byId(id) {
  return /** @type {HTMLElement} */ (document.getElementById(id));
}

const rail = byId('rail');
const pinnedGroup = byId('pinned-group');
const pinnedEl = byId('pinned');
const tabsEl = byId('tabs');
const profileEl = byId('profile');
const countEl = byId('tab-count');
const privateBadge = byId('private');

/** @type {{tabs: object[], active: object|null, profile?: string, isPrivate?: boolean, theme?: object|null}} */
let state = { tabs: [], active: null, profile: '', isPrivate: false, theme: null };
/** @type {Map<string, string>} */
const favicons = new Map();
/** @type {Map<number, HTMLElement>} */
const rows = new Map();
/** @type {Map<HTMLElement, {title: HTMLElement, close: HTMLElement, icon: HTMLImageElement}>} */
const rowParts = new Map();
let appliedTheme = '';
let scrolledActiveId = null;
let rowsOrderKey = '';

/** @param {string} tag @param {string} [className] @param {string} [text] */
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** @param {any} theme */
function applyTheme(theme) {
  if (!theme) return;
  // Every state message carries the theme; rewriting the CSS variables when it
  // has not changed restyles the whole rail for nothing.
  let signature = '';
  try {
    signature = JSON.stringify(theme);
  } catch {
    signature = '';
  }
  if (signature && signature === appliedTheme) return;
  appliedTheme = signature;
  document.documentElement.dataset.mode = theme.mode === 'light' ? 'light' : 'dark';
  for (const [name, value] of Object.entries(theme.surfaces ?? {})) {
    document.documentElement.style.setProperty(name, value);
  }
  for (const [name, value] of Object.entries(theme.accentTokens ?? {})) {
    document.documentElement.style.setProperty(name, value);
  }
}

/** @param {any} tab @returns {HTMLElement} */
function createRow(tab) {
  const row = element('div', 'tab');
  row.setAttribute('role', 'tab');
  row.setAttribute('data-id', String(tab.id));

  const icon = /** @type {HTMLImageElement} */ (element('img', 'tab-icon placeholder'));
  icon.alt = '';
  row.append(icon);

  const title = element('span', 'tab-title', String(tab.title || 'New tab'));
  row.append(title);

  const close = /** @type {HTMLButtonElement} */ (element('button', 'tab-close', '\u00d7'));
  close.type = 'button';
  close.title = 'Close tab (Ctrl+W)';
  close.setAttribute('aria-label', `Close ${tab.title || 'tab'}`);
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    api.closeTab(Number(row.dataset.id));
  });
  row.append(close);
  rowParts.set(row, { title, close, icon });

  row.addEventListener('click', () => api.selectTab(Number(row.dataset.id)));
  row.addEventListener('auxclick', (event) => {
    if (event.button !== 1) return;
    event.preventDefault();
    api.closeTab(Number(row.dataset.id));
  });
  row.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    api.tabMenu(Number(row.dataset.id));
  });
  return row;
}

/** @param {HTMLElement} row @param {any} tab */
function updateRow(row, tab) {
  const parts = rowParts.get(row);
  if (!parts) return;
  const label = String(tab.title || 'New tab');
  row.classList.toggle('active', Boolean(tab.active));
  row.classList.toggle('pinned', Boolean(tab.pinned));
  const selected = tab.active ? 'true' : 'false';
  if (row.getAttribute('aria-selected') !== selected) row.setAttribute('aria-selected', selected);
  if (parts.title.textContent !== label) parts.title.textContent = label;
  const closeLabel = `Close ${label}`;
  if (parts.close.getAttribute('aria-label') !== closeLabel) parts.close.setAttribute('aria-label', closeLabel);

  const { icon } = parts;
  const data = tab.host ? favicons.get(String(tab.host)) : '';
  if (data) {
    if (icon.getAttribute('src') !== data) icon.setAttribute('src', data);
    if (icon.classList.contains('placeholder')) icon.classList.remove('placeholder');
  } else {
    if (icon.hasAttribute('src')) icon.removeAttribute('src');
    if (!icon.classList.contains('placeholder')) icon.classList.add('placeholder');
  }
}

/**
 * Split the tabs at the pinned boundary. The main process already orders pinned
 * tabs first; this only decides which list draws them, so a pinned tab cannot
 * disappear into the scroller among ordinary ones.
 */
function render() {
  const pinned = state.tabs.filter((tab) => tab.pinned);
  const ordinary = state.tabs.filter((tab) => !tab.pinned);
  pinnedGroup.hidden = pinned.length === 0;
  const all = [...pinned, ...ordinary];
  const seen = new Set();

  let pinnedIndex = 0;
  let ordinaryIndex = 0;
  for (const tab of all) {
    const id = Number(tab.id);
    seen.add(id);
    let row = rows.get(id);
    if (!row) {
      row = createRow(tab);
      rows.set(id, row);
    }
    updateRow(row, tab);
    const parent = tab.pinned ? pinnedEl : tabsEl;
    const index = tab.pinned ? pinnedIndex++ : ordinaryIndex++;
    if (parent.children[index] !== row) parent.insertBefore(row, parent.children[index] ?? null);
  }

  for (const [id, row] of rows) {
    if (seen.has(id)) continue;
    row.remove();
    rows.delete(id);
    rowParts.delete(row);
  }

  const activeId = state.active ? Number(state.active.id) : null;
  const active = activeId != null ? rows.get(activeId) : null;
  const orderKey = state.tabs.map((tab) => tab.id).join(',');
  if (active && (activeId !== scrolledActiveId || orderKey !== rowsOrderKey)) {
    active.scrollIntoView({ block: 'nearest' });
  }
  scrolledActiveId = activeId;
  rowsOrderKey = orderKey;
  profileEl.textContent = state.profile || '';
  countEl.textContent = `${state.tabs.length} tab${state.tabs.length === 1 ? '' : 's'}`;
  privateBadge.hidden = state.isPrivate !== true;
  rail.dataset.private = state.isPrivate === true ? '1' : '';
}

api.onState((next) => {
  state = next ?? { tabs: [], active: null, profile: '', isPrivate: false, theme: null };
  applyTheme(state.theme);
  render();
});

api.onSettings(applyTheme);

api.onFavicon((payload) => {
  const host = payload?.host;
  const data = payload?.data;
  if (typeof host !== 'string' || typeof data !== 'string' || !data.startsWith('data:image/')) return;
  if (favicons.get(host) === data) return;
  favicons.set(host, data);
  render();
});

byId('new-tab').addEventListener('click', () => api.newTab());
byId('search-tabs').addEventListener('click', () => api.openTabSearch());

render();
})();
