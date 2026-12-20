<p align="center">
  <img src="assets/flint-256.png" width="96" alt="Flint logo">
</p>

<h1 align="center">Flint</h1>

<p align="center"><em>Fast by default. Locked down by default.</em></p>

Flint is a desktop web browser built on Chromium's engine (via Electron 45) with
the security work done where it actually matters: process isolation, a page
sandbox with no bridge to the browser, deny-by-default permissions, certificate
enforcement, tracker/malware-request blocking and dangerous-download refusal.

A rendering engine written from scratch cannot be fast *or* secure in practice.
This is a browser **shell** — the same relationship Chrome has to Blink — and the
effort went into the policies layered on top of the engine.

## Screenshots

<p align="center">
  <img src="assets/screenshots/welcome.png" width="49%" alt="The setup page: choose a colour scheme and accent, arrange the tab bar, pick a start page, then import bookmarks, set the default browser or install YouTube Cleanup">
  <img src="assets/screenshots/newtab.png" width="49%" alt="The start page: the Flint mark and one search field">
</p>
<p align="center">
  <img src="assets/screenshots/browsing.png" width="49%" alt="A page open with eight tracker requests stopped, listed by host in the shield panel">
  <img src="assets/screenshots/addons.png" width="49%" alt="Add-ons: uBlock Origin Lite and SponsorBlock installed from addons.mozilla.org, with the permissions each asked for">
</p>
<p align="center">
  <img src="assets/screenshots/settings.png" width="49%" alt="Settings: the built-in themes, the theme studio and the accent colours">
  <img src="assets/screenshots/bookmarks.png" width="49%" alt="Bookmarks as a plain folder-grouped list, with folder chips, a filter field and small Edit and Manage menus">
</p>

## Install and run

### One command (x64 Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/lynxwelloff/flint/main/install.sh | sh
```

[`install.sh`](install.sh) reads the latest release, picks the package this
machine can install — `apt` gets the `.deb`, `dnf` the `.rpm`, and every other
distribution the AppImage in `~/.local/bin`, with a menu entry and a `flint`
command beside it — downloads it, and refuses to install anything whose SHA-256
  does not match the one published with the release. Re-running it upgrades in
  place. If Flint is already installed, it asks whether to reinstall with a clean
  slate, which deletes settings, profiles, bookmarks, history, add-ons and cache
  so the next start shows the Welcome screen again; pass `--reinstall` (or
  `--clean`) to choose that without the question. At the end it opens Flint as
  your user; a first run goes straight to the Welcome screen. It skips that on servers and over SSH (no display), when run as
root, and with `--no-launch`. On Arch-based systems it installs the missing
`fuse2` package with pacman when the AppImage needs it. `--version 1.0.0` pins a
release, `--manager appimage` (or `apt`, `dnf`) settles the guess, `--prefix`
picks another directory and `--dry-run` prints what it would do without
downloading anything. It is a shell script, so it can be read before it is piped
into a shell, and everything below is the same install done by hand.

Whichever way it installs, Flint lands where a desktop looks for an application:
the `.deb` and `.rpm` put a menu entry and icon in `/usr/share`, the AppImage
writes them into `~/.local/share`, and all of them register for `http`/`https`
links. So it appears in the launcher with its own icon, is found by searching for
its name or for "browser", and can be made the default browser.

The command reads this repository's latest published release; the same installs
done by hand are described below.

### Download a build

Releases carry installable builds — a Linux `.deb`, `.rpm` and AppImage — on the
[releases page](https://github.com/lynxwelloff/flint/releases). Pick the one your
system already knows how to install.

**Supported platform for 1.0** is x64 Linux (`.deb`, `.rpm`, AppImage, Arch
PKGBUILD, Flatpak). Flint does not support Windows or macOS. Arm64 Linux is not
built; that is deliberate scope for this release, not a missing download.

**Debian, Ubuntu, Mint** — apt resolves the dependencies from the file:

```bash
sudo apt install ./Flint-<version>-linux-amd64.deb
```

**Fedora, RHEL** — dnf does the same:

```bash
sudo dnf install ./Flint-<version>-linux-x86_64.rpm
```

Either package puts `flint` on your `PATH`, adds it to the applications menu, and
registers it for http/https links; `sudo apt remove flint` (or `sudo dnf remove
flint`) takes it out again. Neither disables the Chromium sandbox: the package
sets the sandbox helper's mode from whether the kernel allows unprivileged user
namespaces, and installs an AppArmor profile on Ubuntu 24.04+ instead of asking
you to relax that setting. The `.deb` and `.rpm` carry an update feed:
`electron-updater` downloads the next release over HTTPS, checks its sha512, and
installs it on quit through `dpkg`/`apt` or `dnf`/`rpm` after the usual
privilege prompt. The AppImage replaces itself in place. The Arch and Flatpak
packages remove the feed because pacman and Flatpak own those files. To remove
Flint and all of its data, use **Settings → Uninstall → Uninstall Flint…** or
run `flint --uninstall`; a reinstall then starts from a clean Welcome screen.
See *Removing Flint* below for what each install type removes.

**Any distribution, without root** — the AppImage:

```bash
chmod +x Flint-<version>-linux-x86_64.AppImage
./Flint-<version>-linux-x86_64.AppImage --install  # menu entry, links, default browser
./Flint-<version>-linux-x86_64.AppImage
```

`--install` is the step the format does not do for you: it writes `flint.desktop`
and its icon into `~/.local/share/` (no root, and no copy of the browser), so the
AppImage appears in the applications menu, receives http/https links from other
apps and can be made the default browser. The entry starts the file by its
absolute path, so run `--install` again from the new place if you move or rename
it. Running the AppImage without the flag still works and writes nothing.

### Arch Linux and Arch-based distributions

Flint is not in the official Arch repositories. On Arch Linux and the
distributions built on it — Omarchy, EndeavourOS, CachyOS, Manjaro, Garuda Linux
and the rest — install it in one of these two ways. Both use the same x86_64
AppImage as the other Linux downloads and need no compilation.

**Install the dependencies once** (the AppImage runtime needs `fuse2`, not
`fuse3`):

```bash
sudo pacman -S --needed fuse2 gtk3 xdg-utils
```

#### Option 1: one command (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/lynxwelloff/flint/main/install.sh | sh
```

The installer downloads the latest release AppImage, checks its SHA-256, copies
it to `~/.local/bin`, adds the `flint` command, writes the menu entry and
registers Flint for http/https links. If `fuse2` is missing, it installs it with
pacman first (pacman asks for your password). At the end it opens Flint; a first
run goes straight to the Welcome screen. Run the same command again to update,
or add `--no-launch` to install without opening it.

Start Flint again later from the app launcher (search for **Flint**), or run:

```bash
flint
```

If you prefer to read the script first:

```bash
curl -fsSLO https://raw.githubusercontent.com/lynxwelloff/flint/main/install.sh
less install.sh
sh install.sh
```

#### Option 2: install the AppImage by hand

Download `Flint-<version>-linux-x86_64.AppImage` from the
[releases page](https://github.com/lynxwelloff/flint/releases), then:

```bash
mkdir -p ~/Applications
mv Flint-<version>-linux-x86_64.AppImage ~/Applications/  # from the download directory
chmod +x ~/Applications/Flint-<version>-linux-x86_64.AppImage
~/Applications/Flint-<version>-linux-x86_64.AppImage --install
```

`--install` writes `flint.desktop` and its icon into `~/.local/share/`, so Flint
appears in the Omarchy launcher and can be made the default browser. Launch it
from the menu, or run `~/Applications/Flint-<version>-linux-x86_64.AppImage`.
The entry points at the file's absolute path, so run `--install` again if you
move or rename the AppImage.

#### Notes for both options

- `fuse2`, not `fuse3`, is what the AppImage runtime needs. Option 1 installs
  it with pacman when it is missing. If you use Option 2 and Flint reports that
  `libfuse.so.2` is missing, install `fuse2` rather than running the browser as
  root.
- Arch enables unprivileged user namespaces, so the Chromium sandbox works
  without `--no-sandbox`.
- The AppImage updates itself from the release feed when a new version is
  published. `pacman -Syu` does not update it.
- To remove the manual integration and the file:

  ```bash
  rm -f ~/.local/share/applications/flint.desktop \
        ~/.local/share/icons/hicolor/512x512/apps/flint.png \
        ~/Applications/Flint-<version>-linux-x86_64.AppImage
  update-desktop-database ~/.local/share/applications 2>/dev/null || true
  ```

  `flint --uninstall` does this and also removes all profile data; see
  *Removing Flint* below.
- The builds are unsigned. The installer verifies the published SHA-256, and the
  release notes say plainly that the builds are unsigned.

#### Removing Flint

**Settings → Uninstall → Uninstall Flint…** shows every path it will delete,
then removes all Flint data and closes Flint. The menu entry, icon and the
AppImage file are removed too when the installer put them there.

`flint --uninstall` does the same from a terminal and prints what it removed.
It deletes `~/.config/Flint` (every profile, with settings, bookmarks, history,
add-ons, cookies and saved passwords) and `~/.cache/Flint`. It removes
`~/.local/share/applications/flint.desktop`, the Flint icon and the AppImage
file when the menu entry points at that AppImage. An AppImage opened straight
from Downloads is left where it is; the output says so. A `.deb` or `.rpm`
keeps its program files until you run `sudo apt remove flint` or `sudo dnf
remove flint`; the Flatpak keeps its own files until `flatpak uninstall
io.github.lynxwelloff.flint`. Downloads and other files you saved are never
touched.

#### Build from source

Install Node and the Electron runtime libraries:

```bash
sudo pacman -S --needed nodejs npm gtk3 nss libxss libxtst at-spi2-core \
  libsecret libnotify libcups alsa-lib xdg-utils
```

Then, from a checkout of this repository:

```bash
npm ci
npm start
```

`npm run dist` builds the Linux packages, but the rpm target additionally needs
`rpm-tools` and `libxcrypt-compat` (electron-builder's packager runs a bundled
Ruby that needs `libcrypt.so.1`); naming only the AppImage avoids that:

```bash
npx electron-builder --linux AppImage
```

#### Native pacman package

To build and install Flint as a pacman package from this checkout:

```bash
cd packaging/arch
makepkg -si
```

That installs the app under `/opt/flint`, links `/usr/bin/flint`, and adds
`flint.desktop` and its icon. It builds the checkout, not a release asset, and
is not the AUR recipe; the updater feed is removed from the packaged tree because
pacman owns those files. Removing it with `sudo pacman -R flint` leaves the
profile in `~/.config/Flint` alone.

#### AUR package (not submitted yet)

The AUR recipe is in `packaging/aur/flint-browser-bin` and installs the same
tree from the release AppImage, without FUSE at runtime. It checks the AppImage
SHA-256, installs under `/opt/flint`, links `/usr/bin/flint`, adds the desktop
entry and icon, and removes the updater feed so pacman owns the files. It is
**not in the AUR yet**, so `yay -S flint-browser-bin` will not work until it is
submitted. The package name is `flint-browser-bin` because `flint` already
belongs to an official Arch library package. Converting the `.deb` with
`debtap` is not a supported install. A Flathub recipe is in
`packaging/flatpak`.

If a build is unsigned, the release notes say so plainly.

### From source

| Requirement | |
| --- | --- |
| Node.js 20 or newer | check with `node -v`; `package.json` declares `engines`, so npm warns on older versions |
| Linux (x64) | a Linux desktop also needs unprivileged user namespaces so the Chromium sandbox can start (default on Arch and Fedora, restricted on Ubuntu 24.04 and later) |
| ~400 MB of disk | mostly the Electron download |

```bash
npm ci          # installs the pinned Electron build; nothing is compiled
npm start       # normal window
npm run dev     # same window, with DevTools open
```

`npm start` opens a real window with a real Chromium engine. The first launch
creates a profile at `~/.config/Flint` and warms the
filter engine; later launches reuse both. It also opens a welcome page — once,
not on every empty profile — that offers to import bookmarks and to become your
default browser. Both answers are optional and live in the menu and Settings
afterwards. A package install is the only build that can take the default-browser
offer — an unpackaged checkout has no desktop entry to point your system at, so
the welcome page says so instead of offering a button that cannot work.

If `npm start` does nothing useful:

- **`electron: not found`** — dependencies are missing; run `npm ci`.
- **The process exits with a message about the sandbox or `SUID sandbox helper`** —
  unprivileged user namespaces are off for this kernel or blocked by AppArmor. Fix
  that (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` on Ubuntu
  24.04+) instead of adding `--no-sandbox`, which disables the sandbox the rest of
  the design depends on.
- **Pages do not load at all on an offline or captive network** — encrypted DNS is
  on by default; `FLINT_DNS_MODE=automatic npm start` falls back to the system
  resolver.

## What makes it fast

- **Blocking before the request leaves the process.** EasyList + EasyPrivacy
  (plus the bundled malware/phishing lists) via Ghostery's engine, cached to disk.
  A page that requests 40 scripts instead of 180 paints sooner and runs less
  third-party code. The per-tab counter is a *real* count of cancelled requests.
- **One renderer per tab**, so script on one tab cannot stall or inspect another.
- **Almost nothing of ours runs inside a page.** There is no bridge to page
  processes and no built-in content script; the one preload is the fixed
  fingerprint shield, which exposes nothing. Only an add-on you install can
  touch a page, which is what installing one means.
- **Background tabs are throttled** by Chromium and never repainted.
- **The filter engine is parsed during startup**, so the very first page is
  filtered instead of racing the loader. A navigation that arrives before the
  engine is ready waits for it rather than loading unfiltered.
- **A page view appends one line.** Recording a visit does not rewrite the
  history list: the visit goes to the end of a journal, and the list is folded
  back into its own file once per launch — or immediately when you remove
  something. Measured with history at its 3000-entry cap (434 KB), **0.004 ms
  median to append a visit against 0.32 ms to rewrite the list**: about 74× less
  work per page view. A corrupt or slow history file also cannot take the
  bookmarks and exceptions down with it.
- **The browser UI is reconciled, not rebuilt.** A page load emits several state
  updates (start, title, block bursts, stop); the tab strip now updates only what
  changed, at most once per frame.
- **A new tab shows its page as soon as the document is ready.** The view is
  hidden until `dom-ready`, then shown at once; it does not wait for animation
  frames, which a hidden view does not run. Measured from a real `Ctrl+T` on a
  fresh profile: the strip shows the new tab in **~21 ms** median, and the new
  tab page first paints at **~152 ms** median over five runs (software
  rendering). Waiting for hidden frames before made it ~396 ms.
- **Startup does not wait for work that nothing is blocked on.** Filter parsing
  and the setup checks run alongside the window, not before it: process start to
  first painted page is **~125 ms** with a warm profile (33 ms of that is the app
  becoming ready), measured headlessly on Linux with software rendering. A cold
  profile pays for the first filter-list cache write on top of that — but the new
  tab page is generated locally, so it no longer waits for the filter engine at
  all: with the lists stalled, it paints in **~70 ms** instead of sitting blank
  until the engine's 8 s timeout.

## What makes it safe

| Area | What Flint does |
| --- | --- |
| Renderer | `sandbox: true`, `contextIsolation: true`, strict site isolation (`--site-per-process`), no Node, no `<webview>`, no WebSQL, no mixed content |
| Page ↔ browser | Pages get **no IPC bridge at all**; their only preload is the fixed fingerprint shield, which exposes nothing; the UI bridges are fixed verb lists (`preload/chrome.js` and `preload/menu.js`) |
| Permissions | Denied by default; only fullscreen, pointer lock and sanitized clipboard writes are auto-granted. Camera/mic/notifications/MIDI are asked for in a prompt drawn by the chrome (never by the page), with **allow once / allow for this site / block**, and `Esc` as the answer for someone who does not want to answer. Location is refused outright with no prompt to offer: the engine's only provider is Google's web service, so granting it would send the page's request to Google. Screen capture, USB/HID/serial and clipboard reads cannot be enabled at all |
| Sign-in | A page's HTTP 401 is answered by a prompt the chrome draws, naming the host that asked; a proxy challenge is refused rather than guessed at, and page script never sees the password |
| Navigation | Only `http(s)` and internal pages load; `javascript:`, `file:`, `data:` typed into the address bar become searches. Pages cannot navigate to internal pages |
| Address bar | `192.168.1.1`, `10.0.0.5:8080` and `nas/admin` are addresses to visit, not queries to search for |
| Pop-ups | `window.open` becomes a managed tab with no attacker-controlled geometry; `did-create-window` children are closed |
| Certificates | `certificate-error` is always cancelled — expired, misissued and self-signed certs never render |
| Transport | Every plain-`http` page request is rewritten to `https` before it is sent, so the unencrypted request never leaves the browser. A host whose TLS fails does not downgrade on its own: the error page offers an explicit **Open without encryption** button, and certificate failures never offer it |
| Post-quantum | The bundled Chromium 156 negotiates **X25519MLKEM768** hybrid key exchange (classical X25519 plus the NIST ML-KEM-768) by default, so traffic recorded today is protected against a future quantum computer that breaks X25519. Certificate signatures and public CAs are still classical — no browser can fix that alone. Local data uses AES and SHA-2, which are not meaningfully weakened by known quantum attacks |
| Downloads | Executables, installers and macro-enabled Office documents are cancelled by name; every saved file's first bytes are then checked, so a `.pdf` that is really a PE/ELF/Mach-O binary or a script is deleted on arrival. A file that passes is then marked as having come from the internet (both the origin URL and GNOME's `download-uri` record), so the rest of the desktop treats it as untrusted too. **Keep anyway** on a refused row retries that one address, once, and the byte check still runs when it arrives |
| Phishing | Hosts that mix Latin with a confusable script (`аpple.com`) are flagged in the address bar, and hostnames are always shown in punycode so a spoofed name cannot be read as the real one. Cited hosts (from a maintained malware/phishing hosts list, refreshed weekly) are never loaded at all: a top-level navigation or a redirect to one is replaced by a full-page warning |
| DNS | Queries go through DNS-over-HTTPS (`secure` mode, two independent resolvers) instead of the plaintext system resolver |
| Browsing data | Kept locally as JSON with owner-only permissions (`0600`); backup, bookmark and history exports are created the same way; the UI runs in a separate in-memory session, so page cookies are unreachable from the shell. Named profiles are separate data directories |
| Privacy | WebRTC ICE restricted to the public interface; private windows use a throwaway in-memory partition, record no history, address suggestions, zoom or site exceptions, start with no stored site permissions, saved zoom or paused blocking from the normal profile, and drop their closed-tab and download rows when they close; hyperlink-click pings (`<a ping>`) and Chromium's own background networking are switched off at startup, along with autofill, optimisation-hint, translation, Privacy Sandbox, Cast and network-time calls to Google; page fingerprinting is blunted with canvas, WebGL, offline-audio and text-metric perturbation, fixed network hints, battery, storage-quota, heap-limit and screen-rotation values, and the local-font API removed; client hints are generalised on both sides — the `navigator.userAgentData` a page reads and the `Sec-CH-UA*` request headers Chromium would otherwise send with the exact build, CPU and OS version; known-bad hosts from a local phishing list, with optional live Safe Browsing hash-prefix checks; the path-level URLhaus list is frozen since abuse.ch retired keyless downloads on 2026-10-21 (see *Honest limits*) |

The whole policy layer is pure functions in [`src/main/policy.js`](src/main/policy.js)
so it can be read and tested in one place.

## Features

- **A menu** (`Alt+E`, the button at the right of the toolbar) for everything the
  browser can do — new tab, reopening a closed tab, a private window, history,
  bookmarks, downloads, find, zoom, print, fullscreen, clearing browsing data,
  making Flint the default
  browser and settings — so none of it depends on knowing a keystroke. It floats
  over the page instead of pushing it down, and dismisses on `Esc` or the next
  click outside it. The keyboard shortcuts are still there, and the menu shows
  them. The menu is loaded in the background after the window opens, so opening
  it with nothing changed only has to show it.
- **A command palette** (`Ctrl+Shift+Y`) that lists every command the menu
  offers with the shortcut that is live, filters as you type and runs the chosen
  one. It is the menu's own verb list behind a search field, not a second set of
  commands, so anything the menu refuses is not listed; `Enter` runs the first
  match, the arrow keys move through them, and `Esc` closes it without running
  anything.
- **A minimal start page that grows only when asked** (`flint://newtab`): by
  default it is just the Flint mark and a search field for the chosen engine.
  Custom mode can add a time-aware or handwritten greeting, the date, the
  tagline, quick links, an import prompt, keyboard hints, a footer, a live clock,
  current weather for one place, an RSS/Atom news feed and a local scratch note,
  one at a time. Four locally drawn backdrops sit behind it — no image downloads —
  and changes apply the next time the page opens. All four widgets are off by
  default. Weather and feeds are fetched by the browser process only while their
  widget is on; the note never leaves the local profile. The news widget has a
  refresh button and a preset feed picker, with a custom URL field still available.
- **Tabs** with per-tab blocking counters, middle-click close, Firefox-style
  drag-to-reorder, tear-off (drag a tab out to give it its own window) and
  cross-window adoption (drop it on another window's strip to move it there),
  keyboard reordering (`Ctrl+Shift+PageUp`/`PageDown`), keyboard navigation in
  the strip (one Tab stop, arrow keys and Home/End move focus, Enter or Space
  selects, Delete closes; the vertical rail uses the same keys with Up/Down), an
  edge fade while more tabs are hidden past that side of the strip, a
  searchable list of the open tabs (`Ctrl+Shift+E`) and a right-click menu for pinning a tab,
  duplicating it, opening it in a new window, moving it, muting it, closing it or
  closing every other tab.
- **Pinned tabs**: pinning from that menu (`Ctrl+Alt+P` on the tab in front)
  puts a tab at the front of the strip and drops its title and close button, so
  it is an icon and cannot squeeze the tabs you are reading; the menu or `Ctrl+W`
  still closes it, while *close other tabs* leaves it alone. A pinned tab is
  never released to give memory back, however long it sits idle or however short
  the machine is, and it is written to the session ahead of the rest, so a
  restart brings it back pinned and already loaded.
- **A vertical tab rail** (`Settings → Tabs → Vertical tab rail`) turns the strip
  into a full-height bar on the left, with pinned tabs kept in their own group at
  the top and the ordinary tabs scrolling below them. The toolbar and page move
  to its right; the rail carries the new-tab and tab-search buttons, the profile
  name and the private-window badge. The choice applies immediately and is kept
  per profile.
- **Named profiles** (`Settings → Profiles`): create a profile for work, home or
  anyone else and name it whatever you like. Each one is a separate browser
  data directory, so settings, bookmarks, history, cookies, sign-ins, add-ons
  and the restored session do not cross between them. Switching restarts the
  browser in the chosen profile; other profile windows are left alone. The
  original data stays in the default profile, and the registry only stores the
  names and ids.
- **Omnibox** that resolves bare hosts over HTTPS first, visits bare IP addresses
  and ports (routers, NAS boxes, dev servers) instead of searching for them,
  honours `localhost:PORT`, and never executes typed script. While you type it
  offers matches from **history and bookmarks** — hostname matches first, a
  bookmark above a plain visit, arrow keys and `Esc` included — all ranked on this
  machine with nothing sent anywhere.
- **Shield panel** listing the exact hosts blocked on the current page, with a
  jump to that site's settings.
- **A pause for the whole browser or one site**, with the malware and phishing
  lists staying on either way; the shield shows a paused site and resumes it in
  place. Settings also offers the stricter list set that adds cookie and
  annoyance filtering, with a restart button when the choice is waiting for one.
- **Per-site settings** (`flint://site`) for permissions and blocked-host
  exceptions, plus a **review page** (`flint://sites`) that lists every site with
  something granted and revokes it one item at a time or wholesale — so an
  exception granted months ago is never invisible.
- **Page zoom** (`Ctrl`+`+` / `Ctrl`+`-` / `Ctrl`+`0`) remembered per site, with a
  click-to-reset chip in the toolbar while the page is zoomed.
- **Bookmarks with folders** (`Ctrl+D`, `flint://bookmarks`): `Ctrl+D` opens a
  row in the chrome that names the page and picks its folder — one that exists,
  or a new one typed into the same row — and the same row edits or removes a
  page that is already saved. The bookmarks page is a plain list grouped under
  folder headings: each row shows the favicon, title and host, with an **Edit**
  menu to move or remove it. Folder chips and a filter field sit above the list.
  **Manage** on a folder heading renames or deletes it; an **Organize** menu
  holds new folder and export, and **Import bookmarks…** stays on its own.
  Deleting a folder keeps the pages it held and returns them to No folder. The optional **bookmarks bar** under the
  toolbar gives each folder one chip that opens its pages, and shows the pages
  in no folder beside it — it is off until switched on in Settings, stays out of
  the way when nothing is kept, scrolls sideways instead of pushing the toolbar
  around, and opens a bookmark in a background tab on a middle-click or
  Ctrl+click. Imported
  pages arrive ungrouped and are sorted afterwards.  **History** (`Ctrl+H`,
  `flint://history`) has the same search, delete and clear-all. Both pages can
  also write out what they keep — bookmarks as the `bookmarks.html` another
  browser imports, history as CSV — so the data is not trapped in this profile.
- **First run** opens the setup page at `flint://welcome`: a numbered page
  with five cards — **Colour scheme** (themes, an accent colour, any custom
  colour), **Tab bar and layout** (horizontal tabs across the top or a vertical
  rail on the left, compact or comfortable chrome, the bookmarks bar, site
  icons and rounded tabs), **Start page and search** (minimal or custom start
  page, background and default search engine), **AI assistant (optional)**
  (a link to the local assistant setup), and **Bring your things (optional)**
  (bookmark import, the default browser, **YouTube Cleanup** with uBlock Origin
  Lite and SponsorBlock from addons.mozilla.org). Every choice saves at once
  through the same validator as Settings and can be changed there later.
  Nothing is downloaded unless the YouTube Cleanup button is clicked.
  `Start browsing` finishes setup. The page is shown once per profile, recorded
  beside the profile's data, and never for a private window.
- **Local AI assistant** (`Ctrl+Shift+K`, the sparkle button in the toolbar, or
  **Assistant** in the menu): a panel that asks a model running on this machine
  to carry out browser tasks — open a URL, search, open, switch or close tabs,
  go back, reload, read the current page, list its links, click a link or
  button by its visible text, type into a field, scroll, bookmark the page, or
  find bookmarks and history. It speaks Ollama's chat API (or an
  OpenAI-compatible `/v1` address) and accepts only an address on this machine
  (`localhost`, `127.0.0.1` or `::1`); prompts and page text never leave the
  computer. The model returns one small JSON action at a time, which the main
  process checks and runs, then feeds the result back, so a page cannot give
  the model direct access to the browser. It never types into password fields or
  fields marked for one-time codes or card details: an action that matches one
  fails with that reason. `flint://assistant` is a short setup
  page: start a local model server, save the address and model, test the
  connection, and pick from the models the server lists. The Assistant card in
  Settings has the same fields, and the panel's **Setup** button opens the
  page. Each reply shows the actions taken, failed ones included, and **Clear**
  resets the conversation. There is no cloud model and no built-in model: a
  local server such as Ollama must be running.
- **Bookmark import** from another browser: `flint://welcome`,
  `flint://bookmarks`, the new-tab page while it is still empty, and Settings all
  open a file picker for a `bookmarks.html` — the export Chrome, Firefox, Edge,
  Safari and Opera all write. Folders are flattened
  into one list, `&amp;` and other entities are decoded, and an address already
  kept is skipped, so importing the same file twice adds nothing.   Bookmarklets
  and Firefox's `place:` smart folders are not imported: neither is a page a tab
  may open.
- **Backup and restore** for moving to another device: **Back up…** in Settings
  writes one `flint-backup.json` file holding all bookmarks, their folders and
  every setting. **Restore…** in Settings or on the welcome page reads that file
  on another Flint and brings all of it in; a `bookmarks.html` picked there also
  works. Folders are matched by name and pages already kept are skipped, so
  restoring the same file twice changes nothing the second time.
- **The default browser** is offered once on the welcome page and in a bar under
  the toolbar rather than as a modal, and can be asked for again from the menu or
  from Settings. It is the real setting on
  Linux — `xdg-settings` with the `flint.desktop` entry — and the answer is
  reported honestly: a desktop that ignores the entry is reported as a refusal
  instead of claiming success.
- **Recently closed tabs and windows**: a toolbar button (and a section on the
  history page) that reopens a tab with its back/forward trail, scroll position
  and filled-in form fields. Closing a window with more than one tab in it is one
  entry, not a pile: `Ctrl+Shift+T` opens the window again with those tabs in the
  order they were in, and the active one selected. The list of tabs is kept in
  the profile, so `Ctrl+Shift+T` still works after a restart; a closed window's
  tabs are kept for the session that can reopen them, and a private window keeps
  its own list and never writes it.
- **Sleeping tabs** that give their memory back: a background tab idle past the
  configured time — or the longest-idle ones when the machine is short of memory —
  is released and rebuilt on click with its scroll position, form values and
  back/forward trail. The tab on screen, tabs that are loading, tabs playing sound,
  pinned tabs and tabs with DevTools open are never released.
- **A speaker on tabs that are playing sound**, so the tab making noise in a
  crowded strip is findable; clicking it mutes that tab, and the crossed speaker
  stays as the way back. The flag lives on the tab, so it survives navigation.
- **Permission prompts** in the chrome: the site name and what it wants come from the
  main process, so a page cannot draw the prompt or name another origin. Only
  *allow for this site* is written to the profile, and the sites overview can
  revoke it.
- **Sign-in prompts** for HTTP authentication: a 401 from a router, NAS or
  intranet site opens a username/password bar drawn by the chrome, naming the
  host that asked (and saying so when the login is over plain `http`), with
  `Esc` to cancel. A proxy challenge is refused instead of guessed at, a wrong
  password asks again, and nothing is saved — there is no password manager.
- **Right-click menu** on pages: open a link or an image in a new tab, copy the
  link or image address, copy an image, copy the selection or search the web
  for it, cut/copy/paste in a field, and inspect an element. A link that is not
  an `http(s)` address gets no entry at all.
- **Clear browsing data** (`Ctrl+Shift+Del`): a card on the settings page with
  separate actions for cookies and site data, the cache, history, or all of
  them. They are POSTs like every other internal action, so a link cannot erase
  anything; the shortcut only opens the page.
- **Print** (`Ctrl+P`) through the system print dialog, and **Save as PDF**
  (`Ctrl+Shift+P`) to a file you choose. PDFs opened in a tab render in
  Chromium's sandboxed PDF viewer instead of a blank page.
- **Phishing warning** instead of the page: a host from the malware/phishing
  list is never loaded, and a full-page interstitial names the address, the list
  entry that flagged it, and offers *Back to safety* or a deliberate *Continue to
  this site anyway*.
- **Session restore**: the tabs a window had open are saved as you browse and
  brought back after a restart or a crash, on the tab that was in front, with the
  pinned ones first and loaded rather than left asleep. The main window also
  reopens at the size and place it was left — unless that place is no longer on a
  display, in which case only the size is kept.
- **Fullscreen** (`F11`; `Esc` leaves it), since there is no menu bar to reach it
  through.
- **Find in page** with live `3/17` counts, closeable with `Esc` from inside page content.
- **Error pages** that keep their context: a failed load opens `flint://error` naming the
  reason, the address bar still shows the address that failed, the connection
  indicator makes no claim, and reload (or a revived network) retries that
  address instead of the error page. A renderer that dies becomes the same kind
  of page — saying the page stopped rather than that the network failed — where
  the reload link restarts it, instead of a blank tab that asks for `Ctrl+R`.
- **Private windows** (`Ctrl+Shift+N`): separate non-persistent session, no
  history, storage cleared on close.
- **Settings** (`Ctrl+,`, `flint://settings`): seven built-in themes — System,
  Light, Dark, Midnight, Forest, Sand and Rose — with eight preset accents plus
  any custom colour. A reading font chosen here is used by pages, the chrome and
  the internal pages, with code left monospaced and a preview under the field;
  leaving it empty keeps the system font. The Theme studio edits the four base colours of the theme
  on screen and saves them under a new name; saved themes can be switched,
  edited or deleted, and the active palette reaches the chrome, internal pages
  and new-tab surfaces. Settings also covers the search engine, startup
  behaviour — continue the last session, open a new tab, or open a homepage —
  how long a background tab may idle before it sleeps, whether a restored
  session loads every tab at startup, DNS mode and whether plain-http pages are
  upgraded to HTTPS first. The Assistant card sets the local model server
  address and model, with a link to `flint://assistant`. The Start page card
  chooses Minimal or Custom, the
  backdrop, exactly which sections appear in Custom mode, whether the clock,
  weather, news feed or scratch note is added, and the weather place. The Keyboard card rebinds any command that is not
  reserved — pick a modifier and a key, and the old key stops working — with the
  menu and the toolbar tooltips showing the binding that is live; Escape, the
  F-keys and `Ctrl`+1–9 stay fixed. Spelling can be
  turned off, and downloads can ask where to save each file. The Toolbar card
  can show or hide Home, Bookmarks, History, Add-ons, Settings, Downloads and
  Recently closed buttons, and adds the bookmarks bar under it; hidden pages
  remain in the menu. Tabs can open at the
  end or after the current tab, their site icons and close buttons can be
  simplified, and the strip can draw fully rounded tabs instead of merging the
  active tab into the toolbar. Reduce motion turns off chrome animation. Changes apply
  immediately — System follows the OS through `prefers-color-scheme`, while a
  named or saved theme fixes its own mode, so an open window restyles without a
  reload.
- **About** (`flint://about`, also in the menu): the version it is running, the
  Chromium, Electron and Node versions behind it, the platform, whether updates
  are configured, where the profile lives, and where its error log is. Every
  value is read from the running build and nothing on the page is sent anywhere.
- **Uninstall** (Settings, or `flint --uninstall`): removes every profile and
  cache, and for an AppImage installed with `--install` the app file, menu entry
  and icon too. A confirmation page lists the paths first. Downloads are never
  deleted.
- **Add-ons** (`Ctrl+Shift+A`, `flint://addons`): browse the Mozilla catalogue in
  one click, then install its "Add to Firefox" package, paste an add-on page or
  `.xpi` URL, or choose a file already on the machine with a native picker. The
  manifest is translated to what Chromium accepts, the add-on is listed with the
  permissions it asked for and every rewrite that was needed, and it can be
  disabled or removed without restarting. Add-ons do not run in private windows.
  **YouTube ads and sponsored segments are an add-on job, not a built-in one:**
  the welcome page's **YouTube Cleanup** button installs uBlock Origin Lite
  (listed on addons.mozilla.org as **uBO Lite**, Manifest V3) and SponsorBlock
  in one click, or they can be added from this page. Both install, pass the
  manifest and Mozilla-signer checks and load through this path. The old
  Manifest V2 uBlock Origin package is not used: its Firefox build depends on
  browser-only APIs and did not block in Chromium. Installing the cleanup also
  removes that old copy if it is present. The browser ships no YouTube script,
  so nothing of ours runs inside the page and the no-content-script property is
  unchanged. Tested on 2026-12-16 with uBO Lite 2026.1214.1444 and SponsorBlock
  6.1.7: uBO Lite's service worker registered with its six rulesets enabled
  (`ublock-filters`, `easylist`, `easyprivacy`, `pgl`, `ublock-badware`,
  `urlhaus-full`); a test page's ad and tracker requests were blocked; and on a
  live video SponsorBlock skipped a 1.342–21.342 s sponsor segment (clock moved
  to 21.34 s and the "Sponsor Skipped" notice showed). Addition-level blocking
  on a real YouTube ad was not watched.
- **Downloads** (`Ctrl+J`): a toolbar button opens the list with live progress —
  the percentage, bytes so far, total size, how fast it is arriving and how long
  is left at that rate — the site it came from, and a way to open or reveal the
  file — plus pause and resume, a way to cancel one still running, a way to start
  a cancelled or failed one again, and the ones that were refused, naming the
  file, the host and the reason. While something is arriving, the toolbar button
  and a new tab page say which file and how long is left. A refused installer can be kept from
  that row: **Download anyway** asks for the same address once, and the file is
  still checked for what it really is when it lands, so a renamed executable is
  deleted even then. Finished downloads are kept in the profile, so the list is
  still there after a restart — the retry offer is not, because a restored row is
  history rather than a page you just asked for. A download that was still
  running when the browser quit is not kept either, because its file is
  incomplete. Files save to the system Downloads folder under the safety rules
  above.
- **Site icons** in the tab strip and on bookmarks. Icons are fetched once per
  host through the page's own session (so the connection rules apply), checked
  to be a real image, capped at 64 KB and cached in the profile; a private
  window keeps its icons in memory and writes none of them.
- **Auto-update** wired to `electron-updater`; inert unless packaged and a feed
  exists.

### Shortcuts

| Action | Keys |
| --- | --- |
| New tab / close tab | `Ctrl+T` / `Ctrl+W` |
| Reopen closed tab | `Ctrl+Shift+T` |
| Pin / unpin this tab | `Ctrl+Alt+P` |
| New private window | `Ctrl+Shift+N` |
| Next / previous tab | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Move tab left / right | `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown` |
| Search open tabs | `Ctrl+Shift+E` |
| Move focus in the tab strip (when focused) | `←`/`→`, `Home`/`End`; `Enter`/`Space` select, `Delete` closes |
| Tab 1–9 / last tab | `Ctrl+1`…`Ctrl+9` / `Ctrl+9` |
| Focus address bar | `Ctrl+L`, `F6`, `Alt+D` |
| Menu | `Alt+E` |
| Command palette | `Ctrl+Shift+Y` |
| Back / forward | `Alt+←` / `Alt+→` |
| Reload / hard reload | `Ctrl+R` / `Ctrl+Shift+R`, `F5` |
| Find in page | `Ctrl+F` |
| Save this page (name and folder) | `Ctrl+D` |
| Bookmarks | `Ctrl+Shift+O` |
| History | `Ctrl+H` |
| Clear browsing data | `Ctrl+Shift+Del` |
| Add-ons | `Ctrl+Shift+A` |
| Assistant | `Ctrl+Shift+K` |
| Downloads | `Ctrl+J` |
| Print / save as PDF | `Ctrl+P` / `Ctrl+Shift+P` |
| Fullscreen | `F11` |
| Settings | `Ctrl+,` |
| Zoom in / out / reset | `Ctrl`+`+` / `Ctrl`+`-` / `Ctrl`+`0` |
| DevTools | `Ctrl+Shift+I`, `F12` |
| Stop loading / close find / leave fullscreen | `Esc` |

## Internal pages

`flint://welcome`, `flint://newtab`, `flint://bookmarks`, `flint://history`,
`flint://sites`, `flint://addons`, `flint://settings`, `flint://assistant`,
`flint://about`, `flint://error?url=…`, `flint://blocked?url=…` and
`flint://site?site=host` are served by the main process over
a privileged scheme. They are rendered as inert HTML with a strict response CSP,
no bridge: the only scripts are per-response nonce'd handlers over
what is already on the page (row filtering on the lists, moving a bookmark with
the folder selector in its Edit menu, the colour picker on settings, and the start
page's search field, which navigates to the configured engine after the query is
encoded).

An action on one of those pages is a **form, and a POST** (`flint://history`
with `clear=1`, `flint://sites` with `clear=all`, `flint://settings` with
`clear=storage|cache|history|all`, `flint://addons` with `install=…`,
`flint://bookmarks` with `newFolder=…`, `renameFolder=…`, `removeFolder=…` or
`move=…&folder=…`). A GET only renders a page, so no URL — a bookmark, a link, a
typed address, a redirect — can change a setting, group a bookmark, erase
history or clear cookies.

That split does two things. It is what lets the scheme work without a bridge:
the form body is the message, so nothing in the page needs to reach the main
process. And it is what stops the web from acting on you: Chromium refuses a
form or a `fetch` from a page to a custom scheme, but it does deliver an `<img>`
or an `<iframe>` aimed at one, so a page could otherwise have fired
`flint://sites?clear=all` on your behalf. Only a top-level navigation is the user
opening a page, so anything else aimed at `flint://` is cancelled in the
session's request filter before the handler runs — and the handler reads actions
from the form body only, never from the query string, so the two are independent
layers.

Each action is `<form class="act">` with `display: contents`, so its button sits
exactly where the link used to and the layout does not gain a box. The one field
a form cannot submit on its own — the colour picker — is submitted by the page's
nonce'd script when the picker closes, into the same POST.

## Memory

Chromium keeps a renderer per tab alive, so cost grows with the number of open
pages. Tabs that are not on screen are therefore released once they have been idle
past the setting, and rebuilt when they are selected again. A background
`flint://newtab` page starts asleep immediately: it is generated locally, so
there is nothing to preload. Ten tabs with nine background new tabs use
**816.0 MB / 5 processes** instead of 1636.5 MB / 14; waking the nine brings the
loaded-tab cost back, as the benchmark's `tenTabsLoaded` records.

A restored session takes the same deferred path: only the saved active tab is
woken, while the rest keep their URL and title as asleep placeholders. Ten saved
tabs restore at **819.7 MB / 5 processes** (median of three, 134 ms to the first
page) and twenty restore at **825.0 MB / 5** (136 ms). Waking every tab brings
those to **1641.7 MB / 14** and **2564.2 MB / 24**, the same loaded-tab ceiling
as a fresh window. “Keep restored tabs awake” in Settings opts into eager loading
for people who prefer immediate switching.

Measured on Linux under Xvfb with the same 20-tab fixture and the same 15-second
settle, summing PSS from `/proc/<pid>/smaps_rollup` so shared Chromium libraries
count once rather than once per process:

| Browser | PSS | processes | renderers |
| --- | --- | --- | --- |
| Chromium 155, 20 tabs | 686 MB | 30 | 23 |
| Flint, 20 tabs | 723–729 MB | 24 | 21 |
| Flint, 1 tab awake + 19 asleep | 512 MB | 5 | 2 |

Idle CPU is 0.0% in both, measured across three 4-second windows with 20 open
tabs. The gap to Chromium is the tracker list in Flint and the distribution's
extensions in Chromium; under Xvfb both GPU processes use software rendering,
which inflates them about equally and is not representative of real hardware.

A local page with 120 subresources fired its load event at **45 ms** with the
filter and tracker lists off, and **50 ms** with them on — about 5 ms of load
event time (7 ms wall) for checking every subresource. The same fixture could
not price DNS or a real TLS handshake: it lives on loopback, which HTTPS upgrades
deliberately exempt and which does not use the resolver. Separate cold lookups of
unique names through the resolver took **79–106 ms in `secure` DoH mode**
against **217–314 ms on the system resolver**; warm lookups were 59–74 ms (secure) and 52–82 ms
(system). Those are resolver costs only, not a page-load claim.

A public-page pass (with HTTP and resolver caches cleared before every sample
and the case order rotated) put the same small pages at **120–309 ms wall**;
that spread is network variance, not a
setting. HTTPS upgrade on `http://www.iana.org/` added about **15 ms** to the
load event in paired samples (example.com showed no change). Filtering and
secure DNS had no consistent direction on these 1–14-resource pages, so the
local filter test above is the better measure of that cost, and the resolver
numbers are the cleaner DNS measure.

## Packaging and releases

```bash
npm run check      # parse all sources and install.sh, verify the built-in Electron security fuses
npm run dist       # AppImage, .deb and .rpm under dist/
npm run dist:dir   # unpacked build, faster for checking packaging
```

`electron-builder` config lives in `package.json` (AppImage, deb, rpm),
with icons generated from [`assets/flint.svg`](assets/flint.svg).

The rpm target goes through `rpmbuild`, so it needs that tool installed
(`sudo apt install rpm`, or `rpm-tools` on Arch); the other two build anywhere.
To skip it on a machine without it, name the targets:
`npx electron-builder --linux AppImage deb`.

What the Linux packages install is what makes them the easy path: `/opt/Flint`,
a `/usr/bin/flint` alternative, the `.desktop` entry and icon, and — on a system
that restricts unprivileged user namespaces — a setuid `chrome-sandbox` plus an
AppArmor profile, which is why the sandbox stays on after `apt install`.

The packaged `.desktop` entry keeps the Chromium sandbox: `linux.executableArgs`
is empty, because electron-builder otherwise injects `--no-sandbox`, which would
silently disable the renderer sandbox in the shipped build. It also claims
`x-scheme-handler/http`, `x-scheme-handler/https` and `text/html`, so a desktop
can offer Flint for a link instead of only launching it by name — and that link
is opened by the first normal window, including when Flint is already running.

The packaged binary has Electron's fuses set (`build.electronFuses`):
`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and `--inspect` are all refused, the
cookie store is encrypted with the OS keychain, and the app loads only from an
`app.asar` whose integrity Electron checks at startup. Cookie
encryption is one-way — a build with the fuse off cannot read a profile the
fused build wrote — which is why it is set in the packaged configuration and
not toggled per release.

The update feed is fixed when the app is built; the updater does not accept a
feed URL from the environment. Update metadata is fetched over HTTPS and
payloads are verified against its sha512. Linux has no OS-level artifact check,
so an installed Linux build trusts the GitHub release that served the update.

Encrypted DNS is on by default. `FLINT_DNS_MODE=automatic` falls back to the
system resolver when the DoH endpoints are unreachable (captive portals, some
corporate networks); `FLINT_DNS_MODE=off` disables it entirely.

Safe Browsing is opt-in too: `FLINT_SAFE_BROWSING_KEY=<Google API key> npm start`
downloads its prefix lists and checks them locally, contacting Google only when a
prefix matches. With no key, no list is downloaded, no address is checked live,
and the weekly lists remain the whole check.

## Honest limits

- No sync, password manager or reading list. Profiles are separate data directories on this machine, not accounts that follow you to another one.
- Installer downloads (`.deb`, `.rpm`, `.AppImage`, `.exe`, `.msi`, …) are refused
  by name. The retry on a refused row is one file, once, and still subject to the
  byte check; there is no setting that turns the rule off. It governs what the
  browser hands the OS, so the way to install something like Steam is its package
  — `sudo pacman -S steam` on Arch and the distributions built on it, `dnf`, `apt`
  or Flatpak elsewhere — or a file fetched with `curl`, neither of which this
  rule touches.
- Suggestions come only from this machine's history and bookmarks: no Google
  Suggest, no popularity ranking, and no search-engine completions. A page is
  suggested once, matched on host, title and path, not fuzzy-matched on typos.
- The phishing list is a hosts list of known-bad domains, not a verdict about a
  site. It is downloaded (about 78,000 hosts, 2–3 MB) and cached for a week, so a
  brand-new phishing domain is not on it until the next refresh, and with no
  network the list is whatever was last cached — or empty. It also contains ad
  and tracker domains, so opening one directly shows the warning.
- Session restore covers one window: the window that saved last is the one that
  comes back, on the same machine, and each restored tab is loaded fresh rather
  than replayed (no back/forward trail or scroll position). Only the saved active
  tab and the pinned ones load at startup; the others keep their titles until
  selected.
- `navigator.geolocation` is refused outright, and there is no Location row to
  grant: Electron's only provider is Google's geolocation web service behind a
  billed API key, and using it would mean sending every location request to
  Google. A grant stored by an older build is ignored and can still be revoked
  on `flint://sites`. Camera, microphone, notification and MIDI prompts work.
- Printing goes through the system print dialog; with no printer installed the
  browser says so instead of failing silently, but it does not offer a preview.
- Icons are cached per host, so two sites on one host (shared hosting, `localhost`
  ports) can show the same icon.
- Add-on packages are only downloaded from `addons.mozilla.org` itself (not any
  `*.mozilla.org` host). A signed package is checked three ways before it is
  unpacked: `mozilla.sf` must record the digest of the manifest read, every file
  the manifest names must still hash to its recorded digest, and the CMS
  signature must verify to Mozilla's add-on-signing root. A digest mismatch and
  an untrusted signer are refused with different messages. An unsigned `.xpi` is
  still installed with a warning — treat one from anywhere else like an
executable — because choosing a local file is your decision, not a silent
  upgrade.
- **Fingerprint protection is API-level, not engine-level.** It perturbs canvas
  reads, offline audio renders and measured text, hides hardware and WebGL
  details, replaces `navigator.userAgentData` with a version-less profile,
  rewrites the `Sec-CH-UA*` request headers to that same profile, reduces the
  `User-Agent` to the engine major and the platform — no `Electron/<version>`, no
  exact build — and reports one `en-US`/UTC/1/1920×1080 landscape profile for
  `navigator.language(s)`, timezone, `Intl` locale defaults, `Date` local methods,
  `devicePixelRatio`, screen geometry (`width`, `height`, available size and
  colour depth; window size stays real) and screen rotation. A page also gets
  one fixed network profile (`navigator.connection` claims 4G, 50 ms, 10 Mbps,
  `wifi`, no save-data), one mains-power battery object (`navigator.getBattery`:
  charging, level 1), one fixed 10 GiB storage quota from
  `navigator.storage.estimate()` (this origin's usage stays real), one fixed JS
  heap limit from `performance.memory` (used and total stay real), and no
  `window.queryLocalFonts` function. What it does not reach is still wide:
  the platform and CPU wording in `User-Agent`, the CSS font list, window
  geometry, and codec/TLS fingerprints are untouched, and a page that renders
  text to a canvas can measure the shift itself. It raises the cost
  of passive fingerprinting; it does not make the browser unlinkable.
  `SECURITY.md` states the boundary in full.
- **Malware-site reputation is local by default; Safe Browsing is opt-in.**
  Known-bad hosts come from the phishing list. The path-level URLhaus list that
  used to add malware URLs by host **and** path is frozen: abuse.ch retired
  every keyless URLhaus download on 2026-10-21 and the endpoint answered 410, so
  the browser no longer fetches it at all. A fresh profile matches nothing
  there, while an existing profile keeps matching the list it last cached. No
  shared access key is shipped. Set
  `FLINT_SAFE_BROWSING_KEY` to a Google Safe Browsing API key to download its
  hash-prefix lists and keep a local filter: a navigation that misses the filter
  is decided without contacting Google, and only a possible match sends its
  4-byte prefixes for full-hash confirmation. Private windows, private-network
  hosts and single-label intranet names are never checked live. The prefix lists
  are refreshed every six hours, so a brand-new campaign can still be missed
  between refreshes. Phishing hosts are covered by the separate hosts list.
- Clearing cookies and site data also clears the storage installed add-ons
  keep, because Chromium clears both in one call. Bookmarks, downloads and the
  saved session are untouched; history has an action of its own.
- Add-ons are Firefox packages running on Chromium, not Firefox itself. An add-on
  that depends on `browser.*`-only APIs can install, load and then fail at
  runtime; the add-ons page says so and lists what had to be rewritten. The
  manifest translation also keeps Manifest V2 background pages loaded, turns a
  Manifest V3 background script into a Chromium module service worker and adds
  an empty `commands` stub for the API Electron lacks; there is no general
  compatibility layer and no AMO catalogue browsing inside the browser.
- YouTube ads and sponsored segments are not blocked or skipped by the browser
  itself: first-party ads need a script inside the page, which Flint does not
  run, and sponsor skipping also needs a lookup service. Install uBlock Origin
  Lite (uBO Lite) and SponsorBlock from the add-ons page or the welcome page's
  **YouTube Cleanup** button; that path is tested, but the result depends on
  those extensions and on YouTube's markup.
- Shortcuts are remapped in Settings, and a command keeps one binding: moving a
  command makes its default stop working rather than leaving a second, hidden
  key behind. `Escape`, `F5`, `F6`, `F11`, `F12` and `Ctrl`+1–9 cannot be moved,
  so a page can never take them. A change applies to the next keystroke; no
  restart is needed.
- Zoom is remembered per site rather than per tab, so two tabs on the same host
  share a level.
- No tab groups. A closed window is restored by `Ctrl+Shift+T`, but the window's
  tabs come back with their back/forward trails only: the scroll position and
  form values of a window that is already closing are not captured, so those tabs
  start at the top. A single closed tab can be brought back one at a time
  (`Ctrl+Shift+T`, the toolbar's *Recently closed* panel, or the history page)
  with all three. Password fields are never read, and moving within a restored
  trail re-requests those pages rather than replaying them from cache.
- The recently closed list keeps the last 25 closed tabs (with normal and
  private entries counted separately), and each restored trail its last 30
  pages. The saved copy drops a page's view state if the profile would grow past
  1 MB.
- One process per tab costs more memory than a shared-site process model;
  sleeping idle tabs is what makes that affordable in practice (see
  [Memory](#memory)).
- A sleeping tab reloads when you return to it. Scroll offset, plain
  `input`/`textarea`/`select` values and the back/forward trail survive; page
  script state does not, so a half-written draft in a rich editor, a paused
  video's position or an open dialog are lost. Audio keeps a tab awake, so
  leaving music playing is safe.
- Sleeping is incremental: one sweep a minute, at most four tabs each, so twenty
  idle tabs take about five minutes to all go — and a tab must have been in the
  background for a minute before it can be released even when memory is tight.
- **Linux only.** The supported set is x64 Linux; Windows and macOS are not
  supported and no builds are made for them. Builds are unsigned unless signing
  is configured for a release.
- The one-command installer is Linux only, and it installs what a release
  publishes: a release from before `SHA256SUMS` was attached has to be
  downloaded by hand, or installed with `--no-verify`. The AppImage it places in
  `~/.local/bin` needs FUSE 2 to run at all, so that fallback is also the one
  that can be blocked by a distribution without it.
- Linux builds need a working Chromium sandbox: the AppImage wants unprivileged
  user namespaces (default on Arch and Fedora; `--no-sandbox` would defeat it),
  while the `.deb` and `.rpm` install a setuid helper and an AppArmor profile
  where that namespace policy is restricted.
- Auto-update has not been proved against a live GitHub release yet: the
  first real update of a published build is still a manual check. On Linux it
  applies to the AppImage and to `.deb`/`.rpm` installs alike, and
  `electron-updater` checks nothing beyond the sha512 in the feed: there is no
  OS-level signature, so an installed Linux build trusts the GitHub release that
  served the update. The Arch and Flatpak packages ship without the feed, so
  pacman and Flatpak own those updates.
- In `secure` DNS mode a network that blocks both DoH resolvers cannot resolve
  anything until the mode is relaxed with `FLINT_DNS_MODE=automatic`.
- The HTTPS upgrade skips hosts where a browser-owned TLS error would be worse
  than plain http: IP literals, `localhost`, `*.local`/`*.lan`/`*.internal` and
  single-label intranet names. A host that fails over https is not downgraded
  automatically; the error page offers **Open without encryption** for a
  non-certificate network failure, and that choice lasts an hour in this
  process, not on disk.
- Homograph detection only flags Latin-plus-confusable mixes; eccentrically
  registered single-script names still render, which is why the omnibox always
  shows the punycode form.

## Documents

- [PRIVACY.md](PRIVACY.md) — the complete list of what the browser fetches on its
  own, where it goes, and what stays in your profile.
- [SECURITY.md](SECURITY.md) — how to report a vulnerability privately, and what
  is in and out of scope.
- [LICENSE](LICENSE) — MIT.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — the licences of the engine,
  the runtime dependencies (including the PKI/ASN.1 verifier) and the filter
  lists.
