'use strict';

/**
 * JobHunt Crew — Career Dossier & Atomic Claim Model
 *
 * Implements the CareerDossier class with deep schema validation,
 * employer-bound atomic claims [C-xx], claim verification appendix tracking,
 * hard gating against unconfirmed claims, privacy-scrubbed blind review export,
 * and bi-directional JSON/Markdown serialization.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

// Every status flag that can put the candidate's current title on hold.
const TITLE_STATUS_KEYS = ['labelStatus', 'titleStatus', 'currentTitleStatus', 'headlineStatus'];

// Tools and skills are quarantined item by item; the other two are internal notes that never leave the dossier.
const CLAIM_MARKER_EXEMPT_KEYS = new Set(['tools', 'skills', 'technologies', 'clarificationPrompt', 'evidence']);

/** True when a [CONFIRM] marker appears anywhere inside a string, array, or nested record. */
function hasConfirmMarker(value) {
  if (typeof value === 'string') return /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(value);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).some(hasConfirmMarker);
}

/** True when any factual field of a claim (text, statement, summary, role, metrics, ...) carries a [CONFIRM] marker. */
function claimHasConfirmMarker(claim) {
  if (!claim || typeof claim !== 'object') return hasConfirmMarker(claim);
  return Object.entries(claim).some(([key, value]) => !CLAIM_MARKER_EXEMPT_KEYS.has(key) && hasConfirmMarker(value));
}

/** Renders a string metric ("28%") or a structured metric ({ type, value, unit }) as text. */
function metricToText(metric) {
  if (!metric || typeof metric !== 'object') return String(metric === null || metric === undefined ? '' : metric);
  return [metric.value, metric.unit].filter(v => v !== undefined && v !== null && v !== '').join(' ').trim();
}

/** Shows a value with its [CONFIRM] marker when only a status flag holds it, so the flag survives a Markdown round trip. */
function held(record, value, ...statusKeys) {
  const flagged = record.pendingConfirmation === true
    || statusKeys.some(k => record[k] !== undefined && String(record[k] === null ? '' : record[k]).trim().toUpperCase() !== 'VERIFIED');
  return value && flagged && !hasConfirmMarker(value) ? `${value} [CONFIRM]` : value;
}

/** Reads a claim-status cell. Only an explicit VERIFIED counts; UNVERIFIED, PENDING, NOT VERIFIED and blanks stay gated. */
function parseClaimStatusCell(cell) {
  return /^[\s✅✔☑\uFE0F*_`]*VERIFIED[\s*_`.]*$/iu.test(String(cell || '')) ? 'VERIFIED' : 'CONFIRM';
}

// "# Skills", "### Skills" or a plain "SKILLS" line starts a section; "# Jordan Patel" and "### Head of Education — Acme" do not.
const SECTION_WORDS_SRC = '(?:(?:work|professional|technical|tech|core|key|career|employment|programming|spoken)\\s+)?(?:summary|profile|objective|experience|employment|history|education|skills|languages|technologies|frameworks|stack|competenc(?:y|ies)|expertise|certifications?|licen[cs]es?|academic\\s+background|tools|contact)(?:\\s*(?:&|and|/)\\s*[a-z]+)?';
const NAMED_SECTION_RE = new RegExp(`^\\s*#{1,3}\\s+(?:\\[CONFIRM\\]\\s*)?${SECTION_WORDS_SRC}\\s*:?\\s*(?:\\[CONFIRM\\])?\\s*:?\\s*$`, 'i');
const PLAIN_SECTION_RE = new RegExp(`^\\s*(${SECTION_WORDS_SRC})\\s*:?\\s*(\\[CONFIRM\\])?\\s*:?\\s*$`, 'i');

const WORK_SECTION_RE = /summary|profile|objective|about|experience|employment|history|contact|authori[sz]ation|verif|appendix|target/i;
const RECORD_SECTION_RE = /education|academic|degree|certif|licen/i;
// Headings the parsers do not know are recognised by being made of heading words only: "Earlier volunteer roles"
const HEADING_NOUN_RE = /^(?:experiences?|roles|jobs|positions|employment|history|engagements|volunteering|internships|secondments|placements|fellowships|apprenticeships|residencies|assignments|appointments|committees|ventures|projects|involvement|activities|extracurriculars?|awards|honou?rs|achievements|accomplishments|hobbies|interests|publications|memberships|affiliations|references|languages|skills|proficiencies|certificates|certifications|qualifications|diplomas|workshops|seminars|courses|coursework|trainings|scholarships|accreditations|credentials|bootcamps|badges|licen[cs]es)$/;
// These also stand alone as a job title, a company ending or a skill
const LOOSE_HEADING_WORD_RE = /^(?:roles?|work|career|service|leadership|consulting|consultancy|training|teaching|freelanc(?:e|ing)|volunteer|internship|placement|mentoring|mentorship|tutoring|coaching|entrepreneurship|contracting|learning|studies|study|other|board|advisory|bono|development|education)$/;
const HEADING_QUALIFIER_RE = /^(?:&|\/|and|of|responsibility|volunteer|voluntary|casual|seasonal|honorary|visiting|other|previous|prior|early|earlier|past|recent|additional|relevant|related|selected|further|military|national|public|community|social|civic|charity|humanitarian|non|profit|nonprofit|unpaid|paid|pro|part|time|side|personal|open|source|key|notable|extra|curricular|extracurricular|student|campus|summer|international|overseas|academic|research|clinical|industry|contract|temporary|professional|technical|soft|hard|core|digital|computer|language|spoken|foreign|online|short|project|field|continuing|co)$/;
const HEADING_END_RE = /\s(?:experience|volunteering|internships|involvement|activities|engagements|employment|history|projects|positions|publications|memberships|affiliations|awards|certificates|courses|workshops)$/i;
// A place beside a title is not the company
const PLACE_RE = /\b(?:remote|hybrid|on\s?site|full\s?time|part\s?time|contract|saudi|arabia|ksa|riyadh|jeddah|dammam|khobar|dhahran|jubail|makkah|mecca|madinah|medina|tabuk|abha|neom|uae|dubai|abu\s+dhabi|sharjah|egypt|cairo|giza|alexandria|qatar|doha|kuwait|bahrain|manama|oman|muscat|jordan|amman|lebanon|beirut|india|pakistan|uk|london|usa)\b/gi;
const COMPANY_END_RE = /(?:\b(?:ltd|inc|corp|co|llc|plc|est)|\bw\.l\.l|\bl\.l\.c|\bs\.a)\.\s*$/i;
const LICENSED_TITLE_RE = /^\s*(?:registered|chartered|certified|licen[sc]ed|qualified|embedded|advanced|applied|assisted|retired|associated|integrated|distributed|unified)\s/i;
const isPlace = text => /\p{L}{2}/u.test(text) && !/\p{L}{2}/u.test(text.replace(PLACE_RE, ' '));
const COUNTRY_NAMES = new Set();
const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
for (let i = 0; i < 26 * 26; i++) {
  const name = regionNames.of(String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)));
  if (name) COUNTRY_NAMES.add(name.toLowerCase());
}
/** "Riyadh", or a town the list does not know when its country follows: "Taif, Saudi Arabia" */
function isPlaceLine(text) {
  const last = text.split(',').pop().trim();
  return isPlace(text) || (last !== text && (isPlace(last) || COUNTRY_NAMES.has(last.toLowerCase())));
}
// "Ward Nurse", "Head of Training", "Support Engineer Level 2": the title word ends the phrase or opens "of ..."
const JOB_TITLE_RE = /\b(?:engineer|developer|programmer|tester|architect|manager|director|lead|leader|head|officer|analyst|scientist|consultant|specialist|coordinator|administrator|executive|president|supervisor|foreman|inspector|nurse|midwife|physician|doctor|surgeon|dentist|pharmacist|therapist|counsell?or|accountant|bookkeeper|controller|planner|buyer|cashier|clerk|secretary|receptionist|assistant|associate|representative|agent|advis[eo]r|attorney|lawyer|paralegal|teacher|tutor|lecturer|professor|instructor|trainer|researcher|designer|writer|editor|translator|journalist|photographer|recruiter|merchandiser|electrician|mechanic|technician|operator|driver|chef|waiter|barista|mentor|fellow|intern|trainee|apprentice)(?=\s*(?:$|[,(/&|–—-]|(?:of|for|in|to|at|and|level|grade|[ivx]+)\b|\d))|^(?:vp|chief)\s/i;
const isJobTitle = text => JOB_TITLE_RE.test(text.trim());
const CLAIM_VERB_RE = /^(?:(?!united\b)\p{L}{2,}ed|led|ran|built|won|grew|cut|set|took|wrote|drove|oversaw)\s/iu;
// "Head of Customer Experience" is a title, "Improved User Experience" a claim
const NOT_HEADING_RE = /,|\b(?:of|for|to|the|head|manager|director|lead|leader|officer|specialist|coordinator|engineer|analyst|consultant|vp|president|chief|supervisor|associate|assistant|agent|executive|architect|designer|developer|advis[eo]r|representative|(?:customer|client|user|guest|employee|candidate|patient|visitor|passenger|digital|product)\s+experience)\b/iu;
// Safe as a heading among skills, where "Communication Skills" and "Project Work" are items
const LIST_HEADING_RE = /^(?:(?:(?:soft|hard|technical|core|key|other|additional|language|digital|computer)\s+)?skills|(?:[a-z]+\s+)?(?:languages|proficiencies|projects)|(?:[a-z]+\s+)?(?:certificates|qualifications|diplomas|workshops|seminars|courses|publications|memberships)|volunteering|internships?|awards|honou?rs|hobbies|interests|coursework|references|activities)$/i;
const DATED_JOB_RE = /(?:19|20)\d{2}\s*(?:[–—-]|to\b)\s*(?:[a-z]{3,9}\.?\s+)?(?:(?:19|20)\d{2}|present|current|now)/i;
const isBullet = line => /^\s*(?:[-•●▪◦‣·■➢✓\uF0B7]|[*–]\s)/.test(line);

const headingText = line => line.replace(/\[CONFIRM\]|[*:]|\([^)\d]*\)/g, ' ').replace(/^\s*#+\s/, '').replace(/\s+(?:before|since|after|until)\s+\d{4}\s*$/i, '').replace(/-/g, ' ').replace(/\s+/g, ' ').trim();

/** 'sure' for a line made of heading words, 'loose' when it may also be a title or a company, '' otherwise. */
function headingWords(text) {
  const words = text.toLowerCase().split(' ');
  if (words.length > 6 || !words.every(w => HEADING_NOUN_RE.test(w) || LOOSE_HEADING_WORD_RE.test(w) || HEADING_QUALIFIER_RE.test(w))) return '';
  if (words.some(w => HEADING_NOUN_RE.test(w))) return 'sure';
  if (!words.some(w => LOOSE_HEADING_WORD_RE.test(w))) return '';
  return words.length > 1 && !/^(?:volunteer|internship|role)$/.test(words[words.length - 1]) ? 'sure' : 'loose';
}

/** True for a line that may be the title or company above a job's dates: not a claim, a label, a place or a section name. */
function isJobLine(text) {
  return text.length < 80 && !DATED_JOB_RE.test(text) && !/^\p{Ll}|\d%|@|:$/u.test(text) && !isPlaceLine(text)
    && (!/[.;]$/.test(text) || COMPANY_END_RE.test(text)) && (!CLAIM_VERB_RE.test(text) || LICENSED_TITLE_RE.test(text))
    && headingWords(headingText(text)) !== 'sure';
}

/**
 * What a marked line without "#" covers: 'section' for a heading, 'job' for a company or title written above
 * its dates, '' for the line alone.
 */
function plainMarkerScope(line, kind, above, following) {
  const previous = above[above.length - 1] || '';
  if (isBullet(line) || DATED_JOB_RE.test(line)) return '';
  const text = headingText(line);
  const words = text.split(' ');
  const isCapitals = text === text.toUpperCase() && /[A-Z]{4}/.test(text);
  if (!text) return '';
  const known = headingWords(text);
  // "B2B Sales Manager", "Support Engineer Level 2": never a heading, but it may be the title of a job
  const isTitleOnly = /\d/.test(text) || (!known && words.length > 6);
  const isSentence = !known && words.some(w => w.length > 3 && /^\p{Ll}/u.test(w));
  const opensBlock = !previous.trim() || PLAIN_SECTION_RE.test(previous) || /^\s*#/.test(previous);

  const rest = following.filter(l => l.trim());
  const end = rest.findIndex(l => isBullet(l) || /^\s*#/.test(l) || PLAIN_SECTION_RE.test(l));
  const below = (end < 0 ? rest : rest.slice(0, end)).slice(0, 3);
  const datedAt = below.findIndex(l => DATED_JOB_RE.test(l));
  // A title and a company below the line: it cannot be either of them
  const isFullJobBelow = datedAt >= 0 && below.slice(0, datedAt).filter(l => !isPlaceLine(l)).length
    + below[datedAt].replace(DATED_JOB_RE, ' ').replace(/[()[\]*]/g, ' ').split(/\s[–—-]\s|[|,@·•]|\sat\s/).filter(part => /\p{L}{2}/u.test(part) && !isPlace(part)).length >= 2;
  // When the next job has more lines above its dates than there are below this line, this line is one of them
  const later = following.slice(following.indexOf(below[datedAt]) + 1);
  const nextDated = later.findIndex(l => (DATED_JOB_RE.test(l) && !isBullet(l)) || PLAIN_SECTION_RE.test(l) || /^\s*#/.test(l));
  let nextLines = 0;
  if (datedAt >= 0 && DATED_JOB_RE.test(later[nextDated] || '')) {
    const above = later.slice(0, nextDated).reverse();
    const gapAt = above.findIndex(l => !l.trim() || isBullet(l));
    // With no gap between the jobs, a line that reads as a claim belongs to the job before
    const claimAt = above.findIndex(l => (/[.;]\s*$/.test(l) && !COMPANY_END_RE.test(l)) || (CLAIM_VERB_RE.test(l.trim()) && !LICENSED_TITLE_RE.test(l)));
    nextLines = [gapAt, claimAt, above.length].find(n => n >= 0);
  }
  const isJobHeading = isFullJobBelow && nextLines <= datedAt;
  const mayBeHeading = !known && !/[.;]$/.test(text) && !NOT_HEADING_RE.test(text) && !CLAIM_VERB_RE.test(text) && !isPlace(text) && !isJobTitle(text);
  const isUnknownHeading = mayBeHeading && ((opensBlock && isJobHeading) || (HEADING_END_RE.test(text) && !isSentence));
  const before = above.slice().reverse();
  const lastDated = before.findIndex(l => DATED_JOB_RE.test(l) && !isBullet(l));
  const run = before.slice(lastDated + 1);
  const runEnd = run.findIndex(l => !l.trim() || isBullet(l) || DATED_JOB_RE.test(l) || PLAIN_SECTION_RE.test(l) || /^\s*#/.test(l));
  const previousLines = lastDated < 0 ? 0 : runEnd < 0 ? run.length : runEnd;
  const isLastJob = !DATED_JOB_RE.test(later[nextDated] || '');
  // With no gap, as in a Word file, the line belongs to the next job when a job beside it also has lines above its dates
  if (kind === 'work' && !known && previous.trim() && !opensBlock && (following[0] || '').trim() && !isPlace(text) && !/^\p{Ll}|[.;]$/u.test(text)
    && (!CLAIM_VERB_RE.test(text) || LICENSED_TITLE_RE.test(text))) {
    if (datedAt === 0 ? previousLines > 0 || nextLines > 0
      : datedAt > 0 && (isBullet(previous) || DATED_JOB_RE.test(previous)) && previousLines === datedAt + 1 && (isLastJob || nextLines === datedAt + 1)) return 'job';
  }
  if (isTitleOnly) {
    const isOnlyJob = lastDated < 0 && isLastJob;
    return kind === 'work' && opensBlock && (previousLines > 0 || nextLines > 0 || isOnlyJob) && (datedAt === 0 || (datedAt === 1 && !isFullJobBelow)) && (following[0] || '').trim() && !isPlace(text)
      && !/^\p{Ll}|[.;]$/u.test(text) && (!CLAIM_VERB_RE.test(text) || LICENSED_TITLE_RE.test(text)) ? 'job' : '';
  }
  // A sentence above a job is a claim of the job before it, unless it supplies the missing title or company
  if (isSentence && !isUnknownHeading && (kind !== 'work' || !opensBlock || /[.;]$/.test(text) || (isFullJobBelow && CLAIM_VERB_RE.test(text)))) return '';
  if (kind !== 'work') {
    const isRecordHeading = (kind === 'record' && (/^(?:trainings?|diploma)$/i.test(text) || /^[A-Z]{5,}(?<!IC)S$/.test(text) || known === 'sure'));
    const isCapitalHeading = isCapitals && (/^(?:training|other)$/i.test(text) || known === 'sure' || (words.length > 1 && /[A-Z]{6}/.test(text) && !/UNIVERSITY|COLLEGE|INSTITUTE|SCHOOL|ACADEMY/.test(text) && !LOOSE_HEADING_WORD_RE.test(words[words.length - 1].toLowerCase())));
    return LIST_HEADING_RE.test(text) || isRecordHeading || isCapitalHeading
      || (known === 'sure' && /\s(?:experience|roles|jobs|positions|employment|history|volunteering|activities|involvement)$/i.test(text))
      || ((datedAt >= 0 || /\b(?:19|20)\d{2}\b/.test(rest[0] || '')) && (known || isUnknownHeading)) ? 'section' : '';
  }
  const isPartOfJob = /(?:achievements|accomplishments|projects|awards|activities)$/i.test(text);
  if (isPartOfJob && DATED_JOB_RE.test(previous)) return '';
  if (/(?:achievements|accomplishments)$/i.test(text) && !opensBlock && isFullJobBelow) return '';
  if (isBullet(rest[0] || '')) return known === 'sure' && !isPartOfJob && !previous.trim() ? 'section' : '';
  if (known === 'sure' || (known === 'loose' && words.length === 1 && (isCapitals || isJobHeading))) return 'section';
  if (isUnknownHeading && (datedAt < 0 || isJobHeading)) return 'section';
  // After a gap, or inside a job, a complete job below is the next one
  if (isFullJobBelow && (!opensBlock || !(following[0] || '').trim())) return '';
  return !DATED_JOB_RE.test(previous) && datedAt >= 0 && datedAt < 2 ? 'job' : '';
}

/**
 * Prepares imported text so a [CONFIRM] marker is never lost to parsing. Every spelling becomes the plain
 * marker (a note such as "[CONFIRM: which]" must not be split at its colon). A marker on a section heading is
 * carried onto each line below it, and onto each item of a list section, until a heading of the same or a
 * higher level.
 */
function carryConfirmMarkers(text) {
  let kind = ''; // of the current "#", "##" or capitals section: 'work', 'record' or 'list'
  let heldLevel = 0; // level of the heading whose marker is in force, 0 when none
  let heldAsSkills = false;
  let afterHeading = false;
  let heldJob = false; // the marker sits above the dated line of one job
  return String(text || '').replace(/\[\s*CONFIRM\b[^\]\n]{0,80}\]/gi, '[CONFIRM]').split(/\r?\n/).map((line, i, lines) => {
    const nextLine = () => lines.slice(i + 1).find(l => l.trim()) || '';
    const marked = hasConfirmMarker(line);
    const named = NAMED_SECTION_RE.test(line);
    const plain = line.match(PLAIN_SECTION_RE);
    const isCapitals = Boolean(plain) && plain[1] === plain[1].toUpperCase();
    const hashes = (line.match(/^\s*(#{1,6})\s/) || ['', ''])[1].length;
    const lineKind = WORK_SECTION_RE.test(line) ? 'work' : (RECORD_SECTION_RE.test(line) ? 'record' : 'list');

    if (isCapitals || hashes === 1 || hashes === 2 || (hashes === 3 && named && kind !== 'list')) {
      const level = hashes || 2;
      afterHeading = true;
      // Capitals carry no level: "LANGUAGES" under a held "SKILLS" is still part of it, "SKILLS" after a held "LANGUAGES" is not
      const staysHeld = heldLevel > 0 && !marked && (level > heldLevel || (isCapitals && heldAsSkills && lineKind === 'list' && !/skills/i.test(line)));
      if (!staysHeld) {
        heldLevel = marked && (hashes !== 1 || named) ? level : 0;
        heldAsSkills = heldLevel > 0 && /skills|technolog|stack|tools|expertise|competenc/i.test(line);
      }
      if (!staysHeld || kind !== 'list') kind = hashes === 1 && !named ? '' : lineKind;
      if (staysHeld) return kind === 'list' ? line : `${line} [CONFIRM]`;
      return isCapitals && marked ? `## ${plain[1]} [CONFIRM]` : line;
    }
    if (hashes >= 3 && kind === 'list') {
      if (marked && !heldLevel) heldLevel = hashes;
      else if (!marked && heldLevel >= hashes) heldLevel = 0;
      afterHeading = true;
      // "### Mentor — Red Crescent" under a held "## Projects" is an entry of its own
      return heldLevel && !marked ? `${line} [CONFIRM]` : line;
    }
    // "### Volunteering [CONFIRM]" inside a work section, with "####" entries under it
    if (hashes >= 3 && kind === 'work') {
      if (!marked && heldLevel >= hashes) heldLevel = 0;
      // "### Analyst [CONFIRM]" above "Acme, Riyadh, 2015 – 2018" holds that job
      else if (marked && !heldLevel && (headingWords(headingText(line)) === 'sure' || (DATED_JOB_RE.test(nextLine()) && !isBullet(nextLine())))) heldLevel = hashes;
      else if (marked && !heldLevel && (nextLine().match(/^\s*(#+)\s/) || ['', ''])[1].length > hashes) heldLevel = hashes;
    }
    // A marker alone on the line under a heading covers the section
    if (afterHeading && /^\s*\[CONFIRM\]\s*$/.test(line)) {
      heldLevel = heldLevel || 2;
      return '';
    }
    if (line.trim()) afterHeading = false;
    if (marked && !hashes && kind && !heldLevel) {
      const scope = plainMarkerScope(line, kind, lines.slice(Math.max(0, i - 40), i), lines.slice(i + 1, i + 40));
      if (scope === 'section') {
        heldLevel = 2;
        heldAsSkills = kind === 'list' && /skills/i.test(line);
        return `## ${headingText(line)} [CONFIRM]`;
      }
      heldJob = scope === 'job';
      return line;
    }
    if (heldJob && line.trim()) {
      heldJob = !DATED_JOB_RE.test(line);
      return marked ? line : `${line} [CONFIRM]`;
    }
    if (!heldLevel || !line.trim()) return line;
    if (kind === 'list') return `${line.replace(/\s*\[CONFIRM\]/g, '').replace(/\s*([,;·|])\s*/g, ' [CONFIRM]$1 ')} [CONFIRM]`;
    return marked ? line : `${line} [CONFIRM]`;
  }).join('\n');
}

/** Splits "Label: a, b" into items; a marker on the label, or opening the line, holds every item. */
function splitHeldList(text, separator) {
  const label = text.match(/^((?:\[CONFIRM\]\s*)?[^:]{2,60}):\s*(.+)$/i);
  const held = hasConfirmMarker(label ? label[1] : '') || /^\s*\[CONFIRM\]/i.test(label ? label[2] : text);
  const items = (label ? label[2] : text).split(separator).map(s => s.replace(/^\s*\[CONFIRM\]\s*/i, '').trim()).filter(Boolean)
    .map(s => (held && !hasConfirmMarker(s) ? `${s} [CONFIRM]` : s));
  return { label: label ? label[1] : '', items };
}

/** Fields that are saved as they were given. */
const kept = (from, keys) => Object.fromEntries(keys.filter(k => from[k] !== undefined && from[k] !== null).map(k => [k, from[k]]));

class CareerDossier {
  /**
   * @param {Object} data Raw dossier data object
   */
  constructor(data = {}) {
    const raw = typeof data === 'string' ? JSON.parse(data) : data;

    this.schemaVersion = raw.schemaVersion || '1.0.0';
    this.updatedAt = raw.updatedAt || new Date().toISOString();

    // 1. Candidate Info
    const cand = raw.candidate || {};
    this.candidate = {
      name: cand.name || '[Candidate Name]',
      // Missing contact details stay empty: apply packs pre-fill these into real forms.
      email: cand.email || '',
      phone: cand.phone || '',
      location: cand.location || '',
      workAuthorization: cand.workAuthorization || '',
      noticePeriodDays: Number.isFinite(cand.noticePeriodDays) ? cand.noticePeriodDays : null,
      currentTitle: cand.currentTitle || '',
      summary: cand.summary || '',
      ...kept(cand, ['linkedin', 'github', 'website', 'portfolio', 'links', 'nationality', 'relocationPreference', 'relocationPreferenceStatus']),
      ...(cand.nameStatus !== undefined ? { nameStatus: cand.nameStatus === null ? '' : String(cand.nameStatus) } : {}),
      ...(cand.headlineStatus !== undefined ? { headlineStatus: cand.headlineStatus === null ? '' : String(cand.headlineStatus) } : {}),
      ...(cand.labelStatus !== undefined ? { labelStatus: cand.labelStatus === null ? '' : String(cand.labelStatus) } : {}),
      ...(cand.titleStatus !== undefined ? { titleStatus: cand.titleStatus === null ? '' : String(cand.titleStatus) } : {}),
      ...(cand.currentTitleStatus !== undefined ? { currentTitleStatus: cand.currentTitleStatus === null ? '' : String(cand.currentTitleStatus) } : {}),
      ...(cand.summaryStatus !== undefined ? { summaryStatus: cand.summaryStatus === null ? '' : String(cand.summaryStatus) } : {}),
      ...(cand.emailStatus !== undefined ? { emailStatus: cand.emailStatus === null ? '' : String(cand.emailStatus) } : {}),
      ...(cand.phoneStatus !== undefined ? { phoneStatus: cand.phoneStatus === null ? '' : String(cand.phoneStatus) } : {}),
      ...(cand.locationStatus !== undefined ? { locationStatus: cand.locationStatus === null ? '' : String(cand.locationStatus) } : {}),
      ...(cand.linkedinStatus !== undefined ? { linkedinStatus: cand.linkedinStatus === null ? '' : String(cand.linkedinStatus) } : {}),
      ...(cand.websiteStatus !== undefined ? { websiteStatus: cand.websiteStatus === null ? '' : String(cand.websiteStatus) } : {}),
      ...(cand.noticePeriodStatus !== undefined ? { noticePeriodStatus: cand.noticePeriodStatus === null ? '' : String(cand.noticePeriodStatus) } : {}),
      ...(cand.workAuthorizationStatus !== undefined ? { workAuthorizationStatus: cand.workAuthorizationStatus === null ? '' : String(cand.workAuthorizationStatus) } : {}),
      ...(cand.skillsStatus !== undefined ? {
        skillsStatus: (cand.skillsStatus && typeof cand.skillsStatus === 'object' && !Array.isArray(cand.skillsStatus))
          ? { ...cand.skillsStatus }
          : (cand.skillsStatus === null ? '' : String(cand.skillsStatus))
      } : {}),
      ...(cand.skillsPendingConfirmation !== undefined && cand.skillsPendingConfirmation !== false
        ? { skillsPendingConfirmation: Array.isArray(cand.skillsPendingConfirmation) ? [...cand.skillsPendingConfirmation] : true }
        : {}),
      ...(cand.pendingConfirmation === true ? { pendingConfirmation: true } : {}),
      salaryFloor: cand.salaryFloor ? {
        currency: cand.salaryFloor.currency || 'SAR',
        minimumBase: typeof cand.salaryFloor.minimumBase === 'number' ? cand.salaryFloor.minimumBase : 0,
        targetTotal: typeof cand.salaryFloor.targetTotal === 'number' ? cand.salaryFloor.targetTotal : 0,
        disclosurePolicy: cand.salaryFloor.disclosurePolicy || 'mandatory_only'
      } : {
        currency: 'SAR',
        minimumBase: 0,
        targetTotal: 0,
        disclosurePolicy: 'mandatory_only'
      }
    };
    Object.assign(this, kept(raw, ['projects', 'facts']));
    if (raw.pendingFacts && typeof raw.pendingFacts === 'object') {
      this.pendingFacts = raw.pendingFacts;
    }

    // 2. Employers
    const parseNullableYear = (val) => {
      if (val == null || val === '') return null;
      if (typeof val === 'string' && /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(val)) return null;
      const n = typeof val === 'number' ? val : parseInt(val, 10);
      return Number.isFinite(n) ? n : null;
    };
    this.employers = Array.isArray(raw.employers) ? raw.employers.map(e => {
      const empHasConfirm = hasConfirmMarker(e);
      return {
        id: String(e.id || ''),
        name: String(e.name || ''),
        location: String(e.location || ''),
        startYear: parseNullableYear(e.startYear || e.startDate),
        endYear: e.isCurrent ? null : parseNullableYear(e.endYear || e.endDate),
        isCurrent: Boolean(e.isCurrent),
        title: String(e.title || ''),
        ...(e.startDate ? { startDate: String(e.startDate) } : {}),
        ...(e.endDate ? { endDate: String(e.endDate) } : {}),
        ...(e.endDateUnknown === true ? { endDateUnknown: true } : {}),
        ...(e.status !== undefined ? { status: empHasConfirm && String(e.status).trim().toUpperCase() === 'VERIFIED' ? 'CONFIRM' : (e.status === null ? '' : String(e.status)) } : (empHasConfirm ? { status: 'CONFIRM' } : {})),
        ...(e.pendingConfirmation === true || empHasConfirm ? { pendingConfirmation: true } : {})
      };
    }) : [];

    // 3. Claims (Strictly bound to employerId)
    this.claims = Array.isArray(raw.claims) ? raw.claims.map(c => {
      const normalizedId = String(c.id || '').replace(/^\[|\]$/g, '').trim();
      const claimHasMarker = claimHasConfirmMarker(c);
      return {
        id: normalizedId,
        employerId: String(c.employerId || ''),
        category: String(c.category || 'general'),
        text: String(c.text || ''),
        ...(c.statement !== undefined ? { statement: String(c.statement) } : {}),
        ...(c.summary !== undefined ? { summary: String(c.summary) } : {}),
        // Accept string metrics ("28%") and structured metrics ({type,value,unit})
        metrics: Array.isArray(c.metrics) ? c.metrics.map(metricToText) : [],
        tools: Array.isArray(c.tools) ? c.tools.map(String)
          : (Array.isArray(c.technologies) ? c.technologies.map(String) : []),
        role: String(c.role || ''),
        // Only VERIFIED (or a legacy claim with no status at all) without [CONFIRM] is verified;
        // any other value ("pending", "DRAFT", ...) or marker stays gated as CONFIRM.
        status: (!claimHasMarker && (c.status === undefined || c.status === 'VERIFIED')) ? 'VERIFIED' : 'CONFIRM',
        // Preserve per-claim outbound visibility verbatim (public | ask | hidden); unknown values stay unknown so filterVisibleClaims fails closed.
        visibility: (function () {
          if (c.visibility === undefined || c.visibility === null || String(c.visibility).trim() === '') return 'public';
          return String(c.visibility).trim().toLowerCase();
        })(),
        ...(c.pendingConfirmation === true || claimHasMarker ? { pendingConfirmation: true } : {}),
        evidence: c.evidence ? String(c.evidence) : null,
        clarificationPrompt: c.clarificationPrompt ? String(c.clarificationPrompt) : null,
        updatedAt: c.updatedAt || new Date().toISOString()
      };
    }) : [];

    // 4. Degrees & Certifications
    this.degrees = Array.isArray(raw.degrees) ? raw.degrees.map(d => {
      const degHasConfirm = hasConfirmMarker(d);
      return {
        degree: String(d.degree || ''),
        institution: String(d.institution || ''),
        year: parseNullableYear(d.year),
        ...(parseNullableYear(d.startYear) !== null ? { startYear: parseNullableYear(d.startYear) } : {}),
        ...(parseNullableYear(d.endYear) !== null ? { endYear: parseNullableYear(d.endYear) } : {}),
        ...(d.startDate ? { startDate: String(d.startDate) } : {}),
        ...(d.endDate ? { endDate: String(d.endDate) } : {}),
        ...(d.date ? { date: String(d.date) } : {}),
        thesis: d.thesis ? String(d.thesis) : undefined,
        ...kept(d, ['field', 'grade', 'note']),
        ...(d.status !== undefined ? { status: degHasConfirm && String(d.status).trim().toUpperCase() === 'VERIFIED' ? 'CONFIRM' : (d.status === null ? '' : String(d.status)) } : (degHasConfirm ? { status: 'CONFIRM' } : {})),
        ...(d.pendingConfirmation === true || degHasConfirm ? { pendingConfirmation: true } : {})
      };
    }) : [];

    this.certifications = Array.isArray(raw.certifications) ? raw.certifications.map(crt => {
      const crtHasConfirm = hasConfirmMarker(crt);
      return {
        name: String(crt.name || ''),
        issuer: String(crt.issuer || ''),
        year: parseNullableYear(crt.year),
        ...(crt.date ? { date: String(crt.date) } : {}),
        ...(crt.status !== undefined ? { status: crtHasConfirm && String(crt.status).trim().toUpperCase() === 'VERIFIED' ? 'CONFIRM' : (crt.status === null ? '' : String(crt.status)) } : (crtHasConfirm ? { status: 'CONFIRM' } : {})),
        ...(crt.pendingConfirmation === true || crtHasConfirm ? { pendingConfirmation: true } : {})
      };
    }) : [];

    // 5. Skills Taxonomy (never coerce object skill entries to "[object Object]"; preserve flat arrays, custom buckets, and quarantine)
    const sk = raw.skills || {};
    const pendingFromSkillObjs = [];
    const normalizeSkillBucket = (arr) => {
      if (!Array.isArray(arr)) return [];
      const out = [];
      for (const item of arr) {
        if (item === null || item === undefined) continue;
        if (typeof item === 'object') {
          const nm = String(item.name || '').trim();
          if (!nm) continue;
          const isUnconfObj = item.pendingConfirmation === true
            || (item.status !== undefined && String(item.status === null ? '' : item.status).trim().toUpperCase() !== 'VERIFIED');
          if (isUnconfObj) pendingFromSkillObjs.push(nm);
          out.push(nm);
        } else {
          const s = String(item).trim();
          if (s) out.push(s);
        }
      }
      return out;
    };
    const STANDARD_SKILL_BUCKETS = new Set(['languages', 'frameworks', 'infrastructure', 'databases', 'architecturalDomains']);
    this.skills = {
      languages: normalizeSkillBucket(sk.languages),
      frameworks: normalizeSkillBucket(sk.frameworks),
      infrastructure: normalizeSkillBucket(sk.infrastructure),
      databases: normalizeSkillBucket(sk.databases),
      architecturalDomains: normalizeSkillBucket(sk.architecturalDomains)
    };
    if (Array.isArray(sk)) {
      const flatNormalized = normalizeSkillBucket(sk);
      if (flatNormalized.length > 0) this.skills.general = flatNormalized;
    } else if (sk && typeof sk === 'object') {
      for (const [bucketKey, bucketVal] of Object.entries(sk)) {
        if (STANDARD_SKILL_BUCKETS.has(bucketKey) || !Array.isArray(bucketVal)) continue;
        const extraNormalized = normalizeSkillBucket(bucketVal);
        if (extraNormalized.length > 0) this.skills[bucketKey] = extraNormalized;
      }
    }
    if (raw.skillsStatus !== undefined) {
      this.skillsStatus = (raw.skillsStatus && typeof raw.skillsStatus === 'object' && !Array.isArray(raw.skillsStatus))
        ? { ...raw.skillsStatus }
        : (raw.skillsStatus === null ? '' : String(raw.skillsStatus));
    }
    if (raw.skillsPendingConfirmation !== undefined && raw.skillsPendingConfirmation !== false) {
      this.skillsPendingConfirmation = Array.isArray(raw.skillsPendingConfirmation)
        ? [...new Set([...raw.skillsPendingConfirmation, ...pendingFromSkillObjs])]
        : true;
    } else if (pendingFromSkillObjs.length > 0) {
      this.skillsPendingConfirmation = [...new Set(pendingFromSkillObjs)];
    }

    // 6. Preferences
    const pref = raw.preferences || {};
    this.preferences = {
      ...pref, // the shared fields (titles, countries, workRights, languages, ...) are kept as given
      targetTitles: Array.isArray(pref.targetTitles) ? pref.targetTitles : [],
      targetLocations: Array.isArray(pref.targetLocations) ? pref.targetLocations : [],
      knockouts: pref.knockouts || {
        excludedIndustries: [],
        excludedSubIndustries: [],
        excludedCompanies: [],
        seniorityFloor: ''
      },
      jobBoards: Array.isArray(pref.jobBoards) ? pref.jobBoards : [],
      schedule: pref.schedule || {
        startHour: 8,
        timezone: 'Asia/Riyadh',
        autoPrep: false
      }
    };

    // Career breaks, in the user's own words
    if (Array.isArray(raw.gaps)) this.gaps = raw.gaps.filter(g => g && g.from).map(g => ({ from: String(g.from), to: String(g.to || ''), note: String(g.note || '') }));
    if (Array.isArray(raw.languages)) this.languages = raw.languages;

    // 7. Claim Verification Appendix
    const app = raw.claimVerificationAppendix || {};
    this.claimVerificationAppendix = {
      verifiedCount: this.claims.filter(c => c.status === 'VERIFIED').length,
      pendingCount: this.claims.filter(c => c.status === 'CONFIRM').length,
      verificationLog: Array.isArray(app.verificationLog) ? app.verificationLog : []
    };

    this.validate();
  }

  // ==========================================================================
  // Validation
  // ==========================================================================

  validate() {
    if (!this.candidate || typeof this.candidate !== 'object') {
      throw new Error('DOSSIER_VALIDATION_ERROR: Candidate section is required');
    }
    if (!Array.isArray(this.employers)) {
      throw new Error('DOSSIER_VALIDATION_ERROR: Employers must be an array');
    }
    if (!Array.isArray(this.claims)) {
      throw new Error('DOSSIER_VALIDATION_ERROR: Claims must be an array');
    }

    const employerIds = new Set(this.employers.map(e => e.id));

    // Foreign key check: Every claim MUST be bound to a known employerId
    for (const c of this.claims) {
      if (!c.id) {
        throw new Error('DOSSIER_VALIDATION_ERROR: Claim ID cannot be empty');
      }
      if (!c.employerId || !employerIds.has(c.employerId)) {
        throw new Error(`DOSSIER_VALIDATION_ERROR: Claim "${c.id}" references unknown employerId "${c.employerId}"`);
      }
      if (!Array.isArray(c.metrics)) {
        throw new Error(`DOSSIER_VALIDATION_ERROR: Claim "${c.id}" metrics must be an array`);
      }
      if (!Array.isArray(c.tools)) {
        throw new Error(`DOSSIER_VALIDATION_ERROR: Claim "${c.id}" tools must be an array`);
      }
    }

    // Salary disclosure policy validation
    if (this.candidate.salaryFloor && this.candidate.salaryFloor.disclosurePolicy) {
      const validPolicies = ['mandatory_only', 'negotiable_placeholder', 'always_disclose', 'leave_blank_if_optional', 'state_floor_when_mandatory'];
      if (!validPolicies.includes(this.candidate.salaryFloor.disclosurePolicy)) {
        throw new Error(`DOSSIER_VALIDATION_ERROR: Invalid salary disclosure policy: ${this.candidate.salaryFloor.disclosurePolicy}`);
      }
    }

    return true;
  }

  // ==========================================================================
  // Query & Lookup
  // ==========================================================================

  getClaim(claimId) {
    if (!claimId) return null;
    const cleanId = String(claimId).replace(/^\[|\]$/g, '').trim().toLowerCase();
    return this.claims.find(c => c.id.toLowerCase() === cleanId) || null;
  }

  getClaimsByEmployer(employerId) {
    return this.claims.filter(c => c.employerId === employerId);
  }

  getPendingClaims() {
    return this.claims.filter(c => c.status === 'CONFIRM');
  }

  hasUnconfirmedClaims() {
    return this.claims.some(c => c.status === 'CONFIRM');
  }

  // ==========================================================================
  // Claim Status Mutations
  // ==========================================================================

  confirmClaim(claimId, evidence, actor = 'candidate') {
    const claim = this.getClaim(claimId);
    if (!claim) {
      throw new Error(`DOSSIER_ERROR: Claim not found: ${claimId}`);
    }

    claim.status = 'VERIFIED';
    claim.evidence = evidence || 'Candidate verified';
    claim.clarificationPrompt = null;
    claim.updatedAt = new Date().toISOString();

    this.claimVerificationAppendix.verificationLog.push({
      claimId: claim.id,
      action: 'VERIFIED',
      actor,
      timestamp: claim.updatedAt,
      evidence: claim.evidence
    });

    this.claimVerificationAppendix.verifiedCount = this.claims.filter(c => c.status === 'VERIFIED').length;
    this.claimVerificationAppendix.pendingCount = this.claims.filter(c => c.status === 'CONFIRM').length;
    this.updatedAt = new Date().toISOString();

    return claim;
  }

  tagClaimForConfirmation(claimId, clarificationPrompt, actor = 'inquisitor') {
    const claim = this.getClaim(claimId);
    if (!claim) {
      throw new Error(`DOSSIER_ERROR: Claim not found: ${claimId}`);
    }

    claim.status = 'CONFIRM';
    claim.clarificationPrompt = clarificationPrompt || 'Please confirm this accomplishment';
    claim.updatedAt = new Date().toISOString();

    this.claimVerificationAppendix.verificationLog.push({
      claimId: claim.id,
      action: 'CONFIRM',
      actor,
      timestamp: claim.updatedAt,
      note: claim.clarificationPrompt
    });

    this.claimVerificationAppendix.verifiedCount = this.claims.filter(c => c.status === 'VERIFIED').length;
    this.claimVerificationAppendix.pendingCount = this.claims.filter(c => c.status === 'CONFIRM').length;
    this.updatedAt = new Date().toISOString();

    return claim;
  }

  // ==========================================================================
  // Guardrail Hard Gating
  // ==========================================================================

  assertCanGenerate(claimsUsed = null) {
    if (Array.isArray(claimsUsed)) {
      for (const id of claimsUsed) {
        const cleanId = String(id).replace(/^\[|\]$/g, '').trim();
        const claim = this.getClaim(cleanId);
        if (!claim) {
          throw new Error(`DOSSIER_GUARDRAIL_VIOLATION: Claim "${id}" is not found in candidate dossier`);
        }
        if (claim.status !== 'VERIFIED') {
          throw new Error(`DOSSIER_GUARDRAIL_VIOLATION: Claim "${id}" has status "${claim.status}" (must be VERIFIED to generate documents)`);
        }
      }
    } else {
      if (this.hasUnconfirmedClaims()) {
        const unconfirmed = this.getPendingClaims().map(c => c.id).join(', ');
        throw new Error(`DOSSIER_GUARDRAIL_VIOLATION: Candidate dossier has unconfirmed claims: ${unconfirmed}`);
      }
    }
    return true;
  }

  // ==========================================================================
  // Blind Review Anonymized Export
  // ==========================================================================

  exportForBlindReview() {
    // Strips candidate name, email, phone, private salary floor, and claim tags
    // Escaped, and empty values skipped: an empty pattern would match between every character.
    const esc = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let scrubbedSummary = this.candidate.summary;
    for (const [value, label] of [[this.candidate.name, 'Candidate'], [this.candidate.email, '[email]'], [this.candidate.phone, '[phone]']]) {
      if (value) scrubbedSummary = scrubbedSummary.replace(new RegExp(esc(value), 'gi'), label);
    }

    const isRecordConfirmed = (r) => Boolean(
      r &&
      r.pendingConfirmation !== true &&
      (r.status === undefined || String(r.status === null ? '' : r.status).trim().toUpperCase() === 'VERIFIED') &&
      !hasConfirmMarker(r)
    );
    const confirmedEmployers = this.employers.filter(isRecordConfirmed);
    const unconfEmployerIds = new Set(this.employers.filter(e => !isRecordConfirmed(e)).map(e => e.id).filter(Boolean));
    const confirmedDegrees = this.degrees.filter(isRecordConfirmed);
    const confirmedCerts = this.certifications.filter(isRecordConfirmed);
    const sq = resolveSkillQuarantine(this);

    // Only include verified, non-pending, visible (public or explicitly allowed ask) claims without [CONFIRM] markers or unconfirmed employers in blind review.
    const visibleForReview = filterVisibleClaims({ claims: this.claims }).visible
      .filter(c => {
        if (c.status !== 'VERIFIED' || c.pendingConfirmation === true) return false;
        if (c.employerId && unconfEmployerIds.has(c.employerId)) return false;
        return !claimHasConfirmMarker(c);
      });
    const scrubbedClaims = visibleForReview.map(c => {
      // Remove tag brackets if present in text
      let text = c.text.replace(/\[(?:CLM|C|ALX|MV)-\d+\]/gi, '').trim();
      if (this.candidate.name) {
        text = text.replace(new RegExp(esc(this.candidate.name), 'gi'), 'Candidate');
      }
      return {
        category: c.category,
        text,
        metrics: [...c.metrics],
        tools: [...c.tools].filter(t => sq.isSkillItemAllowed(t)),
        role: c.role
      };
    });
    const scrubbedSkills = {};
    for (const [bucket, items] of Object.entries(this.skills || {})) {
      if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(bucket) || sq.containsQuarantinedSkill(bucket)) continue;
      if (Array.isArray(items)) {
        scrubbedSkills[bucket] = sq.allBlocked
          ? []
          : items.filter(s => sq.isSkillItemAllowed(s)).map(s => sq.getSkillName(s)).filter(Boolean);
      } else {
        scrubbedSkills[bucket] = sq.allBlocked ? [] : items;
      }
    }
    const titleBlocked = this.candidate.pendingConfirmation === true
      || TITLE_STATUS_KEYS.map(k => this.candidate[k])
        .some(s => s !== undefined && String(s === null ? '' : s).trim().toUpperCase() !== 'VERIFIED')
      || /\[confirm\]/i.test(String(this.candidate.currentTitle || ''));
    const safeTitle = titleBlocked ? '' : this.candidate.currentTitle;
    const locationBlocked = this.candidate.pendingConfirmation === true
      || (this.candidate.locationStatus !== undefined && String(this.candidate.locationStatus === null ? '' : this.candidate.locationStatus).trim().toUpperCase() !== 'VERIFIED')
      || /\[confirm\]/i.test(String(this.candidate.location || ''));
    const safeLocation = locationBlocked ? '' : this.candidate.location;
    const summaryBlocked = this.candidate.pendingConfirmation === true
      || (this.candidate.summaryStatus !== undefined && String(this.candidate.summaryStatus === null ? '' : this.candidate.summaryStatus).trim().toUpperCase() !== 'VERIFIED')
      || /\[confirm\]/i.test(String(scrubbedSummary || ''));
    const safeSummary = summaryBlocked ? '' : scrubbedSummary;
    return {
      candidate: {
        currentTitle: safeTitle,
        location: safeLocation,
        summary: safeSummary
      },
      employers: confirmedEmployers.map(e => ({
        name: e.name,
        location: e.location,
        startYear: e.startYear,
        endYear: e.endYear,
        isCurrent: e.isCurrent,
        title: e.title
      })),
      claims: scrubbedClaims,
      degrees: confirmedDegrees.map(d => ({
        degree: d.degree,
        institution: d.institution,
        year: d.year
      })),
      certifications: confirmedCerts.map(c => ({
        name: c.name,
        issuer: c.issuer,
        year: c.year
      })),
      skills: JSON.parse(JSON.stringify(scrubbedSkills))
    };
  }

  // ==========================================================================
  // Serialization (JSON & Markdown)
  // ==========================================================================

  toJson(pretty = true) {
    const obj = {
      schemaVersion: this.schemaVersion,
      updatedAt: this.updatedAt,
      candidate: this.candidate,
      employers: this.employers,
      claims: this.claims,
      degrees: this.degrees,
      certifications: this.certifications,
      skills: this.skills,
      ...(this.skillsStatus !== undefined ? { skillsStatus: this.skillsStatus } : {}),
      ...(this.skillsPendingConfirmation === true || Array.isArray(this.skillsPendingConfirmation) ? { skillsPendingConfirmation: this.skillsPendingConfirmation } : {}),
      ...(this.pendingFacts ? { pendingFacts: this.pendingFacts } : {}),
      preferences: this.preferences,
      ...(this.gaps ? { gaps: this.gaps } : {}),
      ...(this.languages ? { languages: this.languages } : {}),
      ...kept(this, ['projects', 'facts']),
      claimVerificationAppendix: this.claimVerificationAppendix
    };
    return pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj);
  }

  toMarkdown() {
    const lines = [];

    lines.push(`# Career Dossier — ${held(this.candidate, this.candidate.name, 'nameStatus')}`);
    lines.push('');
    lines.push('> **Integrity Mode**: Clean-Room · Deterministic Claim-Verified · Zero PII');
    lines.push('');
    lines.push('## 1. Professional Summary');
    lines.push(held(this.candidate, this.candidate.summary, 'summaryStatus') || 'No summary provided.');
    lines.push('');
    lines.push('## 2. Career Target & Compensation Policy');
    lines.push(`- **Current Title**: ${held(this.candidate, this.candidate.currentTitle, ...TITLE_STATUS_KEYS)}`);
    lines.push(`- **Location**: ${held(this.candidate, this.candidate.location, 'locationStatus')}`);
    lines.push(`- **Work Authorization**: ${held(this.candidate, this.candidate.workAuthorization, 'workAuthorizationStatus')}`);
    lines.push(`- **Notice Period**: ${this.candidate.noticePeriodDays === null ? 'Not stated' : `${this.candidate.noticePeriodDays} Days`}`);
    if (this.candidate.salaryFloor) {
      lines.push(`- **Salary Floor**: [Confidential Floor: ${this.candidate.salaryFloor.currency} ${this.candidate.salaryFloor.minimumBase.toLocaleString()} / month base]`);
      lines.push(`- **Form Disclosure Policy**: ${this.candidate.salaryFloor.disclosurePolicy}`);
    }
    lines.push('');
    lines.push('## 3. Verified Work Experience');
    lines.push('');

    for (const emp of this.employers) {
      const startLabel = emp.startDate || (emp.startYear != null ? String(emp.startYear) : 'Unknown');
      const dates = emp.isCurrent
        ? `${startLabel} – Present`
        : (emp.endDate || emp.endYear != null ? `${startLabel} – ${emp.endDate || emp.endYear}` : (emp.startYear != null ? `${startLabel} – Present` : 'Dates unlisted'));
      lines.push(`### ${held(emp, emp.name, 'status')} (${dates})`);
      lines.push(`<!-- employer-id: ${emp.id} -->`);
      lines.push(`**${emp.title}** · ${emp.location}`);
      const empClaims = this.getClaimsByEmployer(emp.id);
      for (const clm of empClaims) {
        const tag = `[${clm.id}]`;
        lines.push(`- ${tag} ${clm.text}`);
      }
      lines.push('');
    }

    lines.push('## 4. Education & Certifications');
    if (this.degrees && this.degrees.length > 0) {
      lines.push('### Degrees');
      for (const d of this.degrees) {
        const thesisStr = d.thesis ? ` — *Thesis: ${d.thesis}*` : '';
        const yearLabel = d.year != null ? ` (${d.year})` : '';
        lines.push(`- **${held(d, d.degree, 'status')}**, ${d.institution}${yearLabel}${thesisStr}`);
      }
      lines.push('');
    }
    if (this.certifications && this.certifications.length > 0) {
      lines.push('### Certifications');
      for (const c of this.certifications) {
        const yearLabel = c.year != null ? ` (${c.year})` : '';
        lines.push(`- **${held(c, c.name, 'status')}**, ${c.issuer}${yearLabel}`);
      }
      lines.push('');
    }
    if ((!this.degrees || this.degrees.length === 0) && (!this.certifications || this.certifications.length === 0)) {
      lines.push('None documented.');
      lines.push('');
    }

    lines.push('## 5. Structured Skills Taxonomy');
    if (this.skills.languages && this.skills.languages.length > 0) {
      lines.push(`- **Languages**: ${this.skills.languages.join(', ')}`);
    }
    if (this.skills.frameworks && this.skills.frameworks.length > 0) {
      lines.push(`- **Frameworks**: ${this.skills.frameworks.join(', ')}`);
    }
    if (this.skills.infrastructure && this.skills.infrastructure.length > 0) {
      lines.push(`- **Infrastructure**: ${this.skills.infrastructure.join(', ')}`);
    }
    if (this.skills.databases && this.skills.databases.length > 0) {
      lines.push(`- **Databases**: ${this.skills.databases.join(', ')}`);
    }
    if (this.skills.architecturalDomains && this.skills.architecturalDomains.length > 0) {
      lines.push(`- **Architectural Domains**: ${this.skills.architecturalDomains.join(', ')}`);
    }
    lines.push('');

    lines.push('---');
    lines.push('');
    lines.push('## 6. Claim Verification Appendix');
    lines.push('');
    lines.push('| Claim ID | Employer | Category | Status | Verified Metrics | Verified Tools | Verification Evidence |');
    lines.push('|---|---|---|---|---|---|---|');

    for (const clm of this.claims) {
      const statusIcon = clm.status === 'VERIFIED' && clm.pendingConfirmation !== true ? '✅ VERIFIED' : '⏳ CONFIRM';
      const metricsStr = clm.metrics.length > 0 ? clm.metrics.map(m => `\`${metricToText(m)}\``).join(', ') : 'None';
      const toolsStr = clm.tools.length > 0 ? clm.tools.map(t => `\`${t}\``).join(', ') : 'None';
      const evidenceStr = clm.evidence || (clm.status === 'CONFIRM' ? `Pending: ${clm.clarificationPrompt || 'Needs review'}` : 'Verified via CV');
      lines.push(`| \`[${clm.id}]\` | \`${clm.employerId}\` | ${clm.category} | ${statusIcon} | ${metricsStr} | ${toolsStr} | ${evidenceStr} |`);
    }

    lines.push('');
    return lines.join('\n');
  }

  // ==========================================================================
  // Static Factories
  // ==========================================================================

  static fromJson(jsonOrString) {
    const parsed = typeof jsonOrString === 'string' ? JSON.parse(jsonOrString) : jsonOrString;
    return new CareerDossier(parsed);
  }

  static fromMarkdown(markdownString) {
    const lines = carryConfirmMarkers(markdownString).split('\n');
    const raw = {
      candidate: {},
      employers: [],
      claims: [],
      degrees: [],
      certifications: [],
      skills: { languages: [], frameworks: [], infrastructure: [], databases: [], architecturalDomains: [] },
      claimVerificationAppendix: { verificationLog: [] }
    };

    let currentSection = '';
    let currentEmployer = null;
    let educationSubSection = null;
    let appendixColumns = null; // header-driven column map for 6/7-column tables

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      // Heading detection: current "# Career Dossier — <Name>" and legacy
      // "# <Name> — Master Career Profile" (em/en dash or hyphen).
      const legacyHeader = line.match(/^#\s+(.+?)\s+[—–-]\s+Master Career Profile\s*$/i);
      const currentHeader = line.match(/^#\s+Career Dossier\s+[—–-]\s+(.+?)\s*$/i);
      if (currentHeader) {
        raw.candidate.name = currentHeader[1].trim();
      } else if (legacyHeader) {
        raw.candidate.name = legacyHeader[1].trim();
      } else if (/^##\s+(?:1\.\s+)?Professional Summary/i.test(line) || /^##\s+Summary/i.test(line)) {
        currentSection = 'summary';
      } else if (/^##\s+(?:2\.\s+)?Career Target/i.test(line)) {
        currentSection = 'target';
      } else if (/^##\s+(?:3\.\s+)?(?:Verified\s+)?Work Experience/i.test(line) || /^##\s+Experience/i.test(line)) {
        currentSection = 'experience';
      } else if (/^##\s+(?:4\.\s+)?Education/i.test(line)) {
        currentSection = 'education';
        educationSubSection = null;
      } else if (/^##\s+(?:5\.\s+)?(?:Structured\s+)?Skills/i.test(line)) {
        currentSection = 'skills';
      } else if (/^##\s+(?:6\.\s+)?Claim Verification Appendix/i.test(line) || /^##\s+Appendix/i.test(line)) {
        currentSection = 'appendix';
      } else if (currentSection === 'summary' && line && !line.startsWith('>') && line !== 'No summary provided.') {
        raw.candidate.summary = (raw.candidate.summary ? raw.candidate.summary + ' ' : '') + line;
      } else if (currentSection === 'target') {
        if (line.includes('Current Title**:')) raw.candidate.currentTitle = line.split('Current Title**:')[1].trim();
        if (line.includes('Location**:')) raw.candidate.location = line.split('Location**:')[1].trim();
        if (line.includes('Work Authorization**:')) raw.candidate.workAuthorization = line.split('Work Authorization**:')[1].trim();
        if (line.includes('Notice Period**:')) {
          const match = line.match(/(\d+)/);
          if (match && !hasConfirmMarker(line)) raw.candidate.noticePeriodDays = parseInt(match[1], 10);
        }
        if (line.includes('Salary Floor**:')) {
          const m = line.match(/(SAR|AED|USD|GBP|EUR)\s*([\d,]+)/i);
          if (m) {
            raw.candidate.salaryFloor = raw.candidate.salaryFloor || {};
            raw.candidate.salaryFloor.currency = m[1].toUpperCase();
            raw.candidate.salaryFloor.minimumBase = parseInt(m[2].replace(/,/g, ''), 10);
          }
        }
        if (line.includes('Form Disclosure Policy**:')) {
          raw.candidate.salaryFloor = raw.candidate.salaryFloor || {};
          raw.candidate.salaryFloor.disclosurePolicy = line.split('Form Disclosure Policy**:')[1].trim();
        }
      } else if (currentSection === 'experience') {
        if (line.startsWith('### ')) {
          const empHeader = line.replace('### ', '').trim();
          const m = empHeader.match(/^(.*?)\s*\((.*?)\)$/);
          const empName = m ? m[1].trim() : empHeader;
          const dates = m ? m[2].trim() : '';
          const isCurrent = dates.includes('Present');
          const years = dates.match(/\d{4}/g) || [];
          const startYear = years[0] ? parseInt(years[0], 10) : null;
          const endYear = isCurrent ? null : (years[1] ? parseInt(years[1], 10) : startYear);
          const empId = `emp_${empName.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 16)}`;
          const months = dates.match(/\d{4}-\d{2}(?!\d)/g) || [];

          currentEmployer = {
            id: empId,
            ...(months[0] ? { startDate: months[0] } : {}),
            ...(months[1] && !isCurrent ? { endDate: months[1] } : {}),
            name: empName,
            location: '',
            startYear,
            endYear,
            isCurrent,
            title: '',
            ...(hasConfirmMarker(dates) ? { status: 'CONFIRM' } : {})
          };
          raw.employers.push(currentEmployer);
        } else if (line.startsWith('<!-- employer-id:') && currentEmployer) {
          const idm = line.match(/employer-id:\s*([A-Za-z0-9_-]+)/);
          if (idm) currentEmployer.id = idm[1];
        } else if (line.startsWith('**') && currentEmployer && !currentEmployer.title) {
          const parts = line.replace(/\*\*/g, '').split('·');
          currentEmployer.title = parts[0] ? parts[0].trim() : '';
          currentEmployer.location = parts[1] ? parts[1].trim() : '';
        } else if (line.startsWith('- ') && currentEmployer) {
          // Claim tag at bullet start: "- [C-01] Scaled ..." or at end:
          // "- Scaled regional operations ... [C-01]." (legacy style).
          let claimId = null;
          let text = null;
          const startMatch = line.match(/^-\s*\[(?!(?:[a-z-]*CONFIRM(?:ED)?|TODO|TBD|TBC|DRAFT|PENDING|UNVERIFIED|WIP|NEW|x)\])([A-Za-z0-9_-]+)\]\s*(.*)$/i);
          if (startMatch) {
            claimId = startMatch[1];
            text = startMatch[2].trim();
          } else {
            const endMatch = line.match(/^-\s+(.+?)\s*\[([A-Za-z][A-Za-z0-9]*-\d[A-Za-z0-9_-]*)\]\.?\s*$/);
            if (endMatch) {
              text = endMatch[1].trim();
              claimId = endMatch[2];
            }
          }
          if (claimId) {
            raw.claims.push({
              id: claimId,
              employerId: currentEmployer.id,
              category: 'experience',
              text,
              metrics: [],
              tools: [],
              role: currentEmployer.title,
              // "[C-01]" is a claim id; a bare word such as "[CHECK]" is a note, held unless the status table verifies it
              status: /\d/.test(claimId) ? 'VERIFIED' : 'CONFIRM'
            });
          }
        }
      } else if (currentSection === 'education' && (line.startsWith('### Degrees') || line.startsWith('### Education'))) {
        educationSubSection = 'degrees';
      } else if (currentSection === 'education' && (line.startsWith('### Certifications') || line.startsWith('### Licenses'))) {
        educationSubSection = 'certifications';
      } else if (currentSection === 'education' && line.startsWith('- **')) {
        const item = line.replace(/^- \*\*/, '');
        const parts = item.split('**,');
        if (parts.length >= 2) {
          const nameOrDegree = parts[0].trim();
          const rest = parts.slice(1).join('**,').trim();
          const ym = rest.match(/\((\d{4})\)/);
          const yr = ym ? parseInt(ym[1], 10) : null;
          let inst = rest.replace(/\(\d{4}\)/, '').trim();
          let thesis = undefined;
          if (inst.includes('— *Thesis:')) {
            const tparts = inst.split('— *Thesis:');
            inst = tparts[0].trim();
            thesis = tparts[1].replace(/\*$/, '').trim();
          }

          const isCert = educationSubSection === 'certifications' ||
            (!educationSubSection && /\b(certified|certification|certificate|cka|ckad|cks|cissp|comptia|aws|gcp|azure|pmp)\b/i.test(nameOrDegree));

          if (isCert) {
            raw.certifications.push({ name: nameOrDegree, issuer: inst, year: yr });
          } else {
            const degObj = { degree: nameOrDegree, institution: inst, year: yr };
            if (thesis) degObj.thesis = thesis;
            raw.degrees.push(degObj);
          }
        }
      } else if (currentSection === 'skills' && line.startsWith('- **')) {
        if (line.includes('Languages**:')) {
          raw.skills.languages = line.split('Languages**:')[1].split(',').map(s => s.trim()).filter(Boolean);
        } else if (line.includes('Frameworks**:')) {
          raw.skills.frameworks = line.split('Frameworks**:')[1].split(',').map(s => s.trim()).filter(Boolean);
        } else if (line.includes('Infrastructure**:')) {
          raw.skills.infrastructure = line.split('Infrastructure**:')[1].split(',').map(s => s.trim()).filter(Boolean);
        } else if (line.includes('Databases**:')) {
          raw.skills.databases = line.split('Databases**:')[1].split(',').map(s => s.trim()).filter(Boolean);
        } else if (line.includes('Architectural Domains**:')) {
          raw.skills.architecturalDomains = line.split('Architectural Domains**:')[1].split(',').map(s => s.trim()).filter(Boolean);
        }
      } else if (currentSection === 'appendix' && line.startsWith('|') && /claim/i.test(line) && !line.includes('`[') && !line.startsWith('| [')) {
        // Header row: build column map so 6- and 7-column tables both parse,
        // plus the legacy 4/5-column shape (Claim ID | Verbatim Claim &
        // Metric | Source Role & Company | Interview Defense Notes).
        const headers = line.split('|').map(c => c.trim().toLowerCase()).filter(Boolean);
        appendixColumns = {};
        headers.forEach((h, idx) => {
          // Only an exact "Claim ID" header is the id; "Verbatim Claim &
          // Metric" must not overwrite it.
          if (/^claim\s*id$/i.test(h)) appendixColumns.id = idx;
          else if (/verbatim/.test(h)) { appendixColumns.text = idx; appendixColumns.metrics = idx; }
          else if (/source/.test(h) && /(role|company|employer)/.test(h)) appendixColumns.employer = idx;
          else if (/interview|defen[cs]e/.test(h)) appendixColumns.evidence = idx;
          else if (/employer/.test(h)) appendixColumns.employer = idx;
          else if (/categor/.test(h)) appendixColumns.category = idx;
          else if (/status|^verified\??$|^verification$|^state$/.test(h)) appendixColumns.status = idx;
          else if (/metric/.test(h)) appendixColumns.metrics = idx;
          else if (/tool|technolog/.test(h)) appendixColumns.tools = idx;
          else if (/evidence|verif/.test(h)) appendixColumns.evidence = idx;
          else if (/^claim$/.test(h) && appendixColumns.id === undefined) appendixColumns.id = idx;
        });
        if (appendixColumns.id === undefined && headers.length > 0) appendixColumns.id = 0;
      } else if (currentSection === 'appendix' && (line.startsWith('| `[') || line.startsWith('| ['))) {
        const cols = line.split('|').map(c => c.trim()).filter(Boolean);
        const hasHeaderMap = Boolean(appendixColumns);
        const cmap = appendixColumns || { id: 0, employer: 1, category: 2, status: 3, metrics: 4, tools: 5, evidence: 6 };
        // Remap into legacy positional slots used below (missing cols -> '')
        // With a header map, a missing key stays '' (legacy tables have no
        // status/tools columns); positional fallbacks apply only headerless.
        const pick = (key, fallback) => {
          const idx = cmap[key] !== undefined ? cmap[key] : (hasHeaderMap ? undefined : fallback);
          return idx !== undefined && cols[idx] !== undefined ? cols[idx] : '';
        };
        const normCols = [pick('id', 0), pick('employer', 1), pick('category', 2) || 'general',
          pick('status', 3), pick('metrics', 4), pick('tools', 5), pick('evidence', 6)];
        const appendixText = pick('text', undefined).replace(/[`]/g, '').trim();
        const isVerbatimMetrics = cmap.text !== undefined && cmap.text === cmap.metrics;
        if (cols.length >= 2) {
          const id = normCols[0].replace(/[`[\]]/g, '').trim();
          const rawEmployer = normCols[1].replace(/[`]/g, '').trim();
          const category = normCols[2];
          // Legacy tables without a status column list only claims the candidate already defended.
          const status = hasHeaderMap && cmap.status === undefined ? 'VERIFIED' : parseClaimStatusCell(normCols[3]);
          cols.length = 0; cols.push(...normCols);
          let metrics = [];
          if (isVerbatimMetrics) {
            // Verbatim sentence doubles as the metrics source: pull the
            // numeric quantities out instead of comma-splitting the prose.
            const backticked = cols[4].match(/`([^`]+)`/g);
            if (backticked && backticked.length > 0) {
              metrics = backticked.map(m => m.replace(/`/g, '').trim()).filter(m => m && m !== 'None');
            } else {
              metrics = (cols[4].match(/\d[\d,]*(?:\.\d+)?\s*(?:%|percent\b|x\b|ms\b|rps\b|sites?\b|regions?\b|offices?\b|stores?\b|suppliers?\b|engineers?\b|users?\b|orders?\b|hubs?\b|clients?\b|accounts?\b|projects?\b|teams?\b|people\b|staff\b|employees?\b|members?\b|countries\b|markets?\b|locations?\b|branches\b)/gi) || [])
                .map(m => m.trim()).filter(Boolean);
            }
          } else if (cols[4].includes('`')) {
            const matches = cols[4].match(/`([^`]+)`/g);
            if (matches && matches.length > 0) {
              metrics = matches.map(m => m.replace(/`/g, '').trim()).filter(m => m && m !== 'None');
            }
          } else {
            metrics = cols[4].split(/,(?!\d{3}(?:\b|\D))/).map(m => m.replace(/[`]/g, '').trim()).filter(m => m && m !== 'None');
          }
          let tools = [];
          if (cols[5].includes('`')) {
            const matches = cols[5].match(/`([^`]+)`/g);
            if (matches && matches.length > 0) {
              tools = matches.map(t => t.replace(/`/g, '').trim()).filter(t => t && t !== 'None');
            }
          } else {
            tools = cols[5].split(',').map(t => t.replace(/[`]/g, '').trim()).filter(t => t && t !== 'None');
          }
          const evidence = cols[6] || null;

          // Legacy employer cells are free text ("Role, Company" / "Role —
          // Company"), not slug ids. Resolve them to a stable id: prefer an
          // experience employer whose name appears in the cell, else derive
          // the same emp_<slug> id the experience parser would generate.
          const isSlugId = /^[A-Za-z0-9_-]+$/.test(rawEmployer);
          const existingClaim = raw.claims.find(c => c.id === id);
          let empId = rawEmployer;
          let legacyRole = '';
          let legacyCompany = '';
          if (rawEmployer && !isSlugId) {
            const sep = rawEmployer.match(/^(.*?)\s*(?:,|—|–|\bat\b)\s*(.+)$/i);
            if (sep) { legacyRole = sep[1].trim(); legacyCompany = sep[2].trim(); }
            else { legacyCompany = rawEmployer; }
            const cellLower = rawEmployer.toLowerCase();
            const matched = raw.employers.find(e => e.name && cellLower.includes(e.name.toLowerCase())) ||
              raw.employers.find(e => legacyCompany && e.name.toLowerCase() === legacyCompany.toLowerCase());
            if (matched) {
              empId = matched.id;
            } else if (existingClaim) {
              empId = existingClaim.employerId;
            } else {
              empId = `emp_${legacyCompany.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 16)}`;
              if (!raw.employers.some(e => e.id === empId)) {
                raw.employers.push({
                  id: empId, name: legacyCompany || rawEmployer, location: '',
                  startYear: null, endYear: null, isCurrent: false, title: legacyRole
                });
              }
            }
          }
          if (existingClaim) {
            // Preserve appendix employer IDs (e.g. emp_01..emp_NN): if the
            // experience section generated a different id, rename it. For
            // legacy free-text cells resolved above, empId already equals
            // the experience employer id when matched, so ids stay stable.
            if (empId && existingClaim.employerId && empId !== existingClaim.employerId &&
                !raw.employers.some(e => e.id === empId)) {
              const oldId = existingClaim.employerId;
              const empObj = raw.employers.find(e => e.id === oldId);
              if (empObj) empObj.id = empId;
              for (const c of raw.claims) if (c.employerId === oldId) c.employerId = empId;
            } else if (empId && existingClaim.employerId && empId !== existingClaim.employerId &&
                !isSlugId && rawEmployer) {
              // Free-text employer resolving to a different known employer
              // is descriptive only; keep the experience binding.
            }
            if (cmap.category !== undefined) existingClaim.category = category;
            existingClaim.status = status;
            if (appendixText) existingClaim.text = appendixText;
            existingClaim.metrics = metrics;
            existingClaim.tools = tools;
            existingClaim.evidence = evidence;
            if (legacyRole && !existingClaim.role) existingClaim.role = legacyRole;
          } else {
            raw.claims.push({
              id,
              employerId: empId,
              category,
              text: appendixText || `Claim ${id}`,
              metrics,
              tools,
              role: legacyRole || '',
              status,
              evidence
            });
          }
        }
      }
    }

    // Post-pass: claims referencing employers absent from the experience
    // section (appendix-only legacy files) get placeholder employers so
    // their original IDs (emp_01..emp_NN) survive validation.
    const knownIds = new Set(raw.employers.map(e => e.id));
    for (const c of raw.claims) {
      if (c.employerId && !knownIds.has(c.employerId)) {
        raw.employers.push({
          id: c.employerId, name: c.employerId, location: '',
          startYear: null, endYear: null, isCurrent: false, title: c.role || ''
        });
        knownIds.add(c.employerId);
      }
    }

    return new CareerDossier(raw);
  }

  static createTemplate() {
    return new CareerDossier({
      schemaVersion: '1.0.0',
      updatedAt: new Date().toISOString(),
      candidate: {
        name: '[Candidate Name]',
        email: '',
        phone: '',
        location: 'City, Country',
        workAuthorization: 'Authorized',
        noticePeriodDays: 30,
        currentTitle: 'Senior Software Engineer',
        summary: 'Accomplished engineering professional with proven track record.',
        salaryFloor: {
          currency: 'SAR',
          minimumBase: 30000,
          targetTotal: 40000,
          disclosurePolicy: 'mandatory_only'
        }
      },
      employers: [
        {
          id: 'emp_primary',
          name: 'Primary Enterprise',
          location: 'City, Country',
          startYear: 2021,
          endYear: null,
          isCurrent: true,
          title: 'Senior Software Engineer'
        }
      ],
      claims: [
        {
          id: 'C-01',
          employerId: 'emp_primary',
          category: 'performance',
          text: 'Improved core service performance and reliability.',
          metrics: ['40%'],
          tools: ['Node.js', 'PostgreSQL'],
          role: 'Senior Software Engineer',
          // Placeholder text is never a verified fact.
          status: 'CONFIRM',
          clarificationPrompt: 'Template placeholder — replace with a real accomplishment'
        }
      ],
      degrees: [],
      certifications: [],
      skills: {
        languages: [],
        frameworks: [],
        infrastructure: [],
        databases: [],
        architecturalDomains: []
      },
      preferences: {
        targetTitles: [],
        targetLocations: [],
        knockouts: { excludedIndustries: [], excludedSubIndustries: [], excludedCompanies: [], seniorityFloor: '' },
        jobBoards: [],
        schedule: { startHour: 8, timezone: 'Asia/Riyadh', autoPrep: false }
      },
      claimVerificationAppendix: {
        verifiedCount: 0,
        pendingCount: 1,
        verificationLog: []
      }
    });
  }
}

/**
 * Enforces per-claim visibility (`public` | `ask` | `hidden`) at outbound chokepoints.
 * - `hidden`: strictly excluded from all outbound CVs, letters, JSON Resume, Answer Bank, and exports.
 * - `ask`: excluded unless explicitly authorized via `allowAsk: ['C-xx']`.
 * - `public` (or unset legacy claims in non-strict mode): allowed.
 */
function filterVisibleClaims(dossier, options = {}) {
  const claims = Array.isArray(dossier && dossier.claims) ? dossier.claims : [];
  const allowAsk = new Set((Array.isArray(options.allowAsk) ? options.allowAsk : []).map(id => String(id).replace(/^\[|\]$/g, '').trim()));
  const strictUnset = options.strictUnset === true;
  const visible = [];
  const blocked = [];
  for (const c of claims) {
    if (!c || typeof c !== 'object') continue;
    const id = String(c.id || '').replace(/^\[|\]$/g, '').trim();
    const rawVis = c.visibility !== undefined && c.visibility !== null ? String(c.visibility).toLowerCase().trim() : '';
    const vis = rawVis || (strictUnset ? 'ask' : 'public');
    if (vis === 'hidden') {
      blocked.push({ id, reason: 'visibility_hidden' });
      continue;
    }
    if (vis === 'ask' && !allowAsk.has(id)) {
      blocked.push({ id, reason: 'visibility_ask_consent_required' });
      continue;
    }
    if (vis !== 'public' && vis !== 'ask') {
      // Unknown visibility ALWAYS fails closed (never unlocked by allowAsk).
      blocked.push({ id, reason: 'visibility_unknown_blocked' });
      continue;
    }
    visible.push(c);
  }
  return { visible, blocked, filteredDossier: { ...(dossier || {}), claims: visible } };
}

/**
 * Single source of truth for skill-level and bulk skill quarantine across
 * both top-level dossier fields and nested `dossier.candidate.*` fields.
 * Merges per-skill status maps case-insensitively and fails closed whenever
 * either level marks a skill non-VERIFIED.
 */
function normSkillKey(s) {
  return String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function resolveSkillQuarantine(dossier = {}) {
  const d = (dossier && typeof dossier === 'object') ? dossier : {};
  const cand = (d.candidate && typeof d.candidate === 'object') ? d.candidate : {};
  const isScalarStatusBlocked = (st) => (
    st !== undefined &&
    (st === null || typeof st !== 'object') &&
    String(st === null ? '' : st).trim().toUpperCase() !== 'VERIFIED'
  );
  const isBulkPending = (val) => val !== undefined && val !== false && !Array.isArray(val);
  const allBlocked = Boolean(
    isBulkPending(d.skillsPendingConfirmation) ||
    isBulkPending(cand.skillsPendingConfirmation) ||
    isScalarStatusBlocked(d.skillsStatus) ||
    isScalarStatusBlocked(cand.skillsStatus)
  );
  const quarantinedSet = new Set([
    ...(Array.isArray(d.skillsPendingConfirmation) ? d.skillsPendingConfirmation : []),
    ...(Array.isArray(cand.skillsPendingConfirmation) ? cand.skillsPendingConfirmation : [])
  ].map(normSkillKey).filter(Boolean));

  const scanSkillItems = Array.isArray(d.skills)
    ? d.skills
    : (d.skills && typeof d.skills === 'object' ? Object.values(d.skills).flat() : []);
  for (const item of scanSkillItems) {
    if (!item || typeof item !== 'object') continue;
    const nm = normSkillKey(item.name);
    if (!nm) continue;
    if (
      item.pendingConfirmation === true ||
      (item.status !== undefined && String(item.status === null ? '' : item.status).trim().toUpperCase() !== 'VERIFIED')
    ) {
      quarantinedSet.add(nm);
    }
  }

  // A [CONFIRM] marker on a bucket label holds every skill listed only under that label.
  if (d.skills && typeof d.skills === 'object' && !Array.isArray(d.skills)) {
    const names = (held) => Object.entries(d.skills)
      .filter(([label]) => hasConfirmMarker(label) === held)
      .flatMap(([, items]) => (Array.isArray(items) ? items : [items]))
      .map(item => normSkillKey(item && typeof item === 'object' ? item.name : item))
      .filter(Boolean);
    const clean = new Set(names(false));
    for (const nm of names(true)) if (!clean.has(nm)) quarantinedSet.add(nm);
  }

  const statusMap = new Map();
  const mergeStatusMap = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      const key = normSkillKey(k);
      if (!key) continue;
      const norm = String(v === null || v === undefined ? '' : v).trim().toUpperCase();
      if (!statusMap.has(key)) {
        statusMap.set(key, norm);
      } else if (norm !== 'VERIFIED') {
        statusMap.set(key, norm);
      }
    }
  };
  mergeStatusMap(cand.skillsStatus);
  mergeStatusMap(d.skillsStatus);

  const getSkillName = (item) => {
    if (item === null || item === undefined) return '';
    return String(typeof item === 'object' ? (item.name || '') : item).trim();
  };

  const explicitQuarantinedKeys = new Set([
    ...quarantinedSet,
    ...[...statusMap.entries()].filter(([, v]) => v !== 'VERIFIED').map(([k]) => k)
  ]);
  if (allBlocked) {
    for (const item of scanSkillItems) {
      const nm = normSkillKey(getSkillName(item));
      if (nm) explicitQuarantinedKeys.add(nm);
    }
  }

  const escSkill = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const containsQuarantinedSkill = (rawText) => {
    const norm = normSkillKey(rawText);
    if (!norm) return false;
    if (explicitQuarantinedKeys.has(norm)) return true;
    const parts = norm.split(/(?:[,|/;•·&]+|\s+\+\s+|(?<=[a-z0-9])\+(?=[a-z0-9])|\s+(?:and|or)\s+)/i).map(p => p.trim()).filter(Boolean);
    if (parts.some(p => explicitQuarantinedKeys.has(p))) return true;
    for (const key of explicitQuarantinedKeys) {
      if (!key) continue;
      const re = key.length === 1
        ? new RegExp(`(?<![\\p{L}\\p{N}+#-])${escSkill(key)}(?![\\p{L}\\p{N}+#-])`, 'iu')
        : new RegExp(`(?<![\\p{L}\\p{N}+#])${escSkill(key)}(?![\\p{L}\\p{N}+#])`, 'iu');
      if (re.test(norm)) return true;
    }
    return false;
  };

  const isSkillNameAllowed = (rawName) => {
    const nm = String(rawName || '').trim();
    if (!nm || /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(nm)) return false;
    if (allBlocked) return false;
    const low = normSkillKey(nm);
    if (quarantinedSet.has(low)) return false;
    if (statusMap.has(low) && statusMap.get(low) !== 'VERIFIED') return false;
    if (containsQuarantinedSkill(nm)) return false;
    return true;
  };

  const isSkillItemAllowed = (item, opts = {}) => {
    if (item === null || item === undefined) return false;
    if (typeof item === 'object') {
      if (item.pendingConfirmation === true) return false;
      if (opts.requireExplicitObjectVerified === true) {
        if (item.status !== 'VERIFIED') return false;
      } else if (item.status !== undefined && String(item.status === null ? '' : item.status).trim().toUpperCase() !== 'VERIFIED') {
        return false;
      }
      return isSkillNameAllowed(item.name);
    }
    return isSkillNameAllowed(item);
  };

  const isSkillExplicitlyQuarantined = (rawName) => {
    const low = normSkillKey(rawName);
    if (!low) return false;
    return explicitQuarantinedKeys.has(low);
  };

  return {
    allBlocked,
    quarantinedSet,
    statusMap,
    explicitQuarantinedKeys,
    getSkillName,
    isSkillNameAllowed,
    isSkillItemAllowed,
    isSkillExplicitlyQuarantined,
    containsQuarantinedSkill
  };
}

module.exports = {
  CareerDossier,
  filterVisibleClaims,
  resolveSkillQuarantine,
  hasConfirmMarker,
  parseClaimStatusCell,
  carryConfirmMarkers,
  splitHeldList,
  headingWords,
  isPlaceLine,
  isJobTitle,
  isJobLine,
  COMPANY_END_RE,
  claimHasConfirmMarker,
  metricToText,
  TITLE_STATUS_KEYS
};
