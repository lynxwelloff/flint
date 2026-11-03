#!/bin/sh
# The Electron BaseApp provides zypak-wrapper.sh, which lets Chromium's
# sandbox work inside the Flatpak sandbox. Never add --no-sandbox here.
exec zypak-wrapper.sh /app/flint/flint --ozone-platform-hint=auto "$@"
