'use strict';

/**
 * JobHunt Crew — 5-Dimension Job Preference Scorer & Triage Engine
 *
 * Implements:
 * 1. 5-Dimension preference scoring rubric:
 *    - Kind of Work / Title Match (30%)
 *    - Location & Work Mode Fit (25%)
 *    - Seniority Level Fit (20%)
 *    - Skills Alignment (15%)
 *    - Watchlist & Employer Tier (10%)
 *    Clear blockers found by lib/discovery/job-judge.js park a job whatever its score. A missing
 *    description sets `needsReading` and lowers `confidence`; it never lowers the score.
 * 2. Urgent closing-soon priority boost (impending deadline <= 3 days).
 * 3. The Zero Age Penalty Invariant:
 *    - Open vacancies receive identical scores across all posting ages (0d, 30d, 60d, 90d, 120d, 365d).
 *    - Solely age-based closures are strictly rejected.
 *
 * @module lib/discovery/job-scorer
 */

const { KsaCountryPack, ArabicQueryNormalizer, ScamDetector } = require('./ksa-pack');
const { convertSalary, loadGlobalBoards } = require('./portal-discovery');
const { evaluateAutomationPolicy, isAgeClosureReason } = require('../guardrails/engine');
const { detectPromptInjection } = require('../guardrails/untrusted-content');
const { judgeJob, readPerson, placesIn } = require('./job-judge');
const { matchesBilingualTerm, isCatalogedConceptTerm } = require('../honest-cv/bilingual-concepts');

const SHORT_ACRONYMS = new Set(['ai', 'ml', 'qa', 'vp', 'hr', 'ui', 'ux', 'pm']);
// Rank/level words: present in titles of every profession, so they say nothing about fit.
const RANK_WORDS = new Set([
  'senior', 'junior', 'lead', 'head', 'chief', 'principal', 'staff', 'associate', 'assistant',
  'manager', 'director', 'officer', 'specialist', 'executive', 'supervisor', 'coordinator',
  'expert', 'intern', 'trainee', 'vice', 'president', 'deputy', 'general', 'group', 'team'
]);

const LEGAL_SUFFIX_RE = /\s+(?:llc|l\.l\.c\.?|inc\.?|incorporated|ltd\.?|limited|platforms|corp\.?|corporation|plc|co\.?|company|group|holdings?)\s*$/i;

// Unicode-aware: Arabic names keep their identity instead of collapsing to ''.
function normCompanyName(s) {
  let cleaned = ArabicQueryNormalizer.normalize(String(s || '').slice(0, 512).toLowerCase()).trim();
  let prev;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(/[.,]+$/g, '').replace(LEGAL_SUFFIX_RE, '').trim();
  } while (cleaned !== prev);
  return cleaned.replace(/[^\p{L}\p{N}]/gu, '');
}

// GCC gazetteer, one entry per country (KSA first): country names + major cities, EN and AR.
// shortcut: a fixed city list, extend it (or move to lib/discovery/data) when a city is missed.
const GCC_PLACES = [
  /\b(?:saudi(?: arabia)?|ksa|riyadh|jeddah|jiddah|neom|al[- ]?khobar|khobar|dammam|dhahran|jubail|makkah|mecca|madinah|medina|tabuk|yanbu)\b|السعودية|الرياض|جدة|الدمام|الخبر|الظهران|مكة|المدينة المنورة/i,
  /\b(?:united arab emirates|uae|dubai|abu dhabi|sharjah|ajman|al ain|ras al[- ]khaimah|fujairah)\b|الإمارات|الامارات|دبي|أبوظبي|أبو ظبي|ابوظبي|الشارقة/i,
  /\b(?:qatar|doha|lusail)\b|قطر|الدوحة/i,
  /\bkuwait\b|الكويت/i,
  /\b(?:bahrain|manama)\b|البحرين|المنامة/i,
  /\b(?:oman|muscat|salalah)\b|سلطنة عمان|مسقط/i
];

// Seniority ladder: 0 junior, 1 mid, 2 senior, 3 lead/staff/principal, 4 director and above.
const SENIORITY_LEVELS = [
  [4, /\b(?:director|head|vp|vice[- ]president|chief)\b/i],
  [3, /\b(?:principal|staff|lead)\b/i],
  [2, /\b(?:senior|sr)\b/i],
  [1, /\bmid(?:dle)?\b/i],
  [0, /\b(?:junior|jr|intern|graduate|entry|trainee)\b/i]
];

const VALID_COMPANY_TIERS = new Set(['startup', 'mid', 'enterprise', 'mega', 'unknown']);

// Small curated tier map — never guess tiers blindly for unknown employers.
const CURATED_COMPANY_TIERS = Object.freeze({
  google: 'mega',
  alphabet: 'mega',
  amazon: 'mega',
  aws: 'mega',
  meta: 'mega',
  microsoft: 'mega',
  apple: 'mega',
  nvidia: 'mega',
  aramco: 'mega',
  saudiaramco: 'mega',
  neom: 'mega',
  stc: 'enterprise',
  sabic: 'enterprise',
  maaden: 'enterprise',
  alrajhibank: 'enterprise',
  pif: 'mega'
});

// Ladder calibration offset by employer tier (unknown preserves raw ladder).
const TIER_LEVEL_OFFSET = Object.freeze({
  mega: 1.5,
  enterprise: 0.5,
  mid: 0,
  startup: 0,
  unknown: 0
});

/** Resolves company tier from explicit metadata or small curated map; defaults to 'unknown'. */
function resolveCompanyTier(job = {}, preferences = {}) {
  const explicit = String(job.companyTier || (preferences.companyTiers && preferences.companyTiers[job.company]) || '').trim().toLowerCase();
  if (explicit && VALID_COMPANY_TIERS.has(explicit)) return explicit;
  const norm = normCompanyName(job.company);
  if (norm && Object.prototype.hasOwnProperty.call(CURATED_COMPANY_TIERS, norm)) {
    return CURATED_COMPANY_TIERS[norm];
  }
  return 'unknown';
}

/**
 * Calibrates job seniority level based on company tier.
 * For `mega` employers, a Senior Manager or Senior Product Manager calibrates up toward Director level
 * relative to a `startup` Director, while entry/intern titles never outscore mid-level.
 * `unknown` strictly preserves the raw ladder.
 */
function calibratedJobLevel(title, companyTier = 'unknown') {
  const text = String(title || '');
  const base = seniorityLevel(text) ?? 1;
  if (companyTier === 'unknown' || !VALID_COMPANY_TIERS.has(companyTier)) return base;
  // Never inflate entry-level / intern titles above mid-level via company tier.
  if (base === 0) return 0;
  if (companyTier === 'mega') {
    if (/\b(?:senior|sr\.?)\s+(?:[a-z]+\s+)?manager\b/i.test(text)) return 4;
    if (/\bhead\b/i.test(text)) return 4;
    if (/\bmanager\b/i.test(text)) return Math.min(4, Math.max(base, 3));
  }
  const offset = TIER_LEVEL_OFFSET[companyTier] || 0;
  return Math.min(4, base + offset);
}

/**
 * Parses a posted age value safely (finite non-negative number or strict numeric string).
 * Returns null for invalid/non-numeric inputs so callers never misclassify them as hot_24h.
 */
function coercePostedAgeDays(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }
  }
  return null;
}

/**
 * Informational freshness label ONLY — Zero Age Penalty Invariant:
 * `freshnessBoost` is ALWAYS 0 so identical open roles score equally regardless of posting age.
 */
function computeFreshnessSignal(postedAgeDays, isOpen = true) {
  if (!isOpen) return { freshnessSignal: 'open', freshnessBoost: 0 };
  const days = coercePostedAgeDays(postedAgeDays);
  if (days === null) return { freshnessSignal: 'open', freshnessBoost: 0 };
  if (days <= 1) return { freshnessSignal: 'hot_24h', freshnessBoost: 0 };
  if (days <= 3) return { freshnessSignal: 'fresh_72h', freshnessBoost: 0 };
  if (days <= 7) return { freshnessSignal: 'recent_7d', freshnessBoost: 0 };
  return { freshnessSignal: 'open', freshnessBoost: 0 };
}

/**
 * Evaluates approximate cross-currency salary alignment using `data/fx-rates.json`.
 */
function evaluateSalaryAlignment(job = {}, preferences = {}) {
  const floorRaw = preferences.targetSalaryMin ?? preferences.minSalaryFloor ?? preferences.salaryFloor;
  let targetMin = 0;
  let floorCurrency = '';
  if (floorRaw && typeof floorRaw === 'object') {
    targetMin = Number(floorRaw.minimumBase ?? floorRaw.targetTotal ?? floorRaw.amount ?? floorRaw.value ?? 0);
    floorCurrency = String(floorRaw.currency || '').toUpperCase();
  } else {
    targetMin = Number(floorRaw || 0);
  }
  const targetCurrency = String(preferences.targetCurrency || preferences.currency || floorCurrency || 'USD').toUpperCase();
  const comp = job.compensation || job.salary || (Number.isFinite(Number(job.salaryMax)) && Number(job.salaryMax) > 0
    ? { max: Number(job.salaryMax), min: Number(job.salaryMin || job.salaryMax), currency: job.salaryCurrency || targetCurrency }
    : null);
  if (!comp || !targetMin || !Number.isFinite(targetMin) || targetMin <= 0) {
    return { status: 'unknown', comparableMin: null, comparableMax: null, targetMin: targetMin || null, targetCurrency };
  }
  const jobCurr = String(comp.currency || targetCurrency).toUpperCase();
  const rawMin = Number(comp.min !== undefined ? comp.min : comp.amount);
  const rawMax = Number(comp.max !== undefined ? comp.max : rawMin);
  if (!Number.isFinite(rawMin) || rawMin <= 0) {
    return { status: 'unknown', comparableMin: null, comparableMax: null, targetMin, targetCurrency };
  }
  const convertedMin = convertSalary(rawMin, jobCurr, targetCurrency);
  const convertedMax = Number.isFinite(rawMax) && rawMax > 0 ? convertSalary(rawMax, jobCurr, targetCurrency) : convertedMin;
  if (convertedMin === null) {
    return { status: 'unknown', comparableMin: null, comparableMax: null, targetMin, targetCurrency };
  }
  const effectiveMax = convertedMax !== null ? convertedMax : convertedMin;
  const status = effectiveMax >= targetMin ? 'aligned' : 'below_target';
  return {
    status,
    sourceCurrency: jobCurr,
    comparableMin: convertedMin,
    comparableMax: effectiveMax,
    targetMin,
    targetCurrency
  };
}

function buildCountryTermRegex(countryEntry) {
  const caseInsensitive = [countryEntry.name, ...(countryEntry.cities || []), ...(countryEntry.citiesAr || [])].filter(Boolean);
  return {
    nameRe: caseInsensitive.length ? new RegExp(`\\b(?:${caseInsensitive.map(escapeRegExp).join('|')})\\b`, 'i') : null,
    isoRe: countryEntry.iso2 ? new RegExp(`\\b${escapeRegExp(countryEntry.iso2)}\\b`) : null,
    usDotRe: countryEntry.iso2 === 'US' ? /\bU\.S\.(?:A\.)?(?![A-Za-z])/ : null
  };
}

/** Matches a target country token against global-boards.json country names/ISO-2 codes without falling back to KSA. */
function buildGlobalCountryMatchers(targets) {
  const data = loadGlobalBoards();
  const countries = (data && data.countries) || {};
  const matchers = [];
  for (const rawTarget of targets) {
    const t = String(rawTarget || '').trim();
    if (!t) continue;
    const upper = t.toUpperCase();
    const byCode = countries[upper];
    if (byCode) {
      matchers.push(buildCountryTermRegex(byCode));
      continue;
    }
    const lower = t.toLowerCase();
    for (const c of Object.values(countries)) {
      const matchesName = String(c.name || '').toLowerCase() === lower || (c.nameAr && lower.includes(c.nameAr));
      const matchesCity = (c.cities || []).some(city => city.toLowerCase() === lower);
      if (matchesName || matchesCity) {
        matchers.push(buildCountryTermRegex(c));
      }
    }
  }
  return matchers;
}

function matchesCountryMatcher(matcher, location) {
  if (!matcher) return false;
  if (matcher instanceof RegExp) return matcher.test(location);
  if (matcher.nameRe && matcher.nameRe.test(location)) return true;
  if (matcher.isoRe && matcher.isoRe.test(location)) return true;
  if (matcher.usDotRe && matcher.usDotRe.test(location)) return true;
  return false;
}

/** Ladder level named in a title or seniority string, or null when it names none. */
function seniorityLevel(text) {
  const hit = SENIORITY_LEVELS.find(([, re]) => re.test(String(text || '')));
  return hit ? hit[0] : null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BI_COMPOUND_SUFFIX_RE = /^-(?:weekly|monthly|annual|annually|yearly|hourly|daily|directional|lingual|lateral|partisan|polar|sect)/i;

// Strictly literal punctuation-safe match (never invokes bilingual concept expansion).
function literalTermMatchesText(text, term) {
  const s = String(term || '').trim();
  if (!s) return false;
  const hay = String(text || '');
  // Short 1-2 char ASCII acronyms preserve valid hyphen/possessive/number contexts
  // ("AI-powered", "HR-focused", "QA-led", "Go-based", "AI’s role", "5 AI engineers")
  // while rejecting known false positives ("j'ai", "bi-weekly", "5 ml", "résumé").
  if (/^[A-Za-z]{1,2}$/.test(s)) {
    const low = s.toLowerCase();
    const re = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(s)}(?![\\p{L}\\p{N}+#])`, 'giu');
    let m;
    while ((m = re.exec(hay)) !== null) {
      const matched = m[0];
      const before = hay.slice(Math.max(0, m.index - 4), m.index);
      const after = hay.slice(m.index + matched.length, m.index + matched.length + 16);
      // Reject French elided contractions like "j'ai travaillé" / "J'ai travaillé" (keep "AI’s role").
      if (matched === matched.toLowerCase() && /[a-zA-Z]['’]$/.test(before)) continue;
      // Reject compound frequency prefixes like "bi-weekly", "bi-monthly", "bi-annual".
      if (low === 'bi' && matched !== 'BI' && BI_COMPOUND_SUFFIX_RE.test(after)) continue;
      // Reject lowercase metric unit "ml" immediately after a digit ("5 ml samples"), keep "5 ML engineers" / "5 AI engineers".
      if (low === 'ml' && matched === 'ml' && /\d\s*$/.test(before)) continue;
      return true;
    }
    return false;
  }
  const re = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(s)}(?![\\p{L}\\p{N}+#])`, 'iu');
  return re.test(hay);
}

// Punctuation-safe skill match: handles C++, C#, .NET where \b fails,
// plus additive AR <-> EN bilingual concept matching ONLY for cataloged concepts.
function skillMatchesText(text, skill) {
  const s = String(skill || '').trim();
  if (!s) return false;
  if (literalTermMatchesText(text, s)) return true;
  if (!isCatalogedConceptTerm(s)) return false;
  return matchesBilingualTerm(text, s);
}

// One search scores many jobs for the same person: read the person once per preferences object.
const personCache = new WeakMap();
function personFor(preferences, skills) {
  const hit = personCache.get(preferences);
  if (hit && hit.skills === skills) return hit.person;
  const person = readPerson({ preferences, skills, workAuth: preferences.candidateStatus });
  personCache.set(preferences, { skills, person });
  return person;
}

class JobScorer {
  constructor(preferences = {}, candidateSkills = []) {
    this.preferences = preferences;
    this.candidateSkills = candidateSkills;
  }

  score(job) {
    return JobScorer.scoreVacancy(job, this.preferences, this.candidateSkills);
  }

  scoreVacancy(job) {
    return JobScorer.scoreVacancy(job, this.preferences, this.candidateSkills);
  }

  /**
   * Scores a discovered job vacancy against candidate preferences and verified skills.
   *
   * @param {object} job - Vacancy record { title, company, location, url, postedAgeDays, deadlineAt, description, rawPayload }
   * @param {object} [preferences={}] - Candidate preferences { targetTitles, targetCities, targetCountries, targetSeniority, companyWatchlist, excludedCompanies, candidateStatus }
   * @param {Array<string>} [candidateSkills=[]] - Verified candidate skills / tool keywords
   * @returns {object} Evaluation summary
   */
  static scoreVacancy(job, preferences = {}, candidateSkills = []) {
    if (!job || typeof job !== 'object') {
      return {
        score: 0.0,
        verdict: 'FAIL',
        status: 'FAIL',
        shortlisted: false,
        dimensions: { titleMatch: 0, locationMatch: 0, techStackMatch: 0, seniorityMatch: 0, watchlistTier: 0 },
        closingSoon: false,
        isOpen: false,
        ageBadge: 'Closed',
        companyTier: 'unknown',
        freshnessSignal: 'open',
        freshnessBoost: 0,
        whyMatch: [],
        gaps: ['Invalid or missing job payload.'],
        actionableTip: 'Provide a valid job object with title, company, and location.'
      };
    }

    const title = String(job.title || '').trim();
    const company = String(job.company || '').trim();
    const location = String(job.location || '').trim();
    // Scan strictly whitelisted normalized JD text fields — NEVER JSON.stringify(rawPayload).
    const jdBody = [
      job.description,
      job.jdText,
      job.requirements,
      job.requirementsText,
      job.qualifications,
      Array.isArray(job.skills) ? job.skills.join(' ') : ''
    ].filter(v => typeof v === 'string' && v.trim()).join(' ');
    const textToScan = `${title} ${location} ${jdBody}`;
    // Advisory-only prompt-injection scan — NEVER alters numeric fit scores.
    const untrustedScan = detectPromptInjection(`${title}\n${job.description || job.jdText || ''}`);
    const untrustedWarnings = untrustedScan.findings;
    const untrustedRiskLevel = untrustedScan.riskLevel;

    // Target preferences extraction
    const either = (older, shared) => (Array.isArray(older) ? older : Array.isArray(shared) ? shared : []);
    const targetTitles = either(preferences.targetTitles, preferences.titles);
    const targetCities = either(preferences.targetCities, preferences.cities);
    const targetCountries = either(preferences.targetCountries, preferences.countries);
    const watchlist = Array.isArray(preferences.companyWatchlist) ? preferences.companyWatchlist : [];
    const excludedCompanies = Array.isArray(preferences.excludedCompanies) ? preferences.excludedCompanies : [];
    const person = personFor(preferences, candidateSkills);
    const candidateStatus = preferences.candidateStatus || (person.nationality === 'SA' ? 'Saudi National' : 'Transferable Iqama');
    const judged = judgeJob({ ...job, description: jdBody }, person);
    // The judge's findings travel with every result; `verdict` keeps its older PASS / MARGINAL / FAIL values.
    const judgeFields = (extra = []) => ({
      judgeVerdict: extra.length ? 'skip' : judged.verdict,
      blockers: [...judged.blockers, ...extra],
      confidence: judged.confidence,
      needsReading: judged.needsReading,
      kindOfWork: judged.kindOfWork
    });

    // 0. Hard Knockout Checks
    const normCompany = normCompanyName(company);
    const isExcludedCompany = normCompany !== '' && excludedCompanies.some(ec =>
      normCompany === normCompanyName(ec)
    );

    if (isExcludedCompany) {
      const knockoutPolicy = evaluateAutomationPolicy(
        { ...job, postedAgeDays: coercePostedAgeDays(job.postedAgeDays) ?? undefined, score: 0.0 },
        preferences.automationPolicy,
        { score: 0.0, unhiddenIds: preferences.unhiddenIds }
      );
      return {
        score: 0.0,
        verdict: 'FAIL',
        status: 'FAIL',
        shortlisted: false,
        knockout: 'EXCLUDED_COMPANY',
        rationale: `Company "${company}" is in excluded company list`,
        dimensions: { titleMatch: 0, locationMatch: 0, techStackMatch: 0, seniorityMatch: 0, watchlistTier: 0 },
        closingSoon: false,
        isOpen: job.isOpen !== false,
        ageBadge: `Open · Posted ${job.postedAgeDays || 0}d ago`,
        companyTier: resolveCompanyTier(job, preferences),
        freshnessSignal: computeFreshnessSignal(job.postedAgeDays, job.isOpen !== false).freshnessSignal,
        freshnessBoost: computeFreshnessSignal(job.postedAgeDays, job.isOpen !== false).freshnessBoost,
        automationPolicy: knockoutPolicy,
        policyStatus: knockoutPolicy.hidden ? 'hidden' : (knockoutPolicy.flagged ? 'flagged' : 'visible'),
        untrustedWarnings,
        untrustedRiskLevel,
        whyMatch: [],
        gaps: [`Company "${company}" is excluded by candidate preferences.`],
        actionableTip: 'Skip this posting unless you remove this employer from excludedCompanies.',
        ...judgeFields([{ type: 'refusal', quote: company, why: 'You excluded this employer.' }])
      };
    }

    // Sector exclusion: strictly literal whole-word match in title or company name.
    // Never routes through bilingual concepts and never scans description.
    const excludedIndustries = Array.isArray(preferences.excludedIndustries) ? preferences.excludedIndustries : [];
    const sectorText = `${title} ${company}`;
    const excludedIndustry = excludedIndustries.find(term => literalTermMatchesText(sectorText, term));
    if (excludedIndustry) {
      const knockoutPolicy = evaluateAutomationPolicy(
        { ...job, postedAgeDays: coercePostedAgeDays(job.postedAgeDays) ?? undefined, score: 0.0 },
        preferences.automationPolicy,
        { score: 0.0, unhiddenIds: preferences.unhiddenIds }
      );
      return {
        score: 0.0,
        verdict: 'FAIL',
        status: 'FAIL',
        shortlisted: false,
        knockout: 'EXCLUDED_INDUSTRY',
        rationale: `Title or company name mentions excluded sector "${excludedIndustry}"`,
        dimensions: { titleMatch: 0, locationMatch: 0, techStackMatch: 0, seniorityMatch: 0, watchlistTier: 0 },
        closingSoon: false,
        isOpen: job.isOpen !== false,
        ageBadge: `Open · Posted ${job.postedAgeDays || 0}d ago`,
        companyTier: resolveCompanyTier(job, preferences),
        freshnessSignal: computeFreshnessSignal(job.postedAgeDays, job.isOpen !== false).freshnessSignal,
        freshnessBoost: computeFreshnessSignal(job.postedAgeDays, job.isOpen !== false).freshnessBoost,
        automationPolicy: knockoutPolicy,
        policyStatus: knockoutPolicy.hidden ? 'hidden' : (knockoutPolicy.flagged ? 'flagged' : 'visible'),
        untrustedWarnings,
        untrustedRiskLevel,
        whyMatch: [],
        gaps: [`Matches excluded industry term "${excludedIndustry}".`],
        actionableTip: 'Skip unless you adjust excludedIndustries in your search preferences.',
        ...judgeFields([{ type: 'refusal', quote: sectorText.trim(), why: `You excluded this sector: ${excludedIndustry}.` }])
      };
    }

    // Regional Compliance & Saudization Knockout
    // Professions reserved by Saudi law are reserved in Saudi Arabia only: a receptionist in Lisbon is not.
    const jobPlaces = placesIn(location || job.country || '').codes;
    const elsewhere = jobPlaces.size > 0 && !jobPlaces.has('SA');
    const compliance = KsaCountryPack.evaluateCompliance(textToScan, candidateStatus, { title: elsewhere ? '' : title });
    // An employer that trades cryptocurrency or runs a payment network names those words in every posting.
    // Only a payment word together with another sign, such as a fee, is a scam.
    const scamSigns = compliance.isColdOfferScamRisk ? ScamDetector.evaluate(textToScan, { title }).indicators : [];
    const onlyNamesPayments = scamSigns.length === 1 && scamSigns[0].type === 'UNTRACEABLE_PAYMENT_CHANNEL';
    if (!compliance.eligible && !(onlyNamesPayments && !compliance.isSaudizationRestricted)) {
      const knockoutPolicy = evaluateAutomationPolicy(
        { ...job, postedAgeDays: coercePostedAgeDays(job.postedAgeDays) ?? undefined, score: 0.0 },
        preferences.automationPolicy,
        { score: 0.0, unhiddenIds: preferences.unhiddenIds }
      );
      return {
        score: 0.0,
        verdict: 'FAIL',
        status: 'FAIL',
        shortlisted: false,
        knockout: compliance.isSaudizationRestricted ? 'SAUDIZATION_RESTRICTED' : 'COMPLIANCE_INELIGIBLE',
        rationale: compliance.reason,
        dimensions: { titleMatch: 0, locationMatch: 0, techStackMatch: 0, seniorityMatch: 0, watchlistTier: 0 },
        closingSoon: false,
        isOpen: job.isOpen !== false,
        ageBadge: `Open · Posted ${job.postedAgeDays || 0}d ago`,
        companyTier: resolveCompanyTier(job, preferences),
        freshnessSignal: computeFreshnessSignal(job.postedAgeDays, job.isOpen !== false).freshnessSignal,
        freshnessBoost: computeFreshnessSignal(job.postedAgeDays, job.isOpen !== false).freshnessBoost,
        automationPolicy: knockoutPolicy,
        policyStatus: knockoutPolicy.hidden ? 'hidden' : (knockoutPolicy.flagged ? 'flagged' : 'visible'),
        untrustedWarnings,
        untrustedRiskLevel,
        whyMatch: [],
        gaps: [compliance.reason || 'Regional eligibility restriction.'],
        actionableTip: 'Confirm work-authorization eligibility before investing tailoring effort.',
        ...judgeFields(judged.blockers.length ? [] : [{ type: compliance.isSaudizationRestricted ? 'nationality' : 'right_to_work', quote: title, why: compliance.reason || 'Regional eligibility restriction.' }])
      };
    }

    // D1: Title Match (Weight: 25%, Scale: 0.0 - 5.0)
    let dTitle = 2.0; // default baseline keyword overlap
    if (targetTitles.length > 0) {
      const titleLower = title.toLowerCase();
      const exactLateral = targetTitles.some(t => titleLower === t.toLowerCase());
      const partialMatch = targetTitles.some(t => titleLower.includes(t.toLowerCase()) || t.toLowerCase().includes(titleLower));

      if (exactLateral) {
        dTitle = 5.0;
      } else if (partialMatch) {
        dTitle = 4.0;
      } else {
        // Token overlap on role-identifying words only. Rank words are shared
        // by every profession: "Senior Manager - Accounts" is not a match for
        // "Customer Experience Manager" just because both say "manager".
        const tokens = s => s.toLowerCase().split(/[^\p{L}\p{N}+#.]+/u)
          .filter(w => (w.length > 3 || SHORT_ACRONYMS.has(w)) && !RANK_WORDS.has(w));
        const jobWords = new Set(tokens(title));
        let best = 0;
        let anyDistinctive = false;
        for (const t of targetTitles) {
          const want = tokens(t);
          if (want.length === 0) continue;
          anyDistinctive = true;
          best = Math.max(best, want.filter(w => jobWords.has(w)).length / want.length);
        }
        if (!anyDistinctive) {
          // Targets made only of rank words ("Senior Manager"): legacy overlap.
          const words = titleLower.split(/[^\p{L}\p{N}+#.]+/u).filter(w => w.length > 3 || SHORT_ACRONYMS.has(w));
          dTitle = targetTitles.some(t => words.some(w => t.toLowerCase().includes(w))) ? 3.0 : 1.5;
        } else {
          dTitle = best === 1 ? 4.0 : best >= 0.5 ? 3.0 : best > 0 ? 2.5 : 1.5;
        }
      }
    } else {
      dTitle = 4.0;
    }
    // The kind of work decides before shared words do, in any field and language.
    if (targetTitles.length > 0) {
      if (judged.workMatch === 'same') dTitle = Math.max(dTitle, 4.0);
      else if (judged.workMatch === 'other') dTitle = Math.min(dTitle, 1.5);
      else if (judged.workMatch === 'near') dTitle = Math.max(dTitle, 2.5);
    }

    // D2: Location & Work Mode Match (Weight: 20%, Scale: 0.0 - 5.0)
    // Unknown target countries stay neutral/unmatched — never silently pretend KSA.
    let dLocation = 3.0;
    const locLower = location.toLowerCase();
    let locationNote = 'neutral';
    if (targetCities.length > 0 || targetCountries.length > 0) {
      const cityMatched = targetCities.some(c => locLower.includes(String(c).toLowerCase()));
      const targets = [...targetCities, ...targetCountries].map(String);
      const gccWide = targets.some(t => /\b(?:gcc|gulf|middle east|mena)\b/i.test(t));
      const gccPlaces = GCC_PLACES.filter(re => gccWide || targets.some(t => re.test(t)));
      const globalPlaces = buildGlobalCountryMatchers(targets);
      const directCountryToken = targetCountries.some(c => {
        const token = String(c || '').trim();
        if (token.length < 2) return false;
        // 2-letter ISO codes (e.g. US, DE, UK, IN) match case-sensitively so "Join us in Lagos" never matches US.
        if (/^[A-Za-z]{2}$/.test(token)) {
          return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(token.toUpperCase())}(?![\\p{L}\\p{N}])`, 'u').test(location);
        }
        return skillMatchesText(location, token);
      });
      const targetPlaces = [...gccPlaces, ...globalPlaces];

      if (cityMatched) {
        dLocation = 5.0;
        locationNote = 'city_match';
      } else if (/remote/i.test(locLower) || directCountryToken || targetPlaces.some(m => matchesCountryMatcher(m, location))) {
        dLocation = 3.5;
        locationNote = /remote/i.test(locLower) ? 'remote_match' : 'country_match';
      } else if (locLower.length === 0) {
        dLocation = 3.0;
        locationNote = 'location_missing';
      } else if (targetPlaces.length === 0) {
        dLocation = 2.5;
        locationNote = 'unrecognized_target_country';
      } else {
        dLocation = 1.0;
        locationNote = 'location_mismatch';
      }
    } else {
      dLocation = 4.0;
      locationNote = 'no_location_filter';
    }

    // D3: Tech Stack Alignment (Weight: 25%, Scale: 0.0 - 5.0)
    // Weighted must-have (2x) vs preferred (1x) matching; no 5-hit saturation ceiling.
    let dTech = 3.5;
    const hasJdText = jdBody.trim().length > 0;
    const matchedSkills = [];
    const missingSkills = [];
    const mustSet = new Set(
      (Array.isArray(job.mustHaveSkills) ? job.mustHaveSkills : (Array.isArray(preferences.mustHaveSkills) ? preferences.mustHaveSkills : []))
        .map(s => String(s || '').toLowerCase().trim())
        .filter(Boolean)
    );
    if (Array.isArray(candidateSkills) && candidateSkills.length > 0) {
      let earned = 0;
      let possible = 0;
      for (const skill of candidateSkills) {
        const w = mustSet.has(String(skill || '').toLowerCase().trim()) ? 2 : 1;
        possible += w;
        if (skillMatchesText(textToScan, skill)) {
          earned += w;
          matchedSkills.push(skill);
        } else {
          missingSkills.push(skill);
        }
      }
      if (matchedSkills.length === 0) {
        // No JD captured (empty {} rawPayload included): zero hits is not evidence of a mismatch.
        dTech = hasJdText ? 2.0 : 3.5;
      } else if (candidateSkills.length === 1 && matchedSkills.length === 1 && mustSet.size === 0) {
        dTech = 3.5;
      } else {
        const ratio = possible > 0 ? earned / possible : 0;
        // Scale smoothly from 3.0..5.0 so 6th+ matches and must-haves continue to move score.
        dTech = Number((Math.min(5.0, 2.8 + ratio * 2.2)).toFixed(2));
      }
    }

    // D4: Seniority Level Fit (Weight: 15%, Scale: 0.0 - 5.0)
    // Uses company-tier calibration when companyTier is known; unknown preserves raw ladder.
    const companyTier = resolveCompanyTier(job, preferences);
    let dSeniority = 4.0;
    let candidateLevels = [seniorityLevel(preferences.targetSeniority)];
    if (candidateLevels[0] === null) candidateLevels = targetTitles.map(seniorityLevel);
    candidateLevels = candidateLevels.filter(l => l !== null);
    if (candidateLevels.length > 0) {
      const jobLevel = calibratedJobLevel(title, companyTier);
      const gap = Math.min(...candidateLevels.map(l => Math.abs(l - jobLevel)));
      const roundedGap = Math.min(4, Math.floor(gap));
      dSeniority = [5.0, 4.0, 2.5][roundedGap] ?? 1.0;
    } else if (/(?:principal|staff|lead|director|head|vp|chief)/i.test(title)) {
      dSeniority = 5.0;
    } else if (/(?:senior|sr\.?)/i.test(title)) {
      dSeniority = 4.0;
    } else if (/(?:junior|intern|graduate|entry)/i.test(title)) {
      dSeniority = 1.5;
    }

    // D5: Watchlist & Strategic Employer Tier (Weight: 15%, Scale: 0.0 - 5.0)
    let dWatchlist = 2.5;
    const reg = KsaCountryPack.getWatchlistRegistry();
    const enterprise = reg.findByCompanyName(company);
    // ''.includes / includes('') is always true: a job with no company must not hit the watchlist.
    const inCustomWatchlist = company.length > 0 && watchlist.some(w =>
      company.toLowerCase().includes(w.toLowerCase()) || w.toLowerCase().includes(company.toLowerCase())
    );

    if (inCustomWatchlist || (enterprise && enterprise.tier1)) {
      dWatchlist = 5.0;
    } else if (enterprise) {
      dWatchlist = 4.0;
    } else if (company.length > 0) {
      dWatchlist = 3.0;
    }

    // Closing-Soon & Urgency Evaluation — strictly requires a validated employer-stated closing date!
    // Dateless urgency flags (`urgent: true`, `closingSoon: true`, etc.) never inflate scores.
    let closingSoon = false;
    let daysToClose = null;
    const { resolveEffectiveDeadline } = require('./eval-cache');
    const deadline = resolveEffectiveDeadline(job);
    if (deadline) {
      let deadlineMs = NaN;
      if (typeof deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(deadline.trim())) {
        deadlineMs = Date.parse(`${deadline.trim()}T23:59:59.999Z`);
      } else {
        deadlineMs = new Date(deadline).getTime();
      }
      if (!isNaN(deadlineMs)) {
        const diffMs = deadlineMs - Date.now();
        daysToClose = diffMs / 86400000;
        // Urgent if explicit employer deadline is within 7 days (and has not already passed)
        if (daysToClose >= 0 && daysToClose <= 7.0) {
          closingSoon = true;
        }
      }
    }

    // Invariant: Closed jobs cannot receive a closing-soon priority escalation
    if (job.isOpen === false) {
      closingSoon = false;
    }

    // Validate optional user-tunable 5-dimension weights (strictly bans age and age-proxy keys!).
    const DEFAULT_WEIGHTS = { title: 0.30, location: 0.25, skills: 0.15, seniority: 0.20, watchlist: 0.10 };
    const FORBIDDEN_WEIGHT_KEY_RE = /(?:age|recency|posted|fresh|stale|old|date|birth|dob|grad|degree)/i;
    let activeWeights = DEFAULT_WEIGHTS;
    if (preferences && preferences.scoringWeights && typeof preferences.scoringWeights === 'object') {
      const provided = preferences.scoringWeights;
      for (const k of Object.keys(provided)) {
        if (FORBIDDEN_WEIGHT_KEY_RE.test(k)) {
          throw new Error(`GUARDRAIL_VIOLATION: Forbidden scoring weight key "${k}" (posting age and age proxies are never allowed in scoring).`);
        }
      }
      const dims = ['title', 'location', 'skills', 'seniority', 'watchlist'];
      const raw = {};
      let sum = 0;
      for (const d of dims) {
        const val = provided[d] !== undefined ? Number(provided[d]) : DEFAULT_WEIGHTS[d];
        if (!Number.isFinite(val) || val < 0) {
          throw new Error(`Invalid scoring weight for "${d}": must be a non-negative finite number.`);
        }
        raw[d] = val;
        sum += val;
      }
      if (sum > 0) {
        activeWeights = {
          title: raw.title / sum,
          location: raw.location / sum,
          skills: raw.skills / sum,
          seniority: raw.seniority / sum,
          watchlist: raw.watchlist / sum
        };
      }
    }

    // Composite Score Calculation
    let composite = (dTitle * activeWeights.title) +
      (dLocation * activeWeights.location) +
      (dTech * activeWeights.skills) +
      (dSeniority * activeWeights.seniority) +
      (dWatchlist * activeWeights.watchlist);

    // Optional reversible salary floor veto (currency/period-aware via evaluateSalaryAlignment; unknown salary NEVER vetoed!).
    const salaryAlignment = evaluateSalaryAlignment(job, preferences);
    const knownMax = Number(job && (job.salaryMax || (job.compensation && typeof job.compensation === 'object' ? job.compensation.max : NaN)));
    let salaryVetoed = false;
    const minSalaryFloor = Number(preferences && preferences.minSalaryFloor);
    if (Number.isFinite(minSalaryFloor) && minSalaryFloor > 0) {
      if (salaryAlignment.status === 'below_target') {
        salaryVetoed = true;
      } else if (salaryAlignment.status === 'unknown') {
        // Only compare raw numbers when currencies explicitly match (or both absent).
        const jobCur = String((job.compensation && typeof job.compensation === 'object' ? job.compensation.currency : '') || job.salaryCurrency || '').toUpperCase();
        const prefCur = String((preferences && (preferences.targetCurrency || preferences.currency)) || '').toUpperCase();
        if ((!jobCur || !prefCur || jobCur === prefCur) && Number.isFinite(knownMax) && knownMax > 0 && knownMax < minSalaryFloor) {
          salaryVetoed = true;
        }
      }
    }

    // Saudi National priority boost if Saudization applied
    if (compliance.isPriority) {
      composite = Math.min(5.0, composite + 0.5);
    }

    // Closing-Soon Priority Escalation Boost (+0.5, clamped at 5.0)
    if (closingSoon) {
      composite = Math.min(5.0, composite + 0.5);
    }

    // A role whose title shares nothing role-specific with the candidate's
    // targets is suppressed ONLY unless strong weighted JD skill evidence overrides (cross-language/transition roles).
    if (targetTitles.length > 0 && dTitle < 2.5 && dTech < 4.2) {
      composite = Math.min(composite, 2.9);
    }

    const finalScore = Number(composite.toFixed(1));

    // Verdict
    let verdict = 'FAIL';
    let status = 'parked';
    let shortlisted = false;

    if (finalScore >= 3.5) {
      verdict = 'PASS';
      status = 'shortlisted';
      shortlisted = true;
    } else if (finalScore >= 3.0) {
      verdict = 'MARGINAL';
      status = 'shortlisted';
      shortlisted = true;
    }

    if (salaryVetoed || judged.blockers.length > 0) {
      verdict = 'FAIL';
      status = 'parked';
      shortlisted = false;
    }

    // Posting Age: Strictly informational, NEVER penalizes score.
    // Non-penalizing freshnessSignal & freshnessBoost (>= 0) serve ONLY as priority tie-breakers.
    const coercedAge = coercePostedAgeDays(job.postedAgeDays);
    let postedDays = coercedAge !== null ? coercedAge : 0;
    if (coercedAge === null && job.postedDate) {
      const postedMs = new Date(job.postedDate).getTime();
      if (!isNaN(postedMs)) {
        postedDays = Math.max(0, Math.floor((Date.now() - postedMs) / 86400000));
      }
    }
    const ageBadge = `Open · Posted ${postedDays}d ago`;
    const isOpen = job.isOpen !== false;
    const { freshnessSignal, freshnessBoost } = computeFreshnessSignal(
      coercedAge !== null ? coercedAge : (job.postedDate ? postedDays : null),
      isOpen
    );

    const whyMatch = [];
    const gaps = judged.blockers.map(b => `${b.why} ("${b.quote}")`);
    if (dTitle >= 4.0) whyMatch.push(`Strong title alignment (${title || 'role'}).`);
    else if (targetTitles.length > 0 && dTitle < 2.5) gaps.push(`Title "${title}" shares limited overlap with target titles.`);
    if (locationNote === 'city_match') whyMatch.push(`Location matches target city (${location}).`);
    else if (locationNote === 'remote_match') whyMatch.push('Supports remote work arrangement.');
    else if (locationNote === 'country_match') whyMatch.push(`Location matches target country (${location}).`);
    else if (locationNote === 'location_mismatch') gaps.push(`Location "${location}" falls outside target cities/countries.`);
    else if (locationNote === 'unrecognized_target_country') whyMatch.push('Target country could not be mapped to a built-in gazetteer; location scored neutrally.');
    if (matchedSkills.length > 0) whyMatch.push(`Matched ${matchedSkills.length} candidate skill(s): ${matchedSkills.slice(0, 5).join(', ')}.`);
    else if (candidateSkills.length > 0 && hasJdText) gaps.push(`No candidate skills found in job description.`);
    if (dSeniority >= 4.0) whyMatch.push(companyTier !== 'unknown' ? `Seniority aligns (tier-calibrated: ${companyTier}).` : 'Seniority level aligns with target.');
    else if (candidateLevels.length > 0 && dSeniority < 3.0) gaps.push('Seniority level differs from target level.');
    if (dWatchlist >= 4.0) whyMatch.push(`Employer "${company}" is on the priority watchlist.`);
    if (salaryAlignment.status === 'aligned') whyMatch.push(`Salary aligns with target floor in ${salaryAlignment.targetCurrency}.`);
    else if (salaryAlignment.status === 'below_target') gaps.push(`Estimated salary falls below target floor (${salaryAlignment.targetMin} ${salaryAlignment.targetCurrency}).`);

    let actionableTip;
    if (!hasJdText) {
      actionableTip = 'Full job description is unknown; fetch the JD before tailoring claims or assessing skill gaps.';
    } else if (shortlisted) {
      actionableTip = closingSoon
        ? 'Prioritize tailoring and review immediately because the deadline is closing soon.'
        : 'Proceed to tailoring using verified dossier claims matched to this JD.';
    } else if (gaps.length > 0) {
      actionableTip = `Address or confirm fit against primary gap: ${gaps[0]}`;
    } else {
      actionableTip = 'Review role scope manually before investing tailoring effort.';
    }

    const dimensions = {
      titleMatch: Number(dTitle.toFixed(1)),
      locationMatch: Number(dLocation.toFixed(1)),
      locationFit: Number(dLocation.toFixed(1)),
      techStackMatch: Number(dTech.toFixed(1)),
      skillsMatch: Number(dTech.toFixed(1)),
      seniorityMatch: Number(dSeniority.toFixed(1)),
      experienceFit: Number(dSeniority.toFixed(1)),
      watchlistTier: Number(dWatchlist.toFixed(1)),
      companyPrestige: Number(dWatchlist.toFixed(1))
    };

    const automationPolicy = evaluateAutomationPolicy(
      { ...job, postedAgeDays: coercedAge !== null ? coercedAge : undefined, score: finalScore },
      preferences.automationPolicy,
      { score: finalScore, unhiddenIds: preferences.unhiddenIds }
    );
    const policyStatus = salaryVetoed
      ? 'flagged'
      : (automationPolicy.hidden
        ? 'hidden'
        : (automationPolicy.flagged ? 'flagged' : 'visible'));

    if (salaryVetoed) {
      const displayMax = Number.isFinite(knownMax) && knownMax > 0 ? knownMax : salaryAlignment.comparableMax;
      gaps.push(`Disclosed salary ceiling (${displayMax}) falls below configured minSalaryFloor (${minSalaryFloor}).`);
    }

    return {
      score: finalScore,
      compositeScore: finalScore,
      verdict: salaryVetoed ? 'FAIL' : verdict,
      status: salaryVetoed ? 'parked' : status,
      weightsUsed: activeWeights,
      salaryVetoed,
      shortlisted,
      dimensions,
      breakdown: dimensions,
      closingSoon,
      urgencyFlag: closingSoon ? 'CLOSING_SOON' : null,
      daysToClose: daysToClose !== null ? Number(daysToClose.toFixed(1)) : null,
      priorityBadge: closingSoon ? 'Closing Soon' : null,
      isOpen,
      ageBadge,
      companyTier,
      freshnessSignal,
      freshnessBoost,
      salaryAlignment,
      automationPolicy,
      policyStatus,
      untrustedWarnings,
      untrustedRiskLevel,
      jdStatus: hasJdText ? 'present' : 'unknown',
      whyMatch,
      gaps,
      actionableTip,
      ...judgeFields()
    };
  }

  /**
   * Evidence-based closure guard. Rejects age-based closing attempts unconditionally.
   *
   * @param {object} job
   * @param {object} evidence - { type, proof }
   * @returns {boolean} True if closure is legitimately justified by evidence
   */
  static canCloseVacancy(job, evidence) {
    if (!evidence || typeof evidence !== 'object') {
      return false;
    }

    const type = String(evidence.type || '').toLowerCase();
    // Unified invariant: posting age / age limit / stale_age is FORBIDDEN as closure evidence
    if (isAgeClosureReason(type)) {
      return false;
    }

    // Valid evidence types:
    return Boolean(
      type === 'http_404' ||
      type === 'http_410' ||
      type === 'http_404_or_job_removed' ||
      type === 'explicit_closure_notice' ||
      type === 'explicit_notice_no_longer_accepting' ||
      type === 'passed_deadline' ||
      type === 'deadline_passed' ||
      type === 'position_filled' ||
      type === 'direct_rejection_email'
    );
  }
}

// Compatibility alias for test suites
const TriageScorer = {
  scoreVacancy: (job, preferences, skills) => {
    return JobScorer.scoreVacancy(job, preferences, skills);
  },
  canCloseVacancy: JobScorer.canCloseVacancy
};

module.exports = {
  skillMatchesText,
  seniorityLevel,
  resolveCompanyTier,
  calibratedJobLevel,
  computeFreshnessSignal,
  evaluateSalaryAlignment,
  SHORT_ACRONYMS,
  JobScorer,
  TriageScorer,
  scoreVacancy: JobScorer.scoreVacancy,
  canCloseVacancy: JobScorer.canCloseVacancy
};
