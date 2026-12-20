'use strict';

/**
 * Internal pages: flint://newtab, flint://bookmarks, flint://history,
 * flint://site, flint://sites, flint://addons and flint://settings.
 *
 * These are rendered by the main process over a privileged scheme. They get no
 * preload and no IPC bridge — an action is a form the handler interprets — so an
 * internal page has no more power than the HTML written for it. Actions are POSTs
 * and nothing that changes state is read from a query string: a GET renders a
 * page and does nothing else, which is what keeps a link, an image or a hidden
 * frame from changing a setting. The only script allowed is a per-response
 * nonce'd helper for the one field a form cannot submit on its own (a colour
 * picker), and the CSP allows no network at all.
 *
 * Themes: surfaces are chosen by `prefers-color-scheme`, which Electron's
 * nativeTheme drives, so switching the theme updates an open page immediately.
 * Accent values are generated from theme.js because they depend on the accent
 * the user picked.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app, dialog, nativeTheme, protocol } = require('electron');
const { browserFetch } = require('./http');

const {
  YOUTUBE_CLEANUP,
  addonMatchesCurated,
  addonNameMatches,
} = require('./addons');
const { DEFAULT_ENDPOINT: DEFAULT_ASSISTANT_ENDPOINT, checkServer, normalizeEndpoint } = require('./assistant');
const { parseBookmarksHtml } = require('./bookmarks');
const { BACKUP_FILE_LIMIT, backupJson, parseBackup } = require('./backup');
const { bookmarksHtml, historyCsv } = require('./export');
const { isCertificateError, plainHttpUrl } = require('./https');
const { logPath } = require('./error-log');
const { FOLDER_NAME_LIMIT, MAX_FOLDERS } = require('./store');
const {
  NAME_LIMIT,
  createProfile,
  currentProfile,
  listProfiles,
  renameProfile,
  switchProfile,
} = require('./profiles');
const brand = require('./brand');
const {
  COMMANDS: SHORTCUT_COMMANDS,
  KEY_CHOICES,
  displayKey,
  parseShortcut,
  resolveShortcuts,
  shortcutParts,
  validateShortcut,
} = require('./keybindings');
const { NEWS_FEEDS, fetchNews } = require('./news');
const { describeRemoval, scheduleRemovalAfterExit } = require('./uninstall');
const { hasFeed } = require('./updater');
const { fetchWeather } = require('./weather');
const {
  AD_LISTS,
  CUSTOM_THEME_LIMIT,
  DEFAULT_NEWS_FEED,
  DNS_MODES,
  HTTPS_MODES,
  NEW_TAB_BACKGROUNDS,
  NEW_TAB_POSITIONS,
  SLEEP_MINUTES,
  START_PAGE_MODES,
  STARTUP_MODES,
  cleanThemeName,
} = require('./settings');
const {
  ACCENTS,
  THEMES,
  THEME_PRESETS,
  accentHue,
  accentTokens,
  fontStack,
  resolveTheme,
  themeStyleCss,
  SURFACES,
} = require('./theme');
const {
  SEARCH_ENGINES,
  formatZoom,
  hostFromUrl,
  internalUrl,
  isSearchTemplate,
  isWebUrl,
  searchUrl,
} = require('./policy');

/** Must be called before `app.whenReady()`. */
function registerInternalScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: brand.scheme,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: false,
        corsEnabled: false,
        allowServiceWorkers: false,
      },
    },
  ]);
}

// ---------- helpers ----------

/** Tests and future providers can replace the network fetch; parsing stays here. */
let newsFetcher = null;
function setNewsFetcher(fetcher) {
  newsFetcher = typeof fetcher === 'function' ? fetcher : null;
}

let weatherFetcher = null;
function setWeatherFetcher(fetcher) {
  weatherFetcher = typeof fetcher === 'function' ? fetcher : null;
}

/**
 * The notice for a backup export or restore, or '' when this page has neither.
 *
 * One function for the Settings page and the Welcome page, so the same file
 * answer says the same thing wherever it was picked.
 */
function backupNotice(params) {
  if (params.get('backupError') === '1') {
    return '<p class="notice error" role="status">That file could not be read as a Flint backup or bookmarks export.</p>';
  }
  if (params.get('backupWriteError') === '1') {
    return '<p class="notice error" role="status">That file could not be written. Pick another place and try again.</p>';
  }
  const restored = params.get('restored');
  if (restored !== null) {
    const skipped = Number(params.get('skipped')) || 0;
    const folders = Number(params.get('restoredFolders')) || 0;
    const settings = params.get('restoredSettings') === '1';
    return `<p class="notice ok" role="status">Restored ${escapeHtml(restored)} bookmark${
      restored === '1' ? '' : 's'
    }${folders > 0 ? ` in ${folders} folder${folders === 1 ? '' : 's'}` : ''}${
      settings ? ' and your settings' : ''
    }${skipped > 0 ? `, skipped ${escapeHtml(String(skipped))} already kept` : ''}.</p>`;
  }
  const backedUp = params.get('backedUp');
  if (backedUp !== null) {
    const folders = Number(params.get('backedUpFolders')) || 0;
    return `<p class="notice ok" role="status">Backed up ${escapeHtml(backedUp)} bookmark${
      backedUp === '1' ? '' : 's'
    }${folders > 0 ? ` in ${folders} folder${folders === 1 ? '' : 's'}` : ''} and your settings to one file.</p>`;
  }
  return '';
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
}

function formatTime(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * An action, as a form.
 *
 * This is the only way an internal page can ask the browser to change something,
 * and it is a POST: a link is a GET, and a GET must never change anything, or any
 * page on the web could fire one with an image or a hidden frame. The form is
 * `display: contents`, so the button it holds sits exactly where the link it
 * replaced used to sit and the layout does not gain a box.
 *
 * `label` is markup, built here or by the caller from escaped text.
 */
function actionForm(page, fields, label, options = {}) {
  const { className = 'action', title = '', ariaLabel = '', current, pressed } = options;
  const hidden = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
    .join('');
  const attributes = [
    className ? ` class="${escapeHtml(className)}"` : '',
    title ? ` title="${escapeHtml(title)}"` : '',
    ariaLabel ? ` aria-label="${escapeHtml(ariaLabel)}"` : '',
    current === undefined ? '' : ` aria-current="${current ? 'true' : 'false'}"`,
    pressed === undefined ? '' : ` aria-pressed="${pressed ? 'true' : 'false'}"`,
  ].join('');

  return `<form class="act" method="post" action="${escapeHtml(
    internalUrl(page),
  )}">${hidden}<button type="submit"${attributes}>${label}</button></form>`;
}

/**
 * The product mark — a knapped flint point throwing a spark — as inline SVG so
 * it inherits no network fetch and paints with the page. `id` keeps the gradient
 * names unique, because one page draws the mark twice (header and new tab) and
 * duplicate ids would make both use the first gradient found. The stops are a
 * little deeper than in assets/flint.svg: that one sits on a dark plate, this one
 * is drawn straight onto the page and has to hold up against a white background.
 */
function markMarkup(id) {
  return `<svg viewBox="0 0 1024 1024" aria-hidden="true">
  <defs>
    <linearGradient id="flint-near-${id}" gradientUnits="userSpaceOnUse" x1="560" y1="170" x2="740" y2="860">
      <stop offset="0" stop-color="#bcdcff"/><stop offset="0.42" stop-color="#51a4f2"/><stop offset="1" stop-color="#255c99"/>
    </linearGradient>
    <linearGradient id="flint-far-${id}" gradientUnits="userSpaceOnUse" x1="286" y1="230" x2="512" y2="860">
      <stop offset="0" stop-color="#4689cf"/><stop offset="1" stop-color="#153a63"/>
    </linearGradient>
    <linearGradient id="flint-spark-${id}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffdca6"/><stop offset="0.5" stop-color="#f7b558"/><stop offset="1" stop-color="#ec8f28"/>
    </linearGradient>
  </defs>
  <path d="M512 158 L646 528 L736 846 L512 726 Z" fill="url(#flint-near-${id})"/>
  <path d="M512 158 Q444 330 378 528 L288 846 L512 726 Z" fill="url(#flint-far-${id})"/>
  <path d="M512 182 V700" fill="none" stroke="#eaf6ff" stroke-opacity="0.22" stroke-width="7" stroke-linecap="round"/>
  <path d="M742 226 L764 286 L824 308 L764 330 L742 390 L720 330 L660 308 L720 286 Z" fill="url(#flint-spark-${id})"/>
  <circle cx="742" cy="308" r="15" fill="#fff6e3"/>
  <path d="M862 388 L872 420 L904 430 L872 440 L862 472 L852 440 L820 430 L852 420 Z" fill="url(#flint-spark-${id})" fill-opacity="0.9"/>
</svg>`;
}

const STYLE = `
  :root {
    ${Object.entries(SURFACES.dark)
      .map(([name, value]) => `${name}:${value};`)
      .join('')}
    color-scheme: dark;
  }
  @media (prefers-color-scheme: light) {
    :root {
      ${Object.entries(SURFACES.light)
        .map(([name, value]) => `${name}:${value};`)
        .join('')}
      color-scheme: light;
    }
  }

  * { box-sizing: border-box; }
  ::selection { background: var(--accent-soft); color: var(--text); }

  /* Every action on these pages is a POST followed by a redirect, so the page
     that comes back is a new document. Opting in here turns that into a
     cross-fade instead of a blank frame; a browser without support simply
     navigates, which is the behaviour it had before. */
  @view-transition { navigation: auto; }
  ::view-transition-old(root), ::view-transition-new(root) {
    animation-duration: 140ms;
  }

  html { background: var(--bg); }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font: 14px/1.55 -apple-system, "Segoe UI", Inter, system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  ::-webkit-scrollbar { width: 12px; height: 12px; }
  ::-webkit-scrollbar-thumb {
    border: 3px solid var(--bg); border-radius: 8px; background: var(--line-strong);
  }
  ::-webkit-scrollbar-thumb:hover { background: var(--faint); }
  ::-webkit-scrollbar-track { background: transparent; }

  a:focus-visible, button:focus-visible, input:focus-visible,
  select:focus-visible, textarea:focus-visible, summary:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 2px;
  }

  /* A button that stands in for a link: the class it carries does the styling. */
  button {
    margin: 0; padding: 0; border: 0; background: none; color: inherit;
    font: inherit; text-align: inherit; cursor: pointer; appearance: none;
  }
  /* Actions are forms so they can be POSTs, and display:contents keeps the form
     out of the layout: the button lands where the link used to be. */
  form.act { display: contents; }
  /* A hidden row or group must stay hidden even when its class sets display. */
  [hidden] { display: none !important; }

  header {
    position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 16px;
    padding: 12px 24px; border-bottom: 1px solid var(--line);
    background: color-mix(in srgb, var(--bg) 88%, transparent);
    backdrop-filter: blur(10px);
  }
  .brand {
    display: flex; align-items: center; gap: 9px; color: var(--text);
    font-weight: 600; font-size: 14.5px; letter-spacing: -0.01em; text-decoration: none;
  }
  .brand svg { width: 21px; height: 21px; }
  nav { display: flex; gap: 2px; margin-left: auto; }
  nav a, nav span {
    padding: 5px 11px; border-radius: 999px; color: var(--muted);
    font-size: 12.5px; text-decoration: none;
  }
  nav a:hover { background: var(--raised); color: var(--text); }
  nav span { color: var(--accent-text); background: var(--accent-soft); }

  main { max-width: 780px; margin: 0 auto; padding: 30px 24px 72px; }
  h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; color: var(--text); letter-spacing: -0.01em; }
  h2 {
    margin: 0 0 10px; font-size: 11.5px; font-weight: 600; color: var(--faint);
    text-transform: uppercase; letter-spacing: 0.08em;
  }
  .sub { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  /* The address that failed, wrapped rather than clipped: a long URL is the one
     thing on the page the reader may need to copy by eye. */
  .failed-url { margin: 0 0 6px; }
  .failed-url code { display: block; overflow-wrap: anywhere; padding: 9px 11px; }

  .search { display: flex; gap: 8px; margin: 0 0 16px; }
  .search input {
    flex: 1; height: 38px; padding: 0 13px; border: 1px solid var(--line);
    border-radius: 10px; background: var(--field); color: var(--text); font: inherit; outline: none;
  }
  .search input::placeholder { color: var(--faint); }
  .search input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .search button, .search .action {
    flex: none; height: 38px; padding: 0 16px; border-radius: 10px; font-size: 12.5px;
    cursor: pointer;
  }

  .notice {
    padding: 10px 13px; margin-bottom: 14px; border: 1px solid var(--line-strong);
    border-radius: 10px; background: var(--raised); color: var(--muted); font-size: 12.5px;
  }
  .notice.ok { border-color: color-mix(in srgb, var(--ok) 45%, transparent); color: var(--ok); }
  .notice.error { border-color: color-mix(in srgb, var(--danger) 45%, transparent); color: var(--danger); }

  ul { margin: 0; padding: 0; list-style: none; }
  .row {
    display: flex; align-items: center; gap: 12px; padding: 9px 11px; border-radius: 9px;
  }
  .row + .row { border-top: 1px solid var(--line); border-radius: 0; }
  .row:hover { background: var(--raised); }
  .row .title {
    min-width: 0; overflow: hidden; color: var(--text); text-decoration: none;
    text-overflow: ellipsis; white-space: nowrap;
  }
  .row .title:hover { color: var(--accent-text); }
  .row .row-icon {
    width: 16px; height: 16px; flex: none; border-radius: 4px; object-fit: contain;
  }
  .row .row-icon.placeholder { background: var(--line-strong); opacity: 0.5; }
  .row .host { margin-left: auto; color: var(--faint); font-size: 11.5px; white-space: nowrap; }
  .row .when { color: var(--faint); font-size: 11.5px; white-space: nowrap; }
  .row .remove {
    padding: 1px 7px; border-radius: 6px; color: var(--faint); font-size: 15px; text-decoration: none;
  }
  .row .remove:hover { background: var(--accent-soft); color: var(--danger); }
  .empty { padding: 20px 11px; color: var(--faint); }

  /* Bookmarks: a plain list grouped by folder. Edit and Manage controls open
     small menus, so the page reads as a list first instead of a wall of forms. */
  .bookmarks-head {
    display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between;
    gap: 12px;
  }
  .bookmarks-head .sub { margin-bottom: 0; }
  .bookmark-actions { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; }
  .bookmark-actions .action, .bookmark-actions summary.action {
    display: inline-flex; align-items: center; height: 30px; padding: 0 14px;
    border: 1px solid var(--line-strong); border-radius: 999px;
    background: var(--raised); color: var(--text); font-size: 12px; text-decoration: none;
    cursor: pointer; white-space: nowrap; list-style: none;
  }
  .bookmark-actions .action:hover, .bookmark-actions summary.action:hover {
    border-color: var(--accent-border); color: var(--accent-text);
  }
  .bookmark-actions summary.action::-webkit-details-marker { display: none; }
  .bookmark-tools, .folder-menu, .row-menu { position: relative; }
  .bookmark-tools-panel {
    position: absolute; right: 0; top: calc(100% + 7px); z-index: 3;
    width: min(330px, 78vw); padding: 13px;
    border: 1px solid var(--line-strong); border-radius: 12px;
    background: var(--panel); box-shadow: 0 16px 40px -24px var(--shadow);
  }
  .bookmark-tools-panel .new-folder { display: flex; align-items: center; gap: 7px; }
  .bookmark-tools-panel .new-folder input {
    flex: 1; min-width: 0; height: 30px; padding: 0 9px; border: 1px solid var(--line-strong);
    border-radius: 8px; background: var(--field); color: var(--text);
    font: inherit; font-size: 12px; outline: none;
  }
  .bookmark-tools-panel .new-folder input::placeholder { color: var(--faint); }
  .bookmark-tools-panel .new-folder input:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .bookmark-tools-panel .tool-row { margin-top: 11px; padding-top: 11px; border-top: 1px solid var(--line); }
  .bookmark-tools-panel .pick-hint { margin: 9px 0 0; line-height: 1.6; }
  .bookmark-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 16px 0 18px; }
  .bookmark-bar .folder-chips { margin: 0; flex: 1 1 auto; }
  .bookmark-bar .search { flex: 1 1 220px; max-width: 300px; margin: 0 0 0 auto; }
  .bookmark-bar .search input { width: 100%; height: 34px; }
  @media (max-width: 620px) {
    .bookmark-bar .search { max-width: none; margin-left: 0; }
  }
  .folder-chips { display: flex; flex-wrap: wrap; gap: 7px; }
  .folder-chips a {
    display: inline-flex; align-items: center; gap: 7px; padding: 5px 11px;
    border: 1px solid var(--line-strong); border-radius: 999px;
    color: var(--muted); font-size: 11.5px; text-decoration: none;
  }
  .folder-chips a:hover { border-color: var(--accent-border); color: var(--accent-text); }
  .folder-chips a[aria-current="true"] {
    border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text);
  }
  .folder-chips a span { color: var(--faint); font-variant-numeric: tabular-nums; }
  .folder-chips a[aria-current="true"] span { color: var(--accent-text); }
  .group { margin: 0 0 18px; }
  .group-head { display: flex; align-items: center; gap: 8px; margin: 0 0 5px; padding: 0 2px; }
  .group-head h2 { margin: 0; }
  .group-head .count {
    margin-left: 7px; padding: 1px 7px; border-radius: 999px; background: var(--accent-soft);
    color: var(--accent-text); font-size: 10.5px; font-variant-numeric: tabular-nums;
  }
  .group-head .folder-menu { margin-left: auto; }
  .group-head .folder-menu > summary, .bookmark-row .row-menu > summary {
    display: inline-flex; align-items: center; padding: 2px 9px;
    border: 1px solid transparent; border-radius: 999px;
    color: var(--faint); font-size: 11px; cursor: pointer; white-space: nowrap; list-style: none;
  }
  .group-head .folder-menu > summary::-webkit-details-marker,
  .bookmark-row .row-menu > summary::-webkit-details-marker { display: none; }
  .group-head .folder-menu > summary:hover,
  .group-head .folder-menu[open] > summary,
  .bookmark-row .row-menu > summary:hover,
  .bookmark-row .row-menu[open] > summary {
    border-color: var(--line-strong); color: var(--text);
  }
  .folder-menu-panel, .row-menu-panel {
    position: absolute; right: 0; top: calc(100% + 6px); z-index: 3;
    display: flex; flex-direction: column; gap: 8px; padding: 10px;
    border: 1px solid var(--line-strong); border-radius: 11px;
    background: var(--panel); box-shadow: 0 16px 40px -24px var(--shadow);
  }
  .folder-menu-panel { width: 260px; }
  .row-menu-panel { width: 220px; }
  .folder-menu-panel .rename { display: flex; align-items: center; gap: 6px; }
  .folder-menu-panel .rename input {
    flex: 1; min-width: 0; height: 29px; padding: 0 8px; border: 1px solid var(--line-strong);
    border-radius: 7px; background: var(--field); color: var(--text);
    font: inherit; font-size: 11.5px; outline: none;
  }
  .folder-menu-panel .rename input:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .folder-menu-panel button {
    padding: 4px 10px; border: 1px solid var(--line-strong); border-radius: 999px;
    background: transparent; color: var(--muted); font-size: 11px; cursor: pointer; white-space: nowrap;
  }
  .folder-menu-panel button:hover { border-color: var(--accent-border); color: var(--accent-text); }
  .folder-menu-panel .folder-remove { align-self: flex-start; }
  .folder-menu-panel .folder-remove:hover { border-color: var(--danger); color: var(--danger); }
  .folder-menu-panel .pick-hint { margin: 0; line-height: 1.55; }
  .bookmarks-main .bookmark-row {
    display: flex; align-items: center; gap: 11px; padding: 10px 6px;
    border-radius: 0; border-top: 1px solid var(--line);
  }
  .bookmarks-main .bookmark-group ul { border-bottom: 1px solid var(--line); }
  .bookmarks-main .bookmark-row:hover { background: var(--raised); }
  .bookmark-row .row-icon { width: 18px; height: 18px; border-radius: 4px; flex: none; object-fit: contain; }
  .bookmark-row .row-icon.placeholder { background: var(--line-strong); opacity: 0.45; }
  .bookmark-row .bookmark-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .bookmark-row .title {
    overflow: hidden; color: var(--text); font-size: 13px; text-decoration: none;
    text-overflow: ellipsis; white-space: nowrap;
  }
  .bookmark-row .title:hover { color: var(--accent-text); }
  .bookmark-row .bookmark-host {
    overflow: hidden; color: var(--faint); font-size: 11px;
    text-overflow: ellipsis; white-space: nowrap;
  }
  .bookmark-row .row-menu { flex: none; }
  .row-menu-panel label { display: flex; flex-direction: column; gap: 5px; color: var(--muted); font-size: 11px; }
  .row-menu-panel select {
    width: 100%; height: 29px; padding: 0 7px; border: 1px solid var(--line-strong);
    border-radius: 7px; background: var(--field); color: var(--text);
    font: inherit; font-size: 11.5px; outline: none; cursor: pointer;
  }
  .row-menu-panel select:focus { border-color: var(--accent); }
  .row-menu-panel .action { align-self: flex-start; }
  .bookmark-empty { padding: 26px 4px; border-top: 1px solid var(--line); line-height: 1.7; }

  .card {
    border: 1px solid var(--line); border-radius: 14px; padding: 18px;
    background: var(--panel); margin-bottom: 16px;
    box-shadow: 0 1px 2px var(--shadow);
  }
  .kv { display: flex; align-items: center; gap: 12px; padding: 9px 0; border-top: 1px solid var(--line); }
  .kv:first-of-type { border-top: 0; }
  .kv .name { flex: 1; color: var(--text); }
  .kv .note { color: var(--faint); font-size: 11.5px; }
  .kv code { max-width: 62%; overflow-wrap: anywhere; text-align: right; }
  .kv .text-field {
    flex: 1.4; min-width: 0; padding: 6px 10px; border: 1px solid var(--line-strong);
    border-radius: 8px; background: var(--field); color: var(--text);
    font: 12px/1.4 ui-monospace, "SF Mono", Menlo, monospace;
  }
  .kv .text-field:focus {
    outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .warn { color: var(--warn); font-size: 11.5px; }
  .action {
    padding: 4px 11px; border: 1px solid var(--accent-border); border-radius: 999px;
    color: var(--accent-text); background: transparent; font-size: 11.5px; text-decoration: none;
    white-space: nowrap;
  }
  .action:hover { background: var(--accent-soft); }
  .action.deny { border-color: var(--line-strong); color: var(--muted); }
  .action.deny:hover { background: var(--raised); color: var(--danger); }
  .pill {
    display: inline-block; padding: 2px 9px; border-radius: 999px;
    background: var(--accent-soft); color: var(--accent-text); font-size: 11px;
  }

  /* choices (settings) */
  .choices { display: grid; gap: 8px; }
  .choice {
    display: flex; align-items: center; gap: 12px; padding: 11px 13px;
    border: 1px solid var(--line); border-radius: 11px; background: var(--raised);
    color: var(--text); text-decoration: none;
  }
  .choice:hover { border-color: var(--line-strong); }
  .choice[aria-current="true"] {
    border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text);
  }
  .choice .label { font-weight: 500; }
  .choice .hint { margin-left: auto; color: var(--faint); font-size: 11.5px; }
  .choice[aria-current="true"] .hint { color: var(--accent-text); }
  .choice .dot {
    width: 16px; height: 16px; flex: none; border-radius: 999px;
    border: 1px solid var(--line-strong);
  }
  .choice[aria-current="true"] .dot {
    border-color: var(--accent); background: var(--accent);
    box-shadow: inset 0 0 0 3px var(--panel);
  }

  .accent-row {
    display: flex; align-items: center; gap: 14px; margin-top: 16px;
    padding-top: 14px; border-top: 1px solid var(--line);
  }
  .accent-row .caption { color: var(--muted); font-size: 12.5px; }
  .swatches { display: flex; gap: 11px; }
  .swatch {
    width: 30px; height: 30px; border-radius: 999px; border: 1px solid var(--line-strong);
    text-decoration: none; display: grid; place-items: center;
  }
  .swatch[aria-current="true"] {
    border-color: transparent;
    box-shadow: 0 0 0 2px var(--panel), 0 0 0 3.5px var(--accent);
  }
  .swatch span { width: 20px; height: 20px; border-radius: 999px; display: block; }
  .swatch.custom { position: relative; overflow: hidden; }
  .swatch.custom span {
    background: conic-gradient(#ff5c5c, #f2b25c, #6fcf97, #45d0be, #4da3ff, #a98bff, #ff5c5c);
  }
  .swatch.custom input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .swatch.custom input:focus-visible { opacity: 0; }
  .accent-hex { color: var(--faint); font: 11.5px/1 ui-monospace, "SF Mono", Menlo, monospace; }

  .data-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 13px; }
  .data-actions .action { padding: 5px 13px; font-size: 12px; cursor: pointer; }
  .uninstall-paths {
    margin: 0 0 10px; padding-left: 18px; color: var(--faint);
    font-size: 11.5px; line-height: 1.8; word-break: break-all;
  }
  .uninstall-paths code { color: var(--muted); }

  .addon-head { display: flex; align-items: baseline; gap: 8px; }
  .addon-name { font-size: 14px; font-weight: 600; color: var(--text); }
  .addon-version { color: var(--faint); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .addon-source { margin-left: auto; color: var(--faint); font-size: 11px; }
  .addon-desc { margin: 5px 0 0; color: var(--muted); font-size: 12.5px; }
  .addon-actions { display: flex; gap: 8px; margin-top: 13px; }
  .addon-actions .action { padding: 5px 13px; font-size: 12px; cursor: pointer; }
  .pick { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: -6px 0 18px; }
  .pick-pair { display: flex; flex: 1 1 420px; align-items: center; gap: 10px; min-width: 0; }
  .pick .action { padding: 6px 13px; font-size: 12px; }
  .pick-hint { color: var(--faint); font-size: 11.5px; }
  .card.off .addon-name { color: var(--muted); }
  .card.off .addon-desc { opacity: 0.7; }
  .perms { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 11px; }
  .perm {
    padding: 2px 8px; border: 1px solid var(--line); border-radius: 6px;
    background: var(--raised); color: var(--muted);
    font: 11px/1.6 ui-monospace, "SF Mono", Menlo, monospace;
  }
  .warnings { margin: 10px 0 0; padding-left: 17px; color: var(--faint); font-size: 11.5px; }
  .warnings li { margin: 2px 0; }

  .site-head { display: flex; align-items: center; gap: 10px; }
  .site-host {
    flex: 1; min-width: 0; overflow: hidden; color: var(--text); text-overflow: ellipsis;
    white-space: nowrap; font: 12.5px ui-monospace, "SF Mono", Menlo, monospace;
  }
  .chips { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 12px; }
  .chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px;
    border: 1px solid var(--accent-border); border-radius: 999px;
    background: var(--accent-soft); color: var(--accent-text);
    font-size: 11.5px; text-decoration: none;
  }
  .chip:hover { border-color: var(--line-strong); background: var(--raised); color: var(--danger); }
  .chip .x { opacity: 0.55; font-size: 13px; line-height: 1; }
  .chip.static { border-color: var(--line-strong); background: var(--raised); color: var(--muted); }
  .chip.static:hover { color: var(--muted); }

  .hero { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 64px 0 30px; text-align: center; }
  .hero svg { width: 88px; height: 88px; }
  .hero h1 { margin: 0; font-size: 33px; letter-spacing: -0.025em; }
  .hero p { margin: 0; max-width: 36em; color: var(--muted); }
  /* Four cards, two rows: a 3+1 wrap left the last card orphaned at every width
     this column can take. */
  .cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 20px; }
  @media (max-width: 560px) { .cards { grid-template-columns: 1fr; } }
  .cards > a { min-width: 0; }
  .cards > a {
    display: block; padding: 16px; border: 1px solid var(--line); border-radius: 13px;
    background: var(--panel); color: var(--text); text-decoration: none;
    transition: border-color 120ms ease, transform 120ms ease;
  }
  .cards > a:hover { border-color: var(--accent-border); transform: translateY(-1px); }
  .cards strong { display: block; font-size: 13.5px; margin-bottom: 3px; }
  .cards span { color: var(--muted); font-size: 12px; }
  /* A welcome card: the surface of the cards grid, with room for an action
     rather than being one big link. */
  .cards > .card { margin: 0; padding: 16px; }
  .cards > .card.wide { grid-column: 1 / -1; }
  .cards .card p { margin: 0 0 12px; color: var(--muted); font-size: 12px; }
  .cards .card .notice { margin: 0 0 12px; }
  .cards .card .pick-hint { margin: 10px 0 0; }

  /* First-run setup: numbered cards that make the page read as a setup screen
     rather than a welcome notice. Every choice is a POST back to this page. */
  .setup-hero {
    display: flex; flex-direction: column; align-items: center; gap: 10px;
    padding: 44px 0 24px; text-align: center;
  }
  .setup-hero svg { width: 72px; height: 72px; }
  .setup-kicker {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px;
    border: 1px solid var(--accent-border); border-radius: 999px;
    background: var(--accent-soft); color: var(--accent-text);
    font-size: 10.5px; font-weight: 600; letter-spacing: 0.09em; text-transform: uppercase;
  }
  .setup-hero h1 { margin: 2px 0 0; font-size: 32px; letter-spacing: -0.025em; }
  .setup-hero p { margin: 0; max-width: 38em; color: var(--muted); font-size: 13px; line-height: 1.65; }
  .setup-card { margin-bottom: 16px; scroll-margin-top: 74px; }
  .setup-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 14px; }
  .setup-num {
    display: grid; place-items: center; flex: none; width: 26px; height: 26px;
    border: 1px solid var(--accent-border); border-radius: 999px;
    background: var(--accent-soft); color: var(--accent-text);
    font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums;
  }
  .setup-head h2 {
    margin: 0; font-size: 15.5px; font-weight: 600; color: var(--text);
    text-transform: none; letter-spacing: -0.01em;
  }
  .setup-head p { margin: 4px 0 0; max-width: 54em; color: var(--muted); font-size: 12px; line-height: 1.55; }
  .setup-card .setting-label:first-of-type { margin-top: 0; }
  .setup-pairs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
  .setup-pairs .choice { min-width: 0; }
  .setup-pairs .choice .hint { margin-left: 0; }
  @media (max-width: 560px) { .setup-pairs { grid-template-columns: 1fr; } }
  .theme-picks {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 8px; margin-top: 10px;
  }
  .theme-pick {
    display: flex; flex-direction: column; align-items: stretch; gap: 4px;
    padding: 8px; border: 1px solid var(--line); border-radius: 10px;
    background: var(--raised); color: var(--text); text-align: left; cursor: pointer;
  }
  .theme-pick:hover { border-color: var(--line-strong); }
  .theme-pick[aria-current="true"] {
    border-color: var(--accent); background: var(--accent-soft);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .theme-preview {
    position: relative; display: block; width: 100%; height: 38px;
    border: 1px solid var(--line); border-radius: 7px; overflow: hidden;
  }
  .theme-preview-panel { position: absolute; left: 0; top: 0; bottom: 0; width: 32%; }
  .theme-preview-text { position: absolute; left: 42%; top: 30%; width: 40%; height: 4px; border-radius: 99px; opacity: 0.85; }
  .theme-preview-sub { position: absolute; left: 42%; top: 56%; width: 26%; height: 3px; border-radius: 99px; opacity: 0.45; }
  .theme-name { margin-top: 3px; font-size: 12px; font-weight: 600; line-height: 1.3; }
  .theme-hint { color: var(--faint); font-size: 10.5px; line-height: 1.35; }
  .theme-pick[aria-current="true"] .theme-hint { color: var(--accent-text); }
  .setup-card .accent-row { margin-top: 14px; }
  .setup-card .accent-row .caption { min-width: 42px; }
  .layout-picks { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-top: 10px; }
  .layout-pick {
    display: flex; flex-direction: column; align-items: stretch; gap: 7px;
    padding: 10px; border: 1px solid var(--line); border-radius: 11px;
    background: var(--raised); color: var(--text); text-align: left; cursor: pointer;
  }
  .layout-pick:hover { border-color: var(--line-strong); }
  .layout-pick[aria-current="true"] {
    border-color: var(--accent); background: var(--accent-soft);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .layout-pick .layout-name { font-size: 12px; font-weight: 600; }
  .layout-pick .layout-note { color: var(--faint); font-size: 10.5px; }
  .layout-pick[aria-current="true"] .layout-note { color: var(--accent-text); }
  .layout-preview {
    position: relative; display: block; height: 62px; overflow: hidden;
    border: 1px solid var(--line); border-radius: 7px; background: var(--panel);
  }
  .layout-preview .lp-bar { position: absolute; background: var(--tab); border-bottom: 1px solid var(--line); }
  .layout-preview .lp-tab { position: absolute; left: 8px; width: 30%; height: 8px; border-radius: 3px 3px 0 0; background: var(--accent); opacity: 0.8; }
  .layout-preview .lp-page { position: absolute; background: var(--panel); }
  .layout-preview.horizontal .lp-bar { left: 0; right: 0; top: 0; height: 16px; }
  .layout-preview.horizontal .lp-tab { left: 5px; top: 8px; height: 8px; }
  .layout-preview.horizontal .lp-page { left: 6px; right: 6px; top: 23px; bottom: 7px; border-radius: 3px; background: var(--raised); }
  .layout-preview.vertical .lp-bar { left: 0; top: 0; bottom: 0; width: 22px; border-right: 1px solid var(--line); border-bottom: 0; }
  .layout-preview.vertical .lp-tab { left: 4px; top: 5px; width: 13px; height: 8px; border-radius: 3px; }
  .layout-preview.vertical .lp-page { left: 30px; right: 6px; top: 6px; bottom: 6px; border-radius: 3px; background: var(--raised); }
  .setup-toggles { margin-top: 12px; border-top: 1px solid var(--line); }
  .setup-toggles .kv:first-of-type { border-top: 0; }
  .setup-card .cards { margin-top: 0; }
  .setup-card .cards > .card { margin: 0; background: var(--raised); box-shadow: none; }
  .setup-finish {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
    gap: 12px; margin: 24px 0 0;
  }
  .setup-start {
    display: inline-flex; align-items: center; gap: 7px; padding: 10px 22px;
    border: 1px solid var(--accent); border-radius: 999px;
    background: var(--accent); color: var(--panel); font-size: 13px; font-weight: 600;
    text-decoration: none;
  }
  .setup-start:hover { filter: brightness(1.07); }
  .setup-footnote { margin: 14px 0 0; text-align: center; color: var(--faint); font-size: 11.5px; line-height: 1.7; }
  .setup-footnote .action { margin-left: 4px; }

  /* Start page: its own full-height surface, with no internal-page header. */
  body.start-page main.start-main { max-width: none; margin: 0; padding: 0; min-height: 100vh; }
  body.start-bg-plain { background: var(--bg); }
  body.start-bg-glow {
    background:
      radial-gradient(900px 560px at 16% -10%, var(--accent-soft), transparent 68%),
      radial-gradient(760px 500px at 92% 108%, color-mix(in srgb, var(--accent) 10%, transparent), transparent 70%),
      var(--bg);
    background-attachment: fixed;
  }
  body.start-bg-grid {
    background-color: var(--bg);
    background-image:
      linear-gradient(var(--line) 1px, transparent 1px),
      linear-gradient(90deg, var(--line) 1px, transparent 1px);
    background-size: 34px 34px;
    background-attachment: fixed;
  }
  body.start-bg-ember {
    background:
      radial-gradient(900px 600px at 82% -14%, rgba(255, 151, 94, 0.2), transparent 66%),
      radial-gradient(700px 500px at 6% 106%, rgba(255, 207, 120, 0.12), transparent 70%),
      var(--bg);
    background-attachment: fixed;
  }
  .start-wrap {
    display: flex; flex-direction: column; min-height: 100vh; width: 100%;
    max-width: 1080px; margin: 0 auto; padding: 22px 28px 20px;
  }
  .start-minimal {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 34px; min-height: 100vh; width: 100%; padding: 32px;
  }
  .start-emblem {
    display: flex; flex-direction: column; align-items: center; gap: 10px;
    color: var(--text); text-decoration: none;
  }
  .start-emblem svg {
    width: 92px; height: 92px;
    filter: drop-shadow(0 18px 32px color-mix(in srgb, var(--accent) 22%, transparent));
  }
  .start-wordmark {
    font-size: 28px; font-weight: 600; letter-spacing: -0.035em;
  }
  .start-minimal .start-search { margin: 0; max-width: 600px; }
  .start-top {
    position: static; display: flex; align-items: center; gap: 16px;
    padding: 0; border: 0; background: none; backdrop-filter: none;
  }
  .start-customize {
    margin-left: auto; padding: 6px 13px; border: 1px solid var(--line-strong);
    border-radius: 999px; color: var(--muted); font-size: 12px; text-decoration: none;
    background: color-mix(in srgb, var(--panel) 70%, transparent); backdrop-filter: blur(8px);
  }
  .start-customize:hover { border-color: var(--accent-border); color: var(--accent-text); }
  .start-stage {
    flex: 1; display: flex; flex-direction: column; justify-content: center;
    width: 100%; max-width: 800px; margin: 0 auto; padding: 54px 0 64px; text-align: center;
  }
  .start-date {
    margin: 0; color: var(--faint); font-size: 11px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.15em;
  }
  .start-download {
    margin: 0; color: var(--accent); font-size: 12.5px;
  }
  .start-stage h1 {
    margin: 13px 0 10px; font-size: clamp(34px, 6vw, 58px); line-height: 1.05;
    font-weight: 600; letter-spacing: -0.045em;
  }
  .start-lede { margin: 0 auto; max-width: 34em; color: var(--muted); font-size: 14.5px; }
  .start-search {
    display: flex; align-items: center; gap: 10px; width: 100%; max-width: 620px;
    margin: 32px auto 0; padding: 6px 6px 6px 16px; border: 1px solid var(--line-strong);
    border-radius: 16px; background: color-mix(in srgb, var(--panel) 86%, transparent);
    box-shadow: 0 22px 60px -42px var(--shadow); backdrop-filter: blur(14px); text-align: left;
  }
  .start-search:focus-within {
    border-color: var(--accent); box-shadow: 0 0 0 4px var(--accent-soft), 0 22px 60px -42px var(--shadow);
  }
  .start-search > svg { width: 18px; height: 18px; flex: none; color: var(--faint); }
  .start-search input {
    flex: 1; min-width: 0; height: 44px; padding: 0; border: 0; outline: none;
    background: transparent; color: var(--text); font: inherit; font-size: 15px;
  }
  .start-search input::placeholder { color: var(--faint); }
  .start-search button {
    width: 40px; height: 40px; flex: none; display: grid; place-items: center;
    border-radius: 11px; background: var(--accent-soft); color: var(--accent-text);
  }
  .start-search button:hover { background: var(--accent); color: var(--panel); }
  .start-search button svg { width: 18px; height: 18px; }
  .cards.start-links {
    grid-template-columns: repeat(4, minmax(0, 1fr)); margin-top: 30px; text-align: left;
  }
  .cards.start-links a {
    display: flex; align-items: flex-start; gap: 10px; padding: 13px;
    background: color-mix(in srgb, var(--panel) 76%, transparent); backdrop-filter: blur(8px);
  }
  .start-link-icon {
    display: grid; place-items: center; width: 31px; height: 31px; flex: none;
    border-radius: 9px; background: var(--accent-soft); color: var(--accent-text);
  }
  .start-link-icon svg { width: 16px; height: 16px; }
  .start-link-copy { min-width: 0; }
  .cards.start-links strong { margin-bottom: 2px; font-size: 12.5px; }
  .cards.start-links span span { font-size: 11.5px; line-height: 1.45; }
  .start-import { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; margin: 18px 0 0; color: var(--faint); font-size: 11.5px; }
  .start-import .action { margin-left: 0; }
  .start-tips { max-width: 640px; margin: 22px auto 0; }
  .start-clock {
    display: flex; flex-direction: column; align-items: center; gap: 5px;
    margin: 0 0 24px;
  }
  .start-clock time {
    color: var(--text); font-size: clamp(44px, 7vw, 76px); font-weight: 500;
    line-height: 1; letter-spacing: -0.055em; font-variant-numeric: tabular-nums;
  }
  .start-clock span {
    color: var(--faint); font-size: 11px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.13em;
  }
  .start-clock + .start-date { margin-top: 2px; }
  .start-news {
    margin: 28px auto 0; padding: 13px 16px; width: 100%; text-align: left;
    border: 1px solid var(--line); border-radius: 15px;
    background: color-mix(in srgb, var(--panel) 82%, transparent);
    box-shadow: 0 22px 60px -50px var(--shadow); backdrop-filter: blur(12px);
  }
  .start-news-head { display: flex; align-items: baseline; gap: 12px; }
  .start-news-head h2 {
    flex: 1; margin: 0; color: var(--faint); font-size: 10.5px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.1em;
  }
  .start-news-head a { color: var(--accent-text); font-size: 11px; text-decoration: none; }
  .start-news-head a:hover { text-decoration: underline; }
  .start-news ul { margin: 7px 0 0; padding: 0; }
  .start-news li + li { border-top: 1px solid var(--line); }
  .start-news li a {
    display: flex; align-items: baseline; gap: 16px; padding: 9px 0;
    color: var(--text); font-size: 12.5px; text-decoration: none;
  }
  .start-news li a:hover span:first-child { color: var(--accent-text); }
  .start-news li a > span:first-child { min-width: 0; flex: 1; }
  .start-news-host { color: var(--faint); font-size: 10.5px; white-space: nowrap; }
  .start-news-empty { margin: 8px 0 3px; color: var(--faint); font-size: 12px; }
  .start-weather, .start-note {
    margin: 12px auto 0; padding: 13px 16px; width: 100%; text-align: left;
    border: 1px solid var(--line); border-radius: 15px;
    background: color-mix(in srgb, var(--panel) 82%, transparent);
    box-shadow: 0 22px 60px -50px var(--shadow); backdrop-filter: blur(12px);
  }
  .start-weather-now { display: flex; align-items: center; gap: 15px; padding: 7px 0 0; }
  .start-weather-now strong {
    color: var(--text); font-size: 38px; font-weight: 500;
    line-height: 1; letter-spacing: -0.04em; font-variant-numeric: tabular-nums;
  }
  .start-weather-now div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .start-weather-now div span:first-child { color: var(--text); font-size: 13px; }
  .start-weather-now div span:last-child { color: var(--faint); font-size: 11.5px; }
  .start-weather-detail { margin: 6px 0 2px; color: var(--faint); font-size: 11.5px; }
  .start-note-hint { margin-left: auto; color: var(--faint); font-size: 10.5px; }
  .start-note-form { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; margin-top: 9px; }
  .start-note-form textarea {
    width: 100%; min-height: 64px; resize: vertical; padding: 9px 11px;
    border: 1px solid var(--line-strong); border-radius: 10px;
    background: var(--field); color: var(--text); font: inherit; font-size: 12.5px;
    line-height: 1.5; outline: none;
  }
  .start-note-form textarea:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .start-note-form textarea::placeholder { color: var(--faint); }
  .start-note-form .action { cursor: pointer; }
  .feed-picker { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 0 2px; }
  .feed-picker .action[aria-current="true"] {
    border-color: var(--accent); background: var(--accent-soft);
  }
  .start-foot {
    display: flex; justify-content: space-between; gap: 20px; padding-top: 18px;
    border-top: 1px solid var(--line); color: var(--faint); font-size: 11px;
  }
  @media (max-width: 760px) {
    .cards.start-links { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .start-news-host { display: none; }
  }
  @media (max-width: 500px) {
    .start-wrap { padding: 18px 18px 16px; }
    .start-stage { padding: 40px 0 48px; }
    .cards.start-links { grid-template-columns: 1fr; }
    .start-foot span:last-child { display: none; }
  }

  /* Background previews in Settings. */
  .font-preview {
    margin: 10px 0 0; padding: 10px 12px; border: 1px solid var(--line);
    border-radius: 10px; background: var(--raised); color: var(--text);
    font-size: 15px; line-height: 1.5;
  }
  .setting-label {
    display: block; margin: 18px 0 0; color: var(--faint); font-size: 11px;
    font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em;
  }
  .backgrounds { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
  .bg-choice {
    display: flex; flex-direction: column; gap: 7px; padding: 7px; border: 1px solid var(--line);
    border-radius: 10px; background: var(--raised); color: var(--text); text-align: left;
  }
  .bg-choice:hover { border-color: var(--line-strong); }
  .bg-choice[aria-current="true"] { border-color: var(--accent); background: var(--accent-soft); }
  .bg-preview {
    display: block; width: 100%; height: 44px; border: 1px solid var(--line); border-radius: 6px;
  }
  .bg-preview.plain { background: var(--panel); }
  .bg-preview.glow {
    background: radial-gradient(circle at 22% 0%, var(--accent-soft), transparent 72%), var(--panel);
  }
  .bg-preview.grid {
    background-color: var(--panel);
    background-image: linear-gradient(var(--line) 1px, transparent 1px), linear-gradient(90deg, var(--line) 1px, transparent 1px);
    background-size: 9px 9px;
  }
  .bg-preview.ember {
    background: radial-gradient(circle at 78% 0%, rgba(255, 151, 94, 0.38), transparent 70%), var(--panel);
  }
  .bg-choice .bg-name { font-size: 11.5px; font-weight: 500; }
  @media (max-width: 560px) { .backgrounds { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

  .theme-form { margin-top: 10px; }
  .theme-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
  .theme-field { display: flex; flex-direction: column; gap: 5px; color: var(--muted); font-size: 11.5px; }
  .theme-field .text-field {
    width: 100%; height: 32px; padding: 0 9px;
    border: 1px solid var(--line-strong); border-radius: 8px;
    background: var(--field); color: var(--text); font: inherit; outline: none;
  }
  .theme-field .text-field::placeholder { color: var(--faint); }
  .theme-field .text-field:focus {
    border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .theme-field select {
    height: 32px; padding: 0 9px; border: 1px solid var(--line-strong); border-radius: 8px;
    background: var(--field); color: var(--text); font: inherit; outline: none;
  }
  .theme-field select:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .colour-input { display: flex; align-items: center; gap: 8px; }
  .colour-input input[type="color"] {
    width: 40px; height: 32px; padding: 2px; border: 1px solid var(--line-strong);
    border-radius: 8px; background: var(--field); cursor: pointer;
  }
  .colour-input code { font-size: 10.5px; }
  .theme-actions { display: flex; align-items: center; gap: 10px; margin-top: 13px; }
  .theme-actions button { cursor: pointer; }
  .custom-theme-row {
    display: flex; align-items: center; gap: 9px; margin-top: 10px;
    padding-top: 10px; border-top: 1px solid var(--line);
  }
  .custom-theme-row .name { flex: 1; font-size: 12.5px; }
  @media (max-width: 560px) { .theme-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

  kbd, code {
    padding: 1px 6px; border: 1px solid var(--line-strong); border-radius: 5px;
    background: var(--raised); color: var(--muted); font: inherit; font-size: 11px;
  }
  code { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 11px; }
  .footnote { margin-top: 26px; color: var(--faint); font-size: 11.5px; line-height: 1.8; }
  .footnote .action { margin-left: 6px; }
  .about { color: var(--muted); font-size: 12.5px; }
  .about strong { color: var(--text); font-weight: 500; }

  /* Hover lifts and page changes here are decoration; for anyone who has asked
     the system for less motion, none of it animates. */
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
      animation-duration: 0.001ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: 0.001ms !important;
      scroll-behavior: auto !important;
    }
    ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) {
      animation: none !important;
    }
  }
`;

/** Accent variables for the current accent, per mode, so light/dark both work. */
function accentCss(accent) {
  const block = (mode) =>
    Object.entries(accentTokens(mode, accent))
      .map(([name, value]) => `${name}:${value};`)
      .join('');
  return `:root{${block('dark')}}@media (prefers-color-scheme: light){:root{${block('light')}}}`;
}

/**
 * The document an internal page is served in. `nonce` and `script` are present
 * only for a page whose own handlers need one; everything else is inert.
 *
 * @param {object} page
 * @param {string} page.title
 * @param {string} page.body
 * @param {string} [page.nonce]
 * @param {string} [page.script]
 * @param {string} [page.section]
 * @param {string | {hue: number, style: string, font?: string}} page.accent
 * @param {boolean} [page.bare]
 * @param {string} [page.bodyClass]
 * @param {string} [page.mainClass]
 */
function layout({
  title,
  body,
  nonce,
  script,
  section,
  accent,
  bare = false,
  bodyClass = '',
  mainClass = '',
}) {
  const accentHueValue = typeof accent === 'string' ? accent : accent?.hue;
  const themeOverride = typeof accent === 'object' ? (accent?.style ?? '') : '';
  // The reading font is appended last: it has to win over the body rule above
  // without replacing the size and line-height that rule also sets.
  const fontOverride =
    typeof accent === 'object' && accent?.font ? `body{font-family:${accent.font};}` : '';
  const navLink = (page, label) =>
    page === section
      ? `<span>${label}</span>`
      : `<a href="${escapeHtml(internalUrl(page))}">${label}</a>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}${accentCss(accentHueValue)}${themeOverride}${fontOverride}</style>
</head>
<body${bodyClass ? ` class="${escapeHtml(bodyClass)}"` : ''}>
${
  bare
    ? ''
    : `<header>
  <a class="brand" href="${escapeHtml(internalUrl('newtab'))}">${markMarkup('nav')}${escapeHtml(brand.name)}</a>
  <nav>
    ${navLink('bookmarks', 'Bookmarks')}
    ${navLink('history', 'History')}
    ${navLink('sites', 'Sites')}
    ${navLink('addons', 'Add-ons')}
    ${navLink('settings', 'Settings')}
  </nav>
</header>`
}
<main${mainClass ? ` class="${escapeHtml(mainClass)}"` : ''}>${body}</main>
${nonce && script ? `<script nonce="${nonce}">${script}</script>` : ''}
</body>
</html>`;
}

const FILTER_SCRIPT = `
(function () {
  var input = document.getElementById('q');
  var rows = Array.prototype.slice.call(document.querySelectorAll('[data-search]'));
  var shown = document.getElementById('shown');
  var empty = document.getElementById('empty');
  // A bookmark group whose rows are all filtered out would leave a heading over
  // nothing, so the heading leaves with them.
  function pruneGroups() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-group]'), function (group) {
      group.hidden = group.querySelectorAll('[data-search]:not([hidden])').length === 0;
    });
  }
  function apply() {
    var needle = input.value.trim().toLowerCase();
    var visible = 0;
    rows.forEach(function (row) {
      var hit = needle === '' || row.getAttribute('data-search').indexOf(needle) !== -1;
      row.hidden = !hit;
      if (hit) visible += 1;
    });
    if (shown) shown.textContent = String(visible);
    if (empty) empty.hidden = visible !== 0;
    pruneGroups();
  }
  if (input) {
    input.addEventListener('input', apply);
    apply();
    input.focus();
  }
  // Choosing a folder in a bookmark's row is the whole action: the form posts
  // and the list comes back regrouped.
  Array.prototype.forEach.call(document.querySelectorAll('select[data-autosubmit]'), function (select) {
    select.addEventListener('change', function () {
      if (select.form) select.form.requestSubmit();
    });
  });
  input.select();
})();
`;

/**
 * The one action settings cannot express with markup alone: a native colour
 * input has no submit button. When the picker closes, its change event submits
 * the form the input already belongs to — the same POST every other choice
 * sends, so the handler keeps one shape of action.
 */
const SETTINGS_SCRIPT = `
(function () {
  // Ctrl+Shift+Del opens this page for its browsing-data card, so bring that
  // card into view rather than leaving the user to scroll to it.
  if (/[?&](data|cleared)=/.test(location.search)) {
    var data = document.getElementById('browsing-data');
    if (data) data.scrollIntoView({ block: 'start' });
  }

  var colour = document.getElementById('accent-custom');
  if (!colour || !colour.form) return;
  colour.addEventListener('change', function () {
    if (colour.value) colour.form.requestSubmit();
  });
})();
`;

const START_ICONS = {
  bookmarks: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3.5h12v17l-6-4-6 4z"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  sites: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.4 2.8 8.1 7 10 4.2-1.9 7-5.6 7-10V6z"/><path d="m9 12 2 2 4-4"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h9M17 7h3M4 17h4M12 17h8"/><circle cx="15" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
};

const START_SEARCH_SCRIPT = `
(function () {
  var form = document.getElementById('start-search');
  var input = document.getElementById('start-query');
  if (!form || !input) return;
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var query = input.value.trim();
    if (!query) { input.focus(); return; }
    var template = form.getAttribute('data-template') || '';
    if (template.indexOf('%s') === -1) return;
    window.location.href = template.replace('%s', encodeURIComponent(query));
  });
})();
`;

const START_CLOCK_SCRIPT = `
(function () {
  var time = document.getElementById('start-clock-time');
  if (!time) return;
  var date = document.getElementById('start-clock-date');
  var timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  var dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  function tick() {
    var now = new Date();
    time.textContent = timeFormat.format(now);
    if (date) date.textContent = dateFormat.format(now);
  }
  tick();
  window.setInterval(tick, 1000);
})();
`;

function greetingForHour(hour) {
  if (hour < 5) return 'Good night';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function startLink(page, icon, title, detail) {
  return `<a href="${escapeHtml(internalUrl(page))}">
    <span class="start-link-icon" aria-hidden="true">${START_ICONS[icon]}</span>
    <span class="start-link-copy"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(
      detail,
    )}</span></span>
  </a>`;
}

function newTabPage({
  accent,
  settings,
  bookmarkCount = 0,
  nonce,
  now = new Date(),
  news = null,
  newsError = false,
  weather = null,
  weatherError = false,
}) {
  const custom = settings?.newTabMode === 'custom';
  const showSearch = settings?.newTabSearch !== false;
  const showClock = custom && settings?.newTabClock === true;
  const showNews = custom && settings?.newTabNews === true;
  const showWeather = custom && settings?.newTabWeather === true;
  const showScratchpad = custom && settings?.newTabScratchpad === true;
  const showCards = custom && settings?.newTabCards === true;
  const showTips = custom && settings?.newTabTips === true;
  const showGreeting = custom && settings?.newTabGreetingShow === true;
  const showDate = custom && settings?.newTabDate === true;
  const showTagline = custom && settings?.newTabTagline === true;
  const showCustomize = custom && settings?.newTabCustomize === true;
  const showImport = custom && settings?.newTabImport === true;
  const showFooter = custom && settings?.newTabFooter === true;
  const background = NEW_TAB_BACKGROUNDS.includes(settings?.newTabBackground)
    ? settings.newTabBackground
    : 'plain';
  const customGreeting = (settings?.newTabGreeting ?? '').trim();
  const greeting = customGreeting || greetingForHour(now.getHours());
  const dateLabel = now.toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  const clockLabel = now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const clock = showClock
    ? `<div class="start-clock">
      <time id="start-clock-time" datetime="${escapeHtml(now.toISOString())}">${escapeHtml(
        clockLabel,
      )}</time>
      <span id="start-clock-date">${escapeHtml(dateLabel)}</span>
    </div>`
    : '';

  // A running download has a line here as well as a row in the panel. The main
  // process keeps it in step through the element's own text; the page has no
  // bridge of its own and the CSP still allows it no network.
  const downloadLine = '<p class="start-download" id="start-download" hidden></p>';

  const newsRows = Array.isArray(news?.items)
    ? news.items
        .filter((item) => item && isWebUrl(item.url))
        .slice(0, 8)
        .map((item) => {
          const host = hostFromUrl(item.url);
          return `<li><a href="${escapeHtml(item.url)}"><span>${escapeHtml(
            item.title,
          )}</span><span class="start-news-host">${escapeHtml(host)}</span></a></li>`;
        })
        .join('')
    : '';
  const newsCard = showNews
    ? `<section class="start-news" aria-label="News feed">
      <header class="start-news-head">
        <h2>${escapeHtml(String(news?.title || 'Top stories').slice(0, 80))}</h2>
        ${actionForm('newtab', { refreshNews: '1' }, 'Refresh', { className: 'action' })}
        <a href="${escapeHtml(internalUrl('settings'))}">Change</a>
      </header>
      ${
        newsRows
          ? `<ul>${newsRows}</ul>`
          : `<p class="start-news-empty">${
              newsError
                ? 'That feed could not be loaded. Check the address in Settings.'
                : 'No stories in the feed right now.'
            }</p>`
      }
    </section>`
    : '';
  const weatherCard = showWeather
    ? `<section class="start-weather" aria-label="Weather">
      <header class="start-news-head">
        <h2>Weather</h2>
        ${actionForm('newtab', { refreshWeather: '1' }, 'Refresh', { className: 'action' })}
        <a href="${escapeHtml(internalUrl('settings'))}">Change</a>
      </header>
      ${
        weather
          ? `<div class="start-weather-now">
            <strong>${escapeHtml(String(weather.temperature))}\u00b0C</strong>
            <div><span>${escapeHtml(weather.condition)}</span><span>${escapeHtml(
              [weather.place, weather.country].filter(Boolean).join(', '),
            )}</span></div>
          </div>
          <p class="start-weather-detail">
            ${weather.high === null || weather.low === null ? '' : `High ${escapeHtml(String(weather.high))}\u00b0 \u00b7 Low ${escapeHtml(String(weather.low))}\u00b0`}
            ${weather.wind === null ? '' : `\u00b7 Wind ${escapeHtml(String(weather.wind))} km/h`}
          </p>`
          : `<p class="start-news-empty">${
              weatherError
                ? 'That weather could not be loaded. Check the place in Settings.'
                : settings?.weatherPlace
                  ? 'Weather is unavailable right now.'
                  : 'Add a place in Settings to show the weather.'
            }</p>`
      }
    </section>`
    : '';
  const noteCard = showScratchpad
    ? `<section class="start-note" aria-label="Scratch note">
      <header class="start-news-head">
        <h2>Scratch note</h2>
        <span class="start-note-hint">Only on this machine</span>
      </header>
      <form class="start-note-form" method="post" action="${escapeHtml(internalUrl('newtab'))}">
        <textarea name="note" maxlength="1000" rows="3"
          placeholder="Write something to keep here…">${escapeHtml(settings?.newTabNote ?? '')}</textarea>
        <button class="action" type="submit">Save note</button>
      </form>
    </section>`
    : '';

  const engine =
    settings?.searchEngine === 'custom' && isSearchTemplate(settings.searchTemplate)
      ? null
      : SEARCH_ENGINES[settings?.searchEngine] ?? SEARCH_ENGINES.duckduckgo;
  const searchTemplate =
    settings?.searchEngine === 'custom' && isSearchTemplate(settings.searchTemplate)
      ? settings.searchTemplate
      : engine.template;
  const searchLabel = engine ? `Search with ${engine.label}` : 'Search the web';
  const search = showSearch
    ? `<form class="start-search" id="start-search" data-template="${escapeHtml(
        searchTemplate,
      )}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.5 4.5"/></svg>
      <input id="start-query" name="q" type="search" placeholder="${escapeHtml(
        searchLabel,
      )}" autocomplete="off" spellcheck="false" aria-label="${escapeHtml(searchLabel)}">
      <button type="submit" aria-label="Search">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
      </button>
    </form>`
    : '';
  const cards = showCards
    ? `<div class="cards start-links">
      ${startLink(
        'bookmarks',
        'bookmarks',
        'Bookmarks',
        bookmarkCount > 0
          ? `${bookmarkCount} page${bookmarkCount === 1 ? '' : 's'} kept`
          : 'Pages you keep',
      )}
      ${startLink('history', 'history', 'History', 'Everything you visited')}
      ${startLink('settings', 'settings', 'Customize', 'Make this page yours')}
      ${startLink('sites', 'sites', 'Site exceptions', 'Permissions and filters')}
    </div>`
    : '';
  // A browser with nothing in it is a browser people try once, so the empty
  // state can offer where bookmarks come from. It is opt-in like every other
  // section, because the default page is only the mark and the search field.
  const importNote =
    showImport && bookmarkCount === 0
      ? `<div class="start-import"><span>Coming from another browser?</span>${actionForm(
          'bookmarks',
          { import: '1' },
          'Import your bookmarks',
        )}</div>`
      : '';
  const tips = showTips
    ? `<p class="start-tips footnote">
      Press <kbd>Ctrl</kbd>+<kbd>L</kbd> to jump to the address bar. <kbd>Ctrl</kbd>+<kbd>F</kbd>
      finds text, <kbd>Ctrl</kbd>+<kbd>,</kbd> opens settings, and
      <kbd>Ctrl</kbd>+<kbd>+</kbd> zooms the page. Trackers, ads and known malicious
      hosts are blocked before they load.
    </p>`
    : '';

  const body = custom
    ? `
    <div class="start-wrap">
      <header class="start-top">
        <a class="brand" href="${escapeHtml(internalUrl('newtab'))}">${markMarkup(
          'start',
        )}${escapeHtml(brand.name)}</a>
        ${
          showCustomize
            ? `<a class="start-customize" href="${escapeHtml(
                internalUrl('settings'),
              )}">Customize</a>`
            : ''
        }
      </header>
      <section class="start-stage">
        ${clock}
        ${downloadLine}
        ${showDate ? `<p class="start-date">${escapeHtml(dateLabel)}</p>` : ''}
        ${showGreeting ? `<h1>${escapeHtml(greeting)}</h1>` : ''}
        ${showTagline ? `<p class="start-lede">${escapeHtml(brand.tagline)}</p>` : ''}
        ${search}
        ${cards}
        ${weatherCard}
        ${newsCard}
        ${noteCard}
        ${importNote}
        ${tips}
      </section>
      ${
        showFooter
          ? `<footer class="start-foot">
        <span>Private by default. Nothing here is synced.</span>
        <span>Trackers and known malicious hosts are blocked before they load.</span>
      </footer>`
          : ''
      }
    </div>`
    : `
    <div class="start-minimal">
      <a class="start-emblem" href="${escapeHtml(internalUrl('newtab'))}" aria-label="${escapeHtml(
        brand.name,
      )}">
        ${markMarkup('start')}
        <span class="start-wordmark">${escapeHtml(brand.name)}</span>
      </a>
      ${search}
      ${downloadLine}
    </div>`;
  return layout({
    title: brand.name,
    body,
    section: 'newtab',
    accent,
    bare: true,
    bodyClass: `start-page start-bg-${background} ${custom ? 'start-custom-page' : 'start-minimal-page'}`,
    mainClass: 'start-main',
    nonce: showSearch || showClock ? nonce : undefined,
    script: `${showSearch ? START_SEARCH_SCRIPT : ''}${showClock ? START_CLOCK_SCRIPT : ''}`,
  });
}

/**
 * First-run setup: a short, numbered page where a new profile chooses how Flint
 * looks and behaves, then imports what it needs. Every section is optional and
 * every choice can be changed later in Settings. The `setup*` POST fields go
 * through the same setting validator as the Settings page, so a hand-built form
 * cannot store anything Settings would refuse.
 */
function welcomePage({ store, params, accent, defaultStatus, addons, nonce = '' }) {
  const settings = store.settings();
  const bookmarks = store.listBookmarks('').length;
  const imported = params.get('imported');
  const skipped = Number(params.get('skipped')) || 0;
  const asked = params.get('default');
  const youtubeStatus = params.get('youtube');
  const youtubeMissing = params.get('missing') ?? '';
  const youtubeError = params.get('error') ?? '';
  const youtubeHave = addons
    ? YOUTUBE_CLEANUP.addons.filter((entry) =>
        addons.list().some((record) => addonMatchesCurated(record, entry)),
      ).length
    : 0;
  const youtubeComplete = addons != null && youtubeHave === YOUTUBE_CLEANUP.addons.length;
  const youtubeNotice =
    youtubeStatus === 'ok'
      ? `<p class="notice ok" role="status">${escapeHtml(YOUTUBE_CLEANUP.name)} is installed. Refresh open YouTube tabs to use it.</p>`
      : youtubeStatus === 'partial'
        ? `<p class="notice error" role="status">${escapeHtml(YOUTUBE_CLEANUP.name)} was only partly installed${
            youtubeMissing ? ` (${escapeHtml(youtubeMissing)})` : ''
          }. Check your connection and try again.</p>`
        : youtubeStatus === 'failed'
          ? `<p class="notice error" role="status">${escapeHtml(YOUTUBE_CLEANUP.name)} could not be installed${
              youtubeError ? `: ${escapeHtml(youtubeError)}` : ''
            }. Check your connection and try again.</p>`
          : '';

  const bookmarkNotice =
    params.get('error') === '1'
      ? '<p class="notice error" role="status">That file could not be read as a bookmarks export.</p>'
      : imported !== null
        ? `<p class="notice ok" role="status">Imported ${escapeHtml(imported)} bookmark${
            imported === '1' ? '' : 's'
          }${skipped > 0 ? `, skipped ${escapeHtml(String(skipped))} already kept` : ''}.</p>`
        : backupNotice(params);

  const defaultNotice =
    asked === 'ok'
      ? `<p class="notice ok" role="status">${escapeHtml(
          brand.name,
        )} is now your default browser.</p>`
      : asked === 'refused'
        ? '<p class="notice error" role="status">Your system did not take the change — pick Flint as the default browser in its settings.</p>'
        : '';

  const defaultCard = defaultStatus?.isDefault
    ? `<strong>Default browser</strong>
       <p>Links from other apps already open in ${escapeHtml(brand.name)}.</p>
       <span class="pill">Default</span>`
    : defaultStatus?.canSet
      ? `<strong>Default browser</strong>
         <p>Open links from mail, chat and the rest of your desktop here.</p>
         ${defaultNotice}
         ${actionForm('welcome', { default: '1' }, `Make ${brand.name} the default`)}`
      : `<strong>Default browser</strong>
         <p>Only an installed copy of ${escapeHtml(
           brand.name,
         )} can be the default browser; this build cannot change that.</p>`;

  const youtubeCard = !addons
    ? `<strong>${escapeHtml(YOUTUBE_CLEANUP.name)}</strong>
       <p>Add-ons are switched off in private windows. Open a normal window to install ${escapeHtml(
         YOUTUBE_CLEANUP.name,
       )}.</p>`
    : `<strong>${escapeHtml(YOUTUBE_CLEANUP.name)}</strong>
       <p>Block YouTube ads and skip sponsored segments. Installs the open-source
       uBlock Origin Lite and SponsorBlock add-ons from addons.mozilla.org.</p>
       ${youtubeNotice}
       ${
         youtubeComplete && youtubeStatus !== 'ok'
           ? `<p class="notice ok" role="status">${escapeHtml(YOUTUBE_CLEANUP.name)} is already installed.</p>`
           : ''
       }
       ${
         youtubeComplete
           ? ''
           : actionForm('welcome', { youtube: '1' }, 'Install YouTube Cleanup')
       }
       <p class="pick-hint">Third-party add-ons can read and change pages. Manage or
       remove them in <a class="action" href="${escapeHtml(internalUrl('addons'))}">Add-ons</a>.</p>`;

  const pick = (fields, copy, selected) =>
    actionForm(
      'welcome',
      fields,
      `<span class="dot" aria-hidden="true"></span>
      <span class="label">${escapeHtml(copy.label)}</span>
      ${copy.hint ? `<span class="hint">${escapeHtml(copy.hint)}</span>` : ''}`,
      { className: 'choice', current: selected },
    );

  const themePreview = (id) => {
    const surfaces = resolveTheme(id, settings.customThemes, nativeTheme.shouldUseDarkColors)
      .surfaces;
    return `<span class="theme-preview" aria-hidden="true" style="background:${escapeHtml(
      surfaces['--bg'],
    )}">
      <span class="theme-preview-panel" style="background:${escapeHtml(surfaces['--panel'])}"></span>
      <span class="theme-preview-text" style="background:${escapeHtml(surfaces['--text'])}"></span>
      <span class="theme-preview-sub" style="background:${escapeHtml(surfaces['--muted'])}"></span>
    </span>`;
  };

  const themeChoices = [
    ...THEMES.map((value) => ({
      id: value,
      label: THEME_PRESETS[value].label,
      hint: THEME_PRESETS[value].hint,
    })),
    ...settings.customThemes.map((theme) => ({
      id: theme.id,
      label: theme.name,
      hint: `Saved theme · ${theme.mode}`,
    })),
  ]
    .map((theme) =>
      actionForm('welcome', { setupTheme: theme.id }, `${themePreview(theme.id)}
        <span class="theme-name">${escapeHtml(theme.label)}</span>
        <span class="theme-hint">${escapeHtml(theme.hint)}</span>`, {
        className: 'theme-pick',
        current: settings.theme === theme.id,
        ariaLabel: `${theme.label} theme`,
      }),
    )
    .join('');

  const swatches = Object.entries(ACCENTS)
    .map(([value, hex]) =>
      actionForm('welcome', { setupAccent: value }, `<span style="background:${escapeHtml(hex)}"></span>`, {
        className: 'swatch',
        title: value,
        ariaLabel: `${value} accent`,
        current: settings.accent === value,
      }),
    )
    .join('');

  const customSwatch = `<form class="act" method="post" action="${escapeHtml(
    internalUrl('welcome'),
  )}">
    <input type="hidden" name="setupAccent" value="custom">
    <label class="swatch custom" title="Choose any colour" ${
      settings.accent === 'custom' ? 'aria-current="true"' : 'aria-current="false"'
    }>
      <span aria-hidden="true"></span>
      <input type="color" name="setupHex" id="accent-custom" value="${escapeHtml(
        settings.accentCustom,
      )}" aria-label="Custom accent colour">
    </label>
  </form>`;

  const layoutPick = (vertical) =>
    actionForm(
      'welcome',
      { setupTabs: vertical ? 'vertical' : 'horizontal' },
      `<span class="layout-preview ${vertical ? 'vertical' : 'horizontal'}" aria-hidden="true">
        <span class="lp-bar"></span><span class="lp-tab"></span><span class="lp-page"></span>
      </span>
      <span class="layout-name">${vertical ? 'Vertical' : 'Horizontal'}</span>
      <span class="layout-note">${
        vertical ? 'Tabs down the left side' : 'Tabs across the top'
      }</span>`,
      {
        className: 'layout-pick',
        current: settings.verticalTabs === vertical,
        ariaLabel: `${vertical ? 'Vertical' : 'Horizontal'} tab bar`,
      },
    );

  const densityChoices = Object.entries(DENSITY_LABELS)
    .map(([value, copy]) => pick({ setupDensity: value }, copy, settings.density === value))
    .join('');

  const startPageChoices = START_PAGE_MODES.map((value) =>
    pick({ setupStartStyle: value }, START_PAGE_COPY[value], settings.newTabMode === value),
  ).join('');

  const backgroundChoices = NEW_TAB_BACKGROUNDS.map((value) =>
    actionForm(
      'welcome',
      { setupBackground: value },
      `<span class="bg-preview ${value}" aria-hidden="true"></span>
      <span class="bg-name">${escapeHtml(NEW_TAB_BACKGROUND_COPY[value])}</span>`,
      { className: 'bg-choice', current: settings.newTabBackground === value },
    ),
  ).join('');

  const engineChoices = Object.entries(SEARCH_ENGINES)
    .map(([value, engine]) =>
      pick(
        { setupEngine: value },
        { label: engine.label, hint: value === 'duckduckgo' ? 'default' : '' },
        settings.searchEngine === value,
      ),
    )
    .join('');

  const setupToggle = (label, note, field, shown, labels = {}) => `
    <div class="kv">
      <span class="name">${escapeHtml(label)}<br><span class="note">${escapeHtml(
        note,
      )}</span></span>
      ${actionForm(
        'welcome',
        { [field]: shown ? 'off' : 'on' },
        shown ? (labels.on ?? 'On') : (labels.off ?? 'Off'),
        { className: shown ? 'action' : 'action deny', pressed: shown },
      )}
    </div>`;

  const body = `
    <div class="setup-hero">
      ${markMarkup('welcome')}
      <span class="setup-kicker">Setup</span>
      <h1>Set up ${escapeHtml(brand.name)}</h1>
      <p>Choose how ${escapeHtml(
        brand.name,
      )} looks and works. Changes apply now, and you can change any of them later in
      Settings. History, bookmarks and settings stay in one file on this machine.</p>
    </div>

    <section class="card setup-card" id="appearance" aria-labelledby="setup-appearance">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">1</span>
        <div>
          <h2 id="setup-appearance">Colour scheme</h2>
          <p>Pick a theme for the page surfaces, then an accent colour for buttons, links and highlights.</p>
        </div>
      </div>
      <span class="setting-label">Theme</span>
      <div class="theme-picks" role="group" aria-label="Theme">${themeChoices}</div>
      <div class="accent-row">
        <span class="caption">Accent</span>
        <div class="swatches" role="group" aria-label="Accent colour">${swatches}${customSwatch}</div>
        <span class="accent-hex">${escapeHtml(
          settings.accent === 'custom' ? settings.accentCustom : '',
        )}</span>
      </div>
    </section>

    <section class="card setup-card" id="layout" aria-labelledby="setup-layout">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">2</span>
        <div>
          <h2 id="setup-layout">Tab bar and layout</h2>
          <p>Choose where the tabs sit and how much room the browser controls take. The change is visible as soon as this page reloads.</p>
        </div>
      </div>
      <span class="setting-label">Tab bar</span>
      <div class="layout-picks" role="group" aria-label="Tab bar">${layoutPick(false)}${layoutPick(
        true,
      )}</div>
      <span class="setting-label">Toolbar size</span>
      <div class="setup-pairs">${densityChoices}</div>
      <span class="setting-label">Tab style</span>
      <div class="setup-toggles">
        ${setupToggle(
          'Bookmarks bar',
          'Show a row of bookmarks under the toolbar',
          'setupBookmarksBar',
          settings.showBookmarksBar,
          { on: 'Shown', off: 'Hidden' },
        )}
        ${setupToggle(
          'Site icons',
          'Show each site’s icon in the tab bar',
          'setupTabIcons',
          settings.showTabIcons,
          { on: 'Shown', off: 'Hidden' },
        )}
        ${setupToggle(
          'Rounded tabs',
          'Draw all four corners instead of merging the active tab into the toolbar',
          'setupRoundedTabs',
          settings.roundedTabs,
          { on: 'Rounded', off: 'Attached' },
        )}
      </div>
    </section>

    <section class="card setup-card" id="start" aria-labelledby="setup-start">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">3</span>
        <div>
          <h2 id="setup-start">Start page and search</h2>
          <p>Choose what a new tab shows and which search engine the address bar uses.</p>
        </div>
      </div>
      <span class="setting-label">Start page</span>
      <div class="setup-pairs">${startPageChoices}</div>
      <span class="setting-label">Background</span>
      <div class="backgrounds">${backgroundChoices}</div>
      <span class="setting-label">Search engine</span>
      <div class="setup-pairs">${engineChoices}</div>
    </section>

    <section class="card setup-card" id="assistant" aria-labelledby="setup-assistant">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">4</span>
        <div>
          <h2 id="setup-assistant">AI assistant (optional)</h2>
          <p>Ask a local AI model to open pages, search, read the current page and more. It runs on this machine and sends nothing out.</p>
        </div>
      </div>
      <div class="cards">
        <div class="card wide">
          <strong>Local assistant</strong>
          <p>${
            settings.assistantModel
              ? `Model ${escapeHtml(settings.assistantModel)} on ${escapeHtml(settings.assistantEndpoint || DEFAULT_ASSISTANT_ENDPOINT)}.`
              : `No model chosen yet. Flint uses the first model on ${escapeHtml(settings.assistantEndpoint || DEFAULT_ASSISTANT_ENDPOINT)}.`
          } It needs a local model server such as Ollama.</p>
          <a class="action" href="${escapeHtml(internalUrl('assistant'))}">Set up the assistant</a>
        </div>
      </div>
    </section>

    <section class="card setup-card" id="finish" aria-labelledby="setup-finish">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">5</span>
        <div>
          <h2 id="setup-finish">Bring your things (optional)</h2>
          <p>Move your bookmarks, choose a default browser, and add YouTube Cleanup. You can skip any of these.</p>
        </div>
      </div>
      <div class="cards">
        <div class="card">
          <strong>Bookmarks</strong>
          <p>${
            bookmarks > 0
              ? `${bookmarks} kept on this machine.`
              : 'Bring over the pages you kept in another browser.'
          }</p>
          ${bookmarkNotice}
          ${actionForm('welcome', { import: '1' }, 'Import bookmarks…')}
          ${actionForm('welcome', { restore: '1' }, 'Restore a backup…')}
          <p class="pick-hint">Restore a <code>flint-backup.json</code> from another device to bring in bookmarks, folders and settings. Import takes the <code>bookmarks.html</code> other browsers export.</p>
        </div>
        <div class="card">
          ${defaultCard}
        </div>
        <div class="card wide">
          ${youtubeCard}
        </div>
      </div>
    </section>

    <div class="setup-finish">
      <a class="setup-start" href="${escapeHtml(internalUrl('newtab'))}">Start browsing <span aria-hidden="true">→</span></a>
      <a class="action" href="${escapeHtml(internalUrl('settings'))}">Open all settings</a>
    </div>
    <p class="setup-footnote">
      More choices — custom themes, reading font, startup, downloads, privacy and
      shortcuts — are in Settings. <kbd>Ctrl</kbd>+<kbd>,</kbd> opens it, and
      <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Del</kbd> clears browsing data.
    </p>`;

  return layout({
    title: `Set up ${brand.name}`,
    body,
    section: 'welcome',
    accent,
    nonce,
    script: SETTINGS_SCRIPT,
  });
}

/**
 * Simple setup page for the local AI assistant: start a model server on this
 * machine, point Flint at it, test the connection and pick a model. Every
 * action is a POST, like the other internal pages.
 */
function assistantPage({ store, params, accent, nonce = '' }) {
  const settings = store.settings();
  const test = params.get('test') ?? '';
  const why = params.get('why') ?? '';
  const saved = params.get('saved') ?? '';
  const bad = params.get('bad') === 'endpoint';
  const models = (params.get('models') ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .slice(0, 12);

  const notice = bad
    ? '<p class="notice error" role="status">That server address is not local. Use localhost, 127.0.0.1 or ::1.</p>'
    : test === 'ok'
      ? `<p class="notice ok" role="status">The server answers. Choose a model below, or keep the current one.</p>`
      : test === 'empty'
        ? `<p class="notice error" role="status">The server answers, but it has no models yet. Run <code>ollama pull llama3.2</code> in a terminal, then test again.</p>`
        : test === 'failed'
          ? `<p class="notice error" role="status">${escapeHtml(why || 'Cannot reach the local model server. Is it running?')}</p>`
          : saved === '1' || saved === 'model'
            ? '<p class="notice ok" role="status">Saved. Press Test connection to check the server.</p>'
            : '';

  const modelPicks = models
    .map((name) =>
      actionForm('assistant', { assistantModel: name, pickModel: '1' }, escapeHtml(name), {
        className: 'action',
        current: settings.assistantModel === name,
      }),
    )
    .join(' ');

  const body = `
    <div class="setup-hero">
      ${markMarkup('welcome')}
      <span class="setup-kicker">Assistant setup</span>
      <h1>Set up the local assistant</h1>
      <p>${escapeHtml(brand.name)} can use an AI model that runs on this machine. It can open pages,
      search, read the current page, click links and save bookmarks. Prompts and page text never
      leave this machine.</p>
    </div>

    <section class="card setup-card" id="assistant-server" aria-labelledby="setup-server-head">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">1</span>
        <div>
          <h2 id="setup-server-head">Start a local model server</h2>
          <p>Install <a href="https://ollama.com/download">Ollama</a> from ollama.com. Then open a terminal and pull a model, for example <code>ollama pull llama3.2</code>. Keep Ollama running.</p>
        </div>
      </div>
      <p class="footnote" style="margin-top:0">
        Any server that speaks the Ollama chat API also works. The address must point at this
        machine: localhost, 127.0.0.1 or ::1.
      </p>
    </section>

    <section class="card setup-card" id="assistant-connect" aria-labelledby="setup-connect-head">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">2</span>
        <div>
          <h2 id="setup-connect-head">Connect to the server</h2>
          <p>Usually the default address already works. Choose a model, or leave it empty to use the first model the server lists.</p>
        </div>
      </div>
      ${notice}
      <form method="post" action="${escapeHtml(internalUrl('assistant'))}" style="margin-top:12px">
        <span class="setting-label">Server address</span>
        <input class="text-field" id="assistant-endpoint" name="assistantEndpoint" type="url"
          spellcheck="false" autocomplete="off" aria-label="Local model server address" maxlength="200"
          value="${escapeHtml(settings.assistantEndpoint || DEFAULT_ASSISTANT_ENDPOINT)}"
          placeholder="${escapeHtml(DEFAULT_ASSISTANT_ENDPOINT)}" style="width:100%">
        <span class="setting-label" style="margin-top:12px">Model</span>
        <input class="text-field" id="assistant-model" name="assistantModel" type="text"
          spellcheck="false" autocomplete="off" aria-label="Assistant model" maxlength="120"
          value="${escapeHtml(settings.assistantModel)}"
          placeholder="llama3.2" style="width:100%">
        <div style="display:flex; gap:8px; margin-top:12px; flex-wrap:wrap">
          <button class="action" id="assistant-save" type="submit" name="assistantSave" value="1">Save</button>
          <button class="action deny" id="assistant-test" type="submit" name="assistantTest" value="1">Test connection</button>
        </div>
      </form>
      ${models.length > 0 ? `<div class="model-picks" style="display:flex; gap:8px; flex-wrap:wrap; margin-top:12px"><span class="setting-label" style="width:100%">Models on this server</span>${modelPicks}</div>` : ''}
      <p class="footnote" style="margin-top:10px">
        Current model: ${settings.assistantModel ? `<strong>${escapeHtml(settings.assistantModel)}</strong>` : 'first model on the server'}.
      </p>
    </section>

    <section class="card setup-card" id="assistant-use" aria-labelledby="setup-use-head">
      <div class="setup-head">
        <span class="setup-num" aria-hidden="true">3</span>
        <div>
          <h2 id="setup-use-head">Use the assistant</h2>
          <p>Click the sparkle button in the toolbar and type a task. For example: “open example.com”, “search for the weather”, “read this page” or “bookmark this page”.</p>
        </div>
      </div>
    </section>

    <div class="setup-finish">
      <a class="setup-start" href="${escapeHtml(internalUrl('newtab'))}">Start browsing <span aria-hidden="true">→</span></a>
      <a class="action" href="${escapeHtml(internalUrl('settings'))}">Open all settings</a>
    </div>`;

  return layout({
    title: 'Set up the assistant',
    body,
    section: 'assistant',
    accent,
    nonce,
  });
}

function bookmarksPage({ store, params, nonce, accent, favicons }) {
  const query = params.get('q') ?? '';
  const requested = params.get('folder') ?? '';
  const folders = store.listFolders();
  const all = store.listBookmarks('');
  const bookmarks = store.listBookmarks(query);
  const total = all.length;
  const counts = new Map();
  for (const bookmark of all) {
    const key = bookmark.folderId ?? '';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  // `none` is the ungrouped list; any other value has to name a folder that is
  // still in the profile, so a stale link opens the whole list rather than a
  // page that looks empty for no reason.
  const selected = requested === 'none' || folders.some((f) => f.id === requested) ? requested : '';
  const current = folders.find((folder) => folder.id === selected) ?? null;

  // An import reports what it did, in the same words the file's owner would use:
  // how many pages arrived, and how many were already kept.
  const imported = params.get('imported');
  const skipped = Number(params.get('skipped')) || 0;
  const notice =
    params.get('error') === '1'
      ? '<p class="notice error">That file could not be read as a bookmarks export.</p>'
      : imported !== null
        ? `<p class="notice ok">Imported ${escapeHtml(imported)} bookmark${
            imported === '1' ? '' : 's'
          }${skipped > 0 ? `, skipped ${escapeHtml(String(skipped))} already kept` : ''}.</p>`
        : params.get('folderError') === '1'
          ? `<p class="notice error">That folder could not be created: it needs a name, and the profile keeps at most ${MAX_FOLDERS}.</p>`
          : params.get('exported') !== null
            ? `<p class="notice ok">Exported ${escapeHtml(params.get('exported'))} bookmark${
                params.get('exported') === '1' ? '' : 's'
              }.</p>`
            : params.get('exportError') === '1'
              ? '<p class="notice error">That file could not be written. Pick another place and try again.</p>'
              : '';

  /** One chip per list the reader can show: all, ungrouped, then each folder. */
  const chipFor = (label, value, count) =>
    `<a href="${escapeHtml(
      internalUrl('bookmarks', {
        ...(query ? { q: query } : {}),
        ...(value ? { folder: value } : {}),
      }),
    )}"${selected === value ? ' aria-current="true"' : ''}>${escapeHtml(label)} <span>${count}</span></a>`;

  const chips = [
    chipFor('All', '', total),
    ...(counts.get('') || selected === 'none'
      ? [chipFor('No folder', 'none', counts.get('') ?? 0)]
      : []),
    ...folders.map((folder) => chipFor(folder.name, folder.id, counts.get(folder.id) ?? 0)),
  ].join('');

  const rowFor = (bookmark) => {
    const host = hostFromUrl(bookmark.url);
    const title = bookmark.title || host;
    const searchable = `${bookmark.title ?? ''} ${host} ${bookmark.url}`.toLowerCase();
    const icon = favicons ? favicons.getForUrl(bookmark.url) : '';
    const options = [
      `<option value=""${bookmark.folderId ? '' : ' selected'}>No folder</option>`,
      ...folders.map(
        (folder) =>
          `<option value="${escapeHtml(folder.id)}"${
            folder.id === bookmark.folderId ? ' selected' : ''
          }>${escapeHtml(folder.name)}</option>`,
      ),
    ].join('');
    return `<li class="row bookmark-row" data-search="${escapeHtml(searchable)}">
        ${
          icon
            ? `<img class="row-icon" src="${escapeHtml(icon)}" alt="">`
            : '<span class="row-icon placeholder" aria-hidden="true"></span>'
        }
        <div class="bookmark-main">
          <a class="title" href="${escapeHtml(bookmark.url)}">${escapeHtml(title)}</a>
          <span class="bookmark-host">${escapeHtml(host)}</span>
        </div>
        <details class="row-menu">
          <summary aria-label="Edit ${escapeHtml(title)}">Edit</summary>
          <div class="row-menu-panel">
            <form class="act move" method="post" action="${escapeHtml(internalUrl('bookmarks'))}">
              <input type="hidden" name="move" value="${escapeHtml(bookmark.id)}">
              <input type="hidden" name="q" value="${escapeHtml(query)}">
              <input type="hidden" name="keep" value="${escapeHtml(selected)}">
              <label>Folder
                <select name="folder" aria-label="Folder for ${escapeHtml(title)}" data-autosubmit>${options}</select>
              </label>
            </form>
            ${actionForm('bookmarks', { remove: bookmark.id, q: query, keep: selected }, 'Remove', {
              className: 'action deny',
            })}
          </div>
        </details>
      </li>`;
  };

  const sectionFor = (heading, list, folder) => {
    const manage = folder
      ? `<details class="folder-menu">
          <summary aria-label="Manage folder ${escapeHtml(heading)}">Manage</summary>
          <div class="folder-menu-panel">
            <form class="act rename" method="post" action="${escapeHtml(internalUrl('bookmarks'))}">
              <input type="hidden" name="renameFolder" value="${escapeHtml(folder.id)}">
              <input name="name" type="text" value="${escapeHtml(
                folder.name,
              )}" maxlength="${FOLDER_NAME_LIMIT}" aria-label="Rename folder ${escapeHtml(
                folder.name,
              )}" spellcheck="false" required>
              <button type="submit">Rename</button>
            </form>
            <form class="act" method="post" action="${escapeHtml(internalUrl('bookmarks'))}">
              <input type="hidden" name="removeFolder" value="${escapeHtml(folder.id)}">
              <button type="submit" class="folder-remove">Delete folder</button>
            </form>
            <p class="pick-hint">Deleting a folder keeps the pages in it.</p>
          </div>
        </details>`
      : '';
    return `<section class="group bookmark-group" data-group>
      <div class="group-head">
        <h2>${escapeHtml(heading)}<span class="count">${list.length}</span></h2>
        ${manage}
      </div>
      ${list.length ? `<ul>${list.map(rowFor).join('')}</ul>` : ''}
    </section>`;
  };

  const inSelected = (bookmark) =>
    selected === ''
      ? true
      : selected === 'none'
        ? !bookmark.folderId
        : bookmark.folderId === selected;
  const shown = bookmarks.filter(inSelected);

  // All: the folders in the order they were made, then the pages that belong to
  // none. A folder that holds nothing is left to its chip, which is where its
  // rename and delete controls are.
  const sections = [];
  if (selected === '') {
    for (const folder of folders) {
      const list = shown.filter((bookmark) => bookmark.folderId === folder.id);
      if (list.length) sections.push(sectionFor(folder.name, list, folder));
    }
    const loose = shown.filter((bookmark) => !bookmark.folderId);
    if (loose.length) sections.push(sectionFor('No folder', loose, null));
  } else if (current) {
    sections.push(
      sectionFor(
        current.name,
        shown.filter((bookmark) => bookmark.folderId === current.id),
        current,
      ),
    );
  } else {
    sections.push(sectionFor('No folder', shown, null));
  }

  const folderWord = `folder${folders.length === 1 ? '' : 's'}`;
  const emptyCopy =
    total === 0
      ? 'No bookmarks yet. Press <kbd>Ctrl</kbd>+<kbd>D</kbd> on a page to save it.'
      : query
        ? 'No bookmarks match this filter.'
        : selected === 'none'
          ? 'No bookmarks without a folder.'
          : selected
            ? 'Nothing in this folder yet. Use Edit on a bookmark to move it here.'
            : 'No bookmarks to show.';
  const body = `
    <div class="bookmarks-head">
      <div>
        <h1>Bookmarks</h1>
        <p class="sub">${total} saved on this machine${
          folders.length ? `, in ${folders.length} ${folderWord}` : ''
        }. Nothing leaves this device.</p>
      </div>
      <div class="bookmark-actions">
        ${actionForm('bookmarks', { import: '1' }, 'Import bookmarks…')}
        <details class="bookmark-tools">
          <summary class="action">Organize</summary>
          <div class="bookmark-tools-panel">
            <form class="act new-folder" method="post" action="${escapeHtml(internalUrl('bookmarks'))}">
              <input name="newFolder" type="text" maxlength="${FOLDER_NAME_LIMIT}" placeholder="New folder" aria-label="New folder name" spellcheck="false" required>
              <button type="submit" class="action">Create folder</button>
            </form>
            <div class="tool-row">
              ${actionForm('bookmarks', { export: '1' }, 'Export bookmarks…')}
            </div>
            <p class="pick-hint">Import reads a <code>bookmarks.html</code> file from Chrome, Firefox, Edge or Safari; imported pages arrive in No folder. Export writes the same file.</p>
          </div>
        </details>
      </div>
    </div>
    ${notice}
    ${
      total > 0
        ? `<div class="bookmark-bar">
            <div class="folder-chips">${chips}</div>
            <form class="search" method="get" action="${escapeHtml(internalUrl('bookmarks'))}">
              ${selected ? `<input type="hidden" name="folder" value="${escapeHtml(selected)}">` : ''}
              <input id="q" name="q" type="search" placeholder="Filter bookmarks" value="${escapeHtml(query)}" aria-label="Filter bookmarks">
            </form>
          </div>`
        : ''
    }
    ${sections.join('')}
    <p class="empty bookmark-empty" id="empty"${shown.length > 0 ? ' hidden' : ''}>${emptyCopy}</p>
    ${
      total > 0
        ? `<p class="footnote"><span id="shown">${shown.length}</span> shown. Press <kbd>Ctrl</kbd>+<kbd>D</kbd> to save the page you are on.</p>`
        : ''
    }`;

  return layout({
    title: `${brand.name} — Bookmarks`,
    body,
    section: 'bookmarks',
    nonce,
    script: FILTER_SCRIPT,
    accent,
    mainClass: 'bookmarks-main',
  });
}

function historyPage({ store, params, nonce, accent, recentlyClosed = [] }) {
  const query = params.get('q') ?? '';
  const exported = params.get('exported');
  const notice =
    exported !== null
      ? `<p class="notice ok">Exported ${escapeHtml(exported)} entr${
          exported === '1' ? 'y' : 'ies'
        } as CSV.</p>`
      : params.get('exportError') === '1'
        ? '<p class="notice error">That file could not be written. Pick another place and try again.</p>'
        : '';
  const entries = store.searchHistory(query, 500);
  const total = store.searchHistory('', 100000).length;

  const rows = entries
    .map((entry) => {
      const host = hostFromUrl(entry.url);
      const searchable = `${entry.title ?? ''} ${host} ${entry.url}`.toLowerCase();
      return `<li class="row" data-search="${escapeHtml(searchable)}">
        <a class="title" href="${escapeHtml(entry.url)}">${escapeHtml(entry.title || host)}</a>
        <span class="when">${escapeHtml(formatTime(entry.visitedAt))}</span>
        <span class="host">${escapeHtml(host)}</span>
        ${actionForm('history', { remove: entry.url, q: query }, '&times;', {
          className: 'remove',
          title: 'Forget this page',
          ariaLabel: 'Forget this page',
        })}
      </li>`;
    })
    .join('');

  // Closed tabs are not history: they are the tabs that were just here, with a
  // way back that does not need the keyboard shortcut.
  const closedRows = recentlyClosed
    .map((entry) => {
      const host = hostFromUrl(entry.url);
      return `<li class="row">
        <a class="title" href="${escapeHtml(entry.url)}">${escapeHtml(
          entry.title || host || entry.url,
        )}</a>
        <span class="when">${escapeHtml(formatTime(entry.at))}</span>
        <span class="host">${escapeHtml(host || 'Flint page')}</span>
        ${actionForm('history', { reopen: entry.id }, 'Reopen')}
      </li>`;
    })
    .join('');

  const body = `
    <h1>History</h1>
    <p class="sub">${total} entries on this machine. Private windows are never recorded.</p>
    ${notice}
    ${
      closedRows
        ? `<h2>Recently closed</h2><ul class="closed">${closedRows}</ul>`
        : ''
    }
    <form class="search" method="get" action="${escapeHtml(internalUrl('history'))}">
      <input id="q" name="q" type="search" placeholder="Search history" value="${escapeHtml(query)}" aria-label="Search history">
    </form>
    ${
      rows
        ? `<ul id="history">${rows}</ul>`
        : `<p class="empty" id="empty">Nothing here${query ? ' for that search' : ' yet'}.</p>`
    }
    <p class="footnote">
      <span id="shown">${entries.length}</span> shown.
      ${actionForm('history', { export: '1' }, 'Export history (CSV)')}
      ${actionForm('history', { clear: '1' }, 'Clear all history', { className: 'action deny' })}
    </p>`;

  return layout({
    title: `${brand.name} — History`,
    body,
    section: 'history',
    nonce,
    script: FILTER_SCRIPT,
    accent,
  });
}

function sitePage({ store, params, siteContext, accent }) {
  const host = (params.get('site') ?? '').toLowerCase();

  if (!host) {
    const body = `<h1>Site settings</h1><p class="sub">Open a page, then use the shield in the address bar to manage that site.</p>`;
    return layout({ title: `${brand.name} — Site settings`, body, section: 'site', accent });
  }

  const site = store.site(host);
  const context = siteContext(host) ?? { blockedHosts: [] };

  const permissionRow = (name, label) => {
    const granted = site.permissions[name] === 'allow';
    return `<div class="kv">
      <span class="name">${escapeHtml(label)}</span>
      <span class="note">${granted ? 'allowed for this site' : 'blocked'}</span>
      ${actionForm(
        'site',
        { site: host, permission: name, state: granted ? 'deny' : 'allow' },
        granted ? 'Block' : 'Allow',
        { className: granted ? 'action deny' : 'action' },
      )}
    </div>`;
  };

  const blockedRows = context.blockedHosts.length
    ? context.blockedHosts
        .map(
          (entry) => `<div class="kv">
            <span class="name">${escapeHtml(entry.host)}</span>
            <span class="note">${entry.count} blocked</span>
            ${
              site.allowHosts.includes(entry.host)
                ? actionForm('site', { site: host, deny: entry.host }, 'Allow again', {
                    className: 'action deny',
                  })
                : actionForm('site', { site: host, allow: entry.host }, 'Allow')
            }
          </div>`,
        )
        .join('')
    : `<p class="empty">Nothing blocked on this page right now. Reload it and the counter will fill in.</p>`;

  const allowedRows = site.allowHosts.length
    ? site.allowHosts
        .map(
          (blockedHost) => `<div class="kv">
            <span class="name">${escapeHtml(blockedHost)}</span>
            <span class="note"><span class="pill">allowed</span></span>
            ${actionForm('site', { site: host, deny: blockedHost }, 'Block again', {
              className: 'action deny',
            })}
          </div>`,
        )
        .join('')
    : '';

  const body = `
    <h1>${escapeHtml(host)}</h1>
    <p class="sub">Exceptions apply to this exact host only. Everything else stays blocked.</p>
    <div class="card">
      <h2>Ad and tracker blocking</h2>
      <div class="kv">
        <span class="name">Block ads and trackers<br><span class="note">${
          site.blocking ? 'On for this site' : 'Paused on this site only'
        }</span></span>
        ${actionForm(
          'site',
          { site: host, blocking: site.blocking ? 'off' : 'on' },
          site.blocking ? 'On' : 'Off',
          {
            className: site.blocking ? 'action' : 'action deny',
            pressed: site.blocking,
          },
        )}
      </div>
      <p class="footnote" style="margin-top:10px">
        Malware and phishing hosts are still blocked while this is off.
      </p>
    </div>
    <div class="card">
      <h2>Permissions</h2>
      ${permissionRow('media', 'Camera and microphone')}
      ${permissionRow('notifications', 'Notifications')}
      ${permissionRow('midi', 'MIDI devices')}
    </div>
    <div class="card">
      <h2>Blocked requests on this page</h2>
      ${blockedRows}
    </div>
    ${allowedRows ? `<div class="card"><h2>Requests you allowed here</h2>${allowedRows}</div>` : ''}
    <p class="footnote">
      Screen capture, clipboard reads, USB/HID/serial and external launches cannot be enabled — by design.
      Location is refused outright: the engine's only provider would send the request to Google.
      <a class="action" href="${escapeHtml(internalUrl('sites'))}">All site exceptions</a>
    </p>`;

  return layout({ title: `${brand.name} — ${host}`, body, section: 'site', accent });
}

/**
 * Everything the user has granted, in one list, revocable one item at a time or
 * wholesale. This is the page that makes the per-site model auditable: without
 * it, an exception granted months ago is only discoverable by visiting the site.
 */
function sitesPage({ store, accent }) {
  const sites = store.listSites();

  // `geolocation` is no longer grantable, but an older build could have stored
  // an allow. The review page must still show it so it can be revoked.
  const permissionLabel = (name) =>
    ({
      media: 'Camera & microphone',
      geolocation: 'Location',
      notifications: 'Notifications',
      midi: 'MIDI',
    })[name] ?? name;

  const cards = sites
    .map((site) => {
      const chips = [
        ...site.permissions.map((permission) =>
          actionForm(
            'sites',
            { site: site.host, permission },
            `${escapeHtml(permissionLabel(permission))}<span class="x" aria-hidden="true">×</span>`,
            {
              className: 'chip',
              ariaLabel: `Revoke ${permissionLabel(permission)} for ${site.host}`,
            },
          ),
        ),
        ...site.allowHosts.map((allowed) =>
          actionForm(
            'sites',
            { site: site.host, revoke: allowed },
            `Allows ${escapeHtml(allowed)}<span class="x" aria-hidden="true">×</span>`,
            { className: 'chip', ariaLabel: `Block ${allowed} again on ${site.host}` },
          ),
        ),
        site.zoom !== 1
          ? `<span class="chip static">Zoom ${escapeHtml(formatZoom(site.zoom))}</span>`
          : '',
        // Clicking it turns blocking back on for that one site, the same way a
        // permission chip is revoked by clicking it.
        !site.blocking
          ? actionForm(
              'sites',
              { site: site.host, blocking: 'on' },
              `Ad blocking off<span class="x" aria-hidden="true">×</span>`,
              {
                className: 'chip',
                ariaLabel: `Turn ad blocking back on for ${site.host}`,
              },
            )
          : '',
      ]
        .filter(Boolean)
        .join('');

      return `<div class="card">
        <div class="site-head">
          <span class="site-host">${escapeHtml(site.host)}</span>
          ${actionForm('sites', { clear: site.host }, 'Revoke all', {
            className: 'action deny',
            ariaLabel: `Revoke every exception for ${site.host}`,
          })}
        </div>
        <div class="chips">${chips}</div>
      </div>`;
    })
    .join('');

  const body = `
    <h1>Site exceptions</h1>
    <p class="sub">${
      sites.length
        ? `${sites.length} site${sites.length === 1 ? '' : 's'} with something granted. Click an item to revoke it.`
        : 'Nothing granted yet. Permissions stay blocked until you allow one for a specific site.'
    }</p>
    ${cards || '<p class="empty">Open the shield in the address bar to allow a permission or a blocked host.</p>'}
    ${
      sites.length
        ? `<p class="footnote">Zoom is remembered per site, so it shows up here too.
            ${actionForm('sites', { clear: 'all' }, 'Revoke everything', {
              className: 'action deny',
            })}</p>`
        : ''
    }`;

  return layout({ title: `${brand.name} — Sites`, body, section: 'sites', accent });
}

/**
 * Add-ons.
 *
 * Installed packages are Firefox WebExtensions, unpacked into the profile and
 * run by Chromium's extension loader. The list is the audit view: what each
 * add-on asked to be allowed to do, what had to be rewritten to make it load,
 * and a switch to stop it running without deleting it.
 */
function addonsPage({ addons, params, accent, blocking = true }) {
  const builtInCard = `
    <div class="card builtin${blocking ? '' : ' off'}">
      <div class="addon-head">
        <span class="addon-name">${escapeHtml(brand.name)} Shield</span>
        <span class="addon-version">built in</span>
        <span class="addon-source">${blocking ? 'On' : 'Off'}</span>
      </div>
      <p class="addon-desc">
        Ads and trackers are stopped before their requests leave the browser. The malware and
        phishing lists stay on even when this is off.
      </p>
      <div class="addon-actions">
        <a class="action" href="${escapeHtml(internalUrl('settings'))}">Settings</a>
        <a class="action" href="${escapeHtml(internalUrl('sites'))}">Site exceptions</a>
      </div>
    </div>`;

  if (!addons) {
    // Private windows: Chromium will not load an extension into a throwaway
    // session, so say that plainly instead of failing like an error.
    const body = `
      <h1>Add-ons</h1>
      <p class="sub">Add-ons are switched off in private windows. The built-in shield still runs here.</p>
      ${builtInCard}
      <div class="card">
        <h2>Why</h2>
        <p class="about">
          A private window gets a throwaway session that is thrown away when it closes, and an
          extension cannot be loaded into one. Nothing installed in this browser runs here, so
          nothing you do on a private page is seen by an add-on.
        </p>
      </div>
      <p class="footnote">Open a normal window to install, disable or remove add-ons.</p>`;
    return layout({ title: `${brand.name} — Add-ons`, body, section: 'addons', accent });
  }

  const list = addons.list();
  const installed = params.get('installed');
  const error = params.get('error');

  const cards = list
    .map((addon) => {
      const permissions = addon.permissions.length
        ? `<div class="perms" aria-label="Permissions this add-on asked for">${addon.permissions
            .map((permission) => `<span class="perm">${escapeHtml(permission)}</span>`)
            .join('')}</div>`
        : '<div class="perms"><span class="perm">no special permissions</span></div>';

      const notes = [...(addon.error ? [`the engine refused it: ${addon.error}`] : []), ...addon.warnings];
      const warnings = notes.length
        ? `<ul class="warnings">${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>`
        : '';

      const toggle = addon.enabled
        ? actionForm('addons', { disable: addon.id }, 'Disable', { className: 'action deny' })
        : actionForm('addons', { enable: addon.id }, 'Enable');

      return `<div class="card${addon.enabled ? '' : ' off'}">
        <div class="addon-head">
          <span class="addon-name">${escapeHtml(addon.name)}</span>
          <span class="addon-version">${escapeHtml(addon.version)}</span>
          <span class="addon-source">${escapeHtml(
            `${addon.source === 'file' ? 'from a file' : addon.source}${
              addon.signature === 'signed' ? ' · signed' : ''
            }`,
          )}</span>
        </div>
        ${addon.description ? `<p class="addon-desc">${escapeHtml(addon.description)}</p>` : ''}
        ${permissions}
        ${warnings}
        <div class="addon-actions">
          ${toggle}
          ${actionForm('addons', { remove: addon.id }, 'Remove', {
            className: 'action deny',
            ariaLabel: `Remove ${addon.name}`,
          })}
        </div>
      </div>`;
    })
    .join('');

  const body = `
    <h1>Add-ons</h1>
    <p class="sub">${list.length
      ? `${list.length} installed in this profile.`
      : 'Nothing installed yet.'} Firefox add-ons run inside Flint; they are disabled in private windows.</p>

    ${installed ? `<div class="notice ok" role="status">Added ${escapeHtml(installed)}.</div>` : ''}
    ${error ? `<div class="notice error" role="alert">Not installed: ${escapeHtml(error)}</div>` : ''}

    ${builtInCard}

    <p class="pick">
      <a class="action" href="https://addons.mozilla.org/firefox/" target="_blank" rel="noreferrer">Browse addons.mozilla.org</a>
      <span class="pick-hint">find an add-on and click “Add to Firefox” — Flint installs it</span>
    </p>

    <form class="search" method="post" action="${escapeHtml(internalUrl('addons'))}">
      <input name="install" type="text" spellcheck="false" autocomplete="off"
        placeholder="Paste an add-on page or .xpi URL from addons.mozilla.org"
        aria-label="Add-on page or package URL">
      <button class="action" type="submit">Install</button>
    </form>

    <p class="pick">
      ${actionForm('addons', { pick: '1' }, 'Install from file…')}
      <span class="pick-hint">choose a <code>.xpi</code> already on this machine</span>
    </p>

    ${cards || '<p class="empty">Paste an add-on page above, or press install on addons.mozilla.org.</p>'}

    <p class="footnote">
      Packages come from <code>addons.mozilla.org</code>, or from a file you choose on this machine.
      An add-on page URL works as well as the <code>.xpi</code> download link. Nothing is fetched
      from anywhere else.
      They run on Chromium, which implements a smaller extension API than Firefox: add-ons built on
      content scripts, storage and messaging work, Firefox-only APIs do not. Anything removed to
      make a package load is listed above.<br>
      A signed package's manifest, file digests and Mozilla signer are checked before install; a
      package whose signer is not trusted is refused. An unsigned one is labelled above. An add-on
      can read and change the pages you visit. Install only what you trust.
    </p>`;

  return layout({ title: `${brand.name} — Add-ons`, body, section: 'addons', accent });
}

const DENSITY_LABELS = {
  comfortable: { label: 'Comfortable', hint: 'Tab strip and toolbar at full height' },
  compact: { label: 'Compact', hint: 'Shorter chrome, more page' },
};

/** Fonts a desktop usually has; the field itself takes any installed family. */
const FONT_SUGGESTIONS = [
  'Georgia',
  'Verdana',
  'Tahoma',
  'Trebuchet MS',
  'Times New Roman',
  'Courier New',
  'Inter',
  'Noto Sans',
  'IBM Plex Sans',
  'Source Sans 3',
];

const STARTUP_COPY = {
  restore: { label: 'Continue where you left off', hint: 'Restore the last window’s tabs' },
  newtab: { label: 'Open the new tab page', hint: 'Start with a clean tab' },
  homepage: { label: 'Open my homepage', hint: 'The address below' },
};

const NEW_TAB_BACKGROUND_COPY = {
  plain: 'Plain',
  glow: 'Glow',
  grid: 'Grid',
  ember: 'Ember',
};

const START_PAGE_COPY = {
  minimal: { label: 'Minimal', hint: 'The mark and search field only' },
  custom: { label: 'Custom', hint: 'Choose the sections below' },
};

const NEW_TAB_POSITION_COPY = {
  end: { label: 'At the end of the strip', hint: 'The next tab joins the last one' },
  'after-current': { label: 'After the current tab', hint: 'Keep related tabs together' },
};

const DNS_COPY = {
  secure: { label: 'Encrypted, strict', hint: 'DoH only — refuses to fall back' },
  automatic: { label: 'Encrypted, fallback', hint: 'DoH when available' },
  off: { label: 'System resolver', hint: 'Plaintext DNS' },
};

const HTTPS_COPY = {
  upgrade: { label: 'Upgrade to HTTPS', hint: 'Default' },
  off: { label: 'Only when asked', hint: 'Open http:// as written' },
};

const LIST_COPY = {
  standard: { label: 'Ads and trackers', hint: 'Default' },
  full: { label: 'Ads, trackers, cookies and annoyances', hint: 'Stricter' },
};

/** Idle minutes before a background tab is released, keyed by the stored value. */
const SLEEP_COPY = {
  0: { label: 'Never', hint: 'Every tab keeps its page in memory' },
  5: { label: 'After 5 minutes', hint: 'Aggressive' },
  15: { label: 'After 15 minutes', hint: '' },
  30: { label: 'After 30 minutes', hint: 'Default' },
  60: { label: 'After 1 hour', hint: 'Gentle' },
};

/** What the browsing-data card says after an action, keyed by the action. */
const CLEARED_COPY = {
  storage: 'Cookies and site data cleared.',
  cache: 'Cache cleared.',
  history: 'History cleared.',
  all: 'Cookies, site data, cache and history cleared.',
  failed: 'That could not be cleared completely.',
};

/**
 * What this build is. Every value is read from the running process, so the page
 * answers the questions a bug report starts with without asking the user to
 * find them: the version, the engine under it, the platform and the profile.
 */
function aboutPage({ version, accent }) {
  const row = (name, value, note = '') => `
      <div class="kv">
        <span class="name">${escapeHtml(name)}${
          note ? `<br><span class="note">${escapeHtml(note)}</span>` : ''
        }</span>
        <code>${escapeHtml(value)}</code>
      </div>`;
  const versionRows = [
    ['Version', version || 'unknown'],
    ['Chromium', process.versions.chrome ?? 'unknown', 'The engine that renders every page'],
    ['Electron', process.versions.electron ?? 'unknown', 'The shell and its process model'],
    ['Node', process.versions.node ?? 'unknown'],
  ];
  const updates = !app.isPackaged
    ? 'Off — this is a development build'
    : hasFeed()
      ? 'Automatic, from the configured release feed'
      : 'None — this build has no update feed';
  // A crash writes here before the process exits, so this row is what to ask
  // for when a browser will not stay open.
  const errorLog = logPath(app.getPath('userData'));
  const errorLogExists = fs.existsSync(errorLog);
  const body = `
    <h1>About ${escapeHtml(brand.name)}</h1>
    <p class="sub">${escapeHtml(brand.tagline)}</p>
    <div class="card">
      <h2>Version</h2>
      ${versionRows.map(([name, value, note]) => row(name, value, note)).join('')}
    </div>
    <div class="card">
      <h2>This build</h2>
      ${row('Platform', `${process.platform} ${process.arch}`)}
      ${row('Updates', updates)}
      ${row('Profile', app.getPath('userData'), 'Settings, bookmarks and history live here')}
      ${row(
        'Error log',
        errorLogExists ? errorLog : 'Nothing recorded',
        errorLogExists
          ? 'Written before the browser process exits on an error'
          : 'The browser process has not failed on this profile',
      )}
    </div>
    <p class="footnote">
      Every value on this page was read from the running build on this machine.
      Nothing here is sent anywhere.
    </p>`;
  return layout({ title: `${brand.name} — About`, body, section: 'about', accent });
}

/**
 * Confirmation for removing Flint's data. Nothing is deleted by opening this
 * page: only the POST from its button does it, and the page names every path
 * that will go before that happens.
 */
function uninstallPage({ accent, plan, failed = [] }) {
  const items = [...plan.dataDirs, ...plan.files]
    .map((item) => `<li><code>${escapeHtml(item)}</code></li>`)
    .join('');
  const appNote = plan.ownsAppImage
    ? `The AppImage file and its menu entry are removed too.`
    : plan.leftAppImage
      ? `The AppImage file <code>${escapeHtml(
          plan.appImagePath,
        )}</code> was not installed with the installer, so it is left in place. Delete it yourself if you want it gone.`
      : plan.packageHint
        ? escapeHtml(plan.packageHint)
        : '';
  const body = `
    <h1>Uninstall ${escapeHtml(brand.name)}</h1>
    <p class="sub">This removes ${escapeHtml(
      brand.name,
    )}'s data on this machine and closes ${escapeHtml(brand.name)}. A later install starts from a clean Welcome screen.</p>
    ${
      failed.length
        ? `<p class="notice error" role="status">Some items could not be removed: ${escapeHtml(
            failed.map((entry) => `${entry.path} (${entry.error})`).join(', '),
          )}. Close anything using them and try again.</p>`
        : ''
    }
    <div class="card">
      <h2>What will be removed</h2>
      <ul class="uninstall-paths">${items}</ul>
      <p class="footnote">
        This includes every profile, settings, bookmarks, history, add-ons, cookies
        and cache. Downloads and other files you saved are not touched.
      </p>
      ${appNote ? `<p class="footnote">${appNote}</p>` : ''}
      <div class="data-actions">
        <a class="action" href="${escapeHtml(internalUrl('settings'))}">Cancel</a>
        <form class="act" method="post" action="${escapeHtml(internalUrl('uninstall'))}">
          <input type="hidden" name="confirm" value="uninstall" />
          <button class="action deny" type="submit">Uninstall ${escapeHtml(
            brand.name,
          )} and delete all data</button>
        </form>
      </div>
    </div>`;
  return layout({ title: `${brand.name} — Uninstall`, body, accent });
}

/** Shown for the instant between removing the data and this process exiting. */
function uninstallDonePage({ accent }) {
  const body = `
    <h1>${escapeHtml(brand.name)} is uninstalling</h1>
    <p class="sub">${escapeHtml(
      brand.name,
    )}'s data is removed and ${escapeHtml(brand.name)} is closing now. Downloads stay where they are.</p>`;
  return layout({ title: `${brand.name} — Uninstalling`, body, accent });
}

function settingsPage({
  store,
  accent,
  version,
  nonce,
  params = new URLSearchParams(),
  badTemplate = false,
  cleared = '',
  defaultStatus = null,
  activeLists = '',
  resolvedTheme = null,
}) {
  const settings = store.settings();
  const bookmarks = store.listBookmarks('').length;
  const editingTheme = settings.customThemes.find((theme) => theme.id === params.get('edit'));
  const currentTheme =
    resolvedTheme ||
    resolveTheme(settings.theme, settings.customThemes, false);

  const imported = params.get('imported');
  const skipped = Number(params.get('skipped')) || 0;
  const asked = params.get('default');
  const browserNotice =
    params.get('error') === '1'
      ? '<p class="notice error" role="status">That file could not be read as a bookmarks export.</p>'
      : imported !== null
        ? `<p class="notice ok" role="status">Imported ${escapeHtml(imported)} bookmark${
            imported === '1' ? '' : 's'
          }${skipped > 0 ? `, skipped ${escapeHtml(String(skipped))} already kept` : ''}.</p>`
        : asked === 'ok'
          ? `<p class="notice ok" role="status">${escapeHtml(
              brand.name,
            )} is now your default browser.</p>`
          : asked === 'refused'
            ? '<p class="notice error" role="status">Your system did not take the change — pick Flint as the default browser in its settings.</p>'
            : backupNotice(params);

  // What the platform says, said plainly: a build that cannot change it, a
  // browser that already is it, and the one case with a button.
  const defaultRow = defaultStatus?.isDefault
    ? `<div class="kv">
        <span class="name">Default browser<br><span class="note">Links from other apps open here</span></span>
        <span class="pill">Default</span>
      </div>`
    : defaultStatus?.canSet
      ? `<div class="kv">
          <span class="name">Default browser<br><span class="note">Links from other apps open in your current browser</span></span>
          ${actionForm('settings', { default: '1' }, `Make ${brand.name} the default`)}
        </div>`
      : `<div class="kv">
          <span class="name">Default browser<br><span class="note">Only an installed ${
            escapeHtml(brand.name)
          } can be the default browser</span></span>
        </div>`;

  const choice = (fields, { label, hint }, selected) =>
    actionForm(
      'settings',
      fields,
      `<span class="dot" aria-hidden="true"></span>
      <span class="label">${escapeHtml(label)}</span>
      ${hint ? `<span class="hint">${escapeHtml(hint)}</span>` : ''}`,
      { className: 'choice', current: selected },
    );

  const themeChoices = [
    ...THEMES.map((value) => ({
      id: value,
      label: THEME_PRESETS[value].label,
      hint: THEME_PRESETS[value].hint,
    })),
    ...settings.customThemes.map((theme) => ({
      id: theme.id,
      label: theme.name,
      hint: `Saved theme · ${theme.mode}`,
    })),
  ]
    .map((theme) =>
      choice(
        { theme: theme.id },
        { label: theme.label, hint: theme.hint },
        settings.theme === theme.id,
      ),
    )
    .join('');

  const customThemeRows = settings.customThemes
    .map(
      (theme) => `<div class="custom-theme-row">
        <span class="name">${escapeHtml(theme.name)}<br><span class="note">${escapeHtml(
          theme.mode,
        )} · ${escapeHtml(theme.bg)} background</span></span>
        <a class="action" href="${escapeHtml(
          internalUrl('settings', { edit: theme.id }),
        )}">Edit</a>
        ${actionForm('settings', { themeDelete: theme.id }, 'Delete', {
          className: 'action deny',
        })}
      </div>`,
    )
    .join('');

  const themeSource = editingTheme || {
    name: '',
    mode: currentTheme.mode,
    bg: currentTheme.surfaces['--bg'],
    panel: currentTheme.surfaces['--panel'],
    text: currentTheme.surfaces['--text'],
    muted: currentTheme.surfaces['--muted'],
  };
  const themeEditor = `
    <form class="theme-form" method="post" action="${escapeHtml(internalUrl('settings'))}">
      <input type="hidden" name="themeSave" value="1">
      ${
        editingTheme
          ? `<input type="hidden" name="themeEdit" value="${escapeHtml(editingTheme.id)}">`
          : ''
      }
      <div class="theme-grid">
        <label class="theme-field">Name
          <input class="text-field" name="themeName" type="text" maxlength="24" required
            spellcheck="false" autocomplete="off" value="${escapeHtml(themeSource.name)}"
            placeholder="My theme">
        </label>
        <label class="theme-field">Base
          <select name="themeMode" aria-label="Theme base mode">
            <option value="dark" ${themeSource.mode === 'dark' ? 'selected' : ''}>Dark surfaces</option>
            <option value="light" ${themeSource.mode === 'light' ? 'selected' : ''}>Light surfaces</option>
          </select>
        </label>
        ${['bg', 'panel', 'text', 'muted']
          .map(
            (key) => `<label class="theme-field">${
              { bg: 'Background', panel: 'Panel', text: 'Text', muted: 'Muted text' }[key]
            }
              <span class="colour-input">
                <input type="color" name="theme${key[0].toUpperCase()}${key.slice(1)}" value="${escapeHtml(
                  themeSource[key],
                )}" aria-label="Theme ${key} colour">
                <code>${escapeHtml(themeSource[key])}</code>
              </span>
            </label>`,
          )
          .join('')}
      </div>
      <div class="theme-actions">
        <button class="action" type="submit">${editingTheme ? 'Save changes' : 'Save theme'}</button>
        ${
          editingTheme
            ? `<a class="action deny" href="${escapeHtml(internalUrl('settings'))}">Cancel</a>`
            : '<span class="pick-hint">Starts from the colours currently on screen.</span>'
        }
      </div>
    </form>
    ${customThemeRows}`;

  const swatches = Object.entries(ACCENTS)
    .map(([value, hex]) =>
      actionForm('settings', { accent: value }, `<span style="background:${hex}"></span>`, {
        className: 'swatch',
        title: value,
        ariaLabel: `${value} accent`,
        current: settings.accent === value,
      }),
    )
    .join('');

  // The native colour input has no submit button of its own, so a nonce'd script
  // submits the form it belongs to when the picker closes. What arrives is the
  // same POST every other accent choice sends.
  const customSwatch = `<form class="act" method="post" action="${escapeHtml(
    internalUrl('settings'),
  )}">
    <input type="hidden" name="accent" value="custom">
    <label class="swatch custom" title="Choose any colour" ${
      settings.accent === 'custom' ? 'aria-current="true"' : 'aria-current="false"'
    }>
      <span aria-hidden="true"></span>
      <input type="color" name="hex" id="accent-custom" value="${escapeHtml(
        settings.accentCustom,
      )}" aria-label="Custom accent colour">
    </label>
  </form>`;

  const customEngine = settings.searchEngine === 'custom' && isSearchTemplate(settings.searchTemplate);
  const customLabel = customEngine
    ? hostFromUrl(settings.searchTemplate.replace('%s', '')) || 'Custom'
    : 'Custom search URL';
  const engineChoices = [
    ...Object.entries(SEARCH_ENGINES).map(([value, engine]) =>
      choice(
        { engine: value },
        { label: engine.label, hint: value === 'duckduckgo' ? 'default' : '' },
        settings.searchEngine === value,
      ),
    ),
    choice(
      { engine: 'custom' },
      {
        label: customLabel,
        hint: customEngine ? 'in use' : isSearchTemplate(settings.searchTemplate) ? '' : 'set a URL below',
      },
      customEngine,
    ),
  ].join('');

  const densityChoices = Object.entries(DENSITY_LABELS)
    .map(([value, copy]) => choice({ density: value }, copy, settings.density === value))
    .join('');

  const startupChoices = STARTUP_MODES.map((mode) =>
    choice({ startup: mode }, STARTUP_COPY[mode], settings.startupMode === mode),
  ).join('');

  const newTabPositionChoices = NEW_TAB_POSITIONS.map((value) =>
    choice(
      { tabPosition: value },
      NEW_TAB_POSITION_COPY[value],
      settings.newTabPosition === value,
    ),
  ).join('');

  const startPageChoices = START_PAGE_MODES.map((value) =>
    choice({ startStyle: value }, START_PAGE_COPY[value], settings.newTabMode === value),
  ).join('');

  const backgroundChoices = NEW_TAB_BACKGROUNDS.map((value) =>
    actionForm(
      'settings',
      { background: value },
      `<span class="bg-preview ${value}" aria-hidden="true"></span>
      <span class="bg-name">${escapeHtml(NEW_TAB_BACKGROUND_COPY[value])}</span>`,
      { className: 'bg-choice', current: settings.newTabBackground === value },
    ),
  ).join('');

  const greetingRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Greeting<br><span class="note">Leave blank for a greeting that follows the time of day</span></span>
        <input class="text-field" id="new-tab-greeting" name="greeting" type="text"
          maxlength="40" spellcheck="false" autocomplete="off" aria-label="Start page greeting"
          value="${escapeHtml(settings.newTabGreeting)}"
          placeholder="Good evening">
        <button class="action" id="new-tab-greeting-save" type="submit">Save</button>
      </form>`;

  const homepageRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Homepage<br><span class="note">Used when Flint opens your homepage</span></span>
        <input class="text-field" id="homepage" name="homepage" type="url"
          spellcheck="false" autocomplete="off" aria-label="Homepage address"
          value="${escapeHtml(settings.homepage)}"
          placeholder="https://example.com">
        <button class="action" id="homepage-save" type="submit">Save</button>
      </form>`;

  const fontRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Font family<br><span class="note">One font installed on this computer, used by pages and by ${
          escapeHtml(brand.name)
        }; leave it empty for the system font</span></span>
        <input class="text-field" id="font-family" name="font" type="text" list="font-choices"
          spellcheck="false" autocomplete="off" aria-label="Reading font" maxlength="64"
          value="${escapeHtml(settings.fontFamily)}"
          placeholder="System default">
        <datalist id="font-choices">
          ${FONT_SUGGESTIONS.map(
            (font) => `<option value="${escapeHtml(font)}"></option>`,
          ).join('')}
        </datalist>
        <button class="action" id="font-family-save" type="submit">Save</button>
      </form>
      ${
        settings.fontFamily
          ? `<p class="font-preview">The quick brown fox jumps over the lazy dog · 0123456789</p>`
          : ''
      }
      ${
        settings.fontFamily
          ? `<p class="footnote" style="margin-top:8px">${actionForm(
              'settings',
              { fontDefault: '1' },
              'Use the system font',
              { className: 'action deny' },
            )}</p>`
          : ''
      }`;

  const sleepChoices = SLEEP_MINUTES.map((minutes) =>
    choice({ sleep: String(minutes) }, SLEEP_COPY[minutes], settings.sleepMinutes === minutes),
  ).join('');

  // A text field is a form of its own: Enter submits it, the Save button submits
  // it, and both send the same POST.
  const templateRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Search URL</span>
        <input class="text-field" id="search-template" name="template" type="text"
          spellcheck="false" autocomplete="off" aria-label="Custom search URL"
          value="${escapeHtml(settings.searchTemplate)}"
          placeholder="https://search.example/?q=%s">
        <button class="action" id="search-template-save" type="submit">Save</button>
      </form>`;

  const newsFeedRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">News feed URL<br><span class="note">An HTTPS RSS or Atom feed, read only while the news widget is on</span></span>
        <input class="text-field" id="news-feed" name="newsFeed" type="url"
          spellcheck="false" autocomplete="off" aria-label="News feed address"
          value="${escapeHtml(settings.newsFeed)}"
          placeholder="${escapeHtml(DEFAULT_NEWS_FEED)}">
        <button class="action" id="news-feed-save" type="submit">Save</button>
      </form>
      <div class="feed-picker" aria-label="News feed presets">
        ${NEWS_FEEDS.map((feed) =>
          actionForm(
            'settings',
            { newsFeed: feed.url },
            escapeHtml(feed.label),
            { className: 'action', current: settings.newsFeed === feed.url },
          ),
        ).join('')}
      </div>`;

  const weatherPlaceRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Weather place<br><span class="note">A city or postal code; sent to Open-Meteo only while the weather widget is on</span></span>
        <input class="text-field" id="weather-place" name="weatherPlace" type="text"
          spellcheck="false" autocomplete="off" aria-label="Weather place" maxlength="80"
          value="${escapeHtml(settings.weatherPlace)}"
          placeholder="Berlin">
        <button class="action" id="weather-place-save" type="submit">Save</button>
      </form>`;

  const assistantEndpointRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Local model server<br><span class="note">Only an address on this machine works: localhost, 127.0.0.1 or ::1</span></span>
        <input class="text-field" id="assistant-endpoint" name="assistantEndpoint" type="url"
          spellcheck="false" autocomplete="off" aria-label="Local model server address" maxlength="200"
          value="${escapeHtml(settings.assistantEndpoint)}"
          placeholder="http://127.0.0.1:11434">
        <button class="action" id="assistant-endpoint-save" type="submit">Save</button>
      </form>`;

  const assistantModelRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Model<br><span class="note">For example llama3.2; leave it empty to use the first model the server lists</span></span>
        <input class="text-field" id="assistant-model" name="assistantModel" type="text"
          spellcheck="false" autocomplete="off" aria-label="Assistant model" maxlength="120"
          value="${escapeHtml(settings.assistantModel)}"
          placeholder="llama3.2">
        <button class="action" id="assistant-model-save" type="submit">Save</button>
      </form>`;

  const toggleRow = (label, note, param, shown, labels = {}) => {
    const onLabel = labels.on ?? 'Shown';
    const offLabel = labels.off ?? 'Hidden';
    return `
      <div class="kv">
        <span class="name">${escapeHtml(label)}<br><span class="note">${escapeHtml(
          note,
        )}</span></span>
        ${actionForm(
          'settings',
          { [param]: shown ? 'off' : 'on' },
          shown ? onLabel : offLabel,
          { className: shown ? 'action' : 'action deny', pressed: shown },
        )}
      </div>`;
  };

  const restoreRow = `
      <div class="kv">
        <span class="name">Keep restored tabs awake<br><span class="note">Load every saved tab at startup instead of only the active one</span></span>
        ${actionForm(
          'settings',
          { restore: settings.restoreTabsAwake ? 'off' : 'on' },
          settings.restoreTabsAwake ? 'On' : 'Off',
          {
            className: settings.restoreTabsAwake ? 'action' : 'action deny',
            pressed: settings.restoreTabsAwake,
          },
        )}
      </div>`;

  const blockingRow = `
      <div class="kv">
        <span class="name">Block ads and trackers<br><span class="note">Stop their requests before they load</span></span>
        ${actionForm(
          'settings',
          { ads: settings.adBlocking ? 'off' : 'on' },
          settings.adBlocking ? 'On' : 'Off',
          { className: settings.adBlocking ? 'action' : 'action deny', pressed: settings.adBlocking },
        )}
      </div>`;

  const dnsChoices = DNS_MODES.map((mode) =>
    choice({ dns: mode }, DNS_COPY[mode], settings.dnsMode === mode),
  ).join('');

  const httpsChoices = HTTPS_MODES.map((mode) =>
    choice({ https: mode }, HTTPS_COPY[mode], settings.httpsMode === mode),
  ).join('');

  const listChoices = AD_LISTS.map((mode) =>
    choice({ lists: mode }, LIST_COPY[mode], settings.adBlockingLists === mode),
  ).join('');

  // A remapped binding is stored per command; the row shows the key that is
  // actually live, which after a remap is not the default any more.
  const shortcutSpecs = resolveShortcuts(settings.shortcuts).specs;
  const shortcutModChoices = ['Mod', 'Mod+Shift', 'Mod+Alt', 'Mod+Shift+Alt', 'Alt', 'Shift+Alt'];
  const shortcutNotice =
    params.get('shortcut') === 'saved'
      ? '<p class="notice ok" role="status">Shortcut saved.</p>'
      : params.get('shortcut') === 'reset'
        ? '<p class="notice ok" role="status">Every shortcut is back to its default.</p>'
        : params.get('shortcut') === 'invalid'
          ? `<p class="notice error" role="status">${escapeHtml(
              params.get('why') || 'That shortcut cannot be used.',
            )}</p>`
          : '';
  const shortcutRows = SHORTCUT_COMMANDS.map((command) => {
    const spec = shortcutSpecs.get(command.id) || command.default;
    const parsed = parseShortcut(spec) || parseShortcut(command.default);
    const mods = [parsed.mod && 'Mod', parsed.shift && 'Shift', parsed.alt && 'Alt']
      .filter(Boolean)
      .join('+');
    const modOptions = shortcutModChoices
      .map(
        (choice) =>
          `<option value="${choice}"${choice === mods ? ' selected' : ''}>${choice.replace(
            'Mod',
            'Ctrl',
          )}</option>`,
      )
      .join('');
    const keyOptions = KEY_CHOICES.map(
      (key) =>
        `<option value="${escapeHtml(key)}"${
          key === parsed.key ? ' selected' : ''
        }>${escapeHtml(displayKey(key))}</option>`,
    ).join('');
    // The command travels in a hidden field, not on the button: pressing Enter
    // submits the form without a submitter, and the row it belongs to must not
    // be lost then.
    return `<form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
      <input type="hidden" name="shortcutCommand" value="${escapeHtml(command.id)}">
      <span class="name">${escapeHtml(command.label)}<br><span class="note">${escapeHtml(
        shortcutParts(spec).join('+'),
      )}</span></span>
      <select name="shortcutMods" aria-label="Modifiers for ${escapeHtml(command.label)}">${modOptions}</select>
      <select name="shortcutKey" aria-label="Key for ${escapeHtml(command.label)}">${keyOptions}</select>
      <button class="action" type="submit">Set</button>
    </form>`;
  }).join('');
  const shortcutCard = `
    <div class="card" id="keyboard">
      <h2>Keyboard</h2>
      <p class="footnote" style="margin-top:0">
        Pick a modifier and a key, then Set. A command keeps one binding: the default
        listed under its name applies until you change it. Escape, F5, F6, F11, F12
        and Ctrl with 1–9 stay fixed so a page can never take them.
      </p>
      ${shortcutNotice}
      ${shortcutRows}
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <input type="hidden" name="shortcutReset" value="1">
        <span class="name">Reset every shortcut<br><span class="note">Back to the defaults above</span></span>
        <button class="action deny" type="submit">Reset all</button>
      </form>
    </div>`;

  const activeProfile = currentProfile();
  const profileList = listProfiles();
  const profileNotice =
    params.get('profile') === 'renamed'
      ? '<p class="notice ok" role="status">Profile renamed.</p>'
      : params.get('profile') === 'duplicate'
        ? '<p class="notice error" role="status">That name is already used by another profile.</p>'
        : params.get('profile') === 'empty'
          ? '<p class="notice error" role="status">A profile needs a name.</p>'
          : params.get('profile')
            ? '<p class="notice error" role="status">That profile could not be changed.</p>'
            : '';
  const profileRows = profileList
    .map(
      (entry) => `<div class="kv">
        <span class="name">${escapeHtml(entry.name)}<br><span class="note">${
          entry.current ? 'This window' : 'Its own settings, history and sign-ins'
        }</span></span>
        ${
          entry.current
            ? '<span class="pill">Current</span>'
            : actionForm('settings', { profileSwitch: entry.id }, 'Switch')
        }
      </div>`,
    )
    .join('');
  const profileCard = `
    <div class="card" id="profiles">
      <h2>Profiles</h2>
      <p class="footnote" style="margin-top:0">
        Each profile has its own settings, bookmarks, history, cookies and sign-ins.
        Switching opens the browser again in the chosen profile; windows in the other
        profile are left alone.
      </p>
      ${profileNotice}
      ${profileRows}
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">New profile<br><span class="note">For work, home, or anyone else</span></span>
        <input class="text-field" name="newProfile" type="text" maxlength="${NAME_LIMIT}"
          spellcheck="false" autocomplete="off" aria-label="New profile name"
          placeholder="Work" required>
        <button class="action" type="submit">Create and switch</button>
      </form>
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Name this profile<br><span class="note">Currently ${escapeHtml(
          activeProfile.name,
        )}</span></span>
        <input class="text-field" name="renameProfile" type="text" maxlength="${NAME_LIMIT}"
          spellcheck="false" autocomplete="off" aria-label="Profile name"
          value="${escapeHtml(activeProfile.name)}" required>
        <button class="action" type="submit">Save name</button>
      </form>
    </div>`;

  const body = `
    <h1>Settings</h1>
    <p class="sub">Kept on this machine, in one file. Nothing is synced.</p>

    ${
      params.get('bad') === 'homepage'
        ? '<p class="notice error" role="status">Homepage must be a full http:// or https:// address.</p>'
        : params.get('bad') === 'theme'
          ? '<p class="notice error" role="status">That theme needs a name and four valid colours.</p>'
          : params.get('bad') === 'news'
            ? '<p class="notice error" role="status">The news feed must be an HTTPS address.</p>'
            : params.get('bad') === 'assistant'
              ? '<p class="notice error" role="status">The assistant server must be a local http:// or https:// address (localhost, 127.0.0.1 or ::1).</p>'
              : ''
    }

    ${profileCard}

    <div class="card">
      <h2>Startup</h2>
      <div class="choices">${startupChoices}</div>
      <div style="margin-top:14px">${homepageRow}</div>
      <p class="footnote" style="margin-top:10px">
        A homepage is only opened when startup is set to open it. A private window always starts on a new tab.
      </p>
    </div>

    <div class="card">
      <h2>Appearance</h2>
      <p class="footnote" style="margin-top:0">
        A theme sets the page surfaces. The accent is chosen separately and works with every theme.
      </p>
      <div class="choices">${themeChoices}</div>
      <div class="accent-row">
        <span class="caption">Accent</span>
        <div class="swatches" role="group" aria-label="Accent colour">${swatches}${customSwatch}</div>
        <span class="accent-hex">${escapeHtml(
          settings.accent === 'custom' ? settings.accentCustom : '',
        )}</span>
      </div>
      <span class="setting-label">Theme studio</span>
      ${themeEditor}
      <span class="setting-label">Reading font</span>
      ${fontRow}
    </div>

    <div class="card">
      <h2>Chrome</h2>
      <div class="choices">${densityChoices}</div>
      <p class="footnote" style="margin-top:14px">
        Compact shortens the tab strip and toolbar, leaving more of the window for the page.
      </p>
    </div>

    <div class="card">
      <h2>Toolbar</h2>
      ${toggleRow(
        'Add-ons button',
        'Show the add-ons shortcut in the toolbar',
        'toolbarAddons',
        settings.showAddonsButton,
      )}
      ${toggleRow(
        'Settings button',
        'Show the settings shortcut in the toolbar',
        'toolbarSettings',
        settings.showSettingsButton,
      )}
      ${toggleRow(
        'Downloads button',
        'Show it whenever the download list has an entry',
        'toolbarDownloads',
        settings.showDownloadsButton,
      )}
      ${toggleRow(
        'Recently closed button',
        'Show it whenever there is a tab to reopen',
        'toolbarClosed',
        settings.showClosedButton,
      )}
      ${toggleRow(
        'Home button',
        'Open your homepage, or a new tab when none is set',
        'toolbarHome',
        settings.showHomeButton,
      )}
      ${toggleRow(
        'Bookmarks button',
        'Open the bookmarks page from the toolbar',
        'toolbarBookmarks',
        settings.showBookmarksButton,
      )}
      ${toggleRow(
        'Bookmarks bar',
        'Show a row of bookmarks under the toolbar',
        'bookmarksBar',
        settings.showBookmarksBar,
      )}
      ${toggleRow(
        'History button',
        'Open the history page from the toolbar',
        'toolbarHistory',
        settings.showHistoryButton,
      )}
      ${toggleRow(
        'Reduce motion',
        'Turn off tab, panel and toolbar animation',
        'motion',
        settings.reduceMotion,
        { on: 'Reduced', off: 'Full' },
      )}
      <p class="footnote" style="margin-top:12px">
        Hidden buttons remain available in the menu.
      </p>
    </div>

    ${shortcutCard}

    <div class="card">
      <h2>Memory</h2>
      <div class="choices">${sleepChoices}</div>
      <div style="margin-top:14px">${restoreRow}</div>
      <p class="footnote" style="margin-top:14px">
        A sleeping tab gives its memory back and reloads when you click it, with its
        scroll position, form values and back/forward history kept. The tab you are
        on and tabs playing sound are never released; when the system runs low on
        memory, the longest-idle tabs go first whatever this setting says.
        Restoring every tab awake uses more memory but makes switching immediate.
      </p>
    </div>

    <div class="card">
      <h2>Search</h2>
      <div class="choices">${engineChoices}</div>
      <div style="margin-top:14px">${templateRow}</div>
      <p class="footnote" style="margin-top:10px">
        ${
          badTemplate
            ? '<span class="warn">That URL has no <code>%s</code>, so there is nowhere to put the query.</span>'
            : 'Put <code>%s</code> where the query goes. Saving a URL switches the browser to it.'
        }
      </p>
    </div>

    <div class="card" id="assistant">
      <h2>Assistant</h2>
      <p class="footnote" style="margin-top:0">
        The built-in assistant runs on a local model server, such as Ollama. Prompts and page text stay on this machine. Open the panel with the sparkle button in the toolbar.
      </p>
      <div style="margin-top:14px">${assistantEndpointRow}</div>
      <div style="margin-top:10px">${assistantModelRow}</div>
      <p class="footnote" style="margin-top:12px">
        <a class="action" href="${escapeHtml(internalUrl('assistant'))}">Open the assistant setup</a>
      </p>
    </div>

    <div class="card">
      <h2>Start page</h2>
      <p class="footnote" style="margin-top:0">
        Minimal is the default: the mark and search field, nothing else. Custom adds only
        the sections you turn on. Changes appear the next time the page is opened.
      </p>
      <div class="choices">${startPageChoices}</div>
      <span class="setting-label">Background</span>
      <div class="backgrounds">${backgroundChoices}</div>
      <span class="setting-label">Custom sections</span>
      ${greetingRow}
      ${toggleRow('Greeting', 'Show the greeting above the search field', 'greetingShow', settings.newTabGreetingShow)}
      ${toggleRow('Date', 'Show today’s weekday and date', 'startDate', settings.newTabDate)}
      ${toggleRow('Tagline', 'Show the Flint tagline', 'startTagline', settings.newTabTagline)}
      ${toggleRow('Search bar', 'Search the web without leaving the start page', 'startSearch', settings.newTabSearch)}
      ${toggleRow('Quick links', 'Bookmarks, history, customization and site exceptions', 'cards', settings.newTabCards)}
      ${toggleRow('Customize link', 'A shortcut to Settings in the top corner', 'startCustomize', settings.newTabCustomize)}
      ${toggleRow('Bookmark import', 'Offer to import bookmarks while the list is empty', 'startImport', settings.newTabImport)}
      ${toggleRow('Keyboard hints', 'The shortcut reminder under the quick links', 'tips', settings.newTabTips)}
      ${toggleRow('Footer', 'Privacy and blocking notes along the bottom', 'startFooter', settings.newTabFooter)}
      <span class="setting-label">Optional widgets</span>
      ${toggleRow('Clock', 'Show a live clock above the search field', 'startClock', settings.newTabClock)}
      ${toggleRow('Weather', 'Current conditions and today’s range for one place', 'startWeather', settings.newTabWeather)}
      ${weatherPlaceRow}
      ${toggleRow('News feed', 'Show headlines from one RSS or Atom feed', 'startNews', settings.newTabNews)}
      ${newsFeedRow}
      ${toggleRow('Scratch note', 'A small note that stays on this machine', 'startScratchpad', settings.newTabScratchpad)}
      <p class="footnote" style="margin-top:8px">
        Weather and feeds are fetched in the browser process only while their widget is on;
        the page itself still makes no network requests. Weather data is provided by
        Open-Meteo. The scratch note is stored in the local profile and is never sent
        anywhere.
      </p>
      <span class="setting-label">Spelling</span>
      ${toggleRow('Check spelling', 'Underline misspelled words and offer suggestions in the right-click menu', 'spelling', settings.spellcheck, { on: 'On', off: 'Off' })}
    </div>

    <div class="card">
      <h2>Tabs</h2>
      <div class="choices">${newTabPositionChoices}</div>
      ${toggleRow(
        'Vertical tab rail',
        'Draw tabs down the left side of the window, with pinned tabs kept at the top',
        'verticalTabs',
        settings.verticalTabs,
        { on: 'Vertical', off: 'Horizontal' },
      )}
      ${toggleRow('Site icons', 'Show each site’s icon in the tab strip', 'tabIcons', settings.showTabIcons, { on: 'Shown', off: 'Hidden' })}
      ${toggleRow('Close buttons on every tab', 'Turn off to show them only on the active tab', 'tabCloseAll', settings.showAllTabCloseButtons, { on: 'Every tab', off: 'Active tab' })}
      ${toggleRow('Rounded tabs', 'Draw all four corners instead of merging the active tab into the toolbar', 'roundedTabs', settings.roundedTabs, { on: 'Rounded', off: 'Attached' })}
    </div>

    <div class="card">
      <h2>Downloads</h2>
      ${toggleRow('Ask where to save each file', 'Choose a folder and name instead of saving straight to Downloads', 'askDownloads', settings.downloadAsk, { on: 'Ask', off: 'Automatic' })}
      <p class="footnote" style="margin-top:10px">
        Executable and macro-document downloads stay blocked either way.
      </p>
    </div>

    <div class="card">
      <h2>Privacy</h2>
      <div class="choices">${dnsChoices}</div>
      <div style="margin-top:14px">${blockingRow}</div>
      <div class="choices" style="margin-top:14px">${listChoices}</div>
      <div style="margin-top:14px">${toggleRow('Fingerprint protection', 'Perturb canvas reads and hide hardware details from pages', 'fingerprint', settings.fingerprintProtection, { on: 'On', off: 'Off' })}</div>
      <p class="footnote" style="margin-top:10px">
        Live Safe Browsing is opt-in: start ${escapeHtml(brand.name)} with
        <code>FLINT_SAFE_BROWSING_KEY</code> set to a Google Safe Browsing API key. The
        hash-prefix lists are checked locally, and Google is contacted only when a
        prefix matches. Private windows and private-network hosts are never checked
        live; the address itself never leaves the machine.
      </p>
      <p class="footnote" style="margin-top:10px">
        ${settings.adBlocking
          ? 'Ads and trackers are stopped before their requests leave the browser.'
          : 'Ad and tracker requests are allowed. Malware and phishing hosts are still blocked.'}
        ${activeLists && activeLists !== settings.adBlockingLists
          ? `The new set is applied once ${
              escapeHtml(brand.name)
            } restarts. ${actionForm(
              'settings',
              { restart: '1' },
              `Restart ${brand.name}`,
              { className: 'action' },
            )}`
          : 'A different list set applies the next time ' +
            escapeHtml(brand.name) +
            ' starts.'}
        <a class="action" href="${escapeHtml(internalUrl('sites'))}">Site exceptions</a>
      </p>
    </div>

    <div class="card" id="browser">
      <h2>Browser</h2>
      ${defaultRow}
      <div class="kv">
        <span class="name">Bookmarks<br><span class="note">${bookmarks} kept on this machine</span></span>
        ${actionForm('settings', { import: '1' }, 'Import from a file…')}
      </div>
      <div class="kv">
        <span class="name">Backup<br><span class="note">Bookmarks, folders and settings in one file for another device</span></span>
        ${actionForm('settings', { backup: '1' }, 'Back up…')}
        ${actionForm('settings', { restore: '1' }, 'Restore…')}
      </div>
      ${browserNotice}
      <p class="footnote" style="margin-top:12px">
        Importing takes the <code>bookmarks.html</code> that Chrome, Firefox, Edge and
        Safari export. Back up writes a <code>flint-backup.json</code> file; Restore
        reads it on another device and brings in your folders and settings too.
        Pages already kept are left alone either way.
      </p>
    </div>

    <div class="card" id="browsing-data" tabindex="-1">
      <h2>Browsing data</h2>
      <p class="footnote">
        Kept in this profile until you clear it. A private window keeps none of it.
      </p>
      ${
        typeof cleared === 'string' && Object.hasOwn(CLEARED_COPY, cleared)
          ? `<p class="footnote" role="status" style="margin-top:12px">${escapeHtml(
              CLEARED_COPY[cleared],
            )}</p>`
          : ''
      }
      <div class="data-actions">
        ${actionForm('settings', { clear: 'storage' }, 'Clear cookies and site data', {
          className: 'action deny',
        })}
        ${actionForm('settings', { clear: 'cache' }, 'Clear cache', { className: 'action deny' })}
        ${actionForm('settings', { clear: 'history' }, 'Clear history', { className: 'action deny' })}
        ${actionForm('settings', { clear: 'all' }, 'Clear everything', { className: 'action deny' })}
      </div>
      <p class="footnote" style="margin-top:12px">
        Site data is cookies, local storage, IndexedDB and service workers — and the storage
        installed add-ons keep, because Chromium clears both together. Cache is the copies of
        page assets; history is the list of pages visited. Bookmarks and downloaded files are
        not touched.
      </p>
    </div>

    <div class="card" id="uninstall">
      <h2>Uninstall</h2>
      <p class="footnote">
        Remove ${escapeHtml(brand.name)} and everything it keeps on this machine:
        settings, bookmarks, history, profiles, add-ons, cookies and cache. A later
        install then starts from a clean Welcome screen. Downloads are not touched.
      </p>
      <div class="data-actions">
        <a class="action deny" href="${escapeHtml(internalUrl('uninstall'))}">Uninstall ${escapeHtml(
          brand.name,
        )}…</a>
      </div>
    </div>

    <div class="card">
      <h2>Connection</h2>
      <div class="choices">${httpsChoices}</div>
      <p class="footnote" style="margin-top:14px">
        Plain-http pages are requested over https first, so the unencrypted request is never sent.
        A host with no working https — an old site, an appliance on your own network — is opened
        over http, and remembered for an hour.
      </p>
    </div>

    <div class="card">
      <h2>About</h2>
      <p class="about">
        <strong>${escapeHtml(brand.name)} ${escapeHtml(version)}</strong><br>
        Chromium engine, sandboxed renderers, no bridge from pages to the browser.
        Updates are checked only when a feed is configured.
      </p>
      <p class="about" style="margin-top:10px">
        <a class="action" href="${escapeHtml(
          internalUrl('about'),
        )}">Version and build details</a>
      </p>
    </div>`;

  return layout({
    title: `${brand.name} — Settings`,
    body,
    section: 'settings',
    nonce,
    script: SETTINGS_SCRIPT,
    accent,
  });
}

function errorPage(message, accent) {
  const body = `<h1>Something went wrong</h1><p class="sub">${escapeHtml(message)}</p>`;
  return layout({ title: `${brand.name} — Error`, body, accent });
}

/**
 * Why a page did not load, told without guessing.
 *
 * `code` is Chromium's net error (< 0) or its HTTP status (> 0); the two mean
 * different things, so they get different sentences and different advice.
 */
function loadErrorPage({ url, code, description, accent, engine, template = '', crashed = false }) {
  const failed = crashed ? 0 : Number(code) || 0;
  // Only a real web address may become a link: `flint://error?url=javascript:…`
  // typed into the address bar must not turn into a clickable script URL.
  const retryable = isWebUrl(url);
  const searchable = !crashed && retryable && (failed === 0 || failed < 0);
  // Only a network failure on an https address can offer a plain-HTTP retry: a
  // certificate failure is never something to click past.
  const canOpenPlain =
    !crashed && retryable && failed < 0 && /^https:\/\//i.test(url) && !isCertificateError(failed);
  const title = crashed
    ? 'This page stopped working'
    : failed > 0
      ? `The site answered ${failed}`
      : 'This site can’t be reached';
  const detail = (() => {
    // A crashed renderer is not a network failure: the address is fine, the
    // process that was showing it is not, and reloading starts a new one.
    if (crashed) {
      return 'The part of Flint that was showing this page stopped. Reloading starts it again; anything typed into the page is gone.';
    }
    if (failed > 0) return 'The page exists, but the server refused to serve it.';
    switch (failed) {
      case -105: // ERR_NAME_NOT_RESOLVED
        return 'That name does not resolve. Check the spelling, or the network you are on.';
      case -106: // ERR_INTERNET_DISCONNECTED
        return 'This device is not connected to a network.';
      case -102: // ERR_CONNECTION_REFUSED
        return 'Nothing is listening at that address, or a firewall is refusing it.';
      case -118: // ERR_CONNECTION_TIMED_OUT
        return 'The server did not answer in time.';
      case -200: // ERR_CERT_COMMON_NAME_INVALID
      case -202: // ERR_CERT_AUTHORITY_INVALID
        return 'Its certificate does not verify, so nothing was loaded. This is not a warning you can click past.';
      default:
        return description || 'The connection failed before anything was loaded.';
    }
  })();

  const body = `
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(detail)}</p>
    <p class="failed-url"><code>${escapeHtml(url || '')}</code></p>
    <p class="footnote">
      ${
        retryable
          ? `<a class="action" href="${escapeHtml(url)}">${crashed ? 'Reload the page' : 'Try again'}</a>`
          : ''
      }
      ${
        searchable
          ? `<a class="action" href="${escapeHtml(searchUrl(url, engine, template))}">Search for this address</a>`
          : ''
      }
      ${
        canOpenPlain
          ? actionForm('error', { insecure: '1', url }, 'Open without encryption', {
              className: 'action deny',
            })
          : ''
      }
      <a class="action" href="${escapeHtml(internalUrl('newtab'))}">Open a new tab</a>
    </p>
    <p class="footnote">${
      crashed
        ? 'The page is not running, so it was replaced with this one instead of left blank.'
        : `${escapeHtml(brand.name)} refused to display this page. Nothing was executed.`
    }</p>`;

  return layout({ title: `${brand.name} — ${title}`, body, accent });
}

/**
 * The warning shown instead of a page whose host is on the phishing list.
 *
 * It is not a dismissible banner: the page was never loaded, and the only way on
 * is a deliberate click. The address is shown in a code block so the user can see
 * where they were about to go, and the list entry is named so the warning can be
 * checked against the source.
 */
function blockedPage({ url, host, entry, accent }) {
  const shown = isWebUrl(url) ? url : '';
  const name = host || hostFromUrl(url) || shown;
  const body = `
    <h1>This site is flagged as dangerous</h1>
    <p class="sub">
      ${escapeHtml(name)} is on a list of sites that steal passwords or deliver malware.
      The page was not loaded, so nothing on it ran.
    </p>
    <p class="failed-url"><code>${escapeHtml(shown || url || '')}</code></p>
    ${
      entry
        ? `<p class="footnote">Flagged by the list entry <code>${escapeHtml(entry)}</code>.</p>`
        : ''
    }
    <p class="footnote">
      <a class="action" href="${escapeHtml(internalUrl('newtab'))}">Back to safety</a>
      ${
        shown
          ? `<a class="action deny" href="${escapeHtml(shown)}">Continue to this site anyway</a>`
          : ''
      }
    </p>
    <p class="footnote">
      If you own this site, the list can be wrong. Continue once to check it, and
      nothing is remembered about the visit beyond your normal history.
    </p>`;

  return layout({ title: `${brand.name} — Site blocked`, body, accent });
}

function newNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function contentSecurityPolicy(nonce) {
  const style = "style-src 'unsafe-inline'"; // generated pages carry their own styles
  const script = nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'";
  return `default-src 'none'; ${style}; ${script}; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
}

function htmlResponse(body, nonce) {
  return new Response(body, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': contentSecurityPolicy(nonce),
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

/**
 * Overridable native file picker for add-on packages. The real one is a modal
 * dialog; the e2e harness swaps in a function so it can drive the same path.
 */
let addonFilePicker = null;

function setAddonFilePicker(fn) {
  addonFilePicker = fn;
}

/** Ask for an add-on package on disk. Returns '' when the user cancels. */
async function chooseAddonFile(ownerWindow = null) {
  if (addonFilePicker) return (await addonFilePicker()) || '';
  /** @type {import('electron').OpenDialogOptions} */
  const options = {
    title: 'Install an add-on from a file',
    buttonLabel: 'Install',
    properties: ['openFile'],
    filters: [{ name: 'Firefox add-ons', extensions: ['xpi', 'zip'] }],
  };
  const chosen =
    ownerWindow && !ownerWindow.isDestroyed()
      ? await dialog.showOpenDialog(ownerWindow, options)
      : await dialog.showOpenDialog(options);
  return chosen.canceled ? '' : ((chosen.filePaths ?? [])[0] ?? '');
}

/**
 * Overridable native file picker for a bookmarks export — the same arrangement
 * as the add-on picker, for the same reason.
 */
let bookmarksFilePicker = null;

function setBookmarksFilePicker(fn) {
  bookmarksFilePicker = fn;
}

/** Ask for an exported bookmarks file. Returns '' when the user cancels. */
async function chooseBookmarksFile(ownerWindow = null) {
  if (bookmarksFilePicker) return (await bookmarksFilePicker()) || '';
  /** @type {import('electron').OpenDialogOptions} */
  const options = {
    title: 'Import bookmarks',
    buttonLabel: 'Import',
    properties: ['openFile'],
    filters: [{ name: 'Bookmarks', extensions: ['html', 'htm'] }],
  };
  const chosen =
    ownerWindow && !ownerWindow.isDestroyed()
      ? await dialog.showOpenDialog(ownerWindow, options)
      : await dialog.showOpenDialog(options);
  return chosen.canceled ? '' : ((chosen.filePaths ?? [])[0] ?? '');
}

/**
 * Overridable native file picker for a Flint backup — the same arrangement as
 * the bookmarks picker, and overridable for the same reason.
 */
let backupFilePicker = null;

function setBackupFilePicker(fn) {
  backupFilePicker = fn;
}

/** Ask for a Flint backup file. Returns '' when the user cancels. */
async function chooseBackupFile(ownerWindow = null) {
  if (backupFilePicker) return (await backupFilePicker()) || '';
  /** @type {import('electron').OpenDialogOptions} */
  const options = {
    title: 'Restore a Flint backup',
    buttonLabel: 'Restore',
    properties: ['openFile'],
    filters: [
      { name: 'Flint backup', extensions: ['json'] },
      { name: 'Bookmarks', extensions: ['html', 'htm'] },
    ],
  };
  const chosen =
    ownerWindow && !ownerWindow.isDestroyed()
      ? await dialog.showOpenDialog(ownerWindow, options)
      : await dialog.showOpenDialog(options);
  return chosen.canceled ? '' : ((chosen.filePaths ?? [])[0] ?? '');
}

/**
 * Overridable save dialog for an export — the counterpart of the two pickers
 * above, and overridable for the same reason: the file path is a decision the
 * user makes in a native dialog, and a test cannot click one.
 */
let exportFilePicker = null;

function setExportFilePicker(fn) {
  exportFilePicker = fn;
}

/** Ask where to write an exported file. Returns '' when the user cancels. */
async function chooseExportFile(ownerWindow, { title, defaultName, filters }) {
  if (exportFilePicker) return (await exportFilePicker({ defaultName })) || '';
  /** @type {import('electron').SaveDialogOptions} */
  const options = {
    title,
    defaultPath: path.join(app.getPath('downloads'), defaultName),
    buttonLabel: 'Export',
    filters,
  };
  const chosen =
    ownerWindow && !ownerWindow.isDestroyed()
      ? await dialog.showSaveDialog(ownerWindow, options)
      : await dialog.showSaveDialog(options);
  return chosen.canceled ? '' : String(chosen.filePath ?? '');
}

/** How large a file may be before it is not a bookmarks export. */
const BOOKMARKS_FILE_LIMIT = 8 * 1024 * 1024;

/**
 * Read the chosen file, refusing one too large to be an export.
 *
 * A picker can be pointed at anything, and the whole file is read into memory
 * before it is parsed, so the size is checked first rather than after.
 */
function readBookmarksFile(file) {
  const { size } = fs.statSync(file);
  if (!Number.isFinite(size) || size > BOOKMARKS_FILE_LIMIT) {
    throw new Error('that file is too large to be a bookmarks export');
  }
  return fs.readFileSync(file, 'utf8');
}

/**
 * Read a backup file, refusing one too large to be one.
 *
 * The same rule as a bookmarks export: the whole file is read into memory, so
 * the size is checked first.
 */
function readBackupFile(file) {
  const { size } = fs.statSync(file);
  if (!Number.isFinite(size) || size > BACKUP_FILE_LIMIT) {
    throw new Error('that file is too large to be a Flint backup');
  }
  return fs.readFileSync(file, 'utf8');
}

/** 302 back to a clean URL after an action, so the omnibox does not keep `?theme=…`. */
function redirect(location) {
  return new Response(null, { status: 302, headers: { location } });
}

/**
 * Hand-off from the error page's **Open without encryption** button to the
 * plain-HTTP address the user chose.
 *
 * A 302 cannot carry this one: internal pages have `form-action 'self'`, and
 * Chromium also applies that to the redirect after a form POST, so redirecting
 * from flint:// to http:// was refused and the button did nothing. This page is
 * served under flint:// with its own nonce and replaces itself with the plain
 * address, which is an ordinary navigation. The address has already been
 * validated by `plainHttpUrl`.
 */
function plainOpenPage(location, accent) {
  const nonce = newNonce();
  const target = JSON.stringify(String(location)).replace(/</g, '\\u003c');
  const body = `
    <h1>Opening the page without encryption</h1>
    <p class="sub">This connection will not be encrypted. Anyone on the network path can read or change what the page sends.</p>
    <p class="failed-url"><code>${escapeHtml(location)}</code></p>
    <script nonce="${nonce}">location.replace(${target});</script>`;
  return htmlResponse(
    layout({ title: `${brand.name} — Open without encryption`, body, accent }),
    nonce,
  );
}

/**
 * The fields of a posted action.
 *
 * Only the one content type an internal page can send is read: a page carries no
 * script that could build another, and parsing anything else would be trusting a
 * shape nothing produces. The body is capped, because the only fields are ids,
 * hosts and a settings value.
 */
async function readActionForm(request) {
  const empty = new URLSearchParams();
  const type = String(request.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('application/x-www-form-urlencoded')) return empty;
  try {
    const body = await request.text();
    return new URLSearchParams(body.slice(0, 8 * 1024));
  } catch {
    return empty;
  }
}

/**
 * Install the flint:// handler on one session.
 *
 * Every callback here is the page asking the browser process for something it
 * cannot do itself — a setting change, a file picker, the default-browser
 * answer — never the reverse.
 *
 * @param {import('electron').Session} ses
 * @param {object} options
 * @param {import('./store').Store} options.store
 * @param {(host: string) => object} [options.siteContext]
 * @param {(name: string, value: unknown) => void} [options.onChangeSetting]
 * @param {() => void} [options.bookmarksChanged]
 * @param {any} [options.addons]
 * @param {any} [options.favicons]
 * @param {string} [options.version]
 * @param {() => Array<object>} [options.recentlyClosed]
 * @param {(id: string) => unknown} [options.reopenClosed]
 * @param {{status: () => Promise<object>, makeDefault: () => Promise<boolean>} | null} [options.defaultBrowser]
 * @param {() => string} [options.activeLists]
 * @param {import('electron').BaseWindow | null} [options.ownerWindow]
 */
function registerInternalPages(
  ses,
  {
    store,
    siteContext = () => ({ blockedHosts: [] }),
    onChangeSetting = () => {},
    bookmarksChanged = () => {},
    addons = null,
    favicons = null,
    version = '',
    recentlyClosed = () => [],
    reopenClosed = () => false,
    defaultBrowser = null,
    activeLists = () => 'standard',
    ownerWindow = null,
    onUninstall = null,
    onSettingsRestored = () => {},
  },
) {
  ses.protocol.handle(brand.scheme, async (request) => {
    let page = '';
    let params = new URLSearchParams();
    try {
      const url = new URL(request.url);
      page = url.hostname;
      params = url.searchParams;
    } catch {
      return new Response('Bad request', { status: 400 });
    }

    // An action is a POST. Nothing that changes state is read from the query
    // string, so a GET — a link, an image, a hidden frame, a typed URL — can only
    // render a page.
    const form = request.method === 'POST' ? await readActionForm(request) : new URLSearchParams();

    const settings = store.settings();
    const resolvedTheme = resolveTheme(
      settings.theme,
      settings.customThemes,
      nativeTheme.shouldUseDarkColors,
    );
    // Page functions pass this through to layout; the extra generated block is
    // only present for a named or saved theme with its own palette.
    const accent = {
      hue: accentHue(settings.accent, settings.accentCustom),
      // The reading font travels with the accent because every page already
      // passes this object to `layout`.
      font: fontStack(settings.fontFamily),
      style: themeStyleCss(
        settings.theme,
        settings.customThemes,
        settings.accent,
        settings.accentCustom,
        nativeTheme.shouldUseDarkColors,
      ),
    };

    /** What the platform says about being the default browser, or null. */
    const readDefaultBrowser = async () => {
      if (!defaultBrowser) return null;
      try {
        return await defaultBrowser.status();
      } catch {
        return null;
      }
    };

    /** Ask the platform to make this the default browser, and say whether it did. */
    const makeDefault = async () => {
      if (!defaultBrowser) return false;
      try {
        return Boolean(await defaultBrowser.makeDefault());
      } catch {
        return false;
      }
    };

    /**
     * Import an exported bookmarks file and say what happened.
     *
     * `null` is a cancelled picker, which is not an error and should put no
     * message on the page; `{ error: true }` is a file that could not be read as
     * one. Both pages that offer an import answer with the same query string.
     */
    const importBookmarks = async () => {
      const file = await chooseBookmarksFile(ownerWindow);
      if (!file) return null;
      try {
        const result = store.addBookmarks(parseBookmarksHtml(readBookmarksFile(file)));
        if (result.added > 0) bookmarksChanged();
        return result;
      } catch (error) {
        console.error(`[${brand.slug}] bookmark import failed:`, error.message);
        return { error: true };
      }
    };

    /** The query string that reports an import back to the page that offered it. */
    const importParams = (result) => {
      if (!result) return {};
      if (result.error) return { error: '1' };
      return {
        imported: String(result.added),
        ...(result.skipped > 0 ? { skipped: String(result.skipped) } : {}),
      };
    };

    /**
     * Write the kept bookmarks as the file another browser imports.
     *
     * The picker is native and modal, so the path is one the user chose. A
     * cancelled dialog writes nothing, and a write that fails reports itself
     * rather than leaving the page looking as though a file was made.
     */
    const exportBookmarks = async () => {
      const file = await chooseExportFile(ownerWindow, {
        title: 'Export bookmarks',
        defaultName: 'bookmarks.html',
        filters: [{ name: 'Bookmarks', extensions: ['html'] }],
      });
      if (!file) return null;
      const bookmarks = store.listBookmarks('');
      try {
        // Exports carry bookmarks, history or settings: create them owner-only
        // like the profile files, whatever the user's umask is.
        fs.writeFileSync(file, bookmarksHtml({ folders: store.listFolders(), bookmarks }), {
          encoding: 'utf8',
          mode: 0o600,
        });
        return { written: bookmarks.length };
      } catch (error) {
        console.error(`[${brand.slug}] bookmark export failed:`, error.message);
        return { error: true };
      }
    };

    /**
     * Write the whole setup — folders, bookmarks and settings — as one file that
     * another Flint can restore, so a new device takes one step instead of many.
     */
    const exportBackup = async () => {
      const file = await chooseExportFile(ownerWindow, {
        title: 'Back up Flint',
        defaultName: 'flint-backup.json',
        filters: [{ name: 'Flint backup', extensions: ['json'] }],
      });
      if (!file) return null;
      const folders = store.listFolders();
      const bookmarks = store.listBookmarks('');
      try {
        fs.writeFileSync(
          file,
          backupJson({ folders, bookmarks, settings: store.settings() }),
          { encoding: 'utf8', mode: 0o600 },
        );
        return { bookmarks: bookmarks.length, folders: folders.length };
      } catch (error) {
        console.error(`[${brand.slug}] backup export failed:`, error.message);
        return { error: true };
      }
    };

    /**
     * Restore a Flint backup, or a plain bookmarks.html in the same picker.
     *
     * A backup brings folders and settings with it; an HTML file is only links,
     * so it goes through the same path as Import bookmarks. Pages already kept
     * are skipped either way, which makes restoring twice harmless.
     */
    const restoreBackup = async () => {
      const file = await chooseBackupFile(ownerWindow);
      if (!file) return null;
      try {
        const text = readBackupFile(file);
        if (text.trimStart().startsWith('<')) {
          const result = store.addBookmarks(parseBookmarksHtml(text));
          if (result.added > 0) bookmarksChanged();
          return {
            added: result.added,
            skipped: result.skipped,
            foldersAdded: 0,
            settingsRestored: false,
          };
        }
        const result = store.restoreBackup(parseBackup(text));
        if (result.added > 0 || result.foldersAdded > 0) bookmarksChanged();
        if (result.settingsRestored) onSettingsRestored(store.settings());
        return result;
      } catch (error) {
        console.error(`[${brand.slug}] backup restore failed:`, error.message);
        return { error: true };
      }
    };

    /** What a backup export reports back to the page that offered it. */
    const backupExportParams = (result) => {
      if (!result) return {};
      if (result.error) return { backupWriteError: '1' };
      return {
        backedUp: String(result.bookmarks),
        backedUpFolders: String(result.folders),
      };
    };

    /** What a backup restore reports back to the page that offered it. */
    const backupRestoreParams = (result) => {
      if (!result) return {};
      if (result.error) return { backupError: '1' };
      return {
        restored: String(result.added),
        ...(result.foldersAdded > 0 ? { restoredFolders: String(result.foldersAdded) } : {}),
        ...(result.skipped > 0 ? { skipped: String(result.skipped) } : {}),
        ...(result.settingsRestored ? { restoredSettings: '1' } : {}),
      };
    };

    /** The same for history, as CSV: one row per page, newest first. */
    const exportHistory = async () => {
      const file = await chooseExportFile(ownerWindow, {
        title: 'Export history',
        defaultName: 'history.csv',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (!file) return null;
      const entries = store.searchHistory('', 100000);
      try {
        fs.writeFileSync(file, historyCsv(entries), { encoding: 'utf8', mode: 0o600 });
        return { written: entries.length };
      } catch (error) {
        console.error(`[${brand.slug}] history export failed:`, error.message);
        return { error: true };
      }
    };

    /** What an export reports back to the page that offered it. */
    const exportParams = (result) => {
      if (!result) return {};
      if (result.error) return { exportError: '1' };
      return { exported: String(result.written) };
    };

    if (page === 'uninstall') {
      const plan = describeRemoval({
        appImagePath: process.env.APPIMAGE ?? '',
        packaged: app.isPackaged,
      });
      if (form.get('confirm') === 'uninstall' && onUninstall) {
        let report = null;
        try {
          report = await onUninstall();
        } catch (error) {
          report = { failed: [{ path: 'uninstall', error: error?.message ?? String(error) }] };
        }
        if (Array.isArray(report?.failed) && report.failed.length > 0) {
          return htmlResponse(
            uninstallPage({ accent, plan, failed: report.failed }),
            newNonce(),
          );
        }
        // Chromium keeps writing profile files while it shuts down, so a
        // detached helper removes the same paths again after this process has
        // exited. Exit once the response has been sent.
        scheduleRemovalAfterExit(report);
        setTimeout(() => app.exit(0), 150);
        return htmlResponse(uninstallDonePage({ accent }), newNonce());
      }
      return htmlResponse(uninstallPage({ accent, plan }), newNonce());
    }

    try {      if (page === 'settings') {
        // Keyboard overrides are validated before they are written: a reserved
        // key or a key another command already uses comes back with the reason,
        // rather than silently changing what a keystroke does.
        if (form.has('shortcutReset')) {
          onChangeSetting('shortcuts', {});
          return redirect(internalUrl('settings', { shortcut: 'reset' }));
        }
        if (form.has('shortcutCommand')) {
          const commandId = String(form.get('shortcutCommand'));
          const text = `${form.get('shortcutMods') ?? ''}+${form.get('shortcutKey') ?? ''}`;
          const result = validateShortcut(commandId, text, settings.shortcuts);
          if (!result.ok || !result.spec) {
            return redirect(
              internalUrl('settings', {
                shortcut: 'invalid',
                why: result.reason || 'That shortcut cannot be used.',
              }),
            );
          }
          onChangeSetting('shortcuts', {
            ...settings.shortcuts,
            [commandId]: result.spec,
          });
          return redirect(internalUrl('settings', { shortcut: 'saved' }));
        }

        // The list set is read once, when the engine is built, so a pending choice
        // is applied by starting again rather than by parsing in place.
        if (form.get('restart')) {
          // The setting is saved on a timer; write it now, because this process
          // is about to end and the new one has to see the new list set.
          store.flush();
          app.relaunch();
          setImmediate(() => app.exit(0));
          return redirect(internalUrl('settings'));
        }

        // Profiles are a relaunch, not a setting. The current store is flushed
        // first so switching cannot lose the last debounced writes.
        if (form.get('profileSwitch')) {
          store.flush();
          switchProfile(String(form.get('profileSwitch')));
          return redirect(internalUrl('settings'));
        }
        if (form.has('newProfile')) {
          const created = createProfile(form.get('newProfile'));
          if (!created.ok) {
            return redirect(internalUrl('settings', { profile: created.error }));
          }
          store.flush();
          switchProfile(created.profile.id);
          return redirect(internalUrl('settings'));
        }
        if (form.has('renameProfile')) {
          const renamed = renameProfile(currentProfile().id, form.get('renameProfile'));
          return redirect(
            internalUrl('settings', { profile: renamed.ok ? 'renamed' : renamed.error }),
          );
        }

        // Two actions that are about the browser rather than about a setting, but
        // belong on this page because this is where they are looked for.
        if (form.get('default')) {
          const done = await makeDefault();
          return redirect(internalUrl('settings', { default: done ? 'ok' : 'refused' }));
        }
        if (form.get('import')) {
          return redirect(internalUrl('settings', importParams(await importBookmarks())));
        }
        if (form.get('backup')) {
          return redirect(internalUrl('settings', backupExportParams(await exportBackup())));
        }
        if (form.get('restore')) {
          return redirect(internalUrl('settings', backupRestoreParams(await restoreBackup())));
        }

        const preset = form.get('accent');
        const hex = form.get('hex');
        if (preset === 'custom' || hex) {
          if (hex) onChangeSetting('accentCustom', hex);
          if (preset === 'custom') onChangeSetting('accent', 'custom');
          return redirect(internalUrl('settings'));
        }

        // An empty field is a real answer: it returns every page and the chrome
        // to the font they would have used without this setting.
        if (form.has('fontDefault')) {
          onChangeSetting('fontFamily', '');
          return redirect(internalUrl('settings'));
        }
        if (form.has('font')) {
          onChangeSetting('fontFamily', form.get('font') ?? '');
          return redirect(internalUrl('settings'));
        }

        // A saved template is also a choice of engine: typing a URL and pressing
        // Save should start searching with it, not just store it. This is checked
        // before the plain choices below, because saving from the form also sends
        // `engine=custom` and the first match wins.
        if (form.has('template')) {
          const template = (form.get('template') ?? '').trim();
          if (!template) {
            onChangeSetting('searchEngine', 'duckduckgo');
            return redirect(internalUrl('settings'));
          }
          if (!isSearchTemplate(template)) {
            return redirect(internalUrl('settings', { bad: 'template' }));
          }
          onChangeSetting('searchTemplate', template);
          onChangeSetting('searchEngine', 'custom');
          return redirect(internalUrl('settings'));
        }

        if (form.has('homepage')) {
          const homepage = (form.get('homepage') ?? '').trim();
          if (homepage && !isWebUrl(homepage)) {
            return redirect(internalUrl('settings', { bad: 'homepage' }));
          }
          onChangeSetting('homepage', homepage);
          return redirect(internalUrl('settings'));
        }

        if (form.has('greeting')) {
          // The normalizer also trims this, but doing it here keeps a pasted
          // newline from looking as though it was saved.
          onChangeSetting(
            'newTabGreeting',
            (form.get('greeting') ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
          );
          return redirect(internalUrl('settings'));
        }

        if (form.has('themeSave')) {
          const name = cleanThemeName(form.get('themeName'));
          const mode = String(form.get('themeMode') ?? '');
          const colours = {
            bg: String(form.get('themeBg') ?? '').toLowerCase(),
            panel: String(form.get('themePanel') ?? '').toLowerCase(),
            text: String(form.get('themeText') ?? '').toLowerCase(),
            muted: String(form.get('themeMuted') ?? '').toLowerCase(),
          };
          const validColours = Object.values(colours).every((colour) =>
            /^#[0-9a-f]{6}$/.test(colour),
          );
          if (!name || !['dark', 'light'].includes(mode) || !validColours) {
            return redirect(internalUrl('settings', { bad: 'theme' }));
          }

          const editing = settings.customThemes.find(
            (theme) => theme.id === form.get('themeEdit'),
          );
          if (!editing && settings.customThemes.length >= CUSTOM_THEME_LIMIT) {
            return redirect(internalUrl('settings', { bad: 'theme' }));
          }
          const slug =
            name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 32) || 'theme';
          let id = editing?.id;
          if (!id) {
            const used = new Set(settings.customThemes.map((theme) => theme.id));
            id = `custom:${slug}`;
            for (let suffix = 2; used.has(id); suffix += 1) id = `custom:${slug}-${suffix}`;
          }
          const saved = { id, name, mode, ...colours };
          const customThemes = [
            ...settings.customThemes.filter((theme) => theme.id !== id),
            saved,
          ];
          onChangeSetting('customThemes', customThemes);
          onChangeSetting('theme', id);
          return redirect(internalUrl('settings'));
        }

        if (form.get('themeDelete')) {
          const id = form.get('themeDelete');
          onChangeSetting(
            'customThemes',
            settings.customThemes.filter((theme) => theme.id !== id),
          );
          if (settings.theme === id) onChangeSetting('theme', 'system');
          return redirect(internalUrl('settings'));
        }

        if (form.has('newsFeed')) {
          const value = String(form.get('newsFeed') ?? '')
            .trim()
            .slice(0, 500);
          if (!value) {
            onChangeSetting('newsFeed', DEFAULT_NEWS_FEED);
            return redirect(internalUrl('settings'));
          }
          try {
            const feed = new URL(value);
            if (feed.protocol !== 'https:' || feed.username || feed.password) throw new Error();
          } catch {
            return redirect(internalUrl('settings', { bad: 'news' }));
          }
          onChangeSetting('newsFeed', value);
          return redirect(internalUrl('settings'));
        }

        if (form.has('weatherPlace')) {
          onChangeSetting(
            'weatherPlace',
            String(form.get('weatherPlace') ?? '')
              .trim()
              .slice(0, 80),
          );
          return redirect(internalUrl('settings'));
        }

        if (form.has('assistantEndpoint')) {
          const endpoint = normalizeEndpoint(form.get('assistantEndpoint') ?? '');
          if (!endpoint) return redirect(internalUrl('settings', { bad: 'assistant' }));
          onChangeSetting('assistantEndpoint', endpoint);
          return redirect(internalUrl('settings'));
        }

        if (form.has('assistantModel')) {
          onChangeSetting('assistantModel', form.get('assistantModel') ?? '');
          return redirect(internalUrl('settings'));
        }

        const action = [
          ['theme', 'theme'],
          ['accent', 'accent'],
          ['engine', 'searchEngine'],
          ['density', 'density'],
          ['lists', 'adBlockingLists'],
          ['dns', 'dnsMode'],
          ['https', 'httpsMode'],
          ['sleep', 'sleepMinutes'],
          ['startup', 'startupMode'],
          ['tabPosition', 'newTabPosition'],
          ['startStyle', 'newTabMode'],
          ['background', 'newTabBackground'],
        ].find(([param]) => form.get(param));
        if (action) {
          onChangeSetting(action[1], form.get(action[0]));
          return redirect(internalUrl('settings'));
        }

        // Booleans get their own branch: a value of `off` is a truthy string and
        // would be rejected by the settings validator, not stored as `false`.
        const toggles = [
          ['startSearch', 'newTabSearch'],
          ['cards', 'newTabCards'],
          ['tips', 'newTabTips'],
          ['greetingShow', 'newTabGreetingShow'],
          ['startDate', 'newTabDate'],
          ['startTagline', 'newTabTagline'],
          ['startCustomize', 'newTabCustomize'],
          ['startImport', 'newTabImport'],
          ['startFooter', 'newTabFooter'],
          ['startClock', 'newTabClock'],
          ['startNews', 'newTabNews'],
          ['startWeather', 'newTabWeather'],
          ['startScratchpad', 'newTabScratchpad'],
          ['ads', 'adBlocking'],
          ['restore', 'restoreTabsAwake'],
          ['toolbarAddons', 'showAddonsButton'],
          ['toolbarSettings', 'showSettingsButton'],
          ['toolbarDownloads', 'showDownloadsButton'],
          ['toolbarClosed', 'showClosedButton'],
          ['toolbarHome', 'showHomeButton'],
          ['toolbarBookmarks', 'showBookmarksButton'],
          ['bookmarksBar', 'showBookmarksBar'],
          ['toolbarHistory', 'showHistoryButton'],
          ['tabIcons', 'showTabIcons'],
          ['tabCloseAll', 'showAllTabCloseButtons'],
          ['roundedTabs', 'roundedTabs'],
          ['verticalTabs', 'verticalTabs'],
          ['fingerprint', 'fingerprintProtection'],
          ['motion', 'reduceMotion'],
          ['spelling', 'spellcheck'],
          ['askDownloads', 'downloadAsk'],
        ].filter(([param]) => form.get(param));
        if (toggles.length > 0) {
          for (const [param, name] of toggles) onChangeSetting(name, form.get(param) === 'on');
          return redirect(internalUrl('settings'));
        }

        // Clearing browsing data is an action, and the page that comes back is the
        // clean one. Chromium keeps cookies, site storage, the asset cache and
        // HTTP-auth credentials in one session, so the four buttons map onto the
        // session's own clear calls; history lives in the profile and is cleared
        // through the store. None of this is reachable from a query string.
        const clear = form.get('clear');
        if (['storage', 'cache', 'history', 'all'].includes(clear)) {
          try {
            if (clear === 'storage' || clear === 'all') {
              await ses.clearStorageData();
              await ses.clearAuthCache();
            }
            if (clear === 'cache' || clear === 'all') await ses.clearCache();
            if (clear === 'history' || clear === 'all') store.clearHistory();
          } catch (error) {
            console.error(`[${brand.slug}] could not clear browsing data:`, error);
            return redirect(internalUrl('settings', { cleared: 'failed' }));
          }
          return redirect(internalUrl('settings', { cleared: clear }));
        }

        const nonce = newNonce();
        return htmlResponse(
          settingsPage({
            store,
            accent,
            version,
            nonce,
            params,
            badTemplate: params.get('bad') === 'template',
            cleared: params.get('cleared') ?? '',
            defaultStatus: await readDefaultBrowser(),
            activeLists: activeLists(),
            resolvedTheme,
          }),
          nonce,
        );
      }

      if (page === 'about') return htmlResponse(aboutPage({ version, accent }));

      if (page === 'sites') {
        const clear = form.get('clear');
        const host = (form.get('site') ?? '').toLowerCase();
        const permission = form.get('permission');
        const revoke = form.get('revoke');
        const blocking = form.get('blocking');

        if (clear === 'all') store.clearSites();
        else if (clear) store.clearSite(clear);
        if (host && permission) store.setPermission(host, permission, false);
        if (host && revoke) store.setBlockedHostException(host, revoke, false);
        if (host && blocking === 'on') store.setSiteBlocking(host, true);

        if (clear || (host && (permission || revoke || blocking === 'on')))
          return redirect(internalUrl('sites'));
        return htmlResponse(sitesPage({ store, accent }));
      }

      if (page === 'welcome') {
        const setupBack = (section) => redirect(`${internalUrl('welcome')}#${section}`);

        // Setup choices. Each one is validated here and stored through the same
        // onChangeSetting path Settings uses, so the live window updates at once.
        if (form.has('setupTheme')) {
          const wanted = String(form.get('setupTheme') ?? '');
          const allowed = new Set([...THEMES, ...settings.customThemes.map((theme) => theme.id)]);
          if (allowed.has(wanted)) onChangeSetting('theme', wanted);
          return setupBack('appearance');
        }
        if (form.has('setupAccent')) {
          const wanted = String(form.get('setupAccent') ?? '');
          if (wanted === 'custom') {
            const hex = String(form.get('setupHex') ?? '').toLowerCase();
            if (/^#[0-9a-f]{6}$/.test(hex)) onChangeSetting('accentCustom', hex);
            onChangeSetting('accent', 'custom');
          } else if (Object.hasOwn(ACCENTS, wanted)) {
            onChangeSetting('accent', wanted);
          }
          return setupBack('appearance');
        }
        if (form.has('setupTabs')) {
          const wanted = String(form.get('setupTabs') ?? '');
          if (wanted === 'vertical' || wanted === 'horizontal') {
            onChangeSetting('verticalTabs', wanted === 'vertical');
          }
          return setupBack('layout');
        }
        if (form.has('setupDensity')) {
          const wanted = String(form.get('setupDensity') ?? '');
          if (wanted === 'comfortable' || wanted === 'compact') onChangeSetting('density', wanted);
          return setupBack('layout');
        }
        const setupToggles = [
          ['setupBookmarksBar', 'showBookmarksBar'],
          ['setupTabIcons', 'showTabIcons'],
          ['setupRoundedTabs', 'roundedTabs'],
        ];
        const toggled = setupToggles.find(([param]) => form.has(param));
        if (toggled) {
          onChangeSetting(toggled[1], form.get(toggled[0]) === 'on');
          return setupBack('layout');
        }
        if (form.has('setupStartStyle')) {
          const wanted = String(form.get('setupStartStyle') ?? '');
          if (START_PAGE_MODES.includes(wanted)) onChangeSetting('newTabMode', wanted);
          return setupBack('start');
        }
        if (form.has('setupBackground')) {
          const wanted = String(form.get('setupBackground') ?? '');
          if (NEW_TAB_BACKGROUNDS.includes(wanted)) onChangeSetting('newTabBackground', wanted);
          return setupBack('start');
        }
        if (form.has('setupEngine')) {
          const wanted = String(form.get('setupEngine') ?? '');
          if (Object.hasOwn(SEARCH_ENGINES, wanted)) onChangeSetting('searchEngine', wanted);
          return setupBack('start');
        }

        if (form.get('default')) {
          const done = await makeDefault();
          return redirect(`${internalUrl('welcome', { default: done ? 'ok' : 'refused' })}#finish`);
        }
        if (form.get('import')) {
          return redirect(
            `${internalUrl('welcome', importParams(await importBookmarks()))}#finish`,
          );
        }
        if (form.get('restore')) {
          return redirect(
            `${internalUrl('welcome', backupRestoreParams(await restoreBackup()))}#finish`,
          );
        }
        if (form.get('youtube')) {
          if (!addons) return redirect(`${internalUrl('welcome')}#finish`);
          const missing = [];
          let firstError = '';
          let installed = 0;
          for (const entry of YOUTUBE_CLEANUP.addons) {
            try {
              const addon = await addons.installFromUrl(entry.page);
              // A newer package gets a new id; drop the older copy after the
              // new one is loaded so the Add-ons page keeps one entry. Packages
              // that this one replaces (the old Manifest V2 uBlock Origin) go
              // too, so a broken copy cannot stay behind.
              for (const existing of addons.list()) {
                if (existing.id === addon.id) continue;
                const replaced = (entry.replaces ?? []).some((name) => addonNameMatches(existing, name));
                if (addonMatchesCurated(existing, entry) || replaced) {
                  await addons.remove(existing.id);
                }
              }
              installed += 1;
            } catch (error) {
              missing.push(entry.name);
              if (!firstError) firstError = String(error?.message ?? error).slice(0, 160);
              console.warn(
                `[${brand.slug}] ${YOUTUBE_CLEANUP.name} could not install ${entry.name}:`,
                error.message,
              );
            }
          }
          const youtube =
            installed === YOUTUBE_CLEANUP.addons.length
              ? 'ok'
              : installed > 0
                ? 'partial'
                : 'failed';
          const query = { youtube };
          if (missing.length) query.missing = missing.join(', ');
          if (youtube !== 'ok' && firstError) query.error = firstError;
          return redirect(`${internalUrl('welcome', query)}#finish`);
        }
        const nonce = newNonce();
        return htmlResponse(
          welcomePage({
            store,
            params,
            accent,
            defaultStatus: await readDefaultBrowser(),
            addons,
            nonce,
          }),
          nonce,
        );
      }

      if (page === 'assistant') {
        if (form.has('assistantSave')) {
          const endpoint = normalizeEndpoint(form.get('assistantEndpoint') ?? '');
          if (!endpoint) return redirect(internalUrl('assistant', { bad: 'endpoint' }));
          onChangeSetting('assistantEndpoint', endpoint);
          onChangeSetting('assistantModel', form.get('assistantModel') ?? '');
          return redirect(internalUrl('assistant', { saved: '1' }));
        }
        if (form.has('assistantTest')) {
          const endpoint =
            normalizeEndpoint(form.get('assistantEndpoint') ?? '') ||
            normalizeEndpoint(settings.assistantEndpoint) ||
            DEFAULT_ASSISTANT_ENDPOINT;
          if (form.has('assistantEndpoint')) {
            if (!normalizeEndpoint(form.get('assistantEndpoint') ?? '')) {
              return redirect(internalUrl('assistant', { bad: 'endpoint' }));
            }
            onChangeSetting('assistantEndpoint', endpoint);
          }
          if (form.has('assistantModel')) {
            onChangeSetting('assistantModel', form.get('assistantModel') ?? '');
          }
          const result = await checkServer(endpoint);
          if (!result.ok) {
            return redirect(
              internalUrl('assistant', {
                test: 'failed',
                why: String(result.error ?? 'Cannot reach the local model server').slice(0, 200),
              }),
            );
          }
          if (result.models.length === 0) {
            return redirect(internalUrl('assistant', { test: 'empty' }));
          }
          return redirect(
            internalUrl('assistant', {
              test: 'ok',
              models: result.models.slice(0, 12).join(','),
            }),
          );
        }
        if (form.has('assistantModel') && form.get('pickModel')) {
          onChangeSetting('assistantModel', form.get('assistantModel') ?? '');
          return redirect(internalUrl('assistant', { saved: 'model' }));
        }
        const nonce = newNonce();
        return htmlResponse(
          assistantPage({ store, params, accent, nonce }),
          nonce,
        );
      }

      if (page === 'newtab') {
        const readNews = (fresh = false) => {
          // Chromium's network stack keeps feeds on the same proxy, DNS policy
          // and certificate rules as the rest of the browser.
          const read = newsFetcher || ((url, options) =>
            fetchNews(url, {
              // No cookies and no referrer leave with a feed request.
              fetchImpl: (target, init) => browserFetch(String(target), init),
              ...options,
            }));
          return read(settings.newsFeed, { fresh });
        };
        const readWeather = (fresh = false) => {
          const read = weatherFetcher || ((place, options) =>
            fetchWeather(place, {
              fetchImpl: (target, init) => browserFetch(String(target), init),
              ...options,
            }));
          return read(settings.weatherPlace, { fresh });
        };

        if (form.has('note')) {
          onChangeSetting('newTabNote', form.get('note') ?? '');
          return redirect(internalUrl('newtab'));
        }
        if (form.get('refreshNews')) {
          try {
            await readNews(true);
          } catch {
            return redirect(internalUrl('newtab', { news: 'error' }));
          }
          return redirect(internalUrl('newtab'));
        }
        if (form.get('refreshWeather')) {
          try {
            await readWeather(true);
          } catch {
            return redirect(internalUrl('newtab', { weather: 'error' }));
          }
          return redirect(internalUrl('newtab'));
        }

        const nonce = newNonce();
        // Only a widget that is switched on reaches the network, and only from
        // this process. A failed fetch renders the rest of the page unchanged.
        let news = null;
        let newsError = params.get('news') === 'error';
        let weather = null;
        let weatherError = params.get('weather') === 'error';
        const reads = [];
        if (settings.newTabMode === 'custom' && settings.newTabNews) {
          reads.push(
            readNews()
              .then((value) => {
                news = value;
              })
              .catch(() => {
                newsError = true;
              }),
          );
        }
        if (settings.newTabMode === 'custom' && settings.newTabWeather) {
          reads.push(
            readWeather()
              .then((value) => {
                weather = value;
              })
              .catch(() => {
                weatherError = true;
              }),
          );
        }
        await Promise.all(reads);
        return htmlResponse(
          newTabPage({
            accent,
            settings,
            bookmarkCount: store.listBookmarks('').length,
            nonce,
            news,
            newsError,
            weather,
            weatherError,
          }),
          nonce,
        );
      }

      // Rendered for a failed load. The parameters come from the tab manager, so
      // nothing here is trusted: every value is escaped, and the only links are
      // a search for the address and a new tab.
      if (page === 'error') {
        if (form.get('insecure') === '1') {
          const target = String(form.get('url') ?? '');
          const plain =
            /^https:\/\//i.test(target) && isWebUrl(target) ? plainHttpUrl(target) : '';
          if (plain) return plainOpenPage(plain, accent);
          return redirect(internalUrl('newtab'));
        }
        return htmlResponse(
          loadErrorPage({
            url: params.get('url') ?? '',
            code: params.get('code') ?? '',
            description: params.get('description') ?? '',
            accent,
            engine: settings.searchEngine,
            template: settings.searchTemplate,
            crashed: params.get('crashed') === '1',
          }),
        );
      }
      // Reached only through a tab that refused to load a listed host, so the
      // parameters are ours; they are escaped all the same.
      if (page === 'blocked') {
        return htmlResponse(
          blockedPage({
            url: params.get('url') ?? '',
            host: params.get('host') ?? '',
            entry: params.get('entry') ?? '',
            accent,
          }),
        );
      }
      if (page === 'bookmarks') {
        if (form.get('export')) {
          const kept = (form.get('q') ?? '').trim();
          return redirect(
            internalUrl('bookmarks', {
              ...exportParams(await exportBookmarks()),
              ...(kept ? { q: kept } : {}),
            }),
          );
        }

        // Importing is an action like any other: the picker is native and modal,
        // so the file that reaches the parser is one the user chose themselves.
        if (form.get('import')) {
          const kept = (form.get('q') ?? '').trim();
          return redirect(
            internalUrl('bookmarks', {
              ...importParams(await importBookmarks()),
              ...(kept ? { q: kept } : {}),
            }),
          );
        }

        // The list the reader was looking at, so an action that moves or removes
        // one row does not also throw away their filter.
        const keptQuery = (form.get('q') ?? '').trim();
        const keptFolder = (form.get('keep') ?? '').trim();
        const back = {
          ...(keptQuery ? { q: keptQuery } : {}),
          ...(keptFolder ? { folder: keptFolder } : {}),
        };

        // Folders are made, renamed and deleted here, as POSTs like every other
        // action: a link cannot group or ungroup anything.
        const newFolder = (form.get('newFolder') ?? '').trim();
        if (newFolder) {
          const folder = store.addFolder(newFolder);
          bookmarksChanged();
          if (!folder) return redirect(internalUrl('bookmarks', { folderError: '1' }));
          return redirect(internalUrl('bookmarks', { folder: folder.id }));
        }

        const renameFolder = form.get('renameFolder');
        if (renameFolder) {
          store.renameFolder(renameFolder, form.get('name') ?? '');
          bookmarksChanged();
          return redirect(internalUrl('bookmarks', { folder: renameFolder }));
        }

        const removeFolder = form.get('removeFolder');
        if (removeFolder) {
          // The pages it held are kept: they come back in the ungrouped list.
          store.removeFolder(removeFolder);
          bookmarksChanged();
          return redirect(internalUrl('bookmarks'));
        }

        const move = form.get('move');
        if (move) {
          store.updateBookmark(move, { folderId: form.get('folder') ?? '' });
          bookmarksChanged();
          return redirect(internalUrl('bookmarks', back));
        }

        const remove = form.get('remove');
        if (remove) {
          store.removeBookmark(remove);
          bookmarksChanged();
          // Keep the filter the user was reading, so the list comes back as it was.
          return redirect(internalUrl('bookmarks', back));
        }
        const nonce = newNonce();
        return htmlResponse(bookmarksPage({ store, params, nonce, accent, favicons }), nonce);
      }
      if (page === 'history') {
        // Reopening is an action, not a page: redirect straight back to the list
        // so the address bar does not keep the id of a tab that is now open.
        const reopen = form.get('reopen');
        if (reopen) {
          reopenClosed(reopen);
          return redirect(internalUrl('history'));
        }
        if (form.get('export')) {
          const query = (form.get('q') ?? '').trim();
          return redirect(
            internalUrl('history', {
              ...exportParams(await exportHistory()),
              ...(query ? { q: query } : {}),
            }),
          );
        }
        if (form.has('clear')) {
          store.clearHistory();
          return redirect(internalUrl('history'));
        }
        const forget = form.get('remove');
        if (forget) {
          store.removeHistory(forget);
          const query = (form.get('q') ?? '').trim();
          return redirect(internalUrl('history', query ? { q: query } : {}));
        }
        const nonce = newNonce();
        return htmlResponse(
          historyPage({ store, params, nonce, accent, recentlyClosed: recentlyClosed() }),
          nonce,
        );
      }
      if (page === 'addons') {
        if (!addons) {
          return htmlResponse(
            addonsPage({
              addons: null,
              params,
              accent,
              blocking: store.settings().adBlocking,
            }),
          );
        }

        const install = (form.get('install') ?? '').trim();
        const enable = form.get('enable');
        const disable = form.get('disable');
        const remove = form.get('remove');

        // A package already on disk: the only way to install an add-on that is
        // not served from addons.mozilla.org. The picker is native and modal, so
        // the path that reaches the installer is one the user chose themselves.
        if (form.get('pick')) {
          const file = await chooseAddonFile(ownerWindow);
          if (!file) return redirect(internalUrl('addons'));
          try {
            const addon = await addons.installFromFile(file);
            return redirect(internalUrl('addons', { installed: `${addon.name} ${addon.version}` }));
          } catch (pickError) {
            return redirect(internalUrl('addons', { error: pickError.message }));
          }
        }

        try {
          if (install) {
            const addon = await addons.installFromUrl(install);
            return redirect(internalUrl('addons', { installed: `${addon.name} ${addon.version}` }));
          }
          if (enable) await addons.setEnabled(enable, true);
          if (disable) await addons.setEnabled(disable, false);
          if (remove) await addons.remove(remove);
        } catch (installError) {
          return redirect(internalUrl('addons', { error: installError.message }));
        }

        if (enable || disable || remove) return redirect(internalUrl('addons'));
        return htmlResponse(
          addonsPage({ addons, params, accent, blocking: store.settings().adBlocking }),
        );
      }

      if (page === 'site') {
        // Exceptions are granted and revoked from the page that shows them, and
        // the page that comes back is the clean one, never the action's own URL.
        // The host travels in the form (it is part of the action); a plain GET of
        // the page carries it in the query instead.
        const host = (form.get('site') ?? params.get('site') ?? '').toLowerCase();
        const permission = form.get('permission');
        const state = form.get('state');
        const allow = form.get('allow');
        const deny = form.get('deny');
        const blocking = form.get('blocking');
        const granting = permission && (state === 'allow' || state === 'deny');
        const togglingBlocking = blocking === 'on' || blocking === 'off';

        if (host && (granting || allow || deny || togglingBlocking)) {
          if (granting) store.setPermission(host, permission, state === 'allow');
          if (allow) store.setBlockedHostException(host, allow, true);
          if (deny) store.setBlockedHostException(host, deny, false);
          if (togglingBlocking) store.setSiteBlocking(host, blocking === 'on');
          return redirect(internalUrl('site', { site: host }));
        }
        return htmlResponse(sitePage({ store, params, siteContext, accent }));
      }
    } catch (error) {
      console.error(`[${brand.slug}] internal page failed (${page}):`, error);
      return htmlResponse(errorPage('The internal page could not be rendered.', accent));
    }

    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  });
}

module.exports = {
  registerInternalPages,
  setNewsFetcher,
  setWeatherFetcher,
  registerInternalScheme,
  setAddonFilePicker,
  setBackupFilePicker,
  setBookmarksFilePicker,
  setExportFilePicker,
};
