/**
 * Feishu Doc Exporter - Directory Handle Store & Direct Unpacked Export Runner.
 * Runs in extension pages (popup / options) and exposes pure path helpers for Node tests.
 */
(function initFsStore(root) {
  'use strict';

  const DB_NAME = 'feishu-doc-exporter-fs';
  const DB_VERSION = 1;
  const STORE_NAME = 'handles';
  const DIR_KEY = 'exportDir';

  const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  function sanitizeSegment(raw, fallback, maxLen) {
    const limit = typeof maxLen === 'number' && maxLen > 8 ? maxLen : 80;
    let cleaned = String(raw || '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit)
      .trim()
      .replace(/^\.+|\.+$/g, '')
      .trim();

    if (!cleaned || RESERVED_WIN_NAMES.test(cleaned)) {
      cleaned = fallback || 'feishu-doc';
    }
    return cleaned;
  }

  function sanitizeSubdir(raw, fallback) {
    const parts = String(raw || '')
      .replace(/\\/g, '/')
      .split('/')
      .map((seg) => seg.trim())
      .filter((seg) => seg && seg !== '.' && seg !== '..')
      .map((seg) => sanitizeSegment(seg, '', 48));
    const valid = parts.filter(Boolean);
    if (valid.length === 0) return fallback || 'feishu-exports';
    return valid.join('/');
  }

  function buildTargetPaths(title, options = {}) {
    const baseName = sanitizeSegment(title, 'feishu-doc', 72);
    const createSubfolder = options.createSubfolder !== false;
    const downloadSubdir = sanitizeSubdir(options.downloadSubdir, 'feishu-exports');

    const folderSegments = createSubfolder ? [baseName] : [];
    const downloadPrefix = createSubfolder ? `${downloadSubdir}/${baseName}` : downloadSubdir;

    return {
      baseName,
      folderSegments,
      markdownFilename: `${baseName}.md`,
      downloadPrefix,
      downloadMarkdownPath: `${downloadPrefix}/${baseName}.md`,
      downloadZipPath: `${downloadSubdir}/${baseName}.zip`,
      downloadJsonPath: `${downloadSubdir}/${baseName}.json`,
      downloadAssetPath(assetRelPath) {
        const cleanRel = String(assetRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        return `${downloadPrefix}/${cleanRel}`;
      }
    };
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
  }

  async function saveDirectoryHandle(handle) {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(handle, DIR_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to save directory handle'));
      });
    } finally {
      db.close();
    }
  }

  async function loadDirectoryHandle() {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(DIR_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error('Failed to load directory handle'));
      });
    } finally {
      db.close();
    }
  }

  async function clearDirectoryHandle() {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(DIR_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to clear directory handle'));
      });
    } finally {
      db.close();
    }
  }

  async function getDirectoryPermission(handle) {
    if (!handle || typeof handle.queryPermission !== 'function') return 'denied';
    try {
      return await handle.queryPermission({ mode: 'readwrite' });
    } catch (_) {
      return 'denied';
    }
  }

  async function requestDirectoryPermission(handle) {
    if (!handle || typeof handle.requestPermission !== 'function') return 'denied';
    try {
      return await handle.requestPermission({ mode: 'readwrite' });
    } catch (_) {
      return 'denied';
    }
  }

  async function writeFileToHandle(dirHandle, filename, content) {
    const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(content);
    } finally {
      await writable.close();
    }
  }

  /**
   * Write Markdown + assets directly into a FileSystemDirectoryHandle (zero ZIP, zero unzipping).
   */
  async function writeExportToDirectory(rootHandle, payload) {
    if (!rootHandle) throw new Error('未选择导出目录');

    let targetDir = rootHandle;
    const segments = Array.isArray(payload.folderSegments) ? payload.folderSegments : [];
    for (const seg of segments) {
      if (!seg) continue;
      targetDir = await targetDir.getDirectoryHandle(seg, { create: true });
    }

    await writeFileToHandle(targetDir, payload.markdownFilename, payload.markdown);

    const assets = Array.isArray(payload.assets) ? payload.assets : [];
    if (assets.length > 0) {
      const dirCache = new Map();
      for (const asset of assets) {
        const rel = String(asset.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const parts = rel.split('/').filter(Boolean);
        if (parts.length === 0) continue;
        const fileName = parts.pop();

        let parentDir = targetDir;
        let cachePath = '';
        for (const folder of parts) {
          cachePath = cachePath ? `${cachePath}/${folder}` : folder;
          if (!dirCache.has(cachePath)) {
            dirCache.set(cachePath, await parentDir.getDirectoryHandle(folder, { create: true }));
          }
          parentDir = dirCache.get(cachePath);
        }
        await writeFileToHandle(parentDir, fileName, asset.data);
      }
    }

    return {
      folderName: segments.join('/'),
      markdownFilename: payload.markdownFilename,
      assetCount: assets.length
    };
  }

  // ---- Shared Extension-Page Media Fetching & Orchestration ----

  function dataUrlToBytes(dataUrl) {
    const match = String(dataUrl || '').match(/^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/);
    if (!match) return null;
    const mimeType = match[1] || 'application/octet-stream';
    const isBase64 = Boolean(match[2]);
    const body = match[3] || '';
    if (isBase64) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return { bytes, mimeType };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(body)), mimeType };
  }

  function detectMime(bytes, headerMime) {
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
    return cleaned && cleaned !== 'application/octet-stream' ? cleaned : 'image/png';
  }

  async function fetchMediaBinaryInExtension(tabId, item) {
    if (item.dataUrl) {
      const parsed = dataUrlToBytes(item.dataUrl);
      if (parsed && parsed.bytes.length > 0) return parsed;
    }

    const candidates = [item.originSrc, item.src].filter(Boolean);
    for (const url of candidates) {
      if (/^https?:\/\//i.test(url)) {
        for (const cred of ['include', 'omit']) {
          try {
            const res = await fetch(url, { credentials: cred });
            if (!res.ok) continue;
            const buf = await res.arrayBuffer();
            const bytes = new Uint8Array(buf);
            if (bytes.length > 0) {
              return { bytes, mimeType: detectMime(bytes, res.headers.get('content-type')) };
            }
          } catch (_) {
            // try next mode
          }
        }
      }

      // Fallback: ask content script / page-bridge to fetch in page context
      try {
        const pageRes = await chrome.tabs.sendMessage(tabId, { type: 'FETCH_PAGE_MEDIA', url });
        if (pageRes && pageRes.ok && pageRes.dataUrl) {
          const parsed = dataUrlToBytes(pageRes.dataUrl);
          if (parsed && parsed.bytes.length > 0) return parsed;
        }
      } catch (_) {
        // continue
      }
    }
    return null;
  }

  async function ensureTabInjected(tabId) {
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

  async function downloadBlobDirectly(blob, filename) {
    if (!chrome.downloads || typeof chrome.downloads.download !== 'function') {
      throw new Error('当前扩展缺少 downloads 权限，请前往 chrome://extensions 重载扩展后重试');
    }
    const blobUrl = URL.createObjectURL(blob);
    try {
      const downloadId = await chrome.downloads.download({
        url: blobUrl,
        filename,
        saveAs: false,
        conflictAction: 'overwrite'
      });
      if (!downloadId) {
        throw new Error(`chrome.downloads 未返回有效任务 ID (${filename})`);
      }
      return downloadId;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      throw new Error(`保存文件失败 (${filename}): ${msg}`);
    } finally {
      // Delay revocation so Chrome download manager finishes reading the blob stream
      setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
    }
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

  /**
   * Full direct-export pipeline executed from an extension page (popup or options).
   * Target priority:
   *   1. Local omni-relay-server (/api/v1/feishu/save) when options.useRelay is true
   *   2. Bound FileSystemDirectoryHandle (options.dirHandle)
   *   3. Silent unpacked save via chrome.downloads (saveAs: false)
   */
  async function runDirectExport(tabId, options = {}) {
    const Converter = root.FeishuMarkdownConverter;
    if (!Converter) throw new Error('FeishuMarkdownConverter not loaded');

    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const autoScroll = options.autoScroll !== false;
    const includeImages = options.includeImages !== false;
    const includeFrontmatter = options.includeFrontmatter !== false;
    const createSubfolder = options.createSubfolder !== false;
    const downloadSubdir = sanitizeSubdir(options.downloadSubdir, 'feishu-exports');
    const dirHandle = options.dirHandle || null;
    const useRelay = Boolean(options.useRelay);
    const relayBaseUrl = options.relayBaseUrl || 'http://127.0.0.1:9090';
    const relayOutputDir = options.relayOutputDir || 'D:\\feishu-doc\\exports';

    onProgress(8, '正在读取飞书文档结构...');
    await ensureTabInjected(tabId);

    const extractRes = await chrome.tabs.sendMessage(tabId, {
      type: 'EXTRACT_DOC',
      options: { autoScroll }
    });
    if (!extractRes || !extractRes.ok || !extractRes.doc) {
      throw new Error((extractRes && extractRes.error) || '读取飞书文档失败');
    }

    const doc = extractRes.doc;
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
        const pct = 15 + Math.round(((i + 1) / total) * 70);
        onProgress(pct, `正在下载图片/画板 (${i + 1}/${total})...`);

        const binary = await fetchMediaBinaryInExtension(tabId, item);
        if (binary && binary.bytes.length > 0) {
          downloaded += 1;
          const ext = Converter.inferExtension(binary.mimeType || item.mimeType, item.name, item.originSrc || item.src);
          const prefix = item.kind === 'whiteboard' ? 'board' : 'img';
          const assetPath = `assets/${prefix}-${String(item.index).padStart(3, '0')}.${ext}`;
          assets.push({ name: assetPath, data: binary.bytes, mimeType: binary.mimeType || 'image/png' });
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

    const paths = buildTargetPaths(finalResult.title, {
      createSubfolder,
      downloadSubdir
    });

    if (useRelay) {
      onProgress(92, `正在通过本地中继直接落盘到 ${relayOutputDir}...`);
      const relayAssets = assets.map((a) => ({
        path: a.name,
        base64: bytesToBase64(a.data),
        mime_type: a.mimeType || 'image/png'
      }));
      const relayRes = await chrome.runtime.sendMessage({
        type: 'RELAY_SAVE_DIRECT',
        relayBaseUrl,
        payload: {
          title: finalResult.title,
          source_url: doc.url || '',
          markdown: finalResult.markdown,
          output_dir: relayOutputDir,
          create_subfolder: createSubfolder,
          assets: relayAssets,
          stats: finalResult.stats,
          images_total: initial.media.length,
          images_downloaded: downloaded,
          images_failed: failed,
          engine: doc.engine || 'pagemain'
        }
      });
      if (!relayRes || !relayRes.ok) {
        throw new Error((relayRes && relayRes.error) || '本地中继落盘失败');
      }
      const savedData = relayRes.data || {};
      onProgress(100, '本地中继落盘完成');
      return {
        ok: true,
        target: 'relay',
        savedPath: savedData.markdown_path || `${relayOutputDir}\\${paths.markdownFilename}`,
        title: finalResult.title,
        stats: finalResult.stats,
        imagesTotal: initial.media.length,
        imagesDownloaded: downloaded,
        imagesFailed: failed,
        engine: doc.engine
      };
    }

    if (dirHandle) {
      onProgress(92, `正在直接写入目录 ${dirHandle.name}/${paths.folderSegments.join('/')}...`);
      await writeExportToDirectory(dirHandle, {
        folderSegments: paths.folderSegments,
        markdownFilename: paths.markdownFilename,
        markdown: finalResult.markdown,
        assets
      });
      onProgress(100, '写入完成');
      return {
        ok: true,
        target: 'directory',
        dirName: dirHandle.name,
        savedPath: paths.folderSegments.length > 0
          ? `${dirHandle.name}/${paths.folderSegments.join('/')}/${paths.markdownFilename}`
          : `${dirHandle.name}/${paths.markdownFilename}`,
        title: finalResult.title,
        stats: finalResult.stats,
        imagesTotal: initial.media.length,
        imagesDownloaded: downloaded,
        imagesFailed: failed,
        engine: doc.engine
      };
    }

    // Fallback: direct unpacked save via chrome.downloads (Blob URL, saveAs: false, zero manual unzip!)
    onProgress(90, `正在静默保存到下载目录 ${paths.downloadPrefix}/...`);
    const mdBlob = new Blob([finalResult.markdown], { type: 'text/markdown;charset=utf-8' });
    await downloadBlobDirectly(mdBlob, paths.downloadMarkdownPath);

    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      const pct = 90 + Math.round(((i + 1) / Math.max(1, assets.length)) * 9);
      onProgress(pct, `正在保存图片文件 (${i + 1}/${assets.length})...`);
      const imgBlob = new Blob([asset.data], { type: asset.mimeType || 'image/png' });
      await downloadBlobDirectly(imgBlob, paths.downloadAssetPath(asset.name));
    }

    onProgress(100, '导出完成');
    return {
      ok: true,
      target: 'downloads-dir',
      savedPath: `下载/${paths.downloadMarkdownPath}`,
      title: finalResult.title,
      stats: finalResult.stats,
      imagesTotal: initial.media.length,
      imagesDownloaded: downloaded,
      imagesFailed: failed,
      engine: doc.engine
    };
  }

  const api = {
    sanitizeSegment,
    sanitizeSubdir,
    buildTargetPaths,
    saveDirectoryHandle,
    loadDirectoryHandle,
    clearDirectoryHandle,
    getDirectoryPermission,
    requestDirectoryPermission,
    writeExportToDirectory,
    ensureTabInjected,
    runDirectExport
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.FeishuFsStore = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
