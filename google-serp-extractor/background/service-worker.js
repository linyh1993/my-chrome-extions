/**
 * Background Service Worker for Google SERP & SEO Extractor
 * Manifest V3 compliant
 * Handles badge updates and omni-relay-server synchronization
 */

try {
  importScripts('../shared/relay-client.js', '../shared/agent-bus-client.js');
} catch (e) {
  console.error('[GSE] Failed to import shared scripts in service worker:', e);
}

const STORAGE_KEYS = {
  ENDPOINT_URL: 'gse_relay_endpoint_url',
  AUTO_SYNC: 'gse_relay_auto_sync_enabled',
  LAST_SYNC: 'gse_relay_last_sync_info'
};

chrome.runtime.onInstalled.addListener(async () => {
  console.log('[GSE] Google SERP & SEO Extractor installed successfully.');
  // Set default settings if not configured
  const stored = await chrome.storage.local.get([STORAGE_KEYS.ENDPOINT_URL, STORAGE_KEYS.AUTO_SYNC]);
  if (!stored[STORAGE_KEYS.ENDPOINT_URL]) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.ENDPOINT_URL]: globalThis.GseRelayClient?.DEFAULT_RELAY_ENDPOINT || 'http://127.0.0.1:9090/relay',
      [STORAGE_KEYS.AUTO_SYNC]: false
    });
  }
});

// Listen for messages from content script or popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // 1. Badge update
  if (request.cmd === 'UPDATE_BADGE') {
    const tabId = sender.tab ? sender.tab.id : undefined;
    if (tabId) {
      const count = request.count || 0;
      const text = count > 0 ? String(count) : '';
      chrome.action.setBadgeText({ text, tabId });

      // Green if all ready, orange if pending
      const color = request.ready ? '#059669' : '#d97706';
      chrome.action.setBadgeBackgroundColor({ color, tabId });
    }
    sendResponse({ ok: true });
    return false;
  }

  // 2. Ping local omni-relay-server
  if (request.cmd === 'RELAY_PING') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(STORAGE_KEYS.ENDPOINT_URL);
        const endpoint = request.endpointUrl || stored[STORAGE_KEYS.ENDPOINT_URL] || 'http://127.0.0.1:9090/relay';
        const result = await globalThis.GseRelayClient.pingRelay(endpoint);
        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, message: err.message || 'Ping failed' });
      }
    })();
    return true; // async sendResponse
  }

  // 3. Send SERP data to omni-relay-server
  if (request.cmd === 'RELAY_SYNC_DATA') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get(STORAGE_KEYS.ENDPOINT_URL);
        const endpoint = request.endpointUrl || stored[STORAGE_KEYS.ENDPOINT_URL] || 'http://127.0.0.1:9090/relay';
        const sourceUrl = request.sourceUrl || (sender.tab ? sender.tab.url : '');
        const envelope = globalThis.GseRelayClient.createSerpEnvelope(request.data, { sourceUrl });
        const result = await globalThis.GseRelayClient.sendSerpEnvelope(endpoint, envelope);

        const syncInfo = {
          time: new Date().toISOString(),
          query: request.data?.query || '',
          itemCount: (request.data?.items || []).length,
          ok: result.ok,
          message: result.message || result.error || ''
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SYNC]: syncInfo });

        sendResponse(result);
      } catch (err) {
        sendResponse({ ok: false, error: err.message || 'Sync failed' });
      }
    })();
    return true; // async sendResponse
  }

  // 4. Get relay settings
  if (request.cmd === 'GET_RELAY_SETTINGS') {
    (async () => {
      try {
        const stored = await chrome.storage.local.get([
          STORAGE_KEYS.ENDPOINT_URL,
          STORAGE_KEYS.AUTO_SYNC,
          STORAGE_KEYS.LAST_SYNC
        ]);
        sendResponse({
          ok: true,
          endpointUrl: stored[STORAGE_KEYS.ENDPOINT_URL] || 'http://127.0.0.1:9090/relay',
          autoSync: Boolean(stored[STORAGE_KEYS.AUTO_SYNC]),
          lastSync: stored[STORAGE_KEYS.LAST_SYNC] || null
        });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  // 5. Save relay settings
  if (request.cmd === 'SAVE_RELAY_SETTINGS') {
    (async () => {
      try {
        const updates = {};
        if (typeof request.endpointUrl === 'string') {
          updates[STORAGE_KEYS.ENDPOINT_URL] = request.endpointUrl.trim();
        }
        if (typeof request.autoSync === 'boolean') {
          updates[STORAGE_KEYS.AUTO_SYNC] = request.autoSync;
        }
        await chrome.storage.local.set(updates);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
});

// ---- Unified Extension Command Bus Registration ----
if (globalThis.AgentBusClient) {
  const gseSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitForTabComplete(tabId, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.status === 'complete') return tab;
      await gseSleep(400);
    }
    throw new Error('等待 Google 搜索页面加载超时');
  }

  async function extractFromSerpTab(tabId, autoSync) {
    const res = await chrome.tabs.sendMessage(tabId, { cmd: 'TRIGGER_EXTRACT' });
    if (!res || !res.ok) {
      throw new Error((res && res.error) || '从 Google SERP 页面提取数据失败');
    }
    let syncResult = null;
    if (autoSync && res.data && globalThis.GseRelayClient) {
      const stored = await chrome.storage.local.get(STORAGE_KEYS.ENDPOINT_URL);
      const endpoint = stored[STORAGE_KEYS.ENDPOINT_URL] || 'http://127.0.0.1:9090/relay';
      const tab = await chrome.tabs.get(tabId);
      const envelope = globalThis.GseRelayClient.createSerpEnvelope(res.data, { sourceUrl: tab?.url || '' });
      syncResult = await globalThis.GseRelayClient.sendSerpEnvelope(endpoint, envelope);
    }
    return { tabId, data: res.data, synced: syncResult };
  }

  const gseBus = globalThis.AgentBusClient.createAgentBusClient({
    extensionId: 'google-serp-extractor',
    name: 'Google SERP & SEO 扩展数据提取器',
    getBaseUrl: async () => {
      const stored = await chrome.storage.local.get(STORAGE_KEYS.ENDPOINT_URL);
      return stored[STORAGE_KEYS.ENDPOINT_URL] || 'http://127.0.0.1:9090';
    },
    onConfigUpdate: async (cfg) => {
      await chrome.storage.local.set({ [STORAGE_KEYS.AUTO_SYNC]: Boolean(cfg.auto_report) });
    },
    commands: {
      'serp.list_tabs': {
        description: '列出当前已打开的所有 Google 搜索标签页',
        paramsSchema: {},
        handler: async () => {
          const tabs = await chrome.tabs.query({ url: ['*://*.google.com/search*', '*://*.google.com.hk/search*'] });
          return tabs.map((t) => ({ tabId: t.id, title: t.title || '', url: t.url || '', active: Boolean(t.active) }));
        }
      },
      'serp.extract_active': {
        description: '提取当前活跃（或指定 tab_id）Google 搜索页的 SERP + AITDK/KE SEO 指标',
        paramsSchema: { tab_id: 'number?', auto_sync: 'boolean? (默认 false)' },
        handler: async (params) => {
          let tabId = params.tab_id;
          if (!tabId) {
            const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
            if (!active || !active.id) throw new Error('未找到活跃标签页');
            tabId = active.id;
          }
          return await extractFromSerpTab(tabId, Boolean(params.auto_sync));
        }
      },
      'serp.search_and_extract': {
        description: '在后台打开 Google 搜索词，等待 AITDK / Keywords Everywhere 指标注入后提取结果',
        paramsSchema: {
          query: 'string (搜索关键词)',
          domain: 'string? (默认 www.google.com)',
          gl: 'string? (国家代码如 us)',
          hl: 'string? (语言代码如 en)',
          wait_ms: 'number? (等待扩展指标注入毫秒数，默认 8000)',
          auto_sync: 'boolean? (默认 true)',
          close_tab_after: 'boolean? (默认 false)'
        },
        handler: async (params, ctx) => {
          const query = String(params.query || '').trim();
          if (!query) throw new Error('Missing required param: query');
          const domain = String(params.domain || 'www.google.com').replace(/[^a-z0-9.-]/gi, '');
          const url = new URL(`https://${domain}/search`);
          url.searchParams.set('q', query);
          if (params.gl) url.searchParams.set('gl', String(params.gl));
          if (params.hl) url.searchParams.set('hl', String(params.hl));

          await ctx.reportProgress(15, `正在后台打开 Google 搜索: ${query}`);
          const tab = await chrome.tabs.create({ url: url.toString(), active: false });
          try {
            await waitForTabComplete(tab.id, 20000);
            const waitMs = Math.max(1500, Math.min(30000, Number(params.wait_ms) || 8000));
            await ctx.reportProgress(45, `等待 AITDK / Keywords Everywhere 注入 (${waitMs}ms)...`);
            await gseSleep(waitMs);
            await ctx.reportProgress(80, '正在提取 SERP 与 SEO 指标...');
            return await extractFromSerpTab(tab.id, params.auto_sync !== false);
          } finally {
            if (params.close_tab_after) {
              try {
                await chrome.tabs.remove(tab.id);
              } catch (_) {
                // ignore
              }
            }
          }
        }
      }
    }
  });

  gseBus.start();
}
