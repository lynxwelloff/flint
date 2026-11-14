'use strict';

/**
 * Fingerprint protection for page content.
 *
 * This preload is deliberately the only one a web page gets, and it exposes
 * nothing: no contextBridge, no IPC function on `window`. It asks the main
 * process for the current setting, then runs one self-contained function in the
 * page's main world before the page's own scripts execute. The function has no
 * closure over this file, so a page cannot reach the preload's scope through it.
 *
 * What it changes:
 *   - hardware facts that are cheap entropy: CPU count, device memory, plugins;
 *   - the WebGL vendor/renderer strings, which otherwise name the GPU;
 *   - canvas readback (`getImageData`, `toDataURL`, `toBlob`, OffscreenCanvas),
 *     with a per-process, per-origin low-bit perturbation;
 *   - offline audio rendering, the path a page hashes to recognise a machine,
 *     by a per-origin sub-audible offset (live playback is not readable and is
 *     left alone);
 *   - text metrics, which are how installed fonts are enumerated, by a
 *     sub-pixel, per-origin offset in `measureText`;
 *   - `navigator.userAgentData`, which otherwise reports the exact build and
 *     CPU, by a generic profile that keeps the platform the user agent names.
 *
 * What it does not do: it is not Brave's farbling. The `Sec-CH-UA*` request
 * headers are still sent by the network stack, timezone and the CSS font list
 * are untouched, and a determined page can detect the perturbation itself. It
 * raises the cost of passive fingerprinting; it does not make a page unable to
 * identify this browser. `SECURITY.md` records the boundary.
 */

const { ipcRenderer, webFrame } = require('electron');

const CHANNEL = 'flint:fingerprint-config';

function readConfig() {
  try {
    const value = ipcRenderer.sendSync(CHANNEL);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/**
 * Runs in the page's main world. Keep it self-contained: only its argument is
 * in scope when it is stringified.
 */
function fingerprintShield(config) {
  const scope = /** @type {any} */ (window);
  if (scope.__flintFingerprintShield) return;
  try {
    scope.__flintFingerprintShield = true;
  } catch {
    return;
  }

  const salt = String((config && config.salt) || '');
  const origin = String(window.location?.origin || window.location?.href || '');
  let baseSeed = 2166136261;
  const text = `${salt}|${origin}`;
  for (let index = 0; index < text.length; index += 1) {
    baseSeed ^= text.charCodeAt(index);
    baseSeed = Math.imul(baseSeed, 16777619);
  }
  baseSeed >>>= 0;

  /** Deterministic per canvas size, so two reads of one canvas agree. */
  const farble = (data, width, height) => {
    let state =
      (baseSeed ^ Math.imul(width | 0, 73856093) ^ Math.imul(height | 0, 19349663)) >>> 0 || 1;
    const next = () => {
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state;
    };

    // Roughly one pixel in fifty gets one channel's low bit flipped: invisible
    // on screen, enough to break a hash built from the exact pixels.
    let index = (next() % 50) * 4;
    while (index < data.length) {
      data[index + (next() % 3)] ^= 1;
      index += 4 * (25 + (next() % 50));
    }
  };

  /** FNV-1a over text: the per-origin key for a measurement, never a secret. */
  const hashText = (value) => {
    const input = String(value);
    let state = (baseSeed ^ 0x9e3779b9) >>> 0;
    for (let index = 0; index < input.length; index += 1) {
      state ^= input.charCodeAt(index);
      state = Math.imul(state, 16777619);
    }
    return state >>> 0;
  };

  /** xorshift: a few stable bytes from a seed, without Math.random. */
  const spread = (seed) => {
    let state = seed >>> 0 || 1;
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };

  const define = (holder, name, value) => {
    try {
      Object.defineProperty(holder, name, { configurable: true, get: () => value });
    } catch {
      /* an engine that forbids the override is left as it was */
    }
  };

  if (window.Navigator) {
    define(Navigator.prototype, 'hardwareConcurrency', 4);
    define(Navigator.prototype, 'deviceMemory', 8);
    define(Navigator.prototype, 'webdriver', false);
  }

  const emptyPlugins = Object.freeze({
    length: 0,
    item: () => null,
    namedItem: () => null,
    refresh: () => {},
    [Symbol.iterator]: function* empty() {},
  });
  try {
    Object.defineProperty(Navigator.prototype, 'plugins', {
      configurable: true,
      get: () => emptyPlugins,
    });
    Object.defineProperty(Navigator.prototype, 'mimeTypes', {
      configurable: true,
      get: () => emptyPlugins,
    });
  } catch {
    /* leave the native lists in place */
  }

  // WebGL names the GPU; a software-renderer string is a common, coherent answer.
  const spoofWebGl = (proto) => {
    if (!proto || typeof proto.getParameter !== 'function') return;
    const original = proto.getParameter;
    proto.getParameter = function getParameter(parameter) {
      if (parameter === 0x9245) return 'Google Inc.';
      if (parameter === 0x9246) {
        return 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)';
      }
      return original.apply(this, arguments);
    };
  };
  spoofWebGl(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
  spoofWebGl(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);

  // An offline render is the audio fingerprint: a page renders a tone and hashes
  // the samples. Moving every 1024th sample by a relative 1e-7 changes that hash
  // and is far below what any playback path can represent, and the offset is
  // keyed by origin and buffer shape so one page gets one stable answer.
  const perturbAudio = (buffer) => {
    if (!buffer || typeof buffer.getChannelData !== 'function') return;
    const seed = (baseSeed ^ (buffer.sampleRate | 0) ^ (buffer.length | 0)) >>> 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      const data = buffer.getChannelData(channel);
      let state = spread(seed ^ Math.imul(channel + 1, 2654435761));
      for (let index = state % 1024; index < data.length; index += 1024) {
        state = spread(state);
        const sample = data[index];
        if (Number.isFinite(sample)) data[index] = sample + (state % 2 === 0 ? 1e-7 : -1e-7);
      }
    }
  };

  // Old WebKit shipped the prefix; both prototypes take the same wrapper.
  const prefixed = /** @type {any} */ (window).webkitOfflineAudioContext;
  const offlineProto =
    (window.OfflineAudioContext && OfflineAudioContext.prototype) ||
    (prefixed && prefixed.prototype);
  if (offlineProto && typeof offlineProto.startRendering === 'function') {
    const originalStartRendering = offlineProto.startRendering;
    offlineProto.startRendering = function startRendering() {
      const rendering = originalStartRendering.apply(this, arguments);
      if (!rendering || typeof rendering.then !== 'function') return rendering;
      return rendering.then((buffer) => {
        try {
          perturbAudio(buffer);
        } catch {
          /* a buffer that cannot be read back is left as rendered */
        }
        return buffer;
      });
    };
  }

  // Font enumeration measures the same words in many families and compares
  // widths. A sub-pixel offset keyed by the origin and the string keeps a site's
  // own layout working while a hash of those widths stops matching another
  // machine.
  const measureProto =
    window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  const originalMeasureText = measureProto && measureProto.measureText;
  if (originalMeasureText) {
    measureProto.measureText = function measureText(...args) {
      const metrics = originalMeasureText.apply(this, args);
      try {
        // -0.01 .. +0.01 px, an integer hash so two calls with the same string
        // agree, and well below one device pixel.
        const shift = (hashText(args[0] ?? '') % 2001) / 100000 - 0.01;
        return new Proxy(metrics, {
          get(target, property) {
            const value = Reflect.get(target, property);
            return property === 'width' && typeof value === 'number' ? value + shift : value;
          },
        });
      } catch {
        return metrics;
      }
    };
  }

  // Client hints name the exact build, CPU and OS version. The answer keeps the
  // platform (the user agent string already says it) and drops the version and
  // architecture. Requests still carry Chromium's own `Sec-CH-UA*` headers; see
  // the comment at the top of this file.
  if (window.Navigator) {
    const agent = String((window.navigator && navigator.userAgent) || '');
    const major = (agent.match(/Chrom(?:e|ium)\/(\d+)/) || [])[1] || '100';
    const platform = /Windows/.test(agent)
      ? 'Windows'
      : /Macintosh|Mac OS X/.test(agent)
        ? 'macOS'
        : /CrOS/.test(agent)
          ? 'Chrome OS'
          : 'Linux';
    const brands = Object.freeze([
      Object.freeze({ brand: 'Chromium', version: major }),
      Object.freeze({ brand: 'Google Chrome', version: major }),
      Object.freeze({ brand: 'Not?A_Brand', version: '8' }),
    ]);
    const highEntropyValues = (hints) => {
      const known = {
        architecture: 'x86',
        bitness: '64',
        brands,
        fullVersionList: brands.map(({ brand, version }) => ({
          brand,
          version: `${version}.0.0.0`,
        })),
        mobile: false,
        model: '',
        platform,
        platformVersion: '',
        uaFullVersion: `${major}.0.0.0`,
        wow64: false,
      };
      const wanted = Array.isArray(hints) ? hints : [];
      const answer = { brands, mobile: false, platform };
      for (const hint of wanted) {
        if (Object.prototype.hasOwnProperty.call(known, hint)) answer[hint] = known[hint];
      }
      return Promise.resolve(answer);
    };
    try {
      if ('userAgentData' in Navigator.prototype) {
        Object.defineProperty(Navigator.prototype, 'userAgentData', {
          configurable: true,
          get: () => ({
            brands,
            mobile: false,
            platform,
            getHighEntropyValues: highEntropyValues,
            toJSON: () => ({ brands, mobile: false, platform }),
          }),
        });
      }
    } catch {
      /* an engine without the API, or one that forbids the override, is left */
    }
  }

  const contextProto =
    window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  const originalGetImageData = contextProto && contextProto.getImageData;
  if (originalGetImageData) {
    contextProto.getImageData = function getImageData(...args) {
      const image = originalGetImageData.apply(this, args);
      if (image && image.data) farble(image.data, image.width, image.height);
      return image;
    };
  }

  const copyOf = (canvas) => {
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext('2d');
    if (!context) return null;
    context.drawImage(canvas, 0, 0);
    const image = originalGetImageData.call(context, 0, 0, copy.width, copy.height);
    farble(image.data, image.width, image.height);
    context.putImageData(image, 0, 0);
    return copy;
  };

  const canvasProto = window.HTMLCanvasElement && HTMLCanvasElement.prototype;
  if (canvasProto && originalGetImageData) {
    const originalToDataUrl = canvasProto.toDataURL;
    if (originalToDataUrl) {
      canvasProto.toDataURL = function toDataURL(...args) {
        try {
          const copy = copyOf(this);
          return copy ? originalToDataUrl.apply(copy, args) : originalToDataUrl.apply(this, args);
        } catch {
          return originalToDataUrl.apply(this, args);
        }
      };
    }

    const originalToBlob = canvasProto.toBlob;
    if (originalToBlob) {
      canvasProto.toBlob = function toBlob(callback, ...args) {
        try {
          const copy = copyOf(this);
          return copy
            ? originalToBlob.call(copy, callback, ...args)
            : originalToBlob.call(this, callback, ...args);
        } catch {
          return originalToBlob.call(this, callback, ...args);
        }
      };
    }
  }

  // OffscreenCanvas is a second, separate readback path.
  const offscreenProto = window.OffscreenCanvas && OffscreenCanvas.prototype;
  if (offscreenProto && offscreenProto.convertToBlob) {
    const originalConvert = offscreenProto.convertToBlob;
    offscreenProto.convertToBlob = function convertToBlob(...args) {
      try {
        const copy = new OffscreenCanvas(this.width, this.height);
        const context = copy.getContext('2d');
        if (!context) return originalConvert.apply(this, args);
        context.drawImage(this, 0, 0);
        const image = context.getImageData(0, 0, copy.width, copy.height);
        farble(image.data, image.width, image.height);
        context.putImageData(image, 0, 0);
        return originalConvert.apply(copy, args);
      } catch {
        return originalConvert.apply(this, args);
      }
    };
  }
}

const config = readConfig();
if (config.enabled) {
  const payload = JSON.stringify({ salt: String(config.salt || '') });
  webFrame
    .executeJavaScript(`(${fingerprintShield.toString()})(${payload})`)
    .catch(() => {});
}
