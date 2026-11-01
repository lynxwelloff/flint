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

```bash
npm install
npm start
```

Requires Node 20+. `npm start` opens a real window with a real Chromium engine.

## What makes it fast

- **Blocking before the request leaves the process.** EasyList + EasyPrivacy
  (plus the bundled malware/phishing lists) via Ghostery's engine, cached to disk.
  A page that requests 40 scripts instead of 180 paints sooner and runs less
  third-party code. The per-tab counter is a *real* count of cancelled requests.
- **One renderer per tab**, so script on one tab cannot stall or inspect another.
- **Nothing of ours runs inside a page.** There is no bridge to page processes
  and no built-in content script; only an add-on you install can touch a page,
  which is what installing one means.
- **Background tabs are throttled** by Chromium and never repainted.
- **The filter engine is parsed during startup**, so the very first page is
  filtered instead of racing the loader. A navigation that arrives before the
  engine is ready waits for it rather than loading unfiltered.
- **The browser UI is reconciled, not rebuilt.** A page load emits several state
  updates (start, title, block bursts, stop); the tab strip now updates only what
  changed, at most once per frame — measured in the e2e harness as 2 DOM updates
  for 5 state messages on a tracker-heavy load.

## What makes it safe

| Area | What Flint does |
| --- | --- |
| Renderer | `sandbox: true`, `contextIsolation: true`, no Node, no `<webview>`, no WebSQL, no mixed content |
| Page ↔ browser | Pages get **no preload and no IPC bridge at all**; the UI bridge is a fixed verb list (`preload/chrome.js`) |
| Permissions | Denied by default; only fullscreen, pointer lock and sanitized clipboard writes are auto-granted. Camera/mic/location/notifications/MIDI can be allowed **per exact host**; screen capture, USB/HID/serial and clipboard reads cannot be enabled at all |
| Navigation | Only `http(s)` and internal pages load; `javascript:`, `file:`, `data:` typed into the address bar become searches. Pages cannot navigate to internal pages |
| Address bar | `192.168.1.1`, `10.0.0.5:8080` and `nas/admin` are addresses to visit, not queries to search for |
| Windows | `window.open` becomes a managed tab with no attacker-controlled geometry; `did-create-window` children are closed |
| Certificates | `certificate-error` is always cancelled — expired, misissued and self-signed certs never render |
| Transport | Every plain-`http` page request is rewritten to `https` before it is sent, so the unencrypted request never leaves the browser. A host with no working TLS falls back to `http` once per hour; a certificate failure is never a reason to fall back |
| Downloads | Executables, installers and macro-enabled Office documents are cancelled by name; every saved file's first bytes are then checked, so a `.pdf` that is really a PE/ELF/Mach-O binary or a script is deleted on arrival |
| Phishing | Hosts that mix Latin with a confusable script (`аpple.com`) are flagged in the address bar, and hostnames are always shown in punycode so a spoofed name cannot be read as the real one |
| DNS | Queries go through DNS-over-HTTPS (`secure` mode, two independent resolvers) instead of the plaintext system resolver |
| Browsing data | Kept locally as JSON; the UI runs in a separate in-memory session, so page cookies are unreachable from the shell |
| Privacy | WebRTC ICE restricted to the public interface; private windows use a throwaway in-memory partition and record no history |

The whole policy layer is pure functions in [`src/main/policy.js`](src/main/policy.js)
so it can be read and tested in one place.

## Features

- **Tabs** with per-tab blocking counters, drag-free reordering shortcuts and
  middle-click close.
- **Omnibox** that resolves bare hosts over HTTPS first, visits bare IP addresses
  and ports (routers, NAS boxes, dev servers) instead of searching for them,
  honours `localhost:PORT`, and never executes typed script.
- **Shield panel** listing the exact hosts blocked on the current page, with a
  jump to that site's settings.
- **Per-site settings** (`flint://site`) for permissions and blocked-host
  exceptions, plus a **review page** (`flint://sites`) that lists every site with
  something granted and revokes it one item at a time or wholesale — so an
  exception granted months ago is never invisible.
- **Page zoom** (`Ctrl`+`+` / `Ctrl`+`-` / `Ctrl`+`0`) remembered per site, with a
  click-to-reset chip in the toolbar while the page is zoomed.
- **Bookmarks** (`Ctrl+D`, `flint://bookmarks`) and **history**
  (`Ctrl+H`, `flint://history`) with search, delete and clear-all.
- **Find in page** with live `3/17` counts, closeable with `Esc` from inside page content.
- **Error pages** that keep their context: a failed load opens `flint://error` naming the
  reason, the address bar still shows the address that failed, the connection
  indicator makes no claim, and reload (or a revived network) retries that
  address instead of the error page.
- **Private windows** (`Ctrl+Shift+N`): separate non-persistent session, no
  history, storage cleared on close.
- **Settings** (`Ctrl+,`, `flint://settings`): light/dark/system theme, four
  preset accents plus any custom colour from a picker, search engine, DNS mode
  and whether plain-http pages are upgraded to HTTPS first. Changes apply immediately — the theme follows the OS through
  `prefers-color-scheme`, so an open window restyles without a reload, and accent
  tokens are re-derived for the mode that is on screen.
- **Add-ons** (`Ctrl+Shift+A`, `flint://addons`): install Firefox packages
  (`.xpi`) from `addons.mozilla.org` — a link, the page's install box, or an
  "Add to Firefox" button, which installs the package instead of saving it — or
  from a file already on the machine, chosen with a native picker. The manifest
  is translated to what Chromium accepts, the add-on is listed with the
  permissions it asked for and every rewrite that was needed, and it can be
  disabled or removed without restarting. Add-ons do not run in private windows.
- **Downloads** (`Ctrl+J`): a toolbar button opens the list with live progress,
  size, the site it came from, and a way to reveal the file — plus the ones that
  were refused, and why. Files save to the system Downloads folder under the
  safety rules above.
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
| New private window | `Ctrl+Shift+N` |
| Next / previous tab | `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| Tab 1–9 / last tab | `Ctrl+1`…`Ctrl+9` / `Ctrl+9` |
| Focus address bar | `Ctrl+L`, `F6`, `Alt+D` |
| Back / forward | `Alt+←` / `Alt+→` |
| Reload / hard reload | `Ctrl+R` / `Ctrl+Shift+R`, `F5` |
| Find in page | `Ctrl+F` |
| Bookmark this page | `Ctrl+D` |
| Bookmarks / history | `Ctrl+Shift+O` / `Ctrl+H` |
| Add-ons | `Ctrl+Shift+A` |
| Downloads | `Ctrl+J` |
| Settings | `Ctrl+,` |
| Zoom in / out / reset | `Ctrl`+`+` / `Ctrl`+`-` / `Ctrl`+`0` |
| DevTools | `Ctrl+Shift+I`, `F12` |
| Stop loading / close find | `Esc` |

On macOS `Cmd` replaces `Ctrl`.

## Internal pages

`flint://newtab`, `flint://bookmarks`, `flint://history`, `flint://sites`,
`flint://addons`, `flint://settings`, `flint://error?url=…` and `flint://site?site=host` are served by the main process over
a privileged scheme. They are rendered as inert HTML with a strict response CSP,
no preload and no bridge: the only script is a per-response nonce'd handler over
rows that are already on the page (row filtering on the lists, the colour picker
on settings).

## Verification

```bash
npm test          # 81 unit tests: policy, settings, https, add-ons, zoom, downloads, icons, store
npm run test:e2e  # 148 checks against the real browser (needs Xvfb/Linux)
```

The unit suite covers URL resolution, permission decisions, settings and accent
validation, the zoom step sequence, download-name handling and content sniffing,
homograph detection, the add-on installer (ZIP parsing, manifest translation,
the `addons.mozilla.org` allowlist, registry persistence, enable/disable/remove),
the favicon cache (image sniffing, size cap, bounding, persistence, no writes
from a private window), the HTTPS upgrade (which requests qualify, the hosts it
exempts, the retry-after-failure and downgrade-only-after-upgrade rules, and the
certificate-error boundary), the download-name sanitiser (path, control and bidi
characters), the add-on source allowlist, and the bookmarks/history/exception store.

The e2e harness boots the actual window, serves a local page and asserts, among
other things: sandbox and missing `require`/`process`/bridge inside pages,
permission denial and per-site granting, tracker blocking with per-host stats,
exceptions taking effect on a real reload, `window.open` → managed tab, refused
`javascript:`/`file:` navigations, refused self-signed certificates, find-in-page
match counts, bookmarks/history round-trips through `flint://` pages,
private-session isolation with no history recorded, the first page load being
filtered, a homograph host being flagged and shown in punycode, a disguised
executable being deleted after download while a genuine text file survives, the
tab strip's DOM cost per load, themes and accents (including a custom colour)
reaching both the chrome and the internal pages, settings surviving a redirect
back to a clean URL, the sites overview listing and revoking an exception, zoom
being remembered per site and reset by `Ctrl+0`, a Firefox add-on package
installing with its content script actually running, the add-ons page listing,
disabling and removing it, a package chosen from a file installing and a
cancelled picker doing nothing, the downloads panel showing a saved file and a
refused one, site icons reaching the tab strip and the bookmarks list, a
plain-http host being requested over https first and reaching the page over http
only after that fails (proved by counting the failed loads), the setting opening
`http` as written instead, a bad certificate never being answered with plain
`http`, a failed load keeping its address and retrying it on reload once the
server is back, `Esc` closing the find bar from inside page content, and DNS
resolving through the encrypted resolver.

## Packaging and releases

```bash
npm run dist       # dist/Flint-<version>-linux-x86_64.AppImage
npm run dist:dir   # unpacked build, faster for checking packaging
```

`electron-builder` config lives in `package.json` (AppImage, dmg, nsis), with
icons generated from [`assets/flint.svg`](assets/flint.svg).

The packaged `.desktop` entry keeps the Chromium sandbox: `linux.executableArgs`
is empty, because electron-builder otherwise injects `--no-sandbox`, which would
silently disable the renderer sandbox in the shipped build.

Pushing a `v*` tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml),
which builds all three platforms and publishes to GitHub Releases — that release is
also the update feed. Signing uses these repository secrets, and is skipped
cleanly when they are absent:

- `CSC_LINK`, `CSC_KEY_PASSWORD` — code-signing certificate (macOS `.p12`, Windows)
- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` — macOS notarization

At runtime the updater reads the baked-in feed; `FLINT_UPDATE_URL` overrides it
with a `generic` feed. Update metadata is fetched over HTTPS and payloads are
verified against its sha512 (plus the installer signature on macOS/Windows).

Encrypted DNS is on by default. `FLINT_DNS_MODE=automatic` falls back to the
system resolver when the DoH endpoints are unreachable (captive portals, some
corporate networks); `FLINT_DNS_MODE=off` disables it entirely.

## Honest limits

- No profiles, sync, password manager or reading list.
- The downloads list is per session: files stay on disk, but the list is not
  restored after a restart.
- Icons are cached per host, so two sites on one host (shared hosting, `localhost`
  ports) can show the same icon.
- Add-on packages are only downloaded from `addons.mozilla.org` itself (not any
  `*.mozilla.org` host), and their signature is **not** verified: the package is
  trusted on the strength of where it came from or of the confirm dialog for a
  file you chose. Treat an `.xpi` from anywhere else like an executable.
- Add-ons are Firefox packages running on Chromium, not Firefox itself. An add-on
  that depends on `browser.*`-only APIs can install, load and then fail at
  runtime; the add-ons page says so and lists what had to be rewritten. There is
  no compatibility shim and no AMO catalogue browsing inside the browser.
- Zoom is remembered per site rather than per tab, so two tabs on the same host
  share a level.
- No tab groups, tab restore, or session restore beyond the initial new tab.
- One process per tab costs more memory than a shared-site process model.
- Unsigned builds unless the signing secrets above are configured.
- Linux AppImage needs unprivileged user namespaces (default on Arch/Fedora;
  `--no-sandbox` would defeat the sandbox).
- The e2e harness needs a display; it runs under `xvfb-run` locally and is
  intentionally not part of the release workflow, because GitHub's Ubuntu runners
  restrict unprivileged user namespaces and the Chromium sandbox would fail there
  for reasons unrelated to this code.
- Auto-update is wired but untested against a live feed from this environment.
- In `secure` DNS mode a network that blocks both DoH resolvers cannot resolve
  anything until the mode is relaxed with `FLINT_DNS_MODE=automatic`.
- The HTTPS upgrade skips hosts where a browser-owned TLS error would be worse
  than plain http: IP literals, `localhost`, `*.local`/`*.lan`/`*.internal` and
  single-label intranet names. A host that fails over https is retried over http
  for the next hour, and that memory is per process, not saved.
- Homograph detection only flags Latin-plus-confusable mixes; eccentrically
  registered single-script names still render, which is why the omnibox always
  shows the punycode form.
