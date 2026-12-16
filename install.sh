#!/bin/sh
# Flint's one-command installer.
#
#   curl -fsSL https://raw.githubusercontent.com/lynxwelloff/flint/main/install.sh | sh
#
# It reads the latest release, picks the package this machine can install — a
# .deb through apt, an .rpm through dnf, and the AppImage everywhere else —
# checks the download against the SHA-256 published with the release, and
# installs it. When a desktop session is available, it then opens Flint; a
# first run goes to the Welcome screen. Re-running it upgrades in place.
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
NO_LAUNCH=0
REINSTALL=0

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
  --no-launch         do not start Flint after installing
  --reinstall         reinstall an existing Flint and start with a clean slate:
                      removes its settings, profiles, bookmarks, history,
                      add-ons and cache (same as --clean)
  --clean             alias for --reinstall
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
    --no-launch)
      NO_LAUNCH=1
      shift
      ;;
    --reinstall | --clean)
      REINSTALL=1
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

# ---------- existing install and clean slate ----------

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/Flint"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/Flint"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
DESKTOP_ENTRY="$DATA_DIR/applications/flint.desktop"

# Say what is already on this machine, so an existing Flint is noticed before
# anything is changed. Data alone counts: a profile from a removed package is
# still something a reinstall should offer to clear.
find_existing() {
  found=""
  if command -v dpkg-query >/dev/null 2>&1 &&
    dpkg-query -W -f='${Status}' flint 2>/dev/null | grep -q "install ok installed"; then
    found="$found package:flint(deb)"
  fi
  if command -v rpm >/dev/null 2>&1 && rpm -q flint >/dev/null 2>&1; then
    found="$found package:flint(rpm)"
  fi
  if command -v flint >/dev/null 2>&1; then
    path=$(command -v flint 2>/dev/null || true)
    [ -n "$path" ] && found="$found command:$path"
  fi
  for image in "$HOME"/.local/bin/Flint-*.AppImage; do
    [ -e "$image" ] && found="$found appimage:$image"
  done
  if [ -f "$DESKTOP_ENTRY" ]; then
    found="$found entry:$DESKTOP_ENTRY"
  fi
  [ -d "$CONFIG_DIR" ] && found="$found data:$CONFIG_DIR"
  [ -d "$CACHE_DIR" ] && found="$found cache:$CACHE_DIR"
  [ -n "$found" ] || return 1
  printf '%s\n' "$found" | sed 's/^ //'
  return 0
}

existing=$(find_existing || true)
if [ -n "$existing" ]; then
  note "Flint is already installed or has saved data: $(printf '%s' "$existing" | tr '\n' ' ')"
  if [ "$REINSTALL" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
    # The script itself may arrive on stdin (`curl ... | sh`), so the question
    # is asked on the terminal when there is one; without a terminal the
    # installer just upgrades in place.
    answer=""
    if (exec </dev/tty) 2>/dev/null && (exec >/dev/tty) 2>/dev/null; then
      printf '%s\n' "Reinstall with a clean slate? This deletes Flint's settings, profiles, bookmarks, history, add-ons and cache. [y/N] " >/dev/tty
      read -r answer </dev/tty || answer=""
    else
      note "re-run with --reinstall to install again and delete the old data (clean slate)"
    fi
    case "$answer" in
      y | Y | yes | YES) REINSTALL=1 ;;
    esac
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  note "release: v$VERSION"
  note "manager: $MANAGER"
  note "asset:   $ASSET"
  note "url:     $BASE/$ASSET"
  if [ "$MANAGER" = "appimage" ]; then
    note "target:  ${PREFIX:-$HOME/.local/bin}/Flint-$VERSION.AppImage"
  fi
  if [ "$REINSTALL" -eq 1 ]; then
    note "clean slate: would remove $CONFIG_DIR and $CACHE_DIR"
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

# ---------- clean slate ----------

# Run only after the download and its checksum passed, so a failed download
# never deletes the user's data. Missing paths are skipped. Downloads and other
# files the user saved are never touched.
if [ "$REINSTALL" -eq 1 ]; then
  if command -v pgrep >/dev/null 2>&1 && pgrep -x flint >/dev/null 2>&1; then
    note "warning: Flint looks like it is running; close it so it cannot write old data back"
  fi
  for dir in "$CONFIG_DIR" "$CACHE_DIR"; do
    if [ -e "$dir" ]; then
      rm -rf -- "$dir" || die "could not remove $dir; close Flint and run the installer again"
      note "removed $dir"
    fi
  done
  if [ -f "$DESKTOP_ENTRY" ] && grep -q 'Flint' "$DESKTOP_ENTRY" 2>/dev/null; then
    rm -f -- "$DESKTOP_ENTRY" || die "could not remove $DESKTOP_ENTRY"
    command -v update-desktop-database >/dev/null 2>&1 &&
      update-desktop-database "$DATA_DIR/applications" >/dev/null 2>&1 || true
  fi
  note "clean slate: Flint will start on its Welcome screen"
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
LAUNCH_CMD=""

# The AppImage runtime mounts the image through FUSE 2. Arch-based systems do not
# always ship it, so install fuse2 there instead of failing at the first start.
has_fuse2() {
  if command -v ldconfig >/dev/null 2>&1 &&
    ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2'; then
    return 0
  fi
  for lib in /usr/lib/libfuse.so.2 /usr/lib64/libfuse.so.2 \
    /lib/x86_64-linux-gnu/libfuse.so.2 /usr/lib/x86_64-linux-gnu/libfuse.so.2; do
    [ -e "$lib" ] && return 0
  done
  return 1
}

case "$MANAGER" in
  deb)
    DEBIAN_FRONTEND=noninteractive
    export DEBIAN_FRONTEND
    as_root apt-get install -y "$work/$ASSET" ||
      die "apt-get could not install the package"
    note "installed with apt; remove it with: sudo apt remove flint"
    LAUNCH_CMD=flint
    ;;
  rpm)
    as_root dnf install -y "$work/$ASSET" || die "dnf could not install the package"
    note "installed with dnf; remove it with: sudo dnf remove flint"
    LAUNCH_CMD=flint
    ;;
  appimage)
    # No package manager owns an AppImage, so it goes in the place a user's own
    # programs live and the app writes the menu entry and icon itself.
    bin_dir="${PREFIX:-$HOME/.local/bin}"
    mkdir -p "$bin_dir" || die "could not create $bin_dir"
    target="$bin_dir/Flint-$VERSION.AppImage"
    cp "$work/$ASSET" "$target" || die "could not write $target"
    chmod 755 "$target"
    ready=1
    if ! has_fuse2; then
      if command -v pacman >/dev/null 2>&1 &&
        { [ "$(id -u)" -eq 0 ] || command -v sudo >/dev/null 2>&1; }; then
        note "the AppImage runtime needs FUSE 2; installing fuse2 with pacman"
        if as_root pacman -S --needed --noconfirm fuse2 && has_fuse2; then
          note "fuse2 installed"
        else
          note "could not install fuse2; run: sudo pacman -S --needed fuse2"
          ready=0
        fi
      elif command -v pacman >/dev/null 2>&1; then
        note "FUSE 2 is missing; install it with: sudo pacman -S --needed fuse2"
        ready=0
      else
        note "FUSE 2 (libfuse.so.2) is missing; install fuse2 on Arch, or libfuse2 on Debian and Ubuntu"
        ready=0
      fi
    fi
    if [ "$ready" -eq 1 ] && "$target" --install; then
      LAUNCH_CMD="$target"
    else
      if [ "$ready" -eq 1 ]; then
        note "the menu entry could not be written (an AppImage needs FUSE 2: fuse2 on Arch, libfuse2 on Debian and Ubuntu)"
      fi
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

# Open the app as the user who ran the installer. Skip this for root, for a
# machine with no desktop session (SSH, CI, containers) and for --no-launch; the
# app starts on its Welcome screen when the profile has not been set up yet.
if [ "$NO_LAUNCH" -eq 0 ] && [ -n "$LAUNCH_CMD" ] && [ "$(id -u)" -ne 0 ] &&
  { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
  note "opening Flint — the Welcome screen shows on a first run"
  if command -v setsid >/dev/null 2>&1; then
    (cd "$HOME" 2>/dev/null || true
      setsid "$LAUNCH_CMD" </dev/null >/dev/null 2>&1 &)
  else
    (cd "$HOME" 2>/dev/null || true
      nohup "$LAUNCH_CMD" </dev/null >/dev/null 2>&1 &)
  fi
  finish="Flint is starting"
elif [ "$NO_LAUNCH" -eq 1 ] && [ -n "$LAUNCH_CMD" ]; then
  finish="open Flint from the applications menu, or run: flint"
fi

note "done — $finish"
