'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  normalizeBaseUrl,
  buildCommandSpecs,
  createAgentBusClient
} = require('../shared/agent-bus-client.js');

// 0. Cross-extension AgentBusClient byte-for-byte sync invariant
{
  const repoRoot = path.resolve(__dirname, '..', '..');
  const classicPaths = [
    path.join(repoRoot, 'feishu-doc-exporter', 'shared', 'agent-bus-client.js'),
    path.join(repoRoot, 'google-serp-extractor', 'shared', 'agent-bus-client.js'),
    path.join(repoRoot, 'x-comment-cleaner', 'shared', 'agent-bus-client.js')
  ];
  const classicBase = fs.readFileSync(classicPaths[0], 'utf8');
  for (const p of classicPaths.slice(1)) {
    assert.strictEqual(fs.readFileSync(p, 'utf8'), classicBase, `Classic AgentBusClient drift: ${p}`);
  }

  const esmPaths = [
    path.join(repoRoot, 'omni-relay', 'core', 'agent-bus-client.js'),
    path.join(repoRoot, 'super-x', 'core', 'agent-bus-client.js')
  ];
  const esmBase = fs.readFileSync(esmPaths[0], 'utf8');
  assert.strictEqual(fs.readFileSync(esmPaths[1], 'utf8'), esmBase, `ESM AgentBusClient drift: ${esmPaths[1]}`);
}

// 1. Base URL normalization (strips trailing /relay and slashes)
assert.strictEqual(normalizeBaseUrl('http://127.0.0.1:9090/relay'), 'http://127.0.0.1:9090');
assert.strictEqual(normalizeBaseUrl('http://localhost:9090///'), 'http://localhost:9090');
assert.strictEqual(normalizeBaseUrl('invalid'), 'http://127.0.0.1:9090');

// 2. Command spec builder
const specs = buildCommandSpecs({
  'demo.echo': {
    description: 'Echo params',
    paramsSchema: { text: 'string' },
    handler: async (p) => p
  },
  'demo.fn': async () => ({ ok: true })
});
assert.strictEqual(specs.length, 2);
assert.strictEqual(specs[0].name, 'demo.echo');
assert.deepStrictEqual(specs[0].params_schema, { text: 'string' });

// 3. End-to-end pollOnce() against mocked fetch & chrome.storage.session
(async () => {
  const calls = [];
  let claimedOnce = false;
  const sessionMem = {};

  globalThis.chrome = {
    runtime: { id: 'testext1234567890', getManifest: () => ({ version: '1.2.0' }) },
    storage: {
      session: {
        async get(key) {
          return { [key]: sessionMem[key] };
        },
        async set(obj) {
          Object.assign(sessionMem, obj);
        },
        async remove(key) {
          delete sessionMem[key];
        }
      }
    }
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: opts && opts.method, body });

    if (url.endsWith('/api/v1/extensions/commands/claim')) {
      if (!claimedOnce) {
        claimedOnce = true;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              code: 200,
              data: {
                command: {
                  command_id: 'cmd-001',
                  target: 'demo-ext',
                  command: 'demo.export',
                  params: { title: 'Hello' }
                }
              }
            };
          }
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { code: 200, data: { command: null } };
        }
      };
    }

    return {
      ok: true,
      status: 200,
      async json() {
        return { code: 200, data: {} };
      }
    };
  };

  try {
    const client = createAgentBusClient({
      extensionId: 'demo-ext',
      name: 'Demo Extension',
      commands: {
        'demo.export': {
          description: 'Export demo',
          handler: async (params, ctx) => {
            await ctx.reportProgress(50, 'halfway');
            return {
              __busEnvelope: true,
              outputDir: 'D:\\tmp',
              subfolder: params.title,
              artifacts: [{ path: 'Hello.md', content_utf8: '# Hello\n' }],
              result: { saved: true }
            };
          }
        }
      }
    });

    const res = await client.pollOnce();
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.processed, 1);

    const claimCalls = calls.filter((c) => c.url.endsWith('/api/v1/extensions/commands/claim'));
    assert.strictEqual(claimCalls.length, 2);
    assert.strictEqual(claimCalls[0].body.wait_seconds, 8);
    assert.strictEqual(claimCalls[1].body.wait_seconds, 0);

    const progressCall = calls.find((c) => c.url.endsWith('/cmd-001/progress'));
    assert.ok(progressCall && progressCall.body.percent === 50);

    const completeCall = calls.find((c) => c.url.endsWith('/cmd-001/complete'));
    assert.ok(completeCall, 'Expected complete call');
    assert.strictEqual(completeCall.body.output_dir, 'D:\\tmp');
    assert.strictEqual(completeCall.body.subfolder, 'Hello');
    assert.strictEqual(completeCall.body.artifacts[0].path, 'Hello.md');
    assert.strictEqual(completeCall.body.result.saved, true);

    // 4. Full-duplex WebSocket mode: hello -> hello.ack(auto_report=false) -> config.push(true) -> command.dispatch -> command.result
    const wsSent = [];
    let mockSocketInstance = null;
    class MockWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.listeners = {};
        mockSocketInstance = this;
      }
      addEventListener(type, fn) {
        (this.listeners[type] = this.listeners[type] || []).push(fn);
      }
      emit(type, ev) {
        for (const fn of this.listeners[type] || []) fn(ev);
      }
      send(raw) {
        wsSent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
      }
    }

    let lastPushedCfg = null;
    const wsClient = createAgentBusClient({
      extensionId: 'demo-ws',
      name: 'Demo WS',
      WebSocketCtor: MockWebSocket,
      onConfigUpdate: (cfg) => {
        lastPushedCfg = cfg;
      },
      commands: {
        'demo.ping': async (params) => ({ echo: params.msg })
      }
    });

    await wsClient.connectWs();
    assert.strictEqual(mockSocketInstance.url, 'ws://127.0.0.1:9090/api/v1/extensions/ws');
    mockSocketInstance.readyState = 1;
    mockSocketInstance.emit('open', {});
    assert.strictEqual(wsSent[0].type, 'hello');
    assert.strictEqual(wsSent[0].extension_id, 'demo-ws');

    // Server sends hello.ack with auto_report=false
    mockSocketInstance.emit('message', {
      data: JSON.stringify({
        type: 'hello.ack',
        config: { auto_report: false, heartbeat_interval_sec: 20, extra: {} }
      })
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(await wsClient.isAutoReportEnabled(), false);
    const mutedTelemetry = await wsClient.sendTelemetry('test_event', { n: 1 });
    assert.strictEqual(mutedTelemetry.sent, false);
    assert.strictEqual(mutedTelemetry.reason, 'auto_report_disabled');

    // Even with auto_report=false, server-dispatched commands STILL execute and return over WS
    mockSocketInstance.emit('message', {
      data: JSON.stringify({
        type: 'command.dispatch',
        command: { command_id: 'cmd-ws-1', command: 'demo.ping', params: { msg: 'hello-iot' } }
      })
    });
    await new Promise((r) => setTimeout(r, 20));
    const wsResult = wsSent.find((f) => f.type === 'command.result' && f.command_id === 'cmd-ws-1');
    assert.ok(wsResult, 'Expected command.result over WebSocket');
    assert.strictEqual(wsResult.result.echo, 'hello-iot');

    // Server pushes config.push(auto_report=true) -> callback fires & telemetry is enabled
    mockSocketInstance.emit('message', {
      data: JSON.stringify({
        type: 'config.push',
        config: { auto_report: true, heartbeat_interval_sec: 15, extra: { mode: 'active' } }
      })
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(lastPushedCfg.auto_report, true);
    assert.strictEqual(lastPushedCfg.extra.mode, 'active');
    const sentTelemetry = await wsClient.sendTelemetry('test_event', { n: 2 });
    assert.strictEqual(sentTelemetry.sent, true);
    assert.ok(wsSent.some((f) => f.type === 'telemetry' && f.event_type === 'test_event'));

    // 5. Dynamic runtime command registration & unregistration pushes capabilities.update
    wsClient.registerCommand('demo.dynamic', {
      description: 'Added at runtime',
      handler: async (p) => ({ dyn: p.v * 2 })
    });
    const capUpdate1 = wsSent.filter((f) => f.type === 'capabilities.update').pop();
    assert.ok(capUpdate1.commands.some((c) => c.name === 'demo.dynamic'));

    mockSocketInstance.emit('message', {
      data: JSON.stringify({
        type: 'command.dispatch',
        command: { command_id: 'cmd-dyn-1', command: 'demo.dynamic', params: { v: 21 } }
      })
    });
    await new Promise((r) => setTimeout(r, 20));
    const dynRes = wsSent.find((f) => f.type === 'command.result' && f.command_id === 'cmd-dyn-1');
    assert.strictEqual(dynRes.result.dyn, 42);

    wsClient.unregisterCommand('demo.dynamic');
    const capUpdate2 = wsSent.filter((f) => f.type === 'capabilities.update').pop();
    assert.ok(!capUpdate2.commands.some((c) => c.name === 'demo.dynamic'));

    // 6. Built-in sys.ping microkernel primitive works without plugin registering it
    assert.ok(wsClient.commandSpecs.some((c) => c.name === 'sys.ping'), 'Expected built-in sys.ping kernel primitive');
    mockSocketInstance.emit('message', {
      data: JSON.stringify({
        type: 'command.dispatch',
        command: { command_id: 'cmd-sys-ping', command: 'sys.ping', params: {} }
      })
    });
    await new Promise((r) => setTimeout(r, 20));
    const sysPingRes = wsSent.find((f) => f.type === 'command.result' && f.command_id === 'cmd-sys-ping');
    assert.ok(sysPingRes && sysPingRes.result.ok === true && sysPingRes.result.extension_id === 'demo-ws');

    // 7. Two isolated Chrome profiles with identical chrome.runtime.id get distinct instance_ids
    const profileA = createAgentBusClient({ extensionId: 'same-ext' });
    const profileB = createAgentBusClient({ extensionId: 'same-ext' });
    const idA = await profileA.getInstanceId();
    const idB = await profileB.getInstanceId();
    assert.notStrictEqual(idA, idB, 'Isolated instances must have distinct instance_ids');

    // 8. Preflight skips WebSocket instantiation when server is offline (avoids Chrome Extension Errors badge)
    let wsCreatedCount = 0;
    let serverOnline = false;
    class CountingWebSocket extends MockWebSocket {
      constructor(url) {
        super(url);
        wsCreatedCount += 1;
      }
    }
    globalThis.fetch = async (url) => {
      if (url.endsWith('/api/v1/extensions/health')) {
        if (!serverOnline) throw new Error('connect ECONNREFUSED 127.0.0.1:9090');
        return { ok: true, status: 200, async json() { return { ok: true }; } };
      }
      return { ok: true, status: 200, async json() { return {}; } };
    };

    const guardedClient = createAgentBusClient({
      extensionId: 'guarded-ext',
      WebSocketCtor: CountingWebSocket,
      preflightHealth: true
    });
    const offlineOk = await guardedClient.connectWs();
    assert.strictEqual(offlineOk, false, 'connectWs should return false when health preflight fails');
    assert.strictEqual(wsCreatedCount, 0, 'WebSocket must NOT be constructed while server is offline');

    serverOnline = true;
    const [onlineOkA, onlineOkB] = await Promise.all([
      guardedClient.connectWs(),
      guardedClient.connectWs()
    ]);
    assert.strictEqual(onlineOkA, true);
    assert.strictEqual(onlineOkB, true);
    assert.strictEqual(wsCreatedCount, 1, 'Concurrent connectWs calls must share one WebSocket');
    guardedClient.disconnect();

    wsClient.disconnect();
    console.log('PASS: agent-bus-client.test.js');
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.chrome;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
