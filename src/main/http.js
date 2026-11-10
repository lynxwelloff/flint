'use strict';

/**
 * The browser's own fetch, for requests the browser makes on its own behalf.
 *
 * Node's global fetch resolves with the system resolver and knows nothing about
 * the session's proxy or DoH configuration. Background reputation lists should
 * use the Chromium network stack instead, so the same resolver and proxy rules
 * apply as for a page. Tests inject their own transport, so the Electron branch
 * is only reached in the app.
 */
function browserFetch(url, options = {}) {
  let fetcher = null;
  try {
    const electron = require('electron');
    fetcher = electron?.net?.fetch;
  } catch {
    /* plain Node: fall back to the global fetch below */
  }
  const run = typeof fetcher === 'function' ? fetcher : fetch;
  // None of these requests has any business carrying a site cookie.
  return run(url, { credentials: 'omit', ...options });
}

module.exports = { browserFetch };
