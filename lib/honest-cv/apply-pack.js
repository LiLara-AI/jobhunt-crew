'use strict';

/**
 * JobHunt Crew — Stage 7 Apply Pack & Attended Form Pre-Fill
 *
 * Generates self-contained application packages (applications/<Company>_<Role>/apply-pack.md)
 * with position overview, tailored artifact references, claim verification manifest,
 * blind review panel scores, screening answers respecting the candidate's Salary Disclosure Policy,
 * and Chrome DevTools MCP attended pre-fill plan with a non-negotiable submit safety gate.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

const fs = require('fs');
const path = require('path');
const { DocGenerator } = require('./doc-generator');

// Dossier each pre-fill plan was built from, so writeApplyPack can render the CV
// for callers that pass the plan but not the dossier (MCP server, CLI).
const PLAN_DOSSIERS = new WeakMap();

const bareId = id => String(id).replace(/^\[|\]$/g, '').trim();

const ALLOWED_PREFILL_TYPES = Object.freeze(new Set(['text', 'select']));

const BLOCKED_SELECTOR_PATTERNS = Object.freeze([
  /button\.apply-now/i,
  /#apply\b|\[class[^\]]*apply-now/i,
  /submit/i,
  /\bconfirm\b/i,
  /\bsave(?:_and_submit|-and-submit|Profile)?\b/i,
  /password|\bpwd\b/i,
  /type\s*=\s*["']?(?:password|hidden|file|submit|button|checkbox)/i,
  /\botp\b|\bnafath\b|\b2fa\b|\bmfa\b/i,
  /captcha|recaptcha|hcaptcha|turnstile/i,
  /\beeo\b|gender|ethnicity|race|veteran|disability/i,
  /\bssn\b|social[_-]?security/i,
  /consent|privacy|terms|agree/i,
  /honeypot|hp_field|website_url_trap|\bname\s*=\s*["']?website["']?/i
]);

function splitFullName(fullName) {
  const trimmed = String(fullName || '').replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!trimmed) return { firstName: '', lastName: '', fullName: '' };
  const idx = trimmed.indexOf(' ');
  if (idx === -1) return { firstName: trimmed, lastName: '', fullName: trimmed };
  return {
    firstName: trimmed.slice(0, idx),
    lastName: trimmed.slice(idx + 1).trim(),
    fullName: trimmed
  };
}

// Strict HTTPS host allowlist + exact per-ATS selectors (no loose *= substring wildcards).
const PREFILL_RECIPES = Object.freeze({
  greenhouse: Object.freeze({
    id: 'greenhouse',
    hostPattern: /^(?:boards|job-boards)\.greenhouse\.io$/i,
    selectors: Object.freeze({
      firstName: 'input#first_name',
      lastName: 'input#last_name',
      email: 'input#email',
      phone: 'input#phone',
      workAuthorization: 'select#job_application_answers_attributes_0_boolean_value',
      noticePeriod: 'input[name="job_application[answers_attributes][notice_period]"]',
      salary: 'input[name="job_application[answers_attributes][salary_expectation]"]'
    })
  }),
  lever: Object.freeze({
    id: 'lever',
    hostPattern: /^jobs\.lever\.co$/i,
    selectors: Object.freeze({
      name: 'input[name="name"]',
      email: 'input[name="email"]',
      phone: 'input[name="phone"]',
      workAuthorization: 'select[name="cards[work_authorization]"]',
      noticePeriod: 'input[name="cards[notice_period]"]',
      salary: 'input[name="cards[salary_expectation]"]'
    })
  }),
  ashby: Object.freeze({
    id: 'ashby',
    hostPattern: /^jobs\.ashbyhq\.com$/i,
    selectors: Object.freeze({
      name: 'input[name="_systemfield_name"]',
      email: 'input[name="_systemfield_email"]',
      phone: 'input[name="_systemfield_phone"]',
      workAuthorization: 'select[name="work_authorization"]',
      noticePeriod: 'input[name="notice_period"]',
      salary: 'input[name="salary_expectation"]'
    })
  }),
  workday: Object.freeze({
    id: 'workday',
    hostPattern: /^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/i,
    selectors: Object.freeze({
      firstName: 'input[data-automation-id="legalNameSection_firstName"]',
      lastName: 'input[data-automation-id="legalNameSection_lastName"]',
      email: 'input[data-automation-id="email"]',
      phone: 'input[data-automation-id="phone-number"]',
      workAuthorization: 'select[data-automation-id="workAuthorization"]',
      noticePeriod: 'input[data-automation-id="noticePeriod"]',
      salary: 'input[data-automation-id="salaryExpectation"]'
    })
  }),
  smartrecruiters: Object.freeze({
    id: 'smartrecruiters',
    hostPattern: /^jobs\.smartrecruiters\.com$/i,
    selectors: Object.freeze({
      firstName: 'input[name="firstName"]',
      lastName: 'input[name="lastName"]',
      email: 'input[name="email"]',
      phone: 'input[name="phoneNumber"]',
      workAuthorization: 'select[name="workAuthorization"]',
      noticePeriod: 'input[name="noticePeriod"]',
      salary: 'input[name="salaryExpectation"]'
    })
  }),
  workable: Object.freeze({
    id: 'workable',
    hostPattern: /^apply\.workable\.com$/i,
    selectors: Object.freeze({
      firstName: 'input[name="firstname"]',
      lastName: 'input[name="lastname"]',
      email: 'input[name="email"]',
      phone: 'input[name="phone"]',
      workAuthorization: 'select[name="work_authorization"]',
      noticePeriod: 'input[name="notice_period"]',
      salary: 'input[name="salary_expectation"]'
    })
  }),
  teamtailor: Object.freeze({
    id: 'teamtailor',
    hostPattern: /^[a-z0-9-]+\.teamtailor\.com$/i,
    selectors: Object.freeze({
      firstName: 'input[name="candidate[first_name]"]',
      lastName: 'input[name="candidate[last_name]"]',
      email: 'input[name="candidate[email]"]',
      phone: 'input[name="candidate[phone]"]',
      workAuthorization: 'select[name="candidate[work_authorization]"]',
      noticePeriod: 'input[name="candidate[notice_period]"]',
      salary: 'input[name="candidate[salary_expectation]"]'
    })
  }),
  recruitee: Object.freeze({
    id: 'recruitee',
    hostPattern: /^[a-z0-9-]+\.recruitee\.com$/i,
    selectors: Object.freeze({
      name: 'input[name="candidate.name"]',
      email: 'input[name="candidate.email"]',
      phone: 'input[name="candidate.phone"]',
      workAuthorization: 'select[name="candidate.work_authorization"]',
      noticePeriod: 'input[name="candidate.notice_period"]',
      salary: 'input[name="candidate.salary_expectation"]'
    })
  })
});

function matchPrefillRecipe(targetUrl) {
  if (!targetUrl || !String(targetUrl).trim()) return { status: 'missing_url', recipe: null };
  let parsed;
  try {
    parsed = new URL(String(targetUrl));
  } catch (_) {
    return { status: 'blocked_url', recipe: null };
  }
  if (parsed.protocol !== 'https:') {
    return { status: 'blocked_protocol', recipe: null };
  }
  const host = parsed.hostname.toLowerCase();
  for (const recipe of Object.values(PREFILL_RECIPES)) {
    if (recipe.hostPattern.test(host)) {
      return { status: 'matched', recipe, host };
    }
  }
  return { status: 'unknown_host', recipe: null, host };
}

class ApplyPackGenerator {
  /**
   * Generates screening answers respecting the candidate's salary policy.
   * Every statement comes from the dossier; nothing is assumed about the candidate's field.
   */
  static generateScreeningAnswers(dossier, jobRecord = {}) {
    const candidate = dossier.candidate || {};
    const floor = candidate.salaryFloor || { currency: 'SAR', minimumBase: 0, disclosurePolicy: 'mandatory_only' };
    const currency = floor.currency || 'SAR';
    const minBase = floor.minimumBase ? floor.minimumBase.toLocaleString() : '';
    const policy = floor.disclosurePolicy || 'mandatory_only';

    let salaryAnswer = '';
    if (policy === 'negotiable_placeholder') {
      salaryAnswer = 'Negotiable / Open to competitive market compensation.';
    } else if (!minBase) {
      salaryAnswer = 'Leave blank if optional. No salary floor is recorded in the dossier; decide the figure yourself if the field is mandatory.';
    } else if (policy === 'mandatory_only' || policy === 'leave_blank_if_optional') {
      salaryAnswer = `Leave blank if optional. If mandatory numeric field, enter ${minBase} (${currency}).`;
    } else {
      salaryAnswer = `${minBase} ${currency} / month base minimum.`;
    }

    const claim = (Array.isArray(dossier.claims) ? dossier.claims : [])
      .find(c => c && c.text && (!c.status || c.status === 'VERIFIED'));
    const sentence = s => (/[.!?]$/.test(String(s).trim()) ? String(s).trim() : `${String(s).trim()}.`);
    const motivation = [
      jobRecord.title
        ? `I am interested in the ${jobRecord.title} role at ${jobRecord.company || 'your organization'}.`
        : `I am interested in joining ${jobRecord.company || 'the team'}.`,
      candidate.currentTitle ? `My current role: ${candidate.currentTitle}.` : '',
      candidate.summary ? sentence(candidate.summary) : '',
      claim ? `One result I delivered: ${sentence(claim.text)}` : ''
    ].filter(Boolean).join(' ');

    return {
      workAuthorization: candidate.workAuthorization || '',
      noticePeriod: Number.isFinite(candidate.noticePeriodDays) ? `${candidate.noticePeriodDays} Days` : '',
      salaryExpectations: salaryAnswer,
      customMotivation: motivation
    };
  }

  /**
   * Builds the allowlist-first attended browser pre-fill plan for Chrome DevTools MCP.
   * Safety invariant: Only `type: 'text' | 'select'` allowed on HTTPS allowlisted hosts; never clicks submit.
   */
  static buildPreFillPlan(jobRecord, dossier) {
    const candidate = dossier.candidate || {};
    const answers = ApplyPackGenerator.generateScreeningAnswers(dossier, jobRecord);
    const floor = candidate.salaryFloor || {};
    const skippedFields = [];
    const targetUrl = jobRecord.url || '';
    const match = matchPrefillRecipe(targetUrl);

    const nameParts = splitFullName(candidate.name);
    const nameEntries = (match.status === 'matched' && match.recipe && match.recipe.selectors.firstName)
      ? [
          { field: 'firstName', value: nameParts.firstName, type: 'text' },
          { field: 'lastName', value: nameParts.lastName, type: 'text' }
        ]
      : [
          { field: 'name', value: nameParts.fullName, type: 'text' }
        ];

    const candidateEntries = [
      ...nameEntries,
      { field: 'email', value: candidate.email, type: 'text' },
      { field: 'phone', value: candidate.phone, type: 'text' },
      { field: 'workAuthorization', value: answers.workAuthorization, type: 'select' },
      { field: 'noticePeriod', value: answers.noticePeriod, type: 'text' }
    ].filter(m => m.value); // never type "undefined" or a guess into a form

    const allowSalary = floor.disclosurePolicy === 'always_disclose' && floor.minimumBase > 0;
    if (allowSalary) {
      candidateEntries.push({ field: 'salary', value: String(floor.minimumBase), type: 'text' });
    } else {
      skippedFields.push({ field: 'salary', reason: `Not pre-filled (disclosure policy: ${floor.disclosurePolicy || 'mandatory_only'}). ${answers.salaryExpectations}` });
    }

    const fieldMappings = [];
    if (match.status === 'matched' && match.recipe) {
      const selectors = match.recipe.selectors;
      for (const entry of candidateEntries) {
        const selector = selectors[entry.field];
        if (!selector) {
          skippedFields.push({ field: entry.field, reason: 'No exact allowlisted selector for this ATS recipe.' });
          continue;
        }
        const safeVal = String(entry.value).replace(/[\r\n\0]+/g, ' ').trim();
        if (!safeVal) {
          skippedFields.push({ field: entry.field, reason: 'Sanitized value is empty.' });
          continue;
        }
        fieldMappings.push({ field: entry.field, selector, value: safeVal, type: entry.type });
      }
    } else {
      // Missing, invalid, non-HTTPS, or unknown hosts never receive automated field mappings.
      for (const entry of candidateEntries) {
        skippedFields.push({
          field: entry.field,
          reason: `Host not in HTTPS ATS allowlist (${match.status}${match.host ? `: ${match.host}` : ''}).`
        });
      }
    }

    const plan = {
      jobId: jobRecord.id || 'job_target',
      company: jobRecord.company || 'Enterprise',
      targetUrl: targetUrl || null,
      atsRecipe: match.recipe ? match.recipe.id : null,
      hostStatus: match.status,
      fieldMappings,
      skippedFields,
      safetyGate: {
        allowedTypes: ['text', 'select'],
        prohibitedSelectors: [
          'button.apply-now',
          'button[type="submit"]',
          'input[type="submit"]',
          'button:contains("Submit")',
          'button:contains("Confirm")',
          'input[type="password"]',
          'input[type="hidden"]',
          'input[type="file"]'
        ],
        status: 'ready-to-submit',
        actionRemaining: 'Human candidate must review fields, attach CV, and click final Submit'
      }
    };

    ApplyPackGenerator.validateSafetyGate(plan);
    PLAN_DOSSIERS.set(plan, dossier);
    return plan;
  }

  /**
   * Renders the CV files the pack lists into the application folder and reports
   * what is really on disk. Existing files are kept, never overwritten.
   * @returns {{ artifacts: Object<string,string>, artifactNotes: string[] }}
   */
  static renderArtifacts(appDir, slug, dossier, packData = {}) {
    const artifacts = {};
    const artifactNotes = [];
    const used = (packData.claimsUsed || []).map(bareId);
    const cv = dossier && dossier.candidate && dossier.candidate.name
      ? { ...dossier, claims: (dossier.claims || []).filter(c => c && (!used.length || used.includes(bareId(c.id)))) }
      : null;
    const docOpts = {
      ...(packData.template ? { template: packData.template } : {}),
      ...(packData.language ? { language: packData.language } : {}),
      ...(packData.pageSize ? { pageSize: packData.pageSize } : {})
    };
    const renderers = packData.artifacts ? {} : {
      cvDocx: () => DocGenerator.generateCvDocx(cv, docOpts),
      cvPdf: () => DocGenerator.generateCvPdf(cv, { ...docOpts, quiet: true }),
      ...(packData.includeTxt ? { cvTxt: () => DocGenerator.generatePlainTextAts(cv, docOpts) } : {})
    };
    const names = packData.artifacts || {
      cvDocx: `CV_${slug}.docx`,
      cvPdf: `CV_${slug}.pdf`,
      ...(packData.includeTxt ? { cvTxt: `CV_${slug}.txt` } : {}),
      coverLetterDocx: `CoverLetter_${slug}.docx`
    };

    for (const [key, name] of Object.entries(names)) {
      if (!name) continue;
      const file = path.resolve(appDir, String(name));
      if (fs.existsSync(file)) {
        artifacts[key] = name;
        if (renderers[key]) artifactNotes.push(`\`${name}\` already existed and was kept as is. Delete it and rebuild this pack to regenerate it from the dossier.`);
      } else if (renderers[key] && cv) {
        try {
          fs.writeFileSync(file, renderers[key]());
          artifacts[key] = name;
        } catch (err) {
          artifactNotes.push(`\`${name}\` was NOT generated: ${err.message}`);
        }
      } else if (packData.artifacts) {
        artifactNotes.push(`\`${name}\` was listed for this pack but does not exist on disk.`);
      }
    }
    if (!packData.artifacts && !cv) {
      artifactNotes.push('No CV was generated: no dossier with a candidate name was available. Create `dossier.json` (setup skill), then rebuild this pack.');
    }
    if (!packData.artifacts && !artifacts.coverLetterDocx) {
      artifactNotes.push(`No cover letter file yet. Rebuild this pack with the verified letter in \`cover_letter_text\` to create \`${names.coverLetterDocx}\`.`);
    }
    return { artifacts, artifactNotes };
  }

  /**
   * Asserts true allowlist-first pre-fill rules:
   * - `safetyGate.status` MUST remain `"ready-to-submit"`.
   * - ONLY `type: 'text' | 'select'` mappings are permitted (no click/submit/password/hidden/file).
   * - Values MUST NOT contain CR/LF/NUL characters (prevents Enter/form-submit injection).
   * - Whenever any automated `fieldMappings` exist, `targetUrl` MUST be HTTPS and match an
   *   approved ATS host in `PREFILL_RECIPES`, and every selector MUST match an exact approved
   *   field selector from that recipe.
   */
  static validateSafetyGate(plan) {
    if (!plan || !plan.safetyGate) {
      throw new Error('SAFETY_GATE_VIOLATION: Missing safetyGate specification in pre-fill plan');
    }
    if (plan.safetyGate.status !== 'ready-to-submit') {
      throw new Error(`SAFETY_GATE_VIOLATION: Status must be "ready-to-submit", got "${plan.safetyGate.status}"`);
    }

    const mappings = Array.isArray(plan.fieldMappings) ? plan.fieldMappings : [];
    for (const mapping of mappings) {
      const mType = String(mapping.type || '').toLowerCase();
      if (!ALLOWED_PREFILL_TYPES.has(mType)) {
        throw new Error(`SAFETY_GATE_VIOLATION: Disallowed pre-fill action type "${mapping.type}" (only text|select permitted)`);
      }
      const sel = String(mapping.selector || '');
      if (!sel.trim()) {
        throw new Error('SAFETY_GATE_VIOLATION: Empty selector in pre-fill mapping');
      }
      for (const pat of BLOCKED_SELECTOR_PATTERNS) {
        if (pat.test(sel)) {
          throw new Error(`SAFETY_GATE_VIOLATION: Pre-fill plan targets blocked selector: "${sel}"`);
        }
      }
      if (mapping.value !== undefined && mapping.value !== null && /[\r\n\0]/.test(String(mapping.value))) {
        throw new Error(`SAFETY_GATE_VIOLATION: Control character (CR/LF/NUL) disallowed in value for selector "${sel}"`);
      }
    }

    if (mappings.length > 0) {
      const match = matchPrefillRecipe(plan.targetUrl);
      if (match.status !== 'matched' || !match.recipe) {
        throw new Error(`SAFETY_GATE_VIOLATION: Pre-fill targetUrl not in HTTPS ATS allowlist (${match.status}: "${plan.targetUrl || ''}")`);
      }
      const approvedSelectors = new Set(Object.values(match.recipe.selectors));
      for (const mapping of mappings) {
        const sel = String(mapping.selector || '');
        if (!approvedSelectors.has(sel)) {
          throw new Error(`SAFETY_GATE_VIOLATION: Selector "${sel}" is not in the approved ${match.recipe.id} field allowlist`);
        }
      }
    }

    return true;
  }

  /**
   * Compiles the Markdown content for apply-pack.md.
   */
  /**
   * Reads the recorded verification and review for a job from a snapshot
   * application record, so the pack reports what actually ran.
   */
  static checksFromApplication(app, job) {
    const verification = app && app.verification ? app.verification : null;
    const reviewVerdict = app && app.review
      ? { verdict: app.review.verdict, overallScore: app.review.score }
      : null;
    // A "ready" status is trusted as the submit gate trusts it; it does not prove a recorded check.
    const ready = Boolean((app && app.status === 'ready') || (job && job.status === 'ready'));
    return { verification, reviewVerdict, ready };
  }

  /**
   * Gate shared by the MCP tool and the CLI. Throws when the job's recorded
   * verification failed (rule 3: no pack on a rejected draft); otherwise lists
   * what is not yet recorded as passed. Recorded results count, plus a "ready"
   * status, which the submit gate also accepts.
   */
  static submissionBlockers(recorded) {
    const { verification, reviewVerdict, ready } = recorded || {};
    if (verification && verification.passed !== true) {
      throw new Error('GUARDRAIL_VIOLATION: Claim verification FAILED for this job. Fix the draft, re-run crew_verify_draft with job_id until it passes, then build the pack.');
    }
    // Same rule as the submit gate: a job marked ready needs nothing more.
    if (ready) return [];
    const blockers = [];
    if (!verification) blockers.push('Claim verification is not recorded for this job: run crew_verify_draft with job_id.');
    // Exact match, like the submit gate.
    if (!reviewVerdict || reviewVerdict.verdict !== 'APPROVE') {
      blockers.push('Blind review is not recorded as APPROVE for this job: run crew_blind_review, then crew_review_record with job_id.');
    }
    return blockers;
  }

  static compileApplyPackMarkdown(packData) {
    const {
      company,
      roleTitle,
      jobUrl,
      matchScore,
      artifacts,
      claimsUsed,
      reviewVerdict,
      verification,
      screeningAnswers,
      preFillPlan
    } = packData;

    const lines = [];
    // Never report a gate as passed unless its result was recorded.
    const verifierLabel = !verification ? 'NOT RUN'
      : (verification.passed === true ? 'PASSED'
        : 'FAILED (' + (verification.violationsCount || (verification.violations || []).length) + ' violations)');
    const reviewLabel = reviewVerdict && reviewVerdict.verdict ? String(reviewVerdict.verdict) : 'NOT RUN';
    const fmtScore = (v) => (typeof v === 'number' && Number.isFinite(v) ? v + ' / 5.0' : 'n/a');

    lines.push(`# Stage 7 Apply Pack: ${company} — ${roleTitle}`);
    lines.push('');
    const blockers = Array.isArray(packData.blockers) ? packData.blockers : [];
    lines.push('> **Status**: `' + (blockers.length ? 'blocked' : 'ready-to-submit') + '` · Claim verification: ' + verifierLabel + ' · Blind review: ' + reviewLabel);
    if (blockers.length || verifierLabel !== 'PASSED' || reviewLabel !== 'APPROVE') {
      lines.push('>');
      lines.push('> ⚠ Do not submit until claim verification has PASSED and the blind review is APPROVE.');
      for (const b of blockers) lines.push('> - ' + b);
    }
    lines.push('');

    // Section 1: Position Overview
    lines.push('## 1. Position & Channel Overview');
    lines.push(`- **Enterprise**: ${company}`);
    lines.push(`- **Role Title**: ${roleTitle}`);
    lines.push(`- **Posting URL**: ${jobUrl || 'N/A'}`);
    lines.push('- **Triage Match Score**: ' + (typeof matchScore === 'number' && Number.isFinite(matchScore) ? fmtScore(matchScore) : 'not triaged'));
    lines.push('');

    // Section 2: Tailored Artifacts
    // Only files that exist on disk are listed (see renderArtifacts); never a phantom name.
    lines.push('## 2. Tailored Application Artifacts');
    const listed = artifacts || {};
    if (listed.cvDocx) lines.push(`- **CV (DOCX)**: \`${listed.cvDocx}\``);
    if (listed.cvPdf) lines.push(`- **CV (PDF)**: \`${listed.cvPdf}\``);
    if (listed.cvTxt) lines.push(`- **CV (ATS TXT)**: \`${listed.cvTxt}\``);
    if (listed.coverLetterDocx) lines.push(`- **Cover Letter (DOCX)**: \`${listed.coverLetterDocx}\``);
    for (const note of packData.artifactNotes || []) lines.push(`- ⚠ ${note}`);
    if (!Object.keys(listed).length && !(packData.artifactNotes || []).length) {
      lines.push('- No documents have been generated for this pack yet.');
    }
    lines.push('');

    // Section 3: Claim Verification Manifest
    lines.push('## 3. Claim Verification Manifest');
    lines.push('- **Verifier Status**: `' + verifierLabel + '`');
    if (!verification) lines.push('- Run `crew_verify_draft` (CLI `crew claim verify`) on the CV and cover letter, then rebuild this pack.');
    if (claimsUsed && claimsUsed.length > 0) {
      lines.push(`- **Verified Claims Referenced**: ${claimsUsed.map(c => `\`[${c}]\``).join(', ')}`);
    } else {
      lines.push('- **Verified Claims Referenced**: none listed.');
    }
    lines.push('');

    // Section 4: Blind Review Panel
    lines.push('## 4. Blind Review Panel Evaluation');
    if (reviewVerdict) {
      lines.push('- **Verdict**: `' + reviewLabel + '`');
      lines.push('- **Overall Score**: ' + fmtScore(reviewVerdict.overallScore));
      if (reviewVerdict.recruiter && Array.isArray(reviewVerdict.recruiter.feedback)) {
        lines.push('- **Recruiter Feedback**: ' + reviewVerdict.recruiter.feedback.join('; '));
      }
      if (reviewVerdict.hiringManager && Array.isArray(reviewVerdict.hiringManager.feedback)) {
        lines.push('- **Hiring Manager Feedback**: ' + reviewVerdict.hiringManager.feedback.join('; '));
      }
    } else {
      lines.push('- **Verdict**: `NOT RUN`');
      lines.push('- Run `crew_blind_review`, record it with `crew_review_record`, then rebuild this pack.');
    }
    lines.push('');

    // Section 5: Screening Answers
    lines.push('## 5. Pre-Drafted Screening Answers');
    if (screeningAnswers) {
      const orMissing = v => v || 'not recorded in the dossier (answer this yourself)';
      lines.push(`- **Work Authorization**: ${orMissing(screeningAnswers.workAuthorization)}`);
      lines.push(`- **Notice Period**: ${orMissing(screeningAnswers.noticePeriod)}`);
      lines.push(`- **Salary Expectations**: ${screeningAnswers.salaryExpectations}`);
      if (screeningAnswers.customMotivation) {
        lines.push(`- **Motivation / Why this role?**: ${screeningAnswers.customMotivation}`);
      }
    }
    lines.push('');

    // Section 6: Attended Pre-Fill Plan & Safety Gate
    lines.push('## 6. Attended Browser Pre-Fill Instructions');
    lines.push('> **SAFETY GATE ACTIVE**: Automation stops strictly before final submission.');
    lines.push('- **Automation State**: `ready-to-submit`');
    lines.push('- **Remaining Human Action**: Human candidate must review form fields, attach tailored CV, and click final Submit button.');
    lines.push('');
    lines.push('### Pre-Fill Field Mappings:');
    if (preFillPlan && Array.isArray(preFillPlan.fieldMappings)) {
      for (const m of preFillPlan.fieldMappings) {
        lines.push(`- \`${m.selector}\` $\\to$ "${m.value}"`);
      }
    }
    for (const s of (preFillPlan && preFillPlan.skippedFields) || []) {
      lines.push(`- **${s.field}**: ${s.reason}`);
    }
    lines.push('');

    return lines.join('\n');
  }

  /**
   * Generates and writes apply-pack.md to disk.
   */
  static writeApplyPack(workspaceDir, company, roleTitle, packData = {}) {
    // Unicode-aware so non-Latin (e.g. Arabic) names do not collapse to underscores and collide.
    const toSlug = (s) => String(s).replace(/[^\p{L}\p{N}]/gu, '_');
    const slug = `${toSlug(company)}_${toSlug(roleTitle)}`;
    const appDir = path.join(workspaceDir, 'applications', slug);

    if (!fs.existsSync(appDir)) {
      fs.mkdirSync(appDir, { recursive: true });
    }

    // Cover letter text supplied by the caller. Like the CV, an existing file is kept, never overwritten.
    let letterKept = '';
    if (!packData.artifacts && typeof packData.coverLetterText === 'string' && packData.coverLetterText.trim()) {
      const letterName = `CoverLetter_${slug}.docx`;
      const letterFile = path.join(appDir, letterName);
      const letterDocx = DocGenerator.generateCoverLetterDocx(packData.coverLetterText);
      if (!fs.existsSync(letterFile)) {
        fs.writeFileSync(letterFile, letterDocx);
      } else if (!fs.readFileSync(letterFile).equals(letterDocx)) {
        // Same text rebuilt is fine; a different file on disk (older draft or hand edit) is kept.
        letterKept = `\`${letterName}\` already existed with different content and was kept, so the cover letter text passed in was NOT saved. Delete the file and rebuild to replace it, or rebuild without cover letter text to keep it.`;
      }
    }

    const dossier = packData.dossier || PLAN_DOSSIERS.get(packData.preFillPlan) || null;
    const { artifacts, artifactNotes } = ApplyPackGenerator.renderArtifacts(appDir, slug, dossier, packData);
    // An unsaved letter is a blocker, not a footnote: the pack must not look ready.
    if (letterKept) {
      artifactNotes.push(letterKept);
      if (Array.isArray(packData.blockers)) packData.blockers.push(letterKept);
    }

    const fullPackData = {
      company,
      roleTitle,
      jobUrl: packData.jobUrl || '',
      matchScore: packData.matchScore,
      artifacts,
      artifactNotes,
      claimsUsed: packData.claimsUsed || [],
      reviewVerdict: packData.reviewVerdict || null,
      verification: packData.verification || null,
      blockers: packData.blockers,
      screeningAnswers: packData.screeningAnswers || {},
      preFillPlan: packData.preFillPlan || { safetyGate: { status: 'ready-to-submit' } }
    };

    const md = ApplyPackGenerator.compileApplyPackMarkdown(fullPackData);
    const filePath = path.join(appDir, 'apply-pack.md');
    fs.writeFileSync(filePath, md, 'utf8');

    return {
      slug,
      dir: appDir,
      filePath,
      relativePath: path.join('applications', slug, 'apply-pack.md'),
      artifacts,
      artifactNotes
    };
  }
}

module.exports = {
  ApplyPackGenerator,
  PREFILL_RECIPES,
  ALLOWED_PREFILL_TYPES,
  matchPrefillRecipe,
  splitFullName
};
