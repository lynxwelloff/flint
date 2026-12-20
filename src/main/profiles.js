'use strict';

/**
 * Named browser profiles.
 *
 * A profile is a whole userData directory, not a label in one shared profile:
 * settings, bookmarks, history, cookies, cache, add-ons and the saved session
 * all follow the directory Electron is told to use before the app is ready.
 * The default profile stays at the old path so an existing install keeps its
 * data; named profiles live under `profiles/<id>` beside it.
 *
 * The registry sits beside the default profile and is deliberately small: an
 * id and the name the user chose. It is the only thing every profile shares.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const DEFAULT_ID = 'default';
const DEFAULT_NAME = 'Default';
const REGISTRY_FILE = 'profiles.json';
const PROFILE_ARG = '--profile=';
const PROFILE_ID = /^[a-z0-9-]{1,40}$/;
const NAME_LIMIT = 40;

/** @type {{base: string, registry: {version: number, profiles: object[]}, registryFile: string, profile: object} | null} */
let state = null;

/**
 * A name as the user typed it: one line, no control characters, bounded. The
 * same rule a hand-edited registry and a typed name both go through.
 */
function cleanProfileName(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_LIMIT)
    .trim();
}

function profileDirectory(base, id) {
  return id === DEFAULT_ID ? base : path.join(base, 'profiles', id);
}

function registryPath(base) {
  return path.join(base, REGISTRY_FILE);
}

function normalizeRegistry(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const seen = new Set();
  const profiles = [];
  for (const entry of Array.isArray(raw.profiles) ? raw.profiles : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id ?? '');
    const name = cleanProfileName(entry.name);
    if (!PROFILE_ID.test(id) || !name || seen.has(id)) continue;
    seen.add(id);
    profiles.push({
      id,
      name,
      createdAt: Number(entry.createdAt) || Date.now(),
    });
  }
  return { version: 1, profiles };
}

function readRegistry(base) {
  try {
    return normalizeRegistry(JSON.parse(fs.readFileSync(registryPath(base), 'utf8')));
  } catch {
    return { version: 1, profiles: [] };
  }
}

function writeRegistry(base, registry) {
  const file = registryPath(base);
  const temporary = `${file}.tmp`;
  try {
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(registry, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* nothing to clean up */
    }
  }
}

function requestedId(argv = process.argv) {
  for (const arg of argv) {
    const value = String(arg ?? '');
    if (!value.startsWith(PROFILE_ARG)) continue;
    const id = value.slice(PROFILE_ARG.length);
    if (PROFILE_ID.test(id)) return id;
  }
  return '';
}

/**
 * Load the registry once. `setPath` is only for the real startup path: tests
 * and the benchmark harness set their own temporary userData and must not have
 * it replaced by this module.
 */
function load({ setPath = false } = {}) {
  if (state) {
    if (setPath && app.getPath('userData') !== state.profile.dir) {
      app.setPath('userData', state.profile.dir);
    }
    return state.profile;
  }

  const base = app.getPath('userData');
  const registry = readRegistry(base);
  let changed = false;
  let selected = registry.profiles.find((entry) => entry.id === DEFAULT_ID);
  if (!selected) {
    selected = { id: DEFAULT_ID, name: DEFAULT_NAME, createdAt: Date.now() };
    registry.profiles.unshift(selected);
    changed = true;
  }

  const wanted = requestedId();
  const chosen = wanted
    ? registry.profiles.find((entry) => entry.id === wanted) ?? selected
    : selected;
  const dir = profileDirectory(base, chosen.id);

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* the existing userData directory usually already exists */
  }
  if (changed) writeRegistry(base, registry);

  state = {
    base,
    registry,
    registryFile: registryPath(base),
    profile: { ...chosen, dir },
  };
  if (setPath && app.getPath('userData') !== dir) app.setPath('userData', dir);
  return state.profile;
}

/** Called once from the real entry point, before the single-instance lock. */
function initProfile() {
  return load({ setPath: true });
}

function currentProfile() {
  return load();
}

function listProfiles() {
  load();
  return state.registry.profiles.map((entry) => ({
    ...entry,
    dir: profileDirectory(state.base, entry.id),
    current: entry.id === state.profile.id,
  }));
}

function createProfile(name) {
  load();
  const cleaned = cleanProfileName(name);
  if (!cleaned) return { ok: false, error: 'empty' };
  if (state.registry.profiles.some((entry) => entry.name.toLowerCase() === cleaned.toLowerCase())) {
    return { ok: false, error: 'duplicate' };
  }

  const entry = {
    id: `p-${crypto.randomUUID()}`,
    name: cleaned,
    createdAt: Date.now(),
  };
  const dir = profileDirectory(state.base, entry.id);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return { ok: false, error: 'directory' };
  }
  state.registry.profiles.push(entry);
  writeRegistry(state.base, state.registry);
  return { ok: true, profile: { ...entry, dir } };
}

function renameProfile(id, name) {
  load();
  const cleaned = cleanProfileName(name);
  if (!cleaned) return { ok: false, error: 'empty' };
  const entry = state.registry.profiles.find((profile) => profile.id === id);
  if (!entry) return { ok: false, error: 'missing' };
  if (
    state.registry.profiles.some(
      (profile) => profile.id !== id && profile.name.toLowerCase() === cleaned.toLowerCase(),
    )
  ) {
    return { ok: false, error: 'duplicate' };
  }

  entry.name = cleaned;
  if (state.profile.id === id) state.profile.name = cleaned;
  writeRegistry(state.base, state.registry);
  return { ok: true, profile: entry };
}

/**
 * Relaunch into another profile. The current profile's store is the caller's
 * responsibility to flush first: this only builds the argument list and leaves
 * the process, so no browser state is left half-written.
 */
function switchProfile(id) {
  load();
  if (!state.registry.profiles.some((entry) => entry.id === id)) return false;
  const args = process.argv
    .slice(1)
    .filter((arg) => !String(arg).startsWith(PROFILE_ARG));
  app.relaunch({ args: [...args, `${PROFILE_ARG}${id}`] });
  setImmediate(() => app.exit(0));
  return true;
}

module.exports = {
  DEFAULT_ID,
  NAME_LIMIT,
  PROFILE_ARG,
  cleanProfileName,
  createProfile,
  currentProfile,
  initProfile,
  listProfiles,
  renameProfile,
  switchProfile,
};
