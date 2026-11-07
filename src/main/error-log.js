'use strict';

/**
 * The error log in the profile.
 *
 * A browser that dies leaves nothing to look at unless it wrote something down
 * first. This is deliberately small: one timestamped entry per failure, appended
 * to a file in the profile and rotated once when it grows too large. It records a
 * kind and a stack, never page content, addresses or form values.
 *
 * `installErrorLog` hooks the two process-level failures. An uncaught exception
 * leaves the process in an unknown state, so the entry is written and the app
 * exits. A rejected promise is recorded and the browser keeps running: one
 * failed operation should not close every window.
 */

const fs = require('node:fs');
const path = require('node:path');

const brand = require('./brand');

const FILE = `${brand.slug}-errors.log`;
/** One rotation at this size keeps the log readable without unbounded growth. */
const MAX_BYTES = 256 * 1024;

function logPath(directory) {
  return path.join(directory, FILE);
}

function describe(reason) {
  if (reason instanceof Error) {
    // A stack already starts with `Name: message`; printing both repeats it.
    return String(reason.stack ?? `${reason.name}: ${reason.message}`).trimEnd();
  }
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

/** One entry, as written: an ISO timestamp, what failed, and the detail. */
function formatEntry(kind, reason, { at = new Date() } = {}) {
  return `[${at.toISOString()}] ${kind}\n${describe(reason)}\n`;
}

/**
 * Append one entry, rotating the file once when it is already too big. Never
 * throws: failing to record a failure must not become a second failure.
 */
function appendEntry(directory, kind, reason, options = {}) {
  try {
    const file = logPath(directory);
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      /* no file yet */
    }
    if (size > MAX_BYTES) {
      const previous = `${file}.1`;
      try {
        fs.rmSync(previous, { force: true });
      } catch {
        /* leave a previous rotation alone if it cannot be replaced */
      }
      fs.renameSync(file, previous);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, formatEntry(kind, reason, options), 'utf8');
  } catch {
    /* nothing left to do */
  }
}

/**
 * The part that can be tested without touching the process: a `record` that
 * writes into `directory`. The directory is resolved on every call because the
 * profile path is not known until the app is ready.
 *
 * @param {object} options
 * @param {() => string} options.directory
 * @param {Console} [options.log]
 */
function createErrorLog({ directory, log = console }) {
  const record = (kind, reason) => {
    let resolved = '';
    try {
      resolved = directory();
    } catch {
      return; // no profile to write into yet
    }
    if (!resolved) return;
    appendEntry(resolved, kind, reason);
    try {
      log.warn?.(`[${brand.slug}] ${kind}:`, reason);
    } catch {
      /* the terminal is not a reason to fail */
    }
  };
  return { record };
}

/**
 * Install the process handlers, returning `record` so the app can write a
 * deliberate entry (a child process going away) into the same log.
 *
 * @param {object} options
 * @param {() => string} options.directory Profile directory, resolved lazily.
 * @param {(code: number) => void} [options.exit]
 * @param {Console} [options.log]
 */
function installErrorLog({ directory, exit = (code) => process.exit(code), log = console }) {
  const { record } = createErrorLog({ directory, log });

  process.on('uncaughtException', (error, origin) => {
    record(`uncaught exception (${origin})`, error);
    exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    record('unhandled rejection', reason);
  });

  return { record };
}

module.exports = {
  MAX_BYTES,
  appendEntry,
  createErrorLog,
  formatEntry,
  installErrorLog,
  logPath,
};
