'use strict';

/**
 * Theme system.
 *
 * Neutral surfaces are defined per mode; accent colours are single hues that get
 * mixed into the neutral surfaces, so the chrome UI and the internal pages can
 * share one table instead of drifting apart. Named themes supply a four-colour
 * palette and a fixed mode; saved themes use the same shape. Mixing happens here
 * (not in CSS) because the internal pages are generated HTML and need concrete
 * values.
 *
 * Light/dark is driven by `prefers-color-scheme`, which Electron's
 * `nativeTheme.themeSource` controls for every renderer — so a theme change
 * applies to open pages without reloading them. The resolved surface table is
 * sent to the chrome and menu, where it overrides the built-in stylesheet.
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

/** Built-in names. A saved theme adds `custom:<slug>` to this list. */
const THEME_PRESETS = {
  system: {
    label: 'System',
    hint: 'Flint colours, following the operating system',
    mode: 'system',
  },
  light: { label: 'Light', hint: 'Flint colours, always light', mode: 'light' },
  dark: { label: 'Dark', hint: 'Flint colours, always dark', mode: 'dark' },
  midnight: {
    label: 'Midnight',
    hint: 'Deep blue, always dark',
    mode: 'dark',
    colors: { bg: '#070b16', panel: '#0b1322', text: '#dbe8ff', muted: '#8192ad' },
  },
  forest: {
    label: 'Forest',
    hint: 'Deep green, always dark',
    mode: 'dark',
    colors: { bg: '#080f0b', panel: '#0d1711', text: '#dcebe0', muted: '#819b8a' },
  },
  sand: {
    label: 'Sand',
    hint: 'Warm paper, always light',
    mode: 'light',
    colors: { bg: '#f3ede1', panel: '#fffaf0', text: '#2c251b', muted: '#6f6557' },
  },
  rose: {
    label: 'Rose',
    hint: 'Soft rose, always light',
    mode: 'light',
    colors: { bg: '#f7edf2', panel: '#fff8fb', text: '#2c1f27', muted: '#7b6772' },
  },
};

const THEMES = Object.keys(THEME_PRESETS);
const CUSTOM_THEME_MODES = ['dark', 'light'];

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

/** Why a custom theme needs a fixed mode: its four colours describe one palette. */
function buildPalette(mode, colors) {
  const base = SURFACES[mode === 'light' ? 'light' : 'dark'];
  const dark = mode !== 'light';
  return {
    ...base,
    '--bg': colors.bg,
    '--panel': colors.panel,
    '--raised': mix(colors.panel, colors.text, dark ? 0.045 : 0.02),
    '--field': colors.panel,
    '--tab': mix(colors.bg, colors.panel, 0.55),
    '--tab-active': mix(colors.panel, colors.text, 0.025),
    '--line': mix(colors.bg, colors.text, dark ? 0.12 : 0.08),
    '--line-strong': mix(colors.bg, colors.text, dark ? 0.21 : 0.14),
    '--text': colors.text,
    '--muted': colors.muted,
    '--faint': mix(colors.muted, colors.bg, 0.28),
  };
}

/** The chosen theme plus any saved themes, with a safe fallback. */
function themeDefinition(themeId, customThemes = []) {
  const id = String(themeId ?? '');
  if (id.startsWith('custom:')) {
    const custom = customThemes.find((theme) => theme && theme.id === id);
    if (custom) {
      return {
        id,
        label: custom.name,
        hint: `Saved theme · ${custom.mode}`,
        mode: custom.mode,
        colors: { bg: custom.bg, panel: custom.panel, text: custom.text, muted: custom.muted },
      };
    }
  }
  const preset = THEME_PRESETS[id] ?? THEME_PRESETS.system;
  return { id: THEME_PRESETS[id] ? id : 'system', ...preset };
}

/**
 * Resolve a theme name to a mode, palette and label. A fixed built-in or saved
 * theme always uses its own mode; `system` remains the one that follows the OS.
 */
function resolveTheme(themeId, customThemes = [], systemPrefersDark = false) {
  const definition = themeDefinition(themeId, customThemes);
  const mode =
    definition.mode === 'system' ? (systemPrefersDark ? 'dark' : 'light') : definition.mode;
  const surfaces = definition.colors
    ? buildPalette(definition.mode, definition.colors)
    : SURFACES[mode];
  return {
    id: definition.id,
    label: definition.label,
    hint: definition.hint,
    mode,
    surfaces,
  };
}

/** `themeSource` for nativeTheme: only the three modes, never a theme id. */
function themeMode(themeId, customThemes = []) {
  return themeDefinition(themeId, customThemes).mode;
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
function accentTokens(mode, accentName, custom, surfaces = null) {
  const hue = accentHue(accentName, custom);
  const surface = surfaces ?? SURFACES[mode];
  return {
    '--accent': hue,
    '--accent-hover': mode === 'dark' ? mix(hue, '#000000', 0.16) : mix(hue, '#000000', 0.2),
    '--accent-soft': mix(hue, surface['--panel'], 0.88),
    '--accent-border': mix(hue, surface['--panel'], 0.58),
    '--accent-text': mode === 'dark' ? mix(hue, '#ffffff', 0.34) : mix(hue, '#000000', 0.3),
  };
}

/** Every CSS variable one page needs for a mode + accent. */
function tokensFor(mode, accentName, custom, surfaces = null) {
  const palette = surfaces ?? SURFACES[mode];
  return { ...palette, ...accentTokens(mode, accentName, custom, palette) };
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

/** The same, for a named or saved theme. */
function windowBackgroundFor(themeId, customThemes = [], systemPrefersDark = false) {
  return resolveTheme(themeId, customThemes, systemPrefersDark).surfaces['--bg'];
}

/**
 * Extra generated CSS for a fixed theme. The built-in system/light/dark palettes
 * already live in the stylesheets, so only named and saved themes need a block.
 */
function themeStyleCss(
  themeId,
  customThemes,
  accentName,
  accentCustom,
  systemPrefersDark = false,
) {
  const theme = resolveTheme(themeId, customThemes, systemPrefersDark);
  if (['system', 'light', 'dark'].includes(theme.id)) return '';
  const tokens = {
    ...theme.surfaces,
    ...accentTokens(theme.mode, accentName, accentCustom, theme.surfaces),
  };
  return styleBlock(tokens, theme.mode);
}

/**
 * The CSS family list for a chosen reading font, or '' when the default stack
 * should be used. The name is quoted, so a family with a space works, and the
 * fallbacks keep a page readable when the font is not installed after all.
 */
function fontStack(family) {
  const name = String(family ?? '')
    .trim()
    .replace(/["\\]/g, '');
  if (!name) return '';
  return `"${name}", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`;
}

module.exports = {
  ACCENTS,
  CUSTOM_THEME_MODES,
  SURFACES,
  THEMES,
  THEME_PRESETS,
  accentHue,
  accentTokens,
  buildPalette,
  fontStack,
  mix,
  resolveMode,
  resolveTheme,
  styleBlock,
  themeDefinition,
  themeMode,
  themeStyleCss,
  tokensFor,
  windowBackground,
  windowBackgroundFor,
};
