'use strict';

/**
 * Network policy for the whole browser.
 *
 * DNS is the one lookup that reveals every site you visit before any request is
 * made. Flint resolves through DNS-over-HTTPS, so the query is encrypted and
 * cannot be read or rewritten by the local network. Two independent resolvers
 * are configured; `secure` mode means a hijacked plaintext resolver cannot
 * answer.
 *
 * Trade-off: in `secure` mode a network that blocks both resolvers (captive
 * portals, some corporate proxies) cannot resolve anything. `automatic` falls
 * back to the system resolver; `off` disables DoH.
 */

const { app } = require('electron');

const brand = require('./brand');
const { DNS_MODES } = require('./settings');

const PROVIDERS = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/dns-query'];

/** An explicit environment value wins over the stored setting. */
function dnsMode(setting) {
  const fromEnv = String(process.env[brand.dnsModeEnv] ?? '').toLowerCase();
  if (DNS_MODES.includes(fromEnv)) return fromEnv;
  return DNS_MODES.includes(setting) ? setting : 'secure';
}

/**
 * Apply the resolver configuration. Safe to call again when the mode changes.
 *
 * @param {{mode?: string, log?: Console}} [options]
 */
function configureEncryptedDns({ mode, log = console } = {}) {
  const resolved = dnsMode(mode);

  if (resolved === 'off') {
    try {
      app.configureHostResolver({ secureDnsMode: 'off', enableBuiltInResolver: false });
    } catch {
      /* nothing to undo */
    }
    log.info?.(`[${brand.slug}] encrypted DNS off (system resolver)`);
    return { mode: 'off' };
  }

  try {
    app.configureHostResolver({
      enableBuiltInResolver: true,
      secureDnsMode: resolved,
      secureDnsServers: PROVIDERS,
    });
    log.info?.(`[${brand.slug}] encrypted DNS enabled (${resolved})`);
    return { mode: resolved, providers: PROVIDERS };
  } catch (error) {
    log.warn?.(`[${brand.slug}] encrypted DNS unavailable: ${error.message}`);
    return { mode: 'off', error };
  }
}

module.exports = { DNS_MODES, PROVIDERS, configureEncryptedDns, dnsMode };
