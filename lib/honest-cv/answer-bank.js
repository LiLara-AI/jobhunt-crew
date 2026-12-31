'use strict';

/**
 * JobHunt Crew — Verified Screening Answer Bank (F4)
 *
 * Persists candidate-approved answers for recurring application questions under
 * `.crew/answer-bank.json` with deterministic claim-ID binding, dossier hash
 * staleness detection, and strict blocking of sensitive/auth/EEO/salary fields.
 * Zero external dependencies.
 *
 * @module lib/honest-cv/answer-bank
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyDraftFacts } = require('./cv-document');
const { filterVisibleClaims, claimHasConfirmMarker } = require('./dossier');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const SENSITIVE_QUESTION_RE = /\b(?:password|passwd|otp|nafath|2fa|mfa|captcha|ssn|social\s+security|national\s+id|iqama\s+number|passport|bank\s+account|iban|credit\s+card|gender|ethnicity|race|veteran|disability|religion|marital\s+status|date\s+of\s+birth|dob|security\s+clearance|visa\s+status|sponsorship|authori[sz]ed\s+to\s+work|work\s+authori[sz]ation|salary\s+expectations?|expected\s+salary|current\s+salary|desired\s+salary|target\s+salary|salary\s+range|expected\s+compensation|current\s+compensation|total\s+compensation|compensation\s+expectations?)\b|كلمة\s*المرور|رمز\s*التحقق|نفاذ|رقم\s*الهوية|رقم\s*الجواز|الراتب\s*المتوقع|الجنس|الحالة\s*الاجتماعية/i;

function normalizeQuestionKey(question) {
  return String(question || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function isSensitiveQuestion(question) {
  return SENSITIVE_QUESTION_RE.test(String(question || ''));
}

function hashClaimsSubset(dossier, claimIds = []) {
  const claims = Array.isArray(dossier && dossier.claims) ? dossier.claims : [];
  const idSet = new Set(claimIds.map(id => String(id).replace(/^\[|\]$/g, '').trim()));
  const subset = idSet.size > 0
    ? claims.filter(c => c && idSet.has(String(c.id || '').replace(/^\[|\]$/g, '').trim()))
    : [];
  const canonical = subset
    .map(c => `${c.id}|${c.status || ''}|${c.visibility || 'public'}|${c.text || c.statement || ''}`)
    .sort()
    .join('\n');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24);
}

function getAnswerBankPath(workspaceDir) {
  return path.join(path.resolve(workspaceDir || process.cwd()), '.crew', 'answer-bank.json');
}

function loadAnswerBank(workspaceDir) {
  const filePath = getAnswerBankPath(workspaceDir);
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: '1.0.0', updatedAt: null, entries: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Answer bank root must be a JSON object.');
    }
    return {
      schemaVersion: parsed.schemaVersion || '1.0.0',
      updatedAt: parsed.updatedAt || null,
      entries: Array.isArray(parsed.entries) ? parsed.entries : []
    };
  } catch (err) {
    // Preserve corrupt file instead of silently erasing user answers on next write.
    try {
      const backupPath = `${filePath}.corrupt.${Date.now()}`;
      if (!fs.existsSync(backupPath)) fs.copyFileSync(filePath, backupPath);
    } catch (_) {}
    throw new Error(`CORRUPT_ANSWER_BANK: Failed to parse ${filePath}: ${err.message}`);
  }
}

function saveAnswerBank(workspaceDir, bank) {
  const filePath = getAnswerBankPath(workspaceDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = {
    schemaVersion: '1.0.0',
    updatedAt: new Date().toISOString(),
    entries: Array.isArray(bank.entries) ? bank.entries : []
  };
  writeFileAtomicWithRetry(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { filePath, count: payload.entries.length };
}

function evaluateEntryStaleness(entry, dossier, options = {}) {
  if (!entry || typeof entry !== 'object') return { stale: true, reason: 'invalid_entry' };
  const ids = Array.isArray(entry.claimIds) ? entry.claimIds : [];
  if (ids.length === 0) return { stale: false, reason: null };
  if (!dossier || !Array.isArray(dossier.claims)) return { stale: true, reason: 'dossier_missing' };
  const allowAsk = new Set((Array.isArray(options.allowAsk) ? options.allowAsk : []).map(x => String(x).replace(/^\[|\]$/g, '').trim()));

  for (const rawId of ids) {
    const id = String(rawId).replace(/^\[|\]$/g, '').trim();
    const claim = dossier.claims.find(c => c && String(c.id).replace(/^\[|\]$/g, '').trim() === id);
    if (!claim) return { stale: true, reason: `claim_removed:${id}` };
    if (String(claim.status || '').toUpperCase() !== 'VERIFIED' || claim.pendingConfirmation === true || claimHasConfirmMarker(claim)) return { stale: true, reason: `claim_unconfirmed:${id}` };
    const vis = String(claim.visibility || 'public').trim().toLowerCase();
    if (vis === 'hidden') return { stale: true, reason: `claim_hidden:${id}` };
    if (vis === 'ask' && !allowAsk.has(id)) return { stale: true, reason: `claim_ask_consent_required:${id}` };
  }
  const currentHash = hashClaimsSubset(dossier, ids);
  if (entry.claimsHash && entry.claimsHash !== currentHash) {
    return { stale: true, reason: 'claim_content_changed' };
  }
  return { stale: false, reason: null };
}

function addVerifiedAnswer(workspaceDir, { question, answer, topic = 'general', claimIds = [], dossier = null, approvedBy = 'human', allowAsk = [] } = {}) {
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (!q) throw new Error('Question text is required.');
  if (!a) throw new Error('Answer text is required.');
  if (isSensitiveQuestion(q)) {
    throw new Error('BLOCKED_SENSITIVE_FIELD: Credentials, OTPs, EEO, clearance, visa, and salary fields cannot be stored for auto-fill.');
  }
  if (!dossier || typeof dossier !== 'object') {
    throw new Error('DOSSIER_REQUIRED: A candidate dossier is required to verify answers before storing in the Answer Bank.');
  }

  const normalizedIds = Array.isArray(claimIds)
    ? [...new Set(claimIds.map(id => String(id).replace(/^\[|\]$/g, '').trim()).filter(Boolean))]
    : [];

  // Reject any bound claim that is missing, unconfirmed, hidden, or unconsented ask.
  const visRes = filterVisibleClaims(dossier, { allowAsk });
  const visibleMap = new Map(visRes.visible.map(c => [String(c.id || '').replace(/^\[|\]$/g, '').trim(), c]));
  for (const cid of normalizedIds) {
    const matched = visibleMap.get(cid);
    if (!matched) {
      throw new Error(`CLAIM_NOT_VISIBLE: Claim [${cid}] is missing, hidden, or requires explicit ask consent.`);
    }
    if (String(matched.status || '').toUpperCase() !== 'VERIFIED' || matched.pendingConfirmation === true || claimHasConfirmMarker(matched)) {
      throw new Error(`CLAIM_UNCONFIRMED: Claim [${cid}] is not VERIFIED.`);
    }
  }

  // Verify every non-empty answer regardless of word count (short answers can still fabricate facts/credentials).
  // The cited claims were allowed above, also the ones the user shares only on request.
  const cited = normalizedIds.map(id => String(visibleMap.get(id).text || ''));
  const verification = verifyDraftFacts(a, dossier, { facts: cited });
  if (verification.passed !== true) {
    throw new Error(`CLAIM_VERIFICATION_FAILED: ${verification.violations.map(v => `"${v.words}" is not something the user said. ${v.fix}`).join(' ')}`);
  }

  const bank = loadAnswerBank(workspaceDir);
  const key = normalizeQuestionKey(q);
  const now = new Date().toISOString();
  const claimsHash = dossier ? hashClaimsSubset(dossier, normalizedIds) : null;
  const entryId = `ans_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 10)}`;

  const existingIdx = bank.entries.findIndex(e => e.key === key || e.id === entryId);
  const record = {
    id: entryId,
    key,
    question: q,
    topic: String(topic || 'general').trim(),
    answer: a,
    claimIds: normalizedIds,
    claimsHash,
    approvedBy: String(approvedBy || 'human'),
    approvedAt: now,
    usageCount: existingIdx >= 0 ? (bank.entries[existingIdx].usageCount || 0) : 0,
    updatedAt: now
  };

  if (existingIdx >= 0) bank.entries[existingIdx] = record;
  else bank.entries.push(record);
  saveAnswerBank(workspaceDir, bank);
  return record;
}

function removeAnswer(workspaceDir, idOrKey) {
  const needle = String(idOrKey || '').trim();
  const normKey = normalizeQuestionKey(needle);
  const bank = loadAnswerBank(workspaceDir);
  const before = bank.entries.length;
  bank.entries = bank.entries.filter(e => e.id !== needle && e.key !== normKey);
  if (bank.entries.length === before) return { removed: false, count: before };
  saveAnswerBank(workspaceDir, bank);
  return { removed: true, count: bank.entries.length };
}

function listAnswers(workspaceDir, dossier = null) {
  const bank = loadAnswerBank(workspaceDir);
  return bank.entries.map(entry => ({
    ...entry,
    ...evaluateEntryStaleness(entry, dossier)
  }));
}

function matchAnswer(workspaceDir, question, dossier = null) {
  const q = String(question || '').trim();
  if (!q || isSensitiveQuestion(q)) {
    return { matched: false, blocked: isSensitiveQuestion(q), reason: isSensitiveQuestion(q) ? 'sensitive_field_requires_human' : 'empty_question', entry: null };
  }
  const key = normalizeQuestionKey(q);
  const qTokens = new Set(key.split(' ').filter(t => t.length >= 3));
  const entries = listAnswers(workspaceDir, dossier);

  let best = null;
  let bestScore = 0;
  for (const entry of entries) {
    if (entry.stale) continue;
    if (entry.key === key) {
      best = entry;
      bestScore = 1;
      break;
    }
    const eTokens = entry.key.split(' ').filter(t => t.length >= 3);
    if (eTokens.length === 0 || qTokens.size === 0) continue;
    const overlap = eTokens.filter(t => qTokens.has(t)).length;
    const jaccard = overlap / new Set([...eTokens, ...qTokens]).size;
    if (jaccard > bestScore) {
      bestScore = jaccard;
      best = entry;
    }
  }
  if (best && bestScore >= 0.6) {
    return { matched: true, blocked: false, confidence: Number(bestScore.toFixed(2)), entry: best };
  }
  return { matched: false, blocked: false, confidence: Number(bestScore.toFixed(2)), entry: null };
}

function rollupUnansweredQuestions(workspaceDir, questions = [], dossier = null) {
  const counts = new Map();
  for (const raw of questions) {
    const q = String(raw || '').trim();
    if (!q) continue;
    const res = matchAnswer(workspaceDir, q, dossier);
    if (!res.matched) {
      const key = normalizeQuestionKey(q);
      const prev = counts.get(key) || { question: q, count: 0, sensitive: res.blocked === true };
      prev.count += 1;
      counts.set(key, prev);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count);
}

module.exports = {
  getAnswerBankPath,
  loadAnswerBank,
  saveAnswerBank,
  addVerifiedAnswer,
  removeAnswer,
  listAnswers,
  matchAnswer,
  rollupUnansweredQuestions,
  isSensitiveQuestion,
  normalizeQuestionKey,
  evaluateEntryStaleness
};
