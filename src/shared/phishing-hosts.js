'use strict';

/**
 * Host-list parsing and matching, shared by the Electron main process and the
 * Firefox phishing extension.
 *
 * A WebExtension cannot require a Node module, so this file is also a classic
 * script that publishes `flintHosts` on the global object. One implementation
 * means the list a navigation is checked against cannot drift between the two
 * browsers: `src/main/phishing.js` requires it, and the XPI builder copies it
 * in as `hosts.js`.
 */

(function (root) {
  const MAX_HOSTS = 400_000;
  /** Names every hosts file carries and that are never a site to block. */
  const NOT_BLOCKABLE = new Set([
    'localhost',
    'localhost.localdomain',
    'local',
    'broadcasthost',
    'ip6-localhost',
    'ip6-loopback',
    '0.0.0.0',
  ]);

  function normalizeHost(value) {
    return String(value ?? '')
      .trim()
      .toLowerCase()
      .replace(/\.$/, '')
      .replace(/^\.+/, '');
  }

  function isPlausibleHost(host) {
    if (!host || host.length > 253) return false;
    if (NOT_BLOCKABLE.has(host)) return false;
    if (!host.includes('.')) return false;
    // `0.0.0.0` and friends are addresses, not names.
    return /^[a-z0-9.*_-]+$/.test(host) && /[a-z]/.test(host);
  }

  /**
   * Parse a hosts file, an adblock-style `||host^` list, or one domain per line.
   * Being generous about the format is the point: the maintained list is a hosts
   * file, and a user-supplied one is often something else.
   */
  function parseHostList(text) {
    const found = new Set();
    for (const raw of String(text ?? '').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('!') || line.startsWith('//')) continue;

      let host = '';
      if (line.includes('||')) {
        const match = /\|\|([a-z0-9.*_-]+)\^?/i.exec(line);
        host = match ? match[1] : '';
      } else {
        const fields = line.split(/\s+/);
        // A hosts line is `address name [alias...]`; a bare list is one name.
        host = fields.length > 1 ? fields[1] : fields[0];
      }

      host = normalizeHost(host).replace(/^\*\./, '');
      if (!isPlausibleHost(host)) continue;
      found.add(host);
      if (found.size >= MAX_HOSTS) break;
    }
    return found;
  }

  /**
   * The entry that flags this host, if any. A listed name covers its subdomains,
   * which is how a campaign reuses a domain it has already burned. The walk
   * stops before the last label so a stray `com` entry cannot block the web.
   */
  function matchHost(host, list) {
    let current = normalizeHost(host);
    if (!current || !list) return '';
    while (current && current.includes('.')) {
      if (list.has(current)) return current;
      current = current.slice(current.indexOf('.') + 1);
    }
    return '';
  }

  const api = {
    MAX_HOSTS,
    NOT_BLOCKABLE,
    isPlausibleHost,
    matchHost,
    normalizeHost,
    parseHostList,
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else /** @type {Record<string, unknown>} */ (root).flintHosts = api;
})(typeof globalThis === 'object' ? globalThis : this);
