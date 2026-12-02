/**
 * Feishu Doc Exporter - Manifest V3 Service Worker
 * Handles authenticated cross-origin media fetching and persistent settings.
 * Stateless across SW restarts (all settings persisted in chrome.storage.local).
 */

const DEFAULT_SETTINGS = {
  autoScroll: true,
  includeImages: true,
  includeFrontmatter: true,
  showFloatingButton: true
};

function detectMimeFromBytes(bytes, headerMime) {
  if (bytes && bytes.length >= 12) {
    // PNG: 89 50 4E 47
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return 'image/png';
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    // GIF: 47 49 46 38
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return 'image/gif';
    }
    // WEBP: RIFF....WEBP
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
  }

  const cleaned = String(headerMime || '').split(';')[0].trim().toLowerCase();
  if (cleaned && cleaned !== 'application/octet-stream') {
    return cleaned;
  }
  return 'image/png';
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(parts.join(''));
}

async function fetchBinaryWithFallback(url) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new Error('Invalid media URL');
  }

  let response = null;
  try {
    response = await fetch(url, { credentials: 'include' });
  } catch (_) {
    response = null;
  }

  if (!response || !response.ok) {
    response = await fetch(url, { credentials: 'omit' });
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) {
    throw new Error('Empty binary response');
  }

  const mimeType = detectMimeFromBytes(bytes, response.headers.get('content-type'));
  return {
    ok: true,
    base64: arrayBufferToBase64(buffer),
    mimeType,
    size: bytes.length
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    const missing = {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (stored[key] === undefined) {
        missing[key] = value;
      }
    }
    if (Object.keys(missing).length > 0) {
      await chrome.storage.local.set(missing);
    }
  } catch (err) {
    console.error('[Feishu Doc Exporter SW] init settings failed:', err);
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || typeof request !== 'object') return;

  if (request.type === 'GET_SETTINGS') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
        sendResponse({ ok: true, settings: { ...DEFAULT_SETTINGS, ...stored } });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (request.type === 'SAVE_SETTINGS') {
    (async () => {
      try {
        const patch = {};
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (request.settings && request.settings[key] !== undefined) {
            patch[key] = Boolean(request.settings[key]);
          }
        }
        await chrome.storage.local.set(patch);
        const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
        sendResponse({ ok: true, settings: { ...DEFAULT_SETTINGS, ...stored } });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (request.type === 'FETCH_BINARY') {
    (async () => {
      try {
        const result = await fetchBinaryWithFallback(request.url);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }
});
