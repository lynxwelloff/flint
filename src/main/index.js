'use strict';

const { app } = require('electron');

const brand = require('./brand');
const { initProfile } = require('./profiles');

// Force the Chromium sandbox on for every renderer, including our own UI.
// Must be called before the app is ready.
app.enableSandbox();

// Do not leak local/private IP addresses through WebRTC ICE candidates.
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'default_public_interface_only');

const { installErrorLog } = require('./error-log');

/**
 * Startup failures are exactly the ones a profile log has to catch, so the
 * handlers go in before a window exists. The directory is resolved when an
 * error happens, not here, because the profile path arrives with the app.
 *
 * A crash writes its entry, flushes the store if there is one, and exits; a
 * rejected promise is written down and the browser keeps running, because one
 * failed operation should not close every window.
 */
const { record: recordError } = installErrorLog({
  directory: () => app.getPath('userData'),
  exit: (code) => {
    try {
      require('./browser').flushStore();
    } catch {
      /* the crash may have happened before the store existed */
    }
    app.exit(code);
  },
});

/**
 * `--install` is the AppImage's missing install step: write the desktop entry
 * and icon the format does not add, then exit without a window. It runs before
 * the single-instance lock so it also works while Flint is already open.
 */
function installDesktopEntry() {
  app.whenReady().then(() => {
    const { installAppImage } = require('./desktop-entry');
    const written = installAppImage({
      appImagePath: process.env.APPIMAGE ?? '',
      appDir: process.env.APPDIR ?? '',
    });
    if (!written) {
      console.error(
        `[${brand.slug}] --install is for the AppImage only; a .deb or .rpm already adds this entry.`,
      );
      app.exit(1);
      return;
    }
    console.log(`[${brand.slug}] wrote ${written.entryPath}`);
    console.log(`[${brand.slug}] run it again if the AppImage moves; make it the default from the menu.`);
    app.exit(0);
  });
}

/**
 * `--uninstall` removes every Flint profile and cache, the menu entry and icon a
 * per-user AppImage install wrote, and the installed AppImage itself, then
 * exits without opening a window. A packaged `.deb`/`.rpm` is removed with its
 * package manager; the command prints that hint.
 */
function uninstallFromCommandLine() {
  app.whenReady().then(() => {
    const { scheduleRemovalAfterExit, uninstallFlint } = require('./uninstall');
    const report = uninstallFlint({
      appImagePath: process.env.APPIMAGE ?? '',
      packaged: app.isPackaged,
    });
    for (const item of report.removed) console.log(`[${brand.slug}] removed ${item}`);
    for (const item of report.failed) {
      console.error(`[${brand.slug}] could not remove ${item.path}: ${item.error}`);
    }
    if (report.leftAppImage) {
      console.log(
        `[${brand.slug}] the AppImage at ${report.appImagePath} was not installed with --install, so it was left in place`,
      );
    }
    if (report.packageHint) console.log(`[${brand.slug}] ${report.packageHint}`);
    if (report.removed.length === 0 && report.failed.length === 0) {
      console.log(`[${brand.slug}] nothing to remove; no Flint data or menu entry was found`);
    } else     if (report.failed.length === 0) {
      scheduleRemovalAfterExit(report);
      console.log(`[${brand.slug}] uninstalled; all Flint data was removed`);
    }
    app.exit(report.failed.length > 0 ? 1 : 0);
  });
}

const wantsInstall = process.argv.includes('--install');
const wantsUninstall = process.argv.includes('--uninstall');

// The profile is a userData directory, so it has to be chosen before Electron
// opens the single-instance lock, the store, or any session. `--install` and
// `--uninstall` do not open the profile.
if (!wantsInstall && !wantsUninstall) initProfile();

// Flint is a single-instance application per profile; new windows are created
// in-process. A second profile gets its own lock and can run beside this one.
if (wantsUninstall) {
  uninstallFromCommandLine();
} else if (wantsInstall) {
  installDesktopEntry();
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // The internal page scheme must be registered before `ready`.
  require('./internal').registerInternalScheme();

  const {
    applySettings,
    broadcast,
    flushStore,
    focusExistingWindow,
    getStore,
    openFromCommandLine,
    openWindow,
  } = require('./browser');
  const { warmBlocker } = require('./blocker');
  const { warmPhishingList } = require('./phishing');
  const { warmUnsafeUrlList } = require('./reputation');
  const { REFRESH_MS: SAFE_BROWSING_REFRESH_MS, warmSafeBrowsingPrefixes } = require('./safebrowsing');
  const {
    applyPrivacySwitches,
    disableTelemetryFeatures,
    enableSiteIsolation,
    rejectInvalidCertificates,
  } = require('./security');
  const { setupUpdater } = require('./updater');

  // Chromium reaches out to Google for autofill, hints and translation unless
  // those features are switched off. Must happen before the app is ready.
  disableTelemetryFeatures(app);
  // Turn off click pings and Chromium's own background network requests.
  applyPrivacySwitches(app);

  // Strict site isolation is not Chromium's default in Electron. Without it two
  // sites can share one renderer, which is a weaker promise than this browser
  // makes about tabs and frames.
  enableSiteIsolation(app);

  // A page with a broken, expired, misissued or self-signed certificate is never
  // rendered, whatever the user clicks.
  rejectInvalidCertificates(app);

  // Defence in depth: no WebContents in this process may host a <webview>.
  app.on('web-contents-created', (_event, webContents) => {
    webContents.on('will-attach-webview', (event) => event.preventDefault());
  });

  // A GPU or utility process dying is worth a line in the same log: it is the
  // kind of failure that otherwise shows up only as a browser that feels wrong.
  app.on('child-process-gone', (_event, details) => {
    if (!details || details.reason === 'clean-exit') return;
    recordError(
      'a child process ended',
      new Error(`${details.type}: ${details.reason}${details.exitCode ? ` (exit ${details.exitCode})` : ''}`),
    );
  });

  // A link opened while Flint is running arrives as a second launch: bring the
  // window forward and open the address it carried.
  app.on('second-instance', (_event, argv) => {
    focusExistingWindow();
    openFromCommandLine(argv);
  });

  app.on('window-all-closed', () => {
    flushStore();
    app.quit();
  });

  app.on('before-quit', () => flushStore());

  app
    .whenReady()
    .then(async () => {
      // Theme and resolver policy first: the window should open already styled
      // and already resolving through the configured path.
      applySettings(getStore().settings());
      // Parse the filter lists while the window is being built, not after it.
      warmBlocker(app.getPath('userData'), getStore().settings().adBlockingLists);
      // Load the cached phishing list; a refresh happens in the background and
      // never delays a window.
      warmPhishingList(app.getPath('userData'));
      // The URL list is a second, path-level reputation source; like the host
      // list it is read from cache and refreshed in the background.
      warmUnsafeUrlList(app.getPath('userData'));
      // Read the cached Safe Browsing prefix filter, and refresh it only when
      // a key is configured. With no key this loads nothing and makes no call.
      warmSafeBrowsingPrefixes(app.getPath('userData'));
      // Keep the filter current on a long-running window; with no key this is
      // a cheap no-op. The timer must not keep the process alive by itself.
      const safeBrowsingRefresh = setInterval(() => {
        warmSafeBrowsingPrefixes(app.getPath('userData'));
      }, SAFE_BROWSING_REFRESH_MS);
      safeBrowsingRefresh.unref?.();
      setupUpdater({ notify: (toast) => broadcast('chrome:toast', toast) });
      await openWindow({ show: true });
      // A desktop entry passes the link as `%U`; that URL is the reason the
      // browser started, so it is what the window should show.
      openFromCommandLine(process.argv.slice(1));
    })
    .catch((error) => {
      console.error(`[${brand.slug}] failed to start:`, error);
      app.quit();
    });
}
