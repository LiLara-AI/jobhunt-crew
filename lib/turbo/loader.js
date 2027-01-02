'use strict';

/**
 * JobHunt Crew — External Turbo Runtime Loader & Capability Detector
 *
 * Core runs with zero npm dependencies and never writes inside the plugin root.
 * Optional heavy runtimes (Playwright, PDF.js, isolated Python tools) install
 * into an external user directory ($CREW_TURBO_DIR or ~/.jobhunt-crew/turbo/)
 * and are loaded lazily through Module.createRequire.
 *
 * @module lib/turbo/loader
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createRequire } = require('module');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const TURBO_MANIFEST_NAME = 'turbo-manifest.json';

const TURBO_PROFILES = Object.freeze({
  render: Object.freeze({
    id: 'render',
    description: 'Headless Chromium visual QA and PDF.js round-trip text/geometry extraction',
    packages: Object.freeze({
      'playwright-core': '1.52.0',
      'pdfjs-dist': '4.10.38'
    })
  }),
  discovery: Object.freeze({
    id: 'discovery',
    description: 'Optional external discovery connector helpers',
    packages: Object.freeze({})
  }),
  all: Object.freeze({
    id: 'all',
    description: 'All optional Node Turbo runtime packages',
    packages: Object.freeze({
      'playwright-core': '1.52.0',
      'pdfjs-dist': '4.10.38'
    })
  })
});

function getTurboDir(explicitDir) {
  if (explicitDir && typeof explicitDir === 'string') return path.resolve(explicitDir);
  if (process.env.CREW_TURBO_DIR) return path.resolve(process.env.CREW_TURBO_DIR);
  if (process.env.JOBHUNT_TURBO_DIR) return path.resolve(process.env.JOBHUNT_TURBO_DIR);
  return path.join(os.homedir(), '.jobhunt-crew', 'turbo');
}

function getPluginRoot() {
  return path.resolve(__dirname, '..', '..');
}

function isInsideDir(candidate, root) {
  const absCand = path.resolve(candidate);
  const absRoot = path.resolve(root);
  const rel = process.platform === 'win32'
    ? path.relative(absRoot.toLowerCase(), absCand.toLowerCase())
    : path.relative(absRoot, absCand);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getTurboRequire(explicitDir) {
  const dir = getTurboDir(explicitDir);
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return createRequire(pkgPath);
  } catch (_) {
    return null;
  }
}

function resolveTurboPackagePath(pkgName, options = {}) {
  if (!pkgName || typeof pkgName !== 'string') return null;
  const req = getTurboRequire(options.dir);
  if (!req) return null;
  try {
    return req.resolve(pkgName);
  } catch (_) {
    return null;
  }
}

function loadTurboModule(pkgName, options = {}) {
  const dir = getTurboDir(options.dir);
  const req = getTurboRequire(dir);
  if (!req) {
    return {
      available: false,
      package: pkgName,
      dir,
      reason: 'turbo_not_installed'
    };
  }
  try {
    const resolved = req.resolve(pkgName);
    const mod = req(resolved);
    let version = null;
    try {
      const pkgJson = req(`${pkgName}/package.json`);
      version = pkgJson && pkgJson.version ? pkgJson.version : null;
    } catch (_) {
      try {
        const directPkg = path.join(dir, 'node_modules', pkgName, 'package.json');
        if (fs.existsSync(directPkg)) {
          version = JSON.parse(fs.readFileSync(directPkg, 'utf8')).version || null;
        }
      } catch (__) {}
    }
    return {
      available: true,
      package: pkgName,
      dir,
      resolved,
      version,
      mod
    };
  } catch (err) {
    return {
      available: false,
      package: pkgName,
      dir,
      reason: err && err.code === 'MODULE_NOT_FOUND' ? 'package_not_installed' : 'load_failed',
      error: err && err.message ? err.message : String(err)
    };
  }
}

function readTurboManifest(explicitDir) {
  const dir = getTurboDir(explicitDir);
  const manifestPath = path.join(dir, TURBO_MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function verifyTurboIntegrity(explicitDir) {
  const dir = getTurboDir(explicitDir);
  const manifest = readTurboManifest(dir);
  if (!manifest) {
    return { ok: false, dir, reason: 'manifest_missing', checked: [] };
  }
  const checked = [];
  let ok = true;
  const files = manifest.files && typeof manifest.files === 'object' ? manifest.files : {};
  for (const [rel, expectedHash] of Object.entries(files)) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full)) {
      ok = false;
      checked.push({ file: rel, ok: false, reason: 'missing' });
      continue;
    }
    const actualHash = sha256File(full);
    const match = actualHash === expectedHash;
    if (!match) ok = false;
    checked.push({ file: rel, ok: match, reason: match ? 'ok' : 'hash_mismatch' });
  }
  return { ok, dir, profile: manifest.profile || null, installedAt: manifest.installedAt || null, checked };
}

function detectPythonJobSpy() {
  const pyBins = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const bin of pyBins) {
    try {
      const out = execFileSync(bin, ['-c', 'import importlib.util; print("1" if importlib.util.find_spec("jobspy") else "0")'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      if (out === '1') return { python: bin, jobspy: true };
      return { python: bin, jobspy: false };
    } catch (_) {}
  }
  return { python: null, jobspy: false };
}

function detectSystemBrowser() {
  try {
    const { findBrowserExecutable } = require('../honest-cv/doc-generator');
    const exe = findBrowserExecutable();
    return { available: Boolean(exe), executable: exe || null };
  } catch (_) {
    return { available: false, executable: null };
  }
}

function detectTurboCapabilities(options = {}) {
  const dir = getTurboDir(options.dir);
  const manifest = readTurboManifest(dir);
  const playwright = resolveTurboPackagePath('playwright-core', { dir });
  const pdfjs = resolveTurboPackagePath('pdfjs-dist', { dir });
  const docxPkg = resolveTurboPackagePath('docx', { dir });
  const browser = options.skipBrowser ? { available: false, executable: null } : detectSystemBrowser();
  const pyInfo = options.checkPython === true ? detectPythonJobSpy() : { python: null, jobspy: false };

  return {
    mode: (playwright || pdfjs || docxPkg) ? 'turbo' : 'core',
    turboDir: dir,
    manifestPresent: Boolean(manifest),
    profile: manifest ? manifest.profile : null,
    packages: {
      'playwright-core': Boolean(playwright),
      'pdfjs-dist': Boolean(pdfjs),
      docx: Boolean(docxPkg)
    },
    browser,
    python: pyInfo,
    connectorsConfigured: {
      serper: Boolean(process.env.SERPER_API_KEY),
      exa: Boolean(process.env.EXA_API_KEY),
      firecrawl: Boolean(process.env.FIRECRAWL_API_KEY),
      apify: Boolean(process.env.APIFY_TOKEN)
    }
  };
}

/**
 * Installs pinned Turbo packages into an external user directory (never inside
 * the plugin root). Rolls back cleanly if installation fails or is interrupted.
 */
function installTurbo(options = {}) {
  const profileId = String(options.profile || 'render').trim().toLowerCase();
  const profile = TURBO_PROFILES[profileId];
  if (!profile) {
    throw new Error(`UNKNOWN_TURBO_PROFILE: "${profileId}". Supported: ${Object.keys(TURBO_PROFILES).join(', ')}`);
  }

  const dir = getTurboDir(options.dir);
  const pluginRoot = options.pluginRoot ? path.resolve(options.pluginRoot) : getPluginRoot();
  if (isInsideDir(dir, pluginRoot) && !options.allowInsidePluginForTest) {
    throw new Error(`TURBO_DIR_INVALID: Turbo directory "${dir}" must be outside the plugin root "${pluginRoot}".`);
  }

  const pkgSpec = {
    name: 'jobhunt-crew-turbo',
    private: true,
    version: '0.10.0',
    description: 'Optional external Turbo runtime dependencies for JobHunt Crew',
    dependencies: { ...profile.packages }
  };

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      profile: profileId,
      dir,
      packages: pkgSpec.dependencies
    };
  }

  fs.mkdirSync(dir, { recursive: true });
  const pkgJsonPath = path.join(dir, 'package.json');
  const lockJsonPath = path.join(dir, 'package-lock.json');
  const manifestPath = path.join(dir, TURBO_MANIFEST_NAME);
  const backupPkg = fs.existsSync(pkgJsonPath) ? fs.readFileSync(pkgJsonPath, 'utf8') : null;
  const backupLock = fs.existsSync(lockJsonPath) ? fs.readFileSync(lockJsonPath, 'utf8') : null;
  const backupManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;
  const backupNodeModules = path.join(dir, 'node_modules');
  const hadNodeModules = fs.existsSync(backupNodeModules);
  const stamp = `${process.pid}-${Date.now()}`;
  const stageDir = `${dir}.stage-${stamp}`;
  const rollbackDir = `${backupNodeModules}.rollback-${stamp}`;

  let backupReady = false;
  let promoted = false;
  let manifest = null;
  const warnings = [];
  try {
    if (hadNodeModules && options.snapshotRollback !== false && !options.runner) {
      fs.cpSync(backupNodeModules, rollbackDir, { recursive: true });
      backupReady = true;
    }
    fs.mkdirSync(stageDir, { recursive: true });
    const stagePkgPath = path.join(stageDir, 'package.json');
    const stageCacheDir = path.join(stageDir, '.npm-cache');
    writeFileAtomicWithRetry(stagePkgPath, JSON.stringify(pkgSpec, null, 2) + '\n', 'utf8');

    if (Object.keys(pkgSpec.dependencies).length > 0) {
      const npmArgs = ['install', '--no-audit', '--no-fund', '--save-exact', '--cache', stageCacheDir];
      if (typeof options.runner === 'function') {
        writeFileAtomicWithRetry(pkgJsonPath, JSON.stringify(pkgSpec, null, 2) + '\n', 'utf8');
        options.runner({ dir, stageDir, cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: npmArgs, packages: pkgSpec.dependencies });
      } else {
        const execOpts = {
          cwd: stageDir,
          stdio: options.quiet ? 'pipe' : 'inherit',
          timeout: options.timeoutMs || 180000
        };
        if (process.platform === 'win32') {
          execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm.cmd', ...npmArgs], execOpts);
        } else {
          execFileSync('npm', npmArgs, execOpts);
        }
        // Promote verified staging artifacts into target turbo dir
        try { if (fs.existsSync(stageCacheDir)) fs.rmSync(stageCacheDir, { recursive: true, force: true }); } catch (_) {}
        writeFileAtomicWithRetry(pkgJsonPath, fs.readFileSync(stagePkgPath, 'utf8'), 'utf8');
        const stageLock = path.join(stageDir, 'package-lock.json');
        if (fs.existsSync(stageLock)) writeFileAtomicWithRetry(lockJsonPath, fs.readFileSync(stageLock, 'utf8'), 'utf8');
        const stageModules = path.join(stageDir, 'node_modules');
        if (fs.existsSync(stageModules)) {
          if (fs.existsSync(backupNodeModules)) fs.rmSync(backupNodeModules, { recursive: true, force: true });
          fs.renameSync(stageModules, backupNodeModules);
        }
      }
    } else {
      writeFileAtomicWithRetry(pkgJsonPath, JSON.stringify(pkgSpec, null, 2) + '\n', 'utf8');
    }

    const trackedFiles = {};
    if (fs.existsSync(pkgJsonPath)) trackedFiles['package.json'] = sha256File(pkgJsonPath);
    if (fs.existsSync(lockJsonPath)) trackedFiles['package-lock.json'] = sha256File(lockJsonPath);

    manifest = {
      schemaVersion: 1,
      profile: profileId,
      installedAt: new Date().toISOString(),
      packages: pkgSpec.dependencies,
      files: trackedFiles
    };
    writeFileAtomicWithRetry(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    promoted = true;
  } catch (err) {
    // Only reached when promotion did NOT complete; track whether rollback fully succeeded.
    let rolledBack = true;
    try {
      if (backupPkg !== null) writeFileAtomicWithRetry(pkgJsonPath, backupPkg, 'utf8');
      else if (fs.existsSync(pkgJsonPath)) fs.rmSync(pkgJsonPath, { force: true });

      if (backupLock !== null) writeFileAtomicWithRetry(lockJsonPath, backupLock, 'utf8');
      else if (fs.existsSync(lockJsonPath)) fs.rmSync(lockJsonPath, { force: true });

      if (backupManifest !== null) writeFileAtomicWithRetry(manifestPath, backupManifest, 'utf8');
      else if (fs.existsSync(manifestPath)) fs.rmSync(manifestPath, { force: true });

      if (backupReady && fs.existsSync(rollbackDir)) {
        if (fs.existsSync(backupNodeModules)) fs.rmSync(backupNodeModules, { recursive: true, force: true });
        fs.renameSync(rollbackDir, backupNodeModules);
      } else if (!hadNodeModules && fs.existsSync(backupNodeModules)) {
        fs.rmSync(backupNodeModules, { recursive: true, force: true });
      }
    } catch (_) {
      rolledBack = false;
    }

    if (!backupReady && fs.existsSync(rollbackDir)) {
      // Partial backup copy failed — discard incomplete rollbackDir and keep intact node_modules!
      try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch (_) {}
    }
    if (fs.existsSync(stageDir)) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
    }

    const wrapped = new Error(`TURBO_INSTALL_FAILED: ${err && err.message ? err.message : String(err)}`);
    wrapped.rolledBack = rolledBack;
    throw wrapped;
  }

  // Post-promotion cleanup is best-effort and MUST NEVER roll back a completed install.
  if (promoted) {
    if (fs.existsSync(rollbackDir)) {
      try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch (cleanErr) {
        warnings.push(`rollback cleanup failed: ${cleanErr.message}`);
      }
    }
    if (fs.existsSync(stageDir)) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (cleanErr) {
        warnings.push(`stage cleanup failed: ${cleanErr.message}`);
      }
    }
  }

  return {
    ok: true,
    dryRun: false,
    profile: profileId,
    dir,
    packages: pkgSpec.dependencies,
    manifest,
    ...(warnings.length > 0 ? { warnings } : {})
  };
}

module.exports = {
  TURBO_PROFILES,
  TURBO_MANIFEST_NAME,
  getTurboDir,
  getPluginRoot,
  loadTurboModule,
  resolveTurboPackagePath,
  readTurboManifest,
  verifyTurboIntegrity,
  detectTurboCapabilities,
  detectSystemBrowser,
  detectPythonJobSpy,
  installTurbo
};
