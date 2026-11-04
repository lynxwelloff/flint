'use strict';

/**
 * Product identity in one place: renaming the browser is a change to this file
 * plus package.json's `name`/`productName`/`build` block and the asset names.
 */
module.exports = {
  name: 'Flint',
  /** Lowercase, filename-safe form used in partitions, logs and the app id. */
  slug: 'flint',
  tagline: 'Fast by default. Locked down by default.',
  /** Reverse-DNS id used by the packager and the update feed. */
  appId: 'io.github.lynxwelloff.flint',
  /** Privileged scheme that serves the internal pages (flint://history, …). */
  scheme: 'flint',
  /** Window / launcher icon inside assets/. */
  iconFile: 'flint.png',
  /** Session partition for the browser chrome (in-memory, never persisted). */
  chromePartition: 'flint-chrome',
  /** Prefix for the throwaway partition of each private window. */
  privatePartitionPrefix: 'flint-private-',
  blockerCacheFile: 'flint-blocker.bin',
  /** The same cache for the stricter, larger list set, kept apart on purpose. */
  blockerFullCacheFile: 'flint-blocker-full.bin',
  dataFile: 'flint-data.json',
  updateFeedEnv: 'FLINT_UPDATE_URL',
  dnsModeEnv: 'FLINT_DNS_MODE',
};
