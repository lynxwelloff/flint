'use strict';

/**
 * Remappable keyboard shortcuts.
 *
 * The dispatch chain in `shortcuts.js` stays the default behaviour: this module
 * only describes which of those bindings a user may change, validates a change,
 * and tells `attachShortcuts` two things —
 *
 *   - which keystrokes now run which command, and
 *   - which *default* keystrokes must stop working because their command was
 *     moved somewhere else.
 *
 * A binding is stored as one canonical string, `Mod+Shift+T`, where `Mod` is
 * Ctrl on Linux and Windows and Command on macOS. Keeping it platform-neutral in
 * the profile means one profile opened on another platform still makes sense.
 *
 * What is deliberately fixed: `Escape`, the F-keys, `Mod`+1..9 (tab positions),
 * tab moving, hard reload, print-to-PDF, devtools and pinning. Those are either
 * Chromium conventions or a browser-wide emergency exit, and a page must never
 * be able to lose them to a rebinding.
 */

/** One command per entry, in the order Settings lists them. */
const COMMANDS = [
  { id: 'newTab', label: 'New tab', default: 'Mod+T' },
  { id: 'closeTab', label: 'Close tab', default: 'Mod+W' },
  { id: 'reopenTab', label: 'Reopen closed tab', default: 'Mod+Shift+T' },
  { id: 'newPrivateWindow', label: 'New private window', default: 'Mod+Shift+N' },
  { id: 'nextTab', label: 'Next tab', default: 'Mod+Tab' },
  { id: 'prevTab', label: 'Previous tab', default: 'Mod+Shift+Tab' },
  { id: 'tabSearch', label: 'Search open tabs', default: 'Mod+Shift+E' },
  { id: 'focusAddress', label: 'Focus address bar', default: 'Mod+L' },
  { id: 'find', label: 'Find in page', default: 'Mod+F' },
  { id: 'reload', label: 'Reload page', default: 'Mod+R' },
  { id: 'back', label: 'Back', default: 'Alt+Left' },
  { id: 'forward', label: 'Forward', default: 'Alt+Right' },
  { id: 'zoomIn', label: 'Zoom in', default: 'Mod+=' },
  { id: 'zoomOut', label: 'Zoom out', default: 'Mod+-' },
  { id: 'zoomReset', label: 'Reset zoom', default: 'Mod+0' },
  { id: 'bookmark', label: 'Bookmark this page', default: 'Mod+D' },
  { id: 'bookmarks', label: 'Bookmarks', default: 'Mod+Shift+O' },
  { id: 'history', label: 'History', default: 'Mod+H' },
  { id: 'downloads', label: 'Downloads', default: 'Mod+J' },
  { id: 'addons', label: 'Add-ons', default: 'Mod+Shift+A' },
  { id: 'settings', label: 'Settings', default: 'Mod+,' },
  { id: 'print', label: 'Print', default: 'Mod+P' },
  { id: 'menu', label: 'Browser menu', default: 'Alt+E' },
];

/** Keys a user may choose, as the settings page offers them. */
const KEY_CHOICES = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  ...'0123456789',
  ',', '.', '/', ';', "'", '=', '-', '[', ']', '`',
  'Tab', 'Space', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
];

/** The shifted character a key becomes, for the punctuation above. */
const SHIFTED = {
  '<': ',',
  '>': '.',
  '?': '/',
  ':': ';',
  '"': "'",
  '+': '=',
  _: '-',
  '{': '[',
  '}': ']',
  '~': '`',
};

/**
 * Bindings no rebinding may take. `Mod+Tab`/`Mod+Shift+Tab` are not here: they
 * are the defaults of the two tab-cycling commands, which are remappable.
 */
const RESERVED = new Set([
  'Escape',
  'F5',
  'F6',
  'F11',
  'F12',
  'Mod+Shift+PageUp',
  'Mod+Shift+PageDown',
  'Mod+Shift+Delete',
  'Mod+Shift+P',
  // The command palette: a browser-wide surface must not lose its only way in
  // to a rebinding, and Save as PDF already owns Ctrl+Shift+P. K is left out on
  // purpose: it is the free chord the remap tests and examples use.
  'Mod+Shift+Y',
  'Mod+Alt+P',
  'Mod+Shift+I',
  ...'123456789'.split('').map((digit) => `Mod+${digit}`),
]);

const NAMED_KEYS = new Set([
  'Tab', 'Space', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
]);

/**
 * One keystroke's key, in the spelling the profile stores.
 *
 * Letters are uppercase so `Ctrl+t` and `Ctrl+T` are one binding, and the
 * shifted form of a punctuation key is folded back onto the unshifted key — the
 * Shift modifier is recorded separately, so `Ctrl+?` and `Ctrl+Shift+/` must not
 * become two different bindings.
 *
 * @param {string} key
 * @returns {string}
 */
function canonicalKey(key) {
  const text = String(key ?? '');
  if (!text) return '';
  if (text === ' ') return 'Space';
  if (text.length === 1) {
    if (/[a-z]/.test(text)) return text.toUpperCase();
    if (/[A-Z0-9]/.test(text)) return text;
    if (Object.prototype.hasOwnProperty.call(SHIFTED, text)) return SHIFTED[text];
    return KEY_CHOICES.includes(text) ? text : '';
  }
  // Electron names keys `ArrowLeft`, `PageUp`, `Tab`; the short arrow names are
  // accepted as spellings of the same key. An unknown name is refused rather
  // than stored, so a hand-edited profile cannot invent one.
  const arrows = { Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown' };
  if (arrows[text]) return arrows[text];
  return NAMED_KEYS.has(text) ? text : '';
}

/**
 * Parse a stored binding. Returns null for anything this browser does not
 * recognise, which is what makes a hand-edited profile harmless.
 *
 * @param {string} text
 * @returns {{mod: boolean, shift: boolean, alt: boolean, key: string, spec: string} | null}
 */
function parseShortcut(text) {
  // `Ctrl++` is how a person writes Ctrl and the plus key; the separator and the
  // key are the same character, so spell the key out before splitting.
  const source = String(text ?? '');
  const spelled = source.endsWith('++') ? `${source.slice(0, -2)}+=` : source;
  const parts = spelled
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 4) return null;

  let mod = false;
  let shift = false;
  let alt = false;
  let key = '';

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === 'ctrl' || lower === 'control' || lower === 'cmd' || lower === 'command') {
      if (mod) return null;
      mod = true;
    } else if (lower === 'shift') {
      if (shift) return null;
      shift = true;
    } else if (lower === 'alt' || lower === 'option') {
      if (alt) return null;
      alt = true;
    } else {
      if (key) return null;
      key = canonicalKey(part);
      if (!key) return null;
    }
  }

  if (!key || !(mod || alt)) return null;
  return { mod, shift, alt, key, spec: buildSpec({ mod, shift, alt, key }) };
}

/** @param {{mod: boolean, shift: boolean, alt: boolean, key: string}} binding */
function buildSpec({ mod, shift, alt, key }) {
  const parts = [];
  if (mod) parts.push('Mod');
  if (shift) parts.push('Shift');
  if (alt) parts.push('Alt');
  parts.push(key);
  return parts.join('+');
}

/**
 * The binding a keystroke describes, for comparison with a stored one.
 * `platform` is injected so the macOS Command key can be tested anywhere.
 *
 * @param {{key?: string, control?: boolean, meta?: boolean, shift?: boolean, alt?: boolean}} input
 * @param {string} [platform]
 * @returns {string}
 */
function specFromInput(input, platform = process.platform) {
  const key = canonicalKey(input?.key);
  if (!key) return '';
  const mod = platform === 'darwin' ? Boolean(input?.meta) : Boolean(input?.control);
  return buildSpec({ mod, shift: Boolean(input?.shift), alt: Boolean(input?.alt), key });
}

/** The default spec for every command, for conflict checks and reset. */
function defaultSpecs() {
  /** @type {Map<string, string>} */
  const specs = new Map();
  for (const command of COMMANDS) {
    const parsed = parseShortcut(command.default);
    if (parsed) specs.set(command.id, parsed.spec);
  }
  return specs;
}

const DEFAULTS = defaultSpecs();

/**
 * The parts of a binding as a person reads them, e.g. `['Ctrl', 'Shift', 'T']`.
 * macOS shows the Command glyph, because the key that is actually pressed is
 * the Command key there.
 *
 * @param {string} spec
 * @param {{mac?: boolean}} [options]
 * @returns {string[]}
 */
function shortcutParts(spec, { mac = process.platform === 'darwin' } = {}) {
  const parsed = parseShortcut(spec);
  if (!parsed) return [];
  const parts = [];
  if (parsed.mod) parts.push(mac ? '\u2318' : 'Ctrl');
  if (parsed.shift) parts.push(mac ? '\u21e7' : 'Shift');
  if (parsed.alt) parts.push(mac ? '\u2325' : 'Alt');
  parts.push(displayKey(parsed.key));
  return parts;
}

/** @param {string} key */
function displayKey(key) {
  return { Space: 'Space', ArrowLeft: '\u2190', ArrowRight: '\u2192', ArrowUp: '\u2191', ArrowDown: '\u2193' }[key] ?? key;
}

/**
 * Merge a profile's overrides over the defaults.
 *
 * An override that is unreadable, reserved, or already used by another command
 * is dropped and its command keeps its default; a dropped override is reported
 * rather than silently changing behaviour. The result lists which default
 * keystrokes must be suppressed, because their command now lives elsewhere.
 *
 * @param {Record<string, string>} [stored]
 * @returns {{specs: Map<string, string>, overrides: Map<string, string>, suppressed: Set<string>, problems: string[]}}
 */
function resolveShortcuts(stored = {}) {
  const source = stored && typeof stored === 'object' ? stored : {};
  const specs = new Map(DEFAULTS);
  const owner = new Map();
  for (const [id, spec] of specs) owner.set(spec, id);
  const overrides = new Map();
  const problems = [];

  for (const command of COMMANDS) {
    const value = source[command.id];
    if (typeof value !== 'string' || !value) continue;
    const parsed = parseShortcut(value);
    if (!parsed) {
      problems.push(`${command.label}: not a usable shortcut`);
      continue;
    }
    if (RESERVED.has(parsed.spec)) {
      problems.push(`${command.label}: ${parsed.spec} is reserved`);
      continue;
    }
    const holder = owner.get(parsed.spec);
    if (holder && holder !== command.id) {
      const label = COMMANDS.find((entry) => entry.id === holder)?.label ?? holder;
      problems.push(`${command.label}: ${parsed.spec} is already used by ${label}`);
      continue;
    }
    if (parsed.spec === DEFAULTS.get(command.id)) continue;

    owner.delete(DEFAULTS.get(command.id));
    specs.set(command.id, parsed.spec);
    owner.set(parsed.spec, command.id);
    overrides.set(parsed.spec, command.id);
  }

  // A default keystroke is suppressed only when its own command moved away.
  const suppressed = new Set();
  for (const command of COMMANDS) {
    const fallback = DEFAULTS.get(command.id);
    if (specs.get(command.id) !== fallback && fallback) suppressed.add(fallback);
  }

  return { specs, overrides, suppressed, problems };
}

/**
 * Check one proposed binding without applying it. The reason is what the
 * settings page shows, so a refusal explains itself.
 *
 * @param {string} commandId
 * @param {string} text
 * @param {Record<string, string>} [stored]
 * @returns {{ok: boolean, spec?: string, reason?: string}}
 */
function validateShortcut(commandId, text, stored = {}) {
  const command = COMMANDS.find((entry) => entry.id === commandId);
  if (!command) return { ok: false, reason: 'Unknown command' };
  const parsed = parseShortcut(text);
  if (!parsed) return { ok: false, reason: 'Use a modifier (Ctrl or Alt) plus one key' };
  if (RESERVED.has(parsed.spec)) {
    return { ok: false, reason: `${parsed.spec} is reserved by the browser` };
  }
  const { specs } = resolveShortcuts(stored);
  for (const [id, spec] of specs) {
    if (id !== commandId && spec === parsed.spec) {
      const label = COMMANDS.find((entry) => entry.id === id)?.label ?? id;
      return { ok: false, reason: `${parsed.spec} is already used by ${label}` };
    }
  }
  return { ok: true, spec: parsed.spec };
}

module.exports = {
  COMMANDS,
  DEFAULTS,
  KEY_CHOICES,
  RESERVED,
  buildSpec,
  canonicalKey,
  defaultSpecs,
  displayKey,
  parseShortcut,
  resolveShortcuts,
  shortcutParts,
  specFromInput,
  validateShortcut,
};
