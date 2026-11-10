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
 *     with a per-process, per-origin low-bit perturbation.
 *
 * What it does not do: it is not Brave's farbling. It does not touch audio,
 * fonts, timezone or client hints, and a determined page can detect that the
 * canvas was perturbed. It raises the cost of passive fingerprinting; it does
 * not make a page unable to identify this browser.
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
