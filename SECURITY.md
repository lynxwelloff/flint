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
- code execution or path traversal through an installed add-on package.

## Out of scope

- Vulnerabilities in Chromium or Electron itself — report those upstream (or to
  Electron's security process) and tell us the version so we can bump.
- Add-ons you installed from a file: signature verification is deliberately not
  attempted, and an `.xpi` you chose is treated like a program you ran. An add-on
  misbehaving inside its own permissions is what you agreed to.
- Unsigned builds warning at install time; that is documented, not a flaw.
- Missing hardening that the README does not claim (no profiles, no sync, no
  password manager, no per-site process isolation beyond Chromium's).
- Anything that needs a local attacker who can already write to your profile
  directory or run code as you, short of that escalating into page content.
- Denial of service by a page against its own tab.

## Supported versions

Only the latest published release is supported. Fixes ship in a new release
rather than as patches to an older one.
