#!/usr/bin/env node
'use strict';
/**
 * Cross-platform unit test runner (Windows, macOS, Linux; Node >= 18).
 * Discovers tests/unit/*.test.js and tests/unit/test-*.js without shell glob quirks.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const unitDir = path.resolve(__dirname, '../tests/unit');
const files = fs.readdirSync(unitDir)
  .filter(name => (name.endsWith('.test.js') || name.startsWith('test-')) && name.endsWith('.js'))
  .sort()
  .map(name => path.join(unitDir, name));

if (files.length === 0) {
  console.error('[UNIT] No unit test files discovered.');
  process.exit(1);
}

console.log(`[UNIT] Running ${files.length} unit test file(s)...`);
// One file at a time: side by side, the timing tests slow each other down. Node has the option since 18.19 and 20.10.
const [major, minor] = process.versions.node.split('.').map(Number);
const oneByOne = major >= 21 || (major === 20 && minor >= 10) || (major === 18 && minor >= 19);
const testArgs = oneByOne ? ['--test', '--test-concurrency=1', ...files] : ['--test', ...files];
const res = spawnSync(process.execPath, testArgs, {
  cwd: path.resolve(__dirname, '..'),
  stdio: 'inherit'
});
process.exit(res.status === null ? 1 : res.status);
