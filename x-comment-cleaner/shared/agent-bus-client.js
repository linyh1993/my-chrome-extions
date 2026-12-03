/**
 * Unified IoT-Style Agent Bus Client for Chrome MV3 Extensions (Classic Service Worker / UMD).
 *
 * Full-duplex WebSocket channel (ws://127.0.0.1:9090/api/v1/extensions/ws) + HTTP fallback:
 *   - Multi-Profile Isolation: generates a stable per-profile `instance_id` persisted in each
 *     Chrome profile's isolated chrome.storage.local (safe even when multiple Chrome profiles
 *     load the same unpacked directory with identical chrome.runtime.id).
 *   - Dynamic Commands: supports runtime `registerCommand()` / `unregisterCommand()` with live
 *     `capabilities.update` push + optional `onUnknownCommand` wildcard handler.
 *   - IoT Control vs. Auto-Report: WebSocket control channel & heartbeat stay ALWAYS ON;
 *     server-pushed `config.push` controls `auto_report`, `label`, `heartbeat_interval_sec`, `extra`.
 */
(function initAgentBusClient(root) {
  'use strict';

  const DEFAULT_BASE_URL = 'http://127.0.0.1:9090';
  const LOCK_STALE_MS = 240000;
  const MAX_WS_RESULT_CHARS = 256 * 1024;
  const DEFAULT_DEVICE_CONFIG = {
    auto_report: false,
    heartbeat_interval_sec: 20,
    label: '',
    extra: {}
  };

  function normalizeBaseUrl(raw) {
    const cleaned = String(raw || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cleaned)) return DEFAULT_BASE_URL;
    return cleaned.replace(/\/relay$/i, '');
  }

  function toWebSocketUrl(httpBaseUrl, token) {
    const wsBase = normalizeBaseUrl(httpBaseUrl)
      .replace(/^https:\/\//i, 'wss://')
      .replace(/^http:\/\//i, 'ws://');
    const url = `${wsBase}/api/v1/extensions/ws`;
    return token ? `${url}?token=${encodeURIComponent(token)}` : url;
  }

  function randomHex(bytesLen) {
    const n = bytesLen || 4;
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const arr = new Uint8Array(n);
      crypto.getRandomValues(arr);
      return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    let out = '';
    for (let i = 0; i < n * 2; i++) {
      out += Math.floor(Math.random() * 16).toString(16);
    }
    return out;
  }

  function buildCommandSpecs(commandsMap) {
    const specs = [];
    for (const [name, entry] of Object.entries(commandsMap || {})) {
      if (!entry) continue;
      if (typeof entry === 'function') {
        specs.push({ name, description: '', params_schema: {} });
      } else if (typeof entry.handler === 'function') {
        specs.push({
          name,
          description: String(entry.description || ''),
          params_schema: entry.paramsSchema && typeof entry.paramsSchema === 'object' ? entry.paramsSchema : {}
        });
      }
    }
    return specs;
  }

  // ---- Built-in Kernel Liveness Primitive (pure IoT transport kernel; no general RPA bloat) ----

  function buildKernelPrimitives(extensionId, getInstanceId, getDeviceConfig) {
    return {
      'sys.ping': {
        description: 'IoT kernel liveness check returning instance_id, extension_id, and device config',
        paramsSchema: {},
        handler: async () => ({
          ok: true,
          extension_id: extensionId,
          instance_id: await getInstanceId(),
          config: await getDeviceConfig(),
          ts: new Date().toISOString()
        })
      }
    };
  }

  function resolveHandler(commandsMap, commandName) {
    const entry = commandsMap && commandsMap[commandName];
    if (!entry) return null;
    if (typeof entry === 'function') return entry;
    if (typeof entry.handler === 'function') return entry.handler;
    return null;
  }

  async function requestJson(baseUrl, path, method, body, timeoutMs = 15000, token = '') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['X-Relay-Token'] = token;
      const opts = { method: method || 'GET', headers, signal: controller.signal };
      if (body !== undefined) opts.body = JSON.stringify(body);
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

  function createAgentBusClient(config) {
    if (!config || !config.extensionId) {
      throw new Error('AgentBusClient requires extensionId');
    }

    const extensionId = String(config.extensionId);
    const name = String(config.name || extensionId);
    const version = String(
      config.version ||
      (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest().version
        : '1.0.0')
    );
    const commands = {};
    const alarmName = `agent-bus-watchdog:${extensionId}`;
    const lockKey = `agentBusLock:${extensionId}`;
    const configStorageKey = `agentBusConfig:${extensionId}`;
    const instanceStorageKey = `agentBusInstanceId:${extensionId}`;
    const periodInMinutes = typeof config.periodInMinutes === 'number' ? config.periodInMinutes : 0.5;
    const longPollSeconds = typeof config.longPollSeconds === 'number' ? config.longPollSeconds : 8;
    const WebSocketCtor = config.WebSocketCtor || (typeof WebSocket !== 'undefined' ? WebSocket : null);

    let ws = null;
    let connectInFlight = null;
    let heartbeatTimer = null;
    let reconnectTimer = null;
    let reconnectDelayMs = 2000;
    let cachedInstanceId = config.instanceId ? String(config.instanceId) : '';
    let cachedConfig = {
      ...DEFAULT_DEVICE_CONFIG,
      label: config.label ? String(config.label) : ''
    };
    let activeRuntime = { baseUrl: DEFAULT_BASE_URL, token: '' };

    if (config.includeKernelPrimitives !== false) {
      Object.assign(commands, buildKernelPrimitives(extensionId, getOrCreateInstanceId, loadDeviceConfig));
    }
    Object.assign(commands, config.commands || {});

    async function getRuntimeConfig() {
      const baseUrl = normalizeBaseUrl(
        typeof config.getBaseUrl === 'function' ? await config.getBaseUrl() : DEFAULT_BASE_URL
      );
      const token = typeof config.getToken === 'function' ? String((await config.getToken()) || '') : '';
      activeRuntime = { baseUrl, token };
      return { baseUrl, token };
    }

    async function getOrCreateInstanceId() {
      if (cachedInstanceId) return cachedInstanceId;
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        try {
          const data = await chrome.storage.local.get(instanceStorageKey);
          if (data && typeof data[instanceStorageKey] === 'string' && data[instanceStorageKey].trim()) {
            cachedInstanceId = data[instanceStorageKey].trim();
            return cachedInstanceId;
          }
        } catch (_) {
          // ignore
        }
      }
      cachedInstanceId = `${extensionId}@inst-${randomHex(4)}`;
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        try {
          await chrome.storage.local.set({ [instanceStorageKey]: cachedInstanceId });
        } catch (_) {
          // ignore
        }
      }
      return cachedInstanceId;
    }

    async function loadDeviceConfig() {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        try {
          const data = await chrome.storage.local.get(configStorageKey);
          if (data && data[configStorageKey]) {
            cachedConfig = { ...DEFAULT_DEVICE_CONFIG, ...data[configStorageKey] };
          }
        } catch (_) {
          // ignore
        }
      }
      return { ...cachedConfig };
    }

    async function applyServerConfig(nextConfig) {
      if (!nextConfig || typeof nextConfig !== 'object') return cachedConfig;
      const merged = {
        auto_report: Boolean(nextConfig.auto_report),
        heartbeat_interval_sec: Math.max(5, Math.min(120, Number(nextConfig.heartbeat_interval_sec) || 20)),
        label: nextConfig.label !== undefined ? String(nextConfig.label || '') : (cachedConfig.label || ''),
        extra: nextConfig.extra && typeof nextConfig.extra === 'object' ? { ...nextConfig.extra } : {}
      };
      const prevHeartbeat = cachedConfig.heartbeat_interval_sec;
      cachedConfig = merged;

      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        try {
          await chrome.storage.local.set({ [configStorageKey]: merged });
        } catch (_) {
          // ignore
        }
      }

      if (ws && ws.readyState === 1 && prevHeartbeat !== merged.heartbeat_interval_sec) {
        startHeartbeatTimer();
      }

      if (typeof config.onConfigUpdate === 'function') {
        try {
          await config.onConfigUpdate(merged);
        } catch (_) {
          // keep control channel resilient
        }
      }
      return merged;
    }

    function isWsOpen() {
      return Boolean(ws && ws.readyState === 1);
    }

    function sendWsFrame(frame) {
      if (!isWsOpen()) return false;
      try {
        ws.send(JSON.stringify(frame));
        return true;
      } catch (_) {
        return false;
      }
    }

    function pushCapabilitiesUpdate() {
      return sendWsFrame({
        type: 'capabilities.update',
        commands: buildCommandSpecs(commands)
      });
    }

    function registerCommand(commandName, specOrHandler) {
      if (!commandName || !specOrHandler) {
        throw new Error('registerCommand requires commandName and handler/spec');
      }
      commands[String(commandName)] = specOrHandler;
      pushCapabilitiesUpdate();
      return buildCommandSpecs(commands);
    }

    function unregisterCommand(commandName) {
      delete commands[String(commandName)];
      pushCapabilitiesUpdate();
      return buildCommandSpecs(commands);
    }

    function stopHeartbeatTimer() {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }

    function startHeartbeatTimer() {
      stopHeartbeatTimer();
      const intervalMs = Math.max(5, Math.min(120, cachedConfig.heartbeat_interval_sec || 20)) * 1000;
      heartbeatTimer = setInterval(() => {
        if (!sendWsFrame({ type: 'ping', ts: new Date().toISOString() })) {
          stopHeartbeatTimer();
        }
      }, intervalMs);
    }

    function scheduleReconnect() {
      if (reconnectTimer !== null) return;
      const delay = reconnectDelayMs;
      reconnectDelayMs = Math.min(20000, Math.round(reconnectDelayMs * 1.8));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectWs();
      }, delay);
    }

    async function reportProgress(baseUrl, token, commandId, percent, detail, preferWs) {
      const pct = Math.max(0, Math.min(100, Number(percent) || 0));
      const text = String(detail || '');
      if (preferWs && sendWsFrame({ type: 'command.progress', command_id: commandId, percent: pct, detail: text })) {
        return;
      }
      try {
        await requestJson(
          baseUrl,
          `/api/v1/extensions/commands/${encodeURIComponent(commandId)}/progress`,
          'POST',
          { percent: pct, detail: text },
          5000,
          token
        );
      } catch (_) {
        // non-fatal
      }
    }

    async function executeCommand(baseUrl, token, cmd, preferWs) {
      const handler = resolveHandler(commands, cmd.command);
      const fallbackHandler = typeof config.onUnknownCommand === 'function' ? config.onUnknownCommand : null;

      if (!handler && !fallbackHandler) {
        const errMsg = `Unsupported command "${cmd.command}" on extension "${extensionId}"`;
        if (!preferWs || !sendWsFrame({ type: 'command.error', command_id: cmd.command_id, error: errMsg })) {
          await requestJson(
            baseUrl,
            `/api/v1/extensions/commands/${encodeURIComponent(cmd.command_id)}/fail`,
            'POST',
            { error: errMsg },
            10000,
            token
          );
        }
        return;
      }

      try {
        const instanceId = await getOrCreateInstanceId();
        const ctx = {
          commandId: cmd.command_id,
          command: cmd.command,
          preset: cmd.preset || null,
          instanceId,
          deviceConfig: { ...cachedConfig },
          reportProgress: (percent, detail) =>
            reportProgress(baseUrl, token, cmd.command_id, percent, detail, preferWs)
        };
        const rawOutput = handler
          ? await handler(cmd.params || {}, ctx)
          : await fallbackHandler(cmd.command, cmd.params || {}, ctx);

        let payload = { result: rawOutput };
        let hasArtifacts = false;
        if (rawOutput && typeof rawOutput === 'object' && rawOutput.__busEnvelope === true) {
          hasArtifacts = Array.isArray(rawOutput.artifacts) && rawOutput.artifacts.length > 0;
          payload = {
            result: rawOutput.result,
            output_dir: rawOutput.outputDir || undefined,
            subfolder: rawOutput.subfolder || undefined,
            artifacts: hasArtifacts ? rawOutput.artifacts : []
          };
        }

        let sentViaWs = false;
        if (preferWs && !hasArtifacts && isWsOpen()) {
          const serialized = JSON.stringify({
            type: 'command.result',
            command_id: cmd.command_id,
            result: payload.result
          });
          if (serialized.length <= MAX_WS_RESULT_CHARS) {
            try {
              ws.send(serialized);
              sentViaWs = true;
            } catch (_) {
              sentViaWs = false;
            }
          }
        }

        if (!sentViaWs) {
          await requestJson(
            baseUrl,
            `/api/v1/extensions/commands/${encodeURIComponent(cmd.command_id)}/complete`,
            'POST',
            payload,
            60000,
            token
          );
        }
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        if (!preferWs || !sendWsFrame({ type: 'command.error', command_id: cmd.command_id, error: message })) {
          try {
            await requestJson(
              baseUrl,
              `/api/v1/extensions/commands/${encodeURIComponent(cmd.command_id)}/fail`,
              'POST',
              { error: message },
              10000,
              token
            );
          } catch (_) {
            // ignore if relay went offline
          }
        }
      }
    }

    async function isServerReachable(baseUrl, token, timeoutMs = 2000) {
      if (typeof fetch !== 'function') return true;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const headers = {};
        if (token) headers['X-Relay-Token'] = token;
        const res = await fetch(`${normalizeBaseUrl(baseUrl)}/api/v1/extensions/health`, {
          method: 'GET',
          headers,
          signal: controller ? controller.signal : undefined
        });
        return Boolean(res && res.ok);
      } catch (_) {
        return false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function connectWs() {
      if (!WebSocketCtor) return false;
      if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
        return true;
      }
      if (connectInFlight) return connectInFlight;

      connectInFlight = (async () => {
        const [instanceId, deviceCfg, runtimeCfg] = await Promise.all([
          getOrCreateInstanceId(),
          loadDeviceConfig(),
          getRuntimeConfig()
        ]);

        const shouldPreflight = config.preflightHealth !== undefined
          ? Boolean(config.preflightHealth)
          : (!config.WebSocketCtor && typeof fetch === 'function');
        if (shouldPreflight) {
          const reachable = await isServerReachable(runtimeCfg.baseUrl, runtimeCfg.token);
          if (!reachable) {
            scheduleReconnect();
            return false;
          }
        }

        const wsUrl = toWebSocketUrl(runtimeCfg.baseUrl, runtimeCfg.token);

        let socket = null;
        try {
          socket = new WebSocketCtor(wsUrl);
        } catch (_) {
          scheduleReconnect();
          return false;
        }

        ws = socket;

        socket.addEventListener('open', () => {
          if (ws !== socket) return;
          reconnectDelayMs = 2000;
          sendWsFrame({
            type: 'hello',
            extension_id: extensionId,
            instance_id: instanceId,
            label: deviceCfg.label || '',
            version,
            name,
            commands: buildCommandSpecs(commands)
          });
          startHeartbeatTimer();
        });

        socket.addEventListener('message', (event) => {
          if (ws !== socket) return;
          let frame = null;
          try {
            frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data || ''));
          } catch (_) {
            return;
          }
          if (!frame || typeof frame !== 'object') return;

          if (frame.type === 'hello.ack' || frame.type === 'config.push') {
            if (frame.config) {
              applyServerConfig(frame.config);
            }
            return;
          }

          if (frame.type === 'command.dispatch' && frame.command) {
            executeCommand(activeRuntime.baseUrl, activeRuntime.token, frame.command, true);
          }
        });

        const handleDisconnect = () => {
          if (ws === socket) {
            ws = null;
            stopHeartbeatTimer();
            scheduleReconnect();
          }
        };

        socket.addEventListener('close', handleDisconnect);
        socket.addEventListener('error', handleDisconnect);
        return true;
      })();

      try {
        return await connectInFlight;
      } finally {
        connectInFlight = null;
      }
    }

    async function ensureWatchdogAlarm() {
      if (typeof chrome === 'undefined' || !chrome.alarms) return;
      await chrome.alarms.create(alarmName, { periodInMinutes });
    }

    async function pollOnce(pollOpts) {
      const [instanceId, deviceCfg, runtimeCfg] = await Promise.all([
        getOrCreateInstanceId(),
        loadDeviceConfig(),
        getRuntimeConfig()
      ]);
      const { baseUrl, token } = runtimeCfg;
      const waitOnFirst = pollOpts && typeof pollOpts.waitSeconds === 'number'
        ? pollOpts.waitSeconds
        : longPollSeconds;

      const hasSessionStorage = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session;
      if (hasSessionStorage) {
        const lockState = await chrome.storage.session.get(lockKey);
        const busyAt = Number(lockState[lockKey] || 0);
        if (busyAt && Date.now() - busyAt < LOCK_STALE_MS) {
          return { ok: true, skipped: 'busy' };
        }
        await chrome.storage.session.set({ [lockKey]: Date.now() });
      }

      let processed = 0;
      try {
        for (let round = 0; round < 5; round++) {
          const waitSec = round === 0 ? Math.max(0, Math.min(20, waitOnFirst)) : 0;
          const reqTimeoutMs = waitSec > 0 ? (waitSec + 4) * 1000 : 4000;
          let claimRes = null;
          try {
            claimRes = await requestJson(
              baseUrl,
              '/api/v1/extensions/commands/claim',
              'POST',
              {
                extension_id: extensionId,
                instance_id: instanceId,
                label: deviceCfg.label || '',
                version,
                name,
                commands: buildCommandSpecs(commands),
                wait_seconds: waitSec
              },
              reqTimeoutMs,
              token
            );
          } catch (_) {
            break;
          }

          if (claimRes && claimRes.data && claimRes.data.config) {
            await applyServerConfig(claimRes.data.config);
          }

          const cmd = claimRes && claimRes.data && claimRes.data.command;
          if (!cmd) break;

          if (hasSessionStorage) {
            await chrome.storage.session.set({ [lockKey]: Date.now() });
          }
          await executeCommand(baseUrl, token, cmd, false);
          processed += 1;
        }
        return { ok: true, processed };
      } finally {
        if (hasSessionStorage) {
          await chrome.storage.session.remove(lockKey);
        }
      }
    }

    async function sendTelemetry(eventType, payload) {
      const cfg = await loadDeviceConfig();
      if (!cfg.auto_report) {
        return { sent: false, reason: 'auto_report_disabled' };
      }
      const ok = sendWsFrame({
        type: 'telemetry',
        event_type: String(eventType || 'event'),
        payload: payload !== undefined ? payload : null,
        ts: new Date().toISOString()
      });
      return { sent: ok, reason: ok ? 'ok' : 'ws_disconnected' };
    }

    async function isAutoReportEnabled() {
      const cfg = await loadDeviceConfig();
      return Boolean(cfg.auto_report);
    }

    function start() {
      if (typeof chrome === 'undefined') return;
      const boot = async () => {
        try {
          await ensureWatchdogAlarm();
          await connectWs();
        } catch (_) {
          // ignore boot errors
        }
      };

      if (chrome.runtime && chrome.runtime.onInstalled) {
        chrome.runtime.onInstalled.addListener(boot);
      }
      if (chrome.runtime && chrome.runtime.onStartup) {
        chrome.runtime.onStartup.addListener(boot);
      }
      if (chrome.alarms && chrome.alarms.onAlarm) {
        chrome.alarms.onAlarm.addListener(async (alarm) => {
          if (alarm && alarm.name === alarmName) {
            if (!isWsOpen()) {
              await connectWs();
            } else {
              sendWsFrame({ type: 'ping', ts: new Date().toISOString() });
            }
          }
        });
      }
      boot();
    }

    function disconnect() {
      stopHeartbeatTimer();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch (_) {
          // ignore
        }
        ws = null;
      }
    }

    return {
      extensionId,
      getInstanceId: getOrCreateInstanceId,
      get commandSpecs() {
        return buildCommandSpecs(commands);
      },
      registerCommand,
      unregisterCommand,
      connectWs,
      disconnect,
      isWsOpen,
      ensureAlarm: ensureWatchdogAlarm,
      pollOnce,
      getDeviceConfig: loadDeviceConfig,
      isAutoReportEnabled,
      sendTelemetry,
      start
    };
  }

  const api = {
    DEFAULT_BASE_URL,
    DEFAULT_DEVICE_CONFIG,
    normalizeBaseUrl,
    toWebSocketUrl,
    buildCommandSpecs,
    createAgentBusClient
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.AgentBusClient = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
