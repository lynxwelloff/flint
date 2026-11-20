'use strict';

/**
 * The floating menu view. It has no page data and no state of its own beyond the
 * rows: a click is a command name, and the main process validates it against the
 * fixed action table before doing anything.
 */

const params = new URLSearchParams(window.location.search);
const accent = params.get('accent');
if (/^#[0-9a-f]{6}$/i.test(accent ?? '')) {
  document.documentElement.style.setProperty('--accent', accent);
  document.documentElement.style.setProperty(
    '--accent-soft',
    `color-mix(in srgb, ${accent} 18%, transparent)`,
  );
}

/** Theme values come from the main process; keep them to CSS-shaped strings. */
for (const key of ['surfaceTokens', 'accentTokens']) {
  let values = {};
  try {
    values = JSON.parse(params.get(key) || '{}');
  } catch {
    values = {};
  }
  for (const [name, value] of Object.entries(values)) {
    if (!/^--[a-z-]+$/.test(name)) continue;
    if (typeof value !== 'string' || value.length > 80 || /[;{}]/.test(value)) continue;
    document.documentElement.style.setProperty(name, value);
  }
}

// The reading font, when one is set. It is already a CSS family list, so the
// only check needed is that it cannot close the declaration it is written into.
const font = params.get('font');
if (font && font.length <= 200 && !/[;{}<>\\]/.test(font)) {
  document.documentElement.style.setProperty('--app-font', font);
}

const zoom = Number(params.get('zoom'));
if (Number.isFinite(zoom) && zoom > 0) {
  document.getElementById('zoom-reset').textContent = `Reset zoom (${Math.round(zoom)}%)`;
}

const rows = /** @type {HTMLElement[]} */ ([...document.querySelectorAll('.menu-row')]);

// A row may show a shortcut, and a remapped one must show the key that is live
// rather than the default printed in the markup. The labels come from the main
// process: plain strings, written as text, never as markup.
let menuShortcutLabels = {};
try {
  menuShortcutLabels = JSON.parse(params.get('shortcuts') || '{}');
} catch {
  menuShortcutLabels = {};
}
for (const row of rows) {
  const id = row.dataset.shortcut;
  const parts = id ? menuShortcutLabels[id] : null;
  const holder = row.querySelector('.menu-keys');
  if (!Array.isArray(parts) || parts.length === 0 || !holder) continue;
  holder.replaceChildren(
    ...parts.slice(0, 4).map((part) => {
      const key = document.createElement('kbd');
      key.textContent = String(part).slice(0, 8);
      return key;
    }),
  );
}

for (const row of rows) {
  row.addEventListener('click', () => window.flintMenu.run(row.dataset.cmd));
}

document.getElementById('menu').focus();

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    window.flintMenu.close();
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const index = Math.max(0, rows.indexOf(/** @type {HTMLElement} */ (document.activeElement)));
  const step = event.key === 'ArrowDown' ? 1 : -1;
  rows[(index + step + rows.length) % rows.length]?.focus();
});
