/**
 * Unified Agent Bus Client for Chrome MV3 Extensions (Classic Service Worker / UMD).
 * Connects any extension to local omni-relay-server (/api/v1/extensions/*) for:
 *   - Capability self-discovery registration & heartbeat
 *   - Alarm-driven command claiming with session-storage concurrency lock
 *   - Live progress reporting, JSON result & optional local-disk artifact delivery
 */
(function initAgentBusClient(root) {
  'use strict';

  const DEFAULT_BASE_URL = 'http://127.0.0.1:9090';
  const LOCK_STALE_MS = 240000;

  function normalizeBaseUrl(raw) {
    const cleaned = String(raw || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(cleaned)) return DEFAULT_BASE_URL;
    // Strip accidental /relay suffix if an extension stores http://127.0.0.1:9090/relay
    return cleaned.replace(/\/relay$/i, '');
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
    const version = String(config.version || (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest().version : '1.0.0'));
    const commands = config.commands || {};
    const commandSpecs = buildCommandSpecs(commands);
    const alarmName = `agent-bus-poll:${extensionId}`;
    const lockKey = `agentBusLock:${extensionId}`;
    const periodInMinutes = typeof config.periodInMinutes === 'number' ? config.periodInMinutes : 0.15;
    const longPollSeconds = typeof config.longPollSeconds === 'number' ? config.longPollSeconds : 8;

    async function getRuntimeConfig() {
      const enabled = typeof config.isEnabled === 'function' ? await config.isEnabled() : true;
      const baseUrl = normalizeBaseUrl(
        typeof config.getBaseUrl === 'function' ? await config.getBaseUrl() : DEFAULT_BASE_URL
      );
      const token = typeof config.getToken === 'function' ? String((await config.getToken()) || '') : '';
      return { enabled: Boolean(enabled), baseUrl, token };
    }

    function getWorkerId() {
      const idPart = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id
        ? chrome.runtime.id.slice(0, 8)
        : 'local';
      return `${extensionId}-${idPart}`;
    }

    async function ensureAlarm() {
      if (typeof chrome === 'undefined' || !chrome.alarms) return;
      const { enabled } = await getRuntimeConfig();
      if (enabled) {
        await chrome.alarms.create(alarmName, { periodInMinutes });
      } else {
        await chrome.alarms.clear(alarmName);
      }
    }

    async function reportProgress(baseUrl, token, commandId, percent, detail) {
      try {
        await requestJson(
          baseUrl,
          `/api/v1/extensions/commands/${encodeURIComponent(commandId)}/progress`,
          'POST',
          { percent: Math.max(0, Math.min(100, Number(percent) || 0)), detail: String(detail || '') },
          5000,
          token
        );
      } catch (_) {
        // non-fatal
      }
    }

    async function executeClaimedCommand(baseUrl, token, cmd) {
      const handler = resolveHandler(commands, cmd.command);
      if (!handler) {
        await requestJson(
          baseUrl,
          `/api/v1/extensions/commands/${encodeURIComponent(cmd.command_id)}/fail`,
          'POST',
          { error: `Unsupported command "${cmd.command}" on extension "${extensionId}"` },
          10000,
          token
        );
        return;
      }

      try {
        const ctx = {
          commandId: cmd.command_id,
          command: cmd.command,
          preset: cmd.preset || null,
          reportProgress: (percent, detail) => reportProgress(baseUrl, token, cmd.command_id, percent, detail)
        };
        const rawOutput = await handler(cmd.params || {}, ctx);

        let payload = { result: rawOutput };
        if (rawOutput && typeof rawOutput === 'object' && rawOutput.__busEnvelope === true) {
          payload = {
            result: rawOutput.result,
            output_dir: rawOutput.outputDir || undefined,
            subfolder: rawOutput.subfolder || undefined,
            artifacts: Array.isArray(rawOutput.artifacts) ? rawOutput.artifacts : []
          };
        }

        await requestJson(
          baseUrl,
          `/api/v1/extensions/commands/${encodeURIComponent(cmd.command_id)}/complete`,
          'POST',
          payload,
          60000,
          token
        );
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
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

    async function pollOnce(pollOpts) {
      const { enabled, baseUrl, token } = await getRuntimeConfig();
      if (!enabled) return { ok: true, skipped: 'disabled' };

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
                worker_id: getWorkerId(),
                version,
                name,
                commands: commandSpecs,
                wait_seconds: waitSec
              },
              reqTimeoutMs,
              token
            );
          } catch (_) {
            // Relay offline; stay silent
            break;
          }

          const cmd = claimRes && claimRes.data && claimRes.data.command;
          if (!cmd) break;

          if (hasSessionStorage) {
            await chrome.storage.session.set({ [lockKey]: Date.now() });
          }
          await executeClaimedCommand(baseUrl, token, cmd);
          processed += 1;
        }
        return { ok: true, processed };
      } finally {
        if (hasSessionStorage) {
          await chrome.storage.session.remove(lockKey);
        }
      }
    }

    function start() {
      if (typeof chrome === 'undefined') return;
      if (chrome.runtime && chrome.runtime.onInstalled) {
        chrome.runtime.onInstalled.addListener(async () => {
          await ensureAlarm();
          await pollOnce();
        });
      }
      if (chrome.runtime && chrome.runtime.onStartup) {
        chrome.runtime.onStartup.addListener(async () => {
          await ensureAlarm();
          await pollOnce();
        });
      }
      if (chrome.alarms && chrome.alarms.onAlarm) {
        chrome.alarms.onAlarm.addListener(async (alarm) => {
          if (alarm && alarm.name === alarmName) {
            await pollOnce();
          }
        });
      }
      // Also kick off alarm setup & immediate registration when SW boots
      (async () => {
        try {
          await ensureAlarm();
          await pollOnce();
        } catch (_) {
          // ignore boot errors
        }
      })();
    }

    return {
      extensionId,
      commandSpecs,
      ensureAlarm,
      pollOnce,
      start
    };
  }

  const api = {
    DEFAULT_BASE_URL,
    normalizeBaseUrl,
    buildCommandSpecs,
    createAgentBusClient
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.AgentBusClient = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
