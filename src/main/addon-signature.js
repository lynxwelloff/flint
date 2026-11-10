'use strict';

/**
 * Add-on package integrity.
 *
 * A signed Firefox package carries `META-INF/manifest.mf` (a digest for every
 * file), `META-INF/mozilla.sf` and `META-INF/mozilla.rsa` (the PKCS#7 block).
 * This module checks the part that can be checked without a Mozilla root store:
 * every file the signed manifest names still hashes to the digest it records.
 *
 * What that proves: the package has not been altered after it was signed, and a
 * signature block is present. What it does not prove: who signed it. Verifying
 * the PKCS#7 chain to Mozilla's add-on-signing certificate is the missing half,
 * and the UI therefore says "signed" only about the envelope, not about the
 * signer. Treat the source (addons.mozilla.org over TLS, or a file the user
 * chose) as the authenticity claim it is.
 */

const crypto = require('node:crypto');

const MANIFEST = 'META-INF/manifest.mf';
const SIGNATURE_FILES = ['META-INF/mozilla.rsa', 'META-INF/mozilla.sf'];

/**
 * Read the `Name:` sections of a JAR manifest.
 *
 * Firefox writes `SHA256-Digest` and/or `SHA1-Digest`; both spellings with a
 * hyphen are accepted because some tools emit them.
 *
 * @param {string} text
 * @returns {Map<string, {sha256: string, sha1: string}>}
 */
function parseManifest(text) {
  /** @type {Map<string, {sha256: string, sha1: string}>} */
  const entries = new Map();
  let current = null;

  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) {
      current = null;
      continue;
    }
    const match = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();

    if (key === 'name') {
      current = { sha256: '', sha1: '' };
      entries.set(value, current);
    } else if (current && (key === 'sha256-digest' || key === 'sha-256-digest')) {
      current.sha256 = value;
    } else if (current && (key === 'sha1-digest' || key === 'sha-1-digest')) {
      current.sha1 = value;
    }
  }

  return entries;
}

function digest(buffer, algorithm) {
  return crypto.createHash(algorithm).update(buffer).digest('base64');
}

/**
 * Verify the signed manifest against the unpacked archive.
 *
 * @param {Map<string, Buffer>} entries
 * @returns {{signed: boolean, verified: boolean, problems: string[], reason: string}}
 */
function verifyAddonIntegrity(entries) {
  if (!(entries instanceof Map) || !entries.has(MANIFEST)) {
    return { signed: false, verified: false, problems: [], reason: 'no signed manifest' };
  }
  if (!SIGNATURE_FILES.every((file) => entries.has(file))) {
    return {
      signed: false,
      verified: false,
      problems: ['the signature block is missing'],
      reason: 'no complete signature block',
    };
  }

  const listed = parseManifest(entries.get(MANIFEST).toString('utf8'));
  if (listed.size === 0) {
    return {
      signed: true,
      verified: false,
      problems: ['the signed manifest lists no files'],
      reason: 'empty signed manifest',
    };
  }

  const problems = [];
  for (const [name, record] of listed) {
    // The manifest cannot cover the signature files themselves; Firefox excludes
    // all of META-INF from its own digest list for the same reason.
    if (name.startsWith('META-INF/')) continue;

    const file = entries.get(name);
    if (!file) {
      problems.push(`missing file: ${name}`);
      continue;
    }
    if (record.sha256) {
      if (digest(file, 'sha256') !== record.sha256) problems.push(`changed file: ${name}`);
    } else if (record.sha1) {
      if (digest(file, 'sha1') !== record.sha1) problems.push(`changed file: ${name}`);
    } else {
      problems.push(`no digest for: ${name}`);
    }
  }

  return {
    signed: true,
    verified: problems.length === 0,
    problems,
    reason: problems.length ? 'the package does not match its signed manifest' : '',
  };
}

module.exports = {
  MANIFEST,
  SIGNATURE_FILES,
  digest,
  parseManifest,
  verifyAddonIntegrity,
};
