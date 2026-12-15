'use strict';

/**
 * Context menu contents, as data.
 *
 * A right-click menu is the one browser surface that cannot be drawn by the
 * chrome, so it is described here and turned into an Electron `Menu` by the tab
 * manager. Keeping the description separate means what a right-click offers —
 * and what it deliberately does not offer — is testable without a window, and
 * the ids below are the whole contract with the actions.
 */

const { isWebUrl } = require('./policy');

/** How much of a selection is repeated back in a menu label. */
const SEARCH_LABEL_LIMIT = 28;

function clip(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1).trimEnd()}\u2026`;
}

function separator() {
  return { separator: true };
}

/**
 * The items for one right-click.
 *
 * `params` is the object Electron hands `context-menu`; `nav` says whether
 * going back or forward is possible for that page. Link and image addresses are
 * only offered when they are real http(s) URLs: a menu that copies a
 * `javascript:` URI or opens a `data:` one in a tab would be a way around the
 * navigation policy, however deliberately the user clicked.
 */
/**
 * The rows a page's right-click menu shows, described for the process that
 * builds the native menu.
 *
 * @param {object} [params] Electron's `context-menu` event payload.
 * @param {{canGoBack?: boolean, canGoForward?: boolean}} [state]
 * @returns {Array<{id?: string, label?: string, enabled?: boolean, word?: string, separator?: boolean}>}
 */
function contextMenuItems(params = {}, { canGoBack = false, canGoForward = false } = {}) {
  const items = [];
  const misspelled = String(params.misspelledWord ?? '').trim();
  if (misspelled) {
    const suggestions = Array.isArray(params.dictionarySuggestions)
      ? params.dictionarySuggestions
          .map((word) => String(word ?? '').trim())
          .filter(Boolean)
          .slice(0, 5)
      : [];
    for (const word of suggestions) {
      items.push({ id: 'spell-suggestion', label: word, word });
    }
    if (suggestions.length === 0) {
      items.push({ id: 'spell-none', label: 'No spelling suggestions', enabled: false });
    }
    items.push(
      { id: 'add-to-dictionary', label: 'Add to dictionary' },
      separator(),
    );
  }

  items.push(
    { id: 'back', label: 'Back', enabled: Boolean(canGoBack) },
    { id: 'forward', label: 'Forward', enabled: Boolean(canGoForward) },
    { id: 'reload', label: 'Reload' },
  );

  const link = isWebUrl(params.linkURL) ? params.linkURL : '';
  if (link) {
    items.push(
      separator(),
      { id: 'open-link-tab', label: 'Open link in new tab' },
      { id: 'copy-link', label: 'Copy link address' },
    );
  }

  const image = params.mediaType === 'image' && isWebUrl(params.srcURL) ? params.srcURL : '';
  if (image) {
    items.push(
      separator(),
      { id: 'open-image-tab', label: 'Open image in new tab' },
      { id: 'copy-image', label: 'Copy image' },
      { id: 'copy-image-address', label: 'Copy image address' },
    );
  } else if (params.hasImageContents) {
    // A background image has no address of its own that could be opened, but
    // the pixels are there and the engine can copy them.
    items.push(separator(), { id: 'copy-image', label: 'Copy image' });
  }

  if (params.isEditable) {
    const flags = params.editFlags ?? {};
    items.push(
      separator(),
      { id: 'undo', label: 'Undo', enabled: flags.canUndo !== false },
      { id: 'redo', label: 'Redo', enabled: flags.canRedo === true },
      { id: 'cut', label: 'Cut', enabled: flags.canCut !== false },
      { id: 'copy', label: 'Copy', enabled: flags.canCopy !== false },
      { id: 'paste', label: 'Paste', enabled: flags.canPaste !== false },
      { id: 'select-all', label: 'Select all', enabled: flags.canSelectAll !== false },
    );
  } else if (String(params.selectionText ?? '').trim()) {
    items.push(
      separator(),
      { id: 'copy', label: 'Copy' },
      {
        id: 'search-selection',
        label: `Search the web for \u201c${clip(params.selectionText, SEARCH_LABEL_LIMIT)}\u201d`,
      },
    );
  }

  items.push(separator(), { id: 'inspect', label: 'Inspect element' });
  return items;
}

/**
 * The items for one tab's right-click menu.
 *
 * `index` and `count` are the tab's place in the strip, so moving it past either
 * end is offered as a disabled row rather than as a click that does nothing.
 * `pinnedCount` is the size of the pinned block, which is the edge a move
 * actually stops at: the two blocks never mix.
 * Muting needs a live renderer — a sleeping tab has nothing to silence — while
 * duplicating and closing work from the address the tab keeps either way.
 * Pinning is always offered: it is the one row here that has no preconditions.
 */
function tabMenuItems({
  index = 0,
  count = 1,
  muted = false,
  canMute = false,
  canDuplicate = true,
  pinned = false,
  pinnedCount = 0,
} = {}) {
  const blockStart = pinned ? 0 : pinnedCount;
  const blockEnd = pinned ? Math.max(0, pinnedCount - 1) : count - 1;
  return [
    { id: 'duplicate-tab', label: 'Duplicate tab', enabled: Boolean(canDuplicate) },
    { id: 'open-tab-window', label: 'Open in new window', enabled: Boolean(canDuplicate) },
    { id: 'move-tab-left', label: 'Move tab left', enabled: index > blockStart },
    { id: 'move-tab-right', label: 'Move tab right', enabled: index < blockEnd },
    { id: 'pin-tab', label: pinned ? 'Unpin tab' : 'Pin tab' },
    separator(),
    { id: 'toggle-mute', label: muted ? 'Unmute tab' : 'Mute tab', enabled: Boolean(canMute) },
    separator(),
    { id: 'close-tab', label: 'Close tab' },
    { id: 'close-other-tabs', label: 'Close other tabs', enabled: count > 1 },
  ];
}

module.exports = { SEARCH_LABEL_LIMIT, contextMenuItems, tabMenuItems };
