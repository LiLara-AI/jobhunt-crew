'use strict';

/**
 * JobHunt Crew — Zero-Token Career Intelligence Analytics
 *
 * Clean-room deterministic analytics computed strictly from local Wave 0
 * outcome events, materialized snapshot, and candidate dossier:
 * - Rejection pattern & per-channel/source advance rates (`n < 5` abstention)
 * - Advisory-only fit-score calibration across outcome cohorts
 * - Funnel stage velocity & silence/ghosting latency
 * - FX-normalized salary gap analysis (reusing `convertSalary`)
 * - Grounded upskilling & portfolio project gap brief (never mutates dossier)
 *
 * Zero external dependencies. Zero token usage. Zero network calls.
 *
 * @module lib/operational/career-intelligence
 */

const { convertSalary } = require('../discovery/portal-discovery');
const { canonicalizeEventName } = require('../guardrails/engine');

const MIN_COHORT_N = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const KNOWN_SKILL_LEXICON = Object.freeze([
  'typescript', 'javascript', 'node.js', 'python', 'java', 'go', 'golang', 'rust', 'c#', '.net',
  'sql', 'postgresql', 'mysql', 'mongodb', 'redis', 'elasticsearch', 'kafka', 'rabbitmq',
  'kubernetes', 'docker', 'terraform', 'aws', 'gcp', 'azure', 'ci/cd', 'github actions',
  'react', 'next.js', 'vue', 'angular', 'graphql', 'rest', 'grpc', 'microservices',
  'pytorch', 'tensorflow', 'llm', 'rag', 'machine learning', 'mlops', 'data engineering',
  'spark', 'airflow', 'dbt', 'snowflake', 'bigquery', 'prometheus', 'grafana', 'opentelemetry',
  'security', 'iam', 'oauth', 'zero trust', 'soc2', 'iso 27001', 'devsecops',
  'product management', 'system design', 'distributed systems', 'site reliability'
]);

const SCORE_BUCKETS = Object.freeze([
  { id: '<3.0', test: (s) => s < 3.0 },
  { id: '3.0-3.9', test: (s) => s >= 3.0 && s < 4.0 },
  { id: '4.0-4.4', test: (s) => s >= 4.0 && s < 4.5 },
  { id: '4.5-5.0', test: (s) => s >= 4.5 }
]);

function round2(n) {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function parseMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(String(iso));
  return Number.isFinite(ms) ? ms : null;
}

function median(values) {
  const nums = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return round2(nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
}

function mean(values) {
  const nums = values.filter(Number.isFinite);
  if (nums.length === 0) return null;
  return round2(nums.reduce((acc, v) => acc + v, 0) / nums.length);
}

function normalizeRate(numerator, denominator) {
  if (!denominator) return null;
  return round2((numerator / denominator) * 100);
}

function buildPerJobTimeline(events = [], snapshot = {}) {
  const jobs = (snapshot && snapshot.jobs) || {};
  const apps = (snapshot && snapshot.applications) || {};
  const map = new Map();

  const ensure = (jobId) => {
    if (!map.has(jobId)) {
      const j = jobs[jobId] || {};
      const a = apps[jobId] || {};
      map.set(jobId, {
        jobId,
        channel: String(j.channel || j.source || 'unknown').toLowerCase(),
        source: String(j.source || j.channel || 'unknown').toLowerCase(),
        score: typeof j.score === 'number' && Number.isFinite(j.score) ? j.score : null,
        discoveredAt: parseMs(j.discoveredAt),
        submittedAt: parseMs(a.submittedAt || j.submittedAt),
        repliedAt: parseMs(a.lastReplyAt),
        interviewAt: null,
        debriefedAt: null,
        offerAt: null,
        rejectedAt: parseMs(a.rejectedAt),
        rejectionReasons: a.rejectionReasonCode ? [String(a.rejectionReasonCode)] : [],
        rejectionStage: a.rejectionStage || null,
        outcomeStage: a.outcomeStage || j.outcomeStage || null,
        offers: (() => {
          const deduped = [];
          const seen = new Set();
          for (const o of (Array.isArray(a.offersReceived) ? a.offersReceived : [])) {
            if (!o || typeof o !== 'object') continue;
            const eqKey = o.equity === null || o.equity === undefined ? '' : String(o.equity).trim();
            const k = `${o.at || ''}|${String(o.currency || '').trim().toUpperCase()}|${o.base}|${o.bonus || 0}|${eqKey}`;
            if (seen.has(k)) continue;
            seen.add(k);
            deduped.push(o);
          }
          return deduped;
        })(),
        replied: Boolean(a.lastReplyAt || (Array.isArray(a.replies) && a.replies.length > 0)),
        interviewed: Boolean(Array.isArray(a.interviews) && a.interviews.length > 0),
        offered: Boolean(a.latestOffer || (Array.isArray(a.offersReceived) && a.offersReceived.length > 0)),
        rejected: Boolean(a.rejectedAt || a.outcomeStage === 'rejected'),
        withdrawn: Boolean(a.outcomeStage === 'withdrawn' || j.outcomeStage === 'withdrawn' || j.status === 'withdrawn' || a.status === 'withdrawn')
      });
    }
    return map.get(jobId);
  };

  for (const jobId of Object.keys(jobs)) ensure(jobId);
  for (const jobId of Object.keys(apps)) ensure(jobId);

  const safeEvents = Array.isArray(events) ? events : [];
  for (const ev of safeEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const type = canonicalizeEventName(ev.event || ev.type || '');
    const p = ev.payload || {};
    const jobId = p.jobId || p.id;
    if (!jobId) continue;
    const ts = parseMs(p.at || ev.timestamp);
    const rec = ensure(jobId);

    if (type === 'JOB_DISCOVERED') {
      if (p.channel) rec.channel = String(p.channel).toLowerCase();
      if (p.source) rec.source = String(p.source).toLowerCase();
      if (ts !== null && (rec.discoveredAt === null || ts < rec.discoveredAt)) rec.discoveredAt = ts;
    } else if (type === 'JOB_TRIAGED') {
      if (typeof p.score === 'number' && Number.isFinite(p.score)) rec.score = p.score;
    } else if (type === 'APPLICATION_SUBMITTED' || type === 'JOB_SUBMITTED') {
      if (ts !== null && (rec.submittedAt === null || ts < rec.submittedAt)) rec.submittedAt = ts;
    } else if (type === 'RECRUITER_REPLIED') {
      rec.replied = true;
      if (ts !== null && (rec.repliedAt === null || ts < rec.repliedAt)) rec.repliedAt = ts;
    } else if (type === 'INTERVIEW_SCHEDULED') {
      rec.interviewed = true;
      rec.replied = true;
      if (ts !== null && (rec.interviewAt === null || ts < rec.interviewAt)) rec.interviewAt = ts;
    } else if (type === 'INTERVIEW_DEBRIEFED') {
      rec.interviewed = true;
      if (ts !== null && (rec.debriefedAt === null || ts < rec.debriefedAt)) rec.debriefedAt = ts;
    } else if (type === 'OFFER_RECEIVED') {
      rec.offered = true;
      rec.interviewed = true;
      rec.replied = true;
      if (ts !== null && (rec.offerAt === null || ts < rec.offerAt)) rec.offerAt = ts;
      if (p.base !== undefined || p.currency) {
        const offAt = p.at || ev.timestamp || null;
        const offCur = p.currency ? String(p.currency).trim().toUpperCase() : null;
        const offBase = p.base !== undefined ? Number(p.base) : null;
        const offBonus = p.bonus !== undefined ? Number(p.bonus) : null;
        const offEquityRaw = p.equity !== undefined ? p.equity : null;
        const offVestingYears = p.vestingYears !== undefined ? Math.max(1, Number(p.vestingYears) || 4) : 4;
        const offPeriod = p.period || p.payPeriod || 'annual';
        const normEqKey = (val) => (val === null || val === undefined ? '' : String(val).trim());
        const exists = rec.offers.some(o =>
          o && o.at === offAt && o.currency === offCur &&
          Object.is(Number(o.base), offBase) &&
          Object.is(Number(o.bonus || 0), Number(offBonus || 0)) &&
          normEqKey(o.equity) === normEqKey(offEquityRaw)
        );
        if (!exists) {
          rec.offers.push({
            currency: offCur,
            base: offBase,
            bonus: offBonus,
            equity: offEquityRaw,
            vestingYears: offVestingYears,
            period: offPeriod,
            at: offAt
          });
        }
      }
    } else if (type === 'APPLICATION_REJECTED') {
      rec.rejected = true;
      if (ts !== null && (rec.rejectedAt === null || ts < rec.rejectedAt)) rec.rejectedAt = ts;
      if (p.reasonCode && !rec.rejectionReasons.includes(String(p.reasonCode))) {
        rec.rejectionReasons.push(String(p.reasonCode));
      }
      if (p.stage) rec.rejectionStage = String(p.stage);
    } else if (type === 'APPLICATION_OUTCOME_RECORDED') {
      const stage = String(p.stage || '').trim().toLowerCase();
      rec.outcomeStage = stage;
      if (stage === 'replied') {
        rec.replied = true;
        if (ts !== null && (rec.repliedAt === null || ts < rec.repliedAt)) rec.repliedAt = ts;
      } else if (stage === 'interview') {
        rec.interviewed = true;
        rec.replied = true;
        if (ts !== null && (rec.interviewAt === null || ts < rec.interviewAt)) rec.interviewAt = ts;
      } else if (stage === 'offer') {
        rec.offered = true;
        rec.interviewed = true;
        rec.replied = true;
        if (ts !== null && (rec.offerAt === null || ts < rec.offerAt)) rec.offerAt = ts;
      } else if (stage === 'withdrawn') {
        rec.withdrawn = true;
      } else if (stage === 'rejected') {
        rec.rejected = true;
        if (ts !== null && (rec.rejectedAt === null || ts < rec.rejectedAt)) rec.rejectedAt = ts;
        if (p.reasonCode && !rec.rejectionReasons.includes(String(p.reasonCode))) {
          rec.rejectionReasons.push(String(p.reasonCode));
        }
      }
    }
  }

  return map;
}

function summarizeCohort(items) {
  const n = items.length;
  const replied = items.filter(r => r.replied).length;
  const interviewed = items.filter(r => r.interviewed).length;
  const offered = items.filter(r => r.offered).length;
  const rejected = items.filter(r => r.rejected).length;
  const resolved = items.filter(r => r.offered || r.rejected).length;
  const pending = n - resolved;
  const insufficientData = n < MIN_COHORT_N;
  return {
    n,
    resolved,
    pending,
    replied,
    interviewed,
    offered,
    rejected,
    replyRate: insufficientData ? null : normalizeRate(replied, n),
    interviewRate: insufficientData ? null : normalizeRate(interviewed, n),
    offerRate: insufficientData ? null : normalizeRate(offered, n),
    insufficientData
  };
}

/**
 * Computes rejection reason counts and per-ATS-channel / per-source advance rates.
 */
function analyzePatterns(events = [], snapshot = {}) {
  const records = [...buildPerJobTimeline(events, snapshot).values()];
  // Strictly exclude unsubmitted jobs from conversion cohorts
  const tracked = records.filter(r => r.submittedAt !== null);

  const rejectionReasons = {};
  const rejectionStages = {};
  const byChannelMap = new Map();
  const bySourceMap = new Map();

  for (const rec of tracked) {
    if (rec.rejected) {
      const reasons = rec.rejectionReasons.length > 0 ? rec.rejectionReasons : ['unspecified'];
      for (const reason of reasons) {
        rejectionReasons[reason] = (rejectionReasons[reason] || 0) + 1;
      }
      const st = rec.rejectionStage || 'unspecified';
      rejectionStages[st] = (rejectionStages[st] || 0) + 1;
    }
    if (!byChannelMap.has(rec.channel)) byChannelMap.set(rec.channel, []);
    byChannelMap.get(rec.channel).push(rec);

    if (!bySourceMap.has(rec.source)) bySourceMap.set(rec.source, []);
    bySourceMap.get(rec.source).push(rec);
  }

  const byChannel = {};
  for (const [key, list] of [...byChannelMap.entries()].sort((a, b) => b[1].length - a[1].length)) {
    byChannel[key] = summarizeCohort(list);
  }

  const bySource = {};
  for (const [key, list] of [...bySourceMap.entries()].sort((a, b) => b[1].length - a[1].length)) {
    bySource[key] = summarizeCohort(list);
  }

  const sortedReasons = Object.entries(rejectionReasons)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({ reason, count }));

  return {
    minCohortN: MIN_COHORT_N,
    totalTracked: tracked.length,
    insufficientData: tracked.length < MIN_COHORT_N,
    overall: summarizeCohort(tracked),
    rejectionReasons: sortedReasons,
    rejectionStages,
    byChannel,
    bySource
  };
}

/**
 * Compares triage fit-score buckets against actual interview/offer outcomes.
 * Strictly advisory — never mutates scoring weights.
 */
function calibrateScores(events = [], snapshot = {}) {
  const records = [...buildPerJobTimeline(events, snapshot).values()];
  // Strictly exclude unsubmitted jobs from score calibration cohorts
  const tracked = records.filter(r => r.submittedAt !== null);

  const buckets = {};
  for (const def of SCORE_BUCKETS) {
    const items = tracked.filter(r => r.score !== null && def.test(r.score));
    buckets[def.id] = summarizeCohort(items);
  }
  const unscored = tracked.filter(r => r.score === null);
  if (unscored.length > 0) {
    buckets.unscored = summarizeCohort(unscored);
  }

  const validBuckets = Object.values(buckets).filter(b => !b.insufficientData);
  const advisoryNote = validBuckets.length === 0
    ? `Insufficient outcome volume (need at least ${MIN_COHORT_N} records per score bucket). Keep collecting outcomes before adjusting personal rubric weights.`
    : 'Advisory comparison only: scoring weights are never auto-modified. Review cohorts before changing preferences manually.';

  return {
    advisoryOnly: true,
    weightsMutated: false,
    minCohortN: MIN_COHORT_N,
    totalEvaluated: tracked.length,
    buckets,
    advisoryNote
  };
}

/**
 * Computes median/mean days per stage transition and ghosting/silence latency.
 */
function analyzeFunnelVelocity(events = [], snapshot = {}, options = {}) {
  const nowMs = options.now ? (parseMs(options.now) || Date.now()) : Date.now();
  const records = [...buildPerJobTimeline(events, snapshot).values()];

  const collectDiffDays = (fromField, toField) => {
    const diffs = [];
    for (const r of records) {
      const a = r[fromField];
      const b = r[toField];
      if (a !== null && b !== null && b >= a) {
        diffs.push((b - a) / DAY_MS);
      }
    }
    return {
      n: diffs.length,
      medianDays: diffs.length < MIN_COHORT_N ? null : median(diffs),
      meanDays: diffs.length < MIN_COHORT_N ? null : mean(diffs),
      rawMedianDays: null,
      insufficientData: diffs.length < MIN_COHORT_N
    };
  };

  const pendingSilence = [];
  for (const r of records) {
    if (r.submittedAt !== null && !r.replied && !r.interviewed && !r.offered && !r.rejected && !r.withdrawn) {
      const days = (nowMs - r.submittedAt) / DAY_MS;
      if (days >= 0) pendingSilence.push(days);
    }
  }

  return {
    minCohortN: MIN_COHORT_N,
    transitions: {
      discoveredToSubmitted: collectDiffDays('discoveredAt', 'submittedAt'),
      submittedToReply: collectDiffDays('submittedAt', 'repliedAt'),
      submittedToInterview: collectDiffDays('submittedAt', 'interviewAt'),
      interviewToOffer: collectDiffDays('interviewAt', 'offerAt'),
      submittedToRejection: collectDiffDays('submittedAt', 'rejectedAt')
    },
    silenceLatency: {
      pendingCount: pendingSilence.length,
      medianDaysWaiting: pendingSilence.length < MIN_COHORT_N ? null : median(pendingSilence),
      meanDaysWaiting: pendingSilence.length < MIN_COHORT_N ? null : mean(pendingSilence),
      maxDaysWaiting: pendingSilence.length > 0 ? round2(Math.max(...pendingSilence)) : null,
      over14Days: pendingSilence.filter(d => d >= 14).length,
      over30Days: pendingSilence.filter(d => d >= 30).length,
      insufficientData: pendingSilence.length < MIN_COHORT_N
    }
  };
}

function parseSalarySpec(spec) {
  if (!spec) return null;
  if (typeof spec === 'number' && Number.isFinite(spec) && spec > 0) {
    return { amount: spec, currency: 'USD' };
  }
  if (typeof spec === 'object') {
    const rawAmt = Number(
      spec.minimumBase !== undefined ? spec.minimumBase
        : (spec.targetTotal !== undefined ? spec.targetTotal
          : (spec.min !== undefined ? spec.min
            : (spec.amount !== undefined ? spec.amount
              : (spec.value !== undefined ? spec.value
                : (spec.base !== undefined ? spec.base : spec.max)))))
    );
    const currency = String(spec.currency || '').trim().toUpperCase();
    const isMonthly = String(spec.period || spec.payPeriod || '').trim().toLowerCase() === 'monthly' ||
      /\/\s*mo\b|per\s+month/i.test(String(spec.unit || ''));
    const amount = Number.isFinite(rawAmt) ? (isMonthly ? rawAmt * 12 : rawAmt) : NaN;
    if (Number.isFinite(amount) && amount > 0 && currency) {
      return { amount, currency };
    }
  }
  if (typeof spec === 'string') {
    const m = spec.match(/\b(USD|EUR|GBP|SAR|AED|QAR|KWD|BHD|OMR|EGP|CAD|AUD|SGD|CHF|JPY|INR)\b/i);
    const numMatch = spec.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(k)?/i);
    if (m && numMatch) {
      let val = Number(numMatch[1]) * (numMatch[2] ? 1000 : 1);
      if (/\/\s*mo\b|per\s+month|\bmonthly\b/i.test(spec)) val *= 12;
      if (Number.isFinite(val) && val > 0) {
        return { amount: val, currency: m[1].toUpperCase() };
      }
    }
  }
  return null;
}

/**
 * FX-normalized salary gap analysis comparing desired floor/target against
 * advertised job compensation and actual received offers.
 */
function analyzeSalaryGap(dossier = {}, snapshot = {}, events = [], options = {}) {
  const prefs = (dossier && dossier.preferences) || {};
  const cand = (dossier && dossier.candidate) || {};
  const targetCurrency = String(
    options.targetCurrency || prefs.currency || prefs.salaryCurrency || cand.salaryCurrency || 'USD'
  ).trim().toUpperCase();

  const floorRaw = prefs.salaryFloor || cand.salaryFloor || null;
  const targetRaw = prefs.salaryTarget || cand.salaryTarget || null;
  const toAnnualSpec = (raw, defaultCur) => {
    if (!raw) return null;
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? { val: raw, cur: defaultCur } : null;
    if (typeof raw === 'object') {
      const amt = Number(
        raw.minimumBase !== undefined && raw.minimumBase !== 0 ? raw.minimumBase
          : (raw.amount !== undefined ? raw.amount
            : (raw.value !== undefined ? raw.value
              : (raw.targetTotal !== undefined ? raw.targetTotal : raw.minimumBase)))
      );
      const isMonthly = String(raw.period || raw.payPeriod || '').trim().toLowerCase() === 'monthly';
      if (!Number.isFinite(amt) || amt <= 0) return null;
      return { val: isMonthly ? amt * 12 : amt, cur: raw.currency || defaultCur };
    }
    return null;
  };
  const floorSpec = toAnnualSpec(floorRaw, targetCurrency);
  const targetSpec = toAnnualSpec(targetRaw, targetCurrency);

  const floorNormalized = floorSpec ? convertSalary(floorSpec.val, floorSpec.cur, targetCurrency) : null;
  const targetNormalized = targetSpec ? convertSalary(targetSpec.val, targetSpec.cur, targetCurrency) : null;

  const jobs = (snapshot && snapshot.jobs) || {};
  const advertised = [];
  for (const job of Object.values(jobs)) {
    const parsed = parseSalarySpec(job && (job.compensation || job.salary));
    if (!parsed) continue;
    const norm = convertSalary(parsed.amount, parsed.currency, targetCurrency);
    if (norm !== null) advertised.push(norm);
  }

  const timeline = buildPerJobTimeline(events, snapshot);
  const offered = [];
  for (const rec of timeline.values()) {
    for (const off of rec.offers) {
      if (!off || !Number.isFinite(Number(off.base)) || Number(off.base) <= 0) continue;
      const cur = off.currency || targetCurrency;
      const isMonthly = String(off.period || off.payPeriod || '').trim().toLowerCase() === 'monthly';
      const baseAnnual = Number(off.base) * (isMonthly ? 12 : 1);
      const bonusAnnual = Number.isFinite(Number(off.bonus)) ? Number(off.bonus) : 0;
      // Annualize numeric equity grant (4-year default); ignore percentage equity strings (not cashable)
      let equityAnnual = 0;
      if (typeof off.equity === 'number' && Number.isFinite(off.equity) && off.equity > 0) {
        const vestYears = Math.max(1, Number(off.vestingYears) || 4);
        equityAnnual = off.equity / vestYears;
      } else if (typeof off.equity === 'string' && !off.equity.includes('%') && Number.isFinite(Number(off.equity)) && Number(off.equity) > 0) {
        const vestYears = Math.max(1, Number(off.vestingYears) || 4);
        equityAnnual = Number(off.equity) / vestYears;
      }
      const total = baseAnnual + bonusAnnual + equityAnnual;
      const norm = convertSalary(total, cur, targetCurrency);
      if (norm !== null) offered.push(norm);
    }
  }

  const summarizeComp = (arr) => {
    const insufficientData = arr.length < MIN_COHORT_N;
    const med = insufficientData ? null : median(arr);
    return {
      count: arr.length,
      min: insufficientData ? null : (arr.length > 0 ? round2(Math.min(...arr)) : null),
      max: insufficientData ? null : (arr.length > 0 ? round2(Math.max(...arr)) : null),
      median: med,
      gapVsFloor: (med !== null && floorNormalized !== null) ? round2(med - floorNormalized) : null,
      gapVsTarget: (med !== null && targetNormalized !== null) ? round2(med - targetNormalized) : null,
      insufficientData
    };
  };

  return {
    targetCurrency,
    floor: floorNormalized,
    target: targetNormalized,
    advertised: summarizeComp(advertised),
    offered: summarizeComp(offered)
  };
}

function getVerifiedSkillSet(dossier = {}) {
  const verified = new Set();
  if (!dossier || typeof dossier !== 'object') return verified;
  if (dossier.skillsPendingConfirmation === true) return verified;
  if (dossier.skillsStatus !== undefined && String(dossier.skillsStatus).trim().toUpperCase() !== 'VERIFIED') return verified;

  const rawSkills = Array.isArray(dossier.skills) ? dossier.skills : Object.values(dossier.skills || {}).flat();
  for (const item of rawSkills) {
    if (!item) continue;
    if (typeof item === 'object') {
      if (item.pendingConfirmation === true) continue;
      if (item.status !== undefined && String(item.status).trim().toUpperCase() !== 'VERIFIED') continue;
      if (item.name) verified.add(String(item.name).trim().toLowerCase());
    } else {
      const s = String(item).trim();
      if (/\[CONFIRM\]/i.test(s)) continue;
      verified.add(s.toLowerCase());
    }
  }
  const claims = Array.isArray(dossier.claims) ? dossier.claims : [];
  for (const c of claims) {
    if (!c || c.pendingConfirmation === true) continue;
    if (c.status !== undefined && String(c.status).trim().toUpperCase() !== 'VERIFIED') continue;
    const text = String(c.text || '').toLowerCase();
    for (const sk of KNOWN_SKILL_LEXICON) {
      const re = new RegExp(`(?:^|[^a-z0-9])${sk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');
      if (re.test(text)) verified.add(sk);
    }
  }
  return verified;
}

/**
 * Aggregates recurring missing JD skills across evaluated/rejected roles and
 * produces grounded upskilling & portfolio project briefs. Never mutates dossier.
 */
function analyzeUpskillGaps(dossier = {}, snapshot = {}, events = []) {
  const verifiedSkills = getVerifiedSkillSet(dossier);
  const jobs = (snapshot && snapshot.jobs) || {};
  const counts = new Map();
  const exampleRoles = new Map();

  const timeline = buildPerJobTimeline(events, snapshot);
  for (const [jobId, job] of Object.entries(jobs)) {
    const rec = timeline.get(jobId);
    const jdText = String((job && (job.description || job.jdText)) || '').toLowerCase();
    if (!jdText) continue;
    const weight = (rec && rec.rejected) ? 2 : 1;
    for (const skill of KNOWN_SKILL_LEXICON) {
      if (verifiedSkills.has(skill)) continue;
      const re = new RegExp(`(?:^|[^a-z0-9])${skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i');
      if (re.test(jdText)) {
        counts.set(skill, (counts.get(skill) || 0) + weight);
        if (!exampleRoles.has(skill)) exampleRoles.set(skill, []);
        const list = exampleRoles.get(skill);
        const label = `${job.company || 'Unknown'} — ${job.title || jobId}`;
        if (list.length < 3 && !list.includes(label)) list.push(label);
      }
    }
  }

  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([skill, weightedFrequency]) => ({
      skill,
      weightedFrequency,
      exampleRoles: exampleRoles.get(skill) || [],
      upskillBrief: `Build a small, testable artifact demonstrating ${skill} on a realistic problem aligned with your target roles.`,
      portfolioProjectIdea: `Create a documented mini-project using ${skill} with clear README benchmarks and automated tests.`
    }));

  return {
    autoMutatesDossier: false,
    verifiedSkillCount: verifiedSkills.size,
    gaps: ranked,
    note: ranked.length === 0
      ? 'No recurring missing JD skills detected from local job descriptions.'
      : 'Skills are ranked strictly from local job descriptions and never auto-added to your dossier.'
  };
}

/**
 * Generates unified zero-token career intelligence summary.
 */
function generateCareerInsights(dossier = {}, events = [], snapshot = {}, options = {}) {
  const patterns = analyzePatterns(events, snapshot);
  const calibration = calibrateScores(events, snapshot);
  const velocity = analyzeFunnelVelocity(events, snapshot, options);
  const salaryGap = analyzeSalaryGap(dossier, snapshot, events, options);
  const upskillGaps = analyzeUpskillGaps(dossier, snapshot, events);

  const advisories = [];
  if (patterns.insufficientData) {
    advisories.push(`Sample size is small (n=${patterns.totalTracked} < ${MIN_COHORT_N}); treat conversion trends cautiously.`);
  }
  if (velocity.silenceLatency.over14Days > 0) {
    advisories.push(`${velocity.silenceLatency.over14Days} pending application(s) have waited >= 14 days without a recorded reply.`);
  }
  if (upskillGaps.gaps.length > 0) {
    advisories.push(`Top recurring JD gap: "${upskillGaps.gaps[0].skill}". Consider a focused portfolio project.`);
  }

  return {
    generatedAt: new Date().toISOString(),
    minCohortN: MIN_COHORT_N,
    totals: {
      jobs: Object.keys((snapshot && snapshot.jobs) || {}).length,
      trackedApplications: patterns.totalTracked,
      eventsAnalyzed: Array.isArray(events) ? events.length : 0
    },
    patterns,
    calibration,
    velocity,
    salaryGap,
    upskillGaps,
    advisories
  };
}

/**
 * Rejection latency analytics by ATS/channel/company cohort (v0.7.0 F4).
 * Strictly enforces n >= MIN_COHORT_N abstention per cohort.
 */
function analyzeRejectionLatency(events = [], snapshot = {}) {
  const apps = Object.values((snapshot && snapshot.applications) || {});
  const jobs = (snapshot && snapshot.jobs) || {};
  const samples = [];
  for (const app of apps) {
    if (!app || !app.submittedAt) continue;
    const rejAt = app.rejectedAt || (Array.isArray(app.outcomes) ? (app.outcomes.find(o => o && o.stage === 'rejected') || {}).at : null);
    if (!rejAt) continue;
    const subMs = Date.parse(app.submittedAt);
    const rejMs = Date.parse(rejAt);
    if (!Number.isFinite(subMs) || !Number.isFinite(rejMs) || rejMs < subMs) continue;
    const job = jobs[app.jobId] || {};
    samples.push({
      jobId: app.jobId,
      company: job.company || 'Unknown',
      channel: job.channel || job.source || 'unknown',
      days: Number(((rejMs - subMs) / 86400000).toFixed(1))
    });
  }
  const summarize = (arr) => {
    const sorted = arr.map(x => x.days).sort((a, b) => a - b);
    const count = sorted.length;
    if (count < MIN_COHORT_N) {
      return { count, insufficientData: true, medianDays: null, avgDays: null, minDays: null, maxDays: null };
    }
    const mid = Math.floor(count / 2);
    const medianDays = count % 2 === 1 ? sorted[mid] : Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(1));
    const avgDays = Number((sorted.reduce((a, b) => a + b, 0) / count).toFixed(1));
    return { count, insufficientData: false, medianDays, avgDays, minDays: sorted[0], maxDays: sorted[count - 1] };
  };
  const byChannel = {};
  for (const s of samples) {
    if (!byChannel[s.channel]) byChannel[s.channel] = [];
    byChannel[s.channel].push(s);
  }
  const channels = Object.entries(byChannel).map(([channel, list]) => ({ channel, ...summarize(list) }));
  return {
    minCohortN: MIN_COHORT_N,
    overall: summarize(samples),
    byChannel: channels.sort((a, b) => b.count - a.count),
    advisoryOnly: true,
    note: samples.length < MIN_COHORT_N
      ? `Insufficient rejection samples (n=${samples.length} < ${MIN_COHORT_N}); abstaining from latency conclusions.`
      : 'Latency reflects submitted-to-rejection intervals from local ledger timestamps only.'
  };
}

/**
 * Discard & exclusion reason analytics (v0.7.0 F4).
 * Zero Age Penalty: never categorizes open roles as age-discarded.
 */
function analyzeDiscards(events = [], snapshot = {}) {
  const jobs = Object.values((snapshot && snapshot.jobs) || {});
  const reasonCounts = new Map();
  let excludedCount = 0;
  let parkedCount = 0;
  let closedCount = 0;
  const bump = (reason) => {
    const key = String(reason || 'unspecified').trim().toLowerCase() || 'unspecified';
    reasonCounts.set(key, (reasonCounts.get(key) || 0) + 1);
  };
  for (const j of jobs) {
    if (!j || typeof j !== 'object') continue;
    if (j.status === 'excluded') { excludedCount++; bump(j.excludedReason || 'not_interested'); }
    else if (j.status === 'parked') { parkedCount++; bump(j.parkReason || 'parked'); }
    else if (j.status === 'closed') { closedCount++; bump(j.closedReason || 'objective_closure'); }
  }
  const total = excludedCount + parkedCount + closedCount;
  const reasons = [...reasonCounts.entries()]
    .map(([reason, count]) => ({ reason, count, sharePct: total > 0 ? Number(((count / total) * 100).toFixed(1)) : 0 }))
    .sort((a, b) => b.count - a.count);
  return {
    minCohortN: MIN_COHORT_N,
    insufficientData: total < MIN_COHORT_N,
    totals: { excluded: excludedCount, parked: parkedCount, closed: closedCount, total },
    reasons,
    advisoryOnly: true
  };
}

/**
 * Zero-token executive weekly digest from local ledger & snapshot (v0.7.0 F4).
 */
function generateWeeklyDigest(dossier = {}, events = [], snapshot = {}, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const windowDays = typeof options.windowDays === 'number' && options.windowDays > 0 ? options.windowDays : 7;
  const cutoffMs = nowMs - windowDays * 86400000;
  const recent = (Array.isArray(events) ? events : []).filter(e => {
    const ts = Date.parse(e && e.timestamp);
    return Number.isFinite(ts) && ts >= cutoffMs && ts <= nowMs;
  });
  const countEvent = (...names) => {
    const set = new Set(names);
    return recent.filter(e => set.has(String(e.event || e.type || '').toUpperCase())).length;
  };
  const { scanClosingSoonAlerts } = require('./alerts');
  const deadlines = scanClosingSoonAlerts(snapshot, 7 * 24, nowMs);
  const latency = analyzeRejectionLatency(events, snapshot);
  const discards = analyzeDiscards(events, snapshot);
  const summary = {
    windowDays,
    periodEnd: new Date(nowMs).toISOString(),
    discovered: countEvent('JOB_DISCOVERED'),
    shortlisted: countEvent('JOB_SELECTED'),
    draftsGenerated: countEvent('DRAFT_GENERATED'),
    claimsVerified: countEvent('CLAIMS_VERIFIED'),
    submitted: countEvent('APPLICATION_SUBMITTED', 'JOB_SUBMITTED'),
    replies: countEvent('RECRUITER_REPLIED'),
    interviews: countEvent('INTERVIEW_SCHEDULED'),
    offers: countEvent('OFFER_RECEIVED'),
    rejections: countEvent('APPLICATION_REJECTED'),
    upcomingDeadlinesCount: deadlines.length
  };
  const lines = [
    `# Weekly JobHunt Crew Digest (${windowDays}d)`,
    '',
    `- Discovered: **${summary.discovered}** | Shortlisted: **${summary.shortlisted}** | Drafted: **${summary.draftsGenerated}** | Submitted: **${summary.submitted}**`,
    `- Replies: **${summary.replies}** | Interviews: **${summary.interviews}** | Offers: **${summary.offers}** | Rejections: **${summary.rejections}**`,
    `- Upcoming Explicit Deadlines (7d): **${summary.upcomingDeadlinesCount}**`,
    latency.overall.insufficientData
      ? `- Rejection Latency: *insufficient data (n=${latency.overall.count} < ${MIN_COHORT_N})*`
      : `- Rejection Latency: median **${latency.overall.medianDays}d** (avg ${latency.overall.avgDays}d, n=${latency.overall.count})`,
    discards.insufficientData
      ? `- Discards/Exclusions: n=${discards.totals.total} (*below cohort threshold ${MIN_COHORT_N}*)`
      : `- Discards/Exclusions: **${discards.totals.total}** (${discards.reasons.slice(0, 3).map(r => `${r.reason}: ${r.count}`).join(', ')})`
  ];
  return {
    generatedAt: new Date(nowMs).toISOString(),
    summary,
    deadlines,
    latency,
    discards,
    markdown: lines.join('\n')
  };
}

module.exports = {
  MIN_COHORT_N,
  analyzePatterns,
  calibrateScores,
  analyzeFunnelVelocity,
  analyzeSalaryGap,
  analyzeUpskillGaps,
  analyzeRejectionLatency,
  analyzeDiscards,
  generateWeeklyDigest,
  generateCareerInsights
};
