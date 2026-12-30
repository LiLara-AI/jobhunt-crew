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
const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
const testArgs = nodeMajor >= 19 ? ['--test', '--test-concurrency=1', ...files] : ['--test', ...files];
const res = spawnSync(process.execPath, testArgs, {
  cwd: path.resolve(__dirname, '..'),
  stdio: 'inherit'
});
process.exit(res.status === null ? 1 : res.status);
