'use strict';

/**
 * Tracker, ad and malware-domain blocking.
 *
 * This is the single biggest speed lever a browser shell actually has: a page
 * that requests 40 scripts instead of 180 paints sooner and executes far less
 * third-party code. The engine (Ghostery's adblocker, EasyList + EasyPrivacy and
 * friends) also acts as a security control by cutting off known tracking and
 * malvertising hosts before a request leaves the process.
 *
 * One engine is loaded per process and shared by every session (normal and
 * private), so opening a private window never re-downloads filter lists.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');

const brand = require('./brand');
const { isInternalSubresourceRequest, isInternalUrl } = require('./policy');

const PREBUILT_TIMEOUT_MS = 8000;

/**
 * Request types to inspect. `<all_urls>` does not match the internal scheme, so a
 * page's `<img>`/`<iframe>` pointing at `flint://` is only visible (and only
 * refusable) when the filter names the scheme too.
 */
const REQUEST_FILTER = { urls: ['<all_urls>', `${brand.scheme}://*/*`] };

/** Minimal offline fallback so a failed first run still blocks the worst hosts. */
const FALLBACK_FILTERS = [
  '||doubleclick.net^',
  '||googlesyndication.com^',
  '||googletagmanager.com^',
  '||google-analytics.com^',
  '||facebook.net^',
  '||connect.facebook.net^',
  '||scorecardresearch.com^',
  '||adnxs.com^',
  '||criteo.com^',
  '||taboola.com^',
  '||outbrain.com^',
  '||hotjar.com^',
  '||segment.io^',
  '||mixpanel.com^',
  '||amplitude.com^',
].join('\n');

/**
 * `@ghostery/adblocker-electron` registers these two IPC handlers on every
 * `enableBlockingInSession()` call and throws on a duplicate registration. They
 * resolve the frame from the IPC event itself, so one registration serves every
 * session: re-registering them for a new session is safe.
 */
const COSMETIC_HANDLERS = [
  '@ghostery/adblocker/inject-cosmetic-filters',
  '@ghostery/adblocker/is-mutation-observer-enabled',
];

let enginePromise = null;
let enabledSessions = 0;
const enabled = new WeakSet();
const sinks = new Set();

function loadEngine(cacheDir) {
  if (!enginePromise) enginePromise = buildEngine(cacheDir);
  return enginePromise;
}

/**
 * Start loading the engine during app startup, before the first window exists.
 * Filter lists come from the on-disk cache, but a cold start still has to parse
 * them; doing that while the window is being built means the first page a user
 * opens is already filtered instead of racing the loader.
 */
function warmBlocker(cacheDir) {
  loadEngine(cacheDir).catch((error) => {
    console.error(`[${brand.slug}] tracker engine warm-up failed:`, error);
  });
}

async function buildEngine(cacheDir) {
  const { ElectronBlocker } = require('@ghostery/adblocker-electron');

  const cachePath = cacheDir ? path.join(cacheDir, brand.blockerCacheFile) : undefined;
  const caching = cachePath
    ? {
        path: cachePath,
        read: async (file) => fs.promises.readFile(file),
        write: async (file, buffer) => {
          await fs.promises.mkdir(path.dirname(file), { recursive: true });
          await fs.promises.writeFile(file, buffer);
        },
      }
    : undefined;

  let blocker;
  try {
    blocker = await withTimeout(
      ElectronBlocker.fromPrebuiltAdsAndTracking(fetch, caching),
      PREBUILT_TIMEOUT_MS,
    );
  } catch (error) {
    console.warn('[flint] tracker lists unavailable, using fallback:', error.message);
    blocker = ElectronBlocker.parse(FALLBACK_FILTERS);
  }

  blocker.on('request-blocked', (request) => {
    for (const sink of sinks) {
      try {
        sink(request);
      } catch (error) {
        console.error('[flint] block sink failed:', error);
      }
    }
  });

  return blocker;
}

/**
 * Enable blocking on a session, loading the shared engine on first use.
 *
 * `isExcepted(details)` is consulted before the engine matches, which is how a
 * user can allow one blocked host on one site. Electron supports only one
 * `onBeforeRequest` listener per session, so this wrapper replaces the engine's
 * listener and delegates to it — the engine's own handler stays the source of
 * truth for everything that is not excepted.
 *
 * `onBefore(details)` may return a URL to redirect the request to before it is
 * sent (the HTTPS upgrade lives there). It runs first and, when it redirects,
 * the engine never sees the original request: the redirect is a new request and
 * goes through this same pipeline.
 */
async function installBlocker(
  ses,
  { cacheDir, isExcepted = () => false, onBefore = () => '', isEnabled = () => true } = {},
) {
  const blocker = await loadEngine(cacheDir);

  if (!enabled.has(ses)) {
    if (enabledSessions > 0) {
      for (const channel of COSMETIC_HANDLERS) ipcMain.removeHandler(channel);
    }
    blocker.enableBlockingInSession(ses);
    enabled.add(ses);
    enabledSessions += 1;
  }

  ses.webRequest.onBeforeRequest(REQUEST_FILTER, (details, callback) => {
    // The internal scheme is this process's own pages: there is nothing about
    // one for an ad filter to judge, and a subresource or subframe aimed at one
    // is a page trying to run an action behind the user's back — an `<img>` at
    // `flint://history?clear=1` reaches the protocol handler and clears history.
    // Only a top-level navigation, which security.js already gates, gets
    // through.
    if (isInternalUrl(details.url)) {
      callback(
        isInternalSubresourceRequest(details.url, details.resourceType) ? { cancel: true } : {},
      );
      return;
    }

    // Transport first: an upgraded request has to be the one the engine judges.
    try {
      const redirect = onBefore(details);
      if (redirect) {
        callback({ redirectURL: redirect });
        return;
      }
    } catch (error) {
      console.error('[flint] request pre-check failed:', error);
    }

    // Read at request time so turning the setting off applies to the next
    // request, without rebuilding the engine or re-registering the listener.
    try {
      if (!isEnabled()) {
        callback({});
        return;
      }
    } catch (error) {
      console.error('[flint] blocking setting check failed:', error);
    }

    try {
      if (isExcepted(details)) {
        callback({});
        return;
      }
    } catch (error) {
      console.error('[flint] exception check failed:', error);
    }
    blocker.onBeforeRequest(details, callback);
  });

  return blocker;
}

/**
 * Register a consumer for block events (one per browser window).
 * Returns an unsubscribe function.
 */
function registerBlockedSink(sink) {
  sinks.add(sink);
  return () => sinks.delete(sink);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

module.exports = { installBlocker, registerBlockedSink, warmBlocker };
