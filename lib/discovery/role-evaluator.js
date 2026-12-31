'use strict';

/**
 * JobHunt Crew — Deterministic Sections A–H Role Evaluator
 *
 * Clean-room, zero-dependency structured evaluation engine producing:
 *   A. Role Summary & Archetype
 *   B. Requirement-to-Evidence Match Matrix (with weight provenance & CONFIRM quarantine)
 *   C. Company-Tier Seniority Strategy
 *   D. Compensation & FX Alignment
 *   E. Honest Tailoring Angles (verified [C-xx] claims only)
 *   F. Matched Verified STAR+R Stories
 *   G. Posting Legitimacy (liveness, repost observation, work-auth, untrusted warnings)
 *   H. Go/No-Go Recommendation & Next Action
 * plus `judge`, the shared answer (apply / maybe / skip) from lib/discovery/job-judge.js.
 * The assistant reads the posting itself and has the last word (skills/judge-job/SKILL.md).
 *
 * Invariants:
 * - Zero Age Penalty: never deducts points or closes due to posting age.
 * - CONFIRM Quarantine: claims not strictly status === 'VERIFIED' are NEVER used as evidence.
 * - Human-Only Submit: next action always reminds human approval precedes submission.
 *
 * @module lib/discovery/role-evaluator
 */

const {
  JobScorer,
  resolveCompanyTier,
  calibratedJobLevel,
  evaluateSalaryAlignment,
  seniorityLevel
} = require('./job-scorer');
const { judgeJob, readPerson, readLines, kindOfWork } = require('./job-judge');
const {
  detectRepostSignals,
  extractWorkAuthSignals
} = require('./posting-signals');
const {
  detectPromptInjection,
  sanitizeUntrustedText
} = require('../guardrails/untrusted-content');
const { resolveSkillQuarantine, hasConfirmMarker, claimHasConfirmMarker } = require('../honest-cv/dossier');

const STOPWORDS = new Set([
  'with', 'that', 'this', 'from', 'have', 'will', 'your', 'about', 'into', 'over', 'more', 'than',
  'such', 'their', 'they', 'them', 'been', 'being', 'were', 'when', 'where', 'what', 'which', 'while',
  'years', 'year', 'experience', 'strong', 'proven', 'ability', 'work', 'working', 'team', 'teams',
  'role', 'using', 'across', 'including', 'knowledge', 'skills', 'skill', 'must', 'required', 'preferred',
  'plus', 'good', 'great', 'high', 'excellent', 'solid', 'deep', 'hands'
]);

/** The kind of work named by the title, in any field, or null: no label is better than a wrong one. */
function inferArchetype(title) {
  return kindOfWork(title);
}

function formatSeniorityBand(level) {
  if (level >= 4) return 'executive_director';
  if (level >= 3) return 'staff_principal_lead';
  if (level >= 2) return 'senior';
  if (level >= 1) return 'mid';
  return 'entry_junior';
}

/** Every line of the posting that asks for something, with how firmly it asks. */
function extractRequirements(jdText) {
  return readLines(sanitizeUntrustedText(String(jdText || '')))
    .filter(line => !line.heading && !line.noise && (line.hard || line.soft || line.bullet))
    .map(line => ({
      text: line.text,
      weightProvenance: line.must ? 'explicit_mandatory' : line.hard ? 'section_priority' : 'inferred_optional'
    }));
}

const SHORT_TECH_TOKENS = new Set(['go', 'ai', 'ml', 'qa', 'ui', 'ux', 'c#', 'c++', '.net', 'r']);

function tokenizeKeywords(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}+#.]+/u)
    .map(w => w.replace(/\.+$/g, ''))
    .filter(w => (w.length >= 3 || SHORT_TECH_TOKENS.has(w)) && !STOPWORDS.has(w));
}

function getVerifiedClaims(dossier) {
  const claims = dossier && Array.isArray(dossier.claims) ? dossier.claims : [];
  return claims.filter(c => {
    if (!c || typeof c !== 'object' || !c.id) return false;
    if (c.pendingConfirmation === true) return false;
    if (String(c.status || '').trim().toUpperCase() !== 'VERIFIED') return false;
    const vis = String(c.visibility || 'public').trim().toLowerCase();
    if (vis !== 'public') return false;
    return !claimHasConfirmMarker(c);
  });
}

function getQuarantinedClaims(dossier) {
  const claims = dossier && Array.isArray(dossier.claims) ? dossier.claims : [];
  return claims.filter(c => {
    if (!c || typeof c !== 'object') return false;
    if (c.pendingConfirmation === true) return true;
    if (String(c.status || '').trim().toUpperCase() !== 'VERIFIED') return true;
    return claimHasConfirmMarker(c);
  });
}

function hasWordBoundaryMatch(haystack, token) {
  const esc = String(token || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!esc) return false;
  return new RegExp(`(?:^|[^a-z0-9\\u0600-\\u06FF+#.])${esc}(?:\\.(?=$|[^a-z0-9\\u0600-\\u06FF+#])|$|[^a-z0-9\\u0600-\\u06FF+#.])`, 'i').test(haystack);
}

function matchRequirementToClaims(reqText, verifiedClaims) {
  const reqTokens = [...new Set(tokenizeKeywords(reqText))];
  if (reqTokens.length === 0) {
    return { status: 'unknown', matchedClaimIds: [], evidenceSummary: 'Insufficient requirement terms to match.' };
  }

  const hits = [];
  for (const claim of verifiedClaims) {
    const claimHay = [
      claim.text || '',
      claim.statement || '',
      claim.summary || '',
      Array.isArray(claim.tools) ? claim.tools.filter(t => !hasConfirmMarker(t)).join(' ') : '',
      Array.isArray(claim.tags) ? claim.tags.join(' ') : '',
      Array.isArray(claim.keywords) ? claim.keywords.join(' ') : ''
    ].join(' ').toLowerCase();

    let overlap = 0;
    for (const tok of reqTokens) {
      if (hasWordBoundaryMatch(claimHay, tok)) overlap++;
    }
    if (overlap > 0) {
      hits.push({ id: claim.id, overlap, text: String(claim.text || claim.statement || '').slice(0, 140) });
    }
  }

  hits.sort((a, b) => b.overlap - a.overlap);
  const top = hits.slice(0, 3);
  if (top.length > 0 && (top[0].overlap >= 2 || (reqTokens.length <= 2 && top[0].overlap >= 1))) {
    return {
      status: 'matched',
      matchedClaimIds: top.map(h => h.id),
      evidenceSummary: top.map(h => `[${h.id}]`).join(', ')
    };
  }
  if (top.length > 0) {
    return {
      status: 'partial',
      matchedClaimIds: top.map(h => h.id),
      evidenceSummary: `Partial overlap with ${top.map(h => `[${h.id}]`).join(', ')}`
    };
  }
  return {
    status: 'gap',
    matchedClaimIds: [],
    evidenceSummary: 'No verified claim directly matches this requirement.'
  };
}

function matchVerifiedStories(dossier, requirements, jdText, verifiedClaimIdsSet) {
  const combined = [];
  if (dossier && Array.isArray(dossier.stories)) combined.push(...dossier.stories);
  if (dossier && Array.isArray(dossier.storyBank)) combined.push(...dossier.storyBank);
  const jdTokens = new Set(tokenizeKeywords(`${requirements.map(r => r.text).join(' ')} ${jdText}`));

  const matched = [];
  const seenKeys = new Set();
  for (const story of combined) {
    if (!story || typeof story !== 'object') continue;
    // Strict quarantine: require confirmed/verified status AND verified claim binding
    if (story.pendingConfirmation === true || story.confirmed === false) continue;
    if (story.status !== undefined) {
      const st = String(story.status === null ? '' : story.status).trim().toUpperCase();
      if (st !== 'VERIFIED' && st !== 'CONFIRMED') continue;
    }
    const textBlob = `${story.title || ''} ${story.situation || ''} ${story.task || ''} ${story.action || ''} ${story.result || ''} ${story.reflection || ''}`;
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(textBlob)) continue;
    const claimId = story.claimId || story.verifiedClaimId || null;
    if (!claimId || !verifiedClaimIdsSet.has(String(claimId))) continue;

    const dedupKey = `${story.id || ''}|${claimId}|${story.title || ''}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const hay = `${textBlob} ${(story.tags || []).join(' ')}`;
    const tokens = [...new Set(tokenizeKeywords(hay))];
    const overlap = tokens.filter(t => jdTokens.has(t)).length;
    if (overlap > 0 || matched.length < 3) {
      matched.push({
        id: story.id || null,
        title: story.title || 'Verified STAR+R Story',
        claimId,
        relevanceOverlap: overlap
      });
    }
  }

  matched.sort((a, b) => b.relevanceOverlap - a.relevanceOverlap);
  return matched.slice(0, 5);
}

/**
 * Produces a deterministic Sections A–H role evaluation report.
 *
 * @param {Object} input
 * @param {Object} input.job - { title, company, url, location, jdText|description, compensation, postedAgeDays, isOpen }
 * @param {Object} [input.dossier={}] - Candidate dossier (only status === 'VERIFIED' claims are cited)
 * @param {Object} [input.preferences={}] - Candidate scoring preferences (respects automationPolicy age: 'off')
 * @param {Array<string>} [input.skills=[]] - Optional candidate skills list
 * @param {Array<Object>} [input.historyEvents=[]] - Optional ledger events for repost observation
 * @param {Object} [input.liveness=null] - Optional pre-computed verifyPostingLiveness result
 * @param {Object|string|boolean} [input.candidateWorkAuth=null] - Optional work-auth status
 * @returns {Object} Structured A–H report
 */
function evaluateRole(input = {}) {
  const job = input.job && typeof input.job === 'object' ? input.job : {};
  const dossier = input.dossier && typeof input.dossier === 'object' ? input.dossier : {};
  const preferences = (input.preferences && typeof input.preferences === 'object')
    ? input.preferences
    : ((dossier.preferences && typeof dossier.preferences === 'object') ? dossier.preferences : {});
  const historyEvents = Array.isArray(input.historyEvents) ? input.historyEvents : [];
  const rawJd = String(job.jdText || job.description || '');
  const sanitizedJd = sanitizeUntrustedText(rawJd);

  const verifiedClaims = getVerifiedClaims(dossier);
  const quarantinedClaims = getQuarantinedClaims(dossier);
  const verifiedClaimIdsSet = new Set(verifiedClaims.map(c => c.id));

  const sq = resolveSkillQuarantine(dossier);
  const rawDossierSkills = sq.allBlocked
    ? []
    : (Array.isArray(dossier.skills)
        ? dossier.skills
        : (dossier.skills && typeof dossier.skills === 'object' ? Object.values(dossier.skills).flat() : []));
  const verifiedDossierSkills = rawDossierSkills
    .filter(s => sq.isSkillItemAllowed(s))
    .map(s => sq.getSkillName(s))
    .filter(Boolean);

  const skills = Array.isArray(input.skills) && input.skills.length > 0
    ? input.skills
    : verifiedDossierSkills;

  const statedWorkAuth = input.candidateWorkAuth ||
    (dossier.candidate && (dossier.candidate.workAuthorization || dossier.candidate.workAuth)) ||
    preferences.candidateStatus ||
    null;
  const person = readPerson({ dossier: { ...dossier, skills: [] }, preferences, skills, workAuth: statedWorkAuth });
  const candidateWorkAuth = statedWorkAuth || (person.nationality === 'SA' ? 'Saudi National' : null);
  const effectivePrefs = candidateWorkAuth && !preferences.candidateStatus
    ? { ...preferences, candidateStatus: candidateWorkAuth }
    : preferences;
  const scoreResult = JobScorer.scoreVacancy(
    { ...job, description: sanitizedJd },
    effectivePrefs,
    skills
  );

  const judge = judgeJob({ ...job, description: sanitizedJd }, person);
  if (scoreResult.knockout && judge.verdict !== 'skip') {
    // Rules the posting does not spell out: an excluded employer, a job reserved by law, a scam pattern.
    const type = { EXCLUDED_COMPANY: 'refusal', EXCLUDED_INDUSTRY: 'refusal', SAUDIZATION_RESTRICTED: 'nationality' }[scoreResult.knockout] || 'right_to_work';
    judge.blockers.push({ type, quote: String((type === 'refusal' ? job.company : job.title) || ''), why: scoreResult.rationale || scoreResult.knockout });
    Object.assign(judge, { verdict: 'skip', score: Math.min(judge.score, 1.5), confidence: 'high' });
  }

  // Section A: Role Summary & Archetype
  const companyTier = resolveCompanyTier(job, preferences);
  const rawLevel = seniorityLevel(job.title || '') ?? 1;
  const calibratedLevel = calibratedJobLevel(job.title || '', companyTier);
  const sectionA = {
    company: job.company || 'Unknown',
    title: job.title || 'Unknown',
    location: job.location || 'Unknown',
    url: job.canonicalUrl || job.url || '',
    archetype: inferArchetype(job.title),
    seniorityBand: formatSeniorityBand(calibratedLevel),
    rawSeniorityLevel: rawLevel,
    calibratedSeniorityLevel: calibratedLevel,
    fitScore: judge.score,
    verdict: judge.verdict
  };

  // Section B: Requirement-to-Evidence Match Matrix
  const extractedReqs = extractRequirements(sanitizedJd);
  const sectionB = extractedReqs.map((req, idx) => {
    const match = matchRequirementToClaims(req.text, verifiedClaims);
    return {
      index: idx + 1,
      requirement: req.text,
      weightProvenance: req.weightProvenance,
      status: match.status,
      matchedClaimIds: match.matchedClaimIds,
      evidenceSummary: match.evidenceSummary
    };
  });

  // Section C: Company-Tier Seniority Strategy
  const tierStrategies = {
    mega: 'Mega-scale employer: emphasize cross-org leverage, reliability at scale, and leadership scope. Expect down-leveling calibration vs smaller firms.',
    enterprise: 'Enterprise employer: highlight stakeholder alignment, governance, measurable ROI, and production stability.',
    mid: 'Mid-market employer: balance end-to-end execution with pragmatic architecture and rapid delivery.',
    startup: 'Startup employer: foreground ownership, shipping velocity, ambiguity tolerance, and direct business impact.',
    unknown: 'Company tier unknown: tailor balanced depth across technical execution and measurable outcomes.'
  };
  const sectionC = {
    companyTier,
    strategy: tierStrategies[companyTier] || tierStrategies.unknown,
    rawSeniorityLevel: rawLevel,
    calibratedSeniorityLevel: calibratedLevel
  };

  // Section D: Compensation & FX Alignment
  const sectionD = evaluateSalaryAlignment(job, preferences);

  // Section E: Honest Tailoring Angles (verified [C-xx] claims ONLY)
  const citedAngleIds = new Set();
  const sectionE = [];
  for (const row of sectionB) {
    if (row.status !== 'matched' && row.status !== 'partial') continue;
    for (const cid of row.matchedClaimIds) {
      if (citedAngleIds.has(cid)) continue;
      const claim = verifiedClaims.find(c => c.id === cid);
      if (!claim) continue;
      citedAngleIds.add(cid);
      sectionE.push({
        claimId: claim.id,
        angle: String(claim.text || claim.statement || claim.summary || '').slice(0, 200),
        requirementLink: row.requirement.slice(0, 120)
      });
      if (sectionE.length >= 6) break;
    }
    if (sectionE.length >= 6) break;
  }

  // Section F: Matched Verified STAR+R Stories
  const sectionF = matchVerifiedStories(dossier, extractedReqs, sanitizedJd, verifiedClaimIdsSet);

  // Section G: Posting Legitimacy (never penalizes posting age!)
  const untrustedScan = detectPromptInjection(rawJd);
  const repost = detectRepostSignals(job, historyEvents);
  const workAuth = extractWorkAuthSignals(rawJd, candidateWorkAuth);
  const liveness = input.liveness && typeof input.liveness === 'object'
    ? input.liveness
    : { status: 'unknown', live: null, reason: 'not_checked', evidence: 'Live HTTP check not executed in offline evaluation.' };

  const sectionG = {
    liveness,
    repostObservation: repost,
    workAuth,
    untrustedWarnings: untrustedScan.findings.map(f => ({
      id: f.id,
      category: f.category,
      severity: f.severity,
      matchLength: typeof f.match === 'string' ? f.match.length : 0
    })),
    untrustedRiskLevel: untrustedScan.riskLevel,
    agePolicy: (scoreResult.automationPolicy && scoreResult.automationPolicy.policySnapshot && scoreResult.automationPolicy.policySnapshot.age) || 'off',
    agePenaltyApplied: false
  };

  // A restriction phrase the judge could not settle still needs an answer before applying.
  if (workAuth.blocker === true && judge.verdict === 'apply') {
    judge.gaps.push(`Check: "${workAuth.matchedPhrases[0]}". ${workAuth.recommendation}`);
    Object.assign(judge, { verdict: 'maybe', score: Math.min(judge.score, 3.4), confidence: 'medium', needsReading: true });
  }

  // Section H: Go/No-Go Recommendation & Next Action
  let recommendation;
  let rationale;
  let nextAction;
  if (liveness.status === 'closed') {
    recommendation = 'NO_GO';
    rationale = `Posting appears closed based on objective evidence: ${liveness.evidence || liveness.reason}.`;
    nextAction = 'Skip tailoring and optionally record closure with objective evidence (never posting age).';
  } else if (judge.verdict === 'skip') {
    recommendation = 'NO_GO';
    rationale = judge.blockers.length
      ? judge.blockers.map(b => `${b.why} ("${b.quote}")`).join(' ')
      : judge.gaps.slice(0, 3).join(' ');
    nextAction = 'Read the quoted words in the posting. If they are right, leave this one; if the user knows better, their word counts.';
  } else if (!sanitizedJd) {
    recommendation = 'NEED_JD';
    rationale = 'The full job description is missing, so the requirements could not be checked.';
    nextAction = 'Open the posting and read it before deciding.';
  } else if (judge.verdict === 'apply') {
    recommendation = 'GO';
    rationale = judge.fits.slice(0, 3).join(' ');
    nextAction = 'Read the posting once more, then prepare the CV and letter. The user submits.';
  } else {
    recommendation = 'CONSIDER';
    rationale = judge.gaps.slice(0, 3).join(' ');
    nextAction = 'Settle the open points with the user, then decide. The user submits.';
  }

  const sectionH = {
    recommendation,
    rationale,
    nextAction,
    requiresHumanSubmit: true,
    quarantinedClaimsExcluded: quarantinedClaims.length,
    jdPresent: Boolean(sanitizedJd)
  };

  return {
    schema: 'jobhunt-crew-role-evaluation-v1',
    evaluatedAt: new Date().toISOString(),
    judge,
    sections: {
      A: sectionA,
      B: sectionB,
      C: sectionC,
      D: sectionD,
      E: sectionE,
      F: sectionF,
      G: sectionG,
      H: sectionH
    },
    score: scoreResult
  };
}

/**
 * Formats an A–H evaluation report as clean Markdown.
 */
function formatEvaluationMarkdown(report) {
  const s = report.sections;
  const j = report.judge;
  const bullets = (title, items) => (items.length ? ['', `**${title}**`, ...items.map(i => `- ${i}`)] : []);
  const lines = [
    `# Role Evaluation (Sections A–H): ${s.A.title} — ${s.A.company}`,
    '',
    `**Answer: ${j.verdict}** (${j.score}/5, confidence ${j.confidence}${j.needsReading ? ', read the posting before deciding' : ''})`,
    ...bullets('Blockers', j.blockers.map(b => `${b.why} "${b.quote}"`)),
    ...bullets('What fits', j.fits),
    ...bullets('Gaps and open points', j.gaps),
    '',
    '## A. Role Summary & Archetype',
    `- **Company:** ${s.A.company}`,
    `- **Title:** ${s.A.title}`,
    `- **Location:** ${s.A.location}`,
    `- **URL:** ${s.A.url || 'N/A'}`,
    `- **Archetype:** ${s.A.archetype || 'none'}`,
    `- **Seniority Band:** ${s.A.seniorityBand}`,
    `- **Fit Score:** ${s.A.fitScore}/5.0 (${s.A.verdict})`,
    '',
    '## B. Requirement-to-Evidence Match Matrix',
    '| # | Requirement | Weight Provenance | Status | Evidence |',
    '| --- | --- | --- | --- | --- |'
  ];

  if (s.B.length === 0) {
    lines.push('| - | No structured requirements extracted (JD missing or prose-only) | - | unknown | - |');
  } else {
    for (const row of s.B) {
      lines.push(`| ${row.index} | ${row.requirement.replace(/\|/g, '/')} | ${row.weightProvenance} | ${row.status} | ${row.evidenceSummary} |`);
    }
  }

  lines.push(
    '',
    '## C. Company-Tier Seniority Strategy',
    `- **Tier:** ${s.C.companyTier}`,
    `- **Strategy:** ${s.C.strategy}`,
    '',
    '## D. Compensation & FX Alignment',
    `- **Status:** ${s.D.status}`,
    `- **Comparable Range:** ${s.D.comparableMin !== null ? `${s.D.comparableMin}–${s.D.comparableMax} ${s.D.targetCurrency}` : 'unknown'}`,
    '',
    '## E. Honest Tailoring Angles (Verified Claims Only)'
  );

  if (s.E.length === 0) {
    lines.push('- No verified `[C-xx]` claim angles matched yet.');
  } else {
    for (const item of s.E) {
      lines.push(`- **[${item.claimId}]**: ${item.angle}`);
    }
  }

  lines.push('', '## F. Matched Verified STAR+R Stories');
  if (s.F.length === 0) {
    lines.push('- No verified STAR+R stories matched.');
  } else {
    for (const st of s.F) {
      lines.push(`- **${st.title}**${st.claimId ? ` ([${st.claimId}])` : ''}`);
    }
  }

  lines.push(
    '',
    '## G. Posting Legitimacy',
    `- **Liveness:** ${s.G.liveness.status}`,
    `- **Repost Observation:** ${s.G.repostObservation.observation}`,
    `- **Work Auth:** ${s.G.workAuth.status} — ${s.G.workAuth.recommendation}`,
    `- **Untrusted Content Risk:** ${s.G.untrustedRiskLevel} (${s.G.untrustedWarnings.length} finding(s))`,
    `- **Age Policy:** ${s.G.agePolicy} (age penalty applied: false)`,
    '',
    '## H. Go/No-Go Recommendation & Next Action',
    `- **Recommendation:** ${s.H.recommendation}`,
    `- **Rationale:** ${s.H.rationale}`,
    `- **Next Action:** ${s.H.nextAction}`,
    `- **Quarantined Claims Excluded:** ${s.H.quarantinedClaimsExcluded}`,
    `- **Human Submit Required:** true`,
    ''
  );

  return lines.join('\n');
}

module.exports = {
  evaluateRole,
  formatEvaluationMarkdown,
  inferArchetype,
  extractRequirements
};
