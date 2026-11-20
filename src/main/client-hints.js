'use strict';

/**
 * User-Agent Client Hints (`Sec-CH-UA*`).
 *
 * Chromium's network stack attaches these headers to every request before any
 * page script runs, so the fingerprint shield in `src/preload/fingerprint.js`
 * cannot reach them. A page that echoes its own request headers off its server
 * therefore learns the exact build, CPU architecture and OS version even when
 * `navigator.userAgentData` has been generalised — it can also compare the two
 * and see that they disagree.
 *
 * This module rewrites the request headers to the same generic profile the
 * shield presents: the engine's real major version (sites need it to choose a
 * bundle, and the user agent string already names it), the platform the user
 * agent already names, and nothing about the CPU, the OS version or the full
 * build. The rewrite is a pure function so the decision is tested without a
 * browser; `test/e2e.cjs` then proves the headers on the wire.
 */

/** Headers that name the build, the CPU or the OS version: removed entirely. */
const HIGH_ENTROPY_HINTS = new Set([
  'sec-ch-ua-arch',
  'sec-ch-ua-bitness',
  'sec-ch-ua-full-version',
  'sec-ch-ua-full-version-list',
  'sec-ch-ua-form-factors',
  'sec-ch-ua-model',
  'sec-ch-ua-platform-version',
  'sec-ch-ua-wow64',
]);

/** Headers this module sets itself; an incoming copy must not survive beside it. */
const REWRITTEN_HINTS = new Set(['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']);

/** Chromium's own fallback when the user agent names no version. */
const FALLBACK_MAJOR = '100';

/**
 * The platform name the shield reports: the same string `navigator.userAgentData`
 * answers with, derived from the user agent so the two cannot disagree.
 *
 * @param {string} userAgent
 * @returns {'Windows' | 'macOS' | 'Linux' | 'Chrome OS'}
 */
function clientHintPlatform(userAgent) {
  const agent = String(userAgent ?? '');
  if (/Windows/.test(agent)) return 'Windows';
  if (/Macintosh|Mac OS X/.test(agent)) return 'macOS';
  if (/CrOS/.test(agent)) return 'Chrome OS';
  return 'Linux';
}

/**
 * @param {string} userAgent
 * @returns {string}
 */
function clientHintMajor(userAgent) {
  const match = /Chrom(?:e|ium)\/(\d+)/.exec(String(userAgent ?? ''));
  return match ? match[1] : FALLBACK_MAJOR;
}

/**
 * The generic profile, in the exact brand order the shield returns, so a page
 * that compares the header with `navigator.userAgentData.brands` sees one story.
 *
 * @param {string} [userAgent]
 * @returns {{brands: string, mobile: string, platform: string, major: string}}
 */
function clientHintProfile(userAgent = '') {
  const major = clientHintMajor(userAgent);
  const platform = clientHintPlatform(userAgent);
  return {
    brands: `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not?A_Brand";v="8"`,
    mobile: '?0',
    platform: `"${platform}"`,
    major,
  };
}

/**
 * Rewrite one request's headers.
 *
 * Names are matched case-insensitively because Chromium does not promise a
 * case, and the rebuilt object carries each header once under the lowercase name
 * for the three this module controls. Everything unrelated is passed through
 * untouched, values and case included.
 *
 * @param {Record<string, string | string[]>} [headers]
 * @param {{userAgent?: string}} [options]
 * @returns {Record<string, string | string[]>}
 */
function generaliseClientHints(headers, { userAgent = '' } = {}) {
  const source = headers && typeof headers === 'object' ? headers : {};
  const profile = clientHintProfile(userAgent);
  /** @type {Record<string, string | string[]>} */
  const generalised = {};

  for (const [name, value] of Object.entries(source)) {
    const lower = name.toLowerCase();
    if (HIGH_ENTROPY_HINTS.has(lower) || REWRITTEN_HINTS.has(lower)) continue;
    generalised[name] = value;
  }

  generalised['sec-ch-ua'] = profile.brands;
  generalised['sec-ch-ua-mobile'] = profile.mobile;
  generalised['sec-ch-ua-platform'] = profile.platform;
  return generalised;
}

module.exports = {
  FALLBACK_MAJOR,
  HIGH_ENTROPY_HINTS,
  REWRITTEN_HINTS,
  clientHintMajor,
  clientHintPlatform,
  clientHintProfile,
  generaliseClientHints,
};
