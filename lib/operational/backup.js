'use strict';

/**
 * JobHunt Crew — Disaster Recovery Backup & Restore
 *
 * Implements roundtrip-verified cryptographic backup archives for the local
 * `.crew/` workspace directory.
 *
 * @module lib/operational/backup
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventLedger } = require('../ledger/ledger');
const { replayLedger } = require('../ledger/reducer');
const { withLock } = require('../ledger/lock');
const { VERSION } = require('../cli/shared');

// The profile and search settings live at the workspace root, outside .crew.
// Fixed names only: restore never takes a workspace path from the archive.
const WORKSPACE_FILES = ['dossier.json', 'search-config.json'];
const DELIVERABLE_DIRS = ['applications'];
const sha256 = content => crypto.createHash('sha256').update(content, 'utf8').digest('hex');

function toPosixPath(relativePath) {
  return relativePath.split(path.sep).join('/');
}

function compareNames(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isTransientBackupFile(name) {
  const base = String(name || '').split('/').pop().toLowerCase();
  return base.endsWith('.lock') || base.endsWith('.tmp') || /\.tmp\./.test(base);
}

function collectCrewEntries(crewDir, currentDir, files, checksums, directories) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true })
    .sort((a, b) => compareNames(a.name, b.name));

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    const posixName = toPosixPath(path.relative(crewDir, fullPath));
    if (entry.isDirectory()) {
      directories.push(posixName);
      collectCrewEntries(crewDir, fullPath, files, checksums, directories);
    } else if (entry.isFile()) {
      if (isTransientBackupFile(entry.name)) continue;
      const content = fs.readFileSync(fullPath, 'utf8');
      files[posixName] = content;
      checksums[posixName] = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    }
  }
}

function traversalError(name) {
  return new Error(`Backup entry escapes .crew directory (path traversal outside .crew): ${name}`);
}

function resolveEntryTarget(crewDir, name) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0')) {
    throw new Error(`Invalid backup entry path: ${name}`);
  }
  if (name.includes('\\')) {
    throw traversalError(name);
  }
  if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) {
    throw traversalError(name);
  }
  const segments = name.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw traversalError(name);
  }
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw new Error(`Invalid backup entry path: ${name}`);
  }
  const crewResolved = path.resolve(crewDir);
  const targetPath = path.resolve(crewResolved, ...segments);
  if (targetPath === crewResolved || !targetPath.startsWith(crewResolved + path.sep)) {
    throw traversalError(name);
  }
  return targetPath;
}

function assertNoSymlinkComponents(crewDir, targetPath, name) {
  const relative = path.relative(path.resolve(crewDir), targetPath);
  let current = path.resolve(crewDir);
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw traversalError(name);
    }
  }
}

/**
 * Creates a cryptographic backup of the `.crew/` workspace directory.
 * @param {Object} options
 * @param {string} [options.workspaceDir] Workspace root
 * @param {string} [options.outFile] Target backup JSON path
 * @returns {Object} Backup summary metadata
 */
function createBackup(options = {}) {
  const nativeReal = (p) => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p));
  const workspace = path.resolve(options.workspaceDir || process.cwd());
  const realWorkspace = fs.existsSync(workspace) ? nativeReal(workspace) : workspace;
  const crewDir = path.join(workspace, '.crew');
  const outFile = options.outFile ? path.resolve(options.outFile) : path.join(workspace, `crew-backup-${Date.now()}.json`);
  const realOutParent = fs.existsSync(path.dirname(outFile)) ? nativeReal(path.dirname(outFile)) : path.dirname(outFile);
  const realOutFile = path.join(realOutParent, path.basename(outFile));
  const relOut = (process.platform === 'win32'
    ? path.relative(realWorkspace.toLowerCase(), realOutFile.toLowerCase())
    : path.relative(realWorkspace, realOutFile)).split(path.sep).join('/').toLowerCase();
  if (relOut === '.crew' || relOut.startsWith('.crew/') || relOut === 'dossier.json' || relOut === 'search-config.json') {
    throw new Error(`GUARDRAIL_VIOLATION: Backup output cannot overwrite reserved workspace path "${relOut}".`);
  }

  if (!fs.existsSync(crewDir)) {
    throw new Error(`Cannot backup: .crew directory not found at ${crewDir}`);
  }

  const files = {};
  const checksums = {};
  const directories = [];
  collectCrewEntries(crewDir, crewDir, files, checksums, directories);
  directories.sort(compareNames);

  const workspaceFiles = {};
  const workspaceChecksums = {};
  for (const name of WORKSPACE_FILES) {
    const filePath = path.join(workspace, name);
    if (!fs.existsSync(filePath) || !fs.lstatSync(filePath).isFile()) continue;
    workspaceFiles[name] = fs.readFileSync(filePath, 'utf8');
    workspaceChecksums[name] = sha256(workspaceFiles[name]);
  }

  // Also capture deliverable directories (e.g. applications/) as base64 entries for binary-safe recovery.
  const deliverableFiles = {};
  const deliverableChecksums = {};
  for (const dirName of DELIVERABLE_DIRS) {
    const absDir = path.join(workspace, dirName);
    if (!fs.existsSync(absDir) || !fs.lstatSync(absDir).isDirectory()) continue;
    const walkDeliverables = (cur) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => compareNames(a.name, b.name))) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) walkDeliverables(full);
        else if (entry.isFile()) {
          const rel = toPosixPath(path.relative(workspace, full));
          const buf = fs.readFileSync(full);
          deliverableFiles[rel] = buf.toString('base64');
          deliverableChecksums[rel] = crypto.createHash('sha256').update(buf).digest('hex');
        }
      }
    };
    walkDeliverables(absDir);
  }

  const backupData = {
    _metadata: {
      version: VERSION,
      createdAt: new Date().toISOString(),
      fileCount: Object.keys(files).length,
      directories,
      checksums,
      workspaceChecksums,
      deliverableChecksums
    },
    files,
    workspaceFiles,
    deliverableFiles
  };

  fs.writeFileSync(outFile, JSON.stringify(backupData, null, 2) + '\n', { encoding: 'utf8', flag: options.exclusive ? 'wx' : 'w' });

  return {
    backupPath: outFile,
    fileCount: Object.keys(files).length,
    checksums,
    workspaceFiles: Object.keys(workspaceFiles),
    deliverableFiles: Object.keys(deliverableFiles)
  };
}

/**
 * Restores a cryptographic backup archive with transactional staging,
 * mandatory checksum verification, ledger chain check, and automatic rollback.
 * @param {Object} options
 * @param {string} options.file Backup archive file path
 * @param {string} [options.workspaceDir] Target workspace root
 * @returns {Promise<Object>} Restore verification summary
 */
async function restoreBackup(options = {}) {
  if (!options.file) {
    throw new Error('Missing required backup file path (--file)');
  }
  const backupFile = path.resolve(options.file);
  const workspace = path.resolve(options.workspaceDir || process.cwd());
  const crewDir = path.join(workspace, '.crew');

  if (!fs.existsSync(backupFile)) {
    throw new Error(`Backup file does not exist: ${backupFile}`);
  }

  const raw = fs.readFileSync(backupFile, 'utf8');
  const backup = JSON.parse(raw);

  if (!backup || !backup.files || typeof backup.files !== 'object' || !backup._metadata || !backup._metadata.checksums || typeof backup._metadata.checksums !== 'object') {
    throw new Error('Invalid backup archive structure: missing metadata or file table');
  }

  const declaredDirectories = backup._metadata.directories;
  if (declaredDirectories !== undefined && !Array.isArray(declaredDirectories)) {
    throw new Error('Invalid backup archive structure: directories must be an array');
  }

  // Validate EVERY path and checksum BEFORE touching any live file on disk.
  const directoryPlan = (declaredDirectories || []).map((name) => ({
    name,
    targetPath: resolveEntryTarget(crewDir, name)
  }));
  const filePlan = [];
  // Reject transient lock/temp entries and case-insensitive collisions before touching disk.
  const seenLower = new Set();
  for (const [name, content] of Object.entries(backup.files)) {
    if (typeof content !== 'string') {
      throw new Error(`Invalid backup entry content: ${name}`);
    }
    if (isTransientBackupFile(name)) {
      throw new Error(`Backup archive contains disallowed transient file: ${name}`);
    }
    const lowerKey = name.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Backup archive contains case-insensitive path collision: ${name}`);
    }
    seenLower.add(lowerKey);
    const expectedHash = backup._metadata.checksums[name];
    if (typeof expectedHash !== 'string' || !expectedHash) {
      throw new Error(`Backup archive corrupted: missing checksum for ${name}`);
    }
    const actualHash = sha256(content);
    if (expectedHash !== actualHash) {
      throw new Error(`Backup archive corrupted: checksum mismatch for ${name}`);
    }
    filePlan.push({ name, content, targetPath: resolveEntryTarget(crewDir, name) });
  }
  if (typeof backup.files['snapshot.json'] === 'string' && typeof backup.files['ledger.jsonl'] !== 'string') {
    throw new Error('Invalid backup archive: snapshot.json cannot be restored without canonical ledger.jsonl');
  }
  for (const entry of [...directoryPlan, ...filePlan]) {
    assertNoSymlinkComponents(crewDir, entry.targetPath, entry.name);
  }

  // Profile files at the workspace root (absent in older backups).
  const workspacePlan = [];
  for (const name of WORKSPACE_FILES) {
    const content = backup.workspaceFiles ? backup.workspaceFiles[name] : undefined;
    if (content === undefined) continue;
    if (typeof content !== 'string') throw new Error(`Invalid backup entry content: ${name}`);
    const expectedHash = (backup._metadata.workspaceChecksums || {})[name];
    if (expectedHash !== sha256(content)) throw new Error(`Backup archive corrupted: checksum mismatch for ${name}`);
    const targetPath = path.join(workspace, name);
    const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (existing && existing.isSymbolicLink()) throw traversalError(name);
    workspacePlan.push({ name, content, targetPath, replaces: Boolean(existing) });
  }

  // Deliverable files (e.g. applications/*) — validated strictly inside allowed top-level dirs.
  const deliverablePlan = [];
  if (backup.deliverableFiles && typeof backup.deliverableFiles === 'object') {
    for (const [rel, b64] of Object.entries(backup.deliverableFiles)) {
      if (typeof b64 !== 'string') throw new Error(`Invalid deliverable entry content: ${rel}`);
      const topDir = rel.split('/')[0];
      if (!DELIVERABLE_DIRS.includes(topDir)) throw traversalError(rel);
      const targetPath = resolveEntryTarget(workspace, rel);
      assertNoSymlinkComponents(workspace, targetPath, rel);
      const buf = Buffer.from(b64, 'base64');
      const expectedHash = (backup._metadata.deliverableChecksums || {})[rel];
      const actualHash = crypto.createHash('sha256').update(buf).digest('hex');
      if (typeof expectedHash !== 'string' || !expectedHash || expectedHash !== actualHash) {
        throw new Error(`Backup archive corrupted: checksum mismatch for ${rel}`);
      }
      deliverablePlan.push({ rel, buf, targetPath });
    }
  }

  // Stage and verify the ledger chain in an isolated temp directory BEFORE modifying live state.
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-restore-stage-'));
  let rollbackDir = null;
  let ledgerVerified = false;
  let eventCount = 0;

  try {
    for (const { name } of directoryPlan) {
      fs.mkdirSync(resolveEntryTarget(stageDir, name), { recursive: true });
    }
    for (const { name, content } of filePlan) {
      const stageTarget = resolveEntryTarget(stageDir, name);
      fs.mkdirSync(path.dirname(stageTarget), { recursive: true });
      fs.writeFileSync(stageTarget, content, 'utf8');
    }

    const stagedLedgerPath = path.join(stageDir, 'ledger.jsonl');
    if (fs.existsSync(stagedLedgerPath)) {
      const stagedLedger = new EventLedger({ ledgerPath: stagedLedgerPath });
      const check = stagedLedger.verifyChainIntegrity();
      if (!check.valid) {
        throw new Error(`Restored ledger failed cryptographic chain verification: ${check.reason}`);
      }
      ledgerVerified = true;
      eventCount = check.count;
    }

    if (!fs.existsSync(crewDir)) {
      fs.mkdirSync(crewDir, { recursive: true });
    }

    const applyRestore = async () => {
      // Save rollback copies for ALL target plans (.crew, workspace root, deliverables) and track newly created files.
      rollbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-restore-rollback-'));
      const createdTargets = [];
      const restoreCopies = [];
      const stampSafety = new Date().toISOString().replace(/[:.]/g, '-');

      const snapshotTarget = (key, targetPath) => {
        if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isFile()) {
          const rbTarget = path.join(rollbackDir, crypto.createHash('sha256').update(key).digest('hex'));
          fs.copyFileSync(targetPath, rbTarget);
          restoreCopies.push({ targetPath, rbTarget });
        } else {
          createdTargets.push(targetPath);
        }
      };

      for (const { name, targetPath } of filePlan) snapshotTarget(`crew:${name}`, targetPath);
      const liveSnapshotPath = path.join(crewDir, 'snapshot.json');
      if (!filePlan.some(e => path.resolve(e.targetPath) === path.resolve(liveSnapshotPath))) {
        snapshotTarget('crew:snapshot.json', liveSnapshotPath);
      }
      for (const { name, targetPath } of workspacePlan) snapshotTarget(`ws:${name}`, targetPath);
      for (const { rel, targetPath } of deliverablePlan) snapshotTarget(`del:${rel}`, targetPath);

      try {
        for (const { targetPath } of directoryPlan) {
          fs.mkdirSync(targetPath, { recursive: true });
        }
        for (const { content, targetPath } of filePlan) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, content, 'utf8');
        }
        if (ledgerVerified) {
          await replayLedger({ workspaceDir: workspace, rebuild: true, lockHeld: true });
        }
        for (const { content, targetPath, replaces } of workspacePlan) {
          if (replaces) {
            const primaryCopy = `${targetPath}.pre-restore`;
            if (!fs.existsSync(primaryCopy)) {
              fs.copyFileSync(targetPath, primaryCopy);
            } else {
              fs.copyFileSync(targetPath, `${targetPath}.pre-restore.${stampSafety}`);
            }
          }
          fs.writeFileSync(targetPath, content, 'utf8');
        }
        for (const { buf, targetPath } of deliverablePlan) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, buf);
        }
      } catch (applyErr) {
        // Unified rollback: restore overwritten files AND unlink newly created ones.
        for (const { targetPath, rbTarget } of restoreCopies) {
          try {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.copyFileSync(rbTarget, targetPath);
          } catch (_) {}
        }
        for (const created of createdTargets) {
          try {
            if (fs.existsSync(created)) fs.unlinkSync(created);
          } catch (_) {}
        }
        throw applyErr;
      }
    };

    if (options.lockHeld) {
      await applyRestore();
    } else {
      await withLock(applyRestore, { lockPath: path.join(crewDir, 'ledger.lock'), leaseMs: 30000, timeoutMs: 10000 });
    }

    return {
      restoredFiles: filePlan.map(entry => entry.name),
      restoredWorkspaceFiles: workspacePlan.map(entry => entry.name),
      restoredDeliverableFiles: deliverablePlan.map(entry => entry.rel),
      ledgerVerified,
      eventCount,
      status: ledgerVerified ? 'RESTORE_VERIFIED' : 'RESTORE_PARTIAL_NO_LEDGER'
    };
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
    if (rollbackDir) {
      try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

module.exports = {
  createBackup,
  restoreBackup
};
