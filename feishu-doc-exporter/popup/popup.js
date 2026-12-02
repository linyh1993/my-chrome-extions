/**
 * Feishu Doc Exporter - Popup Controller
 */

const FEISHU_HOST_RE = /^https:\/\/([^/]+\.)?(feishu\.cn|larkoffice\.com|larksuite\.com)\//i;

const els = {
  engineBadge: document.getElementById('engine-badge'),
  docTitle: document.getElementById('doc-title'),
  docMeta: document.getElementById('doc-meta'),
  optAutoScroll: document.getElementById('opt-auto-scroll'),
  optIncludeImages: document.getElementById('opt-include-images'),
  optFrontmatter: document.getElementById('opt-frontmatter'),
  optFloatingBtn: document.getElementById('opt-floating-btn'),
  btnExportZip: document.getElementById('btn-export-zip'),
  btnExportMdEmbed: document.getElementById('btn-export-md-embed'),
  btnExportMd: document.getElementById('btn-export-md'),
  btnCopyMd: document.getElementById('btn-copy-md'),
  btnExportJson: document.getElementById('btn-export-json'),
  progressBox: document.getElementById('progress-box'),
  progressBar: document.getElementById('progress-bar'),
  progressText: document.getElementById('progress-text'),
  statusMsg: document.getElementById('status-msg')
};

const actionButtons = [
  els.btnExportZip,
  els.btnExportMdEmbed,
  els.btnExportMd,
  els.btnCopyMd,
  els.btnExportJson
];

let currentTabId = null;

function setButtonsEnabled(enabled) {
  for (const btn of actionButtons) {
    btn.disabled = !enabled;
  }
}

function showStatus(text, type) {
  els.statusMsg.textContent = text;
  els.statusMsg.className = `status-msg ${type}`;
}

function clearStatus() {
  els.statusMsg.textContent = '';
  els.statusMsg.className = 'status-msg hidden';
}

function showProgress(percent, text) {
  els.progressBox.classList.remove('hidden');
  els.progressBar.style.width = `${Math.max(4, Math.min(100, Number(percent) || 0))}%`;
  els.progressText.textContent = text || '处理中...';
}

function hideProgress() {
  els.progressBox.classList.add('hidden');
}

function getSelectedOptions() {
  return {
    autoScroll: els.optAutoScroll.checked,
    includeImages: els.optIncludeImages.checked,
    includeFrontmatter: els.optFrontmatter.checked,
    showFloatingButton: els.optFloatingBtn.checked
  };
}

async function loadSettings() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (res && res.ok && res.settings) {
      els.optAutoScroll.checked = res.settings.autoScroll !== false;
      els.optIncludeImages.checked = res.settings.includeImages !== false;
      els.optFrontmatter.checked = res.settings.includeFrontmatter !== false;
      els.optFloatingBtn.checked = res.settings.showFloatingButton !== false;
    }
  } catch (err) {
    console.error('[Popup] loadSettings error:', err);
  }
}

async function saveSettings() {
  const settings = getSelectedOptions();
  try {
    await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings });
    if (currentTabId !== null) {
      await chrome.tabs.sendMessage(currentTabId, {
        type: 'TOGGLE_FLOATING_BUTTON',
        show: settings.showFloatingButton
      });
    }
  } catch (_) {
    // ignore if tab has no content script
  }
}

async function ensureInjected(tabId) {
  try {
    const probe = await chrome.tabs.sendMessage(tabId, { type: 'INSPECT_DOC' });
    return probe;
  } catch (_) {
    // Tab was already open before extension load — inject on demand without forcing page reload!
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

async function inspectActiveTab() {
  setButtonsEnabled(false);
  clearStatus();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !tab.url) {
      els.docTitle.textContent = '无法读取当前标签页';
      els.docMeta.textContent = '请先切换到飞书文档页面';
      els.engineBadge.textContent = '未连接';
      els.engineBadge.className = 'badge badge-muted';
      return;
    }

    if (!FEISHU_HOST_RE.test(tab.url)) {
      els.docTitle.textContent = '当前页面不是飞书 / Lark 文档';
      els.docMeta.textContent = '支持 *.feishu.cn / *.larkoffice.com / *.larksuite.com';
      els.engineBadge.textContent = '非飞书页';
      els.engineBadge.className = 'badge badge-muted';
      return;
    }

    currentTabId = tab.id;
    const res = await ensureInjected(tab.id);
    if (!res || !res.ok || !res.info || !res.info.supported) {
      els.docTitle.textContent = tab.title || '飞书页面';
      els.docMeta.textContent = '未检测到已渲染的文档块，请等待页面加载完成或刷新重试。';
      els.engineBadge.textContent = '未就绪';
      els.engineBadge.className = 'badge badge-warn';
      return;
    }

    const info = res.info;
    els.docTitle.textContent = info.title || '未命名飞书文档';
    const pendingHint = info.pendingCount > 0 ? ` · 待滚动加载 ${info.pendingCount} 块` : '';
    els.docMeta.textContent = `已识别 ${info.blockCount} 个内容块 · ${info.imageCount} 张图片/画板${pendingHint}`;

    if (info.engine === 'pagemain') {
      els.engineBadge.textContent = '模型引擎';
      els.engineBadge.className = 'badge badge-ok';
    } else {
      els.engineBadge.textContent = 'DOM 引擎';
      els.engineBadge.className = 'badge badge-warn';
    }
    setButtonsEnabled(true);
  } catch (err) {
    els.docTitle.textContent = '页面连接失败';
    els.docMeta.textContent = err && err.message ? err.message : '请刷新飞书页面后重试';
    els.engineBadge.textContent = '异常';
    els.engineBadge.className = 'badge badge-warn';
  }
}

async function triggerExport(mode) {
  if (currentTabId === null) return;
  clearStatus();
  setButtonsEnabled(false);
  showProgress(8, '正在启动导出...');

  try {
    const opts = getSelectedOptions();
    const res = await chrome.tabs.sendMessage(currentTabId, {
      type: 'RUN_EXPORT',
      options: {
        mode,
        autoScroll: opts.autoScroll,
        includeImages: opts.includeImages,
        includeFrontmatter: opts.includeFrontmatter
      }
    });

    hideProgress();
    if (res && res.ok) {
      const imgInfo = res.imagesTotal > 0
        ? `（图片 ${res.imagesDownloaded}/${res.imagesTotal}${res.imagesFailed > 0 ? `，${res.imagesFailed} 失败` : ''}）`
        : '';
      const msg = mode === 'copy'
        ? `已复制 Markdown 到剪贴板（${res.stats ? res.stats.blocks : 0} 个块）`
        : `导出完成：${res.filename || res.title}${imgInfo}`;
      showStatus(msg, 'success');
    } else {
      showStatus(`导出失败：${(res && res.error) || '未知错误'}`, 'error');
    }
  } catch (err) {
    hideProgress();
    showStatus(`导出失败：${err && err.message ? err.message : String(err)}`, 'error');
  } finally {
    setButtonsEnabled(true);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'EXPORT_PROGRESS') {
    showProgress(msg.percent, msg.detail);
  }
});

els.optAutoScroll.addEventListener('change', saveSettings);
els.optIncludeImages.addEventListener('change', saveSettings);
els.optFrontmatter.addEventListener('change', saveSettings);
els.optFloatingBtn.addEventListener('change', saveSettings);

els.btnExportZip.addEventListener('click', () => triggerExport('zip'));
els.btnExportMdEmbed.addEventListener('click', () => triggerExport('markdown-embed'));
els.btnExportMd.addEventListener('click', () => triggerExport('markdown'));
els.btnCopyMd.addEventListener('click', () => triggerExport('copy'));
els.btnExportJson.addEventListener('click', () => triggerExport('json'));

(async () => {
  await loadSettings();
  await inspectActiveTab();
})();
