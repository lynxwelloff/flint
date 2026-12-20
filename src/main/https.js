'use strict';

/**
 * HTTPS upgrades.
 *
 * A browser that refuses broken certificates should not happily send the first
 * request of a page in the clear. Every top-level GET over `http://` is rewritten
 * to `https://` before it leaves the process, so the insecure request is never
 * sent at all.
 *
 * What is deliberately *not* upgraded: anything that is not a main-frame GET (a
 * form POST must never be replayed as a GET), and hosts that are not reachable
 * over HTTPS in practice — IP literals, `localhost`, `*.local`, single-label
 * intranet names — because hijacking a router's admin page to a TLS error helps
 * nobody.
 *
 * Two pieces of memory keep this from misbehaving:
 *   - a host whose HTTPS attempt failed is left alone for an hour, so the retry
 *     over plain HTTP is not immediately upgraded again;
 *   - a plain-HTTP request for a host upgraded moments ago means the server sent
 *     us back to HTTP, which is a loop unless it is honoured.
 *
 * Both are per host and bounded, and nothing here is persisted.
 */

const { hostFromUrl, isIpLiteral } = require('./policy');

const RETRY_AFTER_MS = 60 * 60 * 1000; // a failed host is left alone for an hour
const BOUNCE_WINDOW_MS = 30 * 1000; // https -> http this fast means "we only do http"
const TRUST_WINDOW_MS = 2 * 60 * 1000; // only a recent upgrade may be downgraded
const MAX_HOSTS = 400;

/** @type {Map<string, number>} host -> when HTTPS last failed */
const failures = new Map();
/** @type {Map<string, number>} host -> when we last upgraded a request */
const upgrades = new Map();

function remember(map, host, at) {
  map.set(host, at);
  if (map.size <= MAX_HOSTS) return;
  const oldest = [...map.entries()].sort((a, b) => a[1] - b[1])[0];
  if (oldest) map.delete(oldest[0]);
}

function bareHost(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

/**
 * Hosts where an HTTPS upgrade does more harm than good. Exported for the
 * settings copy and for tests; the rule is "would a browser-owned TLS error be
 * worse than plain HTTP here?".
 */
function isUpgradeExemptHost(value) {
  const host = bareHost(value);
  if (!host) return true;
  if (isIpLiteral(host)) return true; // routers, appliances, dev servers
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (/\.(local|internal|lan|home\.arpa)$/.test(host)) return true;
  if (!host.includes('.')) return true; // single-label intranet name
  return false;
}

/** `http://…` -> `https://…`, or '' when this URL should be left alone. */
function upgradeToHttps(value) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:') return '';
  if (isUpgradeExemptHost(parsed.hostname)) return '';

  const upgraded = new URL(parsed.href);
  upgraded.protocol = 'https:';
  if (upgraded.port === '80') upgraded.port = '';
  return upgraded.href === parsed.href ? '' : upgraded.href;
}

/**
 * Gate for the session's request pipeline: returns a URL to redirect the request
 * to, or '' to let it through untouched.
 */
function shouldUpgradeRequest(details, { enabled = true, now = Date.now() } = {}) {
  if (!enabled || !details) return '';
  if (details.resourceType !== 'mainFrame') return '';
  if (String(details.method ?? 'GET').toUpperCase() !== 'GET') return '';

  const target = upgradeToHttps(details.url);
  if (!target) return '';

  const host = hostFromUrl(target);
  if (!host) return '';

  const failedAt = failures.get(host);
  if (failedAt && now - failedAt < RETRY_AFTER_MS) return '';

  const upgradedAt = upgrades.get(host);
  if (upgradedAt && now - upgradedAt < BOUNCE_WINDOW_MS) {
    // We upgraded this host a moment ago and here is a fresh plain-HTTP request
    // for it: the site insists on HTTP. Stop bouncing.
    remember(failures, host, now);
    upgrades.delete(host);
    return '';
  }

  remember(upgrades, host, now);
  return target;
}

/**
 * A plain-HTTP address the user explicitly asked to open after a failed HTTPS
 * attempt. Records the host so the automatic upgrade leaves it alone for the
 * retry window, rather than bouncing straight back to the failed https URL.
 *
 * Only the error page's deliberate button calls this: a TLS failure alone never
 * downgrades a request, because an attacker who can block TLS could then force
 * every page onto plain HTTP.
 */
function plainHttpUrl(value, { now = Date.now() } = {}) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  if (parsed.username || parsed.password) return '';
  const host = hostFromUrl(parsed.href);
  if (!host) return '';
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'http:';
    if (parsed.port === '443') parsed.port = '';
  }
  remember(failures, host, now);
  upgrades.delete(host);
  return parsed.href;
}

/**
 * The engine could not open this https URL. Returns the plain-HTTP retry when the
 * host is one we upgraded ourselves, or '' when there is nothing to fall back to.
 *
 * Kept for callers that still offer a manual retry; the tab manager no longer
 * uses it to downgrade on its own.
 */
function noteHttpsFailure(value, { now = Date.now() } = {}) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:') return '';

  const host = hostFromUrl(parsed.href);
  const upgradedAt = host ? upgrades.get(host) : undefined;
  if (!host || upgradedAt === undefined) return '';
  if (now - upgradedAt >= TRUST_WINDOW_MS) return '';

  remember(failures, host, now);
  upgrades.delete(host);
  parsed.protocol = 'http:';
  return parsed.href;
}

/**
 * A certificate problem is a reason to stop, never a reason to fall back: TLS
 * failed on purpose. Chromium's certificate failures occupy -200..-299.
 */
function isCertificateError(code) {
  const value = Number(code) || 0;
  return value <= -200 && value > -300;
}

/** Test seam: forget every host. */
function resetHttpsMemory() {
  failures.clear();
  upgrades.clear();
}

module.exports = {
  isCertificateError,
  isUpgradeExemptHost,
  noteHttpsFailure,
  plainHttpUrl,
  resetHttpsMemory,
  shouldUpgradeRequest,
  upgradeToHttps,
};
