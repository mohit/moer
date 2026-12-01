'use strict';

// Test helper. Counts calls to the real sharp constructor in the production
// server process. It does not replace image decoding; the original sharp
// still runs. SHARP_CALL_LOG is the file those calls are appended to.
const fs = require('fs');
const Module = require('module');

const logFile = process.env.SHARP_CALL_LOG;
const originalRequire = Module.prototype.require;

Module.prototype.require = function (id) {
  const loaded = originalRequire.apply(this, arguments);
  if (!logFile || loaded == null || loaded.__sharpCallCounted) {
    return loaded;
  }
  const looksLikeSharp =
    id === 'sharp' ||
    (typeof id === 'string' &&
      (id.endsWith('/sharp') || id.endsWith('\\sharp')));
  if (!looksLikeSharp || typeof loaded !== 'function') {
    return loaded;
  }

  function countedSharp() {
    const input = arguments[0];
    const bytes =
      input && typeof input.length === 'number' ? input.length : 0;
    fs.appendFileSync(logFile, String(bytes) + '\n');
    return loaded.apply(this, arguments);
  }

  Object.assign(countedSharp, loaded);
  Object.setPrototypeOf(countedSharp, Object.getPrototypeOf(loaded));
  countedSharp.__sharpCallCounted = true;
  return countedSharp;
};
