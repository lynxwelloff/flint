'use strict';

/**
 * The optional start-page weather widget.
 *
 * A place name is resolved with Open-Meteo's geocoder, then the current
 * conditions and today's range are read from its forecast endpoint. Both calls
 * are HTTPS-only, bounded and cached, and happen in the browser process; the
 * internal page never gets a network connection of its own.
 */

const CACHE_MS = 10 * 60 * 1000;
/** A failed lookup is kept briefly, so a bad place is not retried on every tab. */
const FAILURE_MS = 2 * 60 * 1000;
const MAX_BYTES = 256 * 1024;
const PLACE_LIMIT = 80;
const ALLOWED_HOSTS = new Set(['api.open-meteo.com', 'geocoding-api.open-meteo.com']);

const WEATHER_CODES = new Map([
  [0, 'Clear sky'],
  [1, 'Mainly clear'],
  [2, 'Partly cloudy'],
  [3, 'Overcast'],
  [45, 'Fog'],
  [48, 'Rime fog'],
  [51, 'Light drizzle'],
  [53, 'Drizzle'],
  [55, 'Heavy drizzle'],
  [56, 'Freezing drizzle'],
  [57, 'Heavy freezing drizzle'],
  [61, 'Light rain'],
  [63, 'Rain'],
  [65, 'Heavy rain'],
  [66, 'Freezing rain'],
  [67, 'Heavy freezing rain'],
  [71, 'Light snow'],
  [73, 'Snow'],
  [75, 'Heavy snow'],
  [77, 'Snow grains'],
  [80, 'Light showers'],
  [81, 'Showers'],
  [82, 'Heavy showers'],
  [85, 'Snow showers'],
  [86, 'Heavy snow showers'],
  [95, 'Thunderstorm'],
  [96, 'Thunderstorm with hail'],
  [99, 'Severe thunderstorm with hail'],
]);

const cache = new Map();

function weatherCondition(code) {
  return WEATHER_CODES.get(Number(code)) ?? 'Current conditions';
}

function cleanPlace(value) {
  return String(value ?? '')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PLACE_LIMIT);
}

function rounded(value, digits = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const factor = 10 ** digits;
  return Math.round(number * factor) / factor;
}

async function readBounded(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('That weather response is too large');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await Promise.resolve(reader.cancel()).catch(() => {});
      throw new Error('That weather response is too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchJson(url, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { accept: 'application/json' },
      // A widget request is not the page's request: it must not carry the
      // profile's cookies to the weather service or tell a third party which
      // start page asked for the forecast.
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!response?.ok) throw new Error('The weather service did not answer');
    const finalUrl = String(response.url || url);
    let parsed;
    try {
      parsed = new URL(finalUrl);
    } catch {
      throw new Error('The weather service returned a bad address');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      !ALLOWED_HOSTS.has(parsed.hostname)
    ) {
      throw new Error('The weather service redirected somewhere unexpected');
    }
    const text = await readBounded(response, MAX_BYTES);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('The weather service returned an unreadable response');
    }
    if (data?.error) throw new Error('The weather service refused the request');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Geocode the place, then read its current conditions and today's range. */
async function readForecast(query, fetchImpl, timeoutMs) {
  const geocode = new URL('https://geocoding-api.open-meteo.com/v1/search');
  geocode.searchParams.set('name', query);
  geocode.searchParams.set('count', '1');
  geocode.searchParams.set('language', 'en');
  geocode.searchParams.set('format', 'json');
  const locationData = await fetchJson(geocode.toString(), fetchImpl, timeoutMs);
  const location = locationData?.results?.[0];
  const latitude = Number(location?.latitude);
  const longitude = Number(location?.longitude);
  if (!location || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error('That place could not be found');
  }

  const forecast = new URL('https://api.open-meteo.com/v1/forecast');
  forecast.searchParams.set('latitude', String(latitude));
  forecast.searchParams.set('longitude', String(longitude));
  forecast.searchParams.set('current', 'temperature_2m,apparent_temperature,weather_code,wind_speed_10m,is_day');
  forecast.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min');
  forecast.searchParams.set('forecast_days', '1');
  forecast.searchParams.set('timezone', 'auto');
  const data = await fetchJson(forecast.toString(), fetchImpl, timeoutMs);
  const current = data?.current;
  const daily = data?.daily;
  const temperature = rounded(current?.temperature_2m);
  if (temperature === null) throw new Error('The weather service returned no current conditions');

  return {
    place: cleanPlace(location.name),
    country: cleanPlace(location.country),
    temperature,
    apparent: rounded(current?.apparent_temperature),
    condition: weatherCondition(current?.weather_code),
    code: Number(current?.weather_code) || 0,
    wind: rounded(current?.wind_speed_10m),
    high: rounded(daily?.temperature_2m_max?.[0]),
    low: rounded(daily?.temperature_2m_min?.[0]),
    isDay: current?.is_day !== 0,
  };
}

/**
 * Current conditions for a place, or a rejection with a message the start page
 * can show. `fresh` bypasses the cache for the widget's refresh button, and a
 * failure is remembered briefly so an unknown place does not ask again on
 * every new tab.
 */
async function fetchWeather(place, { fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = 7000, fresh = false } = {}) {
  const query = cleanPlace(place);
  if (!query) throw new Error('Set a place first');
  if (typeof fetchImpl !== 'function') throw new Error('Weather is unavailable');

  const key = query.toLowerCase();
  const hit = cache.get(key);
  if (!fresh && hit) {
    if (hit.ok && now - hit.at < CACHE_MS) return hit.value;
    if (!hit.ok && now - hit.at < FAILURE_MS) throw new Error(hit.message);
  }

  try {
    const value = await readForecast(query, fetchImpl, timeoutMs);
    cache.set(key, { at: now, ok: true, value });
    return value;
  } catch (error) {
    cache.set(key, { at: now, ok: false, message: String(error?.message ?? 'Weather is unavailable') });
    throw error;
  }
}

module.exports = {
  MAX_BYTES,
  WEATHER_CODES,
  cleanPlace,
  fetchWeather,
  weatherCondition,
};
