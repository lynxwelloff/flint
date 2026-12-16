'use strict';

/**
 * User settings: a small, validated set. Anything unrecognised (an old data
 * file, a hand-edited value) falls back to the default rather than throwing.
 */

const { DEFAULTS: DEFAULT_SHORTCUTS, resolveShortcuts } = require('./keybindings');
const { SEARCH_ENGINES, isSearchTemplate, isWebUrl } = require('./policy');
const { DEFAULT_ENDPOINT: DEFAULT_ASSISTANT_ENDPOINT, cleanModel, normalizeEndpoint } = require('./assistant');
const { SLEEP_MINUTES } = require('./sleep');
const { ACCENTS, CUSTOM_THEME_MODES, THEMES } = require('./theme');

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

/** Where Ctrl+T and the new-tab button put a tab in the strip. */
const NEW_TAB_POSITIONS = ['end', 'after-current'];

/** Backdrops offered by the start page. */
const NEW_TAB_BACKGROUNDS = ['plain', 'glow', 'grid', 'ember'];

/** The bare start page, or the user's chosen collection of sections. */
const START_PAGE_MODES = ['minimal', 'custom'];

/** The start page's news feed. Off by default; the URL can be replaced. */
const DEFAULT_NEWS_FEED = 'https://feeds.bbci.co.uk/news/world/rss.xml';

/** Bound the theme list so a hand-edited file cannot grow the page without end. */
const CUSTOM_THEME_LIMIT = 20;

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
  /** A full-height tab rail on the left instead of a strip above the page. */
  verticalTabs: false,
  /** Restore the last session, start clean, or open the homepage. */
  startupMode: 'restore',
  /** Used when `startupMode` is `homepage`. Empty unless a real web address. */
  homepage: '',
  /** Put a new tab at the end of the strip or directly after the active one. */
  newTabPosition: 'end',
  /** Draw site icons in the tab strip. */
  showTabIcons: true,
  /** Keep a close button on every tab, not only the active one. */
  showAllTabCloseButtons: true,
  /** Draw four rounded corners instead of merging the active tab into the toolbar. */
  roundedTabs: false,
  /** Perturb canvas, WebGL and hardware reads before a page's scripts run. */
  fingerprintProtection: true,
  /** Optional toolbar buttons beyond the browser's core navigation. */
  showHomeButton: true,
  showBookmarksButton: false,
  /** A row of bookmarks under the toolbar, shown only when there are any. */
  showBookmarksBar: false,
  /** One installed font family for pages and the chrome; blank = system default. */
  fontFamily: '',
  showHistoryButton: false,
  searchEngine: 'duckduckgo',
  /** Used when `searchEngine` is `custom`. Empty unless the user set it. */
  searchTemplate: '',
  /** A bare logo-and-search surface until the user builds something larger. */
  newTabMode: 'minimal',
  newTabSearch: true,
  newTabCards: false,
  newTabTips: false,
  newTabGreetingShow: false,
  newTabDate: false,
  newTabTagline: false,
  newTabCustomize: false,
  newTabImport: false,
  newTabFooter: false,
  /** Optional start-page widgets, separately off until the user adds them. */
  newTabClock: false,
  newTabNews: false,
  newsFeed: DEFAULT_NEWS_FEED,
  newTabWeather: false,
  /** A city or postal query for Open-Meteo; blank until the user asks. */
  weatherPlace: '',
  newTabScratchpad: false,
  /** A local-only note, shown on the start page when its widget is on. */
  newTabNote: '',
  /** A custom greeting; blank follows the time of day. */
  newTabGreeting: '',
  /** The start page backdrop; all are drawn locally, no image requests. */
  newTabBackground: 'plain',
  /** Saved palettes; the active one is referenced by `theme` as `custom:<slug>`. */
  customThemes: [],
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
  /**
   * Keyboard overrides, command id to canonical binding (`Mod+Shift+K`). Only
   * changes are stored; an empty object means every default applies.
   */
  shortcuts: {},
  /** Local-only AI assistant: an address on this machine and a model name. */
  assistantEndpoint: DEFAULT_ASSISTANT_ENDPOINT,
  /** Blank asks the local server for its first installed model. */
  assistantModel: '',
};

const HEX_COLOUR = /^#[0-9a-f]{6}$/;
const CUSTOM_THEME_ID = /^custom:[a-z0-9-]{1,48}$/;

const ACCENT_CHOICES = ['custom', ...Object.keys(ACCENTS)];

const SETTING_NAMES = Object.keys(DEFAULTS);

/**
 * One family name, as a person types it: letters, digits, spaces and the few
 * punctuation marks a font name uses. Quotes, braces and semicolons are not
 * part of a family name, and dropping them here is what stops a value from
 * turning into CSS when it is written into a stylesheet.
 */
function cleanFontFamily(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/[^\p{L}\p{N} ._-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
    .trim();
}

function cleanWeatherPlace(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function cleanNote(value) {
  return String(value ?? '')
    // Browsers submit textarea line breaks as CRLF; keep one newline per line.
    .replace(/\r\n?/g, '\n')
    // Newlines and tabs are what a note is for; other control characters are not.
    .replace(/\p{Cc}/gu, (char) => ('\t\n\r'.includes(char) ? char : ''))
    .slice(0, 1000);
}

function normalizeNewsFeed(value) {
  const text = String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .slice(0, 500);
  if (!text) return DEFAULT_NEWS_FEED;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.username || url.password) return DEFAULT_NEWS_FEED;
  } catch {
    return DEFAULT_NEWS_FEED;
  }
  return text;
}

function cleanThemeName(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

/**
 * A saved theme is four colours plus a name and fixed mode. Everything else in
 * its palette is derived, so a hand-edited file cannot inject arbitrary CSS.
 */
function normalizeCustomThemes(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const themes = [];
  for (const item of value.slice(0, CUSTOM_THEME_LIMIT)) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '');
    const name = cleanThemeName(item.name);
    if (!CUSTOM_THEME_ID.test(id) || !name || seen.has(id)) continue;
    if (!CUSTOM_THEME_MODES.includes(item.mode)) continue;
    const colours = ['bg', 'panel', 'text', 'muted'].map((key) =>
      String(item[key] ?? '').toLowerCase(),
    );
    if (!colours.every((colour) => HEX_COLOUR.test(colour))) continue;
    seen.add(id);
    themes.push({
      id,
      name,
      mode: item.mode,
      bg: colours[0],
      panel: colours[1],
      text: colours[2],
      muted: colours[3],
    });
  }
  return themes;
}

/**
 * Keep only the bindings that differ from the default, after validation. An
 * unreadable, reserved or conflicting entry is dropped rather than saved, so a
 * hand-edited profile cannot take away `Escape` or give two commands one key.
 *
 * @param {unknown} value
 * @returns {Record<string, string>}
 */
function normalizeShortcuts(value) {
  const source = /** @type {Record<string, string>} */ (
    value && typeof value === 'object' ? value : {}
  );
  const { specs } = resolveShortcuts(source);
  /** @type {Record<string, string>} */
  const overrides = {};
  for (const [id, spec] of specs) {
    if (DEFAULT_SHORTCUTS.get(id) !== spec) overrides[id] = spec;
  }
  return overrides;
}

function normalizeSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const customThemes = normalizeCustomThemes(raw.customThemes);
  const themeNames = new Set([...THEMES, ...customThemes.map((theme) => theme.id)]);
  return {
    theme: themeNames.has(String(raw.theme)) ? String(raw.theme) : DEFAULTS.theme,
    accent: ACCENT_CHOICES.includes(String(raw.accent)) ? raw.accent : DEFAULTS.accent,
    accentCustom: HEX_COLOUR.test(String(raw.accentCustom).toLowerCase())
      ? String(raw.accentCustom).toLowerCase()
      : DEFAULTS.accentCustom,
    density: DENSITIES.includes(raw.density) ? raw.density : DEFAULTS.density,
    verticalTabs:
      typeof raw.verticalTabs === 'boolean' ? raw.verticalTabs : DEFAULTS.verticalTabs,
    startupMode: STARTUP_MODES.includes(raw.startupMode)
      ? raw.startupMode
      : DEFAULTS.startupMode,
    homepage:
      typeof raw.homepage === 'string' && isWebUrl(raw.homepage.trim())
        ? raw.homepage.trim()
        : DEFAULTS.homepage,
    newTabPosition: NEW_TAB_POSITIONS.includes(raw.newTabPosition)
      ? raw.newTabPosition
      : DEFAULTS.newTabPosition,
    showTabIcons:
      typeof raw.showTabIcons === 'boolean' ? raw.showTabIcons : DEFAULTS.showTabIcons,
    showAllTabCloseButtons:
      typeof raw.showAllTabCloseButtons === 'boolean'
        ? raw.showAllTabCloseButtons
        : DEFAULTS.showAllTabCloseButtons,
    roundedTabs:
      typeof raw.roundedTabs === 'boolean' ? raw.roundedTabs : DEFAULTS.roundedTabs,
    fingerprintProtection:
      typeof raw.fingerprintProtection === 'boolean'
        ? raw.fingerprintProtection
        : DEFAULTS.fingerprintProtection,
    showHomeButton:
      typeof raw.showHomeButton === 'boolean' ? raw.showHomeButton : DEFAULTS.showHomeButton,
    showBookmarksButton:
      typeof raw.showBookmarksButton === 'boolean'
        ? raw.showBookmarksButton
        : DEFAULTS.showBookmarksButton,
    showBookmarksBar:
      typeof raw.showBookmarksBar === 'boolean'
        ? raw.showBookmarksBar
        : DEFAULTS.showBookmarksBar,
    fontFamily: cleanFontFamily(raw.fontFamily),
    showHistoryButton:
      typeof raw.showHistoryButton === 'boolean'
        ? raw.showHistoryButton
        : DEFAULTS.showHistoryButton,
    searchEngine: ENGINE_CHOICES.includes(String(raw.searchEngine))
      ? String(raw.searchEngine)
      : DEFAULTS.searchEngine,
    searchTemplate: isSearchTemplate(raw.searchTemplate)
      ? String(raw.searchTemplate).trim()
      : DEFAULTS.searchTemplate,
    newTabMode: START_PAGE_MODES.includes(raw.newTabMode)
      ? raw.newTabMode
      : DEFAULTS.newTabMode,
    newTabSearch:
      typeof raw.newTabSearch === 'boolean' ? raw.newTabSearch : DEFAULTS.newTabSearch,
    newTabCards: typeof raw.newTabCards === 'boolean' ? raw.newTabCards : DEFAULTS.newTabCards,
    newTabTips: typeof raw.newTabTips === 'boolean' ? raw.newTabTips : DEFAULTS.newTabTips,
    newTabGreetingShow:
      typeof raw.newTabGreetingShow === 'boolean'
        ? raw.newTabGreetingShow
        : DEFAULTS.newTabGreetingShow,
    newTabDate:
      typeof raw.newTabDate === 'boolean' ? raw.newTabDate : DEFAULTS.newTabDate,
    newTabTagline:
      typeof raw.newTabTagline === 'boolean' ? raw.newTabTagline : DEFAULTS.newTabTagline,
    newTabCustomize:
      typeof raw.newTabCustomize === 'boolean'
        ? raw.newTabCustomize
        : DEFAULTS.newTabCustomize,
    newTabImport:
      typeof raw.newTabImport === 'boolean' ? raw.newTabImport : DEFAULTS.newTabImport,
    newTabFooter:
      typeof raw.newTabFooter === 'boolean' ? raw.newTabFooter : DEFAULTS.newTabFooter,
    newTabClock:
      typeof raw.newTabClock === 'boolean' ? raw.newTabClock : DEFAULTS.newTabClock,
    newTabNews: typeof raw.newTabNews === 'boolean' ? raw.newTabNews : DEFAULTS.newTabNews,
    newsFeed: normalizeNewsFeed(raw.newsFeed),
    newTabWeather:
      typeof raw.newTabWeather === 'boolean' ? raw.newTabWeather : DEFAULTS.newTabWeather,
    weatherPlace: cleanWeatherPlace(raw.weatherPlace),
    newTabScratchpad:
      typeof raw.newTabScratchpad === 'boolean'
        ? raw.newTabScratchpad
        : DEFAULTS.newTabScratchpad,
    newTabNote: cleanNote(raw.newTabNote),
    newTabGreeting:
      typeof raw.newTabGreeting === 'string'
        ? raw.newTabGreeting
            .replace(/\p{Cc}/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40)
        : DEFAULTS.newTabGreeting,
    newTabBackground: NEW_TAB_BACKGROUNDS.includes(raw.newTabBackground)
      ? raw.newTabBackground
      : DEFAULTS.newTabBackground,
    customThemes,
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
    shortcuts: normalizeShortcuts(raw.shortcuts),
    assistantEndpoint: normalizeEndpoint(raw.assistantEndpoint) || DEFAULTS.assistantEndpoint,
    assistantModel: cleanModel(raw.assistantModel),
  };
}

function isSettingName(name) {
  return SETTING_NAMES.includes(name);
}

module.exports = {
  AD_LISTS,
  CUSTOM_THEME_LIMIT,
  DEFAULT_DNS_MODE: 'secure',
  DEFAULT_NEWS_FEED,
  DENSITIES,
  DNS_MODES,
  DEFAULTS,
  ENGINE_CHOICES,
  HTTPS_MODES,
  NEW_TAB_BACKGROUNDS,
  NEW_TAB_POSITIONS,
  SETTING_NAMES,
  SLEEP_MINUTES,
  START_PAGE_MODES,
  STARTUP_MODES,
  cleanFontFamily,
  cleanNote,
  cleanThemeName,
  cleanWeatherPlace,
  isSettingName,
  normalizeCustomThemes,
  normalizeSettings,
  normalizeShortcuts,
};
