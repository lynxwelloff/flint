'use strict';

/**
 * HTTP authentication policy.
 *
 * Chromium cancels every basic or digest authentication that nothing answers,
 * which is why a router or NAS behind a password could be reached but never
 * logged into. This is the policy half of the fix: what a prompt says, and what
 * counts as an answer. The prompt itself is drawn by the chrome, like a
 * permission question, so the page can neither draw it nor name another origin.
 */

const { hostFromUrl } = require('./policy');

const REALM_LIMIT = 120;
const USERNAME_LIMIT = 256;
const PASSWORD_LIMIT = 1024;

/**
 * The site and realm a `login` event is asking about, or `null` when there is
 * no honest question to ask.
 *
 * A proxy asking for credentials is not something this browser prompted for —
 * it never sets one — so it is refused rather than turned into a prompt with
 * no explanation.
 *
 * @param {{url?: string, authInfo?: Partial<import('electron').AuthInfo>}} [request]
 */
function describeAuth({ url = '', authInfo = {} } = {}) {
  if (!authInfo || authInfo.isProxy) return null;

  const host = hostFromUrl(url) || String(authInfo.host ?? '').toLowerCase();
  if (!host) return null;

  return {
    host,
    realm: String(authInfo.realm ?? '').trim().slice(0, REALM_LIMIT),
    scheme: String(authInfo.scheme ?? '').toLowerCase(),
    // Basic auth over plain http puts the password on the wire in base64. The
    // HTTPS upgrade normally prevents that, so it is worth saying when it did
    // not happen: an appliance on the local network is exactly the case.
    insecure: /^http:\/\//i.test(String(url)),
  };
}

/**
 * What to send back to Chromium: `{ username, password }`, or null to cancel.
 *
 * Both values cross a process boundary and were typed by a person, so they are
 * capped here rather than trusted. An empty pair is a cancel, not a login
 * attempt, because a prompt answered with nothing has not answered anything.
 */
function credentialsFrom(payload) {
  if (!payload || typeof payload !== 'object' || payload.cancel === true) return null;

  const username =
    typeof payload.username === 'string' ? payload.username.slice(0, USERNAME_LIMIT) : '';
  const password =
    typeof payload.password === 'string' ? payload.password.slice(0, PASSWORD_LIMIT) : '';
  if (!username && !password) return null;

  return { username, password };
}

module.exports = {
  PASSWORD_LIMIT,
  REALM_LIMIT,
  USERNAME_LIMIT,
  credentialsFrom,
  describeAuth,
};
