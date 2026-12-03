import assert from 'node:assert/strict';

let lastErrorReadCount = 0;
let pendingLastError = null;
const detachCalls = [];
const commandCalls = [];
const attachCalls = [];

globalThis.chrome = {
  runtime: {
    get lastError() {
      if (pendingLastError) {
        lastErrorReadCount += 1;
      }
      return pendingLastError;
    }
  },
  storage: {
    local: {
      async get(defaults) {
        return defaults;
      },
      async set() {}
    }
  },
  debugger: {
    attach(target, version, cb) {
      attachCalls.push({ target, version });
      pendingLastError = null;
      cb();
    },
    detach(target, cb) {
      detachCalls.push(target);
      pendingLastError = { message: 'Cannot access a chrome:// URL' };
      cb();
      pendingLastError = null;
    },
    sendCommand(target, cmd, params, cb) {
      commandCalls.push({ target, cmd, params });
      pendingLastError = null;
      cb({});
    }
  }
};

const { CdpEngine } = await import('../core/cdp-engine.js');

const cdp = new CdpEngine();

// 1. Detaching an untracked tab (e.g., chrome://extensions) must not invoke chrome.debugger.detach
await cdp.detach(999);
assert.equal(detachCalls.length, 0, 'Untracked tab should not call chrome.debugger.detach');
assert.equal(commandCalls.length, 0, 'Untracked tab should not send Network.disable');

// 2. Attaching then detaching a tracked tab MUST read chrome.runtime.lastError inside detach callback
const res = await cdp.attach(101, { id: 'x', label: 'X' }, 'http://127.0.0.1:9090/relay', 'https://x.com');
assert.equal(res.ok, true);
assert.equal(cdp.isAttached(101), true);

lastErrorReadCount = 0;
await cdp.detach(101);
assert.equal(detachCalls.length, 1);
assert.ok(lastErrorReadCount >= 1, 'chrome.runtime.lastError must be consumed inside detach callback');
assert.equal(cdp.isAttached(101), false);

// 3. skipDebuggerApi: true (for chrome.debugger.onDetach) clears state without calling debugger.detach again
await cdp.attach(202, { id: 'x', label: 'X' }, 'http://127.0.0.1:9090/relay', 'https://x.com');
detachCalls.length = 0;
await cdp.detach(202, { skipDebuggerApi: true });
assert.equal(detachCalls.length, 0, 'skipDebuggerApi must skip chrome.debugger.detach');
assert.equal(cdp.isAttached(202), false);

console.log('PASS: cdp-engine.test.mjs');
