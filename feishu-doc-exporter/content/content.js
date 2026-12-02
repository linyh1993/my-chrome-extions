/**
 * Feishu Doc Exporter - Isolated Content Script
 * Orchestrates communication with MAIN-world page-bridge, downloads images via
 * page-bridge or service worker, converts blocks to Markdown, builds ZIP/MD files,
 * and renders a subtle floating quick-export button on Feishu/Lark pages.
 */
(function initFeishuContentScript() {
  'use strict';

  if (window.__FEISHU_DOC_EXPORTER_CONTENT__) return;
  window.__FEISHU_DOC_EXPORTER_CONTENT__ = true;

  const CHANNEL = 'FEISHU_DOC_EXPORTER_BRIDGE_V1';
  const Converter = globalThis.FeishuMarkdownConverter;
  const ZipBuilder = globalThis.FeishuZipBuilder;

  const pendingRequests = new Map();
  let reqSeq = 0;
  let activeExport = false;

  // Listen for responses and progress notifications from MAIN-world page-bridge.js
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'from-page') return;

    const entry = pendingRequests.get(msg.requestId);
    if (!entry) return;

    if (msg.type === 'PROGRESS') {
      if (typeof entry.onProgress === 'function') {
        entry.onProgress(msg.payload || {});
      }
      return;
    }

    if (msg.type === 'RESPONSE') {
      pendingRequests.delete(msg.requestId);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.payload);
      } else {
        entry.reject(new Error(msg.error || 'Page bridge error'));
      }
    }
  });

  function callPageBridge(action, payload, options = {}) {
    const requestId = `fde-${Date.now()}-${++reqSeq}`;
    const timeoutMs = options.timeoutMs || 120000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        reject(new Error(`Page bridge timeout (${action})`));
      }, timeoutMs);

      pendingRequests.set(requestId, {
        resolve,
        reject,
        timer,
        onProgress: options.onProgress || null
      });

      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'to-page',
          requestId,
          action,
          payload: payload || {}
        },
        '*'
      );
    });
  }

  function dataUrlToBytes(dataUrl) {
    const match = String(dataUrl || '').match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/);
    if (!match) return null;
    const mimeType = match[1] || 'application/octet-stream';
    const isBase64 = Boolean(match[2]);
    const body = match[3] || '';

    if (isBase64) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return { bytes, mimeType };
    }
    const decoded = decodeURIComponent(body);
    return { bytes: new TextEncoder().encode(decoded), mimeType };
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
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

  async function downloadMediaBinary(mediaItem) {
    // 1. Already captured in MAIN world as dataUrl (e.g. blob: image or SVG/canvas whiteboard)
    if (mediaItem.dataUrl) {
      const parsed = dataUrlToBytes(mediaItem.dataUrl);
      if (parsed && parsed.bytes.length > 0) {
        return parsed;
      }
    }

    const candidates = [mediaItem.originSrc, mediaItem.src].filter(Boolean);
    for (const url of candidates) {
      // 2. Try via extension Service Worker (bypasses page CORS, preserves session cookies via host_permissions)
      try {
        const swRes = await chrome.runtime.sendMessage({
          type: 'FETCH_BINARY',
          url
        });
        if (swRes && swRes.ok && swRes.base64) {
          const bytes = base64ToBytes(swRes.base64);
          if (bytes.length > 0) {
            return { bytes, mimeType: swRes.mimeType || mediaItem.mimeType || 'image/png' };
          }
        }
      } catch (_) {
        // fallback to page fetch
      }

      // 3. Fallback: try fetching inside MAIN world (same-origin / credentials)
      try {
        const pageRes = await callPageBridge('FETCH_MEDIA', { url }, { timeoutMs: 15000 });
        if (pageRes && pageRes.ok && pageRes.dataUrl) {
          const parsed = dataUrlToBytes(pageRes.dataUrl);
          if (parsed && parsed.bytes.length > 0) {
            return parsed;
          }
        }
      } catch (_) {
        // try next candidate
      }
    }

    return null;
  }

  function sanitizeSubdir(raw) {
    const parts = String(raw || '')
      .replace(/\\/g, '/')
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s && s !== '.' && s !== '..')
      .map((s) => ZipBuilder.sanitizeFilename(s, ''));
    return parts.filter(Boolean).join('/') || 'feishu-exports';
  }

  async function saveBlobToDefaultDownload(blob, filename, downloadSubdir) {
    const subdir = sanitizeSubdir(downloadSubdir);
    // Use chrome.downloads (saveAs: false) for files <= 25MB to bypass Save As dialogs & save into default subdir
    if (blob.size <= 25 * 1024 * 1024) {
      try {
        const buf = await blob.arrayBuffer();
        const b64 = bytesToBase64(new Uint8Array(buf));
        const mime = blob.type || 'application/octet-stream';
        const res = await chrome.runtime.sendMessage({
          type: 'DOWNLOAD_FILE_DATA',
          dataUrl: `data:${mime};base64,${b64}`,
          filename: `${subdir}/${filename}`
        });
        if (res && res.ok) {
          return res.filename;
        }
      } catch (_) {
        // fall through to blob link download
      }
    }
    triggerBlobDownload(blob, filename);
    return filename;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 3000);
  }

  function broadcastProgress(phase, percent, detail) {
    updateToast(detail, 'info');
    (async () => {
      try {
        await chrome.runtime.sendMessage({
          type: 'EXPORT_PROGRESS',
          phase,
          percent,
          detail
        });
      } catch (_) {
        // popup may be closed
      }
    })();
  }

  async function runExport(options = {}) {
    if (activeExport) {
      throw new Error('已有导出任务正在进行中，请稍候...');
    }
    activeExport = true;

    const mode = options.mode || 'zip'; // 'zip' | 'markdown' | 'markdown-embed' | 'copy' | 'json'
    const autoScroll = options.autoScroll !== false;
    const includeFrontmatter = options.includeFrontmatter !== false;
    const includeImages = options.includeImages !== false;
    const downloadSubdir = options.downloadSubdir || 'feishu-exports';

    try {
      broadcastProgress('extracting', 5, '正在读取飞书文档结构...');
      const doc = await callPageBridge(
        'EXTRACT',
        { autoScroll },
        {
          timeoutMs: 180000,
          onProgress: (p) => broadcastProgress(p.phase || 'extracting', p.percent || 10, p.detail || '正在加载文档...')
        }
      );

      if (!doc || !doc.rootBlock) {
        throw new Error('未能读取到文档内容，请确认当前页面是已加载完成的飞书文档或知识库页面。');
      }

      const safeBaseName = ZipBuilder.sanitizeFilename(doc.title, 'feishu-doc');

      if (mode === 'json') {
        const jsonBlob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json;charset=utf-8' });
        const saved = await saveBlobToDefaultDownload(jsonBlob, `${safeBaseName}.json`, downloadSubdir);
        updateToast(`已导出结构 JSON：${saved}`, 'success');
        return { ok: true, mode, title: doc.title, filename: saved };
      }

      // First pass to discover all images / whiteboards
      const initial = Converter.convertDocToMarkdown(doc, {
        includeFrontmatter,
        embedMode: mode === 'zip' && includeImages ? 'assets' : (mode === 'markdown-embed' ? 'dataurl' : 'url')
      });

      const needDownloadMedia =
        includeImages &&
        initial.media.length > 0 &&
        (mode === 'zip' || mode === 'markdown-embed');

      const downloadedFiles = [];
      const assetMap = new Map();
      let downloadedCount = 0;
      let failedCount = 0;

      if (needDownloadMedia) {
        const total = initial.media.length;
        for (let i = 0; i < total; i++) {
          const item = initial.media[i];
          const pct = Math.round(((i + 1) / total) * 100);
          broadcastProgress('downloading-media', pct, `正在下载图片/画板 (${i + 1}/${total})...`);

          const binary = await downloadMediaBinary(item);
          if (binary && binary.bytes && binary.bytes.length > 0) {
            downloadedCount += 1;
            const ext = Converter.inferExtension(binary.mimeType || item.mimeType, item.name, item.originSrc || item.src);
            const prefix = item.kind === 'whiteboard' ? 'board' : 'img';
            const assetPath = `assets/${prefix}-${String(item.index).padStart(3, '0')}.${ext}`;

            if (mode === 'zip') {
              downloadedFiles.push({ name: assetPath, data: binary.bytes });
              assetMap.set(item.key, assetPath);
            } else if (mode === 'markdown-embed') {
              const mime = binary.mimeType || 'image/png';
              const dataUrl = `data:${mime};base64,${bytesToBase64(binary.bytes)}`;
              assetMap.set(item.key, dataUrl);
            }
          } else {
            failedCount += 1;
          }
        }
      }

      const finalResult = Converter.convertDocToMarkdown(doc, {
        includeFrontmatter,
        assetMap,
        embedMode: mode === 'zip' && includeImages ? 'assets' : (mode === 'markdown-embed' ? 'dataurl' : 'url')
      });

      if (mode === 'copy') {
        await copyTextToClipboard(finalResult.markdown);
        updateToast(`已复制 Markdown 到剪贴板（${finalResult.stats.blocks} 块）`, 'success');
        return {
          ok: true,
          mode,
          title: finalResult.title,
          stats: finalResult.stats,
          engine: doc.engine
        };
      }

      if (mode === 'zip') {
        broadcastProgress('packaging', 98, '正在打包 ZIP（Markdown + 本地图片）...');
        const zipEntries = [
          { name: `${safeBaseName}.md`, data: finalResult.markdown },
          ...downloadedFiles
        ];
        const zipBytes = ZipBuilder.buildZip(zipEntries);
        const zipBlob = new Blob([zipBytes], { type: 'application/zip' });
        const saved = await saveBlobToDefaultDownload(zipBlob, `${safeBaseName}.zip`, downloadSubdir);

        const imgSummary = initial.media.length > 0
          ? `，图片 ${downloadedCount}/${initial.media.length}${failedCount > 0 ? `（${failedCount} 失败）` : ''}`
          : '';
        updateToast(`导出成功：${saved}${imgSummary}`, 'success');
        return {
          ok: true,
          mode,
          title: finalResult.title,
          filename: saved,
          stats: finalResult.stats,
          imagesTotal: initial.media.length,
          imagesDownloaded: downloadedCount,
          imagesFailed: failedCount,
          engine: doc.engine
        };
      }

      // Single .md download ('markdown' or 'markdown-embed')
      const mdBlob = new Blob([finalResult.markdown], { type: 'text/markdown;charset=utf-8' });
      const saved = await saveBlobToDefaultDownload(mdBlob, `${safeBaseName}.md`, downloadSubdir);
      updateToast(`导出成功：${saved}`, 'success');
      return {
        ok: true,
        mode,
        title: finalResult.title,
        filename: saved,
        stats: finalResult.stats,
        imagesTotal: initial.media.length,
        imagesDownloaded: downloadedCount,
        imagesFailed: failedCount,
        engine: doc.engine
      };
    } catch (err) {
      updateToast(`导出失败：${err.message || err}`, 'error');
      throw err;
    } finally {
      activeExport = false;
    }
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch (_) {
        // fall through to textarea fallback
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }

  // ---- Floating Quick-Export UI & Toast ----

  let toastEl = null;
  let toastTimer = null;

  function updateToast(message, variant) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'fde-toast';
      toastEl.className = 'fde-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.dataset.variant = variant || 'info';
    toastEl.classList.add('fde-visible');

    clearTimeout(toastTimer);
    if (variant === 'success' || variant === 'error') {
      toastTimer = setTimeout(() => {
        if (toastEl) toastEl.classList.remove('fde-visible');
      }, 4500);
    }
  }

  function isLikelyFeishuDocUrl(url) {
    return /\/(wiki|docx|docs|file)\//i.test(url);
  }

  async function mountFloatingButton() {
    if (!isLikelyFeishuDocUrl(window.location.href)) return;
    if (document.getElementById('fde-fab-root')) return;

    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
      if (res && res.ok && res.settings && res.settings.showFloatingButton === false) {
        return;
      }
    } catch (_) {
      // default to showing
    }

    const root = document.createElement('div');
    root.id = 'fde-fab-root';
    root.className = 'fde-fab-root';

    const menu = document.createElement('div');
    menu.className = 'fde-fab-menu';

    const actions = [
      { label: '📂 直接导出到目录（免解压）', mode: 'directory' },
      { label: '📦 导出 ZIP (MD + 图片)', mode: 'zip' },
      { label: '📄 导出单文件 MD (内嵌图)', mode: 'markdown-embed' },
      { label: '📋 复制 Markdown', mode: 'copy' }
    ];

    for (const act of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fde-fab-item';
      btn.textContent = act.label;
      btn.addEventListener('click', async () => {
        root.classList.remove('fde-open');
        try {
          if (act.mode === 'directory') {
            await chrome.runtime.sendMessage({ type: 'OPEN_EXPORT_RUNNER' });
            return;
          }
          const settingsRes = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
          const s = (settingsRes && settingsRes.settings) || {};
          await runExport({
            mode: act.mode,
            autoScroll: s.autoScroll !== false,
            includeFrontmatter: s.includeFrontmatter !== false,
            includeImages: s.includeImages !== false,
            downloadSubdir: s.downloadSubdir || 'feishu-exports'
          });
        } catch (err) {
          console.error('[Feishu Doc Exporter]', err);
        }
      });
      menu.appendChild(btn);
    }

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'fde-fab-btn';
    toggle.title = '飞书文档导出助手';
    toggle.textContent = '导出 MD';
    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      root.classList.toggle('fde-open');
    });

    document.addEventListener('click', (e) => {
      if (!root.contains(e.target)) {
        root.classList.remove('fde-open');
      }
    });

    root.appendChild(menu);
    root.appendChild(toggle);
    document.body.appendChild(root);
  }

  // Handle messages from popup or service worker
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || typeof request !== 'object') return;

    if (request.type === 'INSPECT_DOC') {
      (async () => {
        try {
          const info = await callPageBridge('INSPECT', {}, { timeoutMs: 8000 });
          sendResponse({ ok: true, info });
        } catch (err) {
          sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
        }
      })();
      return true;
    }

    if (request.type === 'EXTRACT_DOC') {
      (async () => {
        try {
          const autoScroll = !request.options || request.options.autoScroll !== false;
          const doc = await callPageBridge(
            'EXTRACT',
            { autoScroll },
            {
              timeoutMs: 180000,
              onProgress: (p) => broadcastProgress(p.phase || 'extracting', p.percent || 10, p.detail || '正在加载文档...')
            }
          );
          sendResponse({ ok: true, doc });
        } catch (err) {
          sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
        }
      })();
      return true;
    }

    if (request.type === 'FETCH_PAGE_MEDIA') {
      (async () => {
        try {
          const res = await callPageBridge('FETCH_MEDIA', { url: request.url }, { timeoutMs: 15000 });
          sendResponse(res || { ok: false });
        } catch (err) {
          sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
        }
      })();
      return true;
    }

    if (request.type === 'RUN_EXPORT') {
      (async () => {
        try {
          const result = await runExport(request.options || {});
          sendResponse(result);
        } catch (err) {
          sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
        }
      })();
      return true;
    }

    if (request.type === 'TOGGLE_FLOATING_BUTTON') {
      const existing = document.getElementById('fde-fab-root');
      if (request.show) {
        mountFloatingButton();
      } else if (existing) {
        existing.remove();
      }
      sendResponse({ ok: true });
      return false;
    }
  });

  // Mount floating button once page settles and watch SPA route transitions
  let lastHref = window.location.href;
  setTimeout(() => mountFloatingButton(), 1200);

  const observer = new MutationObserver(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      const existing = document.getElementById('fde-fab-root');
      if (!isLikelyFeishuDocUrl(lastHref) && existing) {
        existing.remove();
      } else if (isLikelyFeishuDocUrl(lastHref) && !existing) {
        setTimeout(() => mountFloatingButton(), 1000);
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
