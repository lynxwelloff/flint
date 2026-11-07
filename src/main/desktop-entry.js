'use strict';

/**
 * The AppImage's missing install step.
 *
 * A `.deb` or `.rpm` puts a desktop entry in place; an AppImage is one file, and
 * without an entry it is absent from the application menu and cannot be made the
 * default browser — `xdg-settings` needs a desktop file to point at. This writes
 * that file and the icon beside it into the user's own XDG directories, so it
 * needs no root and is undone by deleting the one file it names.
 *
 * The entry refers to the AppImage by absolute path, because that is the only
 * way a desktop can start it. Moving or renaming the file afterwards leaves the
 * entry pointing at nothing, so the README says to run `--install` again from the
 * new place.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const brand = require('./brand');
const { DESKTOP_FILE } = require('./default-browser');

/** The size the packager ships, and the directory a menu looks for it in. */
const ICON_SIZE = 512;

/** Schemes and types a browser claims; the same list `package.json` installs. */
const MIME_TYPES = ['x-scheme-handler/http', 'x-scheme-handler/https', 'text/html'];

/**
 * Quote one `Exec` argument the way a desktop entry expects: double quotes,
 * with the characters a shell or the key-file parser would otherwise read.
 */
function quoteExec(value) {
  return `"${String(value ?? '').replace(/(["`$\\])/g, '\\$1')}"`;
}

/**
 * The entry's text.
 *
 * `%U` is the link a desktop hands a browser, which is what makes a click in
 * another application open here once Flint is the default.
 */
function desktopEntry({
  exec,
  name = brand.name,
  comment = brand.tagline,
  icon = '',
  // The class a window reports is the executable's name, not the display name:
  // `StartupWMClass=Flint` would leave the running window as a second icon in
  // a taskbar or dash instead of grouping it with the launcher entry.
  wmClass = brand.slug,
  mimeTypes = MIME_TYPES,
}) {
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${name}`,
    'GenericName=Web Browser',
    `Comment=${comment}`,
    `Exec=${quoteExec(exec)} %U`,
    ...(icon ? [`Icon=${icon}`] : []),
    'Terminal=false',
    'Categories=Network;WebBrowser;',
    `MimeType=${mimeTypes.join(';')};`,
    `StartupWMClass=${wmClass}`,
    // What a launcher matches on when someone searches "browser" or "web".
    'Keywords=Internet;WWW;Browser;Web;Explorer;',
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Write the entry and the icon for one AppImage.
 *
 * Returns `null` when there is no AppImage to describe — a `.deb`, `.rpm` or an
 * unpackaged checkout already has (or has no use for) an entry, and saying so is
 * better than writing one that starts the wrong binary. `run` refreshes the
 * desktop's MIME cache; it is injectable because the unit suite has no desktop.
 *
 * @param {object} [options]
 * @param {string} [options.appImagePath]
 * @param {string} [options.appDir]
 * @param {string} [options.home]
 * @param {(directory: string) => unknown} [options.run]
 * @param {Console} [options.log]
 */
function installAppImage({
  appImagePath = '',
  appDir = '',
  home = os.homedir(),
  run,
  log = console,
} = {}) {
  if (!String(appImagePath).trim()) return null;

  const applications = path.join(home, '.local', 'share', 'applications');
  const iconDirectory = path.join(
    home,
    '.local',
    'share',
    'icons',
    'hicolor',
    `${ICON_SIZE}x${ICON_SIZE}`,
    'apps',
  );
  const entryPath = path.join(applications, DESKTOP_FILE);
  const iconPath = path.join(iconDirectory, `${brand.slug}.png`);

  // The running AppImage has its own tree mounted, with the icon at its root.
  const iconSource = path.join(appDir || path.dirname(appImagePath), `${brand.slug}.png`);
  let icon = '';
  try {
    fs.mkdirSync(iconDirectory, { recursive: true });
    fs.copyFileSync(iconSource, iconPath);
    icon = brand.slug;
  } catch (error) {
    // A menu entry without an icon is still a usable browser; one that names an
    // icon file that is not there is not worse, but it is not better either.
    log.warn?.(`[${brand.slug}] desktop icon not copied:`, error.message);
  }

  fs.mkdirSync(applications, { recursive: true });
  fs.writeFileSync(entryPath, desktopEntry({ exec: appImagePath, icon }), 'utf8');

  // Launchers cache the MIME types they read from this directory; without the
  // refresh, http/https links keep going wherever they went before.
  try {
    (run ??
      ((directory) =>
        execFileSync('update-desktop-database', [directory], {
          stdio: 'ignore',
          timeout: 5000,
        })))(applications);
  } catch {
    // Not installed on every desktop, and the entry is already written.
  }

  return { entryPath, iconPath: icon ? iconPath : '' };
}

module.exports = {
  ICON_SIZE,
  MIME_TYPES,
  desktopEntry,
  installAppImage,
  quoteExec,
};
