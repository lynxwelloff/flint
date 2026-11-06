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

const zoom = Number(params.get('zoom'));
if (Number.isFinite(zoom) && zoom > 0) {
  document.getElementById('zoom-reset').textContent = `Reset zoom (${Math.round(zoom)}%)`;
}

const rows = [...document.querySelectorAll('.menu-row')];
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
  const index = Math.max(0, rows.indexOf(document.activeElement));
  const step = event.key === 'ArrowDown' ? 1 : -1;
  rows[(index + step + rows.length) % rows.length]?.focus();
});
