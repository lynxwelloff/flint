#!/bin/sh
# Flint's one-command installer.
#
#   curl -fsSL https://raw.githubusercontent.com/lynxwelloff/flint/main/install.sh | sh
#
# It reads the latest release, picks the package this machine can install — a
# .deb through apt, an .rpm through dnf, and the AppImage everywhere else —
# checks the download against the SHA-256 published with the release, and
# installs it. Re-running it upgrades in place.
#
# As with any script piped into a shell, read it first:
# https://github.com/lynxwelloff/flint/blob/main/install.sh

set -eu

REPO="${FLINT_REPO:-lynxwelloff/flint}"
VERSION=""
MANAGER=""
PREFIX="${FLINT_PREFIX:-}"
VERIFY=1
DRY_RUN=0

note() { printf '[flint] %s\n' "$*"; }
die() {
  printf '[flint] %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Flint installer

Usage: install.sh [options]

  --version <x.y.z>   install that release instead of the latest one
  --manager <which>   apt | dnf | appimage (default: detected from the system)
  --prefix <dir>      where the AppImage is installed (default: ~/.local/bin)
  --no-verify         skip the release checksum (not recommended)
  --dry-run           say what would be installed, then stop
  --help              this text

Environment: FLINT_REPO overrides the repository, FLINT_PREFIX the AppImage
directory.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version needs a release, such as 1.0.0"
      VERSION="${2#v}"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      VERSION="${VERSION#v}"
      shift
      ;;
    --manager)
      [ $# -ge 2 ] || die "--manager needs apt, dnf or appimage"
      MANAGER="$2"
      shift 2
      ;;
    --manager=*)
      MANAGER="${1#*=}"
      shift
      ;;
    --prefix)
      [ $# -ge 2 ] || die "--prefix needs a directory"
      PREFIX="$2"
      shift 2
      ;;
    --prefix=*)
      PREFIX="${1#*=}"
      shift
      ;;
    --no-verify)
      VERIFY=0
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --help | -h)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (try --help)"
      ;;
  esac
done

# ---------- what this machine is ----------

[ "$(uname -s)" = "Linux" ] ||
  die "this installer is for Linux only; releases are at https://github.com/$REPO/releases"

case "$(uname -m)" in
  x86_64 | amd64) ;;
  *) die "there is no build for $(uname -m): the release carries x86_64 packages only" ;;
esac

if command -v curl >/dev/null 2>&1; then
  fetch() {
    if [ "$2" = "-" ]; then curl -fsSL "$1"; else curl -fsSL -o "$2" "$1"; fi
  }
elif command -v wget >/dev/null 2>&1; then
  fetch() {
    if [ "$2" = "-" ]; then wget -qO- "$1"; else wget -qO "$2" "$1"; fi
  }
else
  die "needs curl or wget to download the release"
fi

# The package manager decides which asset is worth downloading, so it is read
# from the distribution first and only then guessed from the tools on PATH: a
# machine with rpm installed on Debian is still a Debian machine.
guess_manager() {
  if command -v apt-get >/dev/null 2>&1; then
    echo apt
  elif command -v dnf >/dev/null 2>&1; then
    echo dnf
  else
    echo appimage
  fi
}

detect_manager() {
  family=""
  if [ -r /etc/os-release ]; then
    family=$(sed -n 's/^ID=//p;s/^ID_LIKE=//p' /etc/os-release | tr -d '"' | tr '\n' ' ')
  fi
  case " $family " in
    *" debian "* | *" ubuntu "* | *" linuxmint "* | *" pop "*) echo apt ;;
    *" fedora "* | *" rhel "* | *" centos "* | *" rocky "* | *" almalinux "*) echo dnf ;;
    *" arch "*) echo appimage ;;
    *) guess_manager ;;
  esac
}

if [ -z "$MANAGER" ]; then
  case "$(detect_manager)" in
    apt) MANAGER=deb ;;
    dnf) MANAGER=rpm ;;
    *) MANAGER=appimage ;;
  esac
fi

case "$MANAGER" in
  deb | apt) MANAGER=deb ;;
  rpm | dnf) MANAGER=rpm ;;
  appimage | AppImage) MANAGER=appimage ;;
  *) die "--manager takes apt, dnf or appimage, not '$MANAGER'" ;;
esac

# ---------- which release ----------

if [ -z "$VERSION" ]; then
  tag=$(fetch "https://api.github.com/repos/$REPO/releases/latest" - 2>/dev/null |
    sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)
  if [ -z "$tag" ]; then
    die "no published release found for $REPO. The first release may not be published yet; pass --version or install from source (see README)"
  fi
  VERSION="${tag#v}"
fi

case "$VERSION" in
  "" | */*) die "that is not a release version: '$VERSION'" ;;
esac

# The asset names are what electron-builder writes: the .deb is per-architecture
# and the .rpm and AppImage use the RPM spelling of the same one.
case "$MANAGER" in
  deb) ASSET="Flint-$VERSION-linux-amd64.deb" ;;
  rpm) ASSET="Flint-$VERSION-linux-x86_64.rpm" ;;
  appimage) ASSET="Flint-$VERSION-linux-x86_64.AppImage" ;;
esac
BASE="https://github.com/$REPO/releases/download/v$VERSION"

if [ "$DRY_RUN" -eq 1 ]; then
  note "release: v$VERSION"
  note "manager: $MANAGER"
  note "asset:   $ASSET"
  note "url:     $BASE/$ASSET"
  if [ "$MANAGER" = "appimage" ]; then
    note "target:  ${PREFIX:-$HOME/.local/bin}/Flint-$VERSION.AppImage"
  fi
  exit 0
fi

# ---------- download and check it ----------

work=$(mktemp -d "${TMPDIR:-/tmp}/flint-install.XXXXXX") ||
  die "could not make a temporary directory"
trap 'rm -rf "$work"' EXIT INT TERM

note "downloading $ASSET"
fetch "$BASE/$ASSET" "$work/$ASSET" || die "download failed: $BASE/$ASSET"

if command -v sha256sum >/dev/null 2>&1; then
  sha256() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  [ "$VERIFY" -eq 1 ] && die "needs sha256sum or shasum to check the download"
fi

if [ "$VERIFY" -eq 1 ]; then
  if fetch "$BASE/SHA256SUMS" "$work/SHA256SUMS" 2>/dev/null; then
    expected=$(awk -v name="$ASSET" '$2 == name || $2 == "*" name { print $1 }' "$work/SHA256SUMS" |
      head -n 1)
    [ -n "$expected" ] || die "the release's SHA256SUMS does not list $ASSET"
    actual=$(sha256 "$work/$ASSET")
    [ "$actual" = "$expected" ] ||
      die "the download does not match the checksum this release published, so nothing was installed"
    note "checksum ok"
  else
    die "this release publishes no SHA256SUMS to check the download against; re-run with --no-verify to install it anyway"
  fi
else
  note "warning: --no-verify given, the download was not checked"
fi

# ---------- install it ----------

as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    die "installing a package needs root: re-run with sudo, or with --manager appimage"
  fi
}

finish="open Flint from the applications menu, or run: flint"

case "$MANAGER" in
  deb)
    DEBIAN_FRONTEND=noninteractive
    export DEBIAN_FRONTEND
    as_root apt-get install -y "$work/$ASSET" ||
      die "apt-get could not install the package"
    note "installed with apt; remove it with: sudo apt remove flint"
    ;;
  rpm)
    as_root dnf install -y "$work/$ASSET" || die "dnf could not install the package"
    note "installed with dnf; remove it with: sudo dnf remove flint"
    ;;
  appimage)
    # No package manager owns an AppImage, so it goes in the place a user's own
    # programs live and the app writes the menu entry and icon itself.
    bin_dir="${PREFIX:-$HOME/.local/bin}"
    mkdir -p "$bin_dir" || die "could not create $bin_dir"
    target="$bin_dir/Flint-$VERSION.AppImage"
    cp "$work/$ASSET" "$target" || die "could not write $target"
    chmod 755 "$target"
    if ! "$target" --install; then
      note "the menu entry could not be written (an AppImage needs FUSE 2: fuse2 on Arch, libfuse2 on Debian and Ubuntu)"
      finish="install FUSE 2, then run: flint"
    fi
    ln -sf "$target" "$bin_dir/flint"
    # An upgrade writes a new versioned file and points the entry at it; the
    # previous AppImage is then only disk, and a launcher that still lists it
    # would open the old build.
    for old in "$bin_dir"/Flint-*.AppImage; do
      [ "$old" = "$target" ] || rm -f "$old"
    done
    note "installed $target"
    note "remove it with: rm -f $target $bin_dir/flint and the flint.desktop entry in ~/.local/share/applications"
    case ":$PATH:" in
      *":$bin_dir:"*) ;;
      *) note "$bin_dir is not on PATH; run $target directly, or add it to PATH" ;;
    esac
    ;;
esac

note "done — $finish"
