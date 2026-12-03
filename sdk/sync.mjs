#!/usr/bin/env node
/**
 * Sync (or verify) the canonical AgentBusClient SDK into all Chrome extensions.
 * Chrome MV3 requires each unpacked extension root to be self-contained, so
 * sdk/agent-bus-client(.esm).js is the single source of truth distributed here.
 *
 * Usage:
 *   node sdk/sync.mjs          # sync canonical SDK into all extensions
 *   node sdk/sync.mjs --check  # exit 1 if any extension copy has drifted
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SDK_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SDK_DIR, '..');

const TARGETS = [
  { flavor: 'classic', dest: 'feishu-doc-exporter/shared/agent-bus-client.js' },
  { flavor: 'classic', dest: 'google-serp-extractor/shared/agent-bus-client.js' },
  { flavor: 'classic', dest: 'x-comment-cleaner/shared/agent-bus-client.js' },
  { flavor: 'esm', dest: 'omni-relay/core/agent-bus-client.js' },
  { flavor: 'esm', dest: 'super-x/core/agent-bus-client.js' }
];

const SOURCES = {
  classic: fs.readFileSync(path.join(SDK_DIR, 'agent-bus-client.js'), 'utf8'),
  esm: fs.readFileSync(path.join(SDK_DIR, 'agent-bus-client.esm.js'), 'utf8')
};

const checkOnly = process.argv.includes('--check');
let drifted = 0;

for (const item of TARGETS) {
  const destPath = path.join(REPO_ROOT, item.dest);
  const expected = SOURCES[item.flavor];
  const actual = fs.existsSync(destPath) ? fs.readFileSync(destPath, 'utf8') : null;

  if (actual === expected) {
    console.log(`OK    ${item.dest}`);
    continue;
  }

  if (checkOnly) {
    console.error(`DRIFT ${item.dest} (run: node sdk/sync.mjs)`);
    drifted += 1;
  } else {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, expected, 'utf8');
    console.log(`SYNC  ${item.dest}`);
  }
}

if (checkOnly && drifted > 0) {
  process.exit(1);
}
