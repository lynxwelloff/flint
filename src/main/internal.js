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
const { app, dialog, protocol } = require('electron');

const { parseBookmarksHtml } = require('./bookmarks');
const brand = require('./brand');
const {
  AD_LISTS,
  DENSITIES,
  DNS_MODES,
  HTTPS_MODES,
  SLEEP_MINUTES,
  STARTUP_MODES,
} = require('./settings');
const { ACCENTS, accentHue, accentTokens, SURFACES } = require('./theme');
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

  a:focus-visible, button:focus-visible, input:focus-visible {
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

  .card {
    border: 1px solid var(--line); border-radius: 14px; padding: 18px;
    background: var(--panel); margin-bottom: 16px;
    box-shadow: 0 1px 2px var(--shadow);
  }
  .kv { display: flex; align-items: center; gap: 12px; padding: 9px 0; border-top: 1px solid var(--line); }
  .kv:first-of-type { border-top: 0; }
  .kv .name { flex: 1; color: var(--text); }
  .kv .note { color: var(--faint); font-size: 11.5px; }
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

  .addon-head { display: flex; align-items: baseline; gap: 8px; }
  .addon-name { font-size: 14px; font-weight: 600; color: var(--text); }
  .addon-version { color: var(--faint); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .addon-source { margin-left: auto; color: var(--faint); font-size: 11px; }
  .addon-desc { margin: 5px 0 0; color: var(--muted); font-size: 12.5px; }
  .addon-actions { display: flex; gap: 8px; margin-top: 13px; }
  .addon-actions .action { padding: 5px 13px; font-size: 12px; cursor: pointer; }
  .pick { display: flex; align-items: center; gap: 10px; margin: -6px 0 18px; }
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
  .cards a {
    display: block; padding: 16px; border: 1px solid var(--line); border-radius: 13px;
    background: var(--panel); color: var(--text); text-decoration: none;
    transition: border-color 120ms ease, transform 120ms ease;
  }
  .cards a:hover { border-color: var(--accent-border); transform: translateY(-1px); }
  .cards strong { display: block; font-size: 13.5px; margin-bottom: 3px; }
  .cards span { color: var(--muted); font-size: 12px; }
  /* A welcome card: the surface of the cards grid, with room for an action
     rather than being one big link. */
  .cards > .card { margin: 0; padding: 16px; }
  .cards .card p { margin: 0 0 12px; color: var(--muted); font-size: 12px; }
  .cards .card .notice { margin: 0 0 12px; }
  .cards .card .pick-hint { margin: 10px 0 0; }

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

function layout({ title, body, nonce, script, section, accent }) {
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
<style>${STYLE}${accentCss(accent)}</style>
</head>
<body>
<header>
  <a class="brand" href="${escapeHtml(internalUrl('newtab'))}">${markMarkup('nav')}${escapeHtml(brand.name)}</a>
  <nav>
    ${navLink('bookmarks', 'Bookmarks')}
    ${navLink('history', 'History')}
    ${navLink('sites', 'Sites')}
    ${navLink('addons', 'Add-ons')}
    ${navLink('settings', 'Settings')}
  </nav>
</header>
<main>${body}</main>
${nonce && script ? `<script nonce="${nonce}">${script}</script>` : ''}
</body>
</html>`;
}

const FILTER_SCRIPT = `
(function () {
  var input = document.getElementById('q');
  if (!input) return;
  var rows = Array.prototype.slice.call(document.querySelectorAll('[data-search]'));
  var shown = document.getElementById('shown');
  var empty = document.getElementById('empty');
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
  }
  input.addEventListener('input', apply);
  apply();
  input.focus();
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

function newTabPage({ accent, settings, bookmarkCount = 0 }) {
  const showCards = settings?.newTabCards !== false;
  const showTips = settings?.newTabTips !== false;
  const cards = showCards
    ? `<div class="cards">
      <a href="${escapeHtml(internalUrl('bookmarks'))}"><strong>Bookmarks</strong><span>Pages you kept, saved on this machine</span></a>
      <a href="${escapeHtml(internalUrl('history'))}"><strong>History</strong><span>Search everything you visited</span></a>
      <a href="${escapeHtml(internalUrl('sites'))}"><strong>Site exceptions</strong><span>Every permission and allow-rule you granted</span></a>
      <a href="${escapeHtml(internalUrl('settings'))}"><strong>Settings</strong><span>Theme, accent, search engine and DNS</span></a>
    </div>`
    : '';
  // A browser with nothing in it is a browser people try once, so the empty
  // state says where the bookmarks can come from and opens the picker in one
  // click. It goes away as soon as there is something kept.
  const importNote =
    bookmarkCount === 0
      ? `<p class="footnote">Coming from another browser? ${actionForm(
          'bookmarks',
          { import: '1' },
          'Import your bookmarks',
        )}</p>`
      : '';
  const tips = showTips
    ? `<p class="footnote">
      Type a URL or a search above, or press <kbd>Ctrl</kbd>+<kbd>L</kbd> to jump to the address bar.
      <kbd>Ctrl</kbd>+<kbd>F</kbd> finds text, <kbd>Ctrl</kbd>+<kbd>,</kbd> opens settings,
      <kbd>Ctrl</kbd>+<kbd>+</kbd> zooms the page (remembered per site).
      Trackers, ads and known malicious hosts are blocked before they load.
    </p>`
    : '';

  const body = `
    <div class="hero">
      ${markMarkup('hero')}
      <h1>${escapeHtml(brand.name)}</h1>
      <p>${escapeHtml(brand.tagline)}</p>
    </div>
    ${cards}${importNote}${tips}`;
  return layout({ title: brand.name, body, section: 'newtab', accent });
}

/**
 * The two things a first run is actually about: the pages kept elsewhere, and
 * whether links from other apps should come here.
 *
 * It is a page rather than a wizard because both answers are optional and can be
 * had later from the menu or Settings; `Start browsing` is a plain link, so the
 * welcome costs nobody a click it did not offer.
 */
function welcomePage({ store, params, accent, defaultStatus }) {
  const bookmarks = store.listBookmarks('').length;
  const imported = params.get('imported');
  const skipped = Number(params.get('skipped')) || 0;
  const asked = params.get('default');

  const bookmarkNotice =
    params.get('error') === '1'
      ? '<p class="notice error" role="status">That file could not be read as a bookmarks export.</p>'
      : imported !== null
        ? `<p class="notice ok" role="status">Imported ${escapeHtml(imported)} bookmark${
            imported === '1' ? '' : 's'
          }${skipped > 0 ? `, skipped ${escapeHtml(String(skipped))} already kept` : ''}.</p>`
        : '';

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

  const body = `
    <div class="hero">
      ${markMarkup('welcome')}
      <h1>Welcome to ${escapeHtml(brand.name)}</h1>
      <p>${escapeHtml(brand.tagline)} History, bookmarks and settings stay in one
      file on this machine, and pages get no way to reach any of them.</p>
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
        <p class="pick-hint">Takes the <code>bookmarks.html</code> other browsers export.</p>
      </div>
      <div class="card">
        ${defaultCard}
      </div>
    </div>
    <p class="footnote">
      Every setting is in <a class="action" href="${escapeHtml(
        internalUrl('settings'),
      )}">Settings</a>, and everything the browser can do is in the menu at the
      right of the toolbar. <kbd>Ctrl</kbd>+<kbd>,</kbd> opens settings,
      <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Del</kbd> clears browsing data.
    </p>
    <p class="footnote">
      <a class="action" href="${escapeHtml(internalUrl('newtab'))}">Start browsing</a>
    </p>`;

  return layout({ title: `${brand.name} — Welcome`, body, section: 'welcome', accent });
}

function bookmarksPage({ store, params, nonce, accent, favicons }) {
  const query = params.get('q') ?? '';
  const bookmarks = store.listBookmarks(query);
  const total = store.listBookmarks('').length;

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
        : '';

  const rows = bookmarks
    .map((bookmark) => {
      const host = hostFromUrl(bookmark.url);
      const searchable = `${bookmark.title ?? ''} ${host} ${bookmark.url}`.toLowerCase();
      const icon = favicons ? favicons.getForUrl(bookmark.url) : '';
      return `<li class="row" data-search="${escapeHtml(searchable)}">
        ${
          icon
            ? `<img class="row-icon" src="${escapeHtml(icon)}" alt="">`
            : '<span class="row-icon placeholder" aria-hidden="true"></span>'
        }
        <a class="title" href="${escapeHtml(bookmark.url)}">${escapeHtml(bookmark.title || host)}</a>
        <span class="host">${escapeHtml(host)}</span>
        ${actionForm('bookmarks', { remove: bookmark.id, q: query }, '&times;', {
          className: 'remove',
          title: 'Remove bookmark',
          ariaLabel: 'Remove bookmark',
        })}
      </li>`;
    })
    .join('');

  const body = `
    <h1>Bookmarks</h1>
    <p class="sub">${total} saved on this machine. Nothing is synced anywhere.</p>
    ${notice}
    <div class="pick">
      ${actionForm('bookmarks', { import: '1' }, 'Import from another browser…')}
      <span class="pick-hint">Takes the <code>bookmarks.html</code> that Chrome, Firefox, Edge and Safari export.</span>
    </div>
    <form class="search" method="get" action="${escapeHtml(internalUrl('bookmarks'))}">
      <input id="q" name="q" type="search" placeholder="Filter bookmarks" value="${escapeHtml(query)}" aria-label="Filter bookmarks">
    </form>
    ${
      rows
        ? `<ul>${rows}</ul>`
        : `<p class="empty" id="empty">No bookmarks yet. Press <kbd>Ctrl</kbd>+<kbd>D</kbd> on a page to save it.</p>`
    }
    <p class="footnote"><span id="shown">${bookmarks.length}</span> shown. Press <kbd>Ctrl</kbd>+<kbd>D</kbd> to bookmark the current page.</p>`;

  return layout({
    title: `${brand.name} — Bookmarks`,
    body,
    section: 'bookmarks',
    nonce,
    script: FILTER_SCRIPT,
    accent,
  });
}

function historyPage({ store, params, nonce, accent, recentlyClosed = [] }) {
  const query = params.get('q') ?? '';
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
      ${permissionRow('geolocation', 'Location')}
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
            addon.source === 'file' ? 'from a file' : addon.source,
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
      An add-on can read and change the pages you visit. Install only what you trust.
    </p>`;

  return layout({ title: `${brand.name} — Add-ons`, body, section: 'addons', accent });
}

const THEME_LABELS = {
  system: { label: 'System', hint: 'Follow the operating system' },
  light: { label: 'Light', hint: 'Always light' },
  dark: { label: 'Dark', hint: 'Always dark' },
};

const DENSITY_LABELS = {
  comfortable: { label: 'Comfortable', hint: 'Tab strip and toolbar at full height' },
  compact: { label: 'Compact', hint: 'Shorter chrome, more page' },
};

const STARTUP_COPY = {
  restore: { label: 'Continue where you left off', hint: 'Restore the last window’s tabs' },
  newtab: { label: 'Open the new tab page', hint: 'Start with a clean tab' },
  homepage: { label: 'Open my homepage', hint: 'The address below' },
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
}) {
  const settings = store.settings();
  const bookmarks = store.listBookmarks('').length;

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
            : '';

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

  const themeChoices = Object.entries(THEME_LABELS)
    .map(([value, copy]) => choice({ theme: value }, copy, settings.theme === value))
    .join('');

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

  const homepageRow = `
      <form class="kv" method="post" action="${escapeHtml(internalUrl('settings'))}">
        <span class="name">Homepage<br><span class="note">Used when Flint opens your homepage</span></span>
        <input class="text-field" id="homepage" name="homepage" type="url"
          spellcheck="false" autocomplete="off" aria-label="Homepage address"
          value="${escapeHtml(settings.homepage)}"
          placeholder="https://example.com">
        <button class="action" id="homepage-save" type="submit">Save</button>
      </form>`;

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

  const body = `
    <h1>Settings</h1>
    <p class="sub">Kept on this machine, in one file. Nothing is synced.</p>

    ${
      params.get('bad') === 'homepage'
        ? '<p class="notice error" role="status">Homepage must be a full http:// or https:// address.</p>'
        : ''
    }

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
      <div class="choices">${themeChoices}</div>
      <div class="accent-row">
        <span class="caption">Accent</span>
        <div class="swatches" role="group" aria-label="Accent colour">${swatches}${customSwatch}</div>
        <span class="accent-hex">${escapeHtml(
          settings.accent === 'custom' ? settings.accentCustom : '',
        )}</span>
      </div>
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

    <div class="card">
      <h2>New tab</h2>
      ${toggleRow('Shortcut cards', 'Links to bookmarks, history and settings', 'cards', settings.newTabCards)}
      ${toggleRow('Keyboard hints', 'The shortcut reminder under the cards', 'tips', settings.newTabTips)}
      ${toggleRow('Check spelling', 'Underline misspelled words and offer suggestions in the right-click menu', 'spelling', settings.spellcheck, { on: 'On', off: 'Off' })}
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
      ${browserNotice}
      <p class="footnote" style="margin-top:12px">
        Importing takes the <code>bookmarks.html</code> that Chrome, Firefox, Edge and
        Safari export. Pages already kept are left alone.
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

/** 302 back to a clean URL after an action, so the omnibox does not keep `?theme=…`. */
function redirect(location) {
  return new Response(null, { status: 302, headers: { location } });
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

/** Install the flint:// handler on one session. */
function registerInternalPages(
  ses,
  {
    store,
    siteContext = () => ({ blockedHosts: [] }),
    onChangeSetting = () => {},
    addons = null,
    favicons = null,
    version = '',
    recentlyClosed = () => [],
    reopenClosed = () => false,
    defaultBrowser = null,
    activeLists = () => 'standard',
    ownerWindow = null,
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
    const accent = accentHue(settings.accent, settings.accentCustom);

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
        return store.addBookmarks(parseBookmarksHtml(readBookmarksFile(file)));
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

    try {
      if (page === 'settings') {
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

        // Two actions that are about the browser rather than about a setting, but
        // belong on this page because this is where they are looked for.
        if (form.get('default')) {
          const done = await makeDefault();
          return redirect(internalUrl('settings', { default: done ? 'ok' : 'refused' }));
        }
        if (form.get('import')) {
          return redirect(internalUrl('settings', importParams(await importBookmarks())));
        }

        const preset = form.get('accent');
        const hex = form.get('hex');
        if (preset === 'custom' || hex) {
          if (hex) onChangeSetting('accentCustom', hex);
          if (preset === 'custom') onChangeSetting('accent', 'custom');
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
        ].find(([param]) => form.get(param));
        if (action) {
          onChangeSetting(action[1], form.get(action[0]));
          return redirect(internalUrl('settings'));
        }

        // Booleans get their own branch: a value of `off` is a truthy string and
        // would be rejected by the settings validator, not stored as `false`.
        const toggles = [
          ['cards', 'newTabCards'],
          ['tips', 'newTabTips'],
          ['ads', 'adBlocking'],
          ['restore', 'restoreTabsAwake'],
          ['toolbarAddons', 'showAddonsButton'],
          ['toolbarSettings', 'showSettingsButton'],
          ['toolbarDownloads', 'showDownloadsButton'],
          ['toolbarClosed', 'showClosedButton'],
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
          }),
          nonce,
        );
      }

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
        if (form.get('default')) {
          const done = await makeDefault();
          return redirect(internalUrl('welcome', { default: done ? 'ok' : 'refused' }));
        }
        if (form.get('import')) {
          return redirect(internalUrl('welcome', importParams(await importBookmarks())));
        }
        return htmlResponse(
          welcomePage({
            store,
            params,
            accent,
            defaultStatus: await readDefaultBrowser(),
          }),
        );
      }

      if (page === 'newtab') {
        return htmlResponse(
          newTabPage({ accent, settings, bookmarkCount: store.listBookmarks('').length }),
        );
      }

      // Rendered for a failed load. The parameters come from the tab manager, so
      // nothing here is trusted: every value is escaped, and the only links are
      // a search for the address and a new tab.
      if (page === 'error') {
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

        const remove = form.get('remove');
        if (remove) {
          store.removeBookmark(remove);
          // Keep the filter the user was reading, so the list comes back as it was.
          const query = (form.get('q') ?? '').trim();
          return redirect(internalUrl('bookmarks', query ? { q: query } : {}));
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
  registerInternalScheme,
  setAddonFilePicker,
  setBookmarksFilePicker,
};
