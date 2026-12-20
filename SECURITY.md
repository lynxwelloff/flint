# Security policy

Flint is a browser, so its threat model is a hostile page: assume anything that a
web page can send will eventually be sent. The properties the browser claims,
and the ones it does not, are listed in [README.md](README.md#what-makes-it-safe).

## Reporting a vulnerability

Report privately through GitHub's advisory form:

**<https://github.com/lynxwelloff/flint/security/advisories/new>**

Please do not open a public issue for a vulnerability. If the form is unavailable
to you, open an issue that says only that you have a security report and how to
reach you — no details, no reproducer.

Useful in a report, in rough order of how much time it saves:

- the Flint version (the About card in `flint://settings`, or `package.json`),
- the platform and how it was installed (AppImage, dmg, nsis, or from source),
- what the page, file or download had to do to get there,
- what you expected the browser to do, and what it did instead.

## What to expect

This is a single-maintainer project without a security team, so treat these as
intentions rather than a service-level agreement:

- an acknowledgement within about a week,
- a fix or a written explanation of why the behaviour is out of scope,
- credit in the release notes when a fix ships, unless you would rather stay
  anonymous.

Please give a fix a reasonable window before publishing details. There is no
bug bounty.

## In scope

Anything that breaks a claim the browser makes, particularly:

- reading across the boundary between page content and the browser UI (pages are
  supposed to get no preload, no IPC bridge and no path into `flint://` state),
- a page reaching `flint://` state or actions without a deliberate click: an
  image, iframe, form or fetch that mutates bookmarks, history, settings or site
  exceptions,
- escaping the renderer sandbox, or running with Node privileges inside a page,
- loading a page that should have been refused: a non-`http(s)` scheme, a
  certificate failure, a phishing-list hit,
- a permission granted without a prompt, or a prompt answered by the page,
- a downloaded file that is not what it claims (the extension and first-bytes
  checks being bypassed),
- a private window leaving traces in history, closed tabs, downloads or the saved
  session,
- code execution or path traversal through an installed add-on package. A
  package whose signer does not chain to Mozilla's add-on root is refused before
  it is unpacked; an unsigned file is the user's explicit choice.

## Fingerprint protection

The shield runs once per page, in the page's main world, before the page's own
scripts, and exposes nothing a page can call. What it covers, and where that
coverage stops, is part of the claim:

Covered:

- canvas readback (`getImageData`, `toDataURL`, `toBlob`, `OffscreenCanvas`),
  perturbed deterministically per origin and canvas size;
- offline audio rendering (`OfflineAudioContext.startRendering`), offset by a
  sub-audible amount per origin and buffer shape — this is the path a page
  hashes, not audible playback;
- measured text (`CanvasRenderingContext2D.measureText().width`), shifted by
  less than a device pixel per origin and string, which is how installed fonts
  are enumerated;
- hardware and GPU facts: CPU count, device memory, plugin list, WebGL vendor
  and renderer;
- `navigator.userAgentData`, including `getHighEntropyValues`, replaced by a
  generic profile that keeps the platform the user agent already names and
  drops the build version, architecture and OS version;
- the locale/timezone/display triplet: `navigator.language` and
  `navigator.languages` report `en-US`; `Intl.DateTimeFormat` defaults to
  `en-US`/UTC and every other `Intl` constructor, plus `toLocaleString` and
  `localeCompare`, defaults to `en-US` when the page passes no locale;
  `Date.prototype.getTimezoneOffset` returns 0 and the local getters, setters
  and string forms read and write UTC; `devicePixelRatio` is 1; screen geometry
  (`screen.width`, `height`, `availWidth`, `availHeight`, `availLeft`,
  `availTop`, `colorDepth`, `pixelDepth`) reports one 1920×1080 class screen and
  `screen.orientation` reports `landscape-primary` at 0°, so the real display
  size, taskbar and rotation do not identify the machine. These are one fixed
  answer on every machine, not a per-origin value, so they cannot be used to
  tell two Flint users apart. Site content is shown in UTC rather than the
  system zone, and the CSS font list, window geometry, codec support and
  TLS/HTTP2 fingerprints are untouched;
- other device and network facts read directly from the page: `navigator.connection`
  reports one fixed fast connection (`4g`, 50 ms, 10 Mbps, `wifi`, no
  save-data); `navigator.getBattery()` resolves to one mains-power battery
  (charging, level 1) with its event methods present; `navigator.storage.estimate()`
  keeps the origin's real usage and reports one fixed 10 GiB quota instead of
  the disk size; `performance.memory.jsHeapSizeLimit` reports one fixed limit
  while used and total stay real; and `window.queryLocalFonts` is removed, since
  the browser never grants local-font access;
- the matching `Sec-CH-UA*` request headers, which Chromium attaches before any
  page script runs and the shield therefore cannot reach: the main process
  rewrites them on the way out (`src/main/client-hints.js`) to the same generic
  profile — the engine's real major version, the platform the user agent names,
  the mobile flag cleared, and the architecture, OS version, full build and
  model headers removed. The rewrite does not depend on the page-side toggle,
  because a header the user cannot see is not a setting they chose;
- the `User-Agent` request header and `navigator.userAgent`, reduced once per
  session (`src/main/user-agent.js`) to the engine major frozen as
  `major.0.0.0` and the platform, with the `Electron/<version>` token removed.
  Chromium's own UA reduction does the same to the build; this also stops the
  header naming the runtime.

Not covered — a page using all of these can still recognise this browser:

- the platform and CPU wording inside `User-Agent` (`Windows NT 10.0; Win64;
  x64`, `X11; Linux x86_64`), which is left as Chromium sends it; the exact build
  and `Electron/<version>` are removed, matching the hint headers;
- the CSS font list, window geometry (`innerWidth`, `outerWidth`, screen
  position), codec support and TLS/HTTP2 fingerprints;
- live audio output, which page script cannot read back, and so needs no
  perturbation;
- detection of the perturbation itself: a page that renders text or a gradient
  to a canvas and inspects the pixels can see that the values moved;
- stability within a session: values are keyed by a per-run salt and the origin,
  so two sites cannot cross-link through them and a restart changes them, but a
  site that is visited twice in one run sees the same value both times.

The shield raises the cost of passive fingerprinting. It is not an engine-level
anti-fingerprinting feature and does not make the browser unlinkable.

## Post-quantum

Transport encryption already uses hybrid post-quantum key exchange. The bundled
Electron 45 ships Chromium 156, which offers **X25519MLKEM768** by default on
every TLS 1.3 connection and QUIC: X25519 plus the NIST ML-KEM-768. A server that
supports it negotiates it automatically; there is no Flint switch that turns it
off. This protects recorded traffic against a future quantum computer that breaks
X25519.

What is not post-quantum, and cannot be fixed inside Flint:

- **Website certificates and handshake signatures.** Public certificate
authorities still issue classical RSA and ECDSA certificates. Chromium 156 can
verify ML-DSA certificates only from a private trust anchor. Until public CAs
and servers deploy post-quantum authentication (ML-DSA or Merkle Tree
Certificates), no browser can make website authentication quantum-safe.
- **Mozilla add-on signatures.** Verifying a signed `.xpi` checks Mozilla's
RSA-based CMS signature. A package with a weak SHA-1 manifest digest or an extra
unlisted file is now refused, but the signature algorithms themselves are chosen
by Mozilla.
- **Local secrets and files.** They use AES and SHA-2 (bookmark and settings files
are plain JSON with owner-only permissions, and Chromium encrypts cookies when
the build fuse is on). Symmetric keys keep roughly half their bit strength under
Grover's algorithm, which is still strong for AES-256 and SHA-256/512.

## Out of scope

- Vulnerabilities in Chromium or Electron itself — report those upstream (or to
  Electron's security process) and tell us the version so we can bump.
- Add-ons you installed from a file: an unsigned `.xpi` is installed with a
  warning and treated like a program you ran. A package that carries a
  signature is authenticated: its manifest digest is checked, its files are
  checked, and its CMS chain must reach Mozilla's add-on-signing root; an
  untrusted signer is refused. An add-on misbehaving inside its own permissions
  is still what you agreed to.
- Unsigned builds warning at install time; that is documented, not a flaw.
- Missing hardening that the README does not claim (no profiles, no sync, no
  password manager, no per-site process isolation beyond Chromium's).
- Anything that needs a local attacker who can already write to your profile
  directory or run code as you, short of that escalating into page content.
- Denial of service by a page against its own tab.

## Supported versions

Only the latest published release is supported. Fixes ship in a new release
rather than as patches to an older one.
