# Flatpak packaging

This directory is the Flathub-ready Flatpak recipe for Flint. It installs the
same application tree as the native packages, but under `/app`, and runs it
through the Electron BaseApp's `zypak-wrapper.sh` so Chromium keeps its sandbox
inside Flatpak's sandbox.

## Build locally

Install `flatpak-builder` and add Flathub, then build from this directory:

```bash
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak-builder --user --install --force-clean .flatpak-builder io.github.lynxwelloff.flint.yml
flatpak run io.github.lynxwelloff.flint
```

The manifest uses the Freedesktop 26.08 runtime, SDK, and
`org.electronjs.Electron2.BaseApp`, plus the Node 24 SDK extension. The build is
offline: every npm and Electron archive is listed in `node-sources.json`. CI
proves that by fetching the pinned sources once and then running
`flatpak-builder --disable-download` from the cache.

## Updating the npm sources

`node-sources.json` is generated from `package-lock.json`. It must be
regenerated whenever the lockfile changes, and the generator must run in a
directory without `node_modules`:

```bash
python3 -m venv /tmp/flint-flatpak
/tmp/flint-flatpak/bin/pip install \
  "git+https://github.com/flatpak/flatpak-builder-tools.git@9d86d336a39b9af38b86f114b6ce5820fe260f91#subdirectory=node"
mkdir -p /tmp/flint-lock
cp package.json package-lock.json /tmp/flint-lock/
cd /tmp/flint-lock
/tmp/flint-flatpak/bin/flatpak-node-generator npm package-lock.json \
  -o "$OLDPWD/packaging/flatpak/node-sources.json"
```

Do not edit `node-sources.json` by hand.

Install the generator from the pinned commit above, not from PyPI: the 0.1.1
release predates Electron 44 dropping `linux-armv7l` and stops with a
`KeyError` on this lockfile. CI installs the same commit and checks that
regenerating the file produces no diff, so a different generator version also
shows up as a failure.

## Releasing on Flathub

Flathub builds from a public source, so this recipe cannot be submitted while
the repository or its release artifacts are private. Once the release is public:

1. Update the `type: git` source in `io.github.lynxwelloff.flint.yml` to the release commit
   or tag. A commit is immutable; a branch is not.
2. Regenerate `node-sources.json` from the same lockfile.
3. Bump `<release>` in `io.github.lynxwelloff.flint.metainfo.xml` and update its date.
4. Validate the metadata and manifest:

   ```bash
   flatpak install --user -y flathub org.flatpak.Builder
   flatpak run --command=appstreamcli org.flatpak.Builder validate \
     packaging/flatpak/io.github.lynxwelloff.flint.metainfo.xml
   flatpak run --command=flatpak-builder-lint org.flatpak.Builder \
     manifest packaging/flatpak/io.github.lynxwelloff.flint.yml
   ```

5. Submit the manifest and generated sources to Flathub as a new application.

The app ID is `io.github.lynxwelloff.flint`, matching `appId` in `package.json`. The desktop
file and AppStream ID must keep that exact name. The manifest removes
`resources/app-update.yml`: Flatpak updates the application, not
`electron-updater`.

## Sandbox

The permissions are deliberately narrow: display, GPU, sound, network, the
Downloads folder, and the Secret Service for password storage. Do not add
`--filesystem=home` or `--no-sandbox` to make a bug go away; the first lets
sandboxed content write autostart files, and the second removes Chromium's
sandbox entirely.
