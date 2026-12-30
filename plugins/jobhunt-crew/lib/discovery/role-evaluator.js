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
const {
  detectRepostSignals,
  extractWorkAuthSignals
} = require('./posting-signals');
const {
  detectPromptInjection,
  sanitizeUntrustedText
} = require('../guardrails/untrusted-content');

const ARCHETYPE_RULES = Object.freeze([
  ['engineering_leadership', /\b(?:vp|vice\s+president|cto|director\s+of\s+engineering|head\s+of\s+engineering|engineering\s+manager)\b/i],
  ['staff_principal_architecture', /\b(?:principal|staff|architect|distinguished|fellow)\b/i],
  ['ai_ml_data', /\b(?:machine\s+learning|ml\s+engineer|ai\s+engineer|data\s+scientist|data\s+engineer|llm|genai)\b/i],
  ['platform_sre_cloud', /\b(?:platform|sre|reliability|devops|infrastructure|cloud|kubernetes)\b/i],
  ['product_management', /\b(?:product\s+manager|product\s+lead|head\s+of\s+product|pm\b)\b/i],
  ['security', /\b(?:security|appsec|devsecops|infosec|cybersecurity|soc\b)\b/i],
  ['software_engineering', /\b(?:software\s+engineer|backend|frontend|full[-\s]?stack|developer)\b/i],
  ['operations_strategy', /\b(?:operations|strategy|program\s+manager|project\s+manager|customer\s+experience)\b/i]
]);

const MANDATORY_LINE_RE = /\b(?:must\s+have|required|mandatory|minimum\s+qualifications?|essential|you\s+must|non[-\s]?negotiable)\b/i;
const OPTIONAL_LINE_RE = /\b(?:nice\s+to\s+have|preferred|bonus|plus|desirable|optional|ideally|a\s+plus)\b/i;

const STOPWORDS = new Set([
  'with', 'that', 'this', 'from', 'have', 'will', 'your', 'about', 'into', 'over', 'more', 'than',
  'such', 'their', 'they', 'them', 'been', 'being', 'were', 'when', 'where', 'what', 'which', 'while',
  'years', 'year', 'experience', 'strong', 'proven', 'ability', 'work', 'working', 'team', 'teams',
  'role', 'using', 'across', 'including', 'knowledge', 'skills', 'skill', 'must', 'required', 'preferred',
  'plus', 'good', 'great', 'high', 'excellent', 'solid', 'deep', 'hands'
]);

function inferArchetype(title, jdText = '') {
  const hay = `${title || ''}`;
  for (const [archetype, re] of ARCHETYPE_RULES) {
    if (re.test(hay)) return archetype;
  }
  const body = String(jdText || '').slice(0, 1000);
  for (const [archetype, re] of ARCHETYPE_RULES) {
    if (re.test(body)) return archetype;
  }
  return 'general';
}

function formatSeniorityBand(level) {
  if (level >= 4) return 'executive_director';
  if (level >= 3) return 'staff_principal_lead';
  if (level >= 2) return 'senior';
  if (level >= 1) return 'mid';
  return 'entry_junior';
}

function extractRequirements(jdText) {
  const clean = sanitizeUntrustedText(String(jdText || ''));
  if (!clean) return [];

  const lines = clean.split(/\r?\n/);
  const reqs = [];
  let sectionProvenance = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Detect standalone section headings (NOT inline "Required: Must have Kubernetes...")
    if (/^#{0,4}\s*(?:required|requirements|must[-\s]have|minimum qualifications|essential)\s*:?\s*$/i.test(line) && line.length < 80) {
      sectionProvenance = 'section_priority';
      continue;
    }
    if (/^#{0,4}\s*(?:preferred|nice[-\s]to[-\s]have|bonus|desired|optional)\s*:?\s*$/i.test(line) && line.length < 80) {
      sectionProvenance = 'inferred_optional';
      continue;
    }

    // Skip standalone Markdown headings (e.g. "### Backend") so they never count as or displace requirements
    if (/^#{1,6}\s+/.test(line)) continue;

    const isBullet = /^[-*•▪●]\s+/.test(line) || /^\d+[.)]\s+/.test(line);
    const text = line.replace(/^[-*•▪●]\s+/, '').replace(/^\d+[.)]\s+/, '').trim();
    const hasAlnum = /[\p{L}\p{N}]/u.test(text);
    const isBareSubheading = /:$/.test(text) && !MANDATORY_LINE_RE.test(text);
    if (text.length > 260 || !hasAlnum || isBareSubheading) continue;
    if (text.length < 8 && !(sectionProvenance || isBullet)) continue;

    if (!isBullet && !sectionProvenance && !MANDATORY_LINE_RE.test(text) && !OPTIONAL_LINE_RE.test(text)) {
      continue;
    }

    let weightProvenance = sectionProvenance || 'inferred_optional';
    if (MANDATORY_LINE_RE.test(text)) weightProvenance = 'explicit_mandatory';
    else if (OPTIONAL_LINE_RE.test(text)) weightProvenance = 'inferred_optional';

    reqs.push({ text, weightProvenance });
    if (reqs.length >= 25) break;
  }

  return reqs;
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
    const text = String(c.text || c.statement || c.summary || '');
    if (/\[CONFIRM\]/i.test(text)) return false;
    return true;
  });
}

function getQuarantinedClaims(dossier) {
  const claims = dossier && Array.isArray(dossier.claims) ? dossier.claims : [];
  return claims.filter(c => {
    if (!c || typeof c !== 'object') return false;
    if (c.pendingConfirmation === true) return true;
    if (String(c.status || '').trim().toUpperCase() !== 'VERIFIED') return true;
    const text = String(c.text || c.statement || c.summary || '');
    return /\[CONFIRM\]/i.test(text);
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
      Array.isArray(claim.tools) ? claim.tools.join(' ') : '',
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
    const st = String(story.status || '').trim().toUpperCase();
    if (st && st !== 'VERIFIED' && st !== 'CONFIRMED') continue;
    const textBlob = `${story.title || ''} ${story.situation || ''} ${story.task || ''} ${story.action || ''} ${story.result || ''} ${story.reflection || ''}`;
    if (/\[CONFIRM\]/i.test(textBlob)) continue;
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

  const skillsQuarantined = (
    dossier.skillsPendingConfirmation === true ||
    (dossier.skillsStatus !== undefined && String(dossier.skillsStatus).trim().toUpperCase() !== 'VERIFIED')
  );
  const rawDossierSkills = skillsQuarantined
    ? []
    : (Array.isArray(dossier.skills)
        ? dossier.skills
        : (dossier.skills && typeof dossier.skills === 'object' ? Object.values(dossier.skills).flat() : []));
  const verifiedDossierSkills = rawDossierSkills
    .filter(s => {
      if (!s) return false;
      if (typeof s === 'object') {
        if (s.pendingConfirmation === true) return false;
        if (s.status !== undefined && String(s.status).trim().toUpperCase() !== 'VERIFIED') return false;
        return Boolean(s.name) && !/\[CONFIRM\]/i.test(String(s.name));
      }
      return !/\[CONFIRM\]/i.test(String(s));
    })
    .map(s => (typeof s === 'object' ? String(s.name).trim() : String(s).trim()))
    .filter(Boolean);

  const skills = Array.isArray(input.skills) && input.skills.length > 0
    ? input.skills
    : verifiedDossierSkills;

  const candidateWorkAuth = input.candidateWorkAuth ||
    (dossier.candidate && (dossier.candidate.workAuthorization || dossier.candidate.workAuth)) ||
    preferences.candidateStatus ||
    null;
  const effectivePrefs = candidateWorkAuth && !preferences.candidateStatus
    ? { ...preferences, candidateStatus: candidateWorkAuth }
    : preferences;
  const scoreResult = JobScorer.scoreVacancy(
    { ...job, description: sanitizedJd },
    effectivePrefs,
    skills
  );

  // Section A: Role Summary & Archetype
  const companyTier = resolveCompanyTier(job, preferences);
  const rawLevel = seniorityLevel(job.title || '') ?? 1;
  const calibratedLevel = calibratedJobLevel(job.title || '', companyTier);
  const sectionA = {
    company: job.company || 'Unknown',
    title: job.title || 'Unknown',
    location: job.location || 'Unknown',
    url: job.canonicalUrl || job.url || '',
    archetype: inferArchetype(job.title, sanitizedJd),
    seniorityBand: formatSeniorityBand(calibratedLevel),
    rawSeniorityLevel: rawLevel,
    calibratedSeniorityLevel: calibratedLevel,
    fitScore: scoreResult.score,
    verdict: scoreResult.verdict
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

  // Section H: Go/No-Go Recommendation & Next Action
  const mandatoryGaps = sectionB.filter(r => r.weightProvenance === 'explicit_mandatory' && (r.status === 'gap' || r.status === 'unknown'));
  let recommendation = 'CONSIDER';
  let rationale = 'Score is marginal; review matched requirements and gaps before committing full tailoring effort.';
  let nextAction = 'Confirm missing mandatory evidence or fetch full JD before generating tailored documents. Human approval is required before any submission.';

  if (liveness.status === 'closed') {
    recommendation = 'NO_GO';
    rationale = `Posting appears closed based on objective evidence: ${liveness.evidence || liveness.reason}.`;
    nextAction = 'Skip tailoring and optionally record closure with objective evidence (never posting age).';
  } else if (workAuth.blocker === true) {
    recommendation = 'NO_GO';
    rationale = `Work-authorization blocker detected: ${workAuth.recommendation}`;
    nextAction = 'Verify whether the employer grants exceptions before investing tailoring effort.';
  } else if (scoreResult.knockout) {
    recommendation = 'NO_GO';
    rationale = scoreResult.rationale || `Hard knockout triggered: ${scoreResult.knockout}.`;
    nextAction = 'Skip unless you update your search exclusions.';
  } else if (!sanitizedJd) {
    recommendation = 'NEED_JD';
    rationale = 'Full job description text is missing; cannot verify requirements, sponsorship restrictions, or claim fit.';
    nextAction = 'Fetch or supply the full job description text before deciding whether to tailor.';
  } else if (scoreResult.score >= 3.5 && mandatoryGaps.length === 0) {
    recommendation = 'GO';
    rationale = `Strong fit score (${scoreResult.score}/5.0) with no unmatched explicit mandatory requirements.`;
    nextAction = 'Draft claim-verified CV/CL using Section E angles, run blind review, and hold for human submission.';
  } else if (scoreResult.score >= 3.5 && mandatoryGaps.length > 0) {
    recommendation = 'CONSIDER';
    rationale = `Strong fit score (${scoreResult.score}/5.0), but ${mandatoryGaps.length} explicit mandatory requirement(s) lack verified [C-xx] evidence.`;
    nextAction = 'Review mandatory gaps with the candidate ([CONFIRM] gate) before tailoring. Human approval required before submission.';
  } else if (scoreResult.score < 3.0) {
    recommendation = 'NO_GO';
    rationale = `Low preference fit score (${scoreResult.score}/5.0).`;
    nextAction = 'Park role and focus on higher-fit openings.';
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
  const lines = [
    `# Role Evaluation (Sections A–H): ${s.A.title} — ${s.A.company}`,
    '',
    '## A. Role Summary & Archetype',
    `- **Company:** ${s.A.company}`,
    `- **Title:** ${s.A.title}`,
    `- **Location:** ${s.A.location}`,
    `- **URL:** ${s.A.url || 'N/A'}`,
    `- **Archetype:** ${s.A.archetype}`,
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
