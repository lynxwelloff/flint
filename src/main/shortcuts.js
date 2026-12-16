'use strict';

/**
 * Shortcuts are handled through `before-input-event` on every WebContents
 * instead of a native menu, so they work identically whether focus is in the
 * address bar or in page content, and pages never see the keystrokes we act on.
 *
 * `getShortcuts()` returns the profile's overrides. A remapped binding runs
 * before the default chain, and the default it moved away from is swallowed
 * there, so rebinding a command really moves it instead of leaving a second,
 * hidden keystroke behind.
 */
const { resolveShortcuts, specFromInput } = require('./keybindings');

function attachShortcuts(webContents, actions, { getShortcuts = () => ({}) } = {}) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;

    const spec = specFromInput(input);
    if (spec) {
      const { overrides, suppressed } = resolveShortcuts(getShortcuts());
      const remapped = overrides.get(spec);
      if (remapped && typeof actions[remapped] === 'function') {
        actions[remapped]();
        event.preventDefault();
        return;
      }
      if (suppressed.has(spec)) {
        event.preventDefault();
        return;
      }
    }

    const mod = input.control;
    const key = typeof input.key === 'string' ? input.key : '';
    const lower = key.toLowerCase();

    // Escape doubles as "stop loading" and closes the find bar when it is open;
    // the page still receives the key either way.
    if (key === 'Escape') {
      (actions.dismiss ?? actions.stop)?.();
      return;
    }

    let handled = true;

    if (mod && input.shift && lower === 'n') actions.newPrivateWindow();
    else if (mod && input.shift && lower === 'o') actions.bookmarks();
    // Ctrl+Shift+Del is "clear browsing data" everywhere else, and the site
    // actions that can wipe cookies are on the settings page it opens.
    else if (mod && input.shift && lower === 'delete') actions.clearData?.();
    else if (mod && input.shift && lower === 't') actions.reopenTab?.();
    else if (mod && !input.alt && lower === 't') actions.newTab();
    else if (mod && !input.alt && lower === 'w') actions.closeTab();
    // Ctrl+Shift+PageUp/PageDown is how Chromium moves the tab you are on
    // within the strip without dragging it.
    else if (mod && input.shift && key === 'PageUp') actions.moveTab?.(-1);
    else if (mod && input.shift && key === 'PageDown') actions.moveTab?.(1);
    // A strip of twenty tabs is not a list you scan by clicking: Ctrl+Shift+E
    // opens the searchable one, the way Chrome's tab search does.
    else if (mod && input.shift && lower === 'e') actions.tabSearch?.();
    // P is print, Shift+P is save-as-PDF and Alt+P is pin, so the palette gets
    // a chord of its own; it is reserved so a rebinding cannot take it away.
    else if (mod && input.shift && lower === 'y') actions.palette?.();
    else if (mod && input.shift && key === 'Tab') actions.prevTab();
    else if (mod && key === 'Tab') actions.nextTab();
    // Ctrl+9 is "last tab" in every Chromium browser, not "the ninth tab".
    else if (mod && !input.alt && /^[1-9]$/.test(key))
      actions.selectIndex(key === '9' ? -1 : Number(key) - 1);
    else if (input.alt && lower === 'e') actions.menu?.();
    else if (mod && lower === 'l') actions.focusAddress();
    else if (mod && lower === 'f') actions.find();
    else if (mod && (key === '=' || key === '+')) actions.zoomIn?.();
    else if (mod && (key === '-' || key === '_')) actions.zoomOut?.();
    else if (mod && key === '0') actions.zoomReset?.();
    // P is print and Shift+P is save-as-PDF, so the pin gets the third variant.
    // It is checked before them because Alt+Shift+P is still a pin.
    else if (mod && input.alt && lower === 'p') actions.togglePin?.();
    else if (mod && input.shift && lower === 'p') actions.printToPdf?.();
    else if (mod && !input.shift && lower === 'p') actions.print?.();
    else if (mod && key === ',') actions.settings?.();
    else if (mod && input.shift && lower === 'a') actions.addons?.();
    else if (mod && input.shift && lower === 'k') actions.assistant?.();
    else if (mod && lower === 'j') actions.downloads?.();
    else if (mod && lower === 'd') actions.bookmark();
    else if (mod && lower === 'h') actions.history();
    else if (mod && lower === 'r') actions.reload({ hard: input.shift });
    else if (key === 'F5') actions.reload({ hard: input.control || input.shift });
    else if (mod && input.shift && lower === 'i') actions.devTools();
    else if (key === 'F11') actions.fullscreen?.();
    else if (key === 'F12') actions.devTools();
    else if (key === 'F6' || (input.alt && lower === 'd')) actions.focusAddress();
    else if (input.alt && key === 'ArrowLeft') actions.back();
    else if (input.alt && key === 'ArrowRight') actions.forward();
    else handled = false;

    if (handled) event.preventDefault();
  });
}

module.exports = { attachShortcuts };
