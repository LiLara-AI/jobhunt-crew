'use strict';

/**
 * JobHunt Crew — Application pack and attended form pre-fill
 *
 * Writes applications/<company>-<role>/ with CV.pdf, CV.docx, Letter.docx and notes.md.
 * The files are always written: anything the user never said is left out and reported.
 * The pre-fill plan stops before Submit; a human presses it.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DocGenerator } = require('./doc-generator');
const { chooseFormat, explainFormat } = require('./cv-format');
const { isConfirmedCandidateField } = require('./verify-claims');
const { hasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');
const { checkFacts, mustFix, repairDocument, repairText, stripTags, contentStems } = require('./fact-check');
const { findWeakSpots } = require('./cv-strength');
const { answerTable, requiredGaps } = require('./answer-table');
const { rightAnswer, noticeAnswer, moveAnswer } = require('./form-answers');
const { addSaved } = require('./saved-details');
const { cvLanguage } = require('./cv-labels');
const { normalizeTailoredCvDocument, parseDraftTextToCvDocument, documentFromDossier, stripClaimTagsForRender } = require('./cv-document');
const { resolvePlace, countryCode } = require('../discovery/places');

// Dossier each pre-fill plan was built from, so writeApplyPack can render the CV
// for callers that pass the plan but not the dossier (MCP server, CLI).
const PLAN_DOSSIERS = new WeakMap();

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
function confirmedFormFacts(candidate, preferences = {}, job = {}, language = 'en') {
  const safe = { ...(candidate || {}) };
  for (const [field, statusKey] of Object.entries(FORM_FACT_STATUS_KEYS)) {
    // A bracketed name is the dossier's own "[Candidate Name]" placeholder.
    const isPlaceholder = field === 'name' && /^\[.*\]$/.test(String(safe.name || '').trim());
    if (safe[field] && (isPlaceholder || !isConfirmedCandidateField(safe, safe[field], statusKey))) safe[field] = '';
  }
  if (!isConfirmedCandidateField(safe, 'stated', 'noticePeriodStatus')) safe.noticePeriodDays = null;
  if (safe.salaryFloor && hasConfirmMarker(safe.salaryFloor)) safe.salaryFloor = undefined;
  const p = preferences || {};
  const where = String(job.location || job.country || '');
  const jobPlace = resolvePlace(where);
  // By place, not by spelling: a floor saved for دبي is the one for a job in Dubai.
  const here = v => { if (!v) return false; const p = resolvePlace(v); return where.toLowerCase().includes(String(v).toLowerCase()) || (p.cities.length > 0 && jobPlace.cities.length > 0 ? p.cities.some(c => jobPlace.cities.includes(c)) : p.countries.some(c => jobPlace.countries.includes(c))); };
  const rights = Array.isArray(p.workRights) ? p.workRights.filter(w => w && w.country && w.status) : [];
  const own = rights.filter(w => here(w.country));
  // The entry for the country of the job says it best; a list of other countries only names them.
  const right = own.length === 1 ? own[0] : rights.length === 1 ? rights[0] : null;
  const codeOf = v => countryCode(String(v || '')) || resolvePlace(String(v || '')).countries[0] || '';
  // A permit without a country is the one of the country they live in.
  const livesIn = codeOf(safe.location);
  const fromEntry = right ? rightAnswer(right.status, codeOf(right.country), language) : '';
  if (safe.workAuthorization) safe.workAuthorization = rightAnswer(safe.workAuthorization, codeOf(right && right.country) || livesIn, language) || fromEntry;
  else if (rights.length) safe.workAuthorization = right ? fromEntry : (own.length ? own : rights).map(w => `${w.country}: ${w.status}`).join('; ');
  const floors = Array.isArray(p.salaryFloors) ? p.salaryFloors.filter(f => f && Number(f.amount) > 0) : [];
  if (!safe.salaryFloor && floors.length) {
    const f = floors.find(x => here(x.place)) || floors[0];
    safe.salaryFloor = { currency: f.currency, minimumBase: Number(f.amount), disclosurePolicy: 'mandatory_only' };
  }
  // Their own words first: "two months to the end of a month" is not "60 days".
  const noticeWords = typeof p.noticePeriod === 'string' && !hasConfirmMarker(p.noticePeriod) ? p.noticePeriod.trim() : '';
  const noticeDays = Number.isFinite(safe.noticePeriodDays) ? safe.noticePeriodDays : typeof p.noticePeriod === 'number' ? p.noticePeriod : null;
  safe.noticeText = noticeAnswer(noticeWords, noticeDays, language);
  if (!safe.relocationPreference && p.relocation && !hasConfirmMarker(p.relocation)) safe.relocationPreference = typeof p.relocation === 'boolean' ? 'Yes' : String(p.relocation);
  return safe;
}

// "Ready to move to Al Khobar", said in the chat.
const WILLING = "(?:(?<!not )(?:ready|willing|happy|able|open|prepared|glad) to|would(?: like to| love to)?|will|can|could|wants? to|no problem to)";
const MOVE_RE = new RegExp(`\\b${WILLING} (?:relocate|mov(?:e|ing))(?=\\s*(?:$|[.,;]|(?:to|for|if|when|anywhere|there|abroad|within|with)\\b))|\\bopen to (?:relocation|relocating|moving (?:to|for))|\\brelocation (?:is )?(?:ok|okay|fine|possible|no problem|welcome)\\b|(?:مستعد(?:ة)?|أقدر|ممكن|موافق(?:ة)?|أستطيع|يمكنني) (?:لل|ل|على ال|أ|ال)?(?:انتقال|لانتقال|نتقل|نقل)`, 'iu');

class ApplyPackGenerator {
  /**
   * Generates screening answers respecting the candidate's salary policy.
   * Every statement comes from the dossier; nothing is assumed about the candidate's field.
   */
  static generateScreeningAnswers(dossier, jobRecord = {}, options = {}) {
    const language = options.language === 'ar' ? 'ar' : 'en';
    const candidate = confirmedFormFacts(dossier.candidate, dossier.preferences, jobRecord, language);
    if (!candidate.relocationPreference) {
      const said = [...(options.facts || []), ...(Array.isArray(dossier.facts) ? dossier.facts : [])].map(f => String((f && f.text) || f || '')).find(f => MOVE_RE.test(f) && !hasConfirmMarker(f));
      if (said) candidate.relocationPreference = said.trim();
    }
    const isFromHome = /^\s*(?:remote|home ?office|عن بعد|télétravail|teletrabajo)/iu.test(String(jobRecord.location || ''));
    candidate.relocationPreference = moveAnswer(candidate.relocationPreference, candidate.location, jobRecord.location, language);
    const floor = candidate.salaryFloor || { currency: 'SAR', minimumBase: 0, disclosurePolicy: 'mandatory_only' };
    const currency = floor.currency || 'SAR';
    const minBase = floor.minimumBase ? floor.minimumBase.toLocaleString() : '';
    const policy = floor.disclosurePolicy || 'mandatory_only';

    let salaryAnswer = '';
    if (policy === 'negotiable_placeholder') {
      salaryAnswer = 'Negotiable / Open to competitive market compensation.';
    } else if (!minBase) {
      salaryAnswer = 'Leave blank if optional. If the field is mandatory, decide the figure yourself.';
    } else if (policy === 'mandatory_only' || policy === 'leave_blank_if_optional') {
      salaryAnswer = `Leave blank if optional. If a figure is mandatory, use the upper part of the posting's range, or a figure above your own minimum, ${minBase} (${currency}). Keep that minimum to yourself.`;
    } else {
      salaryAnswer = `${minBase} ${currency} / month base minimum.`;
    }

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
    if (!candidate.noticeText) {
      confirmRequired.push({ field: 'noticePeriod', tag: '[CONFIRM]', reason: 'Notice period is missing from dossier.' });
    }
    if (!minBase) {
      confirmRequired.push({ field: 'salaryExpectations', tag: '[CONFIRM]', reason: 'Salary floor is missing from dossier.' });
    }
    if (isFromHome) { /* nobody moves for a job done from home */ } else if (candidate.relocationPreference === undefined || candidate.relocationPreference === null || String(candidate.relocationPreference).trim() === '') {
      confirmRequired.push({ field: 'relocation', tag: '[CONFIRM]', reason: 'Relocation preference is not specified in dossier.' });
    }

    return {
      workAuthorization: candidate.workAuthorization || '',
      noticePeriod: candidate.noticeText,
      salaryExpectations: salaryAnswer,
      relocation: candidate.relocationPreference || '',
      confirmRequired
    };
  }

  /**
   * Builds the allowlist-first attended browser pre-fill plan for Chrome DevTools MCP.
   * Safety invariant: Only `type: 'text' | 'select'` allowed on HTTPS allowlisted hosts; never clicks submit.
   */
  static buildPreFillPlan(jobRecord, dossier) {
    const recorded = dossier.candidate || {};
    const candidate = confirmedFormFacts(recorded, dossier.preferences, jobRecord);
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
   * Writes CV.pdf, CV.docx, Letter.pdf, Letter.docx and notes.md as drafted; a second language of the same job beside the first. Always writes; never blocks.
   * `improve` says what would make the CV stronger; `notSaid` names details the profile does not hold, for the assistant.
   *
   * @param {string} workspaceDir
   * @param {string} company
   * @param {string} roleTitle
   * @param {Object} packData { dossier, tailoredCv | cvText | claimsUsed, coverLetterText, notes, jobId, jobUrl,
   *   jobDescription, template, language, pageSize, statedPageLimit, destination, market, screeningAnswers, preFillPlan }
   * @returns {{ status: 'ready'|'ready-with-fixes', dir: string, files: Object, improve: Object[], fixes: Object[], notSaid: Object[], warnings: Object[], messages: string[] }}
   */
  static writeApplyPack(workspaceDir, company, roleTitle, packData = {}) {
    const dossier = packData.dossier || PLAN_DOSSIERS.get(packData.preFillPlan) || { candidate: {}, claims: [] };
    const job = { company, title: roleTitle, location: packData.jobLocation, description: packData.jobDescription };
    const messages = [];

    // 1. The CV: the tailored draft, or a plain one from the profile when none was written.
    const docOptions = { template: packData.template, language: packData.language, pageSize: packData.pageSize, jobId: packData.jobId };
    let doc;
    if (packData.tailoredCv && typeof packData.tailoredCv === 'object') doc = normalizeTailoredCvDocument(packData.tailoredCv, dossier, { ...docOptions, preserveUnconfirmed: true });
    else if (typeof packData.cvText === 'string' && packData.cvText.trim()) doc = parseDraftTextToCvDocument(packData.cvText, dossier, docOptions);
    else {
      doc = documentFromDossier(dossier, { ...docOptions, claimsUsed: packData.claimsUsed });
      messages.push('This CV was built from the saved profile as it is. It is not tailored to this job yet.');
    }
    const hasContent = Boolean((doc.experience || []).length || (doc.sections || []).some(x => x.items.length) || (doc.summary && doc.summary.text) || (doc.skillGroups || []).length || (doc.education || []).length);
    if (!hasContent) messages.splice(0, messages.length, 'There is no profile to write a CV from yet. Tell me about your work, or give me your present CV.');
    const language = packData.language || doc.language || 'en';
    const cvCheck = checkFacts({ dossier, facts: packData.facts, draft: doc, job });
    const cleanDoc = normalizeTailoredCvDocument(stripClaimTagsForRender(repairDocument(doc, mustFix(cvCheck.blocks), dossier)), dossier, { language });
    // What the user asked for stands; the career decides the rest.
    const withSaved = addSaved(cleanDoc, dossier, (packData.tailoredCv || {}).languages);
    cleanDoc.skillGroups = withSaved.doc.skillGroups;
    const userPages = packData.userPageLimit || cleanDoc.pages;
    const limits = { statedPageLimit: packData.statedPageLimit || cleanDoc.statedPageLimit, destination: packData.destination || cleanDoc.destination, market: packData.market };
    const format = chooseFormat(cleanDoc, job, { ...limits, template: wantedLook(cleanDoc.template, dossier), pageSize: cleanDoc.pageSize, order: cleanDoc.order, level: cleanDoc.level, pages: userPages, language });
    Object.assign(cleanDoc, { order: format.order, headings: format.headings });
    // The room for each job follows what is known about it, as crew_list_cv_templates plans it before the writing.
    if (Array.isArray(dossier.employers) && dossier.employers.length) format.jobs = chooseFormat(dossier, { title: roleTitle, location: packData.jobLocation }, { language, level: cleanDoc.level, pages: userPages }).jobs;

    // 2. The letter.
    const rawLetter = String(packData.coverLetterText || '').trim();
    const letterCheck = rawLetter ? checkFacts({ dossier, facts: packData.facts, draft: rawLetter, job }) : { blocks: [], warnings: [] };
    const letter = rawLetter ? repairText(stripTags(rawLetter), mustFix(letterCheck.blocks)) : '';

    // 3. The files.
    const appDir = packFolder(workspaceDir, company, roleTitle, packData.jobId);
    const slug = path.basename(appDir);
    const recordPath = path.join(appDir, '.pack.json');
    let record = {};
    try { record = JSON.parse(fs.readFileSync(recordPath, 'utf8')); } catch (_) { /* first build */ }
    const written = { ...(record.files || {}) };
    const files = {};
    // One job, two languages: the first keeps the plain names, the other carries its code ("CV-ar.pdf").
    const main = record.language || (fs.existsSync(path.join(appDir, 'CV.docx')) ? languageOfFile(path.join(appDir, 'CV.docx')) : '') || cvLanguage(language);
    const suffix = cvLanguage(language) === main ? '' : `-${cvLanguage(language)}`;
    const letterLanguage = hasArabic(letter) ? 'ar' : cvLanguage(language) === 'ar' ? 'en' : cvLanguage(language);
    const letterSuffix = letterLanguage === main ? '' : `-${letterLanguage}`;
    const noteKey = suffix || 'main';
    const letters = { ...(record.letters || {}) };
    const save = (name, buffer) => {
      const target = path.join(appDir, name);
      if (fs.existsSync(target) && sha256(fs.readFileSync(target)) !== written[name]) {
        // The user changed this file by hand: theirs is kept beside the new one.
        const { name: base, ext } = path.parse(name);
        let n = 1;
        while (fs.existsSync(path.join(appDir, `${base} (your version ${n})${ext}`))) n++;
        fs.renameSync(target, path.join(appDir, `${base} (your version ${n})${ext}`));
        messages.push(`You had changed ${name}. Your copy is kept as "${base} (your version ${n})${ext}".`);
      }
      fs.writeFileSync(target, buffer);
      written[name] = sha256(buffer);
      files[name] = target;
    };
    const fit = !hasContent ? { options: {} } : DocGenerator.fitCv(cleanDoc, { template: format.template, look: format.look, language, pageSize: format.pageSize, minPages: format.pages.min });
    if (hasContent) save(`CV${suffix}.docx`, DocGenerator.generateCvDocx(cleanDoc, fit.options));
    if (!hasContent) { /* nothing to print */ } else if (fit.pdf) save(`CV${suffix}.pdf`, fit.pdf);
    else {
      try {
        save(`CV${suffix}.pdf`, DocGenerator.generateCvPdf(cleanDoc, { ...fit.options, quiet: true, browser: false }));
        messages.push('CV.pdf was made without Chrome or Edge, so it looks plainer than CV.docx.');
      } catch (_) {
        messages.push('CV.pdf needs Chrome or Edge on this computer. Open CV.docx and save it as PDF.');
      }
    }
    if (letter) {
      const place = packData.jobLocation || '';
      // The look of the CV, unless that runs the other way: an English letter beside an Arabic CV is an English letter.
      const isArLetter = letterLanguage === 'ar';
      const isSameWay = (cvLanguage(language) === 'ar') === isArLetter;
      const look = isSameWay ? fit.options : { pageSize: format.pageSize, template: isArLetter ? 'arabic-rtl' : 'executive-modern' };
      const ownName = (dossier.candidate || {}).name;
      const writer = !isSameWay && ownName && hasArabic(ownName) === isArLetter ? { name: ownName, contact: { ...cleanDoc.candidate.contact, location: hasArabic((dossier.candidate || {}).location || '') === isArLetter ? (dossier.candidate || {}).location : '' } } : cleanDoc.candidate;
      // A letter written with the CV of the other language is another letter: the first one stays.
      const before = (record.letters || {})[letterLanguage];
      if (before && before.cv !== noteKey && before.text !== sha256(letter)) {
        for (const ext of ['.docx', '.pdf']) {
          const old = path.join(appDir, `Letter${letterSuffix}${ext}`);
          if (!fs.existsSync(old)) continue;
          let n = 1;
          while (fs.existsSync(path.join(appDir, `Letter${letterSuffix} (earlier ${n})${ext}`))) n++;
          fs.renameSync(old, path.join(appDir, `Letter${letterSuffix} (earlier ${n})${ext}`));
          if (ext === '.docx') messages.push(`There was already a letter in this language for the job. It is kept as "Letter${letterSuffix} (earlier ${n})".`);
        }
      }
      letters[letterLanguage] = { cv: noteKey, text: sha256(letter) };
      const options = { ...look, language: letterLanguage, title: [writer.name, roleTitle].filter(Boolean).join(' – '), letter: { title: roleTitle, country: countryCode(place) || countryCode(String(place).split(/[,،]/).pop()) || resolvePlace(`${place} ${format.country || ''}`).countries[0] || format.country || '' } };
      save(`Letter${letterSuffix}.docx`, DocGenerator.generateLetterDocx(letter, writer, options));
      const pdf = DocGenerator.generateLetterPdf(letter, writer, options);
      if (pdf) save(`Letter${letterSuffix}.pdf`, pdf);
      else messages.push('The letter is there as a Word file only: a PDF needs Chrome or Edge on this computer.');
    }

    const pages = fit.pages || null;
    const limit = format.pages.hardLimit;
    if (limit && pages && pages > limit) messages.push(`${limit === userPages ? 'You asked for' : 'The employer asks for'} ${limit} page(s) and this CV has ${pages}. Remove the least relevant lines.`);

    // 4. One short page of notes for the user.
    const found = [...cvCheck.blocks, ...letterCheck.blocks.map(b => ({ ...b, where: 'letter' }))];
    const fixes = mustFix(found);
    const notSaid = found.filter(b => !fixes.includes(b));
    const warnings = [...cvCheck.warnings, ...letterCheck.warnings.map(w => ({ ...w, where: 'letter' }))];
    const table = answerTable({ job, doc: hasContent ? cleanDoc : null, dossier, facts: packData.facts });
    // A second save without notes keeps the ones written before.
    const hasNotes = packData.notes && Object.values(packData.notes).flat().some(Boolean);
    const notes = hasNotes ? packData.notes : ((record.notes || {})[noteKey] || {});
    const openNeeds = requiredGaps(table, job).slice(0, 8);
    save(`notes${suffix}.md`, Buffer.from(composeNotes({ ...packData, company, roleTitle, language, doc: cleanDoc, fixes, messages, notes, openNeeds }), 'utf8'));
    // Adverts disappear, and the interview comes weeks later.
    const advert = String(packData.jobDescription || '').trim();
    if (advert.length > 200) save('Posting.md', Buffer.from(`# ${roleTitle}, ${company}\n${packData.jobUrl ? `\n${packData.jobUrl}\n` : ''}\nSaved on ${new Date().toISOString().slice(0, 10)}\n\n${advert}\n`, 'utf8'));
    fs.writeFileSync(recordPath, JSON.stringify({ jobId: packData.jobId || null, language: main, job: { company, title: roleTitle, location: packData.jobLocation || '' }, files: written, letters, notes: { ...(record.notes || {}), [noteKey]: notes }, cv: { ...(record.cv || {}), [noteKey]: readable(cleanDoc) } }, null, 2) + '\n', 'utf8');

    return {
      status: fixes.length ? 'ready-with-fixes' : 'ready',
      dir: appDir,
      slug,
      filePath: files[`notes${suffix}.md`],
      relativePath: path.join('applications', slug, `notes${suffix}.md`),
      files,
      pages,
      lastPageFill: fit.lastPageFill === undefined ? null : fit.lastPageFill,
      format: { template: format.template, pageSize: format.pageSize, level: format.level, order: format.order, pages: { min: format.pages.min, max: format.pages.max }, jobs: format.jobs, reason: explainFormat(format, pages) },
      table,
      notPrinted: hasContent ? withSaved.notPrinted : '',
      improve: hasContent ? [...letterTips(letter, { company, roleTitle }), ...findWeakSpots(cleanDoc, { job, dossier, facts: packData.facts, format, pages, lastPageFill: fit.lastPageFill })] : [],
      fixes,
      notSaid,
      warnings,
      messages
    };
  }
}

/** The look the user asked for, now or in the profile; '' leaves it to the career. */
function wantedLook(requested, dossier) {
  if (requested && requested !== 'auto') return requested;
  const saved = dossier.preferredCvTemplate || (dossier.candidate || {}).preferredCvTemplate;
  if (!saved) return '';
  try { DocGenerator.resolveTemplate(saved); return saved; } catch (_) { return ''; }
}

/** What the file check later looks for in the file: the facts of the header and of each job. */
const readable = doc => ({ language: doc.language, candidate: { name: doc.candidate.name, contact: doc.candidate.contact }, experience: (doc.experience || []).map(e => ({ employer: e.employer, title: e.title, startDate: e.startDate, endDate: e.endDate })) });

/** Older folders did not write down the language of their first CV. */
function languageOfFile(file) {
  try {
    const { readResumeFile } = require('./intake-wizard');
    return hasArabic(readResumeFile(file)) ? 'ar' : 'en';
  } catch (_) { return ''; }
}

function letterTips(letter, { company, roleTitle }) {
  if (!letter) return [];
  const out = [];
  const count = letter.split(/\s+/).filter(Boolean).length;
  if (count > 260) out.push({ where: 'letter', words: `${count} words`, tip: 'A letter reads best at 180 to 250 words. Cut what the CV already says.' });
  const named = contentStems(roleTitle).filter(s => contentStems(letter).includes(s)).length;
  if (contentStems(roleTitle).length && !named && hasArabic(letter) === hasArabic(roleTitle)) out.push({ where: 'letter', words: roleTitle, tip: `The letter never names the job${company ? ` at ${company}` : ''}. Say it once.` });
  return out;
}

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const hasArabic = text => (String(text).match(/[\u0600-\u06FF]/g) || []).length > String(text).length * 0.3;

/** applications/<company>-<role>/, with the job id added only when another job already uses that name. */
function packFolder(workspaceDir, company, roleTitle, jobId) {
  // Letters of any script, so Arabic names stay readable and do not collide.
  const part = s => String(s).normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const base = [part(company), part(roleTitle)].filter(Boolean).join('-') || 'application';
  const usedByOther = dir => {
    try {
      const other = JSON.parse(fs.readFileSync(path.join(dir, '.pack.json'), 'utf8')).jobId;
      return Boolean(jobId && other && String(other) !== String(jobId));
    } catch (_) { return false; }
  };
  let dir = path.join(workspaceDir, 'applications', base);
  if (usedByOther(dir)) dir = path.join(workspaceDir, 'applications', `${base}-${part(jobId).slice(-8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const NOTES_LABELS = {
  en: { emphasis: 'What this CV puts first', gaps: 'Honest gaps', questions: 'Questions they are likely to ask', form: 'Ready answers for the form', left: 'Left out because it is still a question for you', check: 'Good to know', notice: 'Notice period', work: 'Right to work', salary: 'Salary', move: 'Relocation', submit: 'Read the files once, then submit them yourself.', none: 'None found against the posting.', said: 'You said' },
  ar: { emphasis: 'ما تبرزه هذه السيرة أولًا', gaps: 'فجوات حقيقية', questions: 'أسئلة متوقعة في المقابلة', form: 'إجابات جاهزة للنموذج', left: 'لم يُكتب لأنه ما زال سؤالًا لك', check: 'للعلم', notice: 'مدة الإشعار', work: 'حق العمل', salary: 'الراتب', move: 'الانتقال', submit: 'الملفات جاهزة: قراءة سريعة، ثم الإرسال بيدك.', none: 'لا توجد فجوات مقارنة بالإعلان.', said: 'ما قلته' }
};

/** notes.md: what was emphasised, honest gaps, likely questions, and nothing internal. */
function composeNotes({ company, roleTitle, language, doc, fixes, messages, notes = {}, jobUrl, screeningAnswers, openNeeds = [] }) {
  // The notes are for the user, whose language may not be the language of the CV.
  const said = Object.values(notes).flat().filter(x => typeof x === 'string').join(' ');
  const t = { ...NOTES_LABELS[(said ? hasArabic(said) : language === 'ar') ? 'ar' : 'en'], ...(notes.labels || {}) };
  const list = v => (Array.isArray(v) ? v : (v ? [v] : [])).map(x => stripTags(String(x))).filter(Boolean);
  const lines = [`# ${roleTitle}, ${company}`, ...(jobUrl ? ['', jobUrl] : [])];
  const section = (heading, items) => { if (items.length) lines.push('', `## ${heading}`, ...items.map(i => `- ${i}`)); };
  const first = (doc.experience || []).flatMap(e => (e.bullets || []).map(b => b.text)).slice(0, 3);
  section(t.emphasis, list(notes.emphasis).length ? list(notes.emphasis) : first);
  if (notes.gaps !== undefined || openNeeds.length) section(t.gaps, list(notes.gaps).length ? list(notes.gaps) : openNeeds.length ? openNeeds : [t.none]);
  section(t.questions, list(notes.questions));
  const a = { ...(screeningAnswers || {}) };
  // The form is in the language of the CV, and so are its answers; the advice on pay is for the user.
  const f = notes.labels ? t : NOTES_LABELS[language === 'ar' ? 'ar' : 'en'];
  if (t.notice === NOTES_LABELS.ar.notice) {
    if (/^Leave blank if optional/.test(a.salaryExpectations || '')) a.salaryExpectations = 'يُترك فارغًا إن كان اختياريًا. وإن كان إلزاميًا فالأفضل رقم من أعلى المدى المكتوب في الإعلان، من غير ذكر أقل رقم تقبله.';
  }
  section(t.form, [[f.notice, a.noticePeriod], [f.work, a.workAuthorization], [f.move, a.relocation], [f.salary, a.salaryExpectations]].filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`));
  section(t.left, fixes.map(f => `"${f.words}"${f.yours ? `. ${t.said}: ${f.yours}` : ''}`));
  section(t.check, list(messages));
  lines.push('', t.submit, '');
  return lines.join('\n');
}

module.exports = {
  ApplyPackGenerator,
  packFolder,
  PREFILL_RECIPES,
  ALLOWED_PREFILL_TYPES,
  matchPrefillRecipe,
  splitFullName,
  normalizeGuardText,
  isBlockedFieldOrLabel
};
