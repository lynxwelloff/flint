'use strict';

/**
 * Add-on package integrity.
 *
 * A signed Firefox package carries `META-INF/manifest.mf` (a digest for every
 * file), `META-INF/mozilla.sf` (a digest of the manifest) and
 * `META-INF/mozilla.rsa` (the CMS/PKCS#7 signature over `mozilla.sf`).
 *
 * Three things are checked, and a package must pass all of them to be called
 * signed:
 *   1. `mozilla.sf` records the digest of `manifest.mf`, so the signed content
 *      is the manifest that was actually read;
 *   2. every file the manifest names still hashes to the digest it records;
 *   3. the CMS signature verifies and its certificate chain ends at Mozilla's
 *      add-on-signing root.
 *
 * The roots in `addons-roots/` are Mozilla's published Firefox trust anchors,
 * copied from `security/manager/ssl/addons-public*.pem` in gecko-dev. An unsigned package is still installable with a warning, because
 * a file the user chose is their decision; a package with a signature that does
 * not reach that root is refused.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const asn1js = require('asn1js');
const pkijs = require('pkijs');

const MANIFEST = 'META-INF/manifest.mf';
const SIGNATURE_FILE = 'META-INF/mozilla.sf';
const SIGNATURE_BLOCK = 'META-INF/mozilla.rsa';
const SIGNATURE_FILES = [SIGNATURE_BLOCK, SIGNATURE_FILE];
const TRUSTED_ROOTS = ['addons-public.pem', 'addons-public-intermediate.pem'];

/** SHA-256, SHA-384 and SHA-512; SHA-1 is refused rather than trusted. */
const STRONG_DIGESTS = new Set([
  '2.16.840.1.101.3.4.2.1',
  '2.16.840.1.101.3.4.2.2',
  '2.16.840.1.101.3.4.2.3',
]);

let trustedCache = null;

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

/** Read `SHA256-Digest-Manifest` (or the SHA-1 spelling) from `mozilla.sf`. */
function parseSignatureFile(text) {
  const digests = { sha256: '', sha1: '' };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    if (key === 'sha256-digest-manifest' || key === 'sha-256-digest-manifest') {
      digests.sha256 = match[2].trim();
    } else if (key === 'sha1-digest-manifest' || key === 'sha-1-digest-manifest') {
      digests.sha1 = match[2].trim();
    }
  }
  return digests;
}

function arrayBufferOf(buffer) {
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
}

function certificatesFromPem(pem) {
  return [...String(pem).matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)].map(
    (match) =>
      new pkijs.Certificate({
        schema: asn1js.fromBER(
          Buffer.from(match[0].replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64'),
        ).result,
      }),
  );
}

/** Mozilla's published add-on-signing root and intermediate, parsed once. */
function trustedCertificates() {
  if (trustedCache) return trustedCache;
  trustedCache = TRUSTED_ROOTS.flatMap((name) =>
    certificatesFromPem(fs.readFileSync(path.join(__dirname, 'addons-roots', name), 'utf8')),
  );
  return trustedCache;
}

function signerCommonName(signedData, signerInfo) {
  const sid = signerInfo?.sid;
  for (const certificate of signedData.certificates ?? []) {
    if (!(certificate instanceof pkijs.Certificate) || !sid) continue;
    if (
      typeof sid.issuer?.isEqual === 'function' &&
      typeof sid.serialNumber?.isEqual === 'function' &&
      certificate.issuer.isEqual(sid.issuer) &&
      certificate.serialNumber.isEqual(sid.serialNumber)
    ) {
      const name = certificate.subject.typesAndValues.find((entry) => entry.type === '2.5.4.3');
      return name ? String(name.value.valueBlock.value) : '';
    }
  }
  return '';
}

/**
 * Authenticate the signature over `mozilla.sf` and bind it to the manifest.
 *
 * @param {Map<string, Buffer>} entries
 * @param {{trustedCerts?: any[]}} [options] test hook for a synthetic chain
 * @returns {Promise<{trusted: boolean, signer: string, reason: string, problems: string[]}>}
 */
async function verifyAddonSignature(entries, options = {}) {
  if (!(entries instanceof Map) || !entries.has(MANIFEST)) {
    return { trusted: false, signer: '', reason: 'the package has no signed manifest', problems: [] };
  }
  if (!SIGNATURE_FILES.every((file) => entries.has(file))) {
    return {
      trusted: false,
      signer: '',
      reason: 'the signature block is missing',
      problems: ['the signature block is missing'],
    };
  }

  const manifest = entries.get(MANIFEST);
  const signatureFile = entries.get(SIGNATURE_FILE);
  const signedDigest = parseSignatureFile(signatureFile.toString('utf8'));
  if (!signedDigest.sha256 && !signedDigest.sha1) {
    return {
      trusted: false,
      signer: '',
      reason: 'the signature file records no manifest digest',
      problems: ['no manifest digest in mozilla.sf'],
    };
  }
  // SHA-1 is not trusted: collisions in it are practical, so a signature over a
  // SHA-1 manifest digest does not prove what manifest was signed. A package
  // that only carries a SHA-1 digest is refused, matching the digest check on
  // the CMS signature below.
  if (!signedDigest.sha256) {
    return {
      trusted: false,
      signer: '',
      reason: 'the signature file records only a weak (SHA-1) manifest digest',
      problems: ['weak manifest digest in mozilla.sf'],
    };
  }
  if (digest(manifest, 'sha256') !== signedDigest.sha256) {
    return {
      trusted: false,
      signer: '',
      reason: 'the signature file does not match the manifest it signs',
      problems: ['manifest digest mismatch'],
    };
  }

  let signedData;
  try {
    const contentInfo = pkijs.ContentInfo.fromBER(arrayBufferOf(entries.get(SIGNATURE_BLOCK)));
    if (contentInfo.contentType !== pkijs.ContentInfo.SIGNED_DATA) {
      return {
        trusted: false,
        signer: '',
        reason: 'the signature block is not CMS signed data',
        problems: ['wrong content type'],
      };
    }
    signedData = new pkijs.SignedData({ schema: contentInfo.content });
  } catch {
    return {
      trusted: false,
      signer: '',
      reason: 'the signature block is malformed',
      problems: ['malformed CMS'],
    };
  }

  if (!signedData.signerInfos?.length) {
    return {
      trusted: false,
      signer: '',
      reason: 'the signature block has no signer',
      problems: ['no signer'],
    };
  }
  for (const signerInfo of signedData.signerInfos) {
    const oid = signerInfo.digestAlgorithm?.algorithmId;
    if (!STRONG_DIGESTS.has(oid)) {
      return {
        trusted: false,
        signer: '',
        reason: 'the signature uses a weak digest',
        problems: [`digest algorithm ${oid ?? '(none)'}`],
      };
    }
  }

  const trustedCerts = options.trustedCerts ?? trustedCertificates();
  try {
    for (let index = 0; index < signedData.signerInfos.length; index += 1) {
      await signedData.verify({
        signer: index,
        data: arrayBufferOf(signatureFile),
        trustedCerts,
        checkChain: true,
        checkDate: new Date(),
      });
    }
  } catch (error) {
    return {
      trusted: false,
      signer: '',
      reason: String(error?.message ?? 'the signature did not verify'),
      problems: [String(error?.message ?? 'signature verification failed')],
    };
  }

  return {
    trusted: true,
    signer: signerCommonName(signedData, signedData.signerInfos[0]),
    reason: '',
    problems: [],
  };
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
      // A SHA-1-only entry does not bind the file strongly enough.
      problems.push(`weak SHA-1 digest for: ${name}`);
    } else {
      problems.push(`no digest for: ${name}`);
    }
  }

  // Firefox also refuses a signed package with a file the manifest does not
  // list. Without this check an attacker could add a new script to an already
  // signed package and leave every signed file untouched.
  const listedNames = new Set(listed.keys());
  for (const name of entries.keys()) {
    if (name.startsWith('META-INF/') || listedNames.has(name)) continue;
    problems.push(`unexpected file: ${name}`);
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
  SIGNATURE_BLOCK,
  SIGNATURE_FILES,
  SIGNATURE_FILE,
  certificatesFromPem,
  digest,
  parseManifest,
  parseSignatureFile,
  trustedCertificates,
  verifyAddonIntegrity,
  verifyAddonSignature,
};
