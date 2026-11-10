'use strict';

/**
 * Fingerprint protection configuration.
 *
 * The page-side half lives in `src/preload/fingerprint.js`, which runs before a
 * page's own scripts and patches the APIs fingerprinters read. It has no IPC
 * surface of its own: it asks this process one question over a channel only a
 * preload can reach, and exposes nothing back to the page.
 *
 * The salt is per process, so the noise a page sees is stable for one browsing
 * session and different in the next one and on another Flint install. It is not
 * a secret from the page — nothing a page can measure can be — but it stops two
 * visits from being joined by a value the page controls.
 */

const crypto = require('node:crypto');
const { ipcMain } = require('electron');

const CHANNEL = 'flint:fingerprint-config';

/** One salt per run, not per page: a site sees a stable canvas within a session. */
const SALT = crypto.randomBytes(16).toString('hex');

/** @type {() => ({fingerprintProtection?: boolean} | null)} */
let settingsSource = () => null;

/** Called once from browser.js, so the channel reads the live settings. */
function setFingerprintSettingsSource(source) {
  settingsSource = typeof source === 'function' ? source : () => null;
}

/** What the preload asks for, and all it gets. */
function fingerprintConfig(settings = {}) {
  return {
    enabled: settings.fingerprintProtection !== false,
    salt: SALT,
  };
}

/**
 * Register the preload channel once for the process. A second window must not
 * add a second listener: `event.returnValue` is a single slot, and two listeners
 * would race to fill it.
 */
let registered = false;
function registerFingerprintChannel() {
  if (registered) return;
  registered = true;
  ipcMain.on(CHANNEL, (event) => {
    let settings = null;
    try {
      settings = settingsSource();
    } catch {
      settings = null;
    }
    event.returnValue = fingerprintConfig(settings ?? {});
  });
}

module.exports = {
  CHANNEL,
  fingerprintConfig,
  fingerprintSalt: SALT,
  registerFingerprintChannel,
  setFingerprintSettingsSource,
};
