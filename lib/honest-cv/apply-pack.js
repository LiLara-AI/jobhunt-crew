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
const { ClaimVerifier, isConfirmedCandidateField } = require('./verify-claims');
const { hasConfirmMarker } = require('./dossier');
const { VoiceHumanizer } = require('./voice-humanizer');

// Dossier each pre-fill plan was built from, so writeApplyPack can render the CV
// for callers that pass the plan but not the dossier (MCP server, CLI).
const PLAN_DOSSIERS = new WeakMap();

const bareId = id => String(id).replace(/^\[|\]$/g, '').trim();

const ALLOWED_PREFILL_TYPES = Object.freeze(new Set(['text', 'select']));

const ZERO_WIDTH_AND_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u061C\u034F\u180E\uFE00-\uFE0F]/g;

// Minimal confusable folding for Cyrillic, Greek & Turkish homoglyphs inside form labels/selectors
const CONFUSABLE_MAP = Object.freeze({
  '\u0405': 'S', '\u0455': 's', // Cyrillic Dze
  '\u0410': 'A', '\u0430': 'a', // Cyrillic A
  '\u0412': 'B', '\u0432': 'b', // Cyrillic Ve
  '\u0415': 'E', '\u0435': 'e', // Cyrillic Ie
  '\u041A': 'K', '\u043A': 'k', // Cyrillic Ka
  '\u041C': 'M', '\u043C': 'm', // Cyrillic Em
  '\u041D': 'H', '\u043D': 'h', // Cyrillic En
  '\u041E': 'O', '\u043E': 'o', // Cyrillic O
  '\u0420': 'P', '\u0440': 'p', // Cyrillic Er
  '\u0421': 'C', '\u0441': 'c', // Cyrillic Es
  '\u0422': 'T', '\u0442': 't', // Cyrillic Te
  '\u0423': 'Y', '\u0443': 'y', // Cyrillic U
  '\u0425': 'X', '\u0445': 'x', // Cyrillic Ha
  '\u0406': 'I', '\u0456': 'i', // Cyrillic I
  '\u0391': 'A', '\u03B1': 'a', // Greek Alpha
  '\u0392': 'B', '\u03B2': 'b', // Greek Beta
  '\u0395': 'E', '\u03B5': 'e', // Greek Epsilon
  '\u0399': 'I', '\u03B9': 'i', // Greek Iota
  '\u039A': 'K', '\u03BA': 'k', // Greek Kappa
  '\u039C': 'M', '\u03BC': 'm', // Greek Mu
  '\u039D': 'N', '\u03BD': 'n', // Greek Nu
  '\u039F': 'O', '\u03BF': 'o', // Greek Omicron
  '\u03A1': 'P', '\u03C1': 'p', // Greek Rho
  '\u03A4': 'T', '\u03C4': 't', // Greek Tau
  '\u03A5': 'U', '\u03C5': 'u', // Greek Upsilon (looks like u in "sυbmit")
  '\u03A7': 'X', '\u03C7': 'x', // Greek Chi
  '\u0131': 'i'                 // Turkish dotless i ("submıt")
});

function decodeCssHexEscapes(str) {
  return String(str || '').replace(/\\([0-9a-fA-F]{1,6})\s?/g, (m, hex) => {
    const cp = parseInt(hex, 16);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return m;
    try {
      return String.fromCodePoint(cp);
    } catch (_) {
      return m;
    }
  });
}

function normalizeGuardText(raw) {
  let s = decodeCssHexEscapes(String(raw || '')).normalize('NFKC').replace(ZERO_WIDTH_AND_BIDI_RE, '');
  let folded = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    // Strip Arabic tashkeel & tatweel
    const code = ch.charCodeAt(0);
    if (code === 0x0640 || code === 0x0670 || (code >= 0x064B && code <= 0x065F)) continue;
    if (code === 0x0622 || code === 0x0623 || code === 0x0625 || code === 0x0671) {
      folded += '\u0627';
    } else if (code === 0x0629) {
      folded += '\u0647';
    } else if (code === 0x0649) {
      folded += '\u064A';
    } else {
      folded += CONFUSABLE_MAP[ch] || ch;
    }
  }
  return folded;
}

const BLOCKED_SELECTOR_PATTERNS = Object.freeze([
  /button\.apply-now/i,
  /#apply\b|\[class[^\]]*apply-now/i,
  /submit/i,
  /requestsubmit/i,
  /\.submit\s*\(/i,
  /\bconfirm\b/i,
  /\bsave(?:_and_submit|-and-submit|Profile)?\b/i,
  /password|\bpwd\b/i,
  /type\s*=\s*["']?(?:password|hidden|file|submit|button|checkbox)/i,
  /\bhidden\s*[:=]\s*["']?true\b/i,
  /\botp(?:[_-]?code)?\b|\bnafath\b|\b2fa\b|\bmfa\b/i,
  /captcha|recaptcha|hcaptcha|turnstile/i,
  /\beeo\b|gender|ethnicity|race|veteran|disability/i,
  /\bssn\b|social[_ -]?security|national[_ -]?id|date[_ -]?of[_ -]?birth|\bdob\b/i,
  /consent|privacy|\bagree\b|terms[_ -](?:of|and)|(?<!search[_ -])(?<!query[_ -])(?<!keyword[_ -])\bterms\b/i,
  /honeypot|hp_field|website_url_trap|\bname\s*=\s*["']?website["']?/i,
  // Normalized Arabic submit / apply / save / auth / consent / identity labels
  // (boundary-safe `قدم` so harmless labels like `اسم المتقدم` "applicant name" stay allowed)
  /ارسال|ارسل|تقديم|(?:^|[\s:_\-/(\[])قدم(?=$|[\s:_\-/)\]])|حفظ|تاكيد|نفاذ|رمز\s*التحقق|كلمه\s*المرور|كلمه\s*السر|الرقم\s*السري|رقم\s*سري|اوافق|الجنس|رقم\s*الهويه/
]);

function isBlockedFieldOrLabel(input) {
  if (input && typeof input === 'object') {
    if (input.hidden === true || String(input.hidden).trim().toLowerCase() === 'true') return true;
    const rawType = normalizeGuardText(input.type || '').trim().toLowerCase();
    if (['password', 'hidden', 'file', 'submit', 'button', 'checkbox'].includes(rawType)) return true;
    const combined = normalizeGuardText([input.field, input.selector, input.label, input.name, input.action, input.ariaLabel].filter(Boolean).join(' '));
    return BLOCKED_SELECTOR_PATTERNS.some(pat => pat.test(combined));
  }
  const normalized = normalizeGuardText(input);
  return BLOCKED_SELECTOR_PATTERNS.some(pat => pat.test(normalized));
}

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

// Strict HTTPS host allowlist + exact/anchored per-ATS selectors.
// Oracle uses prefix-anchored IDs (id^="..."); LinkedIn scopes path strictly to /jobs/ or /easy-apply.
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
  }),
  oracle: Object.freeze({
    id: 'oracle',
    hostPattern: /^[a-z0-9.-]+\.oraclecloud\.com$/i,
    selectors: Object.freeze({
      firstName: 'input[id^="firstName"]',
      lastName: 'input[id^="lastName"]',
      email: 'input[id^="emailAddress"]',
      phone: 'input[id^="phoneNumber"]',
      workAuthorization: 'select[id^="workAuthorization"]',
      noticePeriod: 'input[id^="noticePeriod"]',
      salary: 'input[id^="expectedSalary"]'
    })
  }),
  linkedin_easy_apply: Object.freeze({
    id: 'linkedin_easy_apply',
    hostPattern: /^(?:www\.)?linkedin\.com$/i,
    pathPattern: /^\/(?:jobs|easy-apply)(?:\/|$)/i,
    selectors: Object.freeze({
      firstName: 'input[id^="single-line-text-form-component-first-name"]',
      lastName: 'input[id^="single-line-text-form-component-last-name"]',
      email: 'input[id^="single-line-text-form-component-email-address"]',
      phone: 'input[id^="single-line-text-form-component-phoneNumber"]',
      workAuthorization: 'select[id^="text-entity-list-form-component-workAuthorization"]',
      noticePeriod: 'input[id^="single-line-text-form-component-noticePeriod"]',
      salary: 'input[id^="single-line-text-form-component-salaryExpectation"]'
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
  const pathname = parsed.pathname || '/';
  for (const recipe of Object.values(PREFILL_RECIPES)) {
    if (recipe.hostPattern.test(host)) {
      if (recipe.pathPattern && !recipe.pathPattern.test(pathname)) {
        return { status: 'unsupported_path', recipe: null, host, pathname };
      }
      return { status: 'matched', recipe, host };
    }
  }
  return { status: 'unknown_host', recipe: null, host };
}

const FORM_FACT_STATUS_KEYS = {
  name: 'nameStatus',
  email: 'emailStatus',
  phone: 'phoneStatus',
  workAuthorization: 'workAuthorizationStatus',
  relocationPreference: 'relocationPreferenceStatus'
};

/** Copy of the candidate record with every unconfirmed form fact blanked, so none is typed into an application form. */
function confirmedFormFacts(candidate) {
  const safe = { ...(candidate || {}) };
  for (const [field, statusKey] of Object.entries(FORM_FACT_STATUS_KEYS)) {
    // A bracketed name is the dossier's own "[Candidate Name]" placeholder.
    const isPlaceholder = field === 'name' && /^\[.*\]$/.test(String(safe.name || '').trim());
    if (safe[field] && (isPlaceholder || !isConfirmedCandidateField(safe, safe[field], statusKey))) safe[field] = '';
  }
  if (!isConfirmedCandidateField(safe, 'stated', 'noticePeriodStatus')) safe.noticePeriodDays = null;
  if (safe.salaryFloor && hasConfirmMarker(safe.salaryFloor)) safe.salaryFloor = undefined;
  return safe;
}

class ApplyPackGenerator {
  /**
   * Generates screening answers respecting the candidate's salary policy.
   * Every statement comes from the dossier; nothing is assumed about the candidate's field.
   */
  static generateScreeningAnswers(dossier, jobRecord = {}, options = {}) {
    const candidate = confirmedFormFacts(dossier.candidate);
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

    const { filterVisibleClaims, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');
    const claim = filterVisibleClaims(dossier, { allowAsk: options.allowAsk }).visible
      .find(c => c && c.text && c.status === 'VERIFIED' && c.pendingConfirmation !== true && !claimHasConfirmMarker(c));
    const summaryConfirmed = Boolean(
      candidate.summary &&
      candidate.pendingConfirmation !== true &&
      (candidate.summaryStatus === undefined || String(candidate.summaryStatus).trim().toUpperCase() === 'VERIFIED') &&
      !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(candidate.summary))
    );
    const roleConfirmed = Boolean(
      candidate.currentTitle &&
      candidate.pendingConfirmation !== true &&
      TITLE_STATUS_KEYS.every(k => candidate[k] === undefined || String(candidate[k]).trim().toUpperCase() === 'VERIFIED') &&
      !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(candidate.currentTitle))
    );
    const sentence = s => (/[.!?]$/.test(String(s).trim()) ? String(s).trim() : `${String(s).trim()}.`);
    const claimTag = claim && claim.id ? ` [${bareId(claim.id)}]` : '';
    const motivation = [
      jobRecord.title
        ? `I am interested in the ${jobRecord.title} role at ${jobRecord.company || 'your organization'}.`
        : `I am interested in joining ${jobRecord.company || 'the team'}.`,
      roleConfirmed ? `My current role: ${candidate.currentTitle}.` : '',
      summaryConfirmed ? sentence(candidate.summary) : '',
      claim ? `Relevant verified result: ${sentence(claim.text)}${claimTag}` : ''
    ].filter(Boolean).join(' ');

    const confirmRequired = [];
    if (candidate.currentTitle && !roleConfirmed) {
      confirmRequired.push({ field: 'currentRole', tag: '[CONFIRM]', reason: 'Current role/label is pending confirmation and was omitted from screening answers.' });
    }
    if (candidate.summary && !summaryConfirmed) {
      confirmRequired.push({ field: 'summary', tag: '[CONFIRM]', reason: 'Candidate summary is pending confirmation and was omitted from screening answers.' });
    }
    if (!candidate.workAuthorization) {
      confirmRequired.push({ field: 'workAuthorization', tag: '[CONFIRM]', reason: 'Work authorization status is missing or unconfirmed in the dossier.' });
    }
    if (!Number.isFinite(candidate.noticePeriodDays)) {
      confirmRequired.push({ field: 'noticePeriod', tag: '[CONFIRM]', reason: 'Notice period is missing from dossier.' });
    }
    if (!minBase) {
      confirmRequired.push({ field: 'salaryExpectations', tag: '[CONFIRM]', reason: 'Salary floor is missing from dossier.' });
    }
    if (candidate.relocationPreference === undefined || candidate.relocationPreference === null || String(candidate.relocationPreference).trim() === '') {
      confirmRequired.push({ field: 'relocation', tag: '[CONFIRM]', reason: 'Relocation preference is not specified in dossier.' });
    }

    const claimVerification = motivation
      ? ClaimVerifier.verifyDraft(dossier, motivation, { targetCompany: jobRecord.company })
      : { passed: true, violations: [] };
    const voiceCheck = motivation
      ? VoiceHumanizer.detectVoiceIssues(motivation, { lang: 'auto' })
      : { issues: [], summary: {} };
    const safeMotivation = claimVerification.passed
      ? motivation
      : '[WITHHELD — screening motivation failed claim verification; revise dossier or draft before use.]';

    return {
      workAuthorization: candidate.workAuthorization || '',
      noticePeriod: Number.isFinite(candidate.noticePeriodDays) ? `${candidate.noticePeriodDays} Days` : '',
      salaryExpectations: salaryAnswer,
      relocation: candidate.relocationPreference || '',
      customMotivation: safeMotivation,
      motivationWithheld: !claimVerification.passed,
      confirmRequired,
      verification: {
        passed: claimVerification.passed,
        violations: claimVerification.violations || []
      },
      voiceAudit: {
        issueCount: Array.isArray(voiceCheck.issues) ? voiceCheck.issues.length : 0,
        issues: voiceCheck.issues || []
      }
    };
  }

  /**
   * Builds the allowlist-first attended browser pre-fill plan for Chrome DevTools MCP.
   * Safety invariant: Only `type: 'text' | 'select'` allowed on HTTPS allowlisted hosts; never clicks submit.
   */
  static buildPreFillPlan(jobRecord, dossier) {
    const recorded = dossier.candidate || {};
    const candidate = confirmedFormFacts(recorded);
    const answers = ApplyPackGenerator.generateScreeningAnswers(dossier, jobRecord);
    const floor = candidate.salaryFloor || {};
    const skippedFields = Object.keys(FORM_FACT_STATUS_KEYS)
      .filter(field => recorded[field] && !candidate[field])
      .map(field => ({ field, reason: 'Pending candidate confirmation in the dossier; confirm it before typing it into a form.' }));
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
    const crypto = require('crypto');
    const {
      normalizeTailoredCvDocument,
      parseDraftTextToCvDocument,
      stripClaimTagsForRender,
      computeCvDocumentHash,
      collectDocumentClaimIds
    } = require('./cv-document');
    const artifacts = {};
    const artifactNotes = [];
    const artifactHashes = {};
    const hasExplicitClaimsUsed = Object.prototype.hasOwnProperty.call(packData, 'claimsUsed') && Array.isArray(packData.claimsUsed);
    const explicitEmptyClaims = hasExplicitClaimsUsed && packData.claimsUsed.length === 0;
    const used = (packData.claimsUsed || []).map(bareId).filter(Boolean);

    // Priority: (1) structured TailoredCvDocument AST, (2) parsed tailored cvText,
    // (3) explicit non-empty claimsUsed subset of verified dossier claims,
    // (4) dossier claims ONLY when claimsUsed was omitted (legacy callers).
    // Explicit empty claimsUsed: [] with NO tailored draft NEVER silently dumps all dossier claims.
    let renderSource = null;
    let astMeta = null;
    let sourceKind = 'none';
    let resolvedClaimsUsed = used;
    if (packData.tailoredCv && typeof packData.tailoredCv === 'object') {
      // Verify raw tailoredCv unconditionally (even when dossier has empty claims/employers).
      const verifyDossier = (dossier && typeof dossier === 'object') ? dossier : { candidate: {}, claims: [], employers: [] };
      const { verifyTailoredCvDocument } = require('./cv-document');
      const ver = verifyTailoredCvDocument(packData.tailoredCv, verifyDossier, { targetCompany: packData.company, jobId: packData.jobId });
      if (!ver.passed) {
        throw new Error(`GUARDRAIL_VIOLATION: tailoredCv failed claim verification (${ver.violationsCount} violation(s)): ${(ver.violations[0] && ver.violations[0].message) || 'unverified claim'}`);
      }
      const ast = normalizeTailoredCvDocument(packData.tailoredCv, dossier, {
        jobId: packData.jobId,
        template: packData.template,
        language: packData.language,
        pageSize: packData.pageSize,
        destination: packData.destination,
        market: packData.market,
        statedPageLimit: packData.statedPageLimit
      });
      if (ast) {
        astMeta = ast;
        resolvedClaimsUsed = collectDocumentClaimIds(ast);
        renderSource = stripClaimTagsForRender(ast);
        sourceKind = 'tailored-ast';
      }
    } else if (typeof packData.cvText === 'string' && packData.cvText.trim().length > 0) {
      const ast = parseDraftTextToCvDocument(packData.cvText, dossier, {
        jobId: packData.jobId,
        template: packData.template,
        language: packData.language,
        pageSize: packData.pageSize,
        destination: packData.destination,
        market: packData.market,
        statedPageLimit: packData.statedPageLimit
      });
      const verifyDossier = (dossier && typeof dossier === 'object') ? dossier : { candidate: {}, claims: [], employers: [] };
      const { verifyTailoredCvDocument } = require('./cv-document');
      const ver = verifyTailoredCvDocument(ast, verifyDossier, { targetCompany: packData.company, jobId: packData.jobId });
      if (!ver.passed) {
        throw new Error(`GUARDRAIL_VIOLATION: cvText failed claim verification (${ver.violationsCount} violation(s)): ${(ver.violations[0] && ver.violations[0].message) || 'unverified claim'}`);
      }
      astMeta = ast;
      resolvedClaimsUsed = collectDocumentClaimIds(ast);
      renderSource = stripClaimTagsForRender(ast);
      sourceKind = 'tailored-text';
    } else if (used.length > 0 && dossier && dossier.candidate && dossier.candidate.name) {
      renderSource = { ...dossier, claims: (dossier.claims || []).filter(c => c && used.includes(bareId(c.id))) };
      sourceKind = 'claims-subset';
    } else if (dossier && dossier.candidate && dossier.candidate.name && (!explicitEmptyClaims || packData.allowFullDossier === true)) {
      renderSource = dossier;
      sourceKind = 'full-dossier';
    }

    // Always bind revisionHash to the actual rendered content (never trust a mismatched caller hash)
    const revisionHash = renderSource ? computeCvDocumentHash(renderSource) : null;
    const manifestPath = path.join(appDir, '.pack-manifest.json');
    let priorManifest = null;
    if (fs.existsSync(manifestPath)) {
      try { priorManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (_) { priorManifest = null; }
    }
    const revisionChanged = Boolean(
      revisionHash &&
      priorManifest &&
      priorManifest.revisionHash &&
      priorManifest.revisionHash !== revisionHash
    );
    const shouldReplaceStale = revisionChanged || sourceKind === 'tailored-ast' || sourceKind === 'tailored-text';

    const docOpts = {
      ...(packData.template || (astMeta && astMeta.template && astMeta.template !== 'auto') ? { template: packData.template || astMeta.template } : {}),
      ...(packData.language || (astMeta && astMeta.language) ? { language: packData.language || astMeta.language } : {}),
      ...(packData.pageSize || (astMeta && astMeta.pageSize) ? { pageSize: packData.pageSize || astMeta.pageSize } : {})
    };
    let generatedPdfBuffer = null;
    const renderers = packData.artifacts ? {} : {
      cvDocx: () => DocGenerator.generateCvDocx(renderSource, docOpts),
      cvPdf: () => {
        generatedPdfBuffer = DocGenerator.generateCvPdf(renderSource, { ...docOpts, quiet: true });
        return generatedPdfBuffer;
      },
      ...(packData.includeHtml ? { cvHtml: () => Buffer.from(DocGenerator.generateCvHtml(renderSource, docOpts), 'utf8') } : {}),
      ...(packData.includeTxt ? { cvTxt: () => Buffer.from(DocGenerator.generatePlainTextAts(renderSource, docOpts), 'utf8') } : {}),
      ...(packData.includeJson && (sourceKind === 'tailored-ast' || sourceKind === 'tailored-text')
        ? {
            cvJson: () => {
              const serialized = JSON.stringify(renderSource, null, 2) + '\n';
              if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(serialized)) {
                throw new Error('GUARDRAIL_VIOLATION: Unresolved [CONFIRM] marker refused in CV JSON export.');
              }
              return Buffer.from(serialized, 'utf8');
            }
          }
        : {})
    };
    const names = packData.artifacts || {
      cvDocx: `CV_${slug}.docx`,
      cvPdf: `CV_${slug}.pdf`,
      ...(packData.includeHtml ? { cvHtml: `CV_${slug}.html` } : {}),
      ...(packData.includeTxt ? { cvTxt: `CV_${slug}.txt` } : {}),
      ...(packData.includeJson && (sourceKind === 'tailored-ast' || sourceKind === 'tailored-text') ? { cvJson: `CV_${slug}.json` } : {}),
      coverLetterDocx: `CoverLetter_${slug}.docx`
    };

    const ownedKeys = new Set(['cvDocx', 'cvPdf', 'cvHtml', 'cvTxt', 'cvJson']);
    const isManifestOwnedUnmodified = (key, filePath, fileName) => {
      const meta = priorManifest && priorManifest.artifacts && priorManifest.artifacts[key];
      if (!meta || meta.fileName !== fileName || !meta.sha256) return false;
      try {
        const curSha = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
        return curSha === meta.sha256;
      } catch (_) {
        return false;
      }
    };
    const manifestArtifacts = {};
    const cvKeptBlockers = [];
    for (const [key, name] of Object.entries(names)) {
      if (!name) {
        if (packData.artifacts && ownedKeys.has(key)) {
          const emptyMsg = `\`${key}\` was listed with an empty filename in explicit artifacts.`;
          artifactNotes.push(emptyMsg);
          cvKeptBlockers.push(emptyMsg);
        }
        continue;
      }
      const file = path.resolve(appDir, String(name));
      const exists = fs.existsSync(file);
      const canRegen = Boolean(renderers[key] && renderSource);
      if (!packData.artifacts && !renderSource && ownedKeys.has(key)) {
        // Explicit empty/no renderSource NEVER reuses stale CV files on disk,
        // and only deletes generator-owned unmodified files (preserves hand edits).
        if (exists && path.dirname(file) === path.resolve(appDir)) {
          if (isManifestOwnedUnmodified(key, file, name)) {
            try { fs.unlinkSync(file); } catch (_) {}
          } else {
            artifactNotes.push(`\`${name}\` appears hand-edited or unmanaged and was preserved on disk (not included in this pack).`);
          }
        }
        continue;
      }
      const priorMeta = priorManifest && priorManifest.artifacts && priorManifest.artifacts[key];
      const priorArtRev = priorMeta && priorMeta.revisionHash !== undefined
        ? priorMeta.revisionHash
        : (priorManifest && priorManifest.revisionHash) || null;
      const artifactRevisionChanged = Boolean(revisionHash && priorArtRev !== revisionHash);
      const shouldReplaceKey = shouldReplaceStale || artifactRevisionChanged;
      if (exists && !(canRegen && shouldReplaceKey)) {
        artifacts[key] = name;
        artifactHashes[key] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        // Never adopt hand-edited or unmanaged bytes as generator-owned in .pack-manifest.json.
        const unmodifiedOwned = isManifestOwnedUnmodified(key, file, name);
        const explicitUncertified = Boolean(packData.artifacts && ownedKeys.has(key) && (!unmodifiedOwned || revisionChanged || artifactRevisionChanged || !renderSource));
        if (ownedKeys.has(key) && (revisionChanged || artifactRevisionChanged || explicitUncertified)) {
          manifestArtifacts[key] = { fileName: name, sha256: null, revisionHash: null };
        } else if (priorMeta && priorMeta.fileName === name && priorMeta.sha256) {
          manifestArtifacts[key] = { fileName: name, sha256: priorMeta.sha256, revisionHash: priorArtRev };
        } else {
          manifestArtifacts[key] = { fileName: name, sha256: null, revisionHash: null };
        }
        if (renderers[key]) {
          artifactNotes.push(`\`${name}\` already existed and was kept as is. Delete it and rebuild this pack to regenerate it from the dossier.`);
          if (ownedKeys.has(key) && !unmodifiedOwned) {
            cvKeptBlockers.push(`\`${name}\` already existed with unverified manual/external edits and was kept as is (not regenerated from verified draft). Delete it and rebuild to certify this pack.`);
          }
        } else if (explicitUncertified) {
          const keptMsg = !renderSource
            ? `\`${name}\` was supplied via explicit artifacts with no verified CV source (e.g., empty claimsUsed). Provide a verified draft or claimsUsed list to certify this pack.`
            : revisionChanged
              ? `\`${name}\` was supplied via explicit artifacts from an older revision (stale CV bytes not regenerated from current verified draft). Remove the override or regenerate from verified draft to certify this pack.`
              : `\`${name}\` was supplied via explicit artifacts with unverified or unmanaged CV bytes (not generated from verified draft). Remove the override or regenerate from verified draft to certify this pack.`;
          artifactNotes.push(keptMsg);
          cvKeptBlockers.push(keptMsg);
        }
      } else if (canRegen) {
        if (exists && ownedKeys.has(key) && !isManifestOwnedUnmodified(key, file, name)) {
          // Hand-edited or unmanaged file: never overwrite or unlink on rebuild/failure, and block readiness.
          artifacts[key] = name;
          artifactHashes[key] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
          manifestArtifacts[key] = (priorMeta && priorMeta.fileName === name)
            ? { fileName: name, sha256: priorMeta.sha256 || null, revisionHash: priorArtRev }
            : { fileName: name, sha256: null, revisionHash: null };
          const keptMsg = `\`${name}\` already existed with unverified manual/external edits and was kept as is (not regenerated from verified draft). Delete it and rebuild to certify this pack.`;
          artifactNotes.push(keptMsg);
          cvKeptBlockers.push(keptMsg);
          continue;
        }
        try {
          const buf = renderers[key]();
          fs.writeFileSync(file, buf);
          artifacts[key] = name;
          const newSha = crypto.createHash('sha256').update(buf).digest('hex');
          artifactHashes[key] = newSha;
          manifestArtifacts[key] = { fileName: name, sha256: newSha, revisionHash };
        } catch (err) {
          if (/GUARDRAIL_VIOLATION/i.test(String(err && err.message))) {
            throw err;
          }
          if (exists && shouldReplaceStale && isManifestOwnedUnmodified(key, file, name)) {
            try { fs.unlinkSync(file); } catch (_) {}
          }
          artifactNotes.push(`\`${name}\` was NOT generated: ${err.message}`);
        }
      } else if (packData.artifacts) {
        const missMsg = `\`${name}\` was listed for this pack but does not exist on disk.`;
        artifactNotes.push(missMsg);
        if (ownedKeys.has(key)) cvKeptBlockers.push(missMsg);
      }
    }
    if (!packData.artifacts && !renderSource) {
      if (dossier && dossier.candidate && dossier.candidate.name && used.length === 0) {
        artifactNotes.push('No CV was generated: provide a verified tailored CV draft (`tailoredCv` / `cvText`) or explicit non-empty `claimsUsed` list (empty selection never dumps the entire dossier).');
      } else {
        artifactNotes.push('No CV was generated: no dossier with a candidate name was available. Create `dossier.json` (setup skill), then rebuild this pack.');
      }
    }
    if (!packData.artifacts && !artifacts.coverLetterDocx) {
      artifactNotes.push(`No cover letter file yet. Rebuild this pack with the verified letter in \`cover_letter_text\` to create \`${names.coverLetterDocx}\`.`);
    }

    // Clean up obsolete generator-owned unmodified CV artifacts from prior manifests
    if (!packData.artifacts && priorManifest && priorManifest.artifacts && typeof priorManifest.artifacts === 'object') {
      for (const [k, meta] of Object.entries(priorManifest.artifacts)) {
        if (!ownedKeys.has(k)) continue;
        const oldName = meta && meta.fileName;
        if (!oldName || (artifacts[k] && artifacts[k] === oldName)) continue;
        const oldFile = path.resolve(appDir, String(oldName));
        if (path.dirname(oldFile) === path.resolve(appDir) && fs.existsSync(oldFile) && isManifestOwnedUnmodified(k, oldFile, oldName)) {
          try { fs.unlinkSync(oldFile); } catch (_) {}
        }
      }
    }

    // Write pack manifest recording newly generated SHAs even if a sibling blocked (prevents alternating delete loops).
    if (Object.keys(artifacts).length > 0 && revisionHash) {
      try {
        fs.writeFileSync(manifestPath, JSON.stringify({
          schemaVersion: '1.0',
          revisionHash: cvKeptBlockers.length === 0 ? revisionHash : ((priorManifest && priorManifest.revisionHash) || null),
          sourceKind,
          claimsUsed: resolvedClaimsUsed,
          artifacts: manifestArtifacts,
          updatedAt: new Date().toISOString()
        }, null, 2) + '\n', 'utf8');
      } catch (_) {}
    } else if (!renderSource && cvKeptBlockers.length === 0 && fs.existsSync(manifestPath)) {
      try { fs.unlinkSync(manifestPath); } catch (_) {}
    }

    return { artifacts, artifactNotes, cvKeptBlockers, revisionHash, sourceKind, artifactHashes, claimsUsed: resolvedClaimsUsed, astMeta, generatedPdfBuffer };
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
      if (mapping.hidden === true || String(mapping.hidden).trim().toLowerCase() === 'true') {
        throw new Error(`SAFETY_GATE_VIOLATION: Hidden field disallowed in pre-fill mapping: "${mapping.selector || mapping.field || ''}"`);
      }
      const mType = normalizeGuardText(mapping.type || '').toLowerCase();
      if (!ALLOWED_PREFILL_TYPES.has(mType)) {
        throw new Error(`SAFETY_GATE_VIOLATION: Disallowed pre-fill action type "${mapping.type}" (only text|select permitted)`);
      }
      const sel = String(mapping.selector || '');
      if (!sel.trim()) {
        throw new Error('SAFETY_GATE_VIOLATION: Empty selector in pre-fill mapping');
      }
      if (isBlockedFieldOrLabel(mapping)) {
        throw new Error(`SAFETY_GATE_VIOLATION: Pre-fill plan targets blocked selector: "${sel}"`);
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
    const { evaluateApplicationReadiness, getEffectiveDraftHash, hashMatchesDraft } = require('../guardrails/readiness');
    const verification = app && app.verification ? app.verification : null;
    const reviewVerdict = app && app.review
      ? { verdict: app.review.verdict, overallScore: app.review.score }
      : null;
    const currentHash = app ? getEffectiveDraftHash(app) : null;
    const verHashMissing = Boolean(currentHash && verification && !verification.draftHash);
    const revHashMissing = Boolean(currentHash && app && app.review && !app.review.draftHash);
    const verHashMismatch = Boolean(currentHash && verification && verification.draftHash && !hashMatchesDraft(verification.draftHash, app));
    const revHashMismatch = Boolean(currentHash && app && app.review && app.review.draftHash && !hashMatchesDraft(app.review.draftHash, app));
    // Fail closed: `status === 'ready'` alone never bypasses missing/mismatched hashes or verification.
    const readiness = app ? evaluateApplicationReadiness({ jobs: job ? { [job.id || app.jobId]: job } : {}, applications: { [app.jobId || (job && job.id) || '']: app } }, app.jobId || (job && job.id) || '') : { ok: false, reasons: [] };
    const ready = Boolean(readiness.ok && !verHashMismatch && !revHashMismatch && !verHashMissing && !revHashMissing);
    return { verification, reviewVerdict, ready, verHashMismatch, revHashMismatch, verHashMissing, revHashMissing };
  }

  /**
   * Gate shared by the MCP tool and the CLI. Throws when the job's recorded
   * verification failed (rule 3: no pack on a rejected draft); otherwise lists
   * what is not yet recorded as passed.
   */
  static submissionBlockers(recorded) {
    const { verification, reviewVerdict, ready, verHashMismatch, revHashMismatch, verHashMissing, revHashMissing } = recorded || {};
    if (verification && verification.passed !== true) {
      throw new Error('GUARDRAIL_VIOLATION: Claim verification FAILED for this job. Fix the draft, re-run crew_verify_draft with job_id until it passes, then build the pack.');
    }
    if (verHashMismatch || revHashMismatch) {
      return ['Recorded verification/review hash does not match the current draft: re-run crew_verify_draft and crew_blind_review.'];
    }
    if (verHashMissing || revHashMissing) {
      return ['Recorded verification/review is missing draftHash binding: re-run crew_verify_draft and crew_blind_review.'];
    }
    if (ready) return [];
    const blockers = [];
    if (!verification) blockers.push('Claim verification is not recorded for this job: run crew_verify_draft with job_id.');
    if (!reviewVerdict || reviewVerdict.verdict !== 'APPROVE') {
      blockers.push('Blind review is not recorded as APPROVE for this job: run crew_blind_review, then crew_review_record with job_id.');
    }
    if (blockers.length === 0) {
      blockers.push('Application draft or matching draftHash binding is missing: regenerate draft and re-run verification/review.');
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
    const screeningFailed = Boolean(
      screeningAnswers &&
      screeningAnswers.verification &&
      screeningAnswers.verification.passed === false
    );
    const effectiveVerification = screeningFailed
      ? { passed: false, violations: screeningAnswers.verification.violations || [] }
      : verification;
    // Never report a gate as passed unless its result was recorded and passed.
    const verifierLabel = !effectiveVerification ? 'NOT RUN'
      : (effectiveVerification.passed === true ? 'PASSED'
        : 'FAILED (' + (effectiveVerification.violationsCount || (effectiveVerification.violations || []).length) + ' violations)');
    const reviewLabel = reviewVerdict && reviewVerdict.verdict ? String(reviewVerdict.verdict) : 'NOT RUN';
    const fmtScore = (v) => (typeof v === 'number' && Number.isFinite(v) ? v + ' / 5.0' : 'n/a');

    lines.push(`# Stage 7 Apply Pack: ${company} — ${roleTitle}`);
    if (packData.jobId) lines.push(`<!-- jobId: ${String(packData.jobId).replace(/[\r\n<>-]/g, '_')} -->`);
    lines.push('');
    const blockers = Array.isArray(packData.blockers) ? [...packData.blockers] : [];
    if (screeningFailed) {
      const msg = 'Screening motivation failed claim verification and was withheld; fix dossier/summary before submitting.';
      if (!blockers.includes(msg)) blockers.push(msg);
    }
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
    if (listed.cvHtml) lines.push(`- **CV (HTML)**: \`${listed.cvHtml}\``);
    if (listed.cvTxt) lines.push(`- **CV (ATS TXT)**: \`${listed.cvTxt}\``);
    if (listed.cvJson) lines.push(`- **CV (JSON AST)**: \`${listed.cvJson}\``);
    if (listed.coverLetterDocx) lines.push(`- **Cover Letter (DOCX)**: \`${listed.coverLetterDocx}\``);
    if (packData.revisionHash) lines.push(`- **Revision Hash**: \`${packData.revisionHash}\``);
    if (packData.sourceKind) lines.push(`- **Render Source**: \`${packData.sourceKind}\``);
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
      lines.push(`- **Relocation**: ${orMissing(screeningAnswers.relocation)}`);
      if (screeningAnswers.customMotivation) {
        lines.push(`- **Motivation / Why this role?**: ${screeningAnswers.customMotivation}`);
      }
      if (screeningAnswers.verification) {
        const svPassed = screeningAnswers.verification.passed === true;
        const svCount = Array.isArray(screeningAnswers.verification.violations) ? screeningAnswers.verification.violations.length : 0;
        lines.push(`- **Screening Claim Verification**: ${svPassed ? 'PASSED' : `FAILED (${svCount} violation(s) — motivation withheld)`}`);
      }
      if (screeningAnswers.voiceAudit) {
        lines.push(`- **Screening Voice Audit**: ${screeningAnswers.voiceAudit.issueCount || 0} issue(s) flagged`);
      }
      if (Array.isArray(screeningAnswers.confirmRequired) && screeningAnswers.confirmRequired.length > 0) {
        lines.push('- **Candidate Confirmation Required**:');
        for (const item of screeningAnswers.confirmRequired) {
          lines.push(`  - \`${item.tag || '[CONFIRM]'}\` **${item.field}**: ${item.reason}`);
        }
      }
    }
    lines.push('');

    // Section 6: Attended Pre-Fill Plan & Safety Gate
    const isBlocked = blockers.length > 0;
    lines.push('## 6. Attended Browser Pre-Fill Instructions');
    lines.push('> **SAFETY GATE ACTIVE**: Automation stops strictly before final submission.');
    if (isBlocked) {
      lines.push('- **Automation State**: `blocked`');
      lines.push('- **Remaining Human Action**: Resolve the blockers listed above and re-verify before submitting.');
    } else {
      lines.push('- **Automation State**: `ready-to-submit`');
      lines.push('- **Remaining Human Action**: Human candidate must review form fields, attach tailored CV, and click final Submit button.');
    }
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
    const baseSlug = `${toSlug(company)}_${toSlug(roleTitle)}`;
    let slug = baseSlug;
    let appDir = path.join(workspaceDir, 'applications', slug);
    const jobId = packData.jobId ? String(packData.jobId).trim() : '';
    if (jobId && fs.existsSync(path.join(appDir, 'apply-pack.md'))) {
      try {
        const existing = fs.readFileSync(path.join(appDir, 'apply-pack.md'), 'utf8');
        const sanitizedJobId = String(jobId).replace(/[\r\n<>-]/g, '_');
        if (existing.includes('<!-- jobId:') && !existing.includes(`<!-- jobId: ${sanitizedJobId} -->`)) {
          const suffix = String(jobId).replace(/[^A-Za-z0-9_-]/g, '').slice(-8) || 'alt';
          slug = `${baseSlug}_${suffix}`;
          appDir = path.join(workspaceDir, 'applications', slug);
        }
      } catch (_) {}
    }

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
    const finalBlockers = Array.isArray(packData.blockers) ? [...packData.blockers] : [];
    const { artifacts, artifactNotes, cvKeptBlockers = [], revisionHash, sourceKind, artifactHashes, claimsUsed: resolvedClaimsUsed, astMeta, generatedPdfBuffer } = ApplyPackGenerator.renderArtifacts(appDir, slug, dossier, { ...packData, company });
    // An unsaved letter, hand-edited CV kept unregenerated, failed screening check, missing CV artifact, or hard page-limit breach is a blocker.
    if (letterKept) {
      artifactNotes.push(letterKept);
      finalBlockers.push(letterKept);
    }
    for (const cb of cvKeptBlockers) {
      if (!finalBlockers.includes(cb)) finalBlockers.push(cb);
    }
    const screeningAnswers = packData.screeningAnswers || {};
    if (screeningAnswers.verification && screeningAnswers.verification.passed === false) {
      const msg = 'Screening motivation failed claim verification and was withheld; fix dossier/summary before submitting.';
      if (!finalBlockers.includes(msg)) finalBlockers.push(msg);
    }
    if (!artifacts.cvDocx && !artifacts.cvPdf) {
      const noCvMsg = 'No verified CV artifact was generated for this apply pack.';
      if (!finalBlockers.includes(noCvMsg)) finalBlockers.push(noCvMsg);
    }

    // Hard page-limit enforcement (never auto-trims; blocks pack if > hardLimit)
    const statedLimit = packData.statedPageLimit ?? (astMeta && astMeta.statedPageLimit) ?? null;
    const destination = packData.destination || (astMeta && astMeta.destination) || undefined;
    const market = packData.market || (astMeta && astMeta.market) || undefined;
    let pagePolicyResult = null;
    if (statedLimit !== null || destination || packData.userPageLimit !== undefined) {
      const { resolvePageLengthPolicy, evaluatePageLength } = require('./page-length-policy');
      const policy = resolvePageLengthPolicy({ statedPageLimit: statedLimit, destination, market, userPageLimit: packData.userPageLimit });
      if (policy.hardLimit !== null) {
        let measuredPages = Number.isFinite(Number(packData.renderedPages)) && Number(packData.renderedPages) >= 1
          ? Math.floor(Number(packData.renderedPages))
          : null;
        if (measuredPages === null) {
          let pdfBufToMeasure = generatedPdfBuffer;
          if (!pdfBufToMeasure && artifacts.cvPdf) {
            const existingPdfPath = path.resolve(appDir, String(artifacts.cvPdf));
            if (path.dirname(existingPdfPath) === path.resolve(appDir) && fs.existsSync(existingPdfPath)) {
              try { pdfBufToMeasure = fs.readFileSync(existingPdfPath); } catch (_) {}
            }
          }
          if (pdfBufToMeasure) {
            const matches = pdfBufToMeasure.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g);
            if (matches && matches.length > 0) measuredPages = matches.length;
          }
        }
        if (measuredPages === null) {
          finalBlockers.push(`PAGE_LIMIT_UNVERIFIED: Hard page limit (${policy.hardLimit}p, ${policy.hardLimitSource}) requires measured PDF page count.`);
        } else {
          pagePolicyResult = evaluatePageLength({ renderedPages: measuredPages }, policy);
          for (const b of pagePolicyResult.blockers) {
            finalBlockers.push(`${b.code}: ${b.message}`);
          }
        }
      }
    }

    const fullPackData = {
      company,
      roleTitle,
      jobUrl: packData.jobUrl || '',
      jobId: jobId || '',
      matchScore: packData.matchScore,
      artifacts,
      artifactNotes,
      revisionHash,
      sourceKind,
      claimsUsed: (Array.isArray(resolvedClaimsUsed) && resolvedClaimsUsed.length > 0) ? resolvedClaimsUsed : (packData.claimsUsed || []),
      reviewVerdict: packData.reviewVerdict || null,
      verification: packData.verification || null,
      blockers: finalBlockers,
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
      artifactNotes,
      revisionHash,
      sourceKind,
      artifactHashes,
      blockers: finalBlockers,
      pagePolicyResult
    };
  }
}

module.exports = {
  ApplyPackGenerator,
  PREFILL_RECIPES,
  ALLOWED_PREFILL_TYPES,
  matchPrefillRecipe,
  splitFullName,
  normalizeGuardText,
  isBlockedFieldOrLabel
};
