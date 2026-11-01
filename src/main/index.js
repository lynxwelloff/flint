'use strict';

const { app } = require('electron');

const brand = require('./brand');

// Force the Chromium sandbox on for every renderer, including our own UI.
// Must be called before the app is ready.
app.enableSandbox();

// Do not leak local/private IP addresses through WebRTC ICE candidates.
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'default_public_interface_only');

// Flint is a single-instance application; new windows are created in-process.
if (!app.requestSingleInstanceLock()) {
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
    openWindow,
    windowCount,
  } = require('./browser');
  const { warmBlocker } = require('./blocker');
  const { rejectInvalidCertificates } = require('./security');
  const { setupUpdater } = require('./updater');

  // A page with a broken, expired, misissued or self-signed certificate is never
  // rendered, whatever the user clicks.
  rejectInvalidCertificates(app);

  // Defence in depth: no WebContents in this process may host a <webview>.
  app.on('web-contents-created', (_event, webContents) => {
    webContents.on('will-attach-webview', (event) => event.preventDefault());
  });

  app.on('second-instance', () => focusExistingWindow());

  app.on('window-all-closed', () => {
    flushStore();
    app.quit();
  });

  app.on('before-quit', () => flushStore());

  app.on('activate', () => {
    if (!windowCount()) {
      openWindow({ show: true }).catch((error) =>
        console.error(`[${brand.slug}] window failed:`, error),
      );
    } else {
      focusExistingWindow();
    }
  });

  app
    .whenReady()
    .then(async () => {
      // Theme and resolver policy first: the window should open already styled
      // and already resolving through the configured path.
      applySettings(getStore().settings());
      // Parse the filter lists while the window is being built, not after it.
      warmBlocker(app.getPath('userData'));
      setupUpdater({ notify: (toast) => broadcast('chrome:toast', toast) });
      await openWindow({ show: true });
    })
    .catch((error) => {
      console.error(`[${brand.slug}] failed to start:`, error);
      app.quit();
    });
}
