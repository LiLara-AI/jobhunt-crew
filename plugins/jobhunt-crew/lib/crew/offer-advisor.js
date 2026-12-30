'use strict';

/**
 * JobHunt Crew — Global Offer Advisor & EN/AR Contract Red-Flag Scanner
 *
 * Clean-room, zero-dependency helpers:
 * - `normalizeTotalComp(offer, targetCurrency)` with equity vesting/cliff & FX normalization
 * - `compareOffers(offers, preferences)` side-by-side Year 1 / steady-state / downside
 *   with automatic `KsaOfferCalculator` enrichment for Saudi/SAR offers
 * - `generateNegotiationScripts(...)` honest, draft-only negotiation framing
 * - `scanContractRedFlags(contractText)` deterministic EN + AR clause scanner
 *
 * Informational checklist only — not legal advice.
 *
 * @module lib/crew/offer-advisor
 */

const { convertSalary } = require('../discovery/portal-discovery');
const { KsaOfferCalculator } = require('./ksa-offer');

const LEGAL_DISCLAIMER = 'Informational checklist only — not legal advice.';

function round2(n) {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function toNum(v, fallback = 0) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function convertOrKeep(amount, fromCur, toCur) {
  const num = toNum(amount, 0);
  if (fromCur === toCur) return { value: round2(num), converted: true };
  const fx = convertSalary(num, fromCur, toCur);
  if (fx === null) return { value: round2(num), converted: false };
  return { value: fx, converted: true };
}

/**
 * Normalizes an offer into Year 1 total comp, steady-state recurring annual comp,
 * and conservative downside (guaranteed base + recurring cash allowances only).
 *
 * @param {Object} offer
 * @param {string} [targetCurrency='USD']
 * @returns {Object}
 */
function normalizeTotalComp(offer = {}, targetCurrency = 'USD') {
  const srcCur = String(offer.currency || targetCurrency || 'USD').trim().toUpperCase();
  const dstCur = String(targetCurrency || srcCur || 'USD').trim().toUpperCase();
  const isMonthly = String(offer.period || offer.payPeriod || 'annual').trim().toLowerCase() === 'monthly';
  const mult = isMonthly ? 12 : 1;

  const rawBase = toNum(offer.base, 0);
  if (rawBase < 0) {
    throw new Error(`INVALID_OFFER: Base salary cannot be negative (got ${rawBase}).`);
  }
  const baseAnnualSrc = rawBase * mult;
  const allowancesAnnualSrc = Math.max(0,
    toNum(offer.allowances, 0) +
    toNum(offer.housing, 0) +
    toNum(offer.transport, 0) +
    toNum(offer.transportation, 0)
  ) * mult;

  // Bonus can be absolute cash amount or percentage of annual base (capped against typo/absurd negatives)
  let bonusAnnualSrc = 0;
  if (offer.bonusPercent !== undefined && offer.bonusPercent !== null) {
    const bp = toNum(offer.bonusPercent, 0);
    if (bp < 0 || bp > 500) {
      throw new Error(`INVALID_OFFER: bonusPercent out of valid range 0..500 (got ${bp}).`);
    }
    bonusAnnualSrc = baseAnnualSrc * (bp / 100);
  } else {
    const bVal = toNum(offer.bonus, 0);
    if (bVal < 0) {
      throw new Error(`INVALID_OFFER: Bonus cannot be negative (got ${bVal}).`);
    }
    bonusAnnualSrc = bVal;
  }

  // Equity respects vestingYears (default 4) and cliffMonths (default 12)
  const equityGrantSrc = toNum(offer.equityTotal !== undefined ? offer.equityTotal : offer.equity, 0);
  const vestingYears = Math.max(1, toNum(offer.vestingYears, 4));
  const cliffMonths = Math.max(0, toNum(offer.cliffMonths, offer.cliff === false ? 0 : 12));
  const equitySteadyAnnualSrc = equityGrantSrc > 0 ? equityGrantSrc / vestingYears : 0;
  // Year 1 equity vests only if cliff <= 12 months
  const equityYear1Src = cliffMonths <= 12 ? equitySteadyAnnualSrc : 0;

  // Sign-on amortized over signOnAmortizeYears (default 1 for Year 1 view, 0 in steady state)
  const signOnSrc = toNum(offer.signOn, 0);
  const signOnYears = Math.max(1, toNum(offer.signOnAmortizeYears, 1));
  const signOnYear1Src = signOnSrc / signOnYears;

  const cBase = convertOrKeep(baseAnnualSrc, srcCur, dstCur);
  const cAllow = convertOrKeep(allowancesAnnualSrc, srcCur, dstCur);
  const cBonus = convertOrKeep(bonusAnnualSrc, srcCur, dstCur);
  const cEqY1 = convertOrKeep(equityYear1Src, srcCur, dstCur);
  const cEqSteady = convertOrKeep(equitySteadyAnnualSrc, srcCur, dstCur);
  const cSignY1 = convertOrKeep(signOnYear1Src, srcCur, dstCur);

  const fxConverted = cBase.converted && cAllow.converted && cBonus.converted && cEqY1.converted && cEqSteady.converted && cSignY1.converted;

  const year1Total = round2(cBase.value + cAllow.value + cBonus.value + cEqY1.value + cSignY1.value);
  const steadyStateAnnual = round2(cBase.value + cAllow.value + cBonus.value + cEqSteady.value);
  const downsideAnnual = round2(cBase.value + cAllow.value);

  return {
    id: offer.id || null,
    company: offer.company || 'Unknown',
    role: offer.role || offer.title || 'Offer',
    country: offer.country || offer.countryCode || null,
    sourceCurrency: srcCur,
    targetCurrency: dstCur,
    fxConverted,
    vestingYears,
    cliffMonths,
    year1Total,
    steadyStateAnnual,
    downsideAnnual,
    monthlyEquivalent: round2(steadyStateAnnual / 12),
    breakdown: {
      baseAnnual: cBase.value,
      allowancesAnnual: cAllow.value,
      bonusAnnual: cBonus.value,
      equityYear1: cEqY1.value,
      equitySteadyAnnual: cEqSteady.value,
      signOnYear1: cSignY1.value
    }
  };
}

function isKsaOffer(offer = {}) {
  const country = String(offer.country || offer.countryCode || '').trim().toUpperCase();
  const currency = String(offer.currency || '').trim().toUpperCase();
  return country === 'SA' || country === 'KSA' || country === 'SAUDI ARABIA' || currency === 'SAR';
}

/**
 * Compares multiple offers side-by-side (Year 1, steady-state, downside).
 * Automatically enriches Saudi/SAR offers using `KsaOfferCalculator`.
 * Unconvertible FX offers (`fxConverted: false`) are excluded from cross-currency ranking.
 */
function compareOffers(offers = [], preferences = {}) {
  const list = Array.isArray(offers) ? offers : [];
  const targetCurrency = String(preferences.targetCurrency || preferences.currency || 'USD').trim().toUpperCase();
  let floor = null;
  if (preferences.salaryFloor !== undefined && preferences.salaryFloor !== null) {
    if (typeof preferences.salaryFloor === 'object') {
      const fAmt = toNum(preferences.salaryFloor.amount, null);
      const fCur = String(preferences.salaryFloor.currency || targetCurrency).trim().toUpperCase();
      if (fAmt !== null) {
        const conv = convertOrKeep(fAmt, fCur, targetCurrency);
        floor = conv.converted ? conv.value : null;
      }
    } else {
      floor = toNum(preferences.salaryFloor, null);
    }
  }

  const compared = list.map((offer, idx) => {
    const normalized = normalizeTotalComp(offer, targetCurrency);
    let ksaDetails = null;
    if (isKsaOffer(offer)) {
      const isMonthly = String(offer.period || offer.payPeriod || 'annual').toLowerCase() === 'monthly';
      const srcCur = String(offer.currency || 'SAR').trim().toUpperCase();
      const monthlyRaw = isMonthly
        ? toNum(offer.base, 0) + toNum(offer.housing, 0) + toNum(offer.transport || offer.transportation, 0)
        : (toNum(offer.base, 0) + toNum(offer.housing, 0) + toNum(offer.transport || offer.transportation, 0)) / 12;
      const monthlySarConv = convertOrKeep(monthlyRaw, srcCur, 'SAR');
      const monthlyGross = monthlySarConv.converted ? monthlySarConv.value : 0;
      const housingSar = offer.housing !== undefined
        ? convertOrKeep(isMonthly ? toNum(offer.housing, 0) : toNum(offer.housing, 0) / 12, srcCur, 'SAR').value
        : undefined;
      const transportSar = (offer.transport !== undefined || offer.transportation !== undefined)
        ? convertOrKeep(isMonthly ? toNum(offer.transport || offer.transportation, 0) : toNum(offer.transport || offer.transportation, 0) / 12, srcCur, 'SAR').value
        : undefined;
      if (monthlyGross > 0) {
        try {
          const split = KsaOfferCalculator.calculateSalaryStructure(monthlyGross, {
            isGross: true,
            ...(housingSar !== undefined ? { housing: housingSar } : {}),
            ...(transportSar !== undefined ? { transport: transportSar } : {})
          });
          const gosi = KsaOfferCalculator.calculateGosi(split, Boolean(offer.isSaudiNational));
          const eosbTenureYears = toNum(offer.tenureYears, 3);
          const eosb = KsaOfferCalculator.calculateEosb(split, eosbTenureYears, 'TERMINATION');
          ksaDetails = { split, gosi, eosb, currency: 'SAR' };
        } catch (_) {
          ksaDetails = null;
        }
      }
    }

    return {
      index: idx,
      ...normalized,
      deltaVsFloor: (floor !== null && normalized.fxConverted) ? round2(normalized.steadyStateAnnual - floor) : null,
      meetsFloor: (floor !== null && normalized.fxConverted) ? normalized.steadyStateAnnual >= floor : null,
      ...(ksaDetails ? { ksaDetails } : {})
    };
  });

  compared.sort((a, b) => {
    if (a.fxConverted !== b.fxConverted) return a.fxConverted ? -1 : 1;
    return b.steadyStateAnnual - a.steadyStateAnnual;
  });

  const convertible = compared.filter(o => o.fxConverted);
  const best = convertible[0] || null;
  const bestY1 = convertible.slice().sort((a, b) => b.year1Total - a.year1Total)[0] || null;

  return {
    targetCurrency,
    count: compared.length,
    unconvertedCount: compared.length - convertible.length,
    bestSteadyState: best ? { company: best.company, role: best.role, steadyStateAnnual: best.steadyStateAnnual, currency: targetCurrency } : null,
    bestYear1: bestY1 ? { company: bestY1.company, role: bestY1.role, year1Total: bestY1.year1Total, currency: targetCurrency } : null,
    offers: compared,
    disclaimer: LEGAL_DISCLAIMER
  };
}

/**
 * Generates honest, structured negotiation scripts grounded strictly in real inputs.
 */
function generateNegotiationScripts({ offer = {}, desiredFloor = null, competingOffer = null, targetCurrency = null } = {}) {
  const cur = String(targetCurrency || offer.currency || 'USD').trim().toUpperCase();
  const norm = normalizeTotalComp(offer, cur);
  const company = offer.company || 'the team';
  const role = offer.role || offer.title || 'this role';
  const floorVal = desiredFloor !== null && desiredFloor !== undefined ? toNum(desiredFloor, null) : null;
  const targetLine = floorVal !== null ? `${cur} ${floorVal.toLocaleString('en-US')}` : 'market parity for this scope';

  const scripts = {
    geoDiscountPushback: `Thank you for the offer for the ${role} role at ${company}. I am excited about the scope and outcomes we discussed. Because the deliverables, accountability, and business impact of this position are identical regardless of location, I would like to revisit the base compensation toward ${targetLine} rather than applying a location-based discount.`,
    equityTradeoff: norm.fxConverted
      ? `I appreciate the total package (${cur} ${norm.steadyStateAnnual.toLocaleString('en-US')} annualized steady-state). If the base budget is fixed, could we explore shifting part of the gap into a stronger sign-on bonus, an earlier vesting review, or additional equity with a clear refresh schedule?`
      : `I appreciate the total package (${norm.sourceCurrency} ${norm.steadyStateAnnual.toLocaleString('en-US')} annualized steady-state; FX conversion to ${cur} unavailable). If the base budget is fixed, could we explore shifting part of the gap into a stronger sign-on bonus, an earlier vesting review, or additional equity with a clear refresh schedule?`,
    competingOfferFraming: null,
    disclaimer: LEGAL_DISCLAIMER
  };

  if (competingOffer && typeof competingOffer === 'object') {
    const compNorm = normalizeTotalComp(competingOffer, cur);
    const compLabel = compNorm.fxConverted
      ? `${cur} ${compNorm.steadyStateAnnual.toLocaleString('en-US')}`
      : `${compNorm.sourceCurrency} ${compNorm.steadyStateAnnual.toLocaleString('en-US')}`;
    scripts.competingOfferFraming = `${company} remains a top choice for me because of the team and roadmap. To be transparent as I finalize my decision, I am also evaluating another offer around ${compLabel} annualized. Is there flexibility to bring this package closer so I can commit confidently?`;
  } else {
    scripts.competingOfferFraming = 'No competing offer supplied — omitted intentionally to maintain zero-fabrication honesty.';
  }

  return scripts;
}

const CONTRACT_RED_FLAG_RULES = Object.freeze([
  {
    id: 'RF-PASSPORT-RETENTION',
    severity: 'critical',
    category: 'labor_rights',
    regex: /(?:(?:shall|may|will|must|can|reserves?\s+the\s+right\s+to)\s+)?\b(?:retains?|holds?|keeps?|confiscates?|surrenders?|deposits?)\b\s+(?:your\s+|the\s+|employee'?s?\s+){0,3}(?:original\s+)?(?:passport|iqama|residency\s+permit|work\s+permit)|(?:حجز|يحق\s+للشركة\s+الاحتفاظ\s+بـ?|الاحتفاظ\s+بـ?|يحتفظ\s+(?:صاحب\s+العمل\s+)?بـ?|تسليم)\s*(?:جواز(?:\s+السفر)?|الإقامة|الهوية)/i,
    negateRegex: /\b(?:shall\s+not|will\s+not|won't|may\s+not|must\s+not|does\s+not|doesn't|do\s+not|don't|did\s+not|didn't|cannot|can't|never)\s+(?:ever\s+|in\s+any\s+way\s+|under\s+any\s+circumstances\s+|unilaterally\s+)?(?:(?:retain|hold|keep|confiscate|surrender|deposit)s?(?:,\s+or\s+|,\s+|\s+or\s+)){0,3}$|(?:لا\s+(?:يجوز|يحق|يحتفظ|تقوم|تحتفظ)|عدم|يُ?حظر|يمنع|لم|لن)\s+(?:لصاحب\s+العمل\s+|للشركة\s+|للطرف\s+الأول\s+|على\s+الشركة\s+|بـ?\s*)?$/i,
    anchoredNegate: true,
    title: 'Passport or residency-permit (Iqama) retention',
    explanation: 'Employers generally may not confiscate or retain an employee’s original passport or Iqama.',
    question: 'Please confirm in writing that I retain physical possession of my original passport and Iqama at all times.'
  },
  {
    id: 'RF-UNILATERAL-PAY-CUT',
    severity: 'critical',
    category: 'compensation',
    regex: /(?:unilaterally|sole\s+discretion)\s+(?:reduce|cut|lower|modify|adjust)\s+(?:your\s+|the\s+)?(?:base\s+)?(?:salary|compensation|wages|pay)|(?:may|can|shall|reserves?\s+the\s+right\s+to)\s+(?:reduce|cut|lower|modify|adjust)\s+(?:your\s+|the\s+)?(?:base\s+)?(?:salary|compensation|wages|pay)\s+at\s+(?:its|our)\s+sole\s+discretion|(?:تخفيض|خصم\s+من|تقليص)\s+(?:الراتب|راتب|الأجر)|تعديل\s+(?:الراتب|الأجر)\s+(?:بإرادة|من\s+طرف)\s+منفردة/i,
    negateRegex: /(?:shall\s+not|will\s+not|won't|may\s+not|does\s+not|doesn't|do\s+not|don't|did\s+not|didn't|cannot|can't)\s+(?:unilaterally\s+)?(?:reduce|cut|lower)|لا\s+يجوز\s+(?:تخفيض|خصم)/i,
    title: 'Unilateral salary reduction clause',
    explanation: 'Allows the employer to reduce agreed wages without bilateral written consent.',
    question: 'Can we strike the unilateral reduction wording so any compensation change requires mutual written agreement?'
  },
  {
    id: 'RF-NON-COMPETE-BROAD',
    severity: 'high',
    category: 'restrictive_covenant',
    regex: /non[-\s]?compet(?:e|ition)|(?:عدم|منع)\s+المنافسة/i,
    title: 'Non-compete restriction (check KSA Art. 83 / local statutory limits)',
    explanation: 'Verify duration (under KSA Labor Law Art. 83 max is 2 years), narrow geographic scope, and specific competing activities.',
    question: 'What exact duration, geography, and named competitor scope apply to the non-compete, and is it enforceable under applicable law?'
  },
  {
    id: 'RF-IP-OVERREACH',
    severity: 'high',
    category: 'intellectual_property',
    regex: /(?:all|any)\s+inventions|intellectual\s+property\s+assignment|work\s+made\s+for\s+hire|تنازل\s+عن\s+الملكية\s+الفكرية|جميع\s+الاختراعات/i,
    title: 'Broad IP assignment clause',
    explanation: 'Check whether personal side projects, open-source work, and prior inventions are explicitly carved out.',
    question: 'Will you attach a Prior Inventions schedule carving out my existing and unrelated personal/open-source projects?'
  },
  {
    id: 'RF-GARDEN-LEAVE',
    severity: 'medium',
    category: 'restrictive_covenant',
    regex: /garden\s+leave|إجازة\s+حديقة|إعفاء\s+من\s+العمل\s+خلال\s+فترة\s+الإشعار/i,
    title: 'Garden leave clause',
    explanation: 'Confirm whether full base pay, housing/allowances, benefits, and equity vesting continue uninterrupted during garden leave.',
    question: 'During garden leave, do full base salary, allowances, benefits, and equity vesting continue?'
  },
  {
    id: 'RF-CLAWBACK',
    severity: 'medium',
    category: 'compensation',
    regex: /clawback|repay(?:ment)?\s+(?:obligation|of\s+sign[-\s]?on|of\s+relocation|of\s+bonus)|training\s+bond|استرداد\s+(?:المكافأة|بدل\s+الانتقال)|رد\s+تكاليف\s+التدريب/i,
    title: 'Clawback / repayment penalty clause',
    explanation: 'Review pro-rata amortization schedules and confirm repayment does not trigger on termination without cause.',
    question: 'Does repayment prorate monthly, and is it waived if employment ends without cause?'
  },
  {
    id: 'RF-EQUITY-TERMS',
    severity: 'medium',
    category: 'equity',
    regex: /(?:post[-\s]?termination\s+exercise|90[-\s]?day\s+exercise|30[-\s]?day\s+exercise|vesting\s+cliff|single[-\s]?trigger|double[-\s]?trigger|خيارات\s+الأسهم)/i,
    title: 'Equity cliff / acceleration / exercise window',
    explanation: 'Short post-termination exercise windows (30–90 days) can force costly early tax/exercise decisions.',
    question: 'What is the post-termination exercise window, cliff duration, and change-of-control acceleration trigger?'
  },
  {
    id: 'RF-NOTICE-ASYMMETRY',
    severity: 'medium',
    category: 'termination',
    regex: /(?:at[-\s]?will\s+employment|employee\s+must\s+give\s+\d+\s+days|terminate\s+immediately\s+without\s+notice|إنهاء\s+فوري\s+دون\s+إشعار|فترة\s+الإشعار)/i,
    title: 'At-will or asymmetric notice period',
    explanation: 'Check whether notice periods and termination-without-cause terms are reciprocal for both parties.',
    question: 'Is the notice period symmetric for employer and employee, and what severance applies on early termination?'
  }
]);

/**
 * Deterministically scans EN + AR employment contract text for risky clauses
 * and outputs a checklist of questions to raise with qualified counsel.
 */
function normalizeArabicIndicDigits(str) {
  return String(str || '').replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660));
}

function scanContractRedFlags(contractText = '') {
  const text = String(contractText || '').replace(/[\u2018\u2019]/g, "'");
  const flags = [];
  for (const rule of CONTRACT_RED_FLAG_RULES) {
    const flagsStr = rule.regex.flags.includes('g') ? rule.regex.flags : rule.regex.flags + 'g';
    const globalRe = new RegExp(rule.regex.source, flagsStr);
    const matches = [...text.matchAll(globalRe)];
    if (matches.length === 0) continue;

    // Filter out locally negated matches within the SAME clause (split on sentence delimiters AND contrast/conjunction boundaries)
    const SENTENCE_BREAK_RE = /[.;\n!?\u061F\u061B]/;
    const CLAUSE_CONTRAST_RE = /(?:^|[\s،,])(?:but|however|while|whereas|yet|although|though|except)\b|\band\s+(?:may|will|shall|must|can)(?!\s+(?:not|never)\b)\b|،|(?:^|\s)(?:لكن|ولكن|إلا\s+أن|غير\s+أن|ويحق|كما\s+يحق|ويجوز)/gi;
    const activeMatches = rule.negateRegex
      ? matches.filter(m => {
          const mIdx = m.index || 0;
          const mEnd = mIdx + m[0].length;
          const windowStart = Math.max(0, mIdx - 90);
          const before = text.slice(windowStart, mIdx);
          // Anchored negation (RF-PASSPORT-RETENTION): a negation ONLY cancels a match when it directly governs m[0]
          // (no intervening clause/subject/verb — impossible to bypass with "and the Company may...", "and it will...", etc.)
          if (rule.anchoredNegate) {
            if (/^(?:يحق|يجوز|يحتفظ)/.test(m[0]) && /(?:^|[\s،,])(?:و?لا|لم|لن)\s+$/.test(before)) {
              return false;
            }
            return !rule.negateRegex.test(before);
          }
          // Direct local Arabic prohibition before "يحق"/"يجوز"/"يحتفظ"
          if (/^(?:يحق|يجوز|يحتفظ)/.test(m[0]) && /(?:^|[\s،,])(?:و?لا|لم|لن)\s+$/.test(before)) {
            return false;
          }
          // Arabic clause starter (e.g. "ويحق", "كما يحق", "ويجوز") or EN affirmative "and may/will/shall/must/can/retains/reserves"
          if (/^(?:يحق|يجوز|يحتفظ)/.test(m[0]) && /(?:^|[\s،,])(?:و|كما\s+|و\s*كما\s+)?$/.test(before)) {
            return true;
          }
          if (/^(?:(?:may|will|shall|must|can)(?!\s+(?:not|never)\b)|reserves?\s+the\s+right\s+to|retains?|holds?|keeps?|confiscates?)\b/i.test(m[0]) && /\band\s+$/i.test(before)) {
            return true;
          }
          // Direct local Arabic prohibition before "الاحتفاظ" / "حجز" (e.g. "لا يجوز لصاحب العمل الاحتفاظ بجواز السفر")
          if (/لا\s+(?:يجوز|يحق)\s+(?:لصاحب\s+العمل\s+|للشركة\s+|للطرف\s+الأول\s+)?$/.test(before)) {
            return false;
          }
          let clauseStartRel = -1;
          for (let i = before.length - 1; i >= 0; i--) {
            if (SENTENCE_BREAK_RE.test(before[i])) {
              clauseStartRel = i + 1;
              break;
            }
          }
          const baseBefore = clauseStartRel >= 0 ? before.slice(clauseStartRel) : before;
          const baseOffset = clauseStartRel >= 0 ? windowStart + clauseStartRel : windowStart;
          let contrastEnd = 0;
          CLAUSE_CONTRAST_RE.lastIndex = 0;
          let cm;
          while ((cm = CLAUSE_CONTRAST_RE.exec(baseBefore)) !== null) {
            contrastEnd = cm.index + cm[0].length;
          }
          const sentenceStart = baseOffset + contrastEnd;
          const after = text.slice(mEnd, mEnd + 10);
          const afterBreakMatch = after.search(SENTENCE_BREAK_RE);
          const sentenceEnd = afterBreakMatch >= 0 ? mEnd + afterBreakMatch : mEnd + after.length;
          const localClause = text.slice(sentenceStart, sentenceEnd);
          return !rule.negateRegex.test(localClause);
        })
      : matches;
    if (activeMatches.length === 0) continue;

    const firstMatch = activeMatches[0];
    const entry = {
      id: rule.id,
      severity: rule.severity,
      category: rule.category,
      title: rule.title,
      matchedSnippet: firstMatch[0].slice(0, 120),
      explanation: rule.explanation,
      question: rule.question
    };
    // Extra check for IP assignment lacking prior-invention carveout
    if (rule.id === 'RF-IP-OVERREACH' && !/prior\s+inventions?|carve[-\s]?out|الاختراعات\s+السابقة/i.test(text)) {
      entry.explanation += ' No explicit prior-inventions carveout detected in text.';
    }
    // Extra check for KSA Art. 83 duration > 2 years across ALL non-compete occurrences
    if (rule.id === 'RF-NON-COMPETE-BROAD') {
      for (const m of activeMatches) {
        const mIdx = m.index || 0;
        let start = mIdx;
        while (start > 0 && start > mIdx - 140) {
          const ch = text[start - 1];
          if (ch === '.' || ch === ';' || ch === '\n' || ch === '\r' || ch === '؛' || ch === '।') break;
          start--;
        }
        let end = mIdx + m[0].length;
        while (end < text.length && end < mIdx + m[0].length + 140) {
          const ch = text[end];
          if (ch === '.' || ch === ';' || ch === '\n' || ch === '\r' || ch === '؛' || ch === '।') break;
          end++;
        }
        const clauseWindow = normalizeArabicIndicDigits(text.slice(start, end));
        const yrsMatch = clauseWindow.match(/\b([3-9]|\d{2})\s*(?:years?|سنوات|سنة|عام)/i);
        const mosMatch = clauseWindow.match(/\b(2[5-9]|[3-9]\d|\d{3})\s*(?:months?|أشهر|شهر)/i);
        const durHit = yrsMatch || mosMatch;
        if (durHit) {
          entry.severity = 'critical';
          entry.matchedSnippet = m[0].slice(0, 120);
          entry.explanation += ` Detected non-compete duration (${durHit[0]}) exceeding standard 2-year cap (e.g., KSA Art. 83).`;
          break;
        }
      }
    }
    flags.push(entry);
  }

  return {
    disclaimer: LEGAL_DISCLAIMER,
    flaggedCount: flags.length,
    criticalCount: flags.filter(f => f.severity === 'critical').length,
    flags,
    lawyerQuestions: flags.map(f => f.question)
  };
}

module.exports = {
  LEGAL_DISCLAIMER,
  normalizeTotalComp,
  compareOffers,
  generateNegotiationScripts,
  scanContractRedFlags
};
