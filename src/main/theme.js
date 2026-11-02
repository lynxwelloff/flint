'use strict';

/**
 * Theme system.
 *
 * Neutral surfaces are defined per mode; accent colours are single hues that get
 * mixed into the neutral surfaces, so the chrome UI and the internal pages can
 * share one table instead of drifting apart. Mixing happens here (not in CSS)
 * because the internal pages are generated HTML and need concrete values.
 *
 * Light/dark is driven by `prefers-color-scheme`, which Electron's
 * `nativeTheme.themeSource` controls for every renderer — so a theme change
 * applies to open pages without reloading them.
 */

/**
 * Accent hues. Any of these stays readable on both surfaces — the tokens are
 * mixed into the neutral palette rather than used raw, so light mode gets a
 * darker variant automatically. Order matters: it is the order of the swatches.
 */
const ACCENTS = {
  blue: '#4da3ff',
  violet: '#a98bff',
  teal: '#45d0be',
  green: '#5fcf82',
  amber: '#f2b25c',
  coral: '#ff8a70',
  rose: '#ff7bb0',
  graphite: '#9fb2c9',
};

const THEMES = ['system', 'light', 'dark'];

const SURFACES = {
  dark: {
    '--bg': '#0b0d11',
    '--panel': '#0d1118',
    '--raised': '#12161e',
    '--field': '#12161e',
    '--tab': '#10141b',
    '--tab-active': '#171c25',
    '--line': '#1a1f29',
    '--line-strong': '#242c39',
    '--text': '#e2e8f2',
    '--muted': '#8b96a8',
    '--faint': '#6b7788',
    '--ok': '#6fcf97',
    '--warn': '#e0b050',
    '--danger': '#ec6a6a',
    '--shadow': 'rgb(0 0 0 / 45%)',
  },
  light: {
    '--bg': '#f4f6f9',
    '--panel': '#ffffff',
    '--raised': '#ffffff',
    '--field': '#ffffff',
    '--tab': '#e9edf3',
    '--tab-active': '#ffffff',
    '--line': '#dfe4ec',
    '--line-strong': '#cbd3df',
    '--text': '#1a202b',
    '--muted': '#5b6675',
    '--faint': '#717c8c',
    '--ok': '#1f8f52',
    '--warn': '#9a6a13',
    '--danger': '#c23b3b',
    '--shadow': 'rgb(15 23 42 / 14%)',
  },
};

function parseHex(hex) {
  const value = String(hex).replace('#', '');
  const full =
    value.length === 3
      ? value
          .split('')
          .map((char) => char + char)
          .join('')
      : value;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function toHex(channels) {
  return (
    '#' +
    channels
      .map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0'))
      .join('')
  );
}

/** Linear blend: `t = 0` is `from`, `t = 1` is `to`. */
function mix(from, to, t) {
  const a = parseHex(from);
  const b = parseHex(to);
  const amount = Math.max(0, Math.min(1, t));
  return toHex(a.map((channel, index) => channel + (b[index] - channel) * amount));
}

/**
 * Which surface palette to use. `system` follows the OS setting, which is the
 * whole point of offering it.
 */
function resolveMode(theme, systemPrefersDark) {
  if (theme === 'light') return 'light';
  if (theme === 'dark') return 'dark';
  return systemPrefersDark ? 'dark' : 'light';
}

/**
 * The hue to paint with. `accentName` may be one of the presets or a bare
 * `#rrggbb`; `custom` is the user's saved colour, used when the name is
 * `custom` (or unrecognised). Everything falls back to blue rather than throwing,
 * because these values come from a hand-editable JSON file.
 */
function accentHue(accentName, custom) {
  const name = String(accentName ?? '').toLowerCase();
  if (Object.hasOwn(ACCENTS, name)) return ACCENTS[name];
  if (/^#[0-9a-f]{6}$/.test(name)) return name;
  if (typeof custom === 'string' && /^#[0-9a-f]{6}$/i.test(custom)) return custom.toLowerCase();
  return ACCENTS.blue;
}

/** Accent tokens derived from one hue plus the neutral surfaces it sits on. */
function accentTokens(mode, accentName, custom) {
  const hue = accentHue(accentName, custom);
  const surface = SURFACES[mode];
  return {
    '--accent': hue,
    '--accent-hover': mode === 'dark' ? mix(hue, '#000000', 0.16) : mix(hue, '#000000', 0.2),
    '--accent-soft': mix(hue, surface['--panel'], 0.88),
    '--accent-border': mix(hue, surface['--panel'], 0.58),
    '--accent-text': mode === 'dark' ? mix(hue, '#ffffff', 0.34) : mix(hue, '#000000', 0.3),
  };
}

/** Every CSS variable one page needs for a mode + accent. */
function tokensFor(mode, accentName, custom) {
  return { ...SURFACES[mode], ...accentTokens(mode, accentName, custom) };
}

/** Render tokens as a `:root { … }` block for the generated internal pages. */
function styleBlock(tokens, mode = 'dark') {
  const declarations = Object.keys(tokens)
    .sort()
    .map((name) => `${name}:${tokens[name]};`)
    .join('');
  return `:root{color-scheme:${mode === 'light' ? 'light' : 'dark'};${declarations}}`;
}

/** The window background, used before a page paints, per mode. */
function windowBackground(mode) {
  return SURFACES[mode]['--bg'];
}

module.exports = {
  ACCENTS,
  SURFACES,
  THEMES,
  accentHue,
  accentTokens,
  mix,
  resolveMode,
  styleBlock,
  tokensFor,
  windowBackground,
};
