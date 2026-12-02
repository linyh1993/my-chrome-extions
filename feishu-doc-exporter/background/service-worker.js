/**
 * Feishu Doc Exporter - Manifest V3 Service Worker
 * Handles authenticated cross-origin media fetching, silent default-path downloads,
 * export runner tab orchestration, and persistent settings.
 * Stateless across SW restarts (all settings persisted in chrome.storage.local).
 */

const DEFAULT_SETTINGS = {
  autoScroll: true,
  includeImages: true,
  includeFrontmatter: true,
  showFloatingButton: true,
  createSubfolder: true,
  downloadSubdir: 'feishu-exports',
  exportDirName: ''
};

function sanitizeDownloadPath(rawPath) {
  const parts = String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) =>
      seg
        .replace(/[\u200b-\u200d\ufeff]/g, '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
        .trim()
        .replace(/^\.+|\.+$/g, '')
        .trim()
    )
    .filter(Boolean);
  return parts.join('/') || 'feishu-exports/feishu-doc.md';
}

function detectMimeFromBytes(bytes, headerMime) {
  if (bytes && bytes.length >= 12) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return 'image/png';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return 'image/gif';
    }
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

async function downloadSilently(url, filename) {
  const cleanFilename = sanitizeDownloadPath(filename);
  const downloadId = await chrome.downloads.download({
    url,
    filename: cleanFilename,
    saveAs: false,
    conflictAction: 'overwrite'
  });
  return { ok: true, downloadId, filename: cleanFilename };
}

async function openExportRunnerTab(targetTabId) {
  const runnerUrl = chrome.runtime.getURL(`options/options.html?runTabId=${encodeURIComponent(String(targetTabId))}`);
  const tab = await chrome.tabs.create({ url: runnerUrl, active: true });
  return { ok: true, tabId: tab.id };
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
        const incoming = request.settings || {};
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (incoming[key] === undefined) continue;
          if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
            patch[key] = Boolean(incoming[key]);
          } else {
            patch[key] = String(incoming[key]);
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

  if (request.type === 'DOWNLOAD_FILE_DATA') {
    (async () => {
      try {
        const url = request.dataUrl || request.url;
        if (!url) throw new Error('Missing download data URL');
        const result = await downloadSilently(url, request.filename);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (request.type === 'OPEN_EXPORT_RUNNER') {
    (async () => {
      try {
        const tabId = request.tabId || (sender && sender.tab && sender.tab.id);
        if (!tabId) throw new Error('Missing source tabId');
        const result = await openExportRunnerTab(tabId);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }
});
