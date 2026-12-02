/**
 * X Spam Reply Cleaner - Extension Service Worker (Manifest V3)
 */

importScripts('../shared/rules.js', '../shared/agent-bus-client.js');

const rulesEngine = globalThis.XCleanerRules || {};
const DEFAULT_SETTINGS = rulesEngine.DEFAULT_CLEANER_SETTINGS || {
  enabled: true,
  hideMode: 'collapse',
  autoBlock: true,
  autoBlockInterval: 3000,
  filterKeywords: true,
  filterHomophones: true,
  filterPureNumbers: true,
  filterMentionSpam: true,
  filterDuplicates: true,
  filterSimhash: true,
  filterHeuristics: true,
  packSettings: {},
  customKeywords: [],
  whitelist: [],
  blockedCount: 0
};

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const current = await chrome.storage.sync.get(null);
    const toSet = {};

    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (current[key] === undefined) {
        toSet[key] = value;
      }
    }

    if (Object.keys(toSet).length > 0) {
      await chrome.storage.sync.set(toSet);
    }
  } catch (err) {
    console.error("[X Cleaner SW] Error initializing defaults:", err);
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "INCREMENT_BLOCKED_COUNT") {
    const delta = typeof request.delta === "number" ? request.delta : 1;
    chrome.storage.sync.get(["blockedCount"]).then((data) => {
      const newCount = (data.blockedCount || 0) + delta;
      chrome.storage.sync.set({ blockedCount: newCount });
      sendResponse({ success: true, count: newCount });
    }).catch((err) => {
      sendResponse({ success: false, error: err.message });
    });
    return true;
  }

  if (request.type === "GET_SETTINGS") {
    chrome.storage.sync.get(null).then((settings) => {
      sendResponse({
        success: true,
        settings: {
          ...DEFAULT_SETTINGS,
          ...settings
        }
      });
    }).catch((err) => {
      sendResponse({ success: false, error: err.message });
    });
    return true;
  }
});

// ---- Unified Extension Command Bus Registration ----
if (globalThis.AgentBusClient) {
  const cleanerBus = globalThis.AgentBusClient.createAgentBusClient({
    extensionId: 'x-comment-cleaner',
    name: 'X 垃圾评论拦截助手 (X Spam Reply Cleaner)',
    commands: {
      'cleaner.get_settings': {
        description: '读取垃圾评论拦截助手当前规则开关、自定义关键词、白名单与拦截计数',
        paramsSchema: {},
        handler: async () => {
          const settings = await chrome.storage.sync.get(null);
          return { ...DEFAULT_SETTINGS, ...settings };
        }
      },
      'cleaner.update_settings': {
        description: '动态更新过滤开关、自定义关键词或白名单',
        paramsSchema: {
          enabled: 'boolean?',
          autoBlock: 'boolean?',
          hideMode: 'string?',
          customKeywords: 'string[]?',
          whitelist: 'string[]?'
        },
        handler: async (params) => {
          const patch = {};
          for (const key of Object.keys(DEFAULT_SETTINGS)) {
            if (params[key] !== undefined && key !== 'blockedCount') {
              patch[key] = params[key];
            }
          }
          if (Object.keys(patch).length > 0) {
            await chrome.storage.sync.set(patch);
          }
          const merged = { ...DEFAULT_SETTINGS, ...(await chrome.storage.sync.get(null)) };
          return { ok: true, updatedKeys: Object.keys(patch), settings: merged };
        }
      },
      'cleaner.enqueue_batch_block': {
        description: '向已打开的 X 标签页派发批量拉黑账号队列',
        paramsSchema: { handles: 'string[] (如 ["@bot1", "bot2"])' },
        handler: async (params) => {
          const handles = Array.isArray(params.handles) ? params.handles.filter(Boolean) : [];
          if (handles.length === 0) throw new Error('Missing non-empty array param: handles');
          const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
          if (tabs.length === 0) throw new Error('未找到已打开的 X (Twitter) 标签页');
          const targetTab = tabs.find((t) => t.active) || tabs[0];
          const res = await chrome.tabs.sendMessage(targetTab.id, {
            type: 'ENQUEUE_COMMUNITY_BATCH_BLOCK',
            handles
          });
          return { ok: true, tabId: targetTab.id, requested: handles.length, response: res || null };
        }
      }
    }
  });

  cleanerBus.start();
}
