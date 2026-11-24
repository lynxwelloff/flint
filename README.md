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
  <img src="assets/screenshots/browsing.png" width="49%" alt="A page open with ten tracker requests stopped, listed by host in the shield panel">
  <img src="assets/screenshots/newtab.png" width="49%" alt="The start page: the Flint mark and one search field">
</p>
<p align="center">
  <img src="assets/screenshots/settings.png" width="49%" alt="Settings: the built-in themes, the theme studio and the accent colours">
  <img src="assets/screenshots/bookmarks.png" width="49%" alt="Bookmarks grouped into folders, in the light theme, with a chip per folder and a selector to move one">
</p>

## Install and run

### One command (Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/lynxwelloff/flint/main/install.sh | sh
```

[`install.sh`](install.sh) reads the latest release, picks the package this
machine can install — `apt` gets the `.deb`, `dnf` the `.rpm`, and every other
distribution the AppImage in `~/.local/bin`, with a menu entry and a `flint`
command beside it — downloads it, and refuses to install anything whose SHA-256
does not match the one published with the release. Re-running it upgrades in
place. `--version 1.0.0` pins a release, `--manager appimage` (or `apt`, `dnf`)
settles the guess, `--prefix` picks another directory and `--dry-run` prints what
it would do without downloading anything. It is a shell script, so it can be read
before it is piped into a shell, and everything below is the same install done
by hand.

Whichever way it installs, Flint lands where a desktop looks for an application:
the `.deb` and `.rpm` put a menu entry and icon in `/usr/share`, the AppImage
writes them into `~/.local/share`, and all of them register for `http`/`https`
links. So it appears in the launcher with its own icon, is found by searching for
its name or for "browser", and can be made the default browser.

The command reads this repository's latest published release; the same installs
done by hand are described below.

### Download a build

Releases carry installable builds — a Linux `.deb`, `.rpm` and AppImage, a Windows
installer and a macOS dmg — on the
[releases page](https://github.com/lynxwelloff/flint/releases). Pick the one your
system already knows how to install.

**Supported platforms for 1.0** are x64 Linux (`.deb`, `.rpm`, AppImage, Arch
PKGBUILD, Flatpak), x64 Windows (NSIS) and arm64 macOS (dmg). Arm64 Linux and
Windows and Intel macOS are not built; that is deliberate scope for this release,
not a missing download.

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
packages remove the feed because pacman and Flatpak own those files.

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

Flint has no official pacman package and no published AUR package yet. The
AppImage is the simplest install on Arch Linux and the distributions built on it — Omarchy,
EndeavourOS, CachyOS, Manjaro, Garuda Linux and the rest. It is the same x86_64
build as the other Linux downloads and needs no compilation. A source PKGBUILD
is included for a native local package.

#### Install the AppImage

Download `Flint-<version>-linux-x86_64.AppImage` from the
[releases page](https://github.com/lynxwelloff/flint/releases), then:

```bash
sudo pacman -S --needed fuse2 gtk3 xdg-utils
mkdir -p ~/Applications
mv Flint-<version>-linux-x86_64.AppImage ~/Applications/  # from the download directory
chmod +x ~/Applications/Flint-<version>-linux-x86_64.AppImage
~/Applications/Flint-<version>-linux-x86_64.AppImage --install
```

The `--install` step writes `flint.desktop` and its icon into `~/.local/share/`,
so Flint appears in the Omarchy launcher and can be made the default browser.
Launch it from the menu, or with:

```bash
gtk-launch flint
```

The entry points at the file's absolute path, so run `--install` again if you
move or rename the AppImage. Arch enables unprivileged user namespaces, so the
sandbox works without `--no-sandbox`.

To remove the integration and the file:

```bash
rm -f ~/.local/share/applications/flint.desktop \
      ~/.local/share/icons/hicolor/512x512/apps/flint.png \
      ~/Applications/Flint-<version>-linux-x86_64.AppImage
update-desktop-database ~/.local/share/applications 2>/dev/null || true
```

Your profile at `~/.config/Flint` is not touched; delete it separately if you
want a clean start. The AppImage does not self-update until a published release
feed exists, and it is not updated by `pacman -Syu`.

`fuse2`, not `fuse3`, is what the AppImage runtime needs. If it reports that
`libfuse.so.2` is missing, install `fuse2` rather than running the browser as
root. Omarchy ships it already.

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
`rpm-tools`; naming only the AppImage avoids that:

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
is not an AUR recipe; the updater feed is removed from the packaged tree because
pacman owns those files. Removing it with `sudo pacman -R flint` leaves the
profile in `~/.config/Flint` alone.

There is no official `flint` package in the Arch repositories or the AUR as of
this writing, and converting the `.deb` with `debtap` is not a supported
install. An AUR `flint-bin` recipe template and renderer are in
`packaging/arch/flint-bin`; the release workflow renders the recipe from the
AppImage it just built and attaches it to the draft release, so its checksum
comes from the real artifact rather than a hand copy. A Flathub recipe is in `packaging/flatpak`; submitting it to Flathub is a later step.

**macOS** — open the dmg and drag Flint into Applications. The build is pinned
to arm64 and runs on the arm64 `macos-latest` runner, so an Intel Mac has no
build here.

**Windows** — run the installer. It installs for the current user and lets you
choose the folder rather than requiring an administrator.

If a build is unsigned, macOS Gatekeeper and Windows SmartScreen will warn on
first launch. The release notes say which builds are affected and the exact
click-through to use; everything else on this page assumes the warning has been
handled the way your platform documents it.

### From source

| Requirement | |
| --- | --- |
| Node.js 20 or newer | check with `node -v`; `package.json` declares `engines`, so npm warns on older versions |
| Linux, macOS or Windows | a Linux desktop also needs unprivileged user namespaces so the Chromium sandbox can start (default on Arch and Fedora, restricted on Ubuntu 24.04 and later) |
| ~400 MB of disk | mostly the Electron download |

```bash
npm ci          # installs the pinned Electron build; nothing is compiled
npm start       # normal window
npm run dev     # same window, with DevTools open
```

`npm start` opens a real window with a real Chromium engine. The first launch
creates a profile at `~/.config/Flint` (or the platform equivalent) and warms the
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

For the optional Gecko path (`npm run gecko`), `Firefox was not found` means
install Firefox or set `FLINT_GECKO_FIREFOX`; a policy failure means the
machine-level file needs `npm run gecko -- --install-policies`.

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
  changed, at most once per frame — measured in the e2e harness as 2 DOM updates
  for 5 state messages on a tracker-heavy load.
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
| Windows | `window.open` becomes a managed tab with no attacker-controlled geometry; `did-create-window` children are closed |
| Certificates | `certificate-error` is always cancelled — expired, misissued and self-signed certs never render |
| Transport | Every plain-`http` page request is rewritten to `https` before it is sent, so the unencrypted request never leaves the browser. A host with no working TLS falls back to `http` once per hour; a certificate failure is never a reason to fall back |
| Downloads | Executables, installers and macro-enabled Office documents are cancelled by name; every saved file's first bytes are then checked, so a `.pdf` that is really a PE/ELF/Mach-O binary or a script is deleted on arrival. A file that passes is then marked as having come from the internet (`Zone.Identifier` on Windows, `com.apple.quarantine` on macOS, and on Linux both the origin URL and GNOME's `download-uri` record), so the rest of the system treats it as untrusted too. **Keep anyway** on a refused row retries that one address, once, and the byte check still runs when it arrives |
| Phishing | Hosts that mix Latin with a confusable script (`аpple.com`) are flagged in the address bar, and hostnames are always shown in punycode so a spoofed name cannot be read as the real one. Cited hosts (from a maintained malware/phishing hosts list, refreshed weekly) are never loaded at all: a top-level navigation or a redirect to one is replaced by a full-page warning |
| DNS | Queries go through DNS-over-HTTPS (`secure` mode, two independent resolvers) instead of the plaintext system resolver |
| Browsing data | Kept locally as JSON; the UI runs in a separate in-memory session, so page cookies are unreachable from the shell. Named profiles are separate data directories |
| Privacy | WebRTC ICE restricted to the public interface; private windows use a throwaway in-memory partition and record no history; Chromium's own autofill, optimisation-hint and translation calls to Google are switched off at startup; page fingerprinting is blunted with canvas, WebGL, offline-audio and text-metric perturbation, and client hints are generalised on both sides — the `navigator.userAgentData` a page reads and the `Sec-CH-UA*` request headers Chromium would otherwise send with the exact build, CPU and OS version; known-bad hosts from a local phishing list, with optional live Safe Browsing hash-prefix checks; the path-level URLhaus list is frozen since abuse.ch retired keyless downloads on 2026-10-21 (see *Honest limits*) |

The whole policy layer is pure functions in [`src/main/policy.js`](src/main/policy.js)
so it can be read and tested in one place.

## Features

- **A menu** (`Alt+E`, the button at the right of the toolbar) for everything the
  browser can do — new tab and private window, history, bookmarks, downloads,
  find, zoom, print, fullscreen, clearing browsing data, making Flint the default
  browser and settings — so none of it depends on knowing a keystroke. It floats
  over the page instead of pushing it down, and dismisses on `Esc` or the next
  click outside it. The keyboard shortcuts are still there, and the menu shows
  them.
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
  keyboard reordering (`Ctrl+Shift+PageUp`/`PageDown`), a searchable list of the
  open tabs (`Ctrl+Shift+E`) and a right-click menu for pinning a tab,
  duplicating it, moving it, muting it, closing it or closing every other tab.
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
  page that is already saved. The bookmarks page lists each folder under its own
  heading and count, moves a bookmark with the selector on its row, and makes,
  renames and deletes folders; deleting a folder keeps the pages it held and
  returns them to the ungrouped list. The optional **bookmarks bar** under the
  toolbar gives each folder one chip that opens its pages, and shows the pages
  in no folder beside it — it is off until switched on in Settings, stays out of
  the way when nothing is kept, scrolls sideways instead of pushing the toolbar
  around, and opens a bookmark in a background tab on a middle-click. Imported
  pages arrive ungrouped and are sorted afterwards.  **History** (`Ctrl+H`,
  `flint://history`) has the same search, delete and clear-all. Both pages can
  also write out what they keep — bookmarks as the `bookmarks.html` another
  browser imports, history as CSV — so the data is not trapped in this profile.
- **First run** opens `flint://welcome`: the two questions worth asking once —
  the bookmarks you already have, and whether links from other apps should come
  here — each with a button, and `Start browsing` as a plain link. It is shown
  once per profile, recorded beside the profile's data, and never for a private
  window.
- **Bookmark import** from another browser: `flint://welcome`,
  `flint://bookmarks`, the new-tab page while it is still empty, and Settings all
  open a file picker for a `bookmarks.html` — the export Chrome, Firefox, Edge,
  Safari and Opera all write. Folders are flattened
  into one list, `&amp;` and other entities are decoded, and an address already
  kept is skipped, so importing the same file twice adds nothing. Bookmarklets
  and Firefox's `place:` smart folders are not imported: neither is a page a tab
  may open.
- **The default browser** is offered once on the welcome page and in a bar under
  the toolbar rather than as a modal, and can be asked for again from the menu or
  from Settings. It is the real setting on
  each platform — `xdg-settings` with the `flint.desktop` entry on Linux, the
  registered `http`/`https` handlers on macOS and Windows — and the answer is
  reported honestly: where the system keeps the choice for itself (Windows,
  usually) the browser says to pick Flint there instead of claiming success.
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
  upgraded to HTTPS first. The Start page card chooses Minimal or Custom, the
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
- **Add-ons** (`Ctrl+Shift+A`, `flint://addons`): browse the Mozilla catalogue in
  one click, then install its "Add to Firefox" package, paste an add-on page or
  `.xpi` URL, or choose a file already on the machine with a native picker. The
  manifest is translated to what Chromium accepts, the add-on is listed with the
  permissions it asked for and every rewrite that was needed, and it can be
  disabled or removed without restarting. Add-ons do not run in private windows.
  **YouTube ads and sponsored segments are an add-on job, not a built-in one:**
  uBlock Origin 1.76.4 and SponsorBlock 6.1.7 install, pass the manifest and
  Mozilla-signer checks and load through this path, and what they do on a page is their own
  behaviour. The browser ships no YouTube script, so nothing of ours runs inside
  the page and the no-content-script property is unchanged. Smoke-tested on
  2026-11-20 on a live video with Flint's own lists off: SponsorBlock moved the
  clock straight to the end of that video's 0–61.27 s sponsor segment (the same
  run without add-ons stayed at 0 s), while uBlock Origin loaded but the session
  was served no ad, so its ad blocking is not demonstrated by this test.
  `npm run test:addons` repeats it; it needs the network and is not part of CI.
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
| Downloads | `Ctrl+J` |
| Print / save as PDF | `Ctrl+P` / `Ctrl+Shift+P` |
| Fullscreen | `F11` |
| Settings | `Ctrl+,` |
| Zoom in / out / reset | `Ctrl`+`+` / `Ctrl`+`-` / `Ctrl`+`0` |
| DevTools | `Ctrl+Shift+I`, `F12` |
| Stop loading / close find / leave fullscreen | `Esc` |

On macOS `Cmd` replaces `Ctrl`.

## Internal pages

`flint://welcome`, `flint://newtab`, `flint://bookmarks`, `flint://history`,
`flint://sites`, `flint://addons`, `flint://settings`, `flint://about`,
`flint://error?url=…`, `flint://blocked?url=…` and `flint://site?site=host` are served by the main process over
a privileged scheme. They are rendered as inert HTML with a strict response CSP,
no bridge: the only scripts are per-response nonce'd handlers over
what is already on the page (row filtering on the lists, moving a bookmark with
the folder selector on its own row, the colour picker on settings, and the start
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
for people who prefer immediate switching. `BENCH_SESSION=10 npm run bench` (or
`20`) records both states.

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

A public-page pass (`BENCH_RUNS=5 npm run bench:network`, with HTTP and resolver
caches cleared before every sample and the case order rotated) put the same
small pages at **120–309 ms wall**; that spread is network variance, not a
setting. HTTPS upgrade on `http://www.iana.org/` added about **15 ms** to the
load event in paired samples (example.com showed no change). Filtering and
secure DNS had no consistent direction on these 1–14-resource pages, so the
local filter test above is the better measure of that cost, and the resolver
numbers are the cleaner DNS measure.

## Rust migration

`rust/flint-core` is the first crate of the move away from Electron. It holds
only engine-independent decisions — URL admission, address-bar resolution,
download safety, permissions, host classification, the phishing host list,
idle-tab planning and profile validation — ported from `src/main/policy.js`,
`phishing.js`, `sleep.js` and `store.js`. The Electron shell still ships. A
wry/WebKitGTK spike was built in a Flatpak GNOME SDK: with one tab it used
491.8 MB and reached first load in 94 ms, against 816.8 MB and 324 ms for
Electron; with ten tabs it used 2328.9 MB against 1633.1 MB, because each tab
gets its own web process. wry does not enable WebKit's sandbox by default, and
it was off in that measurement; forcing it works but adds processes and load
time. `.xpi`/DevTools parity is also missing. It failed the engine gates and is not
being adopted; the harness and raw data are in `rust/spikes/wry-shell`. A CEF
spike using the official Chromium-156 binary distribution and stock `cefsimple`
was also measured: with ten native windows it used 2268.9 MB across 18
processes, against 1628.4 MB / 14 processes for Electron, even with CEF's
sandbox off. It is rejected too; both Rust-shell candidates failed the engine
gates. The shipping browser stays on Electron, with `rust/flint-core` as its
tested policy layer. Dropping Chromium without a measured replacement would
still cost extension support and site isolation. Servo was added to the same gate
on 2026-11-19 and is not adopted either, by inspection rather than by
measurement: it has no per-site isolation or documented renderer sandbox yet, no
WebExtensions path, and a compatibility record built one site at a time. The
gate status and the conditions for reopening it are in [`rust/ENGINE.md`](rust/ENGINE.md).

`npm run test:rust` runs both implementations over 426 shared cases and fails on
disagreement, so the port cannot drift from the browser it is meant to replace.
The crate is not packaged into the app and adds no runtime dependency.
`npm run bench` records the Electron startup and memory baseline on this
machine. The same benchmark is a CI gate: [`scripts/check-bench.cjs`](scripts/check-bench.cjs)
takes the median of three runs and compares it with
[`test/bench-baseline.json`](test/bench-baseline.json), failing only when a
metric leaves its deliberately wide budget — 3x plus 2 s for a timing, 1.5x
plus 96 MB for memory. `npm run check:bench -- bench.json` applies the same
arithmetic locally. See [`rust/README.md`](rust/README.md) for the milestone order and
[`rust/ENGINE.md`](rust/ENGINE.md) for the wry-vs-CEF gates and numbers.

## Gecko (optional, not the shipping engine)

Flint ships on Electron, and Electron cannot run Gecko: its API is Chromium's
content layer, and Firefox has had no supported desktop embedding API since
XULRunner was removed. A Gecko Flint is therefore a Firefox distribution, not a
flag on this app.

[`gecko/`](gecko/README.md) is that distribution layer: a `user.js` with
resist-fingerprinting and letterboxing, telemetry and recommendations off,
permanent private browsing, tracking protection and partitioned cookies,
Mullvad DoH without fallback, WebRTC address limiting, NTLM and OS root
certificates off, a `policies.json` for what only a distribution can lock (no
Pocket, Sync or studies, HTTPS-Only, uBlock Origin force-installed), a
phishing-shield WebExtension that replaces the Safe Browsing lookups the profile
turns off, and Standard/Safer/Safest levels. [`gecko/FORK.md`](gecko/FORK.md) is
what a branded Firefox fork would still need.

```bash
npm run gecko                                # hardened profile, standard level
npm run gecko -- --security-level safer      # Standard, Safer or Safest
npm run gecko:install                        # desktop entry and icon (Linux, no root)
npm run gecko:uninstall                      # remove the menu entry
npm run gecko -- --install-policies          # the lockable policy file (needs root)
npm run gecko:xpi                            # package the phishing shield as an XPI
npm run gecko:version                        # manifest, built XPI and AMO listing agree
npm run test:gecko                           # prove a listed host is blocked in Firefox
npm run bench:gecko                          # plain Firefox vs the Flint profile (needs Firefox)
```

`bench:gecko` runs a deterministic ten-page loopback corpus through a plain
Firefox profile and the Flint profile, alternating the order, and reports cold
start, per-page paint and the total. The committed baseline is
`test/gecko-bench-baseline.json`; it is an offline profile comparison on one
machine, not a public-site speed claim. Safest is excluded because the corpus
reports its own paint through JavaScript.


`--distribution-dir` writes the shield into a fork's `distribution/extensions`
instead of generating an AMO policy, which is the path [`gecko/FORK.md`](gecko/FORK.md)
describes; stock Firefox still needs a signature.

The shield is **not published signed while this repository is private**, so a
stock Firefox installs it only as a temporary add-on that disappears when the
browser exits. Until a signed XPI and its forced-install URL are published, the
Gecko profile has **no phishing protection** from the shield; the profile notes
this rather than implying a protection it does not deliver.

It does not change the Electron app, and it is not a substitute for the measured
engine decision in [`rust/ENGINE.md`](rust/ENGINE.md).

## Verification

```bash
npm run lint      # every source and test file parses, then ESLint reads them
npm run typecheck # the main process, the chrome UI and the preload bridge are checked as JavaScript (checkJs)
npm run check:versions # package.json, the Arch PKGBUILD, the Flatpak metadata and the tag agree
npm run test:rust # Rust core agrees with the shipping JavaScript on 426 cases
npm run bench     # Electron startup and memory baseline (needs Xvfb)
npm run check:bench -- bench.json # compare saved runs with the CI budget
npm run bench:gecko # Gecko cold-start/page profile benchmark (needs Firefox)
npm test          # 444 unit tests: policy, client hints, user agent, keybindings, settings, themes and their contrast, start-page choices, news feed parsing, weather, error-log redaction, sleep, https, add-ons, zoom, downloads, icons, store, bookmark folders, pinned tabs, vertical tabs, profile names, security, shortcuts and remapping, menu, sign-in, suggestions, phishing list, Safe Browsing hashing, prefix lists and lookups, bookmark import, default-browser detection, AppImage desktop entry, the install script, package repository and RPM signing, AUR recipe rendering, Flatpak CI staging, version consistency, update-feed metadata, README counts, remote feed health, source rules, the Gecko profile, phishing extension, XPI packaging, fork packaging, version sync and security levels
npm run test:rpm  # real rpmbuild/rpmsign smoke test (needs rpm; CI installs it)
test/repo-install.sh # signed apt/dnf installs in containers (needs Docker)
npm run test:e2e  # 515 checks against the real browser (needs a display; Xvfb on Linux)
npm run test:update # updater fetches a local HTTPS feed, downloads, refuses a bad sha512
npm run test:addons # live YouTube add-on smoke (needs the network and a display; not in CI)
npm run check:feeds # every remote source the browser fetches still answers with usable data (needs the network; runs weekly in its own workflow)
```

`npm run bench:network` is a network-dependent public-page profile, not part of
CI. It clears caches between samples and rotates each setting, so it is useful
for checking a network change without mistaking the first load for a trend.
`npm run check:feeds` asks each remote source — the phishing hosts list, the four
news feeds and the weather endpoint — for the status, size and shape the parser
expects, so a retired or moved feed fails a check instead of quietly going stale.
The frozen URLhaus list is deliberately not among them: it is known dead and
documented as frozen, and a check that always fails teaches people to ignore it.
It runs on a schedule rather than in the push gate —
[`.github/workflows/feeds.yml`](.github/workflows/feeds.yml), every Monday —
because a provider's outage says nothing about the commit being tested. A red
run there names the source that moved and the reason it gave; if the source is
gone for good, the README is what changes.
`npm run test:addons` is the other network-dependent check: it installs uBlock
Origin and SponsorBlock into a throwaway profile, loads a live video and reports
what the clock and the ad markers did. It repeats the dated result above rather
than asserting one, and it is not part of CI for the same reason.

Everything here that is about this repository's own correctness runs
in CI — [`.github/workflows/ci.yml`](.github/workflows/ci.yml) on
every push to `main` and every pull request — as ten jobs: the parse, lint, typecheck,
version check and unit suite together; the Rust policy crate against the
JavaScript it mirrors; the Gecko profile, extension and a phishing-shield run
inside Firefox (the Gecko *benchmark* is not in that job: it needs its own
Firefox install and is not a pass/fail check); the same unit suite plus an
unpacked package on Windows and macOS
(one matrix job, two runners), which also launches the packaged application; the
offline performance budget (three runs, median, wide allowances); the real
`rpmbuild`/`rpmsign` smoke test; the apt/dnf installs in clean Debian and Fedora
containers; the Flatpak manifest, generated sources, an offline build and a
launch check; and the end-to-end suite under Xvfb. The workflow can also be started by hand now. The parse check runs
first and covers every file, including modules neither suite happens to import
yet, and ESLint runs beside it over the same tree and the two suites; the
`checkJs` pass then typechecks the main process, which is where the browser's
policy, sessions and IPC live. The two counts in the block above are compared with what the suites
actually ran, so adding a test means updating the README in the same change.
The AppImage desktop-entry and `install.sh` checks are Linux-only and report as
skipped on the other two runners, which still counts them in the total; the
package check builds `--dir` on each of those runners, so the Windows unpacked
tree and the macOS `.app` are produced on the platform that runs them.
The release workflow calls that same file, so a tag is gated on exactly what a
pull request is. `check:feeds` is the one check in CI outside that gate: its own
workflow runs it weekly, so a dead source is a named failure on a Monday instead
of a line in a log nobody reads.

The unit suite covers URL resolution, permission decisions, the installer script
(its syntax under a POSIX shell, the options it documents, the asset each package
manager maps to, a package manager it does not know, and a version that would
escape the release URL), settings (including the optional bookmarks bar), a reading-font name that
cannot carry CSS and one that survives a profile reload, and accent validation, the shortcut map (including `Ctrl+9` as the last tab,
`Ctrl+Shift+T` reopening rather than opening, `Ctrl+Shift+PageUp` moving a tab
rather than cycling, `Ctrl+Shift+E` opening tab search, `Ctrl+P` printing while
`Ctrl+Shift+P` saves and `Ctrl+Alt+P` pins, and `Ctrl+Shift+Del` opening the data
card), the sign-in
prompt (the host it names, what a proxy challenge and an empty answer do, the
caps on typed values), the context-menu descriptions (what a link, an image,
a field and a selection get, that a `javascript:` link gets nothing, and that a
tab at either end cannot be moved past it) and the
window rectangle kept in the profile (a value below the minimum, a hand-edited
fraction or an absurd offset is refused rather than restored), the bookmark
export parser (folders flattened, entities decoded, a `javascript:` bookmarklet
and a Firefox `place:` smart folder refused, duplicates collapsed, the title
cleaned and capped, a truncated link skipped and a file of 2250 links held to the
store's own cap), the default-browser check (which desktop entry counts as Flint,
what a `xdg-settings` answer means, the mime-handler fallback, a desktop that
refuses the change reported as a refusal, an unpackaged build refusing to name an
entry it does not install, and macOS/Windows reading Electron's handler
registration), the AppImage desktop entry (an `Exec` line that quotes spaces and
quotes, the icon written beside it, a second install replacing the first rather
than adding one, a missing icon still leaving a usable entry, a desktop without
`update-desktop-database` not failing the install, and a non-AppImage writing
nothing at all), the
zoom step sequence, download-name handling and content sniffing, the single-use
permission behind a kept installer (one address, one session, one use, and it
expires), the recently closed
store (validating addresses, trails and view state, and rejecting malformed
entries), the tab-sleeping policy (which tabs are eligible, oldest first, the
one-minute floor under memory pressure, the per-sweep cap, that a timeout of
never means never, and that a pinned tab is never released), the pinned tab's
place in the saved session (saved ahead of the rest, the pinned block restored
first, the tab that was in front still in front, and a `pinned: "yes"` in a
hand-edited file not pinning anything), the tab menu's move rows stopping at the
edge of the pinned block rather than at the end of the strip, homograph detection, the add-on installer (ZIP parsing, manifest translation,
the `addons.mozilla.org` allowlist, registry persistence, enable/disable/remove),
the favicon cache (image sniffing, size cap, bounding, persistence, no writes
from a private window), the HTTPS upgrade (which requests qualify, the hosts it
exempts, the retry-after-failure and downgrade-only-after-upgrade rules, and the
certificate-error boundary), the download-name sanitiser (path, control and bidi
characters, and a dot inside a name not being read as an extension), the add-on source allowlist, the bookmarks/history/exception store
(including bookmark folders — made, renamed, removed with their pages kept, a
folder name collapsed to one bounded line, a page whose folder is no longer in
the profile falling back to the ungrouped list — a hand-edited profile full of
nonsense, which is validated on load rather than trusted, and the two first-run
flags that make a question and the welcome page happen once) and the visit journal (an append that leaves the list
alone, replay order across a restart, a line cut short by a crash costing only
its own visit, a removed page staying removed, and the fold that keeps the
journal bounded), the suggestion ranker (host beats title, a bookmark above a
visit, one row per page, no internal or `data:` pages, the cap), the package
repository builder (ar/tar parsing in gzip, xz and zstd, per-architecture
indexes, a `Release` whose checksums match the pool, an unsigned tree said to be
unsigned, and the gpg calls that sign one), the version guard (the three recipe
files and the release tag) and the update feed (a checksum that does not match
its artifact, a missing file, a stale version and the packaged
`app-update.yml`), the profile error log (an ISO timestamp and stack, one
rotation at its cap, a write that cannot fail, and a reason that is not an
`Error`), the benchmark budget (the median of repeated runs, the allowance
arithmetic, and a metric that was not reported failing instead of passing), and
the phishing
list (hosts-file, adblock and bare-domain formats, subdomain matching without
matching the parent, case and trailing dots, the cached list used without a
network call, a stale cache refreshed and rewritten, a failed refresh keeping
what was there, and an injected list never replaced by a download).

The e2e harness boots the actual window, serves a local page and asserts, among
other things: sandbox and missing `require`/`process`/bridge inside pages,
permission denial and per-site granting, tracker blocking with per-host stats,
exceptions taking effect on a real reload, `window.open` → managed tab, refused
`javascript:`/`file:` navigations, refused self-signed certificates, find-in-page
match counts, bookmarks/history round-trips through `flint://` pages, `Ctrl+D` opening a row
that names the page and offers its folders while saving nothing until it is
submitted, its save reaching the store and the star, reopening that row to edit
or remove the bookmark it saved, a folder created on the
bookmarks page, a bookmark moved into it from the selector on its row, the page
grouping it under that folder's heading, the folder renamed with its pages kept,
and a folder chip on the bar opening the folder's own page, an `<img>`
or an `<iframe>` aimed at a `flint://` action reaching nothing, a GET carrying
the old action parameters changing nothing, while the same action posted from
the page's own form still lands, private-session isolation with no history
recorded, the first page load being filtered, a homograph host being flagged and shown in punycode, a disguised
executable being deleted after download while a genuine text file survives,
the tab strip's DOM cost per load, a pinned tab moving to the front of the strip
and drawn as an icon with no title or close button, `Ctrl+Alt+P` pinning and
unpinning the tab in front without disturbing print or save-as-PDF, that pin,
staying pinned in
the saved session ahead of the rest, coming back loaded in a restored window,
surviving a memory-pressure sweep that releases the tabs beside it, and staying
open when every other tab is closed,
the new-tab button sitting against the last
tab right after its close button rather than at the far end of the strip, a new
tab starting with the cursor in the address bar, `Ctrl+9` reaching the last tab,
`Ctrl+Shift+PageUp`/`PageDown` moving the active tab and leaving it active, a
tab dragged onto another moving there without changing the tab in front, a tab
dragged out opening the same address in a new window and leaving the old one,
a tab dropped on another window's strip being adopted there and leaving the old
window, the optional clock, weather, news and scratch-note widgets appearing only
when switched on, the note surviving a POST and reload, the news refresh button
bypassing the cache, the preset feed picker changing the stored feed,
`Ctrl+Shift+E` opening a tab list that filters by address and opens the chosen
tab, a closed tab reopening on `Ctrl+Shift+T` with its back/forward trail,
scroll position and form values, a window closed with two tabs in it listed as
one entry and restored by `Ctrl+Shift+T` with both tabs, the
toolbar's recently closed panel reopening a tab by click, that list surviving a
browser restart but not carrying tabs closed in a private window, the optional
bookmarks bar appearing with the kept pages and listing them, a bookmark opening
on a click, a middle-click opening it in a background tab without changing the
tab in front, and the bar hiding again when switched off,
a 401 opening a sign-in prompt that names the host, re-asks after a wrong
password and loads the page with the right one, the browsing-data card clearing
cookies and history only when its own form is posted, an idle
background tab being released and its renderer process leaving, the strip marking
it, a click waking it with scroll position, form values and trail intact, low
memory releasing tabs with the timeout switched off, the timeout being chosen and
marked on the settings page, a released tab still closing cleanly, the redesigned start page
rendering its search field and quick links, its form sending an encoded query,
that it starts with only the mark and search field, Custom mode adding each
chosen section, a fake RSS feed filling the news widget with safe links, a failed
feed saying so instead of looking empty, a fake weather response filling its
widget, the
search field sending an encoded query, a named theme
reaching the chrome, internal pages and tab backgrounds, a theme being saved,
edited and deleted through the studio, a tab's speaker muting and unmuting that
tab, `F11` filling the screen and `Esc` leaving
it, the window rectangle being written to the profile, a deliberately crashed
renderer becoming an error page that reloads its address, the history
page listing and reopening a recently closed tab, a finished download being kept in the profile,
a private download being saved and listed in its own window without ever
reaching the profile, a private window not seeing tabs closed in normal
windows, themes and accents (including a custom colour) reaching
both the chrome and the internal pages, the theme studio's name field taking the
theme's field colour rather than the native grey box, an about page naming the version and
the engine behind it without a bridge, a reading font reaching the chrome,
the internal pages, the new tab page, the browser menu and a web page — including
one already open when the setting changes — while code keeps its monospace and
clearing the setting puts everything back, settings surviving a redirect
back to a clean URL, the sites overview listing and revoking an exception, zoom
being remembered per site and reset by `Ctrl+0`, a Firefox add-on package
installing with its content script actually running, the add-ons page listing,
disabling and removing it, a package chosen from a file installing and a
cancelled picker doing nothing, the downloads panel showing a saved file,one that can be opened and a refused one, a safe file with a dot in its name
(`app.js.map`) being saved rather than refused, an installer refused by name and then kept
once from its own row while a disguised one kept the same way is still deleted
by the byte check and the row says which kind it really was, a slow installer
kept from its row running with the same pause and cancel controls as any other
download, a running download showing its percentage, its rate and the time left
before being paused and
resumed to a complete file, cancelled with its partial file removed and started
again from the same row, an interrupted transfer failing with the same way back,
the toolbar button and the new tab page saying what is arriving and how long
is left, site icons
reaching the tab strip and the bookmarks list, a
plain-http host being requested over https first and reaching the page over http
only after that fails (proved by counting the failed loads), the setting opening
`http` as written instead, a bad certificate never being answered with plain
`http`, a failed load keeping its address and retrying it on reload once the
server is back, `Esc` closing the find bar from inside page content, an open
panel pushing page content down instead of covering its top, and DNS resolving
through the encrypted resolver, a page's permission request opening a prompt that
names the site and the device, `Esc` denying it without writing an exception, an
allowed-once request actually reaching the page while the site is left without a
rule, a reloaded page asking again and *allow for this site* being written to the
profile, `Ctrl+Shift+P` producing a file that starts with `%PDF-` and is named
after the page title, an inline PDF opening in the viewer instead of a blank
tab, typing into the address bar listing the matching bookmarked page with a star,
arrow keys highlighting it and `Enter` opening it, `Esc` closing the list while
keeping what was typed, a listed host (and its subdomain) being replaced by the
warning page with the blocked address left in the address bar while an unlisted
page still loads, a second window opened after a "restart" bringing back the
saved tabs, one for one, on the tab that was in front, the menu opening from its
button and from `Alt+E` in page content, listing every page and control, floating
without moving the page and closing without moving it, the current zoom showing
in the menu, a bookmarks export imported through the page's own form with its
addresses decoded and its bookmarklet left behind, the same file imported twice adding
nothing and saying so, the new-tab page offering the import while empty and
stopping once something is kept, a first run opening the welcome page instead of
a blank tab and recording that it did (so it is not shown again, and is not
history itself), that page refusing to offer a default-browser button the build
cannot honour, the same page and Settings offering it once a working platform
answer exists and reporting the outcome, the first run's bar offering to become
the default browser, the bar coming down when answered, the answer written into
the profile and the outcome reported in the chrome, and no unhandled rejection
reaching the main process.

## Packaging and releases

```bash
npm run dist       # AppImage, .deb and .rpm under dist/
npm run dist:dir   # unpacked build, faster for checking packaging
```

`electron-builder` config lives in `package.json` (AppImage, deb, rpm, dmg,
nsis), with icons generated from [`assets/flint.svg`](assets/flint.svg).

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
`app.asar` whose integrity Electron checks on macOS and Windows. Cookie
encryption is one-way — a build with the fuse off cannot read a profile the
fused build wrote — which is why it is set in the packaged configuration and
not toggled per release.

`npm run repo` turns a directory of built packages into the static apt and dnf
repositories a package manager can point at:

```bash
npm run repo -- --artifacts dist --out repo --url https://example.com/flint
```

It writes `repo/apt/dists/stable/…` with one `Packages` index per architecture
and `repo/rpm/repodata/…` beside a copy of each rpm, plus `flint.asc` and
`RPM-GPG-KEY-flint` when `FLINT_REPO_KEY` holds an armored private key (and
`FLINT_REPO_PASSPHRASE` its passphrase). Without a key the tree is built
unsigned and the log says so. The output is plain files: publish `repo/`
anywhere static, then use `deb [signed-by=…] <url>/apt stable main` and
`baseurl=<url>/rpm/`. `createrepo_c` builds the rpm metadata, `rpm` provides
`rpmsign`, and `xz` unpacks the `.deb` control archives electron-builder writes.
The tag workflow runs the same script over the release's own packages and
deploys the tree to GitHub Pages when
`FLINT_REPO_KEY` is set; with no key it publishes no repository rather than an
unsigned one.

`npm run bootstrap` writes the one-time setup files beside that tree: a
`flint-repo_<version>_all.deb` that installs the key and an apt source list, plus
`flint.repo` and `RPM-GPG-KEY-flint` for dnf.

```bash
npm run bootstrap -- --key repo/apt/flint.asc --url https://example.com/flint --out repo
```

It reads the same public key and URL as `npm run repo`, and refuses a URL that
is not public HTTPS.

Each release build verifies the feed it just wrote: every `latest*.yml`
checksum and size against the artifact it names, and the packaged
`app-update.yml` against this repository. When a signing secret is set it also
proves the artifact was signed — a macOS app carrying a Developer ID signature
(with a stapled app when notarized), or a Windows installer whose Authenticode
signature verifies. The checks read `dist/` after `electron-builder --publish`,
which is what writes those files; `npm run dist:dir` does not.

Once the release is published, [`.github/workflows/verify-release.yml`](.github/workflows/verify-release.yml)
downloads the published assets and checks them again: every `latest*.yml`
checksum and size, the attached `PKGBUILD` against the published AppImage, and
the macOS and Windows signatures when certificates are configured. It can also
be run by hand with a tag.

CI also lints the Flatpak manifest with Flathub's linter, validates the
AppStream metadata offline, regenerates `node-sources.json` to prove it matches
`package-lock.json`, and builds the app: after one download of the pinned
sources, `flatpak-builder` runs with downloads disabled, so a missing source
fails here rather than on a user's first install. The runtimes and source
downloads are cached between runs, and the resulting bundle is launched under
Xvfb to prove it starts.

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml),
which builds all three platforms and publishes to GitHub Releases — that release is
also the update feed. Signing uses these repository secrets, and is skipped
cleanly when they are absent:

- `CSC_LINK`, `CSC_KEY_PASSWORD` — code-signing certificate (macOS `.p12`, Windows)
- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` — macOS notarization

What has to be true before a tag is pushed — signing, the update feed, the
per-platform smoke test — is a checklist in [RELEASING.md](RELEASING.md).

The update feed is fixed when the app is built; the updater does not accept a
feed URL from the environment. Update metadata is fetched over HTTPS and
payloads are verified against its sha512 (plus the installer signature on
macOS/Windows). Linux has no OS-level artifact check, which the signing plan
in [RELEASING.md](RELEASING.md) covers.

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
  exact build — and reports one `en-US`/UTC/1 profile for
  `navigator.language(s)`, timezone, `Date` local methods and
  `devicePixelRatio`. What it does not reach is still wide: the platform and CPU
  wording in `User-Agent`, the CSS font list, screen geometry, `Intl` number and
  collation locale defaults, and codec/TLS fingerprints are untouched, and a page
  that renders text to a canvas can measure the shift itself. It raises the cost
  of passive fingerprinting; it does not make the browser unlinkable.
  `SECURITY.md` states the boundary in full.
- **Malware-site reputation is local by default; Safe Browsing is opt-in.**
  Known-bad hosts come from the phishing list. The path-level URLhaus list that
  used to add malware URLs by host **and** path is frozen: abuse.ch retired
  every keyless URLhaus download on 2026-10-21 and the endpoint the browser
  asks for (`urlhaus.abuse.ch/downloads/text_recent/`) now answers 410, so a
  fresh profile downloads nothing and matches nothing there, while an existing
  profile keeps matching the list it last cached. No shared access key is
  shipped, and the fetch stays in place so a keyless feed can be used again if
  one returns. Set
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
  runtime; the add-ons page says so and lists what had to be rewritten. There is
  no compatibility shim and no AMO catalogue browsing inside the browser.
- YouTube ads and sponsored segments are not blocked or skipped by the browser
  itself: first-party ads need a script inside the page, which Flint does not
  run, and sponsor skipping also needs a lookup service. Install uBlock Origin
  and SponsorBlock from the add-ons page; that path is tested, but the result
  depends on those extensions and on YouTube's markup.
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
- Unsigned builds unless the signing secrets above are configured. The supported
set is x64 Linux, x64 Windows and arm64 macOS; the macOS dmg is built on the
arm64 `macos-latest` runner, so an Intel Mac has nothing to install, and arm64
Linux/Windows are not built.
- The one-command installer is Linux only, and it installs what a release
  publishes: a release from before `SHA256SUMS` was attached has to be
  downloaded by hand, or installed with `--no-verify`. The AppImage it places in
  `~/.local/bin` needs FUSE 2 to run at all, so that fallback is also the one
  that can be blocked by a distribution without it.
- Linux builds need a working Chromium sandbox: the AppImage wants unprivileged
  user namespaces (default on Arch and Fedora; `--no-sandbox` would defeat it),
  while the `.deb` and `.rpm` install a setuid helper and an AppArmor profile
  where that namespace policy is restricted.
- The e2e harness needs a display. It runs under `xvfb-run` locally and on
  GitHub's Ubuntu runners, where the workflow makes Electron's sandbox helper
  setuid first because those runners restrict unprivileged user namespaces;
  `--no-sandbox` is what the suite exists to avoid. The Windows and macOS
  runners draw it on their own display, so the same suite runs there, and the
  release workflow calls the same file, so a tagged build is gated on it too.
  What still differs by platform is the window manager: the suite asserts
  behaviour, not how a given compositor animates a fullscreen transition.
- Auto-update is tested against a local HTTPS feed (`npm run test:update`), which
  covers the metadata, the download and a refused checksum, but not a live
  GitHub release: the first real update of a published build is still a manual
  check. On Linux it applies to the AppImage and to `.deb`/`.rpm` installs alike, and
  `electron-updater` checks nothing beyond the sha512 in the feed: there is no
  OS-level signature, so an installed Linux build trusts the GitHub release that
  served the update. The Arch and Flatpak packages ship without the feed, so
  pacman and Flatpak own those updates.
- In `secure` DNS mode a network that blocks both DoH resolvers cannot resolve
  anything until the mode is relaxed with `FLINT_DNS_MODE=automatic`.
- The HTTPS upgrade skips hosts where a browser-owned TLS error would be worse
  than plain http: IP literals, `localhost`, `*.local`/`*.lan`/`*.internal` and
  single-label intranet names. A host that fails over https is retried over http
  for the next hour, and that memory is per process, not saved.
- Homograph detection only flags Latin-plus-confusable mixes; eccentrically
  registered single-script names still render, which is why the omnibox always
  shows the punycode form.

## Documents

- [PRIVACY.md](PRIVACY.md) — the complete list of what the browser fetches on its
  own, where it goes, and what stays in your profile.
- [SECURITY.md](SECURITY.md) — how to report a vulnerability privately, and what
  is in and out of scope.
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to build, test and send a change.
- [RELEASING.md](RELEASING.md) — the release checklist.
- [TEAM_PLAN.md](TEAM_PLAN.md) — the append-only record of finished work.
- [PROJECT_COMPLETION_PLAN.md](PROJECT_COMPLETION_PLAN.md) — only the goals
  still open for 1.0, with what each has to prove.
- [LICENSE](LICENSE) — MIT.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — the licences of the engine,
  the runtime dependencies (including the PKI/ASN.1 verifier) and the filter
  lists.
