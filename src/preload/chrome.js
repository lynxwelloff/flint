'use strict';

/**
 * The only bridge between the browser UI and the main process.
 *
 * It exposes a fixed set of verbs, not a generic IPC channel, so the UI (and any
 * code that ever ends up running in it) cannot ask the main process to do
 * anything outside this list. Nothing here is reachable from page content: pages
 * get no bridge of their own, and their only preload (the fingerprint shield)
 * exposes nothing.
 */

const { contextBridge, ipcRenderer } = require('electron');

const send = (cmd, payload = {}) => ipcRenderer.send('chrome:command', { cmd, ...payload });

const subscribe = (channel, callback) => {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('flint', {
  newTab: () => send('new-tab'),
  newPrivateWindow: () => send('new-private-window'),
  closeTab: (id) => send('close-tab', { id }),
  selectTab: (id) => send('select-tab', { id }),
  tabMenu: (id) => send('tab-menu', { id: Number(id) }),
  moveTabTo: (id, index) => send('move-tab', { id: Number(id), to: Number(index) }),
  detachTab: (id) => send('detach-tab', { id: Number(id) }),
  adoptTab: (sourceWindowId, id, index) =>
    send('adopt-tab', {
      sourceWindowId: Number(sourceWindowId),
      id: Number(id),
      to: Math.max(0, Number(index) || 0),
    }),
  openTabSearch: () => send('search-tabs'),
  setTabSearchState: (open) => send('tab-search-state', { open: open === true }),
  navigate: (text) => send('navigate', { text: String(text ?? '') }),
  suggest: (text) => send('suggest', { text: String(text ?? '') }),
  back: () => send('back'),
  forward: () => send('forward'),
  reload: (hard = false) => send('reload', { hard: Boolean(hard) }),
  stop: () => send('stop'),
  zoomIn: () => send('zoom-in'),
  zoomOut: () => send('zoom-out'),
  zoomReset: () => send('zoom-reset'),
  bookmark: () => send('bookmark'),
  saveBookmark: (payload = {}) =>
    send('save-bookmark', {
      title: String(payload.title ?? ''),
      folderId: String(payload.folderId ?? ''),
      newFolder: String(payload.newFolder ?? ''),
    }),
  removeBookmark: () => send('remove-bookmark'),
  openBookmark: (url, options = {}) =>
    send('open-bookmark', {
      url: String(url ?? ''),
      background: options.background === true,
    }),
  openFind: () => send('open-find'),
  toggleDownloads: () => send('toggle-downloads'),
  openClearData: () => send('open-clear-data'),
  fullscreen: () => send('fullscreen'),
  home: () => send('home'),
  toggleMenu: () => send('toggle-menu'),
  setDefaultBrowser: () => send('set-default-browser'),
  dismissDefaultPrompt: () => send('default-prompt-dismissed'),
  openBookmarks: (folder = '') => send('open-bookmarks', { folder: String(folder ?? '') }),
  openHistory: () => send('open-history'),
  siteSettings: () => send('site-settings'),
  resumeBlocking: () => send('resume-blocking'),
  openAddons: () => send('open-addons'),
  openSettings: () => send('open-settings'),
  focusPage: () => send('focus-page'),
  find: (text, options = {}) =>
    send('find', {
      text: String(text ?? ''),
      findNext: Boolean(options.findNext),
      forward: options.forward !== false,
    }),
  findStop: () => send('find-stop'),
  print: () => send('print'),
  printToPdf: () => send('print-pdf'),
  answerPermission: (id, answer) =>
    send('permission-answer', { id: String(id ?? ''), answer: String(answer ?? '') }),
  answerAuth: (id, answer = {}) =>
    send('auth-answer', {
      id: String(id ?? ''),
      username: String(answer.username ?? ''),
      password: String(answer.password ?? ''),
      cancel: answer.cancel === true,
    }),
  toggleMute: (id) => send('toggle-mute', { id: Number(id) }),
  setChromeHeight: (height) => send('chrome-height', { height: Number(height) }),
  setChromePanel: (open) => send('chrome-panel', { open: open === true }),
  showDownload: (id) => send('show-download', { id: String(id ?? '') }),
  openDownload: (id) => send('open-download', { id: String(id ?? '') }),
  cancelDownload: (id) => send('cancel-download', { id: String(id ?? '') }),
  keepDownload: (id) => send('keep-download', { id: String(id ?? '') }),
  retryDownload: (id) => send('retry-download', { id: String(id ?? '') }),
  pauseDownload: (id) => send('pause-download', { id: String(id ?? '') }),
  resumeDownload: (id) => send('resume-download', { id: String(id ?? '') }),
  clearDownloads: () => send('clear-downloads'),
  reopenClosed: (id) => send('reopen-closed', { id: String(id ?? '') }),
  assistantAsk: (text) => send('assistant-ask', { text: String(text ?? '') }),
  assistantStop: () => send('assistant-stop'),
  assistantClear: () => send('assistant-clear'),
  assistantSetup: () => send('assistant-setup'),
  onState: (callback) => subscribe('chrome:state', callback),
  onBookmarks: (callback) => subscribe('chrome:bookmarks', callback),
  onBookmarkEditor: (callback) => subscribe('chrome:bookmark-editor', callback),
  onFavicon: (callback) => subscribe('chrome:favicon', callback),
  onDownloads: (callback) => subscribe('chrome:downloads', callback),
  onClosedTabs: (callback) => subscribe('chrome:closed-tabs', callback),
  onToggleDownloads: (callback) => subscribe('chrome:toggle-downloads', callback),
  onToggleAssistant: (callback) => subscribe('chrome:toggle-assistant', callback),
  onOpenTabSearch: (callback) => subscribe('chrome:open-tab-search', callback),
  onCloseTabSearch: (callback) => subscribe('chrome:close-tab-search', callback),
  onClosePanels: (callback) => subscribe('chrome:close-panels', callback),
  onSettings: (callback) => subscribe('chrome:settings', callback),
  onFocusAddress: (callback) => subscribe('chrome:focus-address', callback),
  onFindOpen: (callback) => subscribe('chrome:find-open', callback),
  onPermission: (callback) => subscribe('chrome:permission', callback),
  onAuth: (callback) => subscribe('chrome:auth', callback),
  onSuggestions: (callback) => subscribe('chrome:suggestions', callback),
  onToast: (callback) => subscribe('chrome:toast', callback),
  onDefaultPrompt: (callback) => subscribe('chrome:default-prompt', callback),
  onAssistant: (callback) => subscribe('chrome:assistant', callback),
});
