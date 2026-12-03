/**
 * Feishu Doc Exporter - Options & Direct-Export Runner Page
 * Runs in a full extension tab so showDirectoryPicker / permission prompts
 * never suffer from popup auto-close.
 */

const FsStore = globalThis.FeishuFsStore;

const els = {
  runnerCard: document.getElementById('runner-card'),
  runnerTitle: document.getElementById('runner-title'),
  runnerActions: document.getElementById('runner-actions'),
  btnBackTab: document.getElementById('btn-back-tab'),
  btnRunnerAuth: document.getElementById('btn-runner-auth'),
  btnRunnerDownloads: document.getElementById('btn-runner-downloads'),
  runnerProgressBox: document.getElementById('runner-progress-box'),
  runnerProgressBar: document.getElementById('runner-progress-bar'),
  runnerProgressText: document.getElementById('runner-progress-text'),
  runnerStatus: document.getElementById('runner-status'),

  dirPermBadge: document.getElementById('dir-perm-badge'),
  dirNameDisplay: document.getElementById('dir-name-display'),
  btnPickDir: document.getElementById('btn-pick-dir'),
  btnGrantDir: document.getElementById('btn-grant-dir'),
  btnClearDir: document.getElementById('btn-clear-dir'),

  relayBadge: document.getElementById('relay-badge'),
  optRelayEnabled: document.getElementById('opt-relay-enabled'),
  inputRelayUrl: document.getElementById('input-relay-url'),
  inputRelayDir: document.getElementById('input-relay-dir'),
  btnSaveRelay: document.getElementById('btn-save-relay'),
  btnTestRelay: document.getElementById('btn-test-relay'),
  btnPollRelay: document.getElementById('btn-poll-relay'),

  inputDownloadSubdir: document.getElementById('input-download-subdir'),
  btnSaveSubdir: document.getElementById('btn-save-subdir'),

  optCreateSubfolder: document.getElementById('opt-create-subfolder'),
  optAutoScroll: document.getElementById('opt-auto-scroll'),
  optIncludeImages: document.getElementById('opt-include-images'),
  optFrontmatter: document.getElementById('opt-frontmatter'),
  optFloatingBtn: document.getElementById('opt-floating-btn'),
  settingsToast: document.getElementById('settings-toast')
};

let currentHandle = null;
let currentPerm = 'denied';
let currentSettings = {};
let runTabId = null;

function showToast(text, type) {
  els.settingsToast.textContent = text;
  els.settingsToast.className = `status-msg ${type || 'success'}`;
  setTimeout(() => {
    els.settingsToast.classList.add('hidden');
  }, 3500);
}

function showRunnerStatus(text, type) {
  els.runnerStatus.textContent = text;
  els.runnerStatus.className = `status-msg ${type}`;
}

function showRunnerProgress(percent, text) {
  els.runnerProgressBox.classList.remove('hidden');
  els.runnerProgressBar.style.width = `${Math.max(4, Math.min(100, Number(percent) || 0))}%`;
  els.runnerProgressText.textContent = text || '处理中...';
}

function renderDirState() {
  if (!currentHandle) {
    els.dirNameDisplay.textContent = '尚未绑定本地目录（当前使用 Chrome 下载子目录）';
    els.dirPermBadge.textContent = '未绑定';
    els.dirPermBadge.className = 'badge badge-muted';
    els.btnGrantDir.classList.add('hidden');
    els.btnClearDir.classList.add('hidden');
    return;
  }

  els.dirNameDisplay.textContent = `📂 已绑定目录：${currentHandle.name}`;
  els.btnClearDir.classList.remove('hidden');

  if (currentPerm === 'granted') {
    els.dirPermBadge.textContent = '已授权读写';
    els.dirPermBadge.className = 'badge badge-ok';
    els.btnGrantDir.classList.add('hidden');
  } else {
    els.dirPermBadge.textContent = '需点击授权';
    els.dirPermBadge.className = 'badge badge-warn';
    els.btnGrantDir.classList.remove('hidden');
  }
}

async function checkRelayHealth(silent) {
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'RELAY_HEALTH',
      relayBaseUrl: els.inputRelayUrl.value.trim()
    });
    if (res && res.ok) {
      const queued = (res.data && res.data.queued_commands) || 0;
      const wsTag = res.wsConnected ? 'WS 在线' : '在线';
      els.relayBadge.textContent = queued > 0 ? `${wsTag} · 队列 ${queued}` : wsTag;
      els.relayBadge.className = 'badge badge-ok';
      if (!silent) showToast(`已连接本地中继（${res.baseUrl}，${wsTag}）`, 'success');
      return true;
    }
  } catch (_) {
    // offline
  }
  els.relayBadge.textContent = '未启动';
  els.relayBadge.className = 'badge badge-muted';
  if (!silent) showToast('未能连接到本地中继，请确认 D:\\omni-relay-server 已在 9090 端口运行', 'error');
  return false;
}

async function loadState() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  currentSettings = (res && res.settings) || {};

  els.optRelayEnabled.checked = currentSettings.relayEnabled !== false;
  els.inputRelayUrl.value = currentSettings.relayBaseUrl || 'http://127.0.0.1:9090';
  els.inputRelayDir.value = currentSettings.relayOutputDir || 'D:\\feishu-doc\\exports';

  els.inputDownloadSubdir.value = currentSettings.downloadSubdir || 'feishu-exports';
  els.optCreateSubfolder.checked = currentSettings.createSubfolder !== false;
  els.optAutoScroll.checked = currentSettings.autoScroll !== false;
  els.optIncludeImages.checked = currentSettings.includeImages !== false;
  els.optFrontmatter.checked = currentSettings.includeFrontmatter !== false;
  els.optFloatingBtn.checked = currentSettings.showFloatingButton !== false;

  try {
    currentHandle = await FsStore.loadDirectoryHandle();
    currentPerm = currentHandle ? await FsStore.getDirectoryPermission(currentHandle) : 'denied';
  } catch (err) {
    console.error('[Options] loadDirectoryHandle error:', err);
    currentHandle = null;
    currentPerm = 'denied';
  }
  renderDirState();
  await checkRelayHealth(true);
}

async function savePreferences() {
  const patch = {
    relayEnabled: els.optRelayEnabled.checked,
    relayBaseUrl: els.inputRelayUrl.value.trim() || 'http://127.0.0.1:9090',
    relayOutputDir: els.inputRelayDir.value.trim() || 'D:\\feishu-doc\\exports',
    createSubfolder: els.optCreateSubfolder.checked,
    autoScroll: els.optAutoScroll.checked,
    includeImages: els.optIncludeImages.checked,
    includeFrontmatter: els.optFrontmatter.checked,
    showFloatingButton: els.optFloatingBtn.checked,
    downloadSubdir: FsStore.sanitizeSubdir(els.inputDownloadSubdir.value, 'feishu-exports'),
    exportDirName: currentHandle ? currentHandle.name : ''
  };
  els.inputDownloadSubdir.value = patch.downloadSubdir;
  const res = await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: patch });
  if (res && res.ok) {
    currentSettings = res.settings;
    showToast('设置已保存', 'success');
  }
}

async function pickDirectory() {
  if (typeof window.showDirectoryPicker !== 'function') {
    showToast('当前浏览器不支持 File System Access API，请使用 Chrome 114+', 'error');
    return false;
  }
  try {
    const handle = await window.showDirectoryPicker({
      id: 'feishu-doc-exporter-dir',
      mode: 'readwrite'
    });
    await FsStore.saveDirectoryHandle(handle);
    currentHandle = handle;
    currentPerm = await FsStore.getDirectoryPermission(handle);
    await chrome.runtime.sendMessage({
      type: 'SAVE_SETTINGS',
      settings: { exportDirName: handle.name }
    });
    renderDirState();
    showToast(`已绑定默认导出目录：${handle.name}（免解压直存）`, 'success');
    return true;
  } catch (err) {
    if (err && err.name === 'AbortError') return false;
    showToast(`选择目录失败：${err && err.message ? err.message : String(err)}`, 'error');
    return false;
  }
}

async function grantDirectory() {
  if (!currentHandle) return false;
  const perm = await FsStore.requestDirectoryPermission(currentHandle);
  currentPerm = perm;
  renderDirState();
  if (perm === 'granted') {
    showToast(`目录 ${currentHandle.name} 已授权，本次浏览器会话内可直接一键写入`, 'success');
    return true;
  }
  showToast('未获得目录读写权限', 'error');
  return false;
}

async function clearDirectory() {
  await FsStore.clearDirectoryHandle();
  currentHandle = null;
  currentPerm = 'denied';
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTINGS',
    settings: { exportDirName: '' }
  });
  renderDirState();
  showToast('已清除自定义本地目录绑定', 'success');
}

async function executeRunnerExport(useHandle) {
  if (runTabId === null) return;
  els.runnerActions.classList.add('hidden');
  els.runnerStatus.classList.add('hidden');
  showRunnerProgress(5, '正在连接飞书文档并导出...');

  try {
    const result = await FsStore.runDirectExport(runTabId, {
      dirHandle: useHandle ? currentHandle : null,
      autoScroll: els.optAutoScroll.checked,
      includeImages: els.optIncludeImages.checked,
      includeFrontmatter: els.optFrontmatter.checked,
      createSubfolder: els.optCreateSubfolder.checked,
      downloadSubdir: FsStore.sanitizeSubdir(els.inputDownloadSubdir.value, 'feishu-exports'),
      onProgress: (pct, text) => showRunnerProgress(pct, text)
    });

    const imgNote = result.imagesTotal > 0
      ? ` · 图片 ${result.imagesDownloaded}/${result.imagesTotal}${result.imagesFailed > 0 ? `（${result.imagesFailed} 失败）` : ''}`
      : '';
    showRunnerStatus(`✅ 已直接导出（免解压）：${result.savedPath}${imgNote}`, 'success');
  } catch (err) {
    showRunnerStatus(`导出失败：${err && err.message ? err.message : String(err)}`, 'error');
    els.runnerActions.classList.remove('hidden');
  }
}

async function initRunnerIfRequested() {
  const params = new URLSearchParams(window.location.search);
  const rawTabId = params.get('runTabId');
  if (!rawTabId) return;

  runTabId = Number.parseInt(rawTabId, 10);
  if (!Number.isFinite(runTabId)) return;

  els.runnerCard.classList.remove('hidden');
  els.btnBackTab.classList.remove('hidden');

  try {
    const tab = await chrome.tabs.get(runTabId);
    els.runnerTitle.textContent = tab.title || `飞书标签页 #${runTabId}`;
  } catch (_) {
    els.runnerTitle.textContent = '源飞书标签页已关闭';
    showRunnerStatus('未找到源标签页，请回到飞书文档重新点击导出。', 'error');
    return;
  }

  if (currentHandle && currentPerm === 'granted') {
    await executeRunnerExport(true);
    return;
  }

  els.runnerActions.classList.remove('hidden');
  if (currentHandle) {
    els.btnRunnerAuth.textContent = `🔓 授权并立即导出到「${currentHandle.name}」（免解压）`;
  } else {
    els.btnRunnerAuth.textContent = '📂 选择本地目录（如 D:\\feishu-doc\\exports）并立即导出';
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'EXPORT_PROGRESS' && !els.runnerCard.classList.contains('hidden')) {
    showRunnerProgress(msg.percent, msg.detail);
  }
});

els.btnPickDir.addEventListener('click', pickDirectory);
els.btnGrantDir.addEventListener('click', grantDirectory);
els.btnClearDir.addEventListener('click', clearDirectory);
els.btnSaveSubdir.addEventListener('click', savePreferences);

els.btnSaveRelay.addEventListener('click', async () => {
  await savePreferences();
  await checkRelayHealth(false);
});
els.btnTestRelay.addEventListener('click', () => checkRelayHealth(false));
els.btnPollRelay.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'RELAY_POLL_NOW' });
  if (res && res.ok) {
    showToast(`队列轮询完成（处理 ${res.processed || 0} 个任务）`, 'success');
  } else {
    showToast(`轮询失败：${(res && res.error) || '未知错误'}`, 'error');
  }
  await checkRelayHealth(true);
});
els.optRelayEnabled.addEventListener('change', savePreferences);

els.optCreateSubfolder.addEventListener('change', savePreferences);
els.optAutoScroll.addEventListener('change', savePreferences);
els.optIncludeImages.addEventListener('change', savePreferences);
els.optFrontmatter.addEventListener('change', savePreferences);
els.optFloatingBtn.addEventListener('change', savePreferences);

els.btnBackTab.addEventListener('click', async () => {
  if (runTabId === null) return;
  try {
    await chrome.tabs.update(runTabId, { active: true });
    window.close();
  } catch (_) {
    window.close();
  }
});

els.btnRunnerAuth.addEventListener('click', async () => {
  if (currentHandle) {
    const granted = await grantDirectory();
    if (granted) {
      await executeRunnerExport(true);
    }
  } else {
    const picked = await pickDirectory();
    if (picked) {
      await executeRunnerExport(true);
    }
  }
});

els.btnRunnerDownloads.addEventListener('click', async () => {
  await executeRunnerExport(false);
});

(async () => {
  await loadState();
  await initRunnerIfRequested();
})();
