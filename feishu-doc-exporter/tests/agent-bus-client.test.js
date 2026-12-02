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

    console.log('PASS: agent-bus-client.test.js');
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.chrome;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
