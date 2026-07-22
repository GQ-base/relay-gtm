/*!
 * Relay companion script
 *
 * Runs in the page (outside the GTM sandbox) and provides the three
 * capabilities a sandboxed web template cannot perform on its own:
 *
 *   relaySendData  POST transport (fetch keepalive / XHR) with support for the
 *                  streamed command protocol and dataLayer feedback.
 *   relayGetData   snapshot of the GTM data model plus screen / viewport size.
 *   relayHash256   SHA-256 (hex or base64) so PII can be hashed before it
 *                  leaves the browser.
 *
 * The Relay Client serves this file first-party (default path /relay.js); it
 * can also be hosted on any static origin. No third-party dependencies.
 *
 * This is the readable source. The Relay Client embeds a copy of it as a
 * string, so keep the two in sync when editing.
 */
(function () {
  'use strict';

  var root = window;

  function isArray(value) {
    return Object.prototype.toString.call(value) === '[object Array]';
  }

  function isString(value) {
    return typeof value === 'string';
  }

  function logError(err) {
    if (root.console && root.console.error) root.console.error('Relay:', err);
  }

  /* --------------------------------------------------------------------- *
   * Transport
   * --------------------------------------------------------------------- */

  function relayParseResponse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return { body: text };
    }
  }

  function relaySendData(payload, serverDomain, requestPath, dataLayerEventName, dataLayerVariableName, waitForCookies, useFetch) {
    dataLayerEventName = dataLayerEventName || false;
    dataLayerVariableName = dataLayerVariableName || false;
    waitForCookies = waitForCookies || false;

    var xhr = null;
    var body = JSON.stringify(payload);
    var replacements = { transport_url: serverDomain };
    var feedback = {};
    var pendingCookiePixels = 0;
    var streamCursor = 0;

    var trimmedDomain = serverDomain.charAt(serverDomain.length - 1) === '/'
      ? serverDomain.slice(0, -1)
      : serverDomain;
    var cookieEndpoint = trimmedDomain + '/_set_cookie';

    function fillTemplate(text, values) {
      return text.replace(/\$\{([^}]+)\}/g, function (match, key) {
        return values[key] || match;
      });
    }

    function pushFeedback() {
      root[dataLayerVariableName] = root[dataLayerVariableName] || [];
      feedback.event = dataLayerEventName;
      root[dataLayerVariableName].push(feedback);
    }

    function firePixel(url) {
      var img = new Image(1, 1);
      if (url.indexOf(cookieEndpoint) === 0) {
        pendingCookiePixels++;
        img.onload = img.onerror = function () {
          img.onload = img.onerror = null;
          pendingCookiePixels--;
          if ((!xhr || xhr.readyState === 4) && dataLayerEventName && dataLayerVariableName && waitForCookies && pendingCookiePixels === 0) {
            pushFeedback();
          }
        };
      }
      img.src = url;
    }

    function fireBeacon(url) {
      var sent;
      try {
        sent = navigator.sendBeacon && navigator.sendBeacon(url);
      } catch (e) {
        sent = false;
      }
      if (!sent) firePixel(url);
    }

    // A single command from the streamed response: fire pixels/beacons the
    // server asked for and fold any response body into the dataLayer feedback.
    function applyCommand(command) {
      if (!command) return;

      var pixels = command.send_pixel || [];
      var beacons = command.send_beacon || [];
      var i;

      if (isArray(pixels)) for (i = 0; i < pixels.length; i++) firePixel(pixels[i]);
      if (isArray(beacons)) for (i = 0; i < beacons.length; i++) fireBeacon(beacons[i]);

      if (typeof command.response === 'object') {
        var parsed = relayParseResponse(command.response.body || {});
        for (var key in parsed) {
          if (parsed.hasOwnProperty(key)) feedback[key] = parsed[key];
        }
        feedback.status = command.response.status_code || 0;
      }
    }

    function isStream(text) {
      return !!text && text.indexOf('event: message\ndata: ') === 0;
    }

    // Parse complete "\n\n"-delimited events. streamCursor guarantees each
    // event is applied exactly once across incremental progress callbacks.
    function drainStream(text, isFinal) {
      var parts = fillTemplate(text, replacements).split('\n\n');
      var limit = isFinal ? parts.length : parts.length - 1;
      for (; streamCursor < limit; streamCursor++) {
        var chunk = parts[streamCursor];
        if (!chunk || chunk.indexOf('event: message') !== 0) continue;
        try {
          applyCommand(JSON.parse(chunk.substring(chunk.indexOf('data: ') + 6)));
        } catch (e) {
          logError(e);
        }
      }
    }

    if (useFetch) {
      fetch(serverDomain + requestPath, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        credentials: 'include',
        keepalive: true,
        body: body
      }).then(function (response) {
        response.text().then(function (text) {
          var streamed = isStream(text);
          if (streamed) drainStream(text, true);
          if (dataLayerEventName && dataLayerVariableName) {
            if (!streamed) {
              feedback = relayParseResponse(fillTemplate(text, replacements));
              feedback.status = response.status;
              pushFeedback();
            } else if (!waitForCookies || pendingCookiePixels === 0) {
              pushFeedback();
            }
          }
        });
      }).catch(logError);
      return;
    }

    xhr = new XMLHttpRequest();
    xhr.open('POST', serverDomain + requestPath);
    xhr.setRequestHeader('Content-type', 'text/plain');
    xhr.withCredentials = true;
    xhr.onprogress = function () {
      if (xhr.status === 200 && isStream(xhr.responseText)) {
        drainStream(xhr.responseText, false);
      }
    };
    xhr.onload = function () {
      if (String(xhr.status).charAt(0) !== '2') logError(xhr.status + ' ' + xhr.statusText);
      if (!dataLayerEventName || !dataLayerVariableName) return;
      if (!isStream(xhr.responseText)) {
        feedback = relayParseResponse(xhr.responseText);
        feedback.status = xhr.status;
        pushFeedback();
      } else {
        drainStream(xhr.responseText, true);
        if (!waitForCookies || pendingCookiePixels === 0) pushFeedback();
      }
    };
    xhr.send(body);
  }

  /* --------------------------------------------------------------------- *
   * Data model reader
   * --------------------------------------------------------------------- */

  function typeOf(value) {
    if (value == null) return String(value);
    var match = /\[object (Boolean|Number|String|Function|Array|Date|RegExp)\]/.exec(Object.prototype.toString.call(Object(value)));
    return match ? match[1].toLowerCase() : 'object';
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(Object(obj), key);
  }

  function isArguments(value) {
    return !!value && (Object.prototype.toString.call(value) === '[object Arguments]' || hasOwn(value, 'callee'));
  }

  function isPlainObject(value) {
    if (!value || typeOf(value) !== 'object' || value.nodeType || (value.window && value === value.window) || isArguments(value)) {
      return false;
    }
    try {
      if (value.constructor && !hasOwn(value, 'constructor') && !hasOwn(value.constructor.prototype, 'isPrototypeOf')) {
        return false;
      }
    } catch (e) {
      return false;
    }
    var key;
    for (key in value) { /* walk to the last enumerable key */ }
    return key === undefined || hasOwn(value, key);
  }

  function isEmptyObject(obj) {
    if (typeof obj !== 'object') return false;
    for (var key in obj) {
      if (hasOwn(obj, key)) return false;
    }
    return true;
  }

  function mergeDeep(source, target) {
    var out = target || (typeOf(source) === 'array' ? [] : {});
    for (var key in source) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!hasOwn(source, key)) continue;
      var value = source[key];
      if (typeOf(value) === 'array') {
        if (typeOf(out[key]) !== 'array') out[key] = [];
        out[key] = mergeDeep(value, out[key]);
      } else if (isPlainObject(value)) {
        if (!isPlainObject(out[key])) out[key] = {};
        out[key] = mergeDeep(value, out[key]);
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  function cloneValue(value) {
    if (typeOf(value) === 'array' || isPlainObject(value)) return mergeDeep(value, null);
    return value;
  }

  function dotToNested(path, value) {
    var result = {};
    var node = result;
    var keys = path.split('.');
    for (var i = 0; i < keys.length - 1; i++) {
      node = node[keys[i]] = {};
    }
    node[keys[keys.length - 1]] = value;
    return result;
  }

  // Rebuild the data model from the raw dataLayer array up to (and including)
  // the entry that triggered the tag. Understands gtag() js/set/event commands,
  // dot-notation keys and the _clear directive.
  function relayGetOwnDataModel(entries) {
    try {
      if (!isArray(entries)) return;
      var model = {};
      for (var i = 0; i < entries.length; i++) {
        delete model.eventModel;
        var item = entries[i];
        var isGtagCommand = false;

        if (isArguments(item)) {
          var command = item[0];
          var processed = null;
          if (command === 'js' && item.length >= 2 && item[1].getTime) {
            processed = { event: 'gtm.js', 'gtm.start': item[1].getTime() };
          } else if (command === 'set') {
            if (item.length === 2 && isPlainObject(item[1])) {
              processed = cloneValue(item[1]);
            } else if (item.length === 3 && isString(item[1])) {
              processed = {};
              var value = item[2];
              processed[item[1]] = (isPlainObject(value) || typeOf(value) === 'array') ? cloneValue(value) : value;
            }
          } else if (command === 'event' && item.length >= 2 && isString(item[1])) {
            var params = (item.length > 2 && isPlainObject(item[2])) ? cloneValue(item[2]) : {};
            processed = { event: item[1], eventModel: params };
          }
          if (processed) {
            if (item['gtm.uniqueEventId']) processed['gtm.uniqueEventId'] = item['gtm.uniqueEventId'];
            isGtagCommand = true;
            item = processed;
          }
        }

        if (item && typeof item === 'object' && typeof item.getUntrustedMessageValue === 'function' && typeof item.value === 'object') {
          item = item.value;
        }
        if (!isPlainObject(item)) continue;

        var shouldClear = isGtagCommand || !!item._clear;
        for (var key in item) {
          if (!hasOwn(item, key) || key === '_clear') continue;
          if (shouldClear) mergeDeep(dotToNested(key, undefined), model);
          mergeDeep(dotToNested(key, item[key]), model);
        }
      }
      return model;
    } catch (e) {
      /* fall back to the merged data model below */
    }
  }

  function relayGetData(containerId, eventId, useOwnDataModel, useOnlyCurrentEvent) {
    var gtmDataLayer = root.google_tag_manager[containerId].dataLayer;
    var ownDataModel;
    var currentEvent;

    if (typeof eventId !== 'undefined' && (useOwnDataModel || useOnlyCurrentEvent)) {
      try {
        var rawDataLayer = root[gtmDataLayer.name];
        for (var i = rawDataLayer.length - 1; i >= 0; i--) {
          var entry = rawDataLayer[i];
          if (!entry || typeof entry !== 'object') continue;
          if (!entry.hasOwnProperty('gtm.uniqueEventId') && typeof entry.getUntrustedMessageValue === 'function' && typeof entry.value === 'object') {
            entry = entry.value;
          }
          if (eventId === entry['gtm.uniqueEventId']) {
            if (useOwnDataModel) {
              ownDataModel = relayGetOwnDataModel(rawDataLayer.slice(0, i + 1));
              if (typeof ownDataModel !== 'object' || isEmptyObject(ownDataModel)) ownDataModel = null;
            } else if (useOnlyCurrentEvent) {
              currentEvent = entry;
            }
            break;
          }
        }
      } catch (e) {
        /* fall back to the merged data model below */
      }
    }

    root.relayData = {
      document: { characterSet: root.document.characterSet },
      innerWidth: root.innerWidth,
      innerHeight: root.innerHeight,
      screen: { width: root.screen.width, height: root.screen.height },
      dataModel: ownDataModel || currentEvent || gtmDataLayer.get({ split: function () { return []; } })
    };
    return root.relayData;
  }

  /* --------------------------------------------------------------------- *
   * SHA-256 (hex / base64)
   * Verified against RFC 6234 / hashlib vectors, incl. multi-byte UTF-8
   * and astral (surrogate-pair) input.
   * --------------------------------------------------------------------- */

  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function utf8Bytes(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code < 0xd800 || code >= 0xe000) {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        i++;
        code = 0x10000 + (((code & 0x3ff) << 10) | (str.charCodeAt(i) & 0x3ff));
        bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return bytes;
  }

  function sha256Bytes(bytes) {
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var bitLen = bytes.length * 8;

    bytes = bytes.slice();
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    bytes.push(0, 0, 0, 0, (bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);

    var w = new Array(64);
    var offset, t, a, b, c, d, e, f, g, h, s0, s1, ch, maj, t1, t2;

    for (offset = 0; offset < bytes.length; offset += 64) {
      for (t = 0; t < 16; t++) {
        w[t] = (bytes[offset + t * 4] << 24) | (bytes[offset + t * 4 + 1] << 16) | (bytes[offset + t * 4 + 2] << 8) | bytes[offset + t * 4 + 3];
      }
      for (t = 16; t < 64; t++) {
        s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }

      a = H[0]; b = H[1]; c = H[2]; d = H[3]; e = H[4]; f = H[5]; g = H[6]; h = H[7];

      for (t = 0; t < 64; t++) {
        s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        ch = (e & f) ^ (~e & g);
        t1 = (h + s1 + ch + SHA256_K[t] + w[t]) | 0;
        s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        maj = (a & b) ^ (a & c) ^ (b & c);
        t2 = (s0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }

      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
      H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }

    var out = [];
    for (t = 0; t < 8; t++) {
      out.push((H[t] >>> 24) & 0xff, (H[t] >>> 16) & 0xff, (H[t] >>> 8) & 0xff, H[t] & 0xff);
    }
    return out;
  }

  function toHex(bytes) {
    var hex = '';
    for (var i = 0; i < bytes.length; i++) {
      hex += (bytes[i] >>> 4).toString(16) + (bytes[i] & 0xf).toString(16);
    }
    return hex;
  }

  function toBase64(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  function relayHash256(input, outputType) {
    var digest = sha256Bytes(utf8Bytes(String(input)));
    return outputType === 'B64' ? toBase64(digest) : toHex(digest);
  }

  /* --------------------------------------------------------------------- *
   * Public surface
   * --------------------------------------------------------------------- */

  root.relaySendData = relaySendData;
  root.relayGetData = relayGetData;
  root.relayHash256 = relayHash256;
})();
