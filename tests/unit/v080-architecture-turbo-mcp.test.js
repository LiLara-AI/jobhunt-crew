'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pkg = require('../../package.json');
const {
  getTurboDir,
  loadTurboModule,
  detectTurboCapabilities,
  installTurbo,
  verifyTurboIntegrity
} = require('../../lib/turbo/loader');
const { McpServer } = require('../../lib/mcp/server');
const { COMPACT_FACADES, listCompactToolDefinitions, getMappedLegacyTools } = require('../../lib/mcp/compact-profile');
const { runDiagnostics } = require('../../lib/operational/diagnostics');

test('ARCH-1/2: package.json keeps zero runtime/optional dependencies and Turbo resolves externally', () => {
  assert.deepEqual(pkg.dependencies, {});
  assert.deepEqual(pkg.devDependencies, {});
  assert.equal(pkg.optionalDependencies, undefined);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-turbo-test-'));
  const orig = process.env.CREW_TURBO_DIR;
  try {
    process.env.CREW_TURBO_DIR = tmpDir;
    assert.equal(getTurboDir(), path.resolve(tmpDir));

    const missing = loadTurboModule('playwright-core', { dir: tmpDir });
    assert.equal(missing.available, false);
    assert.equal(missing.reason, 'turbo_not_installed');

    const caps = detectTurboCapabilities({ dir: tmpDir, skipBrowser: true });
    assert.equal(caps.mode, 'core');
    assert.equal(caps.packages['playwright-core'], false);

    // Dry-run install
    const dry = installTurbo({ profile: 'render', dir: tmpDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.ok(dry.packages['playwright-core']);
    assert.ok(dry.packages['pdfjs-dist']);

    // Mock successful install + manifest integrity check
    const okInstall = installTurbo({
      profile: 'render',
      dir: tmpDir,
      runner: ({ dir }) => {
        fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
      }
    });
    assert.equal(okInstall.ok, true);
    const verified = verifyTurboIntegrity(tmpDir);
    assert.equal(verified.ok, true);

    // Tampered file fails integrity verification
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"tampered":true}\n', 'utf8');
    assert.equal(verifyTurboIntegrity(tmpDir).ok, false);

    // Rollback restores previous package.json on failure
    const prev = fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8');
    assert.throws(() => {
      installTurbo({
        profile: 'render',
        dir: tmpDir,
        runner: () => { throw new Error('simulated failure'); }
      });
    }, /TURBO_INSTALL_FAILED/);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'package.json'), 'utf8'), prev);

    // Installing inside plugin root is refused
    assert.throws(() => {
      installTurbo({ profile: 'render', dir: path.join(__dirname, '..', '..', 'lib') });
    }, /TURBO_DIR_INVALID/);
  } finally {
    if (orig === undefined) delete process.env.CREW_TURBO_DIR;
    else process.env.CREW_TURBO_DIR = orig;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ARCH-3: MCP keeps 54 flat tools default and supports opt-in compact 12-facade profile (>=50% smaller)', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-mcp-profile-'));
  try {
    const fullServer = new McpServer({ workspace: ws, profile: 'full' });
    const compactServer = new McpServer({ workspace: ws, profile: 'compact' });

    const fullList = await fullServer.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const compactList = await compactServer.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    assert.equal(fullList.result.tools.length, 54);
    assert.equal(compactList.result.tools.length, 12);
    assert.equal(COMPACT_FACADES.length, 12);

    const fullBytes = Buffer.byteLength(JSON.stringify(fullList.result.tools), 'utf8');
    const compactBytes = Buffer.byteLength(JSON.stringify(compactList.result.tools), 'utf8');
    assert.ok(compactBytes <= fullBytes * 0.5, `Expected >=50% schema reduction: full=${fullBytes}, compact=${compactBytes}`);

    // Every registered legacy tool maps to a compact facade action
    const mapped = getMappedLegacyTools();
    for (const toolName of fullServer.tools.keys()) {
      assert.ok(mapped.has(toolName), `Legacy tool "${toolName}" missing from compact facade map`);
    }

    // Legacy flat name still dispatches in compact mode
    const legacyCall = await compactServer.dispatch({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'crew_list_cv_templates', arguments: {} }
    });
    assert.equal(legacyCall.result.isError, false);

    // Compact facade dispatches to exact same handler
    const facadeCall = await compactServer.dispatch({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'crew_draft', arguments: { action: 'templates', args: {} } }
    });
    assert.equal(facadeCall.result.isError, false);
    assert.equal(facadeCall.result.content[0].text, legacyCall.result.content[0].text);

    // Unknown action returns JSON-RPC -32602
    const badAction = await compactServer.dispatch({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'crew_draft', arguments: { action: 'nonexistent' } }
    });
    assert.equal(badAction.error.code, -32602);

    // Turbo status facade works with Core-only install
    const turboCall = await compactServer.dispatch({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'crew_turbo', arguments: { action: 'status' } }
    });
    assert.equal(turboCall.result.isError, false);
    assert.ok(listCompactToolDefinitions().length === 12);

    // Diagnostics includes TURBO_CAPABILITIES probe without failing Core
    const diag = await runDiagnostics({ workspace: ws });
    assert.ok(diag.results.some(r => r.probeId === 'TURBO_CAPABILITIES' && r.pass === true));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('ARCH-1: Core agent docs use capability tiers instead of hardcoded Gemini labels', () => {
  const agentsDir = path.join(__dirname, '..', '..', 'agents');
  for (const file of ['critic.md', 'dispatcher.md', 'inquisitor.md', 'liaison.md', 'navigator.md', 'recon.md', 'scribe.md']) {
    const content = fs.readFileSync(path.join(agentsDir, file), 'utf8');
    assert.doesNotMatch(content, /Gemini\s+(?:Pro|Flash)/i, `${file} should use capability tiers`);
  }
});
