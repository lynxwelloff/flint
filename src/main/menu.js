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
function contextMenuItems(params = {}, { canGoBack = false, canGoForward = false } = {}) {
  const items = [
    { id: 'back', label: 'Back', enabled: Boolean(canGoBack) },
    { id: 'forward', label: 'Forward', enabled: Boolean(canGoForward) },
    { id: 'reload', label: 'Reload' },
  ];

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

module.exports = { SEARCH_LABEL_LIMIT, contextMenuItems };
