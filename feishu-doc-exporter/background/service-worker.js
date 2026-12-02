/**
 * Feishu Doc Exporter - Manifest V3 Service Worker (v1.2.0)
 * 1. Authenticated cross-origin media fetcher & silent downloads
 * 2. Autonomous local-Agent relay worker polling omni-relay-server (/api/v1/feishu/jobs/claim)
 * 3. Direct-to-disk save bridge (/api/v1/feishu/save)
 *
 * Stateless across SW restarts: settings live in chrome.storage.local,
 * concurrency lock lives in chrome.storage.session.
 */

importScripts('../shared/markdown-converter.js');

const Converter = globalThis.FeishuMarkdownConverter;
const ALARM_NAME = 'feishu-relay-poll';
const LOCK_STALE_MS = 240000; // 4 minutes

const DEFAULT_SETTINGS = {
  autoScroll: true,
  includeImages: true,
  includeFrontmatter: true,
  showFloatingButton: true,
  createSubfolder: true,
  downloadSubdir: 'feishu-exports',
  exportDirName: '',
  relayEnabled: true,
  relayBaseUrl: 'http://127.0.0.1:9090',
  relayOutputDir: 'D:\\feishu-doc\\exports'
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeBaseUrl(raw) {
  const cleaned = String(raw || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(cleaned) ? cleaned : DEFAULT_SETTINGS.relayBaseUrl;
}

function normalizeUrlForMatch(raw) {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch (_) {
    return String(raw || '').trim();
  }
}

function isLoginRedirectUrl(rawUrl) {
  return /accounts\.(feishu\.cn|larkoffice\.com|larksuite\.com)|\/accounts\/page\/login/i.test(String(rawUrl || ''));
}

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
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return 'image/webp';
  }
  const cleaned = String(headerMime || '').split(';')[0].trim().toLowerCase();
  if (cleaned && cleaned !== 'application/octet-stream') return cleaned;
  return 'image/png';
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode.apply(null, slice));
  }
  return btoa(parts.join(''));
}

function parseDataUrl(dataUrl) {
  const match = String(dataUrl || '').match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/);
  if (!match) return null;
  const mimeType = match[1] || 'image/png';
  if (match[2]) {
    return { base64: match[3] || '', mimeType };
  }
  const bytes = new TextEncoder().encode(decodeURIComponent(match[3] || ''));
  return { base64: bytesToBase64(bytes), mimeType };
}

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function saveSettingsPatch(incoming) {
  const patch = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!incoming || incoming[key] === undefined) continue;
    if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
      patch[key] = Boolean(incoming[key]);
    } else {
      patch[key] = String(incoming[key]);
    }
  }
  await chrome.storage.local.set(patch);
  const merged = await getSettings();
  await ensureRelayAlarm(merged.relayEnabled);
  return merged;
}

async function ensureRelayAlarm(enabled) {
  if (!chrome.alarms) return;
  if (enabled) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.1 });
  } else {
    await chrome.alarms.clear(ALARM_NAME);
  }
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
    base64: bytesToBase64(bytes),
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

// ---- Relay HTTP Helpers ----

async function relayJson(baseUrl, path, method, body, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const opts = {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal
    };
    if (body !== undefined) {
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}${path}`, opts);
    let json = null;
    try {
      json = await res.json();
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      const detail = (json && (json.detail || json.message)) || `HTTP ${res.status}`;
      throw new Error(String(detail));
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureTabScriptsInjected(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type: 'INSPECT_DOC' });
  } catch (_) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/page-bridge.js'],
      world: 'MAIN'
    });
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content/floating-ui.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['shared/zip-builder.js', 'shared/markdown-converter.js', 'content/content.js']
    });
    return await chrome.tabs.sendMessage(tabId, { type: 'INSPECT_DOC' });
  }
}

async function findOrOpenFeishuTab(targetUrl) {
  const targetNorm = normalizeUrlForMatch(targetUrl);
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id && tab.url && normalizeUrlForMatch(tab.url) === targetNorm) {
      return { tabId: tab.id, created: false };
    }
  }
  const createdTab = await chrome.tabs.create({ url: targetUrl, active: false });
  return { tabId: createdTab.id, created: true };
}

async function waitForFeishuDocReady(tabId, timeoutMs = 35000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab && isLoginRedirectUrl(tab.url)) {
      throw new Error('飞书页面跳转到登录页，请先在 Chrome 中登录飞书账号后再重试');
    }
    if (tab && tab.status === 'complete') {
      try {
        const res = await ensureTabScriptsInjected(tabId);
        if (res && res.ok && res.info && res.info.supported) {
          return res.info;
        }
      } catch (_) {
        // page still hydrating
      }
    }
    await sleep(800);
  }
  throw new Error('等待飞书文档渲染超时（请确认页面可正常打开且已登录）');
}

async function reportJobProgress(baseUrl, jobId, percent, detail) {
  try {
    await relayJson(
      baseUrl,
      `/api/v1/feishu/jobs/${encodeURIComponent(jobId)}/progress`,
      'POST',
      { percent, detail },
      5000
    );
  } catch (_) {
    // non-fatal
  }
}

async function executeRelayJob(baseUrl, job) {
  let tabId = null;
  let createdTab = false;

  try {
    await reportJobProgress(baseUrl, job.job_id, 10, '正在打开或定位飞书文档标签页...');
    const tabInfo = await findOrOpenFeishuTab(job.url);
    tabId = tabInfo.tabId;
    createdTab = tabInfo.created;

    await waitForFeishuDocReady(tabId, 35000);
    await reportJobProgress(baseUrl, job.job_id, 22, '正在自动滚动并提取文档块树...');

    const extractRes = await chrome.tabs.sendMessage(tabId, {
      type: 'EXTRACT_DOC',
      options: { autoScroll: job.auto_scroll !== false }
    });
    if (!extractRes || !extractRes.ok || !extractRes.doc) {
      throw new Error((extractRes && extractRes.error) || '提取飞书文档失败');
    }

    const doc = extractRes.doc;
    const includeImages = job.include_images !== false;
    const includeFrontmatter = job.include_frontmatter !== false;

    const initial = Converter.convertDocToMarkdown(doc, {
      includeFrontmatter,
      embedMode: includeImages ? 'assets' : 'url'
    });

    const assets = [];
    const assetMap = new Map();
    let downloaded = 0;
    let failed = 0;

    if (includeImages && initial.media.length > 0) {
      const total = initial.media.length;
      for (let i = 0; i < total; i++) {
        const item = initial.media[i];
        const pct = 30 + Math.round(((i + 1) / total) * 55);
        if (i === 0 || i === total - 1 || (i + 1) % 5 === 0) {
          await reportJobProgress(baseUrl, job.job_id, pct, `正在下载图片/画板 (${i + 1}/${total})...`);
        }

        let mediaData = null;
        if (item.dataUrl) {
          mediaData = parseDataUrl(item.dataUrl);
        }

        if (!mediaData) {
          const candidates = [item.originSrc, item.src].filter(Boolean);
          for (const url of candidates) {
            try {
              const bin = await fetchBinaryWithFallback(url);
              if (bin && bin.ok && bin.base64) {
                mediaData = { base64: bin.base64, mimeType: bin.mimeType };
                break;
              }
            } catch (_) {
              // fallback to page fetch
            }

            try {
              const pageRes = await chrome.tabs.sendMessage(tabId, { type: 'FETCH_PAGE_MEDIA', url });
              if (pageRes && pageRes.ok && pageRes.dataUrl) {
                mediaData = parseDataUrl(pageRes.dataUrl);
                if (mediaData) break;
              }
            } catch (_) {
              // continue
            }
          }
        }

        if (mediaData && mediaData.base64) {
          downloaded += 1;
          const ext = Converter.inferExtension(mediaData.mimeType || item.mimeType, item.name, item.originSrc || item.src);
          const prefix = item.kind === 'whiteboard' ? 'board' : 'img';
          const assetPath = `assets/${prefix}-${String(item.index).padStart(3, '0')}.${ext}`;
          assets.push({
            path: assetPath,
            base64: mediaData.base64,
            mime_type: mediaData.mimeType || 'image/png'
          });
          assetMap.set(item.key, assetPath);
        } else {
          failed += 1;
        }
      }
    }

    const finalResult = Converter.convertDocToMarkdown(doc, {
      includeFrontmatter,
      assetMap,
      embedMode: includeImages ? 'assets' : 'url'
    });

    await reportJobProgress(baseUrl, job.job_id, 92, '正在回传 Markdown 与图片至本地中继落盘...');
    await relayJson(
      baseUrl,
      `/api/v1/feishu/jobs/${encodeURIComponent(job.job_id)}/complete`,
      'POST',
      {
        title: finalResult.title,
        source_url: doc.url || job.url,
        markdown: finalResult.markdown,
        output_dir: job.output_dir,
        create_subfolder: job.create_subfolder !== false,
        assets,
        stats: finalResult.stats,
        images_total: initial.media.length,
        images_downloaded: downloaded,
        images_failed: failed,
        engine: doc.engine || 'pagemain'
      },
      60000
    );
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    try {
      await relayJson(
        baseUrl,
        `/api/v1/feishu/jobs/${encodeURIComponent(job.job_id)}/fail`,
        'POST',
        { error: msg },
        10000
      );
    } catch (_) {
      // ignore fail reporting error if relay server went down
    }
  } finally {
    if (createdTab && job.close_tab_after && tabId !== null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        // tab already closed
      }
    }
  }
}

async function pollRelayQueueOnce() {
  const settings = await getSettings();
  if (!settings.relayEnabled) return { ok: true, skipped: 'disabled' };

  const baseUrl = normalizeBaseUrl(settings.relayBaseUrl);
  const { relayBusyAt = 0 } = await chrome.storage.session.get('relayBusyAt');
  if (relayBusyAt && Date.now() - relayBusyAt < LOCK_STALE_MS) {
    return { ok: true, skipped: 'busy' };
  }

  await chrome.storage.session.set({ relayBusyAt: Date.now() });
  let processed = 0;

  try {
    // Drain up to 5 queued jobs sequentially without waiting for the next alarm tick
    for (let round = 0; round < 5; round++) {
      let claimRes = null;
      try {
        claimRes = await relayJson(
          baseUrl,
          '/api/v1/feishu/jobs/claim',
          'POST',
          { worker_id: `feishu-ext-${chrome.runtime.id.slice(0, 8)}` },
          4000
        );
      } catch (_) {
        // Relay server offline — stay completely silent
        break;
      }

      const job = claimRes && claimRes.data && claimRes.data.job;
      if (!job) break;

      await chrome.storage.session.set({ relayBusyAt: Date.now() });
      await executeRelayJob(baseUrl, job);
      processed += 1;
    }
    return { ok: true, processed };
  } finally {
    await chrome.storage.session.remove('relayBusyAt');
  }
}

// ---- Top-Level Lifecycle Listeners ----

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    const missing = {};
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (stored[key] === undefined) missing[key] = value;
    }
    if (Object.keys(missing).length > 0) {
      await chrome.storage.local.set(missing);
    }
    const merged = await getSettings();
    await ensureRelayAlarm(merged.relayEnabled);
    await pollRelayQueueOnce();
  } catch (err) {
    console.error('[Feishu Doc Exporter SW] onInstalled failed:', err);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    const settings = await getSettings();
    await ensureRelayAlarm(settings.relayEnabled);
    await pollRelayQueueOnce();
  } catch (err) {
    console.error('[Feishu Doc Exporter SW] onStartup failed:', err);
  }
});

if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm && alarm.name === ALARM_NAME) {
      await pollRelayQueueOnce();
    }
  });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || typeof request !== 'object') return;

  if (request.type === 'GET_SETTINGS') {
    (async () => {
      try {
        const settings = await getSettings();
        sendResponse({ ok: true, settings });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (request.type === 'SAVE_SETTINGS') {
    (async () => {
      try {
        const settings = await saveSettingsPatch(request.settings || {});
        sendResponse({ ok: true, settings });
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

  if (request.type === 'RELAY_HEALTH') {
    (async () => {
      try {
        const settings = await getSettings();
        const baseUrl = normalizeBaseUrl(request.relayBaseUrl || settings.relayBaseUrl);
        const res = await relayJson(baseUrl, '/api/v1/feishu/health', 'GET', undefined, 3000);
        sendResponse({ ok: true, data: res && res.data ? res.data : res, baseUrl });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (request.type === 'RELAY_POLL_NOW') {
    (async () => {
      try {
        const result = await pollRelayQueueOnce();
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (request.type === 'RELAY_SAVE_DIRECT') {
    (async () => {
      try {
        const settings = await getSettings();
        const baseUrl = normalizeBaseUrl(request.relayBaseUrl || settings.relayBaseUrl);
        const res = await relayJson(baseUrl, '/api/v1/feishu/save', 'POST', request.payload, 60000);
        sendResponse({ ok: true, data: res && res.data ? res.data : res });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
      }
    })();
    return true;
  }
});
