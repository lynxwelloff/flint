'use strict';

/**
 * Flint security policy.
 *
 * Every decision about "is this URL allowed to load", "does this permission get
 * granted", and "is this download safe to save" lives here as a pure function so
 * it can be unit tested without Electron and audited in one place.
 */

const { domainToUnicode } = require('node:url');

const { scheme: INTERNAL_SCHEME } = require('./brand');

/** Schemes a content view is ever allowed to display. */
const CONTENT_SCHEMES = new Set(['http:', 'https:']);

/** Pages served by the internal protocol handler. */
const INTERNAL_PAGES = new Set([
  'newtab',
  'bookmarks',
  'history',
  'site',
  'sites',
  'addons',
  'settings',
  // Shown instead of a `data:` page when a load fails, so the address bar keeps
  // the address that failed, reload retries it, and the security indicator has
  // something truthful to say.
  'error',
  // Shown instead of a page whose host is on the phishing/malware list. The
  // address bar keeps the address, so the user can see what they were about to
  // open and still choose to go there.
  'blocked',
  // The first run's page: the two questions worth asking once — the bookmarks
  // kept elsewhere, and whether links from other apps should come here.
  'welcome',
  // What this build is made of: the version, the engine versions and where the
  // profile lives. The page a bug report asks for first.
  'about',
  // The short guide for the local AI assistant: start a model server, pick a
  // model, and test that it answers.
  'assistant',
  // Confirmation for removing Flint's data, and the AppImage when the
  // installer put it there.
  'uninstall',
]);

/**
 * Permissions granted without asking. Everything else is denied outright:
 * no geolocation, no camera/mic, no notifications, no USB/HID/serial, no screen
 * capture, no MIDI, no external protocol launches.
 */
const PERMISSION_ALLOWLIST = new Set([
  'fullscreen',
  'pointerLock',
  'clipboard-sanitized-write',
]);

/**
 * Permissions a user may opt into for a single site. Screen capture and device
 * access stay impossible: those are not worth a settings toggle.
 *
 * Location is not here. Electron's only location provider is Google's
 * geolocation web service behind a billed API key, so answering a page would
 * mean sending that page's request to Google on the user's behalf — the one
 * thing this browser does not do. There is no OS-backed provider to use
 * instead, and faking one in the page preload would need the page-to-browser
 * channel the browser forbids. So a location request is refused outright, like
 * USB access: a capability the engine cannot honour without phoning home is not
 * a setting the user is offered. A location grant stored by an older build is
 * ignored, and can still be revoked from `flint://sites`.
 */
const EXCEPTION_PERMISSIONS = new Set(['media', 'notifications', 'midi']);

/**
 * Extensions that are executed by the OS (or carry macros / installers).
 *
 * Includes the shortcut and package formats a file manager runs on
 * double-click, which is narrower than "opens in some application": a `.desktop`
 * entry, `.command` script, `.scf` or `.url` file and the platform installers
 * are all ways to turn one downloaded file into code execution.
 */
const DANGEROUS_EXTENSIONS = new Set([
  'apk', 'app', 'appimage', 'appx', 'appxbundle', 'bash', 'bat', 'bin', 'cmd',
  'com', 'command', 'cpl', 'deb', 'desktop', 'dmg', 'exe', 'flatpak',
  'flatpakref', 'gadget', 'hta', 'img', 'iso', 'jar', 'js', 'jse', 'ksh',
  'lnk', 'mpkg', 'msi', 'msix', 'msixbundle', 'msp', 'pif', 'pkg', 'ps1',
  'ps1xml', 'psm1', 'reg', 'rpm', 'run', 'scf', 'scr', 'sh', 'shar', 'snap',
  'url', 'vbe', 'vbs', 'vbscript', 'webloc', 'ws', 'wsf', 'wsh', 'xll',
  // Execution vectors that do not look like programs until they are opened:
  // MMC consoles, ClickOnce deployments, Java Web Start, AIR installers, pinned
  // sites, Windows settings/search shortcuts and the diagnostics cab.
  'msc', 'application', 'appref-ms', 'jnlp', 'air', 'website',
  'settingcontent-ms', 'search-ms', 'diagcab',
  // Office documents that run macros without being macro-enabled by suffix.
  'docm', 'dotm', 'xlsm', 'xltm', 'pptm', 'potm', 'ppam', 'sldm',
  'xla', 'xlam', 'wll', 'dot',
]);

/** Search engines the address bar can send queries to. `%s` is the query. */
const SEARCH_ENGINES = {
  duckduckgo: { label: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
  startpage: { label: 'Startpage', template: 'https://www.startpage.com/sp/search?query=%s' },
  brave: { label: 'Brave Search', template: 'https://search.brave.com/search?q=%s' },
  google: { label: 'Google', template: 'https://www.google.com/search?q=%s' },
};

const DEFAULT_SEARCH_ENGINE = 'duckduckgo';

/** True only for plain http(s) URLs, and only when they parse cleanly. */
function isWebUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!CONTENT_SCHEMES.has(url.protocol)) return false;
  // A URL with credentials in it is a phishing pattern; never render it as-is.
  if (url.username || url.password) return false;
  return true;
}

function hostFromUrl(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Scripts that can imitate Latin letters convincingly. A hostname mixing Latin
 * with one of these is the classic homograph attack (`аpple.com` with a Cyrillic
 * `а`), so the address bar flags it instead of quietly showing something the
 * user will read as the real site.
 */
const CONFUSABLE_SCRIPTS = [
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Hebrew}/u,
  /\p{Script=Cherokee}/u,
];
const LATIN = /\p{Script=Latin}/u;
const ANY_LETTER = /\p{L}/u;

/**
 * Classify a hostname for the address bar.
 *
 * Returns `'homograph'` when the decoded name mixes Latin with a confusable
 * script, `'non-latin'` when it is entirely in another script (legitimate for
 * many registries), otherwise `null`. Hostnames are always displayed in their
 * punycode form, so the warning is a second signal rather than the only one.
 */
function hostRisk(host) {
  const ascii = String(host ?? '').trim().toLowerCase();
  if (!ascii || !ANY_LETTER.test(ascii)) return null;

  let decoded = ascii;
  try {
    decoded = domainToUnicode(ascii);
  } catch {
    decoded = ascii;
  }

  if (!ANY_LETTER.test(decoded)) return null;
  const hasLatin = LATIN.test(decoded);
  const hasConfusable = CONFUSABLE_SCRIPTS.some((script) => script.test(decoded));

  if (hasLatin && hasConfusable) return 'homograph';
  if (!hasLatin) return 'non-latin';
  return null;
}

// ---------- internal pages ----------

function internalUrl(page, params = {}) {
  if (!INTERNAL_PAGES.has(page)) throw new Error(`unknown internal page: ${page}`);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    query.set(key, String(value));
  }
  const suffix = query.toString();
  return `${INTERNAL_SCHEME}://${page}${suffix ? `?${suffix}` : ''}`;
}

/** Parse a flint:// URL. Returns null for anything not an internal page. */
function parseInternalUrl(value) {
  if (typeof value !== 'string' || !value.toLowerCase().startsWith(`${INTERNAL_SCHEME}:`)) {
    return null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== `${INTERNAL_SCHEME}:`) return null;
  if (!INTERNAL_PAGES.has(url.hostname)) return null;
  return { page: url.hostname, params: url.searchParams };
}

function isInternalUrl(value) {
  return parseInternalUrl(value) !== null;
}

/**
 * URLs the tab loader will accept (main process is trusted to call this).
 *
 * `data:` is not one of them. Nothing in the browser produces such a URL — the
 * address bar turns one into a search and a page cannot navigate to one — so
 * allowing it here only widened what a saved profile or a closed-tab record
 * could ask a tab to display. A `data:` page has no origin to hold responsible.
 */
function canLoadInTab(value) {
  return isWebUrl(value) || isInternalUrl(value);
}

/**
 * Gate used by `will-navigate` / `will-redirect` / `setWindowOpenHandler` for
 * navigations a *page* initiated.
 *
 * Web URLs are always fine. Internal pages are only reachable from another
 * internal page, so a website cannot bounce the user into flint://settings.
 * Address-bar navigation is trusted and goes through `canLoadInTab` instead.
 */
function isAllowedContentNavigation(value, { currentUrl = '' } = {}) {
  if (isWebUrl(value)) return true;
  if (!parseInternalUrl(value)) return false;
  return parseInternalUrl(currentUrl) !== null;
}

/**
 * A request that must not reach the internal scheme.
 *
 * An internal page's actions are ordinary links (`flint://history?clear=1`,
 * `flint://addons?install=…`, `flint://settings?dns=off`), which is what makes
 * the scheme work without a bridge. Chromium refuses a form submission or a
 * `fetch` to it, and security.js blocks top-level navigations and `window.open`
 * — but a page *can* point an `<img>` or an `<iframe>` at it, and that request
 * reaches the protocol handler and runs whatever the URL names. Only a
 * top-level navigation is a user opening a page, so everything else is refused
 * before it is sent.
 */
function isInternalSubresourceRequest(value, resourceType) {
  if (!parseInternalUrl(value)) return false;
  return resourceType !== 'mainFrame';
}

/**
 * A user-supplied search URL: https only (a query must never travel in clear),
 * exactly one `%s` to put it in, and no credentials smuggled into the URL. The
 * template is what the address bar, the error page and the settings hint all
 * build from, so it is validated once and rejected whole rather than patched up.
 */
function isSearchTemplate(value) {
  const text = String(value ?? '').trim();
  if (!/^https:\/\//i.test(text)) return false;
  if (/\s/.test(text)) return false;
  if (text.split('%s').length !== 2) return false;
  try {
    const probe = new URL(text.replace('%s', 'flint'));
    if (probe.protocol !== 'https:') return false;
    if (probe.username || probe.password) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * The URL for a search query. `engine` is one of the presets, or `custom` with a
 * template that passed `isSearchTemplate`; anything else falls back to the
 * default engine rather than searching nowhere.
 */
function searchUrl(query, engine = DEFAULT_SEARCH_ENGINE, template = '') {
  if (engine === 'custom' && isSearchTemplate(template)) {
    return String(template).trim().replace('%s', encodeURIComponent(query));
  }
  const chosen = SEARCH_ENGINES[engine] ?? SEARCH_ENGINES[DEFAULT_SEARCH_ENGINE];
  return chosen.template.replace('%s', encodeURIComponent(query));
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i;

const IPV4_LITERAL = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_LITERAL = /^[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}$/i;

/**
 * True for an IP address written as one (brackets allowed, as URLs require for
 * IPv6). Used by the address bar, which navigates to these, and by the HTTPS
 * upgrade, which leaves them alone.
 */
function isIpLiteral(value) {
  const host = String(value ?? '').replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (IPV4_LITERAL.test(host)) return host.split('.').every((part) => Number(part) <= 255);
  return host.includes(':') && IPV6_LITERAL.test(host);
}

/**
 * `192.168.1.1`, `10.0.0.5:8080`, `192.168.1.1/admin` — routers, appliances and
 * dev servers. These are a place to go, never a thing to search for.
 */
function parseIpAddressInput(input) {
  const match =
    /^(\[[0-9a-fA-F:.]+\]|[0-9]{1,3}(?:\.[0-9]{1,3}){3})(?::(\d{1,5}))?([/?#].*)?$/.exec(
      input,
    );
  if (!match) return '';

  const host = match[1];
  if (!isIpLiteral(host)) return '';
  if (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535)) return '';

  const port = match[2] ? `:${Number(match[2])}` : '';
  return `http://${host.toLowerCase()}${port}${match[3] ?? ''}`;
}

function isLikelyHost(input) {
  if (/\s/.test(input)) return false;
  const withoutPath = input.split(/[/?#]/, 1)[0];
  const host = withoutPath.split(':')[0];
  if (!host.includes('.')) return false;
  if (host.length > 253) return false;
  return /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}]{2,}$/u.test(host);
}

/**
 * Turn whatever the user typed into a URL. Returns `null` for empty input.
 *
 * Never returns a non-web, non-internal scheme: `javascript:`, `file:`, `data:`
 * and friends typed into the address bar are treated as search terms, so the
 * address bar itself cannot be used to execute script or read local files.
 */
function resolveAddressInput(raw, { engine = DEFAULT_SEARCH_ENGINE, template = '' } = {}) {
  const search = (query) => searchUrl(query, engine, template);
  const input = String(raw ?? '').trim();
  if (!input) return null;

  // Internal pages are addressable by name.
  const internal = new RegExp(`^${INTERNAL_SCHEME}:/{0,2}([^/?#]+)(.*)$`, 'i').exec(input);
  if (internal) {
    const page = internal[1].toLowerCase();
    if (INTERNAL_PAGES.has(page)) {
      return internalUrl(page, Object.fromEntries(new URLSearchParams(internal[2].replace(/^\?/, ''))));
    }
    return search(input);
  }

  // Explicit http(s) URL: honour it, including an intentional http://.
  const explicit = /^(?:https?:\/\/)[^\s]+$/i.exec(input);
  if (explicit) {
    try {
      const url = new URL(explicit[0]);
      if (isWebUrl(url.href)) return url.href;
    } catch {
      /* fall through to search */
    }
    return search(input);
  }

  // An IP address is an address, not a query. Plain http, because that is what
  // appliances, printers, NAS boxes and dev servers actually serve. An IPv6
  // literal is bracketed when it carries a port or path, so its host is the
  // bracketed part whole — splitting at the first colon would leave `[` and
  // send a perfectly good address to the search engine.
  const authority = input.split(/[/?#]/, 1)[0];
  const bracket = authority.startsWith('[') ? authority.indexOf(']') : -1;
  const literalHost = bracket > 0 ? authority.slice(0, bracket + 1) : authority.split(':')[0];
  if (isIpLiteral(literalHost)) {
    const address = parseIpAddressInput(input);
    if (address) return address;
  }

  // Loopback hosts are almost always development servers over plain http.
  // Checked before the scheme test because `localhost:3000` parses like a scheme.
  if (LOOPBACK.test(input)) return 'http://' + input;

  // Bare hostname -> HTTPS first. This is the default for everything typed.
  if (isLikelyHost(input)) {
    const candidate = 'https://' + input;
    try {
      const url = new URL(candidate);
      if (isWebUrl(url.href)) return url.href;
    } catch {
      /* not a real host, search for it */
    }
  }

  // Any other scheme (javascript:, data:, file:, chrome:, ...) is not navigable.
  return search(input);
}

/**
 * The address in a command line, if there is one.
 *
 * A desktop entry for a browser is launched with the link as an argument, so
 * `flint https://example.com/` and a click on "open with Flint" have to land on
 * that page. Only an http(s) address or an internal page qualifies: the app
 * path, `--dev` and the switches a launcher may add are ignored rather than
 * navigated to.
 */
function urlFromArgs(args = []) {
  for (const arg of args) {
    const value = String(arg ?? '').trim();
    if (!value || value.startsWith('-')) continue;
    if (isWebUrl(value)) return value;
    if (parseInternalUrl(value)) return value;
  }
  return '';
}

/** Compact form for the address bar. */
function displayUrl(value) {
  if (!value || typeof value !== 'string') return '';

  if (value.startsWith(`${INTERNAL_SCHEME}:`)) {
    const internal = parseInternalUrl(value);
    if (!internal || internal.page === 'newtab') return '';
    // Chromium normalises standard schemes to a trailing slash; showing
    // `flint://settings/` in the address bar is noise.
    return value.replace(/\/$/, '');
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (!CONTENT_SCHEMES.has(url.protocol)) return '';
  const host = url.host;
  const rest = url.pathname === '/' ? '' : url.pathname;
  const query = url.search + (url.hash || '');
  return host + rest + query;
}

function decidePermission(permission, sitePermissions = null) {
  if (PERMISSION_ALLOWLIST.has(permission)) return true;
  if (
    sitePermissions &&
    EXCEPTION_PERMISSIONS.has(permission) &&
    sitePermissions[permission] === 'allow'
  ) {
    return true;
  }
  return false;
}

/**
 * Zoom steps, Chromium-style: a step up from 100% is 110%, and the sequence is
 * reversible, so `Ctrl`+`-` always undoes `Ctrl`+`+` exactly.
 */
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

function clampZoom(factor) {
  const value = Number(factor);
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 1000) / 1000));
}

/** Next zoom step in the given direction (any positive number zooms in). */
function stepZoom(factor, direction) {
  const current = clampZoom(factor);
  if (direction > 0) return ZOOM_STEPS.find((step) => step > current + 0.001) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((step) => step < current - 0.001) ?? MIN_ZOOM;
}

function formatZoom(factor) {
  return `${Math.round(clampZoom(factor) * 100)}%`;
}

/** Reduce an arbitrary download filename to a safe basename. */
function normalizeDownloadName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() || 'download';
  // Strip control characters, leading dots and characters Windows rejects.
  // Bidi overrides go too: `invoice\u202Efdp.exe` is shown — and saved — with an
  // extension that reads backwards, which is the "looks like a PDF, is an EXE"
  // trick one layer below the magic-byte check.
  const cleaned = base
    .replace(/\p{Cc}/gu, '')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^\.+/, '')
    // Windows silently drops trailing dots and spaces when it creates a file,
    // so `setup.exe.` would land as `setup.exe` while the extension check saw
    // an empty suffix. Normalise here, before anything decides what it is.
    .replace(/[. ]+$/, '');
  const clipped = cleaned.slice(0, 120);
  return clipped || 'download';
}

/** True when saving the file would hand the OS an executable. */
function isDangerousDownload(name) {
  const base = normalizeDownloadName(name);
  const dot = base.lastIndexOf('.');
  if (dot < 1) return false;
  // Only the last suffix decides what the OS will do with the file. An earlier
  // dot is part of the name: `app.js.map` is a source map, not a script, and
  // `photo.app.png` is an image. A file that really is executable under such a
  // name is caught by the byte check after it lands, whatever it is called.
  return DANGEROUS_EXTENSIONS.has(base.slice(dot + 1).toLowerCase().trim());
}

module.exports = {
  CONTENT_SCHEMES,
  DEFAULT_SEARCH_ENGINE,
  SEARCH_ENGINES,
  DANGEROUS_EXTENSIONS,
  EXCEPTION_PERMISSIONS,
  INTERNAL_PAGES,
  INTERNAL_SCHEME,
  MAX_ZOOM,
  MIN_ZOOM,
  PERMISSION_ALLOWLIST,
  ZOOM_STEPS,
  canLoadInTab,
  clampZoom,
  decidePermission,
  displayUrl,
  formatZoom,
  hostFromUrl,
  hostRisk,
  internalUrl,
  isAllowedContentNavigation,
  isDangerousDownload,
  isInternalSubresourceRequest,
  isInternalUrl,
  isIpLiteral,
  isLikelyHost,
  isWebUrl,
  parseIpAddressInput,
  normalizeDownloadName,
  parseInternalUrl,
  resolveAddressInput,
  isSearchTemplate,
  searchUrl,
  stepZoom,
  urlFromArgs,
};
