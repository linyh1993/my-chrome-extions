/**
 * @file Omni Relay 后台服务工作进程 (Service Worker Entry)
 * 原生 ES Module 模式，组织生命周期、状态机与消息派发。
 */

import { SITES, matchSiteByUrl, getAllSiteUrlPatterns } from '../core/sites.js';
import { getSettings, getMetrics, saveSettings, resetMetrics } from '../core/storage.js';
import { CdpEngine } from '../core/cdp-engine.js';
import { createEnvelope, sendEnvelope, ping } from '../core/relay-client.js';
import { createAgentBusClient } from '../core/agent-bus-client.js';

const cdp = new CdpEngine();

async function isSiteNetworkEnabled(siteId) {
  const cfg = await getSettings();
  if (!cfg.enabled) return false;
  return cfg.sites?.[siteId]?.enabled !== false && cfg.sites?.[siteId]?.network !== false;
}

async function ensureTabAttached(tabId) {
  if (!tabId || cdp.isAttached(tabId)) return;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.url) return;

  const site = matchSiteByUrl(tab.url);
  if (!site) return;

  const enabled = await isSiteNetworkEnabled(site.id);
  if (!enabled) return;

  const cfg = await getSettings();
  await cdp.attach(tabId, site, cfg.endpointUrl, tab.url);
}

function scanAndSyncTabs() {
  getSettings().then((cfg) => {
    if (!cfg.enabled) return;
    chrome.tabs.query({ url: getAllSiteUrlPatterns() }, (tabs) => {
      if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
      for (const tab of tabs) {
        if (tab.id) ensureTabAttached(tab.id);
      }
    });
  });
}

// 1. 生命周期事件
chrome.runtime.onInstalled.addListener(() => {
  console.log('[OmniRelay] Service worker initialized.');
  scanAndSyncTabs();
});

chrome.runtime.onStartup.addListener(() => {
  scanAndSyncTabs();
});

// 2. CDP 调试器事件
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId) {
    cdp.handleEvent(source.tabId, method, params);
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId) {
    console.warn(`[OmniRelay] Debugger detached from tab ${source.tabId}, reason: ${reason}`);
    cdp.detach(source.tabId, { skipDebuggerApi: true });
    // 自愈看门狗：如果标签页仍在采集站点上，1.5 秒后自动重新挂载
    setTimeout(() => {
      ensureTabAttached(source.tabId);
    }, 1500);
  }
});

// 周期性健康巡检（看门狗），使用 chrome.alarms 确保 Service Worker 挂起后按期唤醒保持挂载
try {
  chrome.alarms.create('omni_watchdog', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'omni_watchdog') {
      scanAndSyncTabs();
    }
  });
} catch (e) {
  console.debug('[OmniRelay] alarms setup notice:', e);
}

setInterval(() => {
  scanAndSyncTabs();
}, 15000);

// 3. Tab 路由与激活监听
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab?.url) return;
  const site = matchSiteByUrl(tab.url);
  if (!site) {
    if (cdp.isAttached(tabId) || cdp.isAttaching(tabId)) {
      cdp.detach(tabId);
    }
  } else {
    ensureTabAttached(tabId);
  }
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  ensureTabAttached(activeInfo.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cdp.detach(tabId);
});

// 4. 存储响应式变更
chrome.storage.onChanged.addListener(async (changes) => {
  if (changes.omni_settings) {
    const nextCfg = changes.omni_settings.newValue;
    if (!nextCfg?.enabled) {
      for (const tabId of [...cdp.attachedTabs]) {
        cdp.detach(tabId);
      }
    } else {
      cdp.updateTabConfig(nextCfg.endpointUrl);
      scanAndSyncTabs();
    }
  }
});

// 5. 消息路由 (Popup & Content Script 通信)
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.action) return false;

  switch (msg.action) {
    case 'GET_STATUS': {
      (async () => {
        const [tabs, config, metrics] = await Promise.all([
          chrome.tabs.query({ active: true, currentWindow: true }),
          getSettings(),
          getMetrics()
        ]);

        const activeTab = tabs[0];
        let site = null;
        let isAttached = false;
        let isAttaching = false;
        let tabError = null;

        if (activeTab?.id && activeTab.url) {
          site = matchSiteByUrl(activeTab.url);
          isAttached = cdp.isAttached(activeTab.id);
          isAttaching = cdp.isAttaching(activeTab.id);
          tabError = cdp.getTabError(activeTab.id);

          if (site && config.enabled && config.sites?.[site.id]?.network) {
            ensureTabAttached(activeTab.id);
          }
        }

        sendResponse({
          ok: true,
          tabUrl: activeTab?.url || '',
          site,
          isAttached,
          isAttaching,
          tabError,
          config,
          metrics,
          sites: SITES
        });
      })();
      return true;
    }

    case 'SAVE_SETTINGS': {
      saveSettings(msg.settings).then((config) => sendResponse({ ok: true, config }));
      return true;
    }

    case 'RESET_METRICS': {
      resetMetrics().then((metrics) => sendResponse({ ok: true, metrics }));
      return true;
    }

    case 'PING_ENDPOINT': {
      ping(msg.endpointUrl).then(sendResponse);
      return true;
    }

    case 'DOM_EXTRACTED': {
      (async () => {
        const cfg = await getSettings();
        if (!cfg.enabled) {
          sendResponse({ ok: false, reason: 'global_disabled' });
          return;
        }

        const siteId = msg.siteId || 'reddit';
        if (cfg.sites?.[siteId]?.dom === false) {
          sendResponse({ ok: false, reason: 'site_dom_disabled' });
          return;
        }

        const envelope = createEnvelope({
          siteId,
          siteLabel: msg.siteLabel || siteId,
          channel: 'dom_extracted',
          action: msg.extractAction || 'batch_items',
          sourceUrl: sender.tab?.url || msg.sourceUrl || '',
          payload: msg.data
        });

        const res = await sendEnvelope(cfg.endpointUrl, envelope);
        sendResponse(res);
      })();
      return true;
    }

    default:
      return false;
  }
});

// 6. 统一 Agent 指令总线接入
const omniSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const omniBus = createAgentBusClient({
  extensionId: 'omni-relay',
  name: 'Omni Relay 多平台抓包中继器',
  getBaseUrl: async () => (await getSettings()).endpointUrl || 'http://127.0.0.1:9090',
  onConfigUpdate: async (cfg) => {
    const cur = await getSettings();
    const desired = Boolean(cfg.auto_report);
    if (cur.enabled !== desired) {
      await saveSettings({ ...cur, enabled: desired });
    }
  },
  commands: {
    'relay.status': {
      description: '查看 Omni Relay 配置、已挂载 CDP 抓包的标签页与采集指标',
      paramsSchema: {},
      handler: async () => {
        const [config, metrics, tabs] = await Promise.all([
          getSettings(),
          getMetrics(),
          chrome.tabs.query({ url: getAllSiteUrlPatterns() })
        ]);
        return {
          config,
          metrics,
          attachedTabIds: [...cdp.attachedTabs],
          matchingTabs: tabs.map((t) => ({
            tabId: t.id,
            title: t.title || '',
            url: t.url || '',
            attached: Boolean(t.id && cdp.isAttached(t.id))
          }))
        };
      }
    },
    'relay.set_enabled': {
      description: '启用或停用 Omni Relay 全局或指定站点采集开关',
      paramsSchema: { enabled: 'boolean?', site_id: 'string?', network: 'boolean?', dom: 'boolean?' },
      handler: async (params) => {
        const current = await getSettings();
        const next = { ...current, sites: { ...(current.sites || {}) } };
        if (typeof params.enabled === 'boolean' && !params.site_id) {
          next.enabled = params.enabled;
        }
        if (params.site_id) {
          const prevSite = next.sites[params.site_id] || { enabled: true, network: true, dom: true };
          next.sites[params.site_id] = {
            ...prevSite,
            ...(typeof params.enabled === 'boolean' ? { enabled: params.enabled } : {}),
            ...(typeof params.network === 'boolean' ? { network: params.network } : {}),
            ...(typeof params.dom === 'boolean' ? { dom: params.dom } : {})
          };
        }
        const saved = await saveSettings(next);
        return { ok: true, config: saved };
      }
    },
    'relay.attach_tabs': {
      description: '立即扫描所有已打开的 X / Reddit 标签页并挂载 CDP 流量抓包',
      paramsSchema: {},
      handler: async () => {
        const tabs = await chrome.tabs.query({ url: getAllSiteUrlPatterns() });
        for (const tab of tabs) {
          if (tab.id) await ensureTabAttached(tab.id);
        }
        return { scanned: tabs.length, attachedTabIds: [...cdp.attachedTabs] };
      }
    },
    'relay.open_and_capture': {
      description: '打开指定 X / Reddit 页面，挂载 CDP 流量抓包并等待流量中继到 omni-relay-server',
      paramsSchema: {
        url: 'string (X 或 Reddit URL)',
        wait_ms: 'number? (等待抓包毫秒数，默认 6000)',
        close_tab_after: 'boolean? (默认 false)'
      },
      handler: async (params, ctx) => {
        const url = String(params.url || '').trim();
        if (!url || !matchSiteByUrl(url)) {
          throw new Error('URL 不在 Omni Relay 支持的站点列表中 (X / Reddit)');
        }
        await ctx.reportProgress(15, `正在打开并挂载 CDP 抓包: ${url}`);
        const tab = await chrome.tabs.create({ url, active: false });
        try {
          await ensureTabAttached(tab.id);
          const waitMs = Math.max(1500, Math.min(30000, Number(params.wait_ms) || 6000));
          await ctx.reportProgress(50, `正在持续捕获页面网络流量 (${waitMs}ms)...`);
          await omniSleep(waitMs);
          return {
            tabId: tab.id,
            url,
            attached: cdp.isAttached(tab.id),
            metrics: await getMetrics()
          };
        } finally {
          if (params.close_tab_after) {
            try {
              cdp.detach(tab.id);
              await chrome.tabs.remove(tab.id);
            } catch (_) {
              // ignore
            }
          }
        }
      }
    },
    'relay.reset_metrics': {
      description: '重置 Omni Relay 采集指标计数器',
      paramsSchema: {},
      handler: async () => ({ metrics: await resetMetrics() })
    }
  }
});

omniBus.start();
