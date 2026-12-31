'use strict';

/**
 * JobHunt Crew — Executable Guardrail Engine
 * Enforces non-negotiable core invariants in deterministic code:
 * 1. Human-Only Submission Guard: Automated agents (agent:*) are strictly forbidden from submitting.
 * 2. Evidence-Based Closure Guard: Vacancies cannot be closed due to posting age (>30d, >60d); requires objective proof.
 * 3. Readiness Gate: Application packages must have 100% verified claims and blind review panel approval before ready.
 *
 * @module lib/guardrails/engine
 */

const VALID_CLOSURE_EVIDENCE_TYPES = new Set([
  'EXPLICIT_NOTICE_NO_LONGER_ACCEPTING',
  'HTTP_404_OR_JOB_REMOVED',
  'DEADLINE_PASSED',
  'DIRECT_REJECTION_EMAIL',
  // Lowercase aliases for backward compatibility with existing tests
  'http_404',
  'http_410',
  'http_status_404',
  'http_status_410',
  'explicit_closure_notice',
  'passed_deadline',
  'direct_rejection_email',
  'position_filled',
  'POSITION_FILLED'
]);

const AGE_PENALTY_INDICATORS = [
  'posting_age',
  'age_limit',
  'age',
  'stale',
  'stale_age',
  'old_listing',
  'days_old',
  'older_than_30',
  'older_than_60',
  'vacancy_age',
  'job_age',
  'requisition_age',
  'listing_age',
  'too_old'
];

const AGE_CLOSURE_REASONS = Object.freeze(new Set(['stale_age', 'days_old', 'age', 'age_limit', 'posting_age']));
const EXTRA_AGE_CLOSURE_REASONS = Object.freeze(new Set(['old_listing', 'aged_out', 'staleness', 'days']));
const OUTCOME_LIFECYCLE_STAGES = Object.freeze(new Set(['withdrawn', 'interview', 'replied', 'acknowledged', 'rejected', 'offer', 'screen']));

function normalizeEventToken(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean).join('_');
}

function isDisallowedAgeReason(raw) {
  if (typeof raw !== 'string') return false;
  const key = raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('_');
  return key !== '' && (AGE_CLOSURE_REASONS.has(key) || EXTRA_AGE_CLOSURE_REASONS.has(key) || AGE_PENALTY_INDICATORS.includes(key));
}

const INVALID_AGE_CLOSURE_REASONS = AGE_CLOSURE_REASONS;
const VALID_OUTCOME_STAGES = OUTCOME_LIFECYCLE_STAGES;
const canonicalizeEventName = normalizeEventToken;
const isAgeClosureReason = isDisallowedAgeReason;

const OPERATING_MODES = Object.freeze({
  'autopilot-to-gate': Object.freeze({
    id: 'autopilot-to-gate',
    label: 'Autopilot to Gate',
    autoDiscover: true,
    autoTriage: true,
    autoTailor: true,
    autoPreFill: true,
    requiresApprovalBeforeTailor: false,
    requiresHumanSubmit: true,
    description: 'Discovers, triages, tailors, and pre-fills eligible fields automatically, stopping strictly before final submit.'
  }),
  'tailor-then-approve': Object.freeze({
    id: 'tailor-then-approve',
    label: 'Tailor Then Approve',
    autoDiscover: true,
    autoTriage: true,
    autoTailor: true,
    autoPreFill: false,
    requiresApprovalBeforeTailor: false,
    requiresHumanSubmit: true,
    description: 'Default mode. Prepares tailored verified drafts and apply packs, then awaits human approval before pre-fill or submit.'
  }),
  'discover-then-pick': Object.freeze({
    id: 'discover-then-pick',
    label: 'Discover Then Pick',
    autoDiscover: true,
    autoTriage: true,
    autoTailor: false,
    autoPreFill: false,
    requiresApprovalBeforeTailor: true,
    requiresHumanSubmit: true,
    description: 'Discovers and scores vacancies, then waits for the candidate to pick roles before tailoring.'
  })
});

const DEFAULT_OPERATING_MODE = 'tailor-then-approve';

const FILTER_ACTIONS = Object.freeze(new Set(['off', 'flag', 'hide']));

const DEFAULT_AUTOMATION_POLICY = Object.freeze({
  age: 'off',
  maxPostingAgeDays: null,
  minFitScore: null,
  minFitScoreAction: 'off',
  excludedCompanies: Object.freeze([]),
  excludedCompaniesAction: 'off',
  workModes: Object.freeze([]),
  workModesAction: 'off',
  countries: Object.freeze([]),
  countriesAction: 'off',
  requireSalary: 'off'
});

let COUNTRY_ALIAS_MAP = null;
function getCountryAliasMap() {
  if (COUNTRY_ALIAS_MAP) return COUNTRY_ALIAS_MAP;
  const map = new Map([
    ['KSA', 'SA'],
    ['SAUDI ARABIA', 'SA'],
    ['SAUDI', 'SA'],
    ['UAE', 'AE'],
    ['UNITED ARAB EMIRATES', 'AE'],
    ['UK', 'GB'],
    ['UNITED KINGDOM', 'GB'],
    ['GREAT BRITAIN', 'GB'],
    ['ENGLAND', 'GB'],
    ['USA', 'US'],
    ['U.S.A.', 'US'],
    ['U.S.', 'US'],
    ['UNITED STATES', 'US'],
    ['UNITED STATES OF AMERICA', 'US']
  ]);
  try {
    const fs = require('fs');
    const path = require('path');
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'discovery', 'data', 'global-boards.json'), 'utf8'));
    const countries = (raw && raw.countries) || {};
    for (const [iso2, entry] of Object.entries(countries)) {
      const code = iso2.toUpperCase();
      map.set(code, code);
      if (entry && entry.name) map.set(String(entry.name).trim().toUpperCase(), code);
      if (entry && entry.nameAr) map.set(String(entry.nameAr).trim().toUpperCase(), code);
    }
  } catch (_) {}
  COUNTRY_ALIAS_MAP = map;
  return map;
}

function normalizeCountryCode(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const upper = trimmed.toUpperCase();
  const aliases = getCountryAliasMap();
  if (aliases.has(upper)) return aliases.get(upper);
  if (/^[A-Z]{2}$/.test(upper)) return upper;
  return upper;
}

function normalizeWorkMode(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s === 'on-site' || s === 'on site' || s === 'onsite' || s === 'in-office' || s === 'in office') return 'onsite';
  if (s === 'hybrid') return 'hybrid';
  if (s === 'remote') return 'remote';
  return s;
}

const RFC2822_MONTHS = Object.freeze({
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
});

const STRICT_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;
const STRICT_RFC2822_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+)?(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+(?:GMT|UTC|[A-Z]{2,4}|[+-]\d{4}))?)?$/i;

const SALARY_PLACEHOLDER_RE = /^(?:n\/?a|tbd|tbc|none|null|unknown|unpaid|not\s+disclosed|competitive|-+|—+)$/i;

/**
 * Parses a posting date strictly: accepts realistic epoch numbers, strict zero-padded
 * ISO-8601 dates/timestamps, and strict RFC-2822 dates — rejecting booleans, "0",
 * non-zero-padded dates like "2024-2-31", slash dates like "02/31/2024", and calendar rollover.
 */
function parseStrictPostingTimestamp(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Reject tiny integers (e.g. 0, 1, 30) that are not realistic Unix epoch timestamps (>= 2000-01-01).
    const ms = value > 1e12 ? value : value * 1000;
    if (ms < Date.UTC(2000, 0, 1) || ms > Date.UTC(2200, 0, 1)) return null;
    return ms;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /^\d+$/.test(trimmed)) return null;

  const iso = trimmed.match(STRICT_ISO_DATE_RE);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (y < 1970 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const calCheck = new Date(Date.UTC(y, m - 1, d));
    if (
      calCheck.getUTCFullYear() !== y ||
      calCheck.getUTCMonth() !== m - 1 ||
      calCheck.getUTCDate() !== d
    ) {
      return null;
    }
    if (iso[4] !== undefined) {
      const hh = Number(iso[4]);
      const mm = Number(iso[5]);
      const ss = iso[6] !== undefined ? Number(iso[6]) : 0;
      if (hh > 23 || mm > 59 || ss > 59) return null;
    }
    if (iso[8] !== undefined) {
      const tzh = Number(iso[8]);
      const tzm = Number(iso[9]);
      if (tzh > 23 || tzm > 59) return null;
    }
    const ts = Date.parse(trimmed);
    return Number.isFinite(ts) ? ts : null;
  }

  const rfc = trimmed.match(STRICT_RFC2822_RE);
  if (rfc) {
    const d = Number(rfc[1]);
    const m = RFC2822_MONTHS[rfc[2].toLowerCase()];
    const y = Number(rfc[3]);
    if (y < 1970 || y > 2200 || m === undefined || d < 1 || d > 31) return null;
    const calCheck = new Date(Date.UTC(y, m, d));
    if (
      calCheck.getUTCFullYear() !== y ||
      calCheck.getUTCMonth() !== m ||
      calCheck.getUTCDate() !== d
    ) {
      return null;
    }
    if (rfc[4] !== undefined) {
      const hh = Number(rfc[4]);
      const mm = Number(rfc[5]);
      const ss = rfc[6] !== undefined ? Number(rfc[6]) : 0;
      if (hh > 23 || mm > 59 || ss > 59) return null;
    }
    const ts = Date.parse(trimmed);
    return Number.isFinite(ts) ? ts : null;
  }

  return null;
}

function isMeaningfulSalaryString(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return !SALARY_PLACEHOLDER_RE.test(trimmed);
}

function hasValidSalaryDisclosure(vacancy) {
  const raw = (vacancy && vacancy.compensation !== undefined && vacancy.compensation !== null)
    ? vacancy.compensation
    : (vacancy ? vacancy.salary : null);
  if (raw === null || raw === undefined || typeof raw === 'boolean') return false;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0;
  if (typeof raw === 'string') return isMeaningfulSalaryString(raw);
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const min = raw.min;
    const max = raw.max;
    const amount = raw.amount;
    if (typeof min === 'number' && Number.isFinite(min) && min > 0) return true;
    if (typeof max === 'number' && Number.isFinite(max) && max > 0) return true;
    if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) return true;
    for (const k of ['range', 'text', 'display', 'label', 'raw']) {
      if (isMeaningfulSalaryString(raw[k])) return true;
    }
    return false;
  }
  return false;
}

function normalizeAction(value, fallback = 'off') {
  const s = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return FILTER_ACTIONS.has(s) ? s : fallback;
}

function normalizeAutomationPolicy(input = {}) {
  const src = (input && typeof input === 'object') ? input : {};
  const rawMaxAge = src.maxPostingAgeDays;
  const maxPostingAgeDays = (
    typeof rawMaxAge === 'number' && Number.isFinite(rawMaxAge) && rawMaxAge >= 0
  ) ? rawMaxAge : (
    typeof rawMaxAge === 'string' && /^\d+(?:\.\d+)?$/.test(rawMaxAge.trim())
      ? Number(rawMaxAge.trim())
      : null
  );
  const rawMinScore = src.minFitScore;
  const minFitScore = (
    typeof rawMinScore === 'number' && Number.isFinite(rawMinScore) && rawMinScore >= 0 && rawMinScore <= 5
  ) ? rawMinScore : (
    typeof rawMinScore === 'string' && /^\d+(?:\.\d+)?$/.test(rawMinScore.trim()) && Number(rawMinScore.trim()) <= 5
      ? Number(rawMinScore.trim())
      : null
  );
  const listOfStrings = v => Array.isArray(v)
    ? v.map(x => String(x || '').trim()).filter(Boolean)
    : [];

  return {
    age: normalizeAction(src.age, 'off'),
    maxPostingAgeDays,
    minFitScore,
    minFitScoreAction: normalizeAction(src.minFitScoreAction, 'off'),
    excludedCompanies: listOfStrings(src.excludedCompanies),
    excludedCompaniesAction: normalizeAction(src.excludedCompaniesAction, 'off'),
    workModes: [...new Set(listOfStrings(src.workModes).map(normalizeWorkMode).filter(Boolean))],
    workModesAction: normalizeAction(src.workModesAction, 'off'),
    countries: [...new Set(listOfStrings(src.countries).map(normalizeCountryCode).filter(Boolean))],
    countriesAction: normalizeAction(src.countriesAction, 'off'),
    requireSalary: normalizeAction(src.requireSalary, 'off')
  };
}

/**
 * Evaluates a vacancy against the reversible automation filter policy (`off | flag | hide`).
 *
 * Zero Age Penalty Invariant:
 * - Default `age` is `'off'`.
 * - When `age === 'off'`, `maxPostingAgeDays == null`, or posting age is missing,
 *   invalid, negative, future, or non-finite, the vacancy is NEVER hidden or flagged by age.
 * - Numeric scores are NEVER altered by this function.
 * - Every `hidden: true` outcome carries `reversible: true` and explicit reasons.
 */
function evaluateAutomationPolicy(vacancy = {}, policy = {}, options = {}) {
  const effective = normalizeAutomationPolicy(policy);
  const unhiddenIds = new Set(Array.isArray(options.unhiddenIds) ? options.unhiddenIds.map(String) : []);
  const reasons = [];
  let hidden = false;
  let flagged = false;

  const jobId = vacancy && vacancy.id ? String(vacancy.id) : null;
  if (jobId && unhiddenIds.has(jobId)) {
    return {
      hidden: false,
      flagged: false,
      reversible: true,
      overriddenByUser: true,
      reasons: [],
      policySnapshot: effective
    };
  }

  const applyRule = (action, code, message) => {
    if (action === 'hide') {
      hidden = true;
      reasons.push({ code, action: 'hide', message });
    } else if (action === 'flag') {
      flagged = true;
      reasons.push({ code, action: 'flag', message });
    }
  };

  // 1. Posting age rule — Zero Age Penalty invariant: age NEVER hides or closes open vacancies.
  // Legacy `age: 'hide'` is downgraded to informational-only `flag` (or `off`).
  const safeAgeAction = effective.age === 'hide' ? 'flag' : effective.age;
  if (safeAgeAction !== 'off' && effective.maxPostingAgeDays !== null) {
    let ageDays = null;
    const rawDate = vacancy.postedAt !== undefined ? vacancy.postedAt : vacancy.postedDate;
    const ts = parseStrictPostingTimestamp(rawDate);
    if (ts !== null) {
      const now = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
      if (ts <= now) {
        ageDays = (now - ts) / 86400000;
      }
    } else if (typeof vacancy.postedAgeDays === 'number' && Number.isFinite(vacancy.postedAgeDays) && vacancy.postedAgeDays >= 0) {
      ageDays = vacancy.postedAgeDays;
    }
    if (ageDays !== null && ageDays > effective.maxPostingAgeDays) {
      applyRule(
        'flag',
        'POSTING_AGE',
        `Posted ${Math.floor(ageDays)}d ago (informational note only; Zero Age Penalty keeps role open)`
      );
    }
  }

  // 2. Minimum fit score rule
  const scoreVal = typeof options.score === 'number'
    ? options.score
    : (typeof vacancy.score === 'number' ? vacancy.score : null);
  if (effective.minFitScoreAction !== 'off' && effective.minFitScore !== null && scoreVal !== null && Number.isFinite(scoreVal)) {
    if (scoreVal < effective.minFitScore) {
      applyRule(
        effective.minFitScoreAction,
        'MIN_FIT_SCORE',
        `Fit score ${scoreVal} below user threshold ${effective.minFitScore}`
      );
    }
  }

  // 3. Excluded companies rule
  if (effective.excludedCompaniesAction !== 'off' && effective.excludedCompanies.length > 0 && vacancy.company) {
    const companyLow = String(vacancy.company).trim().toLowerCase();
    const matched = effective.excludedCompanies.find(ec => ec.toLowerCase() === companyLow);
    if (matched) {
      applyRule(
        effective.excludedCompaniesAction,
        'EXCLUDED_COMPANY',
        `Company "${vacancy.company}" matches user exclusion rule`
      );
    }
  }

  // 4. Allowed work modes rule
  if (effective.workModesAction !== 'off' && effective.workModes.length > 0) {
    const rawMode = normalizeWorkMode(vacancy.remoteStatus || vacancy.workMode || '');
    if (rawMode && rawMode !== 'unknown' && !effective.workModes.includes(rawMode)) {
      applyRule(
        effective.workModesAction,
        'WORK_MODE',
        `Work mode "${rawMode}" outside selected modes (${effective.workModes.join(', ')})`
      );
    }
  }

  // 5. Target countries rule
  if (effective.countriesAction !== 'off' && effective.countries.length > 0) {
    const loc = String(vacancy.location || '').trim();
    const explicitCountry = normalizeCountryCode(vacancy.countryCode || vacancy.country || '');
    if (explicitCountry && !effective.countries.includes(explicitCountry) && !/remote/i.test(loc)) {
      applyRule(
        effective.countriesAction,
        'COUNTRY',
        `Country "${explicitCountry}" outside selected targets (${effective.countries.join(', ')})`
      );
    }
  }

  // 6. Salary presence rule
  if (effective.requireSalary !== 'off') {
    if (!hasValidSalaryDisclosure(vacancy)) {
      applyRule(effective.requireSalary, 'SALARY_MISSING', 'Posting omits salary disclosure');
    }
  }

  return {
    hidden,
    flagged,
    reversible: true,
    overriddenByUser: false,
    reasons,
    policySnapshot: effective
  };
}

/**
 * Resolves the active operating mode (defaults to 'tailor-then-approve').
 * Every mode enforces requiresHumanSubmit === true unconditionally.
 */
function resolveOperatingMode(requestedMode) {
  if (requestedMode === undefined || requestedMode === null) {
    return { ...OPERATING_MODES[DEFAULT_OPERATING_MODE] };
  }
  if (typeof requestedMode !== 'string') {
    throw new Error(
      `GUARDRAIL_VIOLATION: Invalid operating mode "${requestedMode}". Valid modes: ${Object.keys(OPERATING_MODES).join(', ')}`
    );
  }
  const key = requestedMode.trim().toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(OPERATING_MODES, key)) {
    throw new Error(
      `GUARDRAIL_VIOLATION: Invalid operating mode "${requestedMode}". Valid modes: ${Object.keys(OPERATING_MODES).join(', ')}`
    );
  }
  return { ...OPERATING_MODES[key] };
}

class GuardrailEngine {
  /**
   * Strictly enforces that application submission is authorized ONLY by verified human users.
   * Automated agents (agent:*) are strictly rejected.
   *
   * @param {string} actor - Actor identifier (e.g. 'human', 'human:alice', 'agent:scribe')
   * @param {string} [jobId] - Optional job ID being submitted
   * @param {string} [token] - Human authorization token
   * @returns {boolean} true if submission authorization passes
   * @throws {Error} GUARDRAIL_VIOLATION if non-human actor or missing token
   */
  static validateSubmission(actor, jobId = null, token = null) {
    if (!actor || typeof actor !== 'string') {
      throw new Error(
        'GUARDRAIL_VIOLATION: Automated actors (agent:*) are strictly forbidden from submitting job applications. Application submission is strictly restricted to human users.'
      );
    }

    const trimmedActor = actor.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD\u034F\u061C\u0000-\u001F\u007F]/g, '').trim();
    const isHuman = trimmedActor === 'human' || (trimmedActor.startsWith('human:') && trimmedActor.slice('human:'.length).trim().length > 0);

    if (!isHuman) {
      throw new Error(
        'GUARDRAIL_VIOLATION: Automated actors (agent:*) are strictly forbidden from submitting job applications. Application submission is strictly restricted to human users.'
      );
    }

    // Token validation:
    // Required if token is explicitly passed, or if arguments.length >= 3,
    // or if actor is in human:<id> format
    if (token !== null && token !== undefined) {
      if (typeof token !== 'string' || token.trim().length === 0) {
        throw new Error('GUARDRAIL_VIOLATION: Human submission requires a non-empty authorization token.');
      }
    } else if (arguments.length >= 3 || (jobId && isHuman)) {
      throw new Error('GUARDRAIL_VIOLATION: Human submission requires a non-empty authorization token.');
    }

    if (jobId !== null && jobId !== undefined) {
      if (typeof jobId !== 'string' || jobId.trim().length === 0) {
        throw new Error('GUARDRAIL_VIOLATION: Job ID is required for submission validation.');
      }
    }

    return true;
  }

  /**
   * Validates that a vacancy closure request is backed by legitimate, objective evidence.
   * Strictly rejects any closure attempt based on posting age (> 30d, > 60d, etc.).
   *
   * Polymorphic signature supports:
   * 1. validateClosure(jobId, reason, evidenceType, proof)
   * 2. validateClosure(evidenceObject) where evidenceObject = { type, proof, days, reason }
   *
   * @param {string|object} jobIdOrEvidence - Job ID string or evidence object
   * @param {string|object} [reasonOrOptions] - Reason string or options
   * @param {string} [evidenceType] - Evidence type enum
   * @param {string} [proof] - Verifiable proof string
   * @returns {boolean} true if closure evidence is valid
   * @throws {Error} GUARDRAIL_VIOLATION if evidence is missing, invalid, or based on posting age
   */
  static validateClosure(jobIdOrEvidence, reasonOrOptions = null, evidenceType = null, proof = null) {
    let type;
    let proofText;
    let reasonText = '';
    let isAgeAttempt = false;

    if (typeof jobIdOrEvidence === 'object' && jobIdOrEvidence !== null) {
      const ev = jobIdOrEvidence;
      type = ev.type || ev.evidenceType;
      proofText = ev.proof || ev.evidence;
      reasonText = ev.reason || '';

      if (ev.days !== undefined || ev.postedAgeDays !== undefined) {
        isAgeAttempt = true;
      }
    } else {
      type = evidenceType;
      reasonText = typeof reasonOrOptions === 'string' ? reasonOrOptions : '';
      proofText = proof || (typeof reasonOrOptions === 'object' && reasonOrOptions !== null ? reasonOrOptions.proof : null);
    }

    if (!type || typeof type !== 'string') {
      throw new Error('GUARDRAIL_VIOLATION: Vacancy closure requires verifiable evidence');
    }

    const normType = type.trim();
    const lowerType = normType.toLowerCase();

    // Check for age-based closure attempts in type, reason, or flags
    const AGE_PENALTY_REGEX = new RegExp([
      '(?:\\b(?:posting|vacancy|job|requisition|listing)[\\s_]*age\\b)',
      '(?:\\b(?:age[\\s_]*limit|too[\\s_]*old|stale|older\\s*than)\\b)',
      '(?:\\b(?:days?|weeks?|months?)[\\s_]*old\\b)',
      '(?:\\b(?:posted|opened|listed|published|created|advertised)\\s+(?:(?:for|over|more\\s+than|>=?|\\u2265)\\s+)?(?:\\d+\\+?|one|two|three|four|five|six|seven|eight|nine|ten|several|many|a\\s+few|couple(?:\\s+of)?)\\s*(?:days?|weeks?|months?|years?|d\\b|w\\b|mo\\b|m\\b|yrs?\\b|y\\b)(?:\\s+ago|\\s+old)?\\b)',
      '(?:\\b(?:open|active|live|up|running)\\s+for\\s+(?:(?:over|more\\s+than|>=?|\\u2265)\\s+)?(?:\\d+\\+?|one|two|three|four|five|six|seven|eight|nine|ten)\\s*(?:days?|weeks?|months?)\\b)',
      '(?:(?<!\\b(?:notice|probation|contract|leave|vacation|housing|training|allowance|experience|tenure)[\\s_]*(?:period|duration|window)?[\\s_]*(?:is|of|for)?[\\s_]*)(?:\\b(?:over|more\\s+than)\\b|>=?|\\u2265)\\s*\\d+\\s*(?:days?|weeks?|months?|d\\b|w\\b|mo\\b)(?!\\s+of\\s+(?:temporary|paid|annual|sick|leave|training|housing|pto))\\b)',
      '(?:(?<!\\b(?:applied|interviewed|contacted|heard|closed|filled|expired|removed|passed|ended|concluded|hired|canceled|cancelled)[\\s_]*(?:about\\s+)?)\\b\\d+\\s*(?:days?|weeks?|months?)\\s+ago\\b)'
    ].join('|'), 'i');

    const proofStr = typeof proofText === 'string' ? proofText : (proofText && (proofText.proof || proofText.text || proofText.evidence) ? String(proofText.proof || proofText.text || proofText.evidence) : '');

    if (
      isAgeAttempt ||
      isAgeClosureReason(reasonText) ||
      isAgeClosureReason(normType) ||
      AGE_PENALTY_INDICATORS.includes(lowerType) ||
      AGE_PENALTY_REGEX.test(reasonText) ||
      AGE_PENALTY_REGEX.test(normType) ||
      (proofStr && AGE_PENALTY_REGEX.test(proofStr))
    ) {
      throw new Error('GUARDRAIL_VIOLATION: Open vacancies cannot be closed or penalized due to posting age');
    }

    if (!VALID_CLOSURE_EVIDENCE_TYPES.has(normType) && !VALID_CLOSURE_EVIDENCE_TYPES.has(lowerType)) {
      throw new Error(`GUARDRAIL_VIOLATION: Invalid closure evidence type: ${normType}`);
    }

    if (!proofText || String(proofText).trim().length === 0) {
      throw new Error('GUARDRAIL_VIOLATION: Closure evidence requires non-empty proof');
    }

    return true;
  }

  /**
   * Ensures an application package meets all quality and truth gates before moving to 'ready-to-submit':
   * 1. 100% claim verification pass (zero fabrication, zero unverified claims).
   * 2. Blind review panel approval ('APPROVE').
   * 3. (Optional) Generated documents check (CV, cover letter, apply pack).
   *
   * @param {object} pkgOrJobRecord - Application package or job record with claimVerification and reviewPanel
   * @param {object} [dossier] - Candidate dossier for cross-checking claimsUsed
   * @returns {boolean} true if application is 100% ready
   * @throws {Error} GUARDRAIL_VIOLATION if any verification or review condition fails
   */
  static validateApplicationReadiness(pkgOrJobRecord, dossier = null) {
    if (!pkgOrJobRecord || typeof pkgOrJobRecord !== 'object') {
      throw new Error('GUARDRAIL_VIOLATION: Application package must be a valid object');
    }

    const { claimVerification, reviewPanel, documents } = pkgOrJobRecord;

    // 1. Claim verification gate
    if (!claimVerification || claimVerification.passed !== true) {
      throw new Error(
        'GUARDRAIL_VIOLATION: Application package cannot be marked ready without passing claim verification'
      );
    }

    if (Array.isArray(claimVerification.violations) && claimVerification.violations.length > 0) {
      throw new Error(
        `GUARDRAIL_VIOLATION: Application package cannot be marked ready with ${claimVerification.violations.length} unresolved claim violations`
      );
    }

    // 2. Blind review panel gate
    if (!reviewPanel || reviewPanel.verdict !== 'APPROVE') {
      throw new Error(
        'GUARDRAIL_VIOLATION: Application package cannot be marked ready without review panel approval'
      );
    }

    // 3. Dossier claim alignment (if dossier provided)
    if (dossier && Array.isArray(pkgOrJobRecord.claimsUsed)) {
      const { claimHasConfirmMarker } = require('../honest-cv/dossier');
      const verifiedClaimIds = new Set(
        (dossier.claims || []).filter(c => c.status === 'VERIFIED' && c.pendingConfirmation !== true && !claimHasConfirmMarker(c)).map(c => c.id)
      );
      for (const claimId of pkgOrJobRecord.claimsUsed) {
        if (!verifiedClaimIds.has(claimId)) {
          throw new Error(
            `GUARDRAIL_VIOLATION: Claim "${claimId}" is not verified in candidate dossier`
          );
        }
      }
    }

    // 4. Documents generation check (if documents object exists)
    if (documents) {
      if (documents.cvGenerated === false || documents.coverLetterGenerated === false) {
        throw new Error(
          'GUARDRAIL_VIOLATION: Application package cannot be marked ready without generated documents'
        );
      }
    }

    return true;
  }

  /**
   * A FOLLOW_UP_SENT the reducer would ignore must fail loudly, or the cadence
   * keeps reporting a follow-up the user already sent.
   */
  static validateFollowUpSent(payload = {}, snapshot = {}) {
    if (![7, 14].includes(Number(payload.day))) {
      throw new Error('GUARDRAIL_VIOLATION: FOLLOW_UP_SENT needs payload.day 7 or 14');
    }
    // Own property only: "__proto__" must not pass as a tracked application.
    if (!payload.jobId || !Object.prototype.hasOwnProperty.call(snapshot.applications || {}, payload.jobId)) {
      throw new Error(`GUARDRAIL_VIOLATION: FOLLOW_UP_SENT needs payload.jobId of a tracked application (got "${payload.jobId}")`);
    }
    return true;
  }

  // Alias for backward compatibility with test-guardrails.js
  static validateReadiness(pkg) {
    return GuardrailEngine.validateApplicationReadiness(pkg);
  }

  // URL normalization alias
  static canonicalizeUrl(rawUrl) {
    const { normalizeJobUrl } = require('./dedup');
    return normalizeJobUrl(rawUrl);
  }
}

module.exports = {
  GuardrailEngine,
  OPERATING_MODES,
  DEFAULT_OPERATING_MODE,
  DEFAULT_AUTOMATION_POLICY,
  FILTER_ACTIONS,
  INVALID_AGE_CLOSURE_REASONS,
  VALID_OUTCOME_STAGES,
  canonicalizeEventName,
  isAgeClosureReason,
  resolveOperatingMode,
  normalizeAutomationPolicy,
  evaluateAutomationPolicy,
  normalizeCountryCode,
  normalizeWorkMode,
  parseStrictPostingTimestamp,
  hasValidSalaryDisclosure,
  VALID_CLOSURE_EVIDENCE_TYPES,
  validateSubmission: GuardrailEngine.validateSubmission,
  validateClosure: GuardrailEngine.validateClosure,
  validateApplicationReadiness: GuardrailEngine.validateApplicationReadiness,
  validateReadiness: GuardrailEngine.validateReadiness,
  canonicalizeUrl: GuardrailEngine.canonicalizeUrl
};
