'use strict';

/**
 * User-Agent reduction.
 *
 * Electron's default user agent is Chromium's with an `Electron/<version>`
 * token appended, and it carries the exact Chromium build:
 *
 *   Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)
 *   Chrome/156.0.8078.75 Electron/45.2.1 Safari/537.36
 *
 * Both parts are free fingerprinting entropy that no site needs. Chromium's own
 * UA reduction already freezes the build to `major.0.0.0`, so this does the same
 * and drops the engine token, keeping the platform the page uses for layout and
 * the major version sites use to choose a bundle. It is idempotent: applying it
 * to an already-reduced string changes nothing.
 */

/**
 * @param {string} userAgent
 * @returns {string}
 */
function reduceUserAgent(userAgent) {
  const agent = String(userAgent ?? '');
  if (!agent) return agent;

  return agent
    // The Electron runtime version is not part of any site's decision.
    .replace(/\s+Electron\/[\d.]+/gi, '')
    // Chromium's own reduction: keep the major, freeze the rest.
    .replace(/\b(Chrome|Chromium)\/(\d+)(?:[\d.]+)?/g, (_match, product, major) => `${product}/${major}.0.0.0`)
    // Removing a token can leave a double space behind.
    .replace(/\s{2,}/g, ' ')
    .trim();
}

module.exports = { reduceUserAgent };
