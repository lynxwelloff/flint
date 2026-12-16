/**
 * The two globals the chrome UI is given.
 *
 * This is the preload script's own verb list written down for the type checker:
 * the UI may only call what `preload/chrome.js` exposes, and a misspelled verb
 * is a compile error instead of a button that silently does nothing. Page
 * content never sees either object.
 */

type FlintUnsubscribe = () => void;

/** Every subscription carries the payload the main process chose to send. */
type FlintListener = (data: any) => void;

/** Tab and record ids travel as numbers in the UI and strings in state. */
type FlintId = string | number;

interface FlintBridge {
  newTab(): void;
  newPrivateWindow(): void;
  closeTab(id: FlintId): void;
  selectTab(id: FlintId): void;
  tabMenu(id: FlintId): void;
  moveTabTo(id: FlintId, index: number): void;
  detachTab(id: FlintId): void;
  adoptTab(sourceWindowId: FlintId, id: FlintId, index: number): void;
  openTabSearch(): void;
  setTabSearchState(open: boolean): void;
  navigate(text: string): void;
  suggest(text: string): void;
  back(): void;
  forward(): void;
  reload(hard?: boolean): void;
  stop(): void;
  zoomIn(): void;
  zoomOut(): void;
  zoomReset(): void;
  bookmark(): void;
  saveBookmark(payload?: { title?: string; folderId?: string; newFolder?: string }): void;
  removeBookmark(): void;
  openBookmark(url: string, options?: { background?: boolean }): void;
  openFind(): void;
  toggleDownloads(): void;
  openClearData(): void;
  fullscreen(): void;
  home(): void;
  toggleMenu(): void;
  setDefaultBrowser(): void;
  dismissDefaultPrompt(): void;
  openBookmarks(folder?: string): void;
  openHistory(): void;
  siteSettings(): void;
  resumeBlocking(): void;
  openAddons(): void;
  openSettings(): void;
  focusPage(): void;
  find(text: string, options?: { findNext?: boolean; forward?: boolean }): void;
  findStop(): void;
  print(): void;
  printToPdf(): void;
  answerPermission(id: FlintId, answer: string): void;
  answerAuth(
    id: FlintId,
    answer?: { username?: string; password?: string; cancel?: boolean },
  ): void;
  toggleMute(id: FlintId): void;
  setChromeHeight(height: number): void;
  showDownload(id: FlintId): void;
  openDownload(id: FlintId): void;
  cancelDownload(id: FlintId): void;
  keepDownload(id: FlintId): void;
  retryDownload(id: FlintId): void;
  pauseDownload(id: FlintId): void;
  resumeDownload(id: FlintId): void;
  clearDownloads(): void;
  reopenClosed(id: FlintId): void;
  assistantAsk(text: string): void;
  assistantStop(): void;
  assistantClear(): void;
  assistantSetup(): void;
  onState(callback: FlintListener): FlintUnsubscribe;
  onBookmarks(callback: FlintListener): FlintUnsubscribe;
  onBookmarkEditor(callback: FlintListener): FlintUnsubscribe;
  onFavicon(callback: FlintListener): FlintUnsubscribe;
  onDownloads(callback: FlintListener): FlintUnsubscribe;
  onClosedTabs(callback: FlintListener): FlintUnsubscribe;
  onToggleDownloads(callback: FlintListener): FlintUnsubscribe;
  onToggleAssistant(callback: FlintListener): FlintUnsubscribe;
  onOpenTabSearch(callback: FlintListener): FlintUnsubscribe;
  onCloseTabSearch(callback: FlintListener): FlintUnsubscribe;
  onSettings(callback: FlintListener): FlintUnsubscribe;
  onFocusAddress(callback: FlintListener): FlintUnsubscribe;
  onFindOpen(callback: FlintListener): FlintUnsubscribe;
  onPermission(callback: FlintListener): FlintUnsubscribe;
  onAuth(callback: FlintListener): FlintUnsubscribe;
  onSuggestions(callback: FlintListener): FlintUnsubscribe;
  onToast(callback: FlintListener): FlintUnsubscribe;
  onDefaultPrompt(callback: FlintListener): FlintUnsubscribe;
  onAssistant(callback: FlintListener): FlintUnsubscribe;
}

/**
 * The chrome's own markup, by id. `getElementById` can only say "an
 * HTMLElement"; this says which one each id is, so `.value` on the address bar
 * is checked and an id that does not exist is a compile error.
 */
interface FlintChromeElements {
  tabs: HTMLElement;
  'new-tab': HTMLButtonElement;
  'tab-search': HTMLButtonElement;
  'private-badge': HTMLElement;
  back: HTMLButtonElement;
  forward: HTMLButtonElement;
  reload: HTMLButtonElement;
  home: HTMLButtonElement;
  omnibox: HTMLElement;
  security: HTMLElement;
  'host-risk': HTMLElement;
  address: HTMLInputElement;
  bookmark: HTMLButtonElement;
  shield: HTMLButtonElement;
  'shield-count': HTMLElement;
  zoom: HTMLButtonElement;
  downloads: HTMLButtonElement;
  'downloads-dot': HTMLElement;
  closed: HTMLButtonElement;
  bookmarks: HTMLButtonElement;
  history: HTMLButtonElement;
  addons: HTMLButtonElement;
  settings: HTMLButtonElement;
  assistant: HTMLButtonElement;
  'assistant-panel': HTMLElement;
  'assistant-messages': HTMLElement;
  'assistant-form': HTMLFormElement;
  'assistant-input': HTMLInputElement;
  'assistant-send': HTMLButtonElement;
  'assistant-stop': HTMLButtonElement;
  'assistant-clear': HTMLButtonElement;
  'assistant-setup': HTMLButtonElement;
  'assistant-status': HTMLElement;
  menu: HTMLButtonElement;
  'bookmarks-bar': HTMLElement;
  suggestions: HTMLElement;
  statusbar: HTMLElement;
  toast: HTMLElement;
  defaultbar: HTMLElement;
  'default-question': HTMLElement;
  'default-not-now': HTMLButtonElement;
  'default-set': HTMLButtonElement;
  permissionbar: HTMLElement;
  'permission-host': HTMLElement;
  'permission-want': HTMLElement;
  'permission-block': HTMLButtonElement;
  'permission-once': HTMLButtonElement;
  'permission-site': HTMLButtonElement;
  'permission-text': HTMLElement;
  authbar: HTMLElement;
  'auth-host': HTMLElement;
  'auth-note': HTMLElement;
  'auth-form': HTMLFormElement;
  'auth-user': HTMLInputElement;
  'auth-pass': HTMLInputElement;
  'auth-submit': HTMLButtonElement;
  'auth-cancel': HTMLButtonElement;
  bookmarkbar: HTMLElement;
  'bookmark-title': HTMLElement;
  'bookmark-host': HTMLElement;
  'bookmark-form': HTMLFormElement;
  'bookmark-name': HTMLInputElement;
  'bookmark-folder': HTMLSelectElement;
  'bookmark-new-folder': HTMLInputElement;
  'bookmark-save': HTMLButtonElement;
  'bookmark-remove': HTMLButtonElement;
  'bookmark-cancel': HTMLButtonElement;
  findbar: HTMLElement;
  'find-input': HTMLInputElement;
  'find-count': HTMLElement;
  'find-prev': HTMLButtonElement;
  'find-next': HTMLButtonElement;
  'find-close': HTMLButtonElement;
  'shield-panel': HTMLElement;
  'shield-total': HTMLElement;
  'shield-list': HTMLElement;
  'shield-note': HTMLElement;
  'resume-blocking': HTMLButtonElement;
  'site-settings': HTMLButtonElement;
  'shield-close': HTMLButtonElement;
  'downloads-panel': HTMLElement;
  'downloads-total': HTMLElement;
  'downloads-list': HTMLElement;
  'downloads-close': HTMLButtonElement;
  'downloads-clear': HTMLButtonElement;
  'tab-search-panel': HTMLElement;
  'tab-search-total': HTMLElement;
  'tab-search-input': HTMLInputElement;
  'tab-search-list': HTMLElement;
  'tab-search-close': HTMLButtonElement;
  'closed-panel': HTMLElement;
  'closed-total': HTMLElement;
  'closed-list': HTMLElement;
  'closed-close': HTMLButtonElement;
  tabstrip: HTMLElement;
  chrome: HTMLElement;
}

interface Window {
  flint: FlintBridge;
  /** Provided by the menu view's own small preload-like context. */
  flintMenu: { run(cmd?: string): void; close(): void };
}
