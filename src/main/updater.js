'use strict';

/**
 * Auto-update.
 *
 * Only active in a packaged build. The feed comes from the `publish` config
 * baked in at build time, or from FLINT_UPDATE_URL at runtime. Without either,
 * the check fails quietly — an unpackaged checkout never phones home.
 *
 * Trust model: update metadata is fetched over HTTPS and the payload is checked
 * against the sha512 in that metadata; macOS and Windows additionally enforce
 * the installer signature. Linux AppImage has no OS-level signature check, so
 * publish from a feed you control.
 */

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const brand = require('./brand');

let started = false;

/** A feed exists only if the build baked one in or the user pointed us at one. */
function hasFeed() {
  if (process.env[brand.updateFeedEnv]) return true;
  try {
    return fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
  } catch {
    return false;
  }
}

/**
 * Start checking the configured feed, and report a download or an install with
 * the same toast the rest of the chrome uses.
 *
 * @param {{notify?: (toast: {kind: string, message: string}) => void}} [options]
 */
function setupUpdater({ notify = () => {} } = {}) {
  if (started || !app.isPackaged) return;
  started = true;

  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    console.warn(`[${brand.slug}] updater unavailable:`, error.message);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;

  const feed = process.env[brand.updateFeedEnv];
  if (feed) {
    try {
      autoUpdater.setFeedURL({ provider: 'generic', url: feed });
    } catch (error) {
      console.warn(`[${brand.slug}] invalid update feed:`, error.message);
    }
  }

  autoUpdater.on('update-available', (info) => {
    notify({ kind: 'ok', message: `Downloading ${brand.name} ${info?.version ?? 'update'}…` });
  });

  autoUpdater.on('update-downloaded', (info) => {
    notify({
      kind: 'ok',
      message: `${brand.name} ${info?.version ?? 'update'} ready — restart to install`,
    });
  });

  if (!hasFeed()) {
    // A local `npm run dist` has no publisher config; do not try to phone home.
    console.log(`[${brand.slug}] no update feed configured, skipping update check`);
    return;
  }

  autoUpdater.on('error', (error) => {
    console.warn(`[${brand.slug}] update check failed:`, error?.message ?? error);
  });

  autoUpdater.checkForUpdates().catch((error) => {
    console.warn(`[${brand.slug}] update check unavailable:`, error?.message ?? error);
  });
}

module.exports = { hasFeed, setupUpdater };
