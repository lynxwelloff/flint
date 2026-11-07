"use strict";

/**
 * When a background tab may be released, and which one goes first.
 *
 * Pure decisions only: `TabManager` is what actually drops the renderer and
 * rebuilds it later. Keeping the policy here means it can be tested without a
 * browser, and that "why did my tab sleep" has one answer rather than two.
 */

/** A tab you just left is never released, whatever the pressure says. */
const MIN_IDLE_MS = 60_000;

/** Below this much free memory (or share of it) Flint starts releasing tabs. */
const LOW_MEMORY_BYTES = 512 * 1024 * 1024;
const LOW_MEMORY_SHARE = 0.05;

/** Per sweep: enough to matter, few enough not to stall the UI. */
const MAX_PER_SWEEP = 4;

/** Idle minutes a tab may sit in the background before it is released. */
const SLEEP_MINUTES = [0, 5, 15, 30, 60];

function timeoutMs(minutes) {
  const value = Number(minutes);
  return SLEEP_MINUTES.includes(value) ? value * 60_000 : 0;
}

/**
 * `free` and `total` are bytes. Unknown or nonsensical readings are not
 * pressure: guessing would release tabs for no reason.
 *
 * @param {{free?: number, total?: number}} [memory]
 */
function underMemoryPressure({ free, total } = {}) {
  if (
    !Number.isFinite(free) ||
    !Number.isFinite(total) ||
    total <= 0 ||
    free < 0
  )
    return false;
  return free < LOW_MEMORY_BYTES || free / total < LOW_MEMORY_SHARE;
}

/**
 * Ids to release, oldest-first, at most `max`.
 *
 * A tab is a candidate when it is not the one on screen, not already asleep,
 * not loading and not making noise — a page playing audio is doing what the
 * user asked for, so its renderer stays. A pinned tab is not a candidate
 * either: it is there because the user asked to keep it, so no idle time and
 * no amount of pressure releases it. Idle time comes from `lastActiveAt`, set
 * when the tab was last activated.
 *
 * Under memory pressure the idle timeout is not consulted (only `MIN_IDLE_MS`
 * applies): the point is to make room now, not to enforce a policy.
 *
 * @param {Array<object>} tabs
 * @param {object} [options]
 * @param {number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.pressure]
 * @param {number} [options.max]
 */
function planSleep(
  tabs,
  {
    now = Date.now(),
    timeoutMs: limit = 0,
    pressure = false,
    max = MAX_PER_SWEEP,
  } = {},
) {
  const threshold = pressure ? MIN_IDLE_MS : limit;
  if (!(threshold > 0)) return [];

  return (Array.isArray(tabs) ? tabs : [])
    .filter(
      (tab) =>
        tab &&
        !tab.active &&
        !tab.asleep &&
        !tab.loading &&
        !tab.audible &&
        !tab.pinned,
    )
    .map((tab) => ({
      id: tab.id,
      idleMs: now - (Number(tab.lastActiveAt) || now),
    }))
    .filter((entry) => entry.idleMs >= threshold)
    .sort((a, b) => b.idleMs - a.idleMs)
    .slice(0, Math.max(1, Number(max) || MAX_PER_SWEEP))
    .map((entry) => entry.id);
}

module.exports = {
  LOW_MEMORY_BYTES,
  LOW_MEMORY_SHARE,
  MAX_PER_SWEEP,
  MIN_IDLE_MS,
  SLEEP_MINUTES,
  planSleep,
  timeoutMs,
  underMemoryPressure,
};
