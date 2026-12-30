'use strict';

/**
 * JobHunt Crew — Immutable JD Snapshots & Role-Change Diff Tracker (F6)
 *
 * Stores content-hashed, sanitized JD revisions keyed by canonical
 * `provider:company:reqId` (or URL hash). Computes deterministic offline diffs.
 * Never drops, penalizes, or closes vacancies on changes or posting age.
 *
 * @module lib/discovery/jd-snapshot
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeUntrustedText } = require('../guardrails/untrusted-content');
const { normalizeJobUrl } = require('../guardrails/dedup');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const MAX_JD_BYTES = 100 * 1024; // 100 KB cap per revision

function getSnapshotDir(workspaceDir) {
  return path.join(path.resolve(workspaceDir || process.cwd()), '.crew', 'jd-snapshots');
}

function computeSnapshotKey(vacancy = {}) {
  const provider = String(vacancy.provider || vacancy.source || '').trim().toLowerCase();
  const company = String(vacancy.company || '').trim().toLowerCase();
  const reqId = String(vacancy.requisitionId || vacancy.reqId || '').trim().toLowerCase();
  const basis = (provider && company && reqId)
    ? `${provider}:${company}:${reqId}`
    : (vacancy.canonicalUrl || normalizeJobUrl(vacancy.url || '') || vacancy.id || 'unknown');
  return crypto.createHash('sha256').update(basis, 'utf8').digest('hex').slice(0, 20);
}

function snapshotFilePath(workspaceDir, key) {
  const safeKey = String(key || '').replace(/[^a-f0-9]/gi, '').slice(0, 20);
  if (!safeKey) throw new Error('Invalid snapshot key.');
  return path.join(getSnapshotDir(workspaceDir), `${safeKey}.json`);
}

function normalizeJdText(raw) {
  return sanitizeUntrustedText(String(raw || ''))
    .replace(/\r\n/g, '\n')
    .slice(0, MAX_JD_BYTES)
    .trim();
}

function computeRevisionHash(rev) {
  const canonical = JSON.stringify({
    title: rev.title || '',
    location: rev.location || '',
    compensation: rev.compensation || '',
    text: rev.text || ''
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function diffRevisions(prevRev, nextRev) {
  const fieldChanges = [];
  for (const field of ['title', 'location', 'compensation']) {
    const a = String((prevRev && prevRev[field]) || '').trim();
    const b = String((nextRev && nextRev[field]) || '').trim();
    if (a !== b) fieldChanges.push({ field, before: a, after: b });
  }
  const prevLines = new Set(String((prevRev && prevRev.text) || '').split('\n').map(l => l.trim()).filter(Boolean));
  const nextLines = new Set(String((nextRev && nextRev.text) || '').split('\n').map(l => l.trim()).filter(Boolean));
  const linesAdded = [];
  const linesRemoved = [];
  for (const l of nextLines) if (!prevLines.has(l)) linesAdded.push(l);
  for (const l of prevLines) if (!nextLines.has(l)) linesRemoved.push(l);

  const changed = fieldChanges.length > 0 || linesAdded.length > 0 || linesRemoved.length > 0;
  return {
    changed,
    fieldChanges,
    linesAddedCount: linesAdded.length,
    linesRemovedCount: linesRemoved.length,
    linesAdded: linesAdded.slice(0, 50),
    linesRemoved: linesRemoved.slice(0, 50),
    closureInferred: false // Changes NEVER imply closure!
  };
}

function recordJdSnapshot(workspaceDir, vacancy = {}, rawText = '', options = {}) {
  const key = computeSnapshotKey(vacancy);
  const filePath = snapshotFilePath(workspaceDir, key);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  let store = {
    schemaVersion: '1.0.0',
    key,
    jobId: vacancy.id || null,
    provider: vacancy.provider || vacancy.source || null,
    company: vacancy.company || null,
    requisitionId: vacancy.requisitionId || vacancy.reqId || null,
    canonicalUrl: vacancy.canonicalUrl || normalizeJobUrl(vacancy.url || '') || null,
    revisions: []
  };
  if (fs.existsSync(filePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (existing && Array.isArray(existing.revisions)) store = existing;
    } catch (err) {
      // Preserve corrupt history instead of silently wiping revisions.
      try {
        const backupPath = `${filePath}.corrupt.${Date.now()}`;
        if (!fs.existsSync(backupPath)) fs.copyFileSync(filePath, backupPath);
      } catch (_) {}
      throw new Error(`CORRUPT_JD_SNAPSHOT: Failed to parse ${filePath}: ${err.message}`);
    }
  }

  const text = normalizeJdText(rawText || vacancy.jdText || vacancy.description || '');
  const candidate = {
    title: String(vacancy.title || '').trim(),
    location: String(vacancy.location || '').trim(),
    compensation: typeof vacancy.compensation === 'object' && vacancy.compensation !== null
      ? JSON.stringify(vacancy.compensation)
      : String(vacancy.compensation || vacancy.salary || '').trim(),
    text,
    capturedAt: options.capturedAt || new Date().toISOString()
  };
  const hash = computeRevisionHash(candidate);
  const latest = store.revisions[store.revisions.length - 1] || null;

  if (latest && latest.hash === hash) {
    return { key, filePath, deduplicated: true, revisionCount: store.revisions.length, latestHash: hash, diff: { changed: false, fieldChanges: [], linesAddedCount: 0, linesRemovedCount: 0, linesAdded: [], linesRemoved: [], closureInferred: false } };
  }

  const revision = { rev: store.revisions.length + 1, hash, ...candidate };
  store.revisions.push(revision);
  writeFileAtomicWithRetry(filePath, JSON.stringify(store, null, 2) + '\n', 'utf8');

  const diff = latest ? diffRevisions(latest, revision) : { changed: false, initialCapture: true, fieldChanges: [], linesAddedCount: 0, linesRemovedCount: 0, linesAdded: [], linesRemoved: [], closureInferred: false };
  return { key, filePath, deduplicated: false, revisionCount: store.revisions.length, latestHash: hash, diff };
}

function getJdSnapshotHistory(workspaceDir, vacancyOrKey) {
  const key = typeof vacancyOrKey === 'string' && /^[a-f0-9]{20}$/i.test(vacancyOrKey)
    ? vacancyOrKey
    : computeSnapshotKey(vacancyOrKey);
  const filePath = snapshotFilePath(workspaceDir, key);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return null;
  }
}

module.exports = {
  getSnapshotDir,
  computeSnapshotKey,
  recordJdSnapshot,
  getJdSnapshotHistory,
  diffRevisions,
  MAX_JD_BYTES
};
