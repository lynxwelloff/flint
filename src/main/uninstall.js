'use strict';

/**
 * Removing Flint and everything it keeps.
 *
 * A reinstall should start from a clean slate, so this removes every profile
 * directory and the cache under the user's own XDG directories, plus the menu
 * entry and icon an AppImage install wrote. It never touches downloads or any
 * other file the user saved.
 *
 * The AppImage file itself is removed only when it was installed through
 * `--install`: the menu entry then names that exact file. An AppImage opened
 * straight from Downloads is left where it is; the result says so instead of
 * silently deleting a file the user chose to run.
 *
 * Paths are arguments rather than fixed to the running process so the whole
 * thing can be checked in a temporary home, without touching the real profile.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const brand = require('./brand');
const { DESKTOP_FILE } = require('./default-browser');
const { ICON_SIZE } = require('./desktop-entry');

const PACKAGE_HINT =
  'If Flint came from a package, remove the program with: sudo apt remove flint (Debian/Ubuntu) or sudo dnf remove flint (Fedora).';
const FLATPAK_HINT =
  'Remove the Flatpak itself with: flatpak uninstall io.github.lynxwelloff.flint';

function configHome(env) {
  const base = String(env.XDG_CONFIG_HOME ?? '').trim();
  return base ? path.resolve(base) : path.join(os.homedir(), '.config');
}

function cacheHome(env) {
  const base = String(env.XDG_CACHE_HOME ?? '').trim();
  return base ? path.resolve(base) : path.join(os.homedir(), '.cache');
}

function dataHome(env) {
  const base = String(env.XDG_DATA_HOME ?? '').trim();
  return base ? path.resolve(base) : path.join(os.homedir(), '.local', 'share');
}

/** Every directory Flint keeps state in, for all named profiles at once. */
function dataDirectories({ home = os.homedir(), env = process.env } = {}) {
  const withHome = { ...env };
  if (!withHome.XDG_CONFIG_HOME) withHome.XDG_CONFIG_HOME = path.join(home, '.config');
  if (!withHome.XDG_CACHE_HOME) withHome.XDG_CACHE_HOME = path.join(home, '.cache');
  return [...new Set([
    path.join(configHome(withHome), brand.name),
    path.join(cacheHome(withHome), brand.name),
  ])];
}

/** The menu entry, icon and command link a per-user AppImage install writes. */
function integrationPaths({ home = os.homedir(), env = process.env } = {}) {
  const withHome = { ...env };
  if (!withHome.XDG_DATA_HOME) withHome.XDG_DATA_HOME = path.join(home, '.local', 'share');
  const share = dataHome(withHome);
  const applications = path.join(share, 'applications');
  return {
    entry: path.join(applications, DESKTOP_FILE),
    icon: path.join(share, 'icons', 'hicolor', `${ICON_SIZE}x${ICON_SIZE}`, 'apps', `${brand.slug}.png`),
    command: path.join(home, '.local', 'bin', brand.slug),
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The entry belongs to Flint when it names Flint or this AppImage. */
function ownsDesktopEntry(entryPath, appImagePath = '') {
  const text = readText(entryPath);
  if (!text) return false;
  if (/^Name=Flint\s*$/m.test(text)) return true;
  if (/Flint-[^\s"]*\.AppImage/.test(text)) return true;
  return Boolean(appImagePath && text.includes(appImagePath));
}

/** The command link is removed only when it points at a Flint AppImage. */
function isFlintCommandLink(linkPath, appImagePath = '') {
  try {
    if (!fs.lstatSync(linkPath).isSymbolicLink()) return false;
    const target = fs.readlinkSync(linkPath);
    const resolved = path.resolve(path.dirname(linkPath), target);
    if (appImagePath && resolved === path.resolve(appImagePath)) return true;
    return /(^|\/)Flint-[^/]*\.AppImage$/.test(target);
  } catch {
    return false;
  }
}

/**
 * What an uninstall would remove, without removing anything yet.
 *
 * The confirmation page uses this too, so the user sees the real paths and
 * whether the AppImage file itself is part of the removal.
 */
function describeRemoval({
  home = os.homedir(),
  env = process.env,
  appImagePath = '',
  packaged = false,
} = {}) {
  const dirs = dataDirectories({ home, env });
  const links = integrationPaths({ home, env });
  const appImage = String(appImagePath ?? '').trim();
  const flatpak = Boolean(env.FLATPAK_ID);
  const entryExists = fs.existsSync(links.entry);
  const entryIsFlint = !flatpak && ownsDesktopEntry(links.entry, appImage);
  const referencesImage = Boolean(
    appImage &&
      fs.existsSync(links.entry) &&
      readText(links.entry).includes(appImage),
  );
  const looksLikeAppImage = /\.AppImage$/i.test(appImage);
  const ownsAppImage = Boolean(appImage && looksLikeAppImage && entryIsFlint && referencesImage);
  const files = [];
  if (entryIsFlint) files.push(links.entry);
  // The icon lives at Flint's own path under the user's icon directory.
  if (!flatpak && fs.existsSync(links.icon)) files.push(links.icon);
  if (!flatpak && isFlintCommandLink(links.command, appImage)) files.push(links.command);
  if (ownsAppImage && fs.existsSync(appImage)) files.push(appImage);
  const packageHint = flatpak
    ? FLATPAK_HINT
    : packaged && !appImage
      ? PACKAGE_HINT
      : '';
  return {
    dataDirs: dirs,
    files,
    entryPath: links.entry,
    iconPath: links.icon,
    commandPath: links.command,
    appImagePath: appImage,
    ownsAppImage,
    leftAppImage: Boolean(appImage && !ownsAppImage),
    entryExists,
    packageHint,
  };
}

/**
 * Remove the data and the per-user integration described by `describeRemoval`.
 * Missing paths are skipped; a path that cannot be removed is reported in
 * `failed` rather than pretending the uninstall was complete.
 */
function uninstallFlint({
  home = os.homedir(),
  env = process.env,
  appImagePath = '',
  packaged = false,
  runUpdate = null,
} = {}) {
  const plan = describeRemoval({ home, env, appImagePath, packaged });
  const removed = [];
  const failed = [];

  for (const dir of plan.dataDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (error) {
      failed.push({ path: dir, error: error.message });
    }
  }

  let removedEntry = false;
  for (const file of plan.files) {
    try {
      fs.unlinkSync(file);
      removed.push(file);
      if (file === plan.entryPath) removedEntry = true;
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      failed.push({ path: file, error: error.message });
    }
  }

  if (removedEntry) {
    try {
      (runUpdate ??
        ((directory) =>
          execFileSync('update-desktop-database', [directory], {
            stdio: 'ignore',
            timeout: 5000,
          })))(path.dirname(plan.entryPath));
    } catch {
      // Not installed on every desktop, and the entry is already gone.
    }
  }

  return { ...plan, removed, failed };
}

/**
 * Run one last removal after this process has exited.
 *
 * Chromium writes profile files again while its own process is shutting down,
 * which can recreate the directory that was just deleted. A detached shell
 * waits for this process to end, gives the child processes a moment to finish,
 * and removes every path from the plan once more. Paths are shell arguments,
 * never interpolated into the script.
 */
function scheduleRemovalAfterExit(
  report,
  { pid = process.pid, delayMs = 400, spawnFn = spawn } = {},
) {
  if (!report || typeof report !== 'object') return false;
  const targets = [
    ...new Set([...(report.dataDirs ?? []), ...(report.files ?? [])]),
  ].filter((item) => typeof item === 'string' && path.isAbsolute(item));
  if (targets.length === 0) return false;
  const seconds = (Math.max(0, Number(delayMs) || 0) / 1000).toFixed(2);
  const script = [
    'while kill -0 "$1" 2>/dev/null; do sleep 0.05; done',
    `sleep ${seconds}`,
    'shift',
    'for target in "$@"; do rm -rf -- "$target" 2>/dev/null || true; done',
  ].join('\n');
  try {
    const child = spawnFn(
      '/bin/sh',
      ['-c', script, 'flint-uninstall', String(pid), ...targets],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  FLATPAK_HINT,
  PACKAGE_HINT,
  dataDirectories,
  describeRemoval,
  integrationPaths,
  isFlintCommandLink,
  ownsDesktopEntry,
  scheduleRemovalAfterExit,
  uninstallFlint,
};
