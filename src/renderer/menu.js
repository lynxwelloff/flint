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
