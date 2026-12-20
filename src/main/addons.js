'use strict';

/**
 * Add-on support: install WebExtension packages (Firefox `.xpi` files are ZIP
 * archives) and load them through Chromium's own extension machinery.
 *
 * What this is: a real installer, a real manifest translator and a real load
 * path. Packages are unpacked into the profile, Firefox-only manifest keys are
 * removed, an MV3 add-on's background scripts are converted to the service
 * worker Chromium expects, and the result is loaded with `session.loadExtension`.
 *
 * What this is not: a compatibility layer. Chromium implements a smaller
 * WebExtension API than Firefox, so an add-on that leans on `browser.*`-only APIs
 * will load and then fail at runtime, or be refused outright. Anything that only
 * uses content scripts, `storage`, `runtime` messaging and the common tab APIs
 * generally works. The UI says so instead of pretending otherwise.
 *
 * Trust: an installed add-on is code running inside the browser with extension
 * privileges. Nothing here sandboxes it beyond what Chromium does for extensions,
 * and the install path never hides what was dropped or refusals that happened.
 * A package carrying a signed manifest is checked against its file digests and
 * its CMS signer is verified to Mozilla's add-on root before it is unpacked. An
 * unsigned package is installed but labelled, because a file the user chose is
 * still their decision, not a silent upgrade.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { verifyAddonIntegrity, verifyAddonSignature } = require('./addon-signature');
const { readEntries } = require('./zip');

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const REGISTRY_FILE = 'addons.json';
const REGISTRY_VERSION = 1;

/**
 * Hosts an add-on may be downloaded from without the user supplying a file.
 *
 * Exactly addons.mozilla.org: not "anything under mozilla.org", which would trust
 * every site Mozilla happens to host a subdomain on with code that runs inside
 * this browser, as an extension.
 */
const ALLOWED_SOURCES = /^(www\.)?addons\.mozilla\.org$/i;

/**
 * The welcome page's one-click YouTube Cleanup option. Both packages come from
 * addons.mozilla.org through the same signed-download path as any other add-on:
 * nothing is fetched until the user clicks the button.
 */
const YOUTUBE_CLEANUP = {
  name: 'YouTube Cleanup',
  addons: [
    {
      // uBlock Origin Lite (listed on AMO as "uBO Lite") is the Manifest V3
      // build: it loads and blocks in Chromium, while the Manifest V2 Firefox
      // package uses browser-only APIs.
      name: 'uBO Lite',
      page: 'https://addons.mozilla.org/firefox/addon/ublock-origin-lite/',
      // Replaces the broken Manifest V2 uBlock Origin the old cleanup installed.
      replaces: ['uBlock Origin'],
    },
    {
      name: 'SponsorBlock',
      page: 'https://addons.mozilla.org/firefox/addon/sponsorblock/',
    },
  ],
};

/** Compare add-on display names without case or punctuation. */
function addonNameKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** Does an installed record carry this display name? */
function addonNameMatches(record, name) {
  const have = addonNameKey(record?.name);
  const wanted = addonNameKey(name);
  return Boolean(have && wanted) && (have === wanted || have.includes(wanted));
}

/** Does one installed record belong to a curated YouTube Cleanup package? */
function addonMatchesCurated(record, entry) {
  return addonNameMatches(record, entry?.name);
}

/**
 * Resolve a `__MSG_key__` manifest string from the package's own `_locales`
 * files. Add-ons such as SponsorBlock keep their display name this way; without
 * the lookup the Add-ons page and the registry show the placeholder instead.
 */
function resolveManifestMessage(value, entries, locale = 'en') {
  const text = String(value ?? '');
  const match = /^__MSG_([A-Za-z0-9_@-]+)__$/.exec(text);
  if (!match || !entries) return text;
  const key = match[1].toLowerCase();
  const candidates = [];
  if (locale) candidates.push(`_locales/${locale}/messages.json`);
  if (!candidates.includes('_locales/en/messages.json')) {
    candidates.push('_locales/en/messages.json');
  }
  for (const file of candidates) {
    const buffer = entries.get(file);
    if (!buffer) continue;
    try {
      const messages = JSON.parse(buffer.toString('utf8'));
      for (const [name, entry] of Object.entries(messages)) {
        if (name.toLowerCase() === key && typeof entry?.message === 'string') {
          return entry.message;
        }
      }
    } catch {
      // A malformed locale file is not a reason to refuse the add-on itself.
    }
  }
  return text;
}

/** Permission names that exist only in Firefox and mean nothing to Chromium. */
const FIREFOX_ONLY_PERMISSIONS = new Set([
  'browserSettings',
  'contextualIdentities',
  'dns',
  'find',
  'menus',
  'pkcs11',
  'tabHide',
  'theme',
  'toolbar',
  'webRequestFilterResponse',
]);

/** Manifest keys that exist only in Firefox and make Chromium refuse the package. */
const FIREFOX_ONLY_KEYS = [
  'applications',
  'browser_specific_settings',
  'chrome_settings_overrides',
  'protocol_handlers',
  'sidebar_action',
  'theme_experiment',
  'user_scripts',
];

/**
 * Electron's extension runtime does not provide `chrome.commands`, which an
 * MV3 add-on may read at start-up (uBO Lite registers its picker shortcuts
 * there). A missing API would make the whole service worker fail to register,
 * so a no-op stub keeps the rest of the add-on running. Only the two calls the
 * API offers for shortcuts are stubbed; a real browser keeps its own object.
 */
const COMMANDS_SHIM = `;(function () {
  const commands = {
    onCommand: { addListener() {}, removeListener() {} },
    getAll: () => Promise.resolve([]),
  };
  const apis = [];
  if (typeof chrome !== 'undefined') apis.push(chrome);
  if (typeof self !== 'undefined' && self.browser && self.browser !== chrome) apis.push(self.browser);
  for (const api of apis) {
    if (api.commands) continue;
    try {
      Object.defineProperty(api, 'commands', { configurable: true, value: commands });
    } catch {
      /* leave a host that forbids the change as it was */
    }
  }
})();
`;

function cleanId(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function sameHostAllowed(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && ALLOWED_SOURCES.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Download a package, following redirects one hop at a time so every host in the
 * chain is checked.
 *
 * `net.fetch` cannot do this: it hides the final URL (`response.url` is empty) and
 * refuses manual redirects, so a redirect could leave the allowlist unobserved.
 * `net.request` reports each hop, and the request is aborted before the redirect
 * is followed if the target is not an allowed host.
 */
/**
 * Network failures worth one more attempt.
 *
 * Chromium briefly refuses requests while a just-loaded extension with
 * `webRequestBlocking` (uBlock Origin, for one) settles. Installing a second
 * add-on immediately after the first then failed with `net::ERR_FAILED`, so a
 * transient error is retried; a policy refusal (bad host, bad redirect, too
 * large) never is.
 */
const TRANSIENT_DOWNLOAD_ERRORS = [
  'net::ERR_FAILED',
  'net::ERR_CONNECTION_RESET',
  'net::ERR_CONNECTION_CLOSED',
  'net::ERR_NETWORK_CHANGED',
];

/** @param {string} message */
function isTransientDownloadError(message) {
  const text = String(message ?? '');
  return TRANSIENT_DOWNLOAD_ERRORS.some((code) => text.includes(code));
}

/**
 * Fetch one package, retrying only a transient network failure. The delays grow
 * so an extension that is still initialising has time to finish.
 *
 * @param {string} url
 * @param {{timeoutMs?: number, maxBytes?: number, retryDelaysMs?: number[]}} [options]
 */
function downloadPackage(
  url,
  {
    timeoutMs = 30000,
    maxBytes = MAX_ARCHIVE_BYTES,
    retryDelaysMs = [500, 1500],
  } = {},
) {
  const attempt = (delays) =>
    downloadOnce(url, { timeoutMs, maxBytes }).catch((error) => {
      if (delays.length === 0 || !isTransientDownloadError(error.message)) throw error;
      const [wait, ...rest] = delays;
      return new Promise((resolve) => setTimeout(resolve, wait)).then(() => attempt(rest));
    });
  return attempt(retryDelaysMs);
}

function downloadOnce(url, { timeoutMs, maxBytes }) {
  // Required lazily: this module is also loaded by plain-Node unit tests.
  const { net } = require('electron');

  return new Promise((resolve, reject) => {
    if (!sameHostAllowed(url)) {
      reject(new Error('add-ons can only be downloaded from addons.mozilla.org'));
      return;
    }

    let settled = false;
    const finish = (error, buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(buffer);
    };

    const request = net.request({ url, redirect: 'manual' });
    request.setHeader('accept', 'application/x-xpinstall, application/zip;q=0.9, */*;q=0.5');

    const timer = setTimeout(() => {
      request.abort();
      finish(new Error('the download timed out'));
    }, timeoutMs);
    timer.unref?.();

    request.on('redirect', (_status, _method, redirectUrl) => {
      if (!sameHostAllowed(redirectUrl)) {
        request.abort();
        finish(new Error('the download redirected away from addons.mozilla.org'));
        return;
      }
      request.followRedirect();
    });

    request.on('response', (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        request.abort();
        finish(new Error(`download failed (HTTP ${response.statusCode})`));
        return;
      }

      const announced = Number(response.headers['content-length'] ?? 0);
      if (announced > maxBytes) {
        request.abort();
        finish(new Error('the archive is too large'));
        return;
      }

      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          request.abort();
          finish(new Error('the archive is too large'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(null, Buffer.concat(chunks)));
      response.on('error', (error) => finish(error));
    });

    request.on('error', (error) => finish(error));
    request.end();
  });
}

/**
 * True for a package URL this browser will install from without asking where it
 * came from. Downloads that match are intercepted instead of saved to disk.
 */
function isAddonPackageUrl(url) {
  try {
    const parsed = new URL(url);
    return sameHostAllowed(url) && /\.xpi$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Turn what the user pasted into a package download URL.
 *
 * People copy the add-on page, not the file behind its "Add to Firefox"
 * button, so both forms are accepted. Only addons.mozilla.org is trusted, and
 * the generated download URL stays on that host.
 */
function addonPackageUrl(input) {
  const text = String(input ?? '').trim();
  if (!text) return '';
  if (isAddonPackageUrl(text)) return text;

  try {
    const parsed = new URL(text);
    if (!sameHostAllowed(text)) return '';
    const match = parsed.pathname.match(/\/addon\/([^/]+)/i);
    if (!match) return '';
    const slug = decodeURIComponent(match[1]);
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) return '';
    return `https://addons.mozilla.org/firefox/downloads/latest/${encodeURIComponent(
      slug,
    )}/addon-latest.xpi`;
  } catch {
    return '';
  }
}

/**
 * Translate a Firefox manifest into something Chromium will load.
 * Pure, so the rules can be tested without unpacking anything.
 */
function sanitizeManifest(manifest) {
  const next = JSON.parse(JSON.stringify(manifest));
  const warnings = [];

  for (const key of FIREFOX_ONLY_KEYS) {
    if (key in next) {
      delete next[key];
      warnings.push(`removed Firefox-only key "${key}"`);
    }
  }

  if (next.manifest_version === 2 && next.action) {
    next.browser_action = next.action;
    delete next.action;
    warnings.push('mapped "action" to "browser_action" for manifest v2');
  }

  // Electron loads a Manifest V2 extension's background as a page, but an
  // event page (`persistent: false`) may never start or wake for messages, so
  // its listeners never run. Keep it loaded instead.
  if (next.manifest_version === 2 && Array.isArray(next.background?.scripts) && next.background.persistent !== true) {
    next.background = { scripts: next.background.scripts, persistent: true };
    warnings.push('kept the Manifest V2 background page loaded (persistent)');
  }

  if (next.manifest_version === 3 && Array.isArray(next.background?.scripts)) {
    const [first] = next.background.scripts;
    if (first) {
      // A leading slash is valid for a Firefox background script but Chromium
      // resolves the service worker path from the package root.
      const worker = String(first).replace(/^\/+/, '');
      next.background = {
        service_worker: worker,
        ...(next.background.type ? { type: next.background.type } : {}),
      };
      warnings.push('converted a Firefox MV3 background script to a service worker');
    } else {
      delete next.background;
    }
  }

  if (next.manifest_version === 3 && next.browser_action) {
    next.action = next.browser_action;
    delete next.browser_action;
    warnings.push('mapped "browser_action" to "action" for manifest v3');
  }

  // Chromium warns about a permission it does not know but still loads the
  // package, so keep everything except what only Firefox understands. Dropping
  // by a list of "known" names instead would silently break capabilities such as
  // `webRequestBlocking`, which a content blocker needs to work at all.
  if (Array.isArray(next.permissions)) {
    const dropped = [];
    next.permissions = next.permissions.filter((permission) => {
      if (typeof permission !== 'string') return false;

      if (FIREFOX_ONLY_PERMISSIONS.has(permission.split('.')[0])) {
        dropped.push(permission);
        return false;
      }

      // A host pattern for a non-web scheme grants nothing here.
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(permission) && !/^(?:https?|\*):\/\//i.test(permission)) {
        dropped.push(permission);
        return false;
      }

      return true;
    });

    if (dropped.length > 0) {
      warnings.push(`dropped Firefox-only permission${dropped.length === 1 ? '' : 's'}: ${dropped.join(', ')}`);
    }
  }

  return { manifest: next, warnings };
}

class AddonManager {
  constructor({ session, directory, log = console }) {
    this.session = session;
    this.directory = directory;
    this.log = log;
    this.registryFile = path.join(directory, REGISTRY_FILE);
    this.records = this.#read();
    /** @type {Map<string, import('electron').Extension>} */
    this.loaded = new Map();
  }

  #read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.registryFile, 'utf8'));
      if (!Array.isArray(parsed.addons)) return [];
      return parsed.addons.filter((record) => record && typeof record.id === 'string');
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.log.warn?.(`[flint] unreadable add-on registry, starting fresh: ${error.message}`);
      }
      return [];
    }
  }

  #save() {
    const temporary = `${this.registryFile}.tmp`;
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      fs.writeFileSync(
        temporary,
        JSON.stringify({ version: REGISTRY_VERSION, addons: this.records }),
        { encoding: 'utf8', mode: 0o600 },
      );
      fs.renameSync(temporary, this.registryFile);
    } catch (error) {
      this.log.error?.(`[flint] could not save the add-on registry: ${error.message}`);
    }
  }

  /** Public view: no absolute paths. */
  list() {
    return this.records.map(
      ({
        id,
        name,
        version,
        description,
        enabled,
        warnings,
        source,
        signature,
        installedAt,
        error,
        permissions,
      }) => ({
        id,
        name,
        version,
        description,
        enabled,
        warnings: warnings ?? [],
        permissions: permissions ?? [],
        source: source ?? 'file',
        signature: signature ?? 'unsigned',
        installedAt: installedAt ?? null,
        error: error ?? null,
        loaded: this.loaded.has(id),
      }),
    );
  }

  /** Load every enabled add-on. Called once per session, before any page loads. */
  async loadEnabled() {
    fs.mkdirSync(this.directory, { recursive: true });
    for (const record of this.records) {
      if (!record.enabled) continue;
      try {
        const extension = await this.#load(record.dir);
        this.loaded.set(record.id, extension);
        record.error = null;
        this.log.info?.(`[flint] add-on loaded: ${record.name} ${record.version}`);
      } catch (error) {
        record.error = error.message;
        this.log.warn?.(`[flint] add-on refused by the engine (${record.name}): ${error.message}`);
      }
    }
    this.#save();
  }

  /**
   * Electron moved the extension API under `session.extensions`; the old
   * `session.loadExtension` still exists but is deprecated. Use whichever this
   * build has so the app works on both.
   */
  #api() {
    return this.session.extensions ?? this.session;
  }

  #load(directory) {
    return this.#api().loadExtension(directory, { allowFileAccess: false });
  }

  /** Stop an extension from running. Chromium keys them by its own id, not ours. */
  #unload(id) {
    const extension = this.loaded.get(id);
    if (!extension) return;
    try {
      this.#api().removeExtension(extension.id);
    } catch (error) {
      this.log.warn?.(`[flint] could not unload ${id}: ${error.message}`);
    }
    this.loaded.delete(id);
  }

  /**
   * Install from an archive in memory.
   * @param {Buffer} buffer
   * @param {{source?: string}} options
   */
  async installBuffer(buffer, { source = 'file' } = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('the archive is empty');
    if (buffer.length > MAX_ARCHIVE_BYTES) throw new Error('the archive is too large');

    const entries = readEntries(buffer);

    // A signed package carries a digest for every file. A mismatch means the
    // archive was altered after signing, so it is refused before anything is
    // written. An unsigned package is labelled rather than silently trusted.
    const integrity = verifyAddonIntegrity(entries);
    if (integrity.signed && !integrity.verified) {
      throw new Error(`the package does not match its signed manifest (${integrity.problems[0]})`);
    }
    // A digest match only says the archive matches the manifest it carries. The
    // signature over that manifest is what says Mozilla signed it, so an
    // untrusted signer is refused before anything is written to the profile.
    if (integrity.signed) {
      const signature = await verifyAddonSignature(entries);
      if (!signature.trusted) {
        throw new Error(`the package's signer is not trusted (${signature.reason})`);
      }
    }

    const manifestRaw = entries.get('manifest.json');
    if (!manifestRaw) throw new Error('no manifest.json — this is not a WebExtension');

    let manifest;
    try {
      manifest = JSON.parse(manifestRaw.toString('utf8'));
    } catch {
      throw new Error('manifest.json is not valid JSON');
    }
    if (![2, 3].includes(manifest.manifest_version)) {
      throw new Error(`unsupported manifest version ${manifest.manifest_version}`);
    }
    if (!manifest.name || !manifest.version) {
      throw new Error('manifest.json is missing a name or version');
    }

    const locale = String(manifest.default_locale ?? 'en');
    const name = resolveManifestMessage(manifest.name, entries, locale).slice(0, 120);
    const version = String(manifest.version).slice(0, 32);
    const fingerprint = crypto
      .createHash('sha256')
      .update(buffer)
      .digest('hex')
      .slice(0, 10);
    const id = `${cleanId(name) || 'addon'}-${fingerprint}`;
    const directory = path.join(this.directory, id);

    // A reinstall of the same package replaces the old copy rather than stacking.
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true });
    for (const [entryName, contents] of entries) {
      const target = path.join(directory, entryName);
      const relative = path.relative(directory, target);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`unsafe path in archive: ${entryName}`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    }

    const { manifest: cleaned, warnings } = sanitizeManifest(manifest);
    if (!integrity.signed) {
      warnings.push('unsigned package: its contents are not covered by a signature');
    }
    // A Manifest V3 service worker may need the commands API at top level. The
    // stub goes first in the worker file so the module body runs past it.
    const worker = cleaned.manifest_version === 3 ? cleaned.background?.service_worker : '';
    const workerFile = worker ? path.join(directory, worker) : '';
    if (workerFile && fs.existsSync(workerFile)) {
      const source = fs.readFileSync(workerFile, 'utf8');
      if (!source.startsWith(COMMANDS_SHIM)) {
        fs.writeFileSync(workerFile, `${COMMANDS_SHIM}${source}`);
        warnings.push('added an empty commands stub for an API Electron does not provide');
      }
    }
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(cleaned, null, 2));

    let extension;
    try {
      extension = await this.#load(directory);
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      throw new Error(`the engine refused this add-on: ${error.message}`);
    }

    const permissions = [
      ...(cleaned.permissions ?? []),
      ...(cleaned.host_permissions ?? []),
      ...(cleaned.optional_permissions ?? []),
    ].map((permission) => String(permission).slice(0, 120));

    const record = {
      id,
      name,
      version,
      description: resolveManifestMessage(manifest.description ?? '', entries, locale).slice(0, 400),
      enabled: true,
      warnings,
      permissions,
      source,
      signature: integrity.signed && integrity.verified ? 'signed' : 'unsigned',
      installedAt: Date.now(),
      error: null,
      dir: directory,
    };

    this.records = [record, ...this.records.filter((candidate) => candidate.id !== id)];
    this.loaded.set(id, extension);
    this.#save();

    return this.list().find((candidate) => candidate.id === id);
  }

  async installFromFile(file, options = {}) {
    const buffer = fs.readFileSync(file);
    return this.installBuffer(buffer, { source: 'file', ...options });
  }

  /**
   * Fetch and install from an allowlisted host. Used both by the add-ons page and
   * by the download hook, which is how "Add to Firefox" buttons work: the browser
   * fetches the package itself instead of saving an archive to disk.
   *
   * The request goes through Chromium's network stack rather than Node's fetch, so
   * it uses the same resolver, proxy and certificate policy as every page.
   */
  async installFromUrl(url) {
    const packageUrl = addonPackageUrl(url);
    if (!packageUrl) {
      throw new Error('paste an add-on page or .xpi file from addons.mozilla.org');
    }
    const buffer = await downloadPackage(packageUrl);
    return this.installBuffer(buffer, { source: 'addons.mozilla.org' });
  }

  async setEnabled(id, enabled) {
    const record = this.records.find((candidate) => candidate.id === id);
    if (!record) return null;

    if (!enabled) {
      this.#unload(id);
      record.enabled = false;
      record.error = null;
      this.#save();
      return this.list().find((candidate) => candidate.id === id);
    }

    try {
      this.loaded.set(id, await this.#load(record.dir));
      record.enabled = true;
      record.error = null;
    } catch (error) {
      record.error = error.message;
      record.enabled = false;
    }
    this.#save();
    return this.list().find((candidate) => candidate.id === id);
  }

  async remove(id) {
    const record = this.records.find((candidate) => candidate.id === id);
    if (!record) return false;
    this.#unload(id);
    this.records = this.records.filter((candidate) => candidate.id !== id);
    fs.rmSync(record.dir, { recursive: true, force: true });
    this.#save();
    return true;
  }
}

module.exports = {
  AddonManager,
  ALLOWED_SOURCES,
  YOUTUBE_CLEANUP,
  addonMatchesCurated,
  addonNameKey,
  addonNameMatches,
  addonPackageUrl,
  MAX_ARCHIVE_BYTES,
  downloadPackage,
  isAddonPackageUrl,
  isTransientDownloadError,
  resolveManifestMessage,
  sameHostAllowed,
  sanitizeManifest,
};
