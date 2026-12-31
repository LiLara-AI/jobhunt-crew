'use strict';

/**
 * JobHunt Crew — Shared Readiness & Draft-Hash Gate
 * Single deterministic source of truth for CV/CL hashing, pack readiness,
 * and human-submit readiness across CLI, MCP, Command Center, and apply packs.
 *
 * @module lib/guardrails/readiness
 */

const crypto = require('crypto');

const PRIVILEGED_EVENTS = Object.freeze(new Set([
  'CLAIMS_VERIFIED',
  'BLIND_REVIEW_RECORDED',
  'CLAIM_CONFIRMED',
  'OUTREACH_APPROVED',
  'EXCLUSION_RESTORED'
]));

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map(v => (v === undefined || typeof v === 'function' || typeof v === 'symbol') ? 'null' : stableStringify(v)).join(',') + ']';
  }
  const keys = Object.keys(obj)
    .filter(k => obj[k] !== undefined && typeof obj[k] !== 'function' && typeof obj[k] !== 'symbol')
    .sort();
  return '{' + keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',') + '}';
}

function safeDraftStr(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') {
    try { return stableStringify(v); } catch (_) { return '[unserializable]'; }
  }
  try { return String(v); } catch (_) { return '[unserializable]'; }
}

/**
 * Unambiguous domain-separated SHA-256 hash of a draft's CV, cover letter, and optional AST.
 * Distinguishes {"cvText":"ab","clText":""} from {"cvText":"a","clText":"b"}.
 * Preserves exact v1 hash when `tailoredCv` is absent.
 */
function computeDraftHash(cvText, clText = '', tailoredCv = null) {
  const payload = {
    v: 1,
    cvText: safeDraftStr(cvText),
    clText: safeDraftStr(clText),
    ...(tailoredCv && typeof tailoredCv === 'object' ? { tailoredCv } : {})
  };
  return crypto.createHash('sha256').update(stableStringify(payload), 'utf8').digest('hex');
}

/**
 * Legacy single-text SHA-256 used by older toolVerifyDraft callers (cvText only).
 */
function computeCvTextHash(cvText) {
  return crypto.createHash('sha256').update(safeDraftStr(cvText), 'utf8').digest('hex');
}

function getEffectiveDraftHash(app) {
  if (!app || !app.draft) return null;
  // ALWAYS hash non-empty draft content; NEVER accept a caller-supplied content-less draftHash.
  const hasTailoredCv = Boolean(app.draft.tailoredCv && typeof app.draft.tailoredCv === 'object');
  const cvStr = safeDraftStr(app.draft.cvText);
  const clStr = safeDraftStr(app.draft.clText);
  const hasDraftContent =
    cvStr.trim().length > 0 ||
    clStr.trim().length > 0 ||
    hasTailoredCv;
  if (!hasDraftContent) return null;
  return computeDraftHash(cvStr, clStr, hasTailoredCv ? app.draft.tailoredCv : null);
}

/**
 * Strictly checks whether `inputText` represents the registered draft (exact CV-only
 * when no CL exists, or non-overlapping CV + CL with only whitespace/section dividers
 * around/between them when both exist). Rejects substring collisions and extra text.
 */
function matchesRegisteredDraft(inputText, cvText, clText, tailoredCv = null) {
  if (tailoredCv && typeof tailoredCv === 'object') return false;
  if (typeof inputText !== 'string') return false;
  if (cvText !== undefined && cvText !== null && typeof cvText !== 'string') return false;
  if (clText !== undefined && clText !== null && typeof clText !== 'string') return false;
  const draftNorm = inputText.trim();
  const cvNorm = (cvText || '').trim();
  const clNorm = (clText || '').trim();
  if (!draftNorm) return false;
  if (!clNorm) return Boolean(cvNorm) && draftNorm === cvNorm;
  if (!cvNorm) return draftNorm === clNorm;
  const isDividerOnly = (s) => {
    const cleaned = String(s || '')
      .replace(/(?:^|\n)\s*#{1,6}\s*(?:cv|resume|curriculum vitae|cover letter|application letter|السيرة الذاتية|خطاب التغطية)\s*:?\s*(?=\n|$)/gi, '\n')
      .replace(/[-=_*\s]+/g, '');
    return cleaned.length === 0;
  };
  const tryOrder = (first, second) => {
    const idx1 = draftNorm.indexOf(first);
    if (idx1 === -1) return false;
    const prefix = draftNorm.slice(0, idx1);
    const afterFirst = draftNorm.slice(idx1 + first.length);
    const idx2 = afterFirst.indexOf(second);
    if (idx2 === -1) return false;
    const between = afterFirst.slice(0, idx2);
    const suffix = afterFirst.slice(idx2 + second.length);
    return isDividerOnly(prefix) && isDividerOnly(between) && isDividerOnly(suffix);
  };
  return tryOrder(cvNorm, clNorm) || tryOrder(clNorm, cvNorm);
}

function hashMatchesDraft(recordedHash, app) {
  if (!recordedHash || typeof recordedHash !== 'string') return false;
  const trimmed = recordedHash.trim();
  if (!trimmed) return false;
  const canonical = getEffectiveDraftHash(app);
  if (!canonical) return false;
  if (trimmed === canonical) return true;
  // Backward compatibility ONLY when the draft has no cover letter/AST and recorded hash matches cvText
  const hasCl = !!(app && app.draft && safeDraftStr(app.draft.clText).trim().length > 0);
  const hasAst = !!(app && app.draft && app.draft.tailoredCv && typeof app.draft.tailoredCv === 'object');
  if (!hasCl && !hasAst && app && app.draft && typeof app.draft.cvText === 'string') {
    return trimmed === computeCvTextHash(app.draft.cvText);
  }
  if (!hasCl && hasAst && !safeDraftStr(app.draft.cvText).trim()) {
    const astHash = crypto.createHash('sha256').update(`jhc-cv-doc-v1\0${stableStringify(app.draft.tailoredCv)}`, 'utf8').digest('hex');
    if (trimmed === astHash) return true;
  }
  return false;
}

/**
 * Evaluates whether an application in snapshot state is strictly ready for
 * packaging or submission. Never trusts `status === 'ready'` alone and fails
 * closed on missing or mismatched draftHash values.
 *
 * @param {Object} snapshot
 * @param {string} jobId
 * @param {Object} [options]
 * @param {boolean} [options.allowLegacyUnhashed=false]
 * @returns {{ ok: boolean, reasons: string[], draftHash: string|null, job: Object|null, app: Object|null }}
 */
function evaluateApplicationReadiness(snapshot, jobId, options = {}) {
  const reasons = [];
  const jobs = (snapshot && snapshot.jobs) || {};
  const apps = (snapshot && snapshot.applications) || {};
  const job = jobId && jobs[jobId] ? jobs[jobId] : null;
  const app = jobId && apps[jobId] ? apps[jobId] : null;

  if (!jobId || typeof jobId !== 'string') {
    return { ok: false, reasons: ['Missing job ID.'], draftHash: null, job: null, app: null };
  }
  if (!app) {
    return { ok: false, reasons: ['No application draft or passed claim verification exists for this job.'], draftHash: null, job, app: null };
  }

  const ver = app.verification;
  const rev = app.review;
  const vCount = ver && typeof ver.violationsCount === 'number' && Number.isInteger(ver.violationsCount)
    ? ver.violationsCount
    : (ver && Array.isArray(ver.violations) ? ver.violations.length : 0);

  if (!ver || ver.passed !== true || vCount > 0 || (Array.isArray(ver.violations) && ver.violations.length > 0)) {
    reasons.push('Claim verification has not passed with zero violations.');
  }
  if (!rev || rev.verdict !== 'APPROVE') {
    reasons.push('Blind review panel verdict is not APPROVE.');
  }

  const draftHash = getEffectiveDraftHash(app);
  if (draftHash) {
    if (!ver || !ver.draftHash) {
      if (!options.allowLegacyUnhashed) {
        reasons.push('Claim verification is missing draftHash binding.');
      }
    } else if (!hashMatchesDraft(ver.draftHash, app)) {
      reasons.push('Recorded claim verification hash does not match the current draft.');
    }

    if (!rev || !rev.draftHash) {
      if (!options.allowLegacyUnhashed) {
        reasons.push('Blind review is missing draftHash binding.');
      }
    } else if (!hashMatchesDraft(rev.draftHash, app)) {
      reasons.push('Recorded blind review hash does not match the current draft.');
    }
  } else if (!options.allowLegacyUnhashed) {
    reasons.push('Application draft is missing draftHash content.');
  }

  return { ok: reasons.length === 0, reasons, draftHash, job, app };
}

function assertApplicationReadyForPack(snapshot, jobId, options = {}) {
  const res = evaluateApplicationReadiness(snapshot, jobId, options);
  if (!res.ok) {
    throw new Error(`GUARDRAIL_VIOLATION: Package cannot be marked ready. ${res.reasons.join(' ')}`);
  }
  return res;
}

function assertApplicationReadyForSubmit(snapshot, jobId, options = {}) {
  const res = evaluateApplicationReadiness(snapshot, jobId, options);
  if (!res.ok) {
    throw new Error(`GUARDRAIL_VIOLATION: Cannot submit unverified application. ${res.reasons.join(' ')}`);
  }
  return res;
}

module.exports = {
  PRIVILEGED_EVENTS,
  stableStringify,
  safeDraftStr,
  computeDraftHash,
  computeCvTextHash,
  getEffectiveDraftHash,
  matchesRegisteredDraft,
  hashMatchesDraft,
  evaluateApplicationReadiness,
  assertApplicationReadyForPack,
  assertApplicationReadyForSubmit
};
