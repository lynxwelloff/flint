'use strict';

/**
 * Auto-update.
 *
 * Only active in a packaged build, and only from the feed electron-builder
 * baked into the app (`app-update.yml`). There is deliberately no environment
 * override: a feed URL that an environment variable can change is a feed an
 * attacker who can set environment variables can change too.
 *
 * Trust model: metadata is fetched over HTTPS and the payload is checked
 * against the sha512 in that metadata; macOS and Windows additionally verify
 * the installer signature. A Linux AppImage has no OS-level signature check —
 * the release signing plan in RELEASING.md covers that gap.
 */

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const brand = require('./brand');

let started = false;

/**
 * The feed URL this process is willing to use: HTTPS, no credentials, a host.
 * Anything else is refused rather than handed to the updater.
 *
 * @param {string} value
 * @returns {string} the normalised URL, or '' when it is not safe to use
 */
function safeFeedUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    return '';
  }
  if (url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (!url.hostname) return '';
  return url.href;
}

/**
 * True when the packaged app carries the feed electron-builder wrote.
 *
 * @param {{resourcesPath?: string, exists?: (path: string) => boolean}} [options]
 */
function hasFeed({ resourcesPath = process.resourcesPath, exists = fs.existsSync } = {}) {
  try {
    if (!resourcesPath) return false;
    return Boolean(exists(path.join(resourcesPath, 'app-update.yml')));
  } catch {
    return false;
  }
}

/**
 * Start checking the baked-in feed, and report a download or an install with
 * the same toast the rest of the chrome uses.
 *
 * `feedUrl` exists for tests and embedders; it must pass `safeFeedUrl`.
 * Production passes neither and uses the feed written at build time.
 *
 * @param {{notify?: (toast: {kind: string, message: string}) => void, feedUrl?: string}} [options]
 */
function setupUpdater({ notify = () => {}, feedUrl = '' } = {}) {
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
  autoUpdater.allowDowngrade = false;
  // NSIS installs the package it downloaded; its web-installer fallback fetches
  // a second executable at install time, which this release does not publish
  // and has no way to verify.
  autoUpdater.disableWebInstaller = true;

  const feed = safeFeedUrl(feedUrl);
  if (feedUrl && !feed) {
    console.warn(`[${brand.slug}] refused an update feed that is not HTTPS: ${feedUrl}`);
  } else if (feed) {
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

  if (!hasFeed() && !feed) {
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

module.exports = { hasFeed, safeFeedUrl, setupUpdater };
