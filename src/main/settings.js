'use strict';

/**
 * User settings: a small, validated set. Anything unrecognised (an old data
 * file, a hand-edited value) falls back to the default rather than throwing.
 */

const { SEARCH_ENGINES } = require('./policy');
const { ACCENTS, THEMES } = require('./theme');

/** Resolver modes the network module understands. */
const DNS_MODES = ['secure', 'automatic', 'off'];

/**
 * How a plain-http page is opened. `upgrade` rewrites the request to https and
 * falls back only when that host has no working TLS; `off` opens exactly the
 * address that was typed or clicked.
 */
const HTTPS_MODES = ['upgrade', 'off'];

const DEFAULTS = {
  theme: 'system',
  accent: 'blue',
  /** Used when `accent` is `custom`. Always a lowercase `#rrggbb`. */
  accentCustom: '#4da3ff',
  searchEngine: 'duckduckgo',
  dnsMode: 'secure',
  httpsMode: 'upgrade',
};

const HEX_COLOUR = /^#[0-9a-f]{6}$/;

const ACCENT_CHOICES = ['custom', ...Object.keys(ACCENTS)];

const SETTING_NAMES = Object.keys(DEFAULTS);

function normalizeSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return {
    theme: THEMES.includes(raw.theme) ? raw.theme : DEFAULTS.theme,
    accent: ACCENT_CHOICES.includes(String(raw.accent)) ? raw.accent : DEFAULTS.accent,
    accentCustom: HEX_COLOUR.test(String(raw.accentCustom).toLowerCase())
      ? String(raw.accentCustom).toLowerCase()
      : DEFAULTS.accentCustom,
    searchEngine: Object.hasOwn(SEARCH_ENGINES, String(raw.searchEngine))
      ? raw.searchEngine
      : DEFAULTS.searchEngine,
    dnsMode: DNS_MODES.includes(raw.dnsMode) ? raw.dnsMode : DEFAULTS.dnsMode,
    httpsMode: HTTPS_MODES.includes(raw.httpsMode) ? raw.httpsMode : DEFAULTS.httpsMode,
  };
}

function isSettingName(name) {
  return SETTING_NAMES.includes(name);
}

module.exports = {
  DEFAULT_DNS_MODE: 'secure',
  DNS_MODES,
  DEFAULTS,
  HTTPS_MODES,
  SETTING_NAMES,
  isSettingName,
  normalizeSettings,
};
