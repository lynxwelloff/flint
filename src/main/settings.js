'use strict';

/**
 * User settings: a small, validated set. Anything unrecognised (an old data
 * file, a hand-edited value) falls back to the default rather than throwing.
 */

const { SEARCH_ENGINES, isSearchTemplate, isWebUrl } = require('./policy');
const { SLEEP_MINUTES } = require('./sleep');
const { ACCENTS, THEMES } = require('./theme');

/** Resolver modes the network module understands. */
const DNS_MODES = ['secure', 'automatic', 'off'];

/** How much of the window the chrome takes: the two layouts chrome.css ships. */
const DENSITIES = ['comfortable', 'compact'];

/** Preset engines plus `custom`, whose URL comes from `searchTemplate`. */
const ENGINE_CHOICES = [...Object.keys(SEARCH_ENGINES), 'custom'];

/**
 * How a plain-http page is opened. `upgrade` rewrites the request to https and
 * falls back only when that host has no working TLS; `off` opens exactly the
 * address that was typed or clicked.
 */
const HTTPS_MODES = ['upgrade', 'off'];

/** What a fresh normal window opens. Private windows always start on a new tab. */
const STARTUP_MODES = ['restore', 'newtab', 'homepage'];

/**
 * Which prebuilt filter lists the engine loads. `full` adds the cookie and
 * annoyance lists to the ad and tracker ones; it costs more memory to parse and
 * can blank a page that depends on what it hides, so it is a choice rather than
 * the default.
 */
const AD_LISTS = ['standard', 'full'];

const DEFAULTS = {
  theme: 'system',
  accent: 'blue',
  /** Used when `accent` is `custom`. Always a lowercase `#rrggbb`. */
  accentCustom: '#4da3ff',
  density: 'comfortable',
  /** Restore the last session, start clean, or open the homepage. */
  startupMode: 'restore',
  /** Used when `startupMode` is `homepage`. Empty unless a real web address. */
  homepage: '',
  searchEngine: 'duckduckgo',
  /** Used when `searchEngine` is `custom`. Empty unless the user set it. */
  searchTemplate: '',
  /** What the new tab page shows under the title. */
  newTabCards: true,
  newTabTips: true,
  /** Toolbar buttons the user can keep out of the way; the menu still reaches them. */
  showAddonsButton: true,
  showSettingsButton: true,
  showDownloadsButton: true,
  showClosedButton: true,
  /** Drop chrome and panel transitions for people who prefer less movement. */
  reduceMotion: false,
  /** Underline misspellings in page fields and offer dictionary suggestions. */
  spellcheck: true,
  /** Ask where each download goes instead of saving to the Downloads folder. */
  downloadAsk: false,
  dnsMode: 'secure',
  httpsMode: 'upgrade',
  /** Stop ad/tracker requests through the filter engine. Malware lists stay on. */
  adBlocking: true,
  /** `standard` (ads and trackers) or `full` (also cookies and annoyances). */
  adBlockingLists: 'standard',
  /** Minutes a background tab may sit before its renderer is released; 0 = never. */
  sleepMinutes: 30,
  /** Load every tab in a restored session at startup, not only the active one. */
  restoreTabsAwake: false,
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
    density: DENSITIES.includes(raw.density) ? raw.density : DEFAULTS.density,
    startupMode: STARTUP_MODES.includes(raw.startupMode)
      ? raw.startupMode
      : DEFAULTS.startupMode,
    homepage:
      typeof raw.homepage === 'string' && isWebUrl(raw.homepage.trim())
        ? raw.homepage.trim()
        : DEFAULTS.homepage,
    searchEngine: ENGINE_CHOICES.includes(String(raw.searchEngine))
      ? String(raw.searchEngine)
      : DEFAULTS.searchEngine,
    searchTemplate: isSearchTemplate(raw.searchTemplate)
      ? String(raw.searchTemplate).trim()
      : DEFAULTS.searchTemplate,
    newTabCards: typeof raw.newTabCards === 'boolean' ? raw.newTabCards : DEFAULTS.newTabCards,
    newTabTips: typeof raw.newTabTips === 'boolean' ? raw.newTabTips : DEFAULTS.newTabTips,
    showAddonsButton:
      typeof raw.showAddonsButton === 'boolean'
        ? raw.showAddonsButton
        : DEFAULTS.showAddonsButton,
    showSettingsButton:
      typeof raw.showSettingsButton === 'boolean'
        ? raw.showSettingsButton
        : DEFAULTS.showSettingsButton,
    showDownloadsButton:
      typeof raw.showDownloadsButton === 'boolean'
        ? raw.showDownloadsButton
        : DEFAULTS.showDownloadsButton,
    showClosedButton:
      typeof raw.showClosedButton === 'boolean'
        ? raw.showClosedButton
        : DEFAULTS.showClosedButton,
    reduceMotion:
      typeof raw.reduceMotion === 'boolean' ? raw.reduceMotion : DEFAULTS.reduceMotion,
    spellcheck:
      typeof raw.spellcheck === 'boolean' ? raw.spellcheck : DEFAULTS.spellcheck,
    downloadAsk:
      typeof raw.downloadAsk === 'boolean' ? raw.downloadAsk : DEFAULTS.downloadAsk,
    dnsMode: DNS_MODES.includes(raw.dnsMode) ? raw.dnsMode : DEFAULTS.dnsMode,
    httpsMode: HTTPS_MODES.includes(raw.httpsMode) ? raw.httpsMode : DEFAULTS.httpsMode,
    adBlocking: typeof raw.adBlocking === 'boolean' ? raw.adBlocking : DEFAULTS.adBlocking,
    adBlockingLists: AD_LISTS.includes(raw.adBlockingLists)
      ? raw.adBlockingLists
      : DEFAULTS.adBlockingLists,
    // A query string or a hand-edited file both arrive as text; only the listed
    // values are accepted, so `sleepMinutes` can never be NaN or `-1`.
    sleepMinutes: SLEEP_MINUTES.includes(Number(raw.sleepMinutes))
      ? Number(raw.sleepMinutes)
      : DEFAULTS.sleepMinutes,
    restoreTabsAwake:
      typeof raw.restoreTabsAwake === 'boolean'
        ? raw.restoreTabsAwake
        : DEFAULTS.restoreTabsAwake,
  };
}

function isSettingName(name) {
  return SETTING_NAMES.includes(name);
}

module.exports = {
  AD_LISTS,
  DEFAULT_DNS_MODE: 'secure',
  DENSITIES,
  DNS_MODES,
  DEFAULTS,
  ENGINE_CHOICES,
  HTTPS_MODES,
  SETTING_NAMES,
  SLEEP_MINUTES,
  STARTUP_MODES,
  isSettingName,
  normalizeSettings,
};
