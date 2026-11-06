'use strict';

/**
 * The floating menu's only bridge. Like the chrome bridge, it exposes verbs
 * rather than a generic channel: a menu row can run one of the commands the main
 * process names, and nothing else.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('flintMenu', {
  run: (cmd) => ipcRenderer.send('chrome:menu-command', { cmd: String(cmd ?? '') }),
  close: () => ipcRenderer.send('chrome:menu-close'),
});
