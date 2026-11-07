'use strict';

/**
 * Making Flint the default browser.
 *
 * There is no portable API for this. macOS and Windows register URL handlers
 * through Electron; Linux has no such call, so the answer is the desktop entry
 * `xdg-settings` points the http scheme at. Both are wrapped behind one small
 * object so the window code can ask two questions — "is this the default?" and
 * "make it so" — and so the reading half, which is a string comparison, can be
 * tested without a desktop session.
 *
 * `run` is injectable for the same reason: the unit suite has no `xdg-settings`
 * to run and should not need one to check what a given answer means.
 */

const { execFileSync } = require('node:child_process');

/** The desktop entry the deb, rpm and AppImage install. */
const DESKTOP_FILE = 'flint.desktop';

/** Schemes a browser owns. It is the default only when it has both. */
const SCHEMES = ['http', 'https'];

/** What `xdg-settings get default-web-browser` named, as a comparable value. */
function parseDesktopEntry(output) {
  const line =
    String(output ?? '')
      .split('\n')
      .map((entry) => entry.trim())
      .find(Boolean) ?? '';
  return line.toLowerCase();
}

/** True when that answer is this browser's own entry. */
function isFlintEntry(output) {
  const entry = parseDesktopEntry(output);
  return entry === DESKTOP_FILE || entry === 'flint';
}

/**
 * The platform's answer to "is Flint the default browser, and can it be made so".
 *
 * `setDefault` resolves to whether the change actually took effect: both
 * platforms can refuse it (Windows sends the user to Settings, a desktop can
 * ignore an entry it does not know), and reporting success we did not get would
 * leave the user wondering why links still open elsewhere.
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {import('electron').App | null} [options.app]
 * @param {(command: string, args: string[]) => {status?: number | null, stdout?: string}} [options.run]
 * @param {boolean} [options.isPackaged]
 */
function createDefaultBrowser({
  platform = process.platform,
  app = null,
  run,
  isPackaged = true,
} = {}) {
  const exec =
    run ??
    ((command, args) =>
      execFileSync(command, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      }));

  /** A probe that would rather have no answer than an exception. */
  const quiet = (fn) => {
    try {
      return fn();
    } catch {
      return '';
    }
  };

  if (platform === 'linux') {
    const xdgSettings = (args) => quiet(() => exec('xdg-settings', args));
    const xdgMime = (args) => quiet(() => exec('xdg-mime', args));

    const isDefault = async () => {
      const named = xdgSettings(['get', 'default-web-browser']);
      if (parseDesktopEntry(named)) return isFlintEntry(named);
      // A session without xdg-settings still records a handler in mimeapps.list.
      return isFlintEntry(xdgMime(['query', 'default', 'x-scheme-handler/http']));
    };

    const setDefault = async () => {
      // Pointing the desktop at an entry that is not installed would record a
      // default browser that cannot open anything, so an unpackaged build
      // refuses and the caller says to install Flint first.
      if (!isPackaged) return false;
      xdgSettings(['set', 'default-web-browser', DESKTOP_FILE]);
      // Some desktops ignore the desktop file but honour the scheme handler;
      // both name the same entry, so setting it again costs nothing.
      for (const scheme of SCHEMES) {
        xdgMime(['default', DESKTOP_FILE, `x-scheme-handler/${scheme}`]);
      }
      return isDefault();
    };

    return { canSet: isPackaged, isDefault, setDefault };
  }

  const isDefault = async () =>
    SCHEMES.every((scheme) => {
      try {
        return app?.isDefaultProtocolClient?.(scheme) === true;
      } catch {
        return false;
      }
    });

  const setDefault = async () => {
    if (!isPackaged) return false;
    for (const scheme of SCHEMES) {
      try {
        app?.setAsDefaultProtocolClient?.(scheme);
      } catch {
        // A platform that refuses one scheme may still take the other.
      }
    }
    return isDefault();
  };

  return { canSet: isPackaged, isDefault, setDefault };
}

module.exports = {
  DESKTOP_FILE,
  SCHEMES,
  createDefaultBrowser,
  isFlintEntry,
  parseDesktopEntry,
};
