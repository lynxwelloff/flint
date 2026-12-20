'use strict';

/**
 * Process and session hardening.
 *
 * Rules enforced here for every web content in the browser:
 *   - sandboxed renderer, no Node, isolated context; the only page preload is
 *     the fixed fingerprint shield, which exposes no bridge
 *   - no <webview>, no WebSQL, no drag-and-drop navigation, no mixed content
 *   - every permission denied unless policy.js allowlists it or the user has
 *     explicitly allowed it for that exact site
 *   - all window opens intercepted and routed back through the tab manager
 *   - navigation to anything but http(s)/internal pages cancelled
 *   - `Sec-CH-UA*` request headers generalised before the request is sent
 */

const {
  EXCEPTION_PERMISSIONS,
  decidePermission,
  hostFromUrl,
  isAllowedContentNavigation,
  isInternalUrl,
} = require('./policy');
const { generaliseClientHints } = require('./client-hints');
const { reduceUserAgent } = require('./user-agent');

/**
 * webPreferences shared by page content and by the browser chrome.
 *
 * @param {import('electron').WebPreferences} [overrides]
 * @returns {import('electron').WebPreferences}
 */
function secureWebPreferences(overrides = {}) {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    enableWebSQL: false,
    safeDialogs: true,
    safeDialogsMessage: 'This page is showing dialogs too often.',
    spellcheck: false,
    navigateOnDragDrop: false,
    backgroundThrottling: true,
    autoplayPolicy: 'document-user-activation-required',
    v8CacheOptions: 'code',
    // Chromium's PDF reader is a plugin document. Without this a PDF opened in
    // a tab is a blank page that is neither rendered nor downloaded, so the one
    // plugin allowed here is the one that makes a link to a PDF work at all. It
    // runs in the same sandbox as any other page.
    plugins: true,
    ...overrides,
  };
}

/**
 * Chromium features that ask Google for page and form metadata on their own:
 * autofill server communication, connection/optimisation hints, and the
 * translation service (which uploads page text). None of them is triggered by
 * anything the user did, so a browser whose whole pitch is local-only browsing
 * switches them off. Feature names Chromium does not know are ignored.
 */
const TELEMETRY_FEATURES = [
  'AutofillServerCommunication',
  'OptimizationHints',
  'OptimizationHintsFetching',
  'OptimizationGuideModelDownloading',
  'Translate',
  // Privacy Sandbox features that keep state or talk to Google for ad topics,
  // attribution and interest groups.
  'BrowsingTopics',
  'InterestGroupStorage',
  'Fledge',
  'AttributionReporting',
  'PrivateAggregationApi',
  'SharedStorageAPI',
  'TrustTokens',
  'PrivacySandboxSettings4',
  // Cast and media-router discovery traffic, which broadcasts on the network.
  'MediaRouter',
  'DialMediaRouteProvider',
  'CastMediaRouteProvider',
  'GlobalMediaControlsCastStartStop',
  // Chromium's own time and Safe Browsing lookups: Flint has its own lists.
  'NetworkTimeServiceQuerying',
  'SafeBrowsing',
];

/** Must be called before `app.whenReady()`. */
function disableTelemetryFeatures(application) {
  application.commandLine.appendSwitch('disable-features', TELEMETRY_FEATURES.join(','));
}

/**
 * Chromium switches that cut background requests and click tracking. Must be
 * called before `app.whenReady()`.
 */
function applyPrivacySwitches(application) {
  // No hyperlink auditing: <a ping> sends a POST that tells a tracker which link
  // was clicked.
  application.commandLine.appendSwitch('no-pings');
  // Chromium's own background networking (component updates, connectivity and
  // captive-portal probes, network time, Safe Browsing and the rest).
  application.commandLine.appendSwitch('disable-background-networking');
  application.commandLine.appendSwitch('disable-domain-reliability');
  application.commandLine.appendSwitch('disable-client-side-phishing-detection');
  application.commandLine.appendSwitch('disable-component-update');
  application.commandLine.appendSwitch('disable-default-apps');
}

/**
 * Chromium keeps two different sites in one renderer process unless strict site
 * isolation is switched on, and Electron does not switch it on for you. The
 * browser already gives every tab its own process; this is what makes a
 * third-party frame a process of its own too, so a script on one site cannot
 * read another site's DOM out of a shared address space. A renderer compromised
 * by one page then also cannot touch a page from another site.
 *
 * Must be called before `app.whenReady()`.
 */
function enableSiteIsolation(application) {
  application.commandLine.appendSwitch('site-per-process');
}

/**
 * Sessions whose request headers are already rewritten. `hardenSession` runs
 * twice on the chrome partition (the toolbar and the vertical rail share it),
 * and a second listener on the same session would be installed for nothing.
 */
const clientHintSessions = new WeakSet();

/**
 * Attach the header rewrite to one session.
 *
 * Chromium's network stack adds `Sec-CH-UA*` after page script has had its say,
 * so this is the only place they can be generalised. The user agent is read from
 * the session itself, which is what the shield sees too, so the header and
 * `navigator.userAgentData` cannot drift apart.
 *
 * @param {import('electron').Session} ses
 */
function installClientHintGuard(ses) {
  if (clientHintSessions.has(ses)) return;
  clientHintSessions.add(ses);

  let userAgent = '';
  try {
    userAgent = ses.getUserAgent() || '';
  } catch {
    userAgent = '';
  }

  ses.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    try {
      callback({
        requestHeaders: generaliseClientHints(details.requestHeaders, { userAgent }),
      });
    } catch {
      // A request that cannot be rebuilt is sent with Chromium's own headers
      // rather than being cancelled; blocking it would break the page, and a
      // hint header is a privacy cost, not a safety one.
      callback({});
    }
  });
}

/**
 * `permissionsForSite(host)` returns the stored exceptions for one host, e.g.
 * `{ media: 'allow' }`. It must be synchronous: Chromium asks for permission
 * decisions without waiting.
 *
 * `requestPermission({ webContents, permission, details })` is asked, and may
 * answer later, only for the permissions a user is allowed to grant (camera,
 * microphone, notifications, MIDI). Location is not among them: Electron has no
 * provider for it that does not send the request to Google, so it is refused
 * without a prompt. Without this callback those permissions stay denied.
 *
 * @param {import('electron').Session} ses
 * @param {object} [options]
 * @param {(host: string) => (object | null)} [options.permissionsForSite]
 * @param {((request: {webContents: import('electron').WebContents, permission: string, details: object}) => Promise<boolean>) | null} [options.requestPermission]
 * @param {boolean} [options.spellcheck]
 * @param {boolean} [options.clientHints]
 * @param {Console} [options.log]
 */
function hardenSession(
  ses,
  {
    permissionsForSite = () => null,
    requestPermission = null,
    spellcheck = false,
    clientHints = true,
    log = console,
  } = {},
) {
  const exceptionsFor = (url) => {
    try {
      return permissionsForSite(hostFromUrl(url));
    } catch (error) {
      log.warn?.(`[flint] permission lookup failed: ${error.message}`);
      return null;
    }
  };

  // Pages opt into spelling in their webPreferences; this is the live switch
  // that can turn dictionaries off without rebuilding every tab.
  ses.setSpellCheckerEnabled(Boolean(spellcheck));
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const url = details?.requestingUrl || webContents?.getURL?.() || '';
    if (decidePermission(permission, exceptionsFor(url))) return callback(true);

    // A permission that cannot be granted at all is refused without asking, so
    // no prompt can talk the user into turning on a device.
    if (!requestPermission || !EXCEPTION_PERMISSIONS.has(permission)) {
      log.info?.(`[flint] denied permission: ${permission}`);
      return callback(false);
    }

    let answered = false;
    const answer = (granted) => {
      if (answered) return;
      answered = true;
      callback(Boolean(granted));
    };
    Promise.resolve(requestPermission({ webContents, permission, details }))
      .then(answer)
      .catch(() => answer(false));
  });
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const url = requestingOrigin || webContents?.getURL?.() || '';
    return decidePermission(permission, exceptionsFor(url));
  });
  ses.setDevicePermissionHandler(() => false); // no USB/HID/serial device access
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({})); // no screen capture

  // Chromium's default agent names the Electron runtime and the exact build.
  // Reduce it before the hint guard reads the agent back, so the header, the
  // hints and `navigator.userAgent` tell the page one story.
  try {
    ses.setUserAgent(reduceUserAgent(ses.getUserAgent() || ''));
  } catch (error) {
    log.warn?.(`[flint] could not reduce the user agent: ${error.message}`);
  }

  // Identity headers travel before any page code: generalise them on the way
  // out, always, because they are invisible to the page-side toggle and name
  // the build, the CPU and the OS version on their own.
  if (clientHints) installClientHintGuard(ses);
}

/**
 * Apply the navigation / window-open policy to one page WebContents.
 * `openInNewTab(url, { background })` is called instead of allowing window.open.
 *
 * @param {import('electron').WebContents} webContents
 * @param {object} [options]
 * @param {(url: string, options?: {background?: boolean}) => void} [options.openInNewTab]
 * @param {() => boolean} [options.isTrustedInternalNavigation]
 * @param {Console} [options.log]
 */
function hardenContent(
  webContents,
  { openInNewTab, isTrustedInternalNavigation = () => false, log = console } = {},
) {
  webContents.setWindowOpenHandler(({ url, disposition, features }) => {
    // Pages cannot size, position or parent their own windows.
    void features;
    if (isAllowedContentNavigation(url)) {
      openInNewTab?.(url, { background: disposition === 'background-tab' });
    } else {
      log.info?.(`[flint] blocked window.open to ${url}`);
    }
    return { action: 'deny' };
  });

  webContents.on('will-attach-webview', (event) => event.preventDefault());

  webContents.on('will-navigate', (event, url) => {
    if (!isAllowedContentNavigation(url, { currentUrl: webContents.getURL() })) {
      event.preventDefault();
      log.info?.(`[flint] blocked navigation to ${url}`);
    }
  });

  webContents.on('will-redirect', (event, url) => {
    if (isAllowedContentNavigation(url, { currentUrl: webContents.getURL() })) return;

    // An internal page answers an action with a 302 back to a clean URL. That
    // redirect arrives before the page commits, so `getURL()` is still whatever
    // the tab showed before — possibly a web page. The tab manager marks the
    // navigation as one it started itself; a page-initiated redirect to flint://
    // has no such mark and stays blocked.
    if (isInternalUrl(url) && isTrustedInternalNavigation()) return;

    event.preventDefault();
    log.info?.(`[flint] blocked redirect to ${url}`);
  });

  // A page must never be able to replace the browser UI or spawn new windows.
  webContents.on('did-create-window', (child) => child.close());
}

/**
 * Never render a page whose certificate chain does not verify.
 * Registered on `app` in index.js (and in the e2e harness).
 */
function rejectInvalidCertificates(application, { log = console } = {}) {
  application.on('certificate-error', (event, _webContents, url, error, _certificate, callback) => {
    event.preventDefault();
    log.warn?.(`[flint] rejected certificate for ${url}: ${error}`);
    callback(false);
  });
}

module.exports = {
  TELEMETRY_FEATURES,
  applyPrivacySwitches,
  disableTelemetryFeatures,
  enableSiteIsolation,
  hardenContent,
  hardenSession,
  rejectInvalidCertificates,
  secureWebPreferences,
};
