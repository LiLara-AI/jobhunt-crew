'use strict';

/**
 * JobHunt Crew — Persistent Portal Health & Half-Open Recovery Tracker (F5)
 *
 * Tracks per-board discovery reachability, HTTP codes, latency, consecutive
 * failure streaks, and automatic half-open recovery under `.crew/portal-health.json`.
 * Never drops, penalizes, or closes open vacancies.
 *
 * @module lib/discovery/portal-health
 */

const fs = require('fs');
const path = require('path');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const HEALTH_STATUSES = Object.freeze([
  'reachable', 'empty', 'slug_gone', 'rate_limit', 'auth', 'server', 'network', 'partial', 'unknown'
]);

const FAILURE_STATUSES = new Set(['slug_gone', 'rate_limit', 'auth', 'server', 'network']);
const DEFAULT_DEGRADE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000; // 1h before half-open retry

function getPortalHealthPath(workspaceDir) {
  return path.join(path.resolve(workspaceDir || process.cwd()), '.crew', 'portal-health.json');
}

function boardKey(provider, slug) {
  return `${String(provider || '').toLowerCase().replace(/[^a-z0-9]/g, '')}:${String(slug || '').toLowerCase().trim()}`;
}

function loadPortalHealth(workspaceDir) {
  const filePath = getPortalHealthPath(workspaceDir);
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: '1.0.0', updatedAt: null, boards: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      schemaVersion: parsed.schemaVersion || '1.0.0',
      updatedAt: parsed.updatedAt || null,
      boards: parsed.boards && typeof parsed.boards === 'object' ? parsed.boards : {}
    };
  } catch (err) {
    try {
      const backupPath = `${filePath}.corrupt.${Date.now()}`;
      if (!fs.existsSync(backupPath)) fs.copyFileSync(filePath, backupPath);
    } catch (_) {}
    throw new Error(`CORRUPT_PORTAL_HEALTH: Failed to parse ${filePath}: ${err.message}`);
  }
}

function savePortalHealth(workspaceDir, state) {
  const filePath = getPortalHealthPath(workspaceDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = {
    schemaVersion: '1.0.0',
    updatedAt: new Date().toISOString(),
    boards: state.boards || {}
  };
  writeFileAtomicWithRetry(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return filePath;
}

function classifyFailureStatus(statusCode, errMessage = '') {
  const code = Number(statusCode || 0);
  if (code === 404 || code === 410) return 'slug_gone';
  if (code === 429) return 'rate_limit';
  if (code === 401 || code === 403) return 'auth';
  if (code >= 500) return 'server';
  if (/timeout|enotfound|econn|network|dns|socket/i.test(String(errMessage || ''))) return 'network';
  return 'unknown';
}

function recordBoardCheck(workspaceDir, entry = {}, options = {}) {
  const threshold = options.threshold || DEFAULT_DEGRADE_THRESHOLD;
  const cooldownMs = options.cooldownMs || DEFAULT_COOLDOWN_MS;
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const key = boardKey(entry.provider, entry.slug);
  const state = loadPortalHealth(workspaceDir);
  const prev = state.boards[key] || {
    key,
    provider: String(entry.provider || ''),
    slug: String(entry.slug || ''),
    consecutiveFailures: 0,
    totalChecks: 0,
    totalSuccesses: 0,
    degraded: false,
    circuitState: 'closed',
    lastSuccessAt: null,
    lastFailureAt: null,
    nextRetryAt: null,
    lastStatus: null,
    lastHttpStatus: null,
    lastLatencyMs: null,
    lastJobCount: 0,
    lastError: null
  };

  const status = HEALTH_STATUSES.includes(entry.status) ? entry.status : 'unknown';
  const isSuccess = status === 'reachable' || status === 'empty' || status === 'partial';
  const isFailure = FAILURE_STATUSES.has(status);

  prev.totalChecks += 1;
  prev.lastStatus = status;
  prev.lastHttpStatus = entry.httpStatus !== undefined ? entry.httpStatus : prev.lastHttpStatus;
  prev.lastLatencyMs = typeof entry.latencyMs === 'number' ? Math.max(0, Math.round(entry.latencyMs)) : prev.lastLatencyMs;
  prev.lastCheckedAt = nowIso;

  if (isSuccess) {
    prev.totalSuccesses += 1;
    prev.consecutiveFailures = 0;
    prev.degraded = false;
    prev.circuitState = 'closed'; // Half-open -> closed recovery!
    prev.lastSuccessAt = nowIso;
    prev.nextRetryAt = null;
    prev.lastError = null;
    if (typeof entry.jobCount === 'number') prev.lastJobCount = entry.jobCount;
  } else if (isFailure) {
    prev.consecutiveFailures += 1;
    prev.lastFailureAt = nowIso;
    prev.lastError = entry.error ? String(entry.error).slice(0, 300) : status;
    if (prev.consecutiveFailures >= threshold) {
      prev.degraded = true;
      prev.circuitState = 'open';
      prev.nextRetryAt = new Date(nowMs + cooldownMs).toISOString();
    }
  }

  state.boards[key] = prev;
  savePortalHealth(workspaceDir, state);
  return prev;
}

function shouldProbeBoard(workspaceDir, provider, slug, nowMs = Date.now()) {
  const state = loadPortalHealth(workspaceDir);
  const rec = state.boards[boardKey(provider, slug)];
  if (!rec || rec.circuitState !== 'open') return { probe: true, circuitState: rec ? rec.circuitState : 'closed' };
  const retryAt = rec.nextRetryAt ? Date.parse(rec.nextRetryAt) : 0;
  if (!Number.isFinite(retryAt) || nowMs >= retryAt) {
    // Cooldown elapsed -> allow a half-open probe so recovered boards heal automatically!
    return { probe: true, circuitState: 'half_open' };
  }
  return { probe: false, circuitState: 'open', nextRetryAt: rec.nextRetryAt };
}

function summarizePortalHealth(workspaceDir) {
  const state = loadPortalHealth(workspaceDir);
  const boards = Object.values(state.boards || {});
  const degraded = boards.filter(b => b.degraded);
  return {
    totalBoards: boards.length,
    healthyCount: boards.length - degraded.length,
    degradedCount: degraded.length,
    degradedBoards: degraded.map(b => ({
      key: b.key,
      provider: b.provider,
      slug: b.slug,
      consecutiveFailures: b.consecutiveFailures,
      lastStatus: b.lastStatus,
      lastError: b.lastError,
      nextRetryAt: b.nextRetryAt
    })),
    boards
  };
}

module.exports = {
  HEALTH_STATUSES,
  getPortalHealthPath,
  boardKey,
  loadPortalHealth,
  savePortalHealth,
  classifyFailureStatus,
  recordBoardCheck,
  shouldProbeBoard,
  summarizePortalHealth
};
