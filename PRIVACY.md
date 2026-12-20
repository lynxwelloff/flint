# Privacy

Flint has no accounts, no telemetry and no crash reporting. Nothing about how you
browse is sent to us, because there is nowhere for it to be sent to: there is no
server behind this browser. A failure in the browser process is written to a
local error log in the profile — a timestamp, what failed and a stack, never a
page's content — so a crash can be diagnosed without anything leaving the machine.

What that leaves is traffic any browser has to make to work at all. Below is the
complete list of what this build requests on its own, and where it goes. All of it
is HTTPS.

## Fetched by the browser itself

| What | Where it goes | How often | Can it be turned off? |
| --- | --- | --- | --- |
| Ad and tracker lists (EasyList, EasyPrivacy via the prebuilt set from `@ghostery/adblocker-electron`) | The blocker package's list host | When the cached copy is missing or stale | Not from inside the browser; a build without the list only blocks nothing, it does not browse more privately |
| Phishing/malware hosts list | `raw.githubusercontent.com/StevenBlack/hosts` | Weekly, then cached (about 78,000 hosts, 2–3 MB) | No; with no network the browser uses the last cached copy, or none |
| Path-level malware URL list (frozen) | None — abuse.ch retired keyless downloads on 2026-10-21 and the endpoint answers 410, so Flint no longer requests it | Never; an existing cache of up to 50,000 URLs is still read locally, and a fresh profile has none | No request is made |
| Safe Browsing prefix lists (opt-in) | `safebrowsing.googleapis.com` | A six-hourly list download when a key is set; a verification request only when a downloaded prefix matches | Yes: leave `FLINT_SAFE_BROWSING_KEY` unset, which is the default |
| Encrypted DNS lookups (DNS-over-HTTPS) | `cloudflare-dns.com`, `dns.google` — the same question goes to one of them | Once per hostname you visit | Yes: `FLINT_DNS_MODE=automatic` (system resolver as a fallback) or `FLINT_DNS_MODE=off` |
| Update check: a small metadata file, and the update itself if you accept it | This project's GitHub Releases | On launch, and periodically while running | Yes, by not installing the packaged build, or by blocking this project's GitHub Releases host; the feed is fixed at build time |
| Start-page weather and news feeds (off by default) | Weather: `geocoding-api.open-meteo.com` and `api.open-meteo.com`; news: the feed you pick (BBC, NPR, Guardian, Al Jazeera or your own URL) | Only while that widget is switched on, when the start page opens; the browser process fetches it without any site's cookies | Yes: both widgets are off until you turn them on |

Those DNS lookups are the one place where the operator of the resolver can see
which hostnames you resolve, in the same way your ISP can see them without DoH —
but neither of those resolvers sees the pages you load, because the connections
themselves go straight from your machine to the site.

Safe Browsing is the one optional exception. It runs only when the browser is
started with `FLINT_SAFE_BROWSING_KEY` set to a Google Safe Browsing API key.
The browser downloads the hash-prefix lists and keeps them in a local filter;
every navigation is checked against that filter on this machine. Only when a
prefix matches does it send that 4-byte prefix, for a host/path/query variant,
and the key to Google for full-hash confirmation — never the address you typed.
The browser blocks only when a returned full hash equals a hash of the address
it is about to load. Answers, including clean ones, are cached in memory for the
duration Google specifies. Private windows, loopback, private-network and
single-label hosts never use the live path. The key is read from the environment
and is never written to the profile.

## Fetched because you asked for it

- **Search** goes to whichever engine you picked in `flint://settings`. The default
  is DuckDuckGo. Typed suggestions are never fetched from a search engine:
  suggestions come only from your own history and bookmarks, ranked on this
  machine.
- **Add-ons** are downloaded only from `addons.mozilla.org`, and only when you
  install one from there — including the welcome page's **YouTube Cleanup**
  option, which fetches uBlock Origin and SponsorBlock only after you click its
  button. An add-on you install from a file never leaves the machine to get
  there.
- **Favicons** are fetched from the site whose icon is being shown, as they are in
  any browser, and cached per host.
- **Pages and their subresources** go where they point. Pages are also requested
  over `https` first even when you typed `http`, which means a plain-`http` server
  sees a TLS attempt it cannot answer before it sees the request.
- **The local AI assistant** talks only to the model server address you set
  (`localhost`, `127.0.0.1` or `::1`; no other address is accepted). Prompts,
  the active page's text and the results go to that local server, and nothing
  is sent anywhere else. With no local server running, the panel makes no
  request.

## Kept on this machine, and nowhere else

In the profile directory (`~/.config/Flint` on Linux).
A named profile gets its own directory under `profiles/<id>`; the default
profile keeps the original path. `profiles.json` stores only each profile's id
and chosen name — no browsing data is kept in it, and nothing is copied between
profiles.

- `flint-data.json` — settings, bookmarks, site exceptions, the saved session and
  the recently-closed tabs.
- `flint-errors.log` — the last failures of the browser process, with a single
  rotated copy beside it. Written only when something has already gone wrong.
- `flint-data-history.json` and `flint-data-visits.log` — history, as a snapshot
  plus an append-only journal of visits.
- the blocker list cache, the `flint-safebrowsing.bin` prefix filter (hashes
  only, no addresses), and Chromium's own cache, cookies and local storage for
  sites you visit.

Private windows use a throwaway in-memory session: their cookies, cache and
downloads are discarded when the window closes, and they write nothing to history,
the recently-closed list or the saved session.

## Switched off

Chromium normally calls Google for several things on its own. This build disables
autofill, optimisation hints and translation ("offer to translate this page"), and
there is no Google API key for the location provider — a page asking for your
location gets no answer at all rather than a prompt.

## Erasing it

Settings has the controls that exist: history can be cleared, per-site exceptions
removed, downloads listed and cleared. Deleting a profile directory removes
everything else for that profile, and is the only way to be sure — the same as
any browser. Named profiles are deleted one directory at a time.
