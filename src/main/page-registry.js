'use strict';

/**
 * Which page host is each WebContents currently showing?
 *
 * Per-site blocklist exceptions are evaluated inside the session's request
 * filter, which has no reference to a window's tab list. This tiny registry is
 * the shared answer, keyed by WebContents id (unique process-wide).
 */

const pageHosts = new Map();

function setPageHost(webContentsId, host) {
  if (webContentsId == null) return;
  if (!host) pageHosts.delete(webContentsId);
  else pageHosts.set(webContentsId, String(host).toLowerCase());
}

function getPageHost(webContentsId) {
  return pageHosts.get(webContentsId) ?? '';
}

function clearPageHost(webContentsId) {
  pageHosts.delete(webContentsId);
}

module.exports = { clearPageHost, getPageHost, setPageHost };
