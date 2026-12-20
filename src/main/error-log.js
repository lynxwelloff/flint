'use strict';

/**
 * The error log in the profile.
 *
 * A browser that dies leaves nothing to look at unless it wrote something down
 * first. This is deliberately small: one timestamped entry per failure, appended
 * to a file in the profile and rotated once when it grows too large. It records a
 * kind and a stack, never page content or form values, and reduces addresses to
 * their origin before anything is written or printed.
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
const REDACTED = '[redacted]';
const MAX_DEPTH = 6;
const MAX_FIELDS = 50;

/** Keys whose value is a credential, never a diagnostic detail. */
const SENSITIVE_NAME =
  'pass(?:word|wd)?|pwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|' +
  'api[_-]?key|apikey|x[_-]?api[_-]?key|auth(?:orization)?|proxy[_-]?authorization|' +
  'cookie|set[_-]?cookie|session|credential';
const SENSITIVE_KEY = new RegExp(`^(?:${SENSITIVE_NAME})s?$`, 'i');
/** `password=hunter2`, `"token": "abc"` and the other shapes a message takes. */
const SECRET_PAIR = new RegExp(
  `(["']?)(${SENSITIVE_NAME}s?)\\1\\s*([:=])\\s*("[^"]*"|'[^']*'|[^\\s&,;'"\\[\\]}]+)`,
  'gi',
);
/** A URL in text; trailing punctuation is handled separately so stacks stay readable. */
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;

function logPath(directory) {
  return path.join(directory, FILE);
}

/**
 * Reduce one URL to the part that identifies the service: scheme, host and port.
 * Paths, userinfo, query strings and fragments are where tokens and names live.
 * A URL without a host (`file:`) keeps its path but loses its query and fragment.
 */
function redactUrl(value) {
  let end = value.length;
  while (end > 0 && /[),.;\]}]$/.test(value[end - 1])) end -= 1;
  const body = value.slice(0, end);
  const trailing = value.slice(end);
  try {
    const url = new URL(body);
    const hasSecret = url.username || url.password || url.search || url.hash;
    if (!hasSecret) return body + trailing;
    if (!url.host) return `${url.protocol}//${url.pathname}${trailing}`;
    return `${url.protocol}//${url.host}${trailing}`;
  } catch {
    // A malformed URL still must not carry a query or userinfo into the log.
    const scheme = body.indexOf('://');
    if (scheme < 0) return body.split(/[?#]/, 1)[0] + trailing;
    const prefix = body.slice(0, scheme + 3);
    let authority = body.slice(scheme + 3).split(/[/?#]/, 1)[0];
    const at = authority.lastIndexOf('@');
    if (at >= 0) authority = authority.slice(at + 1);
    return prefix + authority + trailing;
  }
}

function redactPair(_match, quote, key, separator, value) {
  const lowered = key.toLowerCase();
  if (!SENSITIVE_KEY.test(lowered)) return _match;
  const wrapper = value[0] === '"' || value[0] === "'" ? value[0] : '';
  return `${quote}${key}${quote}${separator}${wrapper}${REDACTED}${wrapper}`;
}

/**
 * Remove secrets from text. It is idempotent: an already-redacted value matches
 * neither the URL pattern nor an assignment, so a second pass changes nothing.
 */
function redact(value) {
  let text;
  try {
    text = String(value);
  } catch {
    return '[unreadable]';
  }
  return text.replace(URL_PATTERN, redactUrl).replace(SECRET_PAIR, redactPair);
}

/** A value safe to JSON-encode: bounded, cycle-aware and redacted at every level. */
function redactValue(value, seen, depth) {
  try {
    if (value === null || value === undefined) return value;
    const type = typeof value;
    if (type === 'string') return redact(value);
    if (type === 'number' || type === 'boolean') return value;
    if (type === 'bigint') return `${value}n`;
    if (type === 'symbol') return value.toString();
    if (type === 'function') return `[function ${value.name || 'anonymous'}]`;
    if (depth >= MAX_DEPTH) return '[max depth]';
    if (seen.has(value)) return '[circular]';
    seen.add(value);

    if (value instanceof URL) return redact(value.toString());
    if (value instanceof Error) {
      return {
        name: redact(value.name || 'Error'),
        message: redact(value.message || ''),
        stack: redact(value.stack || ''),
      };
    }
    try {
      if (typeof value.toJSON === 'function') {
        const json = value.toJSON();
        if (json !== value) return redactValue(json, seen, depth + 1);
      }
    } catch {
      return '[unreadable]';
    }
    if (Array.isArray(value)) {
      const out = value.slice(0, MAX_FIELDS).map((item) => redactValue(item, seen, depth + 1));
      if (value.length > MAX_FIELDS) out.push('[truncated]');
      return out;
    }

    const out = {};
    const keys = Object.keys(value);
    for (const key of keys.slice(0, MAX_FIELDS)) {
      let item;
      try {
        item = value[key];
      } catch {
        item = '[unreadable]';
      }
      out[redact(key)] = SENSITIVE_KEY.test(key) ? REDACTED : redactValue(item, seen, depth + 1);
    }
    if (keys.length > MAX_FIELDS) out.truncated = '[truncated]';
    return out;
  } catch {
    return '[unreadable]';
  }
}

function describe(reason) {
  try {
    if (reason instanceof Error) {
      // A stack already starts with `Name: message`; printing both repeats it.
      const stack = typeof reason.stack === 'string' ? reason.stack : `${reason.name}: ${reason.message}`;
      return redact(stack).trimEnd();
    }
    if (typeof reason === 'string') return redact(reason).trimEnd();
    const json = JSON.stringify(redactValue(reason, new Set(), 0));
    return redact(json === undefined ? String(reason) : json).trimEnd();
  } catch {
    return '[unreadable]';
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
    fs.appendFileSync(file, formatEntry(kind, reason, options), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* a filesystem without permissions (or an old file) is left as it is */
    }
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
      log.warn?.(`[${brand.slug}] ${kind}:`, describe(reason));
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
  redact,
};
