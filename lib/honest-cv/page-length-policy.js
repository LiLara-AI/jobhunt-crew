'use strict';

/**
 * JobHunt Crew — Adaptive Rendered-Page Length Policy
 *
 * Replaces fixed word-count penalties with market- and seniority-aware soft bands
 * over actual rendered PDF pages. Hard blocks apply ONLY to explicit stated
 * employer/destination page limits (e.g. US Federal / USAJOBS 2-page rule) or
 * explicit user limits. Never auto-trims verified content.
 *
 * @module lib/honest-cv/page-length-policy
 */

const fs = require('fs');
const path = require('path');

const TRAILING_PAGE_MIN_FILL = 0.30;
const EXEC_TITLE_RE = /\b(?:director|vp|vice\s+president|chief|ceo|cto|cfo|coo|cio|ciso|cpo|managing\s+director|general\s+manager|head\s+of|board|mega[- ]?project|program\s+director|رئيس|نائب\s+رئيس|مدير\s+عام)\b/i;
const ACADEMIC_RE = /\b(?:academic|research\s+(?:scientist|fellow|professor|lead)|clinical|physician|professor|faculty|postdoc|publication|grant|principal\s+investigator)\b/i;

const SOFT_BANDS = Object.freeze({
  us: Object.freeze({
    early: [1, 1],
    mid: [1, 2],
    senior: [2, 3]
  }),
  eu: Object.freeze({
    early: [1, 2],
    mid: [2, 2],
    senior: [2, 3]
  }),
  gcc: Object.freeze({
    early: [1, 2],
    mid: [2, 3],
    senior: [2, 4]
  })
});

let DESTINATION_LIMITS_CACHE = null;

function loadDestinationLimits() {
  if (!DESTINATION_LIMITS_CACHE) {
    const file = path.join(__dirname, 'data', 'destination-limits.json');
    DESTINATION_LIMITS_CACHE = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return DESTINATION_LIMITS_CACHE;
}

function normalizeMarket(rawMarket) {
  const m = String(rawMarket || '').trim().toLowerCase();
  if (!m) return 'gcc';
  if (/^(?:us|usa|united\s+states|ca|canada|na|north[- ]?america)$/.test(m)) return 'us';
  if (/^(?:eu|uk|europe|de|fr|nl|es|it|se|ie|ch|gb|dach)$/.test(m)) return 'eu';
  if (/^(?:gcc|ksa|sa|saudi|ae|uae|qa|qatar|kw|kuwait|bh|bahrain|om|oman|mena|middle[- ]?east)$/.test(m)) return 'gcc';
  return null;
}

function resolveSeniorityTier({ yearsExperience, seniorityTier, title } = {}) {
  const explicit = String(seniorityTier || '').trim().toLowerCase();
  if (['early', 'mid', 'senior', 'exec', 'executive', 'director'].includes(explicit)) {
    if (explicit === 'exec' || explicit === 'executive' || explicit === 'director') return 'senior';
    return explicit;
  }
  // Role scope takes precedence over tenure at boundary.
  if (title && EXEC_TITLE_RE.test(String(title))) return 'senior';
  const yrs = Number(yearsExperience);
  if (!Number.isFinite(yrs) || yrs < 0) return 'mid';
  if (yrs < 5) return 'early';
  if (yrs < 12) return 'mid';
  return 'senior';
}

function resolvePageLengthPolicy(input = {}) {
  const roleFamily = String(input.roleFamily || '').trim().toLowerCase();
  const isAcademic = input.isAcademic === true ||
    ACADEMIC_RE.test(roleFamily) ||
    ACADEMIC_RE.test(String(input.title || '')) ||
    roleFamily === 'healthcare-research' ||
    roleFamily === 'academic';

  const market = normalizeMarket(input.market || input.country);
  const seniority = resolveSeniorityTier({
    yearsExperience: input.yearsExperience,
    seniorityTier: input.seniorityTier,
    title: input.title || input.targetTitle
  });

  // Destination rule lookup (dated sourced data, never hardcoded magic constants)
  const destId = String(input.destination || '').trim().toLowerCase();
  const destTable = loadDestinationLimits();
  const destRule = destId && Array.isArray(destTable.limits)
    ? destTable.limits.find(l => l.id === destId) || null
    : null;

  // Hard-limit precedence: explicit posting limit > destination rule > user override.
  // A user override may tighten an existing hard limit, never loosen it.
  const positiveInt = v => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
  };
  const explicitPosting = positiveInt(input.statedPageLimit);
  const destLimit = destRule ? positiveInt(destRule.hardMaxPages) : null;
  const userLimit = positiveInt(input.userPageLimit);

  let hardLimit = null;
  let hardLimitSource = null;
  if (explicitPosting !== null) {
    hardLimit = explicitPosting;
    hardLimitSource = 'employer-stated';
  } else if (destLimit !== null) {
    hardLimit = destLimit;
    hardLimitSource = `destination:${destRule.id}`;
  }
  if (userLimit !== null) {
    if (hardLimit === null || userLimit < hardLimit) {
      hardLimit = userLimit;
      hardLimitSource = 'user-override';
    }
  }

  let targetMin = null;
  let targetMax = null;
  let uncapped = false;
  if (isAcademic) {
    uncapped = true;
  } else if (market && SOFT_BANDS[market]) {
    [targetMin, targetMax] = SOFT_BANDS[market][seniority];
  }

  return {
    market,
    seniority,
    roleFamily: roleFamily || 'general',
    uncapped,
    targetMin,
    targetMax,
    hardLimit,
    hardLimitSource,
    destinationRule: destRule,
    trailingPageMinFill: TRAILING_PAGE_MIN_FILL
  };
}

/**
 * Evaluates a rendered CV against its resolved page-length policy.
 * Zero points are ever deducted solely for page count or word count.
 */
function evaluatePageLength(metrics = {}, policyInput = {}) {
  const policy = (policyInput && Object.prototype.hasOwnProperty.call(policyInput, 'trailingPageMinFill'))
    ? policyInput
    : resolvePageLengthPolicy(policyInput);

  const renderedPages = (typeof metrics.renderedPages === 'number' && Number.isFinite(metrics.renderedPages) && metrics.renderedPages >= 1)
    ? Math.floor(metrics.renderedPages)
    : null;
  const lastPageFill = (typeof metrics.lastPageFill === 'number' && Number.isFinite(metrics.lastPageFill))
    ? Number(metrics.lastPageFill.toFixed(4))
    : null;
  const weakBulletShare = Number(metrics.weakBulletShare || 0);
  const duplicateShingleRatio = Number(metrics.duplicateShingleRatio || 0);

  const blockers = [];
  const warnings = [];
  const deductions = [];
  let lengthPenalty = 0;

  // Hard limit gate ONLY for explicit stated/destination/user limits (never auto-trims)
  if (policy.hardLimit !== null) {
    if (renderedPages === null) {
      blockers.push({
        code: 'UNMEASURED_HARD_LIMIT',
        message: `Destination requires a hard <= ${policy.hardLimit}-page limit (${policy.hardLimitSource}), but rendered page count could not be measured.`
      });
    } else if (renderedPages > policy.hardLimit) {
      blockers.push({
        code: 'PAGE_LIMIT_EXCEEDED',
        hardLimit: policy.hardLimit,
        renderedPages,
        source: policy.hardLimitSource,
        message: `Rendered CV is ${renderedPages} page(s), exceeding hard ${policy.hardLimit}-page limit (${policy.hardLimitSource}). Remove lower-priority bullets manually; auto-trim is disabled.`
      });
    }
  }

  // Advisory review when above soft band (0 penalty solely for length!)
  if (!policy.uncapped && policy.targetMax !== null && renderedPages !== null && renderedPages > policy.targetMax) {
    warnings.push({
      code: 'LENGTH_REVIEW',
      renderedPages,
      targetMax: policy.targetMax,
      message: `Rendered CV is ${renderedPages} page(s) (soft band ${policy.targetMin}–${policy.targetMax}). Zero penalty applied solely for length.`
    });

    // Non-stacking quality-only deduction ONLY when objective bloat/duplication exists above targetMax
    if (weakBulletShare > 0.30 || duplicateShingleRatio > 0.15) {
      deductions.push({
        code: 'LOW_VALUE_LENGTH',
        points: 5,
        message: `Above soft band with objective low-density/duplication signals (weakBulletShare=${Math.round(weakBulletShare * 100)}%, duplicateRatio=${Math.round(duplicateShingleRatio * 100)}%).`
      });
    }
  }

  // Trailing-page sparse fill check (strictly < 30% on page N > 1)
  if (renderedPages !== null && renderedPages > 1 && lastPageFill !== null && lastPageFill < policy.trailingPageMinFill) {
    warnings.push({
      code: 'SPARSE_TRAILING_PAGE',
      renderedPages,
      lastPageFill,
      threshold: policy.trailingPageMinFill,
      message: `Last page is ${Math.round(lastPageFill * 100)}% filled (< ${Math.round(policy.trailingPageMinFill * 100)}% threshold); consider bounded spacing adjustment or removing low-relevance lines.`
    });
  }

  // Page-1 front-load advisory
  if (metrics.pageOneSignals && metrics.pageOneSignals.strong === false) {
    warnings.push({
      code: 'WEAK_PAGE_ONE',
      message: `Page 1 top half should carry target headline, tailored summary, current role, and top verified JD evidence.`
    });
  }

  return {
    passed: blockers.length === 0,
    policy,
    renderedPages,
    lastPageFill,
    lengthPenalty, // Always 0: never penalize page or word count alone
    blockers,
    warnings,
    deductions
  };
}

module.exports = {
  TRAILING_PAGE_MIN_FILL,
  SOFT_BANDS,
  loadDestinationLimits,
  normalizeMarket,
  resolveSeniorityTier,
  resolvePageLengthPolicy,
  evaluatePageLength
};
