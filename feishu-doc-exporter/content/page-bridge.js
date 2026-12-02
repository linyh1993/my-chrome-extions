/**
 * Feishu Doc Exporter - MAIN World Page Bridge
 * Runs inside the Feishu / Lark page's MAIN JS world to safely read
 * window.PageMain.blockManager.rootBlockModel, trigger lazy-block hydration
 * via container scroll, resolve HD image URLs / blobs, and provide a DOM fallback.
 */
(function initFeishuPageBridge() {
  'use strict';

  if (window.__FEISHU_DOC_EXPORTER_BRIDGE__) return;
  window.__FEISHU_DOC_EXPORTER_BRIDGE__ = true;

  const CHANNEL = 'FEISHU_DOC_EXPORTER_BRIDGE_V1';

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getPageMainContext() {
    if (window.PageMain && window.PageMain.blockManager && window.PageMain.blockManager.rootBlockModel) {
      return { pageMain: window.PageMain, doc: document, win: window };
    }
    const frames = document.querySelectorAll('iframe');
    for (const frame of frames) {
      try {
        const cw = frame.contentWindow;
        if (cw && cw.PageMain && cw.PageMain.blockManager && cw.PageMain.blockManager.rootBlockModel) {
          return { pageMain: cw.PageMain, doc: frame.contentDocument || document, win: cw };
        }
      } catch (_) {
        // Cross-origin iframe; skip
      }
    }
    return { pageMain: null, doc: document, win: window };
  }

  function findScrollContainer(doc) {
    const selectors = [
      '#mainBox .bear-web-x-container',
      '.bear-web-x-container',
      '[class*="bear-web-x-container"]',
      '.etherpad-container-wrapper',
      '.wiki-content-container',
      '.docx-container'
    ];
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (el && el.scrollHeight > el.clientHeight + 20) {
        return el;
      }
    }
    // Fallback: pick any selector match even if short doc
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (el) return el;
    }
    return doc.scrollingElement || doc.documentElement;
  }

  function extractInitialText(snapshot) {
    try {
      const textMap = snapshot && snapshot.text && snapshot.text.initialAttributedTexts && snapshot.text.initialAttributedTexts.text;
      if (textMap && typeof textMap === 'object') {
        return Object.keys(textMap)
          .sort((a, b) => Number(a) - Number(b))
          .map((k) => textMap[k] || '')
          .join('');
      }
    } catch (_) {
      // ignore
    }
    return '';
  }

  function cloneOps(rawOps) {
    if (!Array.isArray(rawOps)) return [];
    const result = [];
    for (const op of rawOps) {
      if (!op || typeof op !== 'object') continue;
      const insert = typeof op.insert === 'string' ? op.insert : '';
      const rawAttrs = op.attributes && typeof op.attributes === 'object' ? op.attributes : null;
      const cleanAttrs = {};
      if (rawAttrs) {
        for (const key of Object.keys(rawAttrs)) {
          const val = rawAttrs[key];
          if (val === undefined || val === null) continue;
          const t = typeof val;
          if (t === 'string' || t === 'number' || t === 'boolean') {
            cleanAttrs[key] = val;
          } else if (key === 'inline-component') {
            try {
              cleanAttrs[key] = JSON.stringify(val);
            } catch (_) {
              // ignore non-serializable
            }
          }
        }
      }
      result.push({ insert, attributes: cleanAttrs });
    }
    return result;
  }

  function countTreeStats(rootBlock) {
    const visited = new Set();
    let blocks = 0;
    let images = 0;
    let pending = 0;

    function walk(node) {
      if (!node || typeof node !== 'object') return;
      const key = node.id || (node.record && node.record.id);
      if (key) {
        if (visited.has(key)) return;
        visited.add(key);
      }
      blocks += 1;
      const type = String(node.type || (node.snapshot && node.snapshot.type) || '').toLowerCase();
      if (type === 'image' || type === 'whiteboard' || type === 'diagram') {
        images += 1;
      }
      if (node.snapshot && node.snapshot.type === 'pending') {
        pending += 1;
      }
      const children = Array.isArray(node.children) ? node.children : [];
      for (const child of children) {
        walk(child);
      }
    }

    walk(rootBlock);
    return { blocks, images, pending };
  }

  function readDocTitle(rootBlock, doc) {
    if (rootBlock) {
      const fromZone = rootBlock.zoneState && typeof rootBlock.zoneState.allText === 'string'
        ? rootBlock.zoneState.allText.trim()
        : '';
      if (fromZone) return fromZone;
      const fromSnap = extractInitialText(rootBlock.snapshot).trim();
      if (fromSnap) return fromSnap;
    }
    const domTitleEl = doc.querySelector('.page-block-header .ace-line, .doc-title-input, [data-block-type="page"] .ace-line, h1');
    if (domTitleEl && domTitleEl.textContent && domTitleEl.textContent.trim()) {
      return domTitleEl.textContent.trim();
    }
    return String(doc.title || '未命名飞书文档')
      .replace(/\s*[-–—]\s*(飞书云文档|飞书知识库|Feishu Docs|Lark Docs).*$/i, '')
      .trim();
  }

  async function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('FileReader failed'));
      reader.readAsDataURL(blob);
    });
  }

  async function tryFetchAsDataUrl(url, credentialsMode) {
    if (!url) return null;
    try {
      const opts = url.startsWith('blob:') || url.startsWith('data:')
        ? {}
        : { credentials: credentialsMode || 'include' };
      const res = await fetch(url, opts);
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      const dataUrl = await blobToDataUrl(blob);
      return { dataUrl, mimeType: blob.type || '' };
    } catch (_) {
      return null;
    }
  }

  async function waitWithTimeout(promise, ms) {
    let timerId = null;
    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimeout(() => resolve(null), ms);
    });
    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      clearTimeout(timerId);
    }
  }

  async function fetchImageSourcesFromManager(block, token) {
    if (!block || !block.imageManager || typeof block.imageManager.fetch !== 'function' || !token) {
      return null;
    }
    try {
      const fetchPromise = new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
          if (!settled) {
            settled = true;
            resolve(val || null);
          }
        };
        (async () => {
          try {
            const maybeResult = block.imageManager.fetch(
              { token, isHD: true },
              {},
              (sources) => {
                finish(sources);
                return sources;
              }
            );
            const awaited = await maybeResult;
            finish(awaited);
          } catch (_) {
            finish(null);
          }
        })();
      });
      const result = await waitWithTimeout(fetchPromise, 3500);
      if (result && typeof result === 'object') {
        return {
          src: typeof result.src === 'string' ? result.src : '',
          originSrc: typeof result.originSrc === 'string' ? result.originSrc : ''
        };
      }
    } catch (_) {
      // ignore
    }
    return null;
  }

  function findDomElementForBlock(doc, recordId, blockId) {
    if (recordId) {
      const byRecord = doc.querySelector(`[data-record-id="${CSS.escape(recordId)}"]`);
      if (byRecord) return byRecord;
    }
    if (blockId) {
      const byBlock = doc.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`);
      if (byBlock) return byBlock;
    }
    return null;
  }

  function tryCaptureDomVisual(el) {
    if (!el) return null;
    const svg = el.querySelector('svg');
    if (svg) {
      try {
        const xml = new XMLSerializer().serializeToString(svg);
        const bytes = new TextEncoder().encode(xml);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return { dataUrl: `data:image/svg+xml;base64,${btoa(binary)}`, mimeType: 'image/svg+xml' };
      } catch (_) {
        // ignore
      }
    }
    const canvas = el.querySelector('canvas');
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      try {
        const dataUrl = canvas.toDataURL('image/png');
        if (dataUrl && dataUrl.startsWith('data:image/png')) {
          return { dataUrl, mimeType: 'image/png' };
        }
      } catch (_) {
        // tainted canvas
      }
    }
    return null;
  }

  async function tryExtractWhiteboardDataUrl(pageMain, block, doc) {
    const recordId = (block.record && block.record.id) || block.id || '';
    try {
      if (pageMain && typeof pageMain.locateBlockWithRecordIdImpl === 'function' && recordId) {
        await Promise.race([
          Promise.resolve(pageMain.locateBlockWithRecordIdImpl(recordId)),
          sleep(1500)
        ]);
      }
      const proxy =
        block.isolateEnv &&
        typeof block.isolateEnv.getRatioApp === 'function' &&
        block.isolateEnv.getRatioApp() &&
        block.isolateEnv.getRatioApp().ratioAppProxy;
      if (proxy && typeof proxy.getOriginImageDataByNodeId === 'function') {
        const imgData = await waitWithTimeout(
          Promise.resolve(proxy.getOriginImageDataByNodeId(block.id)),
          2500
        );
        if (imgData instanceof Blob) {
          return { dataUrl: await blobToDataUrl(imgData), mimeType: imgData.type || 'image/png' };
        }
        if (typeof imgData === 'string' && imgData.startsWith('data:image/')) {
          return { dataUrl: imgData, mimeType: 'image/png' };
        }
      }
    } catch (_) {
      // ignore
    }

    const domEl = findDomElementForBlock(doc, recordId, block.id);
    if (domEl) {
      const img = domEl.querySelector('img');
      if (img && (img.currentSrc || img.src)) {
        const src = img.currentSrc || img.src;
        if (src.startsWith('blob:') || src.startsWith('data:')) {
          const loaded = await tryFetchAsDataUrl(src);
          if (loaded) return loaded;
        }
        return { src };
      }
      return tryCaptureDomVisual(domEl);
    }
    return null;
  }

  function postProgress(requestId, phase, percent, detail) {
    window.postMessage(
      {
        channel: CHANNEL,
        direction: 'from-page',
        type: 'PROGRESS',
        requestId,
        payload: { phase, percent, detail }
      },
      '*'
    );
  }

  async function hydrateByScrolling(ctx, requestId, domCollector) {
    const container = findScrollContainer(ctx.doc);
    if (!container) return;

    const originalTop = container.scrollTop;
    const clientHeight = Math.max(container.clientHeight || window.innerHeight || 720, 400);
    const step = Math.max(360, Math.floor(clientHeight * 0.75));
    const maxSteps = 120;

    try {
      container.scrollTop = 0;
      await sleep(250);
      if (domCollector) domCollector.collect(ctx.doc);

      let pos = 0;
      let stableBottomCount = 0;
      for (let i = 0; i < maxSteps; i++) {
        const scrollHeight = Math.max(container.scrollHeight, clientHeight);
        const maxTop = Math.max(0, scrollHeight - clientHeight);
        const pct = maxTop > 0 ? Math.min(95, Math.round((pos / maxTop) * 100)) : 100;

        let pendingCount = 0;
        if (ctx.pageMain && ctx.pageMain.blockManager && ctx.pageMain.blockManager.rootBlockModel) {
          pendingCount = countTreeStats(ctx.pageMain.blockManager.rootBlockModel).pending;
        }
        postProgress(
          requestId,
          'scrolling',
          pct,
          pendingCount > 0
            ? `正在滚动加载懒加载内容（待加载 ${pendingCount} 块，${pct}%）...`
            : `正在扫描文档内容（${pct}%）...`
        );

        if (domCollector) domCollector.collect(ctx.doc);

        if (pos >= maxTop) {
          stableBottomCount += 1;
          if (pendingCount === 0 || stableBottomCount >= 4) {
            break;
          }
          await sleep(400);
        } else {
          pos = Math.min(pos + step, maxTop);
          container.scrollTop = pos;
          await sleep(260);
        }
      }
      if (domCollector) domCollector.collect(ctx.doc);
    } finally {
      container.scrollTop = originalTop;
    }
  }

  async function serializeBlock(block, ctx, visited, mediaCounter, requestId) {
    if (!block || typeof block !== 'object') return null;
    const id = String(block.id || '');
    const recordId = String((block.record && block.record.id) || id);
    const visitKey = id || recordId;
    if (visitKey) {
      if (visited.has(visitKey)) return null;
      visited.add(visitKey);
    }

    const snap = block.snapshot && typeof block.snapshot === 'object' ? block.snapshot : {};
    const type = String(block.type || snap.type || 'text').toLowerCase();
    const ops = cloneOps(block.zoneState && block.zoneState.content && block.zoneState.content.ops);
    const zoneText = block.zoneState && typeof block.zoneState.allText === 'string' ? block.zoneState.allText : '';
    const plainText = zoneText || extractInitialText(snap);

    const out = {
      id,
      recordId,
      type,
      ops,
      plainText,
      children: []
    };

    if (type === 'code') {
      out.language = String(block.language || snap.language || '');
      out.codeText = zoneText || ops.map((o) => o.insert).join('') || plainText;
    } else if (type === 'todo') {
      out.done = Boolean(snap.done);
    } else if (type === 'ordered') {
      if (snap.seq !== undefined && snap.seq !== null) {
        out.seq = String(snap.seq);
      }
    } else if (type === 'callout') {
      out.emoji = String(snap.emoji_id || snap.emoji || '');
    } else if (type === 'table') {
      out.columnsCount = Array.isArray(snap.columns_id) ? snap.columns_id.length : 1;
    } else if (type === 'iframe') {
      out.url = String((snap.iframe && snap.iframe.component && snap.iframe.component.url) || snap.url || '');
    } else if (type === 'file') {
      const f = snap.file || {};
      out.name = String(f.name || '附件');
      out.token = String(f.token || '');
    } else if (type === 'image') {
      mediaCounter.count += 1;
      const imgSnap = snap.image || {};
      const token = String(imgSnap.token || '');
      out.token = token;
      out.name = String(imgSnap.name || '');
      out.mimeType = String(imgSnap.mimeType || '');
      out.width = Number(imgSnap.width || 0);
      out.height = Number(imgSnap.height || 0);
      out.caption = String(
        (imgSnap.caption && imgSnap.caption.text && imgSnap.caption.text.initialAttributedTexts &&
          imgSnap.caption.text.initialAttributedTexts.text &&
          imgSnap.caption.text.initialAttributedTexts.text[0]) ||
        (typeof imgSnap.caption === 'string' ? imgSnap.caption : '')
      ).trim();

      postProgress(requestId, 'resolving-media', 0, `正在解析第 ${mediaCounter.count} 张图片地址...`);

      const sources = await fetchImageSourcesFromManager(block, token);
      if (sources) {
        out.src = sources.src || '';
        out.originSrc = sources.originSrc || '';
      }

      // Secondary lookup: live DOM <img> inside this block
      if (!out.src && !out.originSrc) {
        const domEl = findDomElementForBlock(ctx.doc, recordId, id);
        const imgEl = domEl && domEl.querySelector('img');
        if (imgEl && (imgEl.currentSrc || imgEl.src)) {
          out.src = imgEl.currentSrc || imgEl.src;
        }
      }

      // If URL is a page-scoped blob: URL, read it right now while in MAIN world
      const candidateBlob = [out.src, out.originSrc].find((u) => u && u.startsWith('blob:'));
      if (candidateBlob) {
        const loaded = await tryFetchAsDataUrl(candidateBlob);
        if (loaded) {
          out.dataUrl = loaded.dataUrl;
          if (!out.mimeType && loaded.mimeType) out.mimeType = loaded.mimeType;
        }
      }
    } else if (type === 'whiteboard' || type === 'diagram' || type === 'mindnote') {
      mediaCounter.count += 1;
      const visual = await tryExtractWhiteboardDataUrl(ctx.pageMain, block, ctx.doc);
      if (visual) {
        if (visual.dataUrl) out.dataUrl = visual.dataUrl;
        if (visual.src) out.src = visual.src;
        if (visual.mimeType) out.mimeType = visual.mimeType;
      }
    }

    const rawChildren = Array.isArray(block.children) ? block.children : [];
    for (const child of rawChildren) {
      const serialized = await serializeBlock(child, ctx, visited, mediaCounter, requestId);
      if (serialized) out.children.push(serialized);
    }

    return out;
  }

  /**
   * Virtual-scroll-safe DOM Fallback Extractor when window.PageMain is unavailable.
   */
  function createDomCollector() {
    const blocksById = new Map();

    function inferDomBlockType(el) {
      const explicit = (el.getAttribute('data-block-type') || el.getAttribute('data-type') || '').toLowerCase();
      if (explicit) return explicit;
      const cls = String(el.className || '');
      if (/heading-?1|docx-heading1/i.test(cls)) return 'heading1';
      if (/heading-?2|docx-heading2/i.test(cls)) return 'heading2';
      if (/heading-?3|docx-heading3/i.test(cls)) return 'heading3';
      if (/heading-?4|docx-heading4/i.test(cls)) return 'heading4';
      if (/heading-?5|docx-heading5/i.test(cls)) return 'heading5';
      if (/heading-?6|docx-heading6/i.test(cls)) return 'heading6';
      if (/docx-code|code-block/i.test(cls)) return 'code';
      if (/docx-quote|quote-container/i.test(cls)) return 'quote';
      if (/docx-callout|callout-block/i.test(cls)) return 'callout';
      if (/docx-bullet|bullet-list/i.test(cls)) return 'bullet';
      if (/docx-ordered|ordered-list/i.test(cls)) return 'ordered';
      if (/docx-todo|todo-block/i.test(cls)) return 'todo';
      if (/docx-divider|divider-block/i.test(cls)) return 'divider';
      if (/docx-table|table-block/i.test(cls)) return 'table';
      if (/docx-image|image-block/i.test(cls)) return 'image';
      return 'text';
    }

    function extractElement(el, id) {
      const type = inferDomBlockType(el);
      if (type === 'page') return null;

      if (type === 'image') {
        const img = el.querySelector('img');
        const src = img ? (img.currentSrc || img.src || '') : '';
        if (!src) return null;
        return {
          id,
          recordId: id,
          type: 'image',
          src,
          name: (img && img.alt) || '',
          caption: (img && img.alt) || '',
          children: []
        };
      }

      if (type === 'table') {
        const rows = [];
        const trs = el.querySelectorAll('tr');
        for (const tr of trs) {
          const cells = Array.from(tr.querySelectorAll('th, td')).map((td) => (td.innerText || '').trim());
          if (cells.length > 0) rows.push(cells);
        }
        if (rows.length > 0) {
          return { id, recordId: id, type: 'table', rows, children: [] };
        }
      }

      if (type === 'code') {
        const codeEl = el.querySelector('pre, code') || el;
        return {
          id,
          recordId: id,
          type: 'code',
          language: '',
          codeText: codeEl.innerText || '',
          children: []
        };
      }

      const text = (el.innerText || '').replace(/\u200b/g, '').trim();
      if (!text && type !== 'divider') return null;
      return {
        id,
        recordId: id,
        type,
        plainText: text,
        ops: [],
        children: []
      };
    }

    return {
      collect(doc) {
        const nodes = doc.querySelectorAll('[data-record-id], [data-block-id]');
        for (const el of nodes) {
          // Skip nested blocks whose parent is a table (table already extracts cells)
          if (el.closest('table') && !el.matches('table')) continue;
          const id = el.getAttribute('data-record-id') || el.getAttribute('data-block-id');
          if (!id) continue;
          const item = extractElement(el, id);
          if (item && (!blocksById.has(id) || (item.type === 'image' && item.src))) {
            blocksById.set(id, item);
          }
        }
      },
      toRootBlock() {
        return {
          id: 'dom-root',
          recordId: 'dom-root',
          type: 'page',
          plainText: '',
          ops: [],
          children: Array.from(blocksById.values())
        };
      }
    };
  }

  async function handleInspect() {
    const ctx = getPageMainContext();
    const hasPageMain = Boolean(ctx.pageMain && ctx.pageMain.blockManager && ctx.pageMain.blockManager.rootBlockModel);
    if (hasPageMain) {
      const rootBlock = ctx.pageMain.blockManager.rootBlockModel;
      const stats = countTreeStats(rootBlock);
      return {
        supported: true,
        engine: 'pagemain',
        title: readDocTitle(rootBlock, ctx.doc),
        url: window.location.href,
        blockCount: stats.blocks,
        imageCount: stats.images,
        pendingCount: stats.pending
      };
    }

    const domNodes = ctx.doc.querySelectorAll('[data-record-id], [data-block-id]');
    const domImgs = ctx.doc.querySelectorAll('[data-record-id] img, [data-block-id] img, .bear-web-x-container img');
    if (domNodes.length > 0) {
      return {
        supported: true,
        engine: 'dom',
        title: readDocTitle(null, ctx.doc),
        url: window.location.href,
        blockCount: domNodes.length,
        imageCount: domImgs.length,
        pendingCount: 0
      };
    }

    return {
      supported: false,
      engine: 'none',
      title: readDocTitle(null, ctx.doc),
      url: window.location.href,
      blockCount: 0,
      imageCount: 0,
      pendingCount: 0
    };
  }

  async function handleExtract(requestId, options) {
    const opts = options || {};
    const autoScroll = opts.autoScroll !== false;
    const ctx = getPageMainContext();
    const hasPageMain = Boolean(ctx.pageMain && ctx.pageMain.blockManager && ctx.pageMain.blockManager.rootBlockModel);

    if (hasPageMain) {
      if (autoScroll) {
        await hydrateByScrolling(ctx, requestId, null);
      }
      // Re-fetch context after scroll in case root reference updated
      const freshCtx = getPageMainContext();
      const rootModel = freshCtx.pageMain.blockManager.rootBlockModel;
      postProgress(requestId, 'serializing', 50, '正在解析文档块结构...');
      const visited = new Set();
      const mediaCounter = { count: 0 };
      const rootBlock = await serializeBlock(rootModel, freshCtx, visited, mediaCounter, requestId);

      return {
        engine: 'pagemain',
        title: readDocTitle(rootModel, freshCtx.doc),
        url: window.location.href,
        rootBlock
      };
    }

    // Fallback DOM mode
    const collector = createDomCollector();
    if (autoScroll) {
      await hydrateByScrolling(ctx, requestId, collector);
    } else {
      collector.collect(ctx.doc);
    }

    const rootBlock = collector.toRootBlock();
    // Convert any blob: image URLs while still in MAIN world
    for (const child of rootBlock.children) {
      if (child.type === 'image' && child.src && child.src.startsWith('blob:')) {
        const loaded = await tryFetchAsDataUrl(child.src);
        if (loaded) {
          child.dataUrl = loaded.dataUrl;
          child.mimeType = loaded.mimeType;
        }
      }
    }

    return {
      engine: 'dom',
      title: readDocTitle(null, ctx.doc),
      url: window.location.href,
      rootBlock
    };
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'to-page') return;

    const { requestId, action, payload } = msg;

    try {
      let result = null;
      if (action === 'INSPECT') {
        result = await handleInspect();
      } else if (action === 'EXTRACT') {
        result = await handleExtract(requestId, payload);
      } else if (action === 'FETCH_MEDIA') {
        const url = payload && payload.url;
        const loaded = await tryFetchAsDataUrl(url, 'include');
        result = loaded ? { ok: true, ...loaded } : { ok: false };
      } else {
        throw new Error(`Unknown bridge action: ${action}`);
      }

      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'from-page',
          type: 'RESPONSE',
          requestId,
          ok: true,
          payload: result
        },
        '*'
      );
    } catch (err) {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'from-page',
          type: 'RESPONSE',
          requestId,
          ok: false,
          error: err && err.message ? err.message : String(err)
        },
        '*'
      );
    }
  });
  // Expose read-only programmatic facade for OpenCLI / CDP / DevTools scripts
  Object.defineProperty(window, '__feishuExporter', {
    value: Object.freeze({
      version: '1.2.0',
      inspect: () => handleInspect(),
      extract: (options = {}) => handleExtract(`api-${Date.now()}`, options),
      fetchMedia: async (url) => {
        const loaded = await tryFetchAsDataUrl(url, 'include');
        return loaded ? { ok: true, ...loaded } : { ok: false };
      }
    }),
    writable: false,
    configurable: false
  });
})();
