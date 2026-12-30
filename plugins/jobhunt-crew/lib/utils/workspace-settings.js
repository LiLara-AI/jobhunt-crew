'use strict';

/**
 * JobHunt Crew — Shared Workspace Settings & Atomic File Utilities
 *
 * Clean-room, zero-dependency helper for reading/writing `.crew/settings.json`
 * and performing atomic temp-file writes with random nonces, Windows EPERM/EBUSY
 * rename retries, and cross-process lockfile synchronization.
 *
 * @module lib/utils/workspace-settings
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SETTINGS_FILENAME = 'settings.json';
const SETTINGS_LOCK_FILENAME = 'settings.lock';

function getSettingsPath(workspaceDir) {
  return path.join(path.resolve(workspaceDir || process.cwd()), '.crew', SETTINGS_FILENAME);
}

function getSettingsLockPath(workspaceDir) {
  return path.join(path.resolve(workspaceDir || process.cwd()), '.crew', SETTINGS_LOCK_FILENAME);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {}
}

/**
 * Atomically writes `content` to `filePath` via a sibling temp file carrying
 * a cryptographic random nonce, retrying rename briefly on Windows EPERM/EBUSY,
 * and cleaning up the temp file if writing or renaming fails.
 */
function writeFileAtomicWithRetry(filePath, content, encoding = 'utf8') {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${nonce}`;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, content, encoding);
    const maxAttempts = process.platform === 'win32' ? 5 : 2;
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        return filePath;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt + 1 < maxAttempts) {
          sleepSync(20 + attempt * 20);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } finally {
    if (!renamed) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {}
    }
  }
}

/**
 * Reads `.crew/settings.json` safely without throwing or overwriting corrupt files.
 *
 * @param {string} workspaceDir
 * @returns {{ ok: boolean, missing: boolean, corrupt: boolean, error: string|null, settings: object, filePath: string }}
 */
function readWorkspaceSettings(workspaceDir) {
  const filePath = getSettingsPath(workspaceDir);
  if (!fs.existsSync(filePath)) {
    return { ok: true, missing: true, corrupt: false, error: null, settings: {}, filePath };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        missing: false,
        corrupt: true,
        error: `Settings file "${filePath}" must contain a JSON object.`,
        settings: {},
        filePath
      };
    }
    return { ok: true, missing: false, corrupt: false, error: null, settings: parsed, filePath };
  } catch (err) {
    return {
      ok: false,
      missing: false,
      corrupt: true,
      error: `Settings file "${filePath}" is corrupt JSON: ${err.message}`,
      settings: {},
      filePath
    };
  }
}

/**
 * Executes a simple synchronous cross-process lockfile section for small local
 * metadata files (`.export-cache.json`, `discovered-portals.json`, `settings.json`).
 */
function withSyncFileLock(lockPath, fn, timeoutMs = 5000) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }));
      break;
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EBUSY')) {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 10000) {
            try { fs.unlinkSync(lockPath); } catch (_) {}
            continue;
          }
        } catch (_) {}
        sleepSync(15 + Math.floor(Math.random() * 25));
      } else {
        throw err;
      }
    }
  }

  if (fd === null) {
    throw new Error(`LOCK_TIMEOUT: Could not acquire lock "${lockPath}" within ${timeoutMs}ms.`);
  }

  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.unlinkSync(lockPath);
        break;
      } catch (err) {
        if (err && err.code === 'ENOENT') break;
        sleepSync(15);
      }
    }
  }
}

module.exports = {
  SETTINGS_FILENAME,
  SETTINGS_LOCK_FILENAME,
  getSettingsPath,
  getSettingsLockPath,
  writeFileAtomicWithRetry,
  readWorkspaceSettings,
  withSyncFileLock
};
