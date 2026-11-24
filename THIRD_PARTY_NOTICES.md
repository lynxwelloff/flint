# Third-party notices

Flint itself is MIT-licensed ([LICENSE](LICENSE)). It is built on the components
below, which keep their own licences. This file lists what a release build
contains and where each licence and source live.

## The engine

| Component | Licence | Where it is |
| --- | --- | --- |
| Electron | MIT | The application runtime. `LICENSE.electron.txt` ships beside the application. |
| Chromium | BSD 3-Clause, plus the licences of its bundled components | The rendering engine Electron embeds. The complete text ships as `LICENSES.chromium.html` beside the application. |
| Node.js | MIT | The JavaScript runtime inside Electron. |

## Runtime dependencies

| Component | Licence | Source |
| --- | --- | --- |
| `@ghostery/adblocker` and `@ghostery/adblocker-electron` | Mozilla Public License 2.0 | <https://github.com/ghostery/adblocker> |
| `electron-updater` | MIT | <https://github.com/electron-userland/electron-builder> |
| `pkijs` | BSD-3-Clause | <https://github.com/PeculiarVentures/PKI.js> |
| `asn1js` | BSD-3-Clause | <https://github.com/PeculiarVentures/ASN1.js> |
| `bytestreamjs` | BSD-3-Clause | <https://github.com/PeculiarVentures/Bytestream.js> |
| `pvtsutils`, `pvutils` | MIT | <https://github.com/PeculiarVentures/pvtsutils>, <https://github.com/PeculiarVentures/pvutils> |
| `@noble/hashes` | MIT | <https://github.com/paulmillr/noble-hashes> |
| `tslib` | 0BSD | <https://github.com/Microsoft/tslib> |

The two MPL-2.0 packages are used unmodified. Their source is available at the
address above, which is what MPL-2.0 asks for when the files are distributed
inside another program.

## Filter lists

The tracker and malware lists are data rather than code, and keep their own
terms:

| List | Licence | Source |
| --- | --- | --- |
| EasyList and EasyPrivacy | CC BY-SA 3.0 or GPLv3, at your choice | <https://easylist.to/> |
| The malware and phishing hosts list | MIT | <https://github.com/StevenBlack/hosts> |

## Development-only tools

Nothing in this section ships in a release, but it builds one: `electron-builder`
and `electron`, ESLint, TypeScript (used only to check JavaScript, never to emit),
`web-ext` and the Rust toolchain. Their licences are in `node_modules` and in each
project's repository.
