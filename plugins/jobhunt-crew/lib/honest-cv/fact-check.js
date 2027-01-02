'use strict';

/**
 * JobHunt Crew — Fact check for a CV or a letter
 *
 * Compares a draft with everything the user said (dossier plus optional extra facts).
 * - `blocks`: an employer, job title, date, number, tool, licence or certificate the user never gave.
 * - `warnings`: a language level, a skill or a name the user never mentioned, a result told the wrong way round.
 * It exists to catch slips of the writer, such as a mistyped figure. It is a note, not a judge: how the user
 * words their own career is never questioned, and nothing is taken out of a file because of it.
 *
 * @module lib/honest-cv/fact-check
 */

const { TECH_CATALOG, techMatchesText, splitSentences, normalizeArabicForComparison, isToolMentionNegated, provesLanguageInClause } = require('./verify-claims');
const { readWrittenDate } = require('./cv-labels');
const { resolvePlace } = require('../discovery/places');
const { findTerms, readTerms, saysLacking, languagesIn } = require('./same-terms');
const { filterVisibleClaims, resolveSkillQuarantine, hasConfirmMarker, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');

const CONFIRM_RE = /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i;
const TAG_RE = /\s*\[(?:CLM|C|ALX|MV)-\d+\]/gi;
const TAG_ID_RE = /\[((?:CLM|C|ALX|MV)-\d+)\]/gi;

const MONTHS = [
  ['jan', 'january', 'يناير', 'كانون الثاني'], ['feb', 'february', 'فبراير', 'شباط'], ['mar', 'march', 'مارس', 'آذار'],
  ['apr', 'april', 'أبريل', 'ابريل', 'إبريل', 'نيسان'], ['may', 'مايو', 'أيار'], ['jun', 'june', 'يونيو', 'حزيران'],
  ['jul', 'july', 'يوليو', 'تموز'], ['aug', 'august', 'أغسطس', 'اغسطس', 'آب'], ['sep', 'sept', 'september', 'سبتمبر', 'أيلول'],
  ['oct', 'october', 'أكتوبر', 'اكتوبر', 'تشرين الأول'], ['nov', 'november', 'نوفمبر', 'تشرين الثاني'], ['dec', 'december', 'ديسمبر', 'كانون الأول']
];
const MONTH_SRC = MONTHS.flat().sort((a, b) => b.length - a.length).join('|');
const monthNumber = word => MONTHS.findIndex(names => names.includes(String(word).toLowerCase())) + 1;
const CURRENT_RE = /^(?:present|current|now|ongoing|today|to date|till date|حتى الآن|حتى الان|الآن|الان|حاليا|حالياً|مستمر)$/i;

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const str = v => (v === null || v === undefined ? '' : String(v).trim());
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripTags = s => String(s || '').replace(TAG_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
const isArabic = s => /[\u0600-\u06FF]/.test(s);

// Tool names people write in Arabic letters.
const ARABIC_TOOL_NAMES = [[/[إا]كسي?ل/g, 'Excel'], [/باور\s?بي\s?[آا]ي/g, 'Power BI'], [/باور\s?بوينت|بوربوينت/g, 'PowerPoint'], [/[أا]ودو/g, 'Odoo'], [/[أا]وراكل/g, 'Oracle'], [/[أا]وتوكاد/g, 'AutoCAD'], [/زنديسك/g, 'Zendesk'], [/كويك\s?بوكس/g, 'QuickBooks'], [/فوتوشوب/g, 'Photoshop']];

function normal(text) {
  let raw = String(text || '').normalize('NFKC');
  if (isArabic(raw)) for (const [re, name] of ARABIC_TOOL_NAMES) raw = raw.replace(re, name);
  return normalizeArabicForComparison(raw)
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
}

/** Letters-and-digits tokens, folded so "Riyadh," equals "riyadh" and "الرياض" equals "رياض". */
function foldToken(token) {
  let t = token.toLowerCase().replace(/'s$/, '');
  if (isArabic(t)) {
    t = t.replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/^(?:وال|بال|فال|كال|ال|لل)(?=.{3})/, '');
  }
  return t;
}
const tokensOf = text => (normal(text).match(/[\p{L}\p{N}][\p{L}\p{N}+#'./&-]*[\p{L}\p{N}+#]|[\p{L}\p{N}]/gu) || []).map(foldToken);

/** Crude stem that lets "resolved/resolving/resolution" and close Arabic forms meet. */
function stem(token) {
  if (/\d/.test(token)) return token;
  if (isArabic(token)) return token.replace(/^[وبلفك](?=.{4})/, '').replace(/(?:ات|ون|ين|ها|هم|ية|يه|ه|ا|ي)$/, '').slice(0, 5);
  return token.replace(/(?:ations?|ing|ed|es|s|ly|ment|er|or)$/, m => (token.length - m.length >= 3 ? '' : m)).slice(0, 6);
}

const STOP = new Set(('a an the and or of to for with by on in at from that this was were are is into through using used via per while as it its be been have has had ' +
  'i my me we our you your their they them he she his her who which what when where than then also both each more most other some such up out over under about not no but if so ' +
  'work worked working role roles team teams year years month months day days week weeks new well including within during after before between ' +
  'في من على إلى الى عن مع أن ان إن هذا هذه التي الذي كما او أو ثم حتى بين خلال كل قد').split(/\s+/).map(foldToken));
const contentStems = text => [...new Set(tokensOf(text).filter(t => t.length > 2 && !STOP.has(t)).map(stem))];

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

const ONES = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const AR_ONES = { ثلاث: 3, ثلاثة: 3, أربع: 4, أربعة: 4, اربع: 4, اربعة: 4, خمس: 5, خمسة: 5, ست: 6, ستة: 6, سبع: 7, سبعة: 7, ثماني: 8, ثمانية: 8, ثمان: 8, تسع: 9, تسعة: 9, عشر: 10, عشرة: 10, عشرين: 20, عشرون: 20, ثلاثين: 30, ثلاثون: 30, أربعين: 40, أربعون: 40, خمسين: 50, خمسون: 50, ستين: 60, ستون: 60, سبعين: 70, سبعون: 70, ثمانين: 80, ثمانون: 80, تسعين: 90, تسعون: 90 };
const AR_DUAL = { عامين: '2 year', سنتين: '2 year', شهرين: '2 month', يومين: '2 day', أسبوعين: '2 week', ساعتين: '2 hour', مرتين: '2', موظفين: null };
const SCALE = { k: 1e3, thousand: 1e3, ألف: 1e3, الف: 1e3, آلاف: 1e3, m: 1e6, mn: 1e6, million: 1e6, مليون: 1e6, ملايين: 1e6, bn: 1e9, billion: 1e9, مليار: 1e9 };
const UNITS = [
  ['minute', 1, /^(?:min|mins|minutes?|دقيقة|دقائق|دقيقه)$/], ['minute', 60, /^(?:h|hr|hrs|hours?|ساعة|ساعات|ساعه)$/], ['minute', 1 / 60, /^(?:s|sec|secs|seconds?|ثانية|ثواني|ثوان)$/],
  ['day', 1, /^(?:days?|يوم|يوما|ايام|أيام)$/], ['day', 7, /^(?:weeks?|أسبوع|اسبوع|أسابيع|اسابيع)$/], ['day', 30, /^(?:months?|شهر|شهرا|أشهر|اشهر|شهور)$/], ['day', 365, /^(?:yrs?|years?|سنة|سنه|سنوات|عام|عاما|أعوام|اعوام)$/]
];
const UNIT_SRC = 'min|mins|minutes?|h|hrs?|hours?|secs?|seconds?|days?|weeks?|months?|yrs?|years?|دقيقة|دقائق|دقيقه|ساعة|ساعات|ساعه|ثانية|ثواني|ثوان|يوما?|[أا]يام|[أا]سبوع|[أا]سابيع|شهرا?|[أا]شهر|شهور|سنة|سنه|سنوات|عاما?|[أا]عوام';
const NUMBER_RE = new RegExp(
  '(?<![\\p{L}\\p{N}.])(\\d{1,3}(?:[, ]\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)' + // 12,000 | 6.5
  '(st|nd|rd|th)?(?:\\s?(k|mn?|bn|thousand|million|billion|[أا]لف|آلاف|مليون|ملايين|مليار)(?![\\p{L}\\p{N}]))?' +
  `(?:\\s?(%|percent\\b|per cent\\b|pct\\b)|[\\s-]?\\+?\\s?(?:(?:working|business|calendar)\\s)?(${UNIT_SRC})(?![\\p{L}\\p{N}]))?`, 'giu');

// "a six-figure saving", "multi-million budget": an order of size, not a figure.
const SIZE_RE = /\b(four|five|six|seven|eight|nine|[4-9])[-\s]figures?\b|\bmulti[-\s]?(thousand|million|billion)\b/gi;
const readSizes = text => [...normal(text).matchAll(SIZE_RE)].map(m => {
  const word = (m[1] || '').toLowerCase();
  const digits = ONES[word] || Number(word);
  const unit = m[2] ? SCALE[m[2].toLowerCase()] : 0;
  return unit ? { raw: m[0], min: unit * 2, max: unit * 1000 } : { raw: m[0], min: 10 ** (digits - 1), max: 10 ** digits };
});

/** Number words to digits ("twenty-five agents", "ثلاث سنوات"), comparison only. */
function numeralize(text) {
  const words = Object.keys(ONES).join('|');
  let s = text.replace(SIZE_RE, ' ').replace(new RegExp(`\\b(?:${words}|\\d+|one|a)[-\\s](?:halves|half|thirds?|quarters?|fifths?|tenths?)\\b`, 'gi'), ' ') // a fraction is a way of telling, not a figure
    .replace(/\b(?:the|these|those|other|last|first)\s+(?:two|three|four|five)\b(?!\s+(?:years?|months?|weeks?|days?|hours?))/gi, ' ') // "brings the two together"
    .replace(/\b(?:two|three|four)\s+(?:things|reasons|sides|ways|points|parts|halves|worlds)\b/gi, ' ')
    .replace(/\b(\d{1,2})(?::(\d\d))?\s?([ap])\.?m\b\.?/gi, (m, h, min, half) => `${(Number(h) % 12) + (half.toLowerCase() === 'p' ? 12 : 0)}:${min || '00'}`)
    .replace(new RegExp(`\\b(${words})(?:[-\\s](${words}))?(?:[-\\s](hundred))?\\b`, 'gi'), (m, a, b, h) => {
    const x = ONES[a.toLowerCase()];
    const y = b ? ONES[b.toLowerCase()] : 0;
    if (b && !(x >= 20 && y < 10)) return `${x} ${y}${h ? '00' : ''}`;
    return String((x + y) * (h ? 100 : 1));
  });
  s = s.replace(/\btwice\b(?!\s+(?:the|as|that|my|our))/gi, '2 times').replace(/\bthrice\b/gi, '3 times').replace(/\b(?:a|one)\s+hundred\b/gi, '100').replace(/\bdouble[- ]digit\b/gi, ' ');
  if (isArabic(s)) {
    s = s.replace(/([\u0600-\u06FF]+)\s+و([\u0600-\u06FF]+)/g, (m, a, b) => { // خمسة وثمانين = 85
      const x = AR_ONES[a.replace(/^[وبل](?=\S{3})/, '')];
      const y = AR_ONES[b];
      return x < 10 && y >= 20 ? String(x + y) : m;
    });
    s = s.replace(/[\u0600-\u06FF]+/g, w => {
      const bare = w.replace(/^[وبل](?=\S{3})/, '');
      if (Object.prototype.hasOwnProperty.call(AR_ONES, bare)) return String(AR_ONES[bare]);
      if (AR_DUAL[bare]) return AR_DUAL[bare];
      return w;
    });
  }
  return s;
}

function readNumbers(text) {
  const s = numeralize(normal(text));
  const out = [];
  NUMBER_RE.lastIndex = 0;
  let m;
  while ((m = NUMBER_RE.exec(s)) !== null) {
    const after = s.slice(m.index + m[1].length);
    const clock = after.match(/^:(\d\d)(?!\d)/);
    if (clock) { out.push({ value: Number(m[1]) * 100 + Number(clock[1]), pct: false, unit: 'clock', base: Number(m[1]) * 100 + Number(clock[1]), isYear: false, raw: `${m[1]}:${clock[1]}`, index: m.index, before: '' }); NUMBER_RE.lastIndex = m.index + m[1].length + 3; continue; }
    if (/^\/7\b/.test(after) && m[1] === '24') { NUMBER_RE.lastIndex = m.index + 4; continue; } // the idiom 24/7
    if (!m[3] && !m[4] && !m[5] && !m[2] && /^(?:[A-Z]{1,2}(?![a-z])|x\d)/.test(after)) continue; // 3D, 5S, 4x4
    const plain = Number(m[1].replace(/[, ]/g, ''));
    const value = Math.round(plain * (m[3] ? SCALE[m[3].toLowerCase()] : 1) * 1e6) / 1e6;
    const unitWord = m[5] ? m[5].toLowerCase() : '';
    const unit = UNITS.find(u => u[2].test(unitWord));
    const isYear = /^(?:19[5-9]\d|20\d\d)$/.test(m[1]) && !m[3] && !m[4] && !unit;
    out.push({ value, pct: Boolean(m[4]), unit: unit ? unit[0] : '', base: unit ? value * unit[1] : value, isYear, raw: m[0].trim(), index: m.index, before: s.slice(Math.max(0, m.index - 24), m.index), plus: m[0].includes('+') || /^\+(?!\d)/.test(s.slice(m.index + m[0].length)), of: contentStems(s.slice(m.index + m[0].length).split(/[.,;:()]|\s(?:and|with|on|in|at|for|from|when|before|until|و|في|من|مع|عند)\s/)[0].split(/\s+/).slice(0, 4).join(' ')) });
  }
  return out;
}

/** "Mar 2022", "March 2022", "2022-03", "03/2022", "مارس 2022" -> "2022-03". */
function readMonths(text) {
  const s = normal(text).toLowerCase();
  const out = [];
  const add = (y, m, raw) => { if (m >= 1 && m <= 12) out.push({ key: `${y}-${String(m).padStart(2, '0')}`, raw }); };
  for (const m of s.matchAll(new RegExp(`(?<![\\p{L}])(${MONTH_SRC})\\.?,?\\s+((?:19|20)\\d\\d)`, 'gu'))) add(m[2], monthNumber(m[1]), m[0]);
  // "between January and October 2025" gives January its year too.
  for (const m of s.matchAll(new RegExp(`(?<![\\p{L}])(${MONTH_SRC})\\.?\\s*(?:and|to|until|through|[-–—]|و|إلى|حتى)\\s*(?:${MONTH_SRC})\\.?,?\\s+((?:19|20)\\d\\d)`, 'gu'))) add(m[2], monthNumber(m[1]), m[0]);
  for (const m of s.matchAll(/(?<!\d)((?:19|20)\d\d)-(0[1-9]|1[0-2])(?!\d)/g)) add(m[1], Number(m[2]), m[0]);
  for (const m of s.matchAll(/(?<![\d.])(0?[1-9]|1[0-2])[/.-]((?:19|20)\d\d)(?!\d)/g)) add(m[2], Number(m[1]), m[0]);
  return out;
}

function parseDate(raw) {
  const s = normal(raw).trim();
  if (!s) return { empty: true };
  if (CURRENT_RE.test(s)) return { current: true };
  const written = readWrittenDate(s);
  if (written) return written;
  const month = readMonths(s)[0];
  const year = (s.match(/(?:19|20)\d\d/) || [])[0];
  return { year: year ? Number(year) : null, month: month ? Number(month.key.slice(5)) : null };
}

// ---------------------------------------------------------------------------
// What the user said
// ---------------------------------------------------------------------------

const UNFINISHED_RE = /\b(?:in[\s-]progress|ongoing|stud(?:y|ying|ies)\s+(?:for|towards?)|pursuing|working\s+towards?|preparing\s+for|enrolled|expect(?:ed|s|ing)?|(?:one|two|three|\d+)\s+of\s+(?:the\s+)?(?:two|three|four|five|six|\d+)\s+(?:modules?|parts?|papers?|exams?|levels?)|planned|planning|scheduled|booked|not\s+(?:yet|finished|completed?)|un(?:finished|completed)|did(?:n't| not)\s+(?:finish|complete|pass|sit)|(?:half|part|most|thirds?|quarters?)(?:[\s-]|\s+of\s+the\s+)?way|started\s+(?:the|a|my)|awaiting|due\s+(?:in|to)|expired?|lapsed|out\s+of\s+date|no\s+longer\s+valid|failed|not\s+(?:taken|done|renewed|passed)|did(?:n't| not)\s+renew|renewal)\b|قيد\s+(?:الدراسة|الإنجاز|التنفيذ|الاعداد)|أدرس|ادرس|لم\s+\S{0,3}(?:كمل|كتمل|نته|حصل|جتز)\S*|متوقع|منتهي|انتهت\s+صلاحي|جار[يٍ]/iu;
const DENIAL_RE = /\b(?:no|not|never|without|haven't|hasn't|don't|didn't|did not|do not|have not|lack(?:s|ed|ing)?)\b(?:\s+\w+){0,4}?\s+(?:experience|exposure|used?|using|worked?|know|knowledge|touched|hold|held|certified|licen[cs]ed|studied|qualification)\b|(?:لا|لم|ليس|بدون)\s+(?:أملك|املك|أعرف|اعرف|أستخدم|استخدم|لدي|خبرة|أعمل|اعمل)/iu;

const isHeld = obj => Boolean(obj && typeof obj === 'object' && (
  obj.pendingConfirmation === true ||
  (obj.status !== undefined && str(obj.status).toUpperCase() !== 'VERIFIED') ||
  hasConfirmMarker(obj)));

const fieldHeld = (obj, value, ...keys) => obj.pendingConfirmation === true || CONFIRM_RE.test(str(value)) ||
  keys.some(k => obj[k] !== undefined && str(obj[k]).toUpperCase() !== 'VERIFIED');

/** Months between two dates, or null when they are not known. */
function monthsBetween(start, end) {
  if (!start.year || !(end.year || end.current)) return null;
  const now = new Date();
  const e = end.current ? now.getFullYear() * 12 + now.getMonth() + 1 : end.year * 12 + (end.month || 12);
  return e - (start.year * 12 + (start.month || 1));
}

/**
 * Everything the user said, as a flat list of facts.
 * @param {Object} dossier
 * @param {string[]} [extra] statements from the chat that are not saved yet
 */
function collectFacts(dossier, extra = []) {
  const d = dossier && typeof dossier === 'object' ? dossier : {};
  const c = d.candidate || {};
  const facts = [];
  const add = (kind, text, more = {}) => { const t = stripTags(text); if (t && !CONFIRM_RE.test(t)) facts.push({ kind, text: t, ...more }); };

  const employers = (Array.isArray(d.employers) ? d.employers : []).filter(e => e && !isHeld(e)).map(e => ({
    ...e,
    start: parseDate(e.startDate || e.startYear || ''),
    end: e.isCurrent ? { current: true } : parseDate(e.endDate || e.endYear || '')
  }));
  let careerMonths = 0;
  for (const e of employers) {
    const span = monthsBetween(e.start, e.end);
    e.months = span;
    if (span > 0) careerMonths += span;
    const when = d1 => (d1.current ? 'present' : [d1.month ? MONTHS[d1.month - 1][0] : '', d1.year || ''].filter(Boolean).join(' '));
    add('employer', [e.title, e.name, e.location, [when(e.start), when(e.end)].filter(Boolean).join(' to ')].map(str).filter(Boolean).join(', '), { employerId: e.id });
  }
  for (const claim of filterVisibleClaims({ claims: Array.isArray(d.claims) ? d.claims : [] }, {}).visible) {
    if (isHeld(claim) || claimHasConfirmMarker(claim)) continue;
    const more = [...(claim.metrics || []), ...(claim.tools || []), ...(claim.technologies || [])]
      .map(m => (m && typeof m === 'object' ? [m.value, m.unit].filter(v => v !== undefined).join(' ') : str(m))).filter(Boolean);
    add('claim', str(claim.text) || str(claim.statement), { id: str(claim.id).replace(/^\[|\]$/g, ''), employerId: claim.employerId, extra: more.join(', ') });
    if (claim.role) add('title', claim.role, { employerId: claim.employerId });
  }
  for (const x of (Array.isArray(d.degrees) ? d.degrees : [])) if (x && !isHeld(x)) add('credential', typeof x === 'string' ? x : [x.degree, x.field, x.institution, x.year || x.date, x.grade, x.thesis, x.note, x.startYear, x.endYear].map(str).filter(Boolean).join(', '), typeof x === 'string' ? {} : { main: [x.degree, x.field].map(str).filter(Boolean).join(' ') });
  for (const x of (Array.isArray(d.certifications) ? d.certifications : [])) {
    if (!x || isHeld(x)) continue;
    const expires = typeof x === 'object' ? str(x.expires || x.expiry || x.expiryDate) : '';
    const until = expires || (str(x.note).match(/valid (?:until|to|till|through) ([\w\s/-]+)/i) || [])[1] || '';
    const over = until && parseDate(until).year && monthsBetween(parseDate(until), { current: true }) > 1;
    add('credential', typeof x === 'string' ? x : [x.name, x.issuer, x.year || x.date, x.note, expires && (over ? `expired ${expires}` : `valid until ${expires}`), !expires && over && 'expired'].map(str).filter(Boolean).join(', '), { main: str(typeof x === 'string' ? x.split(/[,(]/)[0] : x.name) });
  }
  const sq = resolveSkillQuarantine(d);
  if (!sq.allBlocked) {
    const groups = Array.isArray(d.skills) ? { skills: d.skills } : (d.skills || {});
    for (const items of Object.values(groups)) {
      for (const it of (Array.isArray(items) ? items : [])) if (sq.isSkillItemAllowed(it)) add('skill', sq.getSkillName(it));
    }
  }
  const field = (value, ...keys) => { if (value && !fieldHeld(c, value, ...keys)) add('candidate', value); };
  field(c.summary, 'summaryStatus');
  if (c.currentTitle && !fieldHeld(c, c.currentTitle, ...TITLE_STATUS_KEYS)) add('title', c.currentTitle);
  field(c.location, 'locationStatus');
  field(c.workAuthorization, 'workAuthorizationStatus');
  field(c.relocationPreference, 'relocationPreferenceStatus');
  if (Number.isFinite(c.noticePeriodDays) && !fieldHeld(c, '', 'noticePeriodStatus')) add('candidate', `notice period ${c.noticePeriodDays} days`);
  const p = d.preferences || {};
  if (p.relocation && typeof p.relocation === 'string') add('candidate', p.relocation);
  if (p.noticePeriod) add('candidate', `notice period ${typeof p.noticePeriod === 'object' ? JSON.stringify(p.noticePeriod) : p.noticePeriod}`);
  for (const w of (Array.isArray(p.workRights) ? p.workRights : [])) add('candidate', `right to work in ${str(w.country)}: ${str(w.status)}`);
  for (const l of [...(Array.isArray(p.languages) ? p.languages : []), ...(Array.isArray(d.languages) ? d.languages : [])]) {
    if (l && !isHeld(l)) add('language', typeof l === 'string' ? l : `${str(l.name || l.language)}: ${str(l.level || l.fluency)}`);
  }
  for (const g of (Array.isArray(d.gaps) ? d.gaps : [])) add('gap', `Career break ${str(g.from)} to ${str(g.to)}: ${str(g.note)}`);
  for (const key of ['awards', 'clearances', 'projects', 'volunteering', 'publications', 'memberships']) {
    for (const x of (Array.isArray(d[key]) ? d[key] : [])) if (x && !isHeld(x)) add('claim', typeof x === 'string' ? x : Object.values(x).filter(v => typeof v !== 'object').map(str).join(', '));
  }
  for (const x of [...(Array.isArray(d.facts) ? d.facts : []), ...extra]) add('claim', typeof x === 'string' ? x : str(x && x.text));
  return { facts, employers, careerMonths, candidate: c };
}

// ---------------------------------------------------------------------------
// Vocabulary of names and terms
// ---------------------------------------------------------------------------

const VENDOR = new Set(['microsoft', 'ms', 'google', 'adobe', 'apache', 'amazon', 'oracle', 'ibm', 'atlassian', 'autodesk']);
// Business shorthand anyone may use: never evidence of a tool, an employer or a certificate.
const PLAIN_ACRONYMS = new Set(('cv hr it kpi kpis sla slas crm erp sop sops b2b b2c qa qc roi p&l pl ceo cfo coo cto ngo ngos eu uk us usa uae ksa gcc mena emea apac faq faqs vip id pdf ' +
  'l1 l2 l3 q1 q2 q3 q4 am pm hse ehs ppe r&d ai ui ux seo csat nps aht fcr ot tv vat iso rfp rfq rfi boq bom moq otif s&op icu er ed gp nhs hse or ar en k-12 l&d lms jd kg km ok dr mr mrs ms eng phd msc bsc ba ma ' +
  'fmcg sme smes i\'m i\'ve i\'d').split(' '));
const COMMON_CAPS = new Set(('i monday tuesday wednesday thursday friday saturday sunday ramadan eid hajj christmas easter black present dear sincerely regards yours kind best hiring manager team sir madam ' +
  'arab arabic english french german spanish british irish saudi egyptian indian gulf middle east europe european africa african asia asian western eastern northern southern north south west ' +
  'agile lean scrum kanban internet covid covid-19 bachelor master doctor university college institute school hospital company group ltd llc inc plc gmbh').split(' ').concat(MONTHS.flat()));
const LANGUAGES = ('english arabic french german spanish japanese mandarin chinese cantonese korean russian hindi urdu bengali tamil malay turkish italian portuguese dutch polish swedish norwegian danish finnish greek persian farsi hebrew swahili tagalog filipino romanian ukrainian czech hungarian thai vietnamese indonesian amharic yoruba hausa igbo zulu afrikaans ' +
  'الإنجليزية العربية الفرنسية الألمانية الإسبانية التركية الإيطالية الصينية الروسية الأردية الفارسية').split(' ');
// Tools named in lower case or as ordinary words that a capital letter alone cannot reveal.
const MORE_TOOLS = ['Dynamics 365', 'QuickBooks', 'Xero', 'NetSuite', 'Odoo', 'Zoho', 'Workday', 'BambooHR', 'SuccessFactors', 'Taleo', 'AutoCAD', 'Revit', 'SolidWorks', 'Primavera', 'MS Project', 'Procore', 'Aconex', 'Photoshop', 'Illustrator', 'InDesign', 'Canva', 'Figma', 'HubSpot', 'Marketo', 'Mailchimp', 'Shopify', 'WordPress', 'Genesys', 'Freshdesk', 'Intercom', 'ServiceNow', 'Jira', 'Confluence', 'Asana', 'Trello', 'SQL', 'VBA', 'SPSS', 'Stata', 'Matlab', 'Looker', 'Google Analytics', 'Moodle', 'Articulate', 'Storyline', 'Captivate', 'Camtasia', 'Epic', 'Cerner', 'Meditech', 'Maximo', 'Infor', 'Kinaxis', 'Blue Yonder', 'Anaplan', 'Opera PMS', 'Siemens S7', 'WMS', 'Google Sheets', 'PowerPoint', 'SharePoint', 'Power Automate', 'Power Query', 'Copilot', 'ChatGPT'];
const EVERYDAY_WORDS = new Set(['swift', 'dart', 'beam', 'spark', 'hive', 'rust', 'ruby', 'argo', 'temporal', 'phoenix', 'flask', 'oracle', 'excel', 'celery', 'epic', 'intercom', 'storyline', 'articulate', 'captivate', 'illustrator', 'infor', 'lambda', 'react', 'node', 'julia', 'perl', 'looker', 'confluence', 'primavera', 'cassandra', 'angular', 'copilot', 'camtasia', 'argo cd', 'go', 'c', 'r']);

const CREDENTIAL_GROUPS = [
  ['bachelor', /\b(?:[Bb]achelor(?:'?s)?|B\.?\s?[Ss][Cc]|B\.?A|B\.?Eng|B\.?Com|BBA|B\.?S\.?(?=\s+(?:(?:in|of)\b|\p{Lu}))|B\.?Tech|B\.?Ed|[Uu]ndergraduate degree|BSN)\b|بكالوريوس|ليسانس/u],
  ['master', /\b(?:[Mm]aster'?s\b(?!\s+data)|Master\s+(?:of|in)\b|[Mm]aster\s+degree\b|M\.?\s?[Ss][Cc]\b|M\.?A\b|M\.?Eng\b|MBA\b|M\.?S\.?(?=\s+(?:in|of)\b|$)|MS(?=\s+(?!Excel|Office|Word|Project|Access|Teams|Power|Dynamics|SQL|Azure|Outlook|Windows|Share|Visio|Planner|Forms|365)\p{Lu})|M\.?Ed\b|M\.?Phil\b)|ماجستير/u],
  ['doctorate', /\b(?:ph\.?\s?d|doctorate|d\.?\s?phil|doctor of)\b|دكتوراه/i],
  ['diploma', /\bdiploma\b|دبلوم/i],
  ['law degree', /\b(?:LL\.?\s?[MB]|J\.?D)\b/], ['medical degree', /\b(?:M\.D\.|MD\b|medical doctor)/i],
  ['clearance', /\b(?:security clearance|top secret|ts\/sci)\b/i],
  ['university', /\b(?:harvard|stanford|oxford|cambridge|yale|princeton|columbia university|berkeley|caltech|wharton|insead|MIT)\b/i],
  ['pmp', /\bpmp\b|project management professional/i], ['prince2', /\bprince\s?2\b/i], ['cfa', /\bcfa\b/i], ['cma', /\bcma\b/i], ['cpa', /\bcpa\b/i], ['acca', /\bacca\b/i], ['ca', /\bchartered accountant\b/i],
  ['cipd', /\bcipd\b/i], ['shrm', /\bshrm(?:-?[cs]p)?\b/i], ['phr', /\ba?s?phri?\b/i], ['nebosh', /\bnebosh\b/i], ['iosh', /\biosh\b/i], ['osha', /\bosha\b/i], ['itil', /\bitil\b/i], ['cisco', /\bccn[ap]\b/i], ['cissp', /\bcissp\b/i],
  ['apics', /\b(?:cscp|cpim|cltd|apics)\b/i], ['cips', /\bm?cips\b/i], ['six sigma', /\b(?:six sigma|(?:green|black|yellow|white) belt)\b/i],
  ['award', /\b(?:award|prize|medal|patents?|employee of the (?:month|year))\b|(?<![\p{L}])(?:جائزة|براءة اختراع)(?![\p{L}])/iu],
  ['kubernetes cert', /\bck(?:ad|a|s)\b/i], ['bls', /\bbls\b|basic life support/i], ['acls', /\bacls\b|advanced cardi\w+ life support/i], ['pals', /\bpals\b|p(?:a)?ediatric advanced life support/i], ['ielts', /\bielts\b/i], ['toefl', /\btoefl\b/i], ['celta', /\bcelta\b/i], ['tefl', /\bte[fs]o?l\b/i],
  ['haccp', /\bhaccp\b/i], ['cisa', /\bcisa\b/i], ['cia', /\bcertified internal auditor\b/i], ['scrum master', /\b(?:csm|psm|certified scrum\s?master)\b/i]
];
// Short and long names of the same degree.
const DEGREE_NAMES = [[/\bB\.?\s?Com\b/i, 'Bachelor of Commerce'], [/\bB\.?\s?Sc\b/i, 'Bachelor of Science'], [/\bB\.?A\b/, 'Bachelor of Arts'], [/\bBBA\b/, 'Bachelor of Business Administration'], [/\bB\.?\s?Eng\b/i, 'Bachelor of Engineering'], [/\bLL\.?B\b/, 'Bachelor of Laws'],
  [/\bM\.?\s?Sc\b/i, 'Master of Science'], [/\bM\.?A\b/, 'Master of Arts'], [/\bMBA\b/, 'Master of Business Administration'], [/\bM\.?\s?Eng\b/i, 'Master of Engineering']];
const spellDegree = text => [text, ...DEGREE_NAMES.filter(([re]) => re.test(text)).map(([, long]) => long)].join(' ');
// Where a line goes on to say what came of it.
const OUTCOME_RE = /(?:,?\s(?:so that|so the|which (?:cut|led|gave|made|meant|saved|helped|let|kept)|resulting in|leading to|meaning|ensuring|enabling|allowing)(?!\p{L})|،?\s(?:مما|بحيث|وبذلك|ما أدى إلى)(?!\p{L}))\s*(.{8,})$/iu;
const CERT_WORD_RE = /\b(?:certified|certification|licen[cs]ed|licen[cs]e|chartered|accredited|registered (?:nurse|engineer|pharmacist|dentist|architect|teacher))\b|(?<![\p{L}])(?:معتمد[ةه]?|مرخص[ةه]?|رخصة|شهادة\s+احترافية)(?![\p{L}])/iu;

const ROLE_NOUN_SRC = '(?:agent|analyst|engineer|developer|architect|manager|director|lead|leader|officer|scientist|consultant|specialist|coordinator|administrator|assistant|executive|president|vp|head|principal|founder|partner|nurse|matron|accountant|electrician|lawyer|physician|doctor|surgeon|pharmacist|therapist|teacher|lecturer|professor|instructor|trainer|researcher|designer|writer|editor|recruiter|advis[eo]r|audit[o]r|controller|technician|operator|planner|buyer|supervisor|foreman|chef|cook|waiter|driver|clerk|cashier|representative|associate|intern|trainee|generalist|strategist|translator|librarian|superintendent|surveyor|inspector|estimator|storekeeper|receptionist|secretary|owner|chief)';
const ROLE_NOUN_RE = new RegExp(`\\b${ROLE_NOUN_SRC}s?\\b`, 'i');
// Rank words that raise a title. Equivalents share a row so an Arabic CV can carry an English title.
const RANKS = [
  ['junior', /\bjunior\b|\bjr\b|مبتدئ/i], ['senior', /\bsenior\b|\bsr\b|(?<![\p{L}])(?:أول|اول|أولى|كبير|كبيرة)(?![\p{L}])/iu], ['lead', /\b(?:team\s+)?lead(?:er)?\b|\bforeman\b|(?<![\p{L}])(?:قائدة?|رئيسة?\s+(?:فريق|قسم|وردية|شعبة))(?![\p{L}])/iu],
  ['supervisor', /\bsupervisor\b|\bsuperintendent\b|(?<![\p{L}])(?:مشرفة?|مراقبة?)(?![\p{L}])/iu], ['manager', /\bmanager\b|(?<![\p{L}])(?:مديرة?)(?![\p{L}])/iu], ['head', /\bhead\b|(?<![\p{L}])(?:رئيسة?)(?![\p{L}])/iu],
  ['director', /\bdirector\b/i], ['principal', /\bprincipal\b/i], ['staff', /\bstaff (?:engineer|developer|scientist)\b/i], ['vp', /\bvp\b|\bvice\s+president\b|نائب\s+(?:ال)?رئيس/i],
  ['chief', /\bchief\b|\bc[etfoi]o\b|رئيس\s+تنفيذي|الرئيس\s+التنفيذي/i], ['partner', /\bpartner\b|شريك/i], ['founder', /\bfounder\b|مؤسس/i]
];

const NOT_MINE_RE = /\b(?:not|never|no|haven't|without|yet to|(?:still|currently|now|am|been) learning|learning (?:to|how)|(?:to|will|can) learn|new to)\b[^.;]{0,40}$|(?<![\p{L}])(?:لم|لا|ليس|بدون|أتعلم)(?![\p{L}])[^.;،]{0,40}$/iu;
const isAboutThem = (sentence, job) => /\b(?:your?|yours|the (?:role|position|post|vacancy|advert|posting)|you're)\b|(?<![\p{L}])(?:لديكم|شركتكم|مؤسستكم|فريقكم|الوظيفة|إعلانكم|لكم|بكم)(?![\p{L}])/iu.test(sentence) ||
  Boolean(job && job.company && normal(sentence).toLowerCase().includes(normal(job.company).toLowerCase()));

const NEGATIVE_CUE_RE = /\b(?:no|not|never|without|zero|lack\w*|neither|nor|unfamiliar|yet|instead|reject\w*|avoid\w*|cannot|none)\b|n't\b|(?<![\p{L}])(?:لا|لم|ليس|بدون|لن)(?![\p{L}])/iu;
const TOOL_ALIASES = { ts: 'typescript', js: 'javascript', node: 'node.js', nodejs: 'node.js', reactjs: 'react', 'react.js': 'react', k8s: 'kubernetes', golang: 'go' };
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}+#'./&-]*[\p{L}\p{N}+#]|[\p{L}\p{N}]/gu;

/** Lookup over the user's own words: tokens, initials ("Basic Life Support" -> BLS) and denied names. */
function buildVocabulary(facts) {
  const tokens = new Set();
  const denied = new Set();
  const languages = new Set(); // C and Go are only skills where the sentence says so ("C-suite", "go-live" do not)
  let all = '';
  const keep = t => { tokens.add(t); t.split(/[-/.&]/).forEach(x => x && tokens.add(x)); };
  for (const f of facts) {
    const refused = new Set();
    for (const clause of normal(f.text).split(/[;.](?=\s|$)|(?<=(?:no|not|never|without|n't|لم|لا)\b[^(]*)(?=\()|\b(?:except|apart from|other than|only)\b/i)) {
      const isNegative = NEGATIVE_CUE_RE.test(clause);
      const isDenial = isNegative && isArabic(clause) && DENIAL_RE.test(clause);
      for (const m of clause.matchAll(TOKEN_RE)) {
        const t = foldToken(m[0]);
        const isName = /^\p{Lu}/u.test(m[0]) || TECH_CATALOG.some(x => x.name === t);
        if (isNegative && isName && (isDenial || isToolMentionNegated(clause, m.index, m[0].length))) t.split(/[/&]/).filter(Boolean).forEach(x => { refused.add(x); denied.add(x); }); else keep(t);
      }
      for (const lang of ['c', 'go']) if (f.kind === 'skill' && new RegExp(lang === 'go' ? '^(?:go|golang)$' : '^c$', 'i').test(clause.trim())) languages.add(lang);
      all += ` ${clause} ;`;
    }
    if (f.kind !== 'skill') for (const lang of ['c', 'go']) if (normal(f.text).split(/[;.](?=\s|$)/).some(c => provesLanguageInClause(lang, c))) languages.add(lang);
    const isRefused = t => refused.has(t) || [...refused].some(x => (TOOL_ALIASES[x] || x) === (TOOL_ALIASES[t] || t) || TECH_CATALOG.some(c => techMatchesText(c, x) && techMatchesText(c, t)));
    for (const t of tokensOf(f.extra || '')) if (refused.size && isRefused(t)) denied.add(t); else { keep(t); if (t === 'c' || t === 'go') languages.add(t); }
    all += ` ${f.extra || ''} ;`;
  }
  for (const t of tokens) denied.delete(t);
  const acronyms = new Set(all.match(/\b[A-Z]{3,6}\b/g) || []);
  const low = all.toLowerCase();
  const words = low.match(/[\p{L}\p{N}]+/gu) || [];
  const initials = new Set();
  for (let n = 2; n <= 5; n++) for (let i = 0; i + n <= words.length; i++) initials.add(words.slice(i, i + n).map(w => w[0]).join(''));
  const stems = new Set([...tokens].map(stem));
  const has = word => {
    const t = foldToken(normal(word)).replace(/^golang$/, 'go');
    if (!t) return true;
    if (t === 'c' || t === 'go') return languages.has(t);
    if (tokens.has(t) || tokens.has(t.replace(/s$/, '')) || tokens.has(`${t}s`)) return true;
    if (/^[a-z]{2,5}$/.test(t) && initials.has(t)) return true;
    const parts = t.split(/[-/.&]/).filter(Boolean);
    return parts.length > 1 && parts.every(p => tokens.has(p));
  };
  const hasPhrase = phrase => {
    const list = tokensOf(phrase);
    if (list.length && list.every(has)) return true;
    // The full name of something the user gave as an acronym.
    const short = list.filter(t => !STOP.has(t)).map(t => t[0]).join('').toUpperCase();
    return short.length > 2 && acronyms.has(short);
  };
  return { has, hasPhrase, denied, stems, text: low };
}

// ---------------------------------------------------------------------------
// Matching a sentence with the fact it comes from
// ---------------------------------------------------------------------------

function closestFact(sentence, facts, options = {}) {
  const ids = new Set(options.claimIds || []);
  const cited = facts.filter(f => f.id && ids.has(f.id));
  if (cited.length) return { text: cited.map(f => f.text).join(' '), facts: cited, score: 1 };
  const ids2 = options.employerIds && options.employerIds.length ? options.employerIds : null;
  const own = ids2 ? facts.filter(f => !f.employerId || ids2.includes(f.employerId)) : facts;
  const stems = contentStems(sentence);
  const numbers = new Set(readNumbers(sentence).filter(n => !n.isYear).map(n => n.value));
  let best = null;
  for (const f of own) {
    if (f.kind === 'skill' || f.kind === 'title') continue;
    const factStems = f.stems || (f.stems = new Set(contentStems(`${f.text} ${f.extra || ''}`)));
    const shared = stems.filter(s => factStems.has(s)).length;
    const sharedNumbers = readNumbers(`${f.text} ${f.extra || ''}`).filter(n => numbers.has(n.value)).length;
    if (!shared && !(isArabic(sentence) !== isArabic(f.text) && sharedNumbers)) continue;
    const score = (shared + sharedNumbers * 1.5) / Math.max(3, Math.min(stems.length, factStems.size));
    if (!best || score > best.score) best = { text: f.text, facts: [f], score };
  }
  return best && best.score >= 0.3 ? best : null;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

const UP_RE = /\b(?:increas\w+|rais\w+|grew|grow\w*|rose|lifted|boost\w*|up from|improv\w+ from)\b|زاد|رفع|ارتفع/iu;
const DOWN_RE = /\b(?:reduc\w+|cut|decreas\w+|lower\w*|dropp?\w*|fell|down from|shorten\w*|halv\w+)\b|خفض|قلل|قلص|انخفض/iu;
const TITLE_CONTEXT_RE = new RegExp(`(?:^|[.,;]\\s*)(?:as|being)\\s+(?:an?\\s+|the\\s+)?([^,.;]{3,60})|\\b(?:i\\s+(?:am|was)|i'm|worked\\s+as|working\\s+as|served\\s+as|serving\\s+as|acted\\s+as|acting\\s+as|promoted\\s+to|became|employed\\s+as|hired\\s+as|appointed(?:\\s+as)?|(?:my|current|previous)\\s+(?:role|job|post|position)\\s+(?:as|of)|years?\\s+as|experience\\s+as)\\s+(?:an?\\s+|the\\s+)?([^,.;]{3,60})`, 'giu');
const ARABIC_TITLE_RE = /(?:بصفتي|بصفتها|أعمل|اعمل|عملت|أشغل|شغلت|توليت|تولت)\s+(?:حالي[اً]*\s+)?(?:منصب\s+|بوظيفة\s+|كـ?\s*)?((?:[\u0600-\u06FF]+\s*){1,3})/gu;
const AIM_RE = /\b(?:mov(?:e|ing) into|transition\w*|seeking|aspiring|target\w*|towards?|looking for|applying|career change|retraining|future)\b|أتطلع|انتقال|أسعى/iu;

const COUNTRY_NAMES = (() => {
  const names = new Set(['riyadh', 'jeddah', 'dammam', 'khobar', 'makkah', 'mecca', 'madinah', 'medina', 'tabuk', 'abha', 'dubai', 'abu dhabi', 'sharjah', 'ajman', 'doha', 'manama', 'muscat', 'kuwait city', 'cairo', 'alexandria', 'giza', 'amman', 'beirut', 'baghdad', 'casablanca', 'tunis', 'istanbul', 'ankara', 'london', 'manchester', 'birmingham', 'dublin', 'cork', 'galway', 'paris', 'berlin', 'munich', 'hamburg', 'warsaw', 'krakow', 'gdansk', 'amsterdam', 'rotterdam', 'eindhoven', 'brussels', 'madrid', 'barcelona', 'rome', 'milan', 'nairobi', 'mombasa', 'lagos', 'abuja', 'accra', 'johannesburg', 'cape town', 'durban', 'mumbai', 'delhi', 'bengaluru', 'bangalore', 'chennai', 'pune', 'hyderabad', 'karachi', 'lahore', 'singapore', 'kuala lumpur', 'penang', 'jakarta', 'manila', 'sydney', 'melbourne', 'brisbane', 'perth', 'auckland', 'toronto', 'vancouver', 'new york', 'chicago', 'الرياض', 'جدة', 'الدمام', 'الخبر', 'مكة', 'دبي', 'أبوظبي', 'الشارقة', 'الدوحة', 'المنامة', 'مسقط', 'القاهرة', 'الإسكندرية', 'عمان', 'بيروت', 'بغداد', 'إربد', 'العقبة', 'الزرقاء']);
  try {
    const en = new Intl.DisplayNames(['en'], { type: 'region' });
    const ar = new Intl.DisplayNames(['ar'], { type: 'region' });
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const a of A) for (const b of A) {
      const n = en.of(a + b);
      if (n && n !== a + b) { names.add(n.toLowerCase()); names.add(ar.of(a + b)); }
    }
  } catch (_) { /* small runtimes without region names keep the city list */ }
  return [...names].filter(n => n.length > 3);
})();
const COUNTRY_STEMS = new Set(COUNTRY_NAMES.filter(n => /^[a-z]+$/.test(n)).map(n => n.slice(0, 5)));
// Cities the user may have given in one language and the draft in another.
const PLACE_PAIRS = { 'الرياض': 'riyadh', 'جدة': 'jeddah', 'الدمام': 'dammam', 'الخبر': 'khobar', 'مكة': 'makkah', 'دبي': 'dubai', 'أبوظبي': 'abu dhabi', 'الشارقة': 'sharjah', 'الدوحة': 'doha', 'المنامة': 'manama', 'مسقط': 'muscat', 'القاهرة': 'cairo', 'الإسكندرية': 'alexandria', 'عمان': 'amman', 'بيروت': 'beirut', 'بغداد': 'baghdad', 'إربد': 'irbid', 'العقبة': 'aqaba', 'الزرقاء': 'zarqa' };
const placeRe = new RegExp(`(?<![\\p{L}])[وبلفك]?(${COUNTRY_NAMES.map(escapeRe).sort((a, b) => b.length - a.length).join('|')})(?![\\p{L}])`, 'giu');
const placesIn = text => [...new Set([...normal(text).matchAll(placeRe)].map(m => PLACE_PAIRS[m[1]] || m[1].toLowerCase()))];

const AFRICA = { west: 'NG GH SN CI ML BF NE BJ TG GM GN SL LR MR CV', north: 'EG LY TN DZ MA SD', east: 'KE TZ UG RW ET SO DJ ER BI', south: 'ZA NA BW ZW ZM MZ LS SZ MW AO' };
const codes = list => list.split(' ');
const GULF = codes('SA AE QA KW BH OM');
// Parts of the world, with the countries that stand for them.
const REGIONS = [
  ['West Africa', /\bwest(?:ern)? africa\w*\b|غرب [إا]?فريقيا/iu, codes(AFRICA.west)], ['North Africa', /\bnorth(?:ern)? africa\w*\b|\bmaghreb\b|شمال [إا]?فريقيا|المغرب العربي/iu, codes(AFRICA.north)],
  ['East Africa', /\beast(?:ern)? africa\w*\b|شرق [إا]?فريقيا/iu, codes(AFRICA.east)], ['Southern Africa', /\bsouthern africa\w*\b/iu, codes(AFRICA.south)],
  ['the Gulf', /\b(?:gulf region|gulf countries|across the gulf|gcc)\b|دول الخليج|الخليج العربي/iu, GULF], ['the Middle East', /\bmiddle east\w*\b|\bmena\b|الشرق الأوسط/iu, [...GULF, ...codes('EG JO LB IQ SY PS YE TR IR IL')]],
  ['South Asia', /\bsouth(?:ern)? asia\w*\b|جنوب آسيا/iu, codes('IN PK BD LK NP')], ['Southeast Asia', /\bsouth[- ]?east asia\w*\b/iu, codes('ID MY PH SG TH VN')], ['Latin America', /\b(?:latin|south|central) america\w*\b/iu, codes('BR AR CL CO PE MX VE EC UY PY BO CR PA GT')],
  ['Eastern Europe', /\beast(?:ern)? europe\w*\b/iu, codes('PL CZ SK HU RO BG UA MD BY RU LT LV EE')], ['Scandinavia', /\b(?:scandinavia|nordic countries|nordics)\w*\b/iu, codes('SE NO DK FI IS')]
];
const HOURS = [
  ['early mornings', /\bearly[- ](?:mornings?|shifts?)\b|الصباح الباكر/iu], ['weekends', /\bweekends?\b|عطل[ةه]? نهاية الأسبوع|نهاية الأسبوع/iu], ['evenings', /\bevenings?\b|مسائي/iu],
  ['nights', /\b(?:overnight|nights?(?! manager)|night[- ]shifts?)\b|ليلي/iu], ['public holidays', /\b(?:public|bank) holidays?\b|العطل الرسمية/iu], ['overtime', /\bovertime\b|ساعات إضافية/iu]
];

/**
 * Splits a draft into the pieces to check. A structured CV keeps its fields,
 * so a bullet can be compared with the employer it stands under.
 */
function draftPieces(draft) {
  if (typeof draft === 'string') {
    const pieces = [];
    draft.split(/\r?\n/).forEach(line => {
      const clean = line.replace(/^\s*(?:#{1,6}|[-*•▪])\s*/, '').replace(/\*\*/g, '').trim();
      if (clean) splitSentences(clean).forEach(s => pieces.push({ where: 'text', text: s }));
    });
    return pieces;
  }
  const d = draft || {};
  const pieces = [];
  const textOf = v => (typeof v === 'object' && v !== null ? str(v.text) : str(v));
  const idsOf = v => [...(Array.isArray(v && v.claimIds) ? v.claimIds : []), ...[...textOf(v).matchAll(TAG_ID_RE)].map(m => m[1])].map(x => str(x).replace(/^\[|\]$/g, '').toUpperCase());
  splitSentences(textOf(d.summary)).forEach((s, i) => pieces.push({ where: 'summary', part: i, text: s, claimIds: idsOf(d.summary), summary: true }));
  (Array.isArray(d.sections) ? d.sections : []).forEach((x, si) => (x.items || []).forEach((it, i) => pieces.push({ where: `sections[${si}].items[${i}]`, text: textOf(it), claimIds: idsOf(it) })));
  (Array.isArray(d.experience) ? d.experience : []).forEach((job, j) => {
    if (!job) return;
    const under = { jobIndex: j, employer: str(job.employer || job.company || job.name), title: str(job.title || job.role) };
    splitSentences(str(job.intro)).forEach((s, i) => pieces.push({ where: `experience[${j}].intro`, part: i, text: s, claimIds: idsOf(s), ...under }));
    (Array.isArray(job.bullets) ? job.bullets : []).forEach((b, i) => pieces.push({ where: `experience[${j}].bullets[${i}]`, text: textOf(b), claimIds: idsOf(b), bulletIndex: i, ...under, held: isHeld(b) }));
  });
  return pieces;
}

/**
 * @param {Object} input
 * @param {Object} input.dossier the user's saved profile
 * @param {string[]} [input.facts] further statements from the chat
 * @param {string|Object} input.draft plain text, or a TailoredCvDocument
 * @param {Object} [input.job] { company, title, location, description }
 * @returns {{ ok: boolean, blocks: Object[], warnings: Object[] }}
 */
function checkFacts({ dossier = {}, facts: extra = [], draft, job = {} } = {}) {
  const known = collectFacts(dossier, extra);
  const { facts, employers, candidate } = known;
  const vocab = buildVocabulary(facts);
  // The same thing under another name: Argo CD for ArgoCD, Opera for PMS, a receptionist for a front desk agent.
  const said = readTerms(facts.map(f => `${f.text}. ${f.extra || ''}`).join(' .\n'));
  const isSaid = term => !/^(?:c|go|golang)$/i.test(term) && !tokensOf(term).some(t => vocab.denied.has(t)) && Boolean(said.shows(term));
  const plainPhrase = vocab.hasPhrase;
  vocab.hasPhrase = phrase => plainPhrase(phrase) || isSaid(phrase);
  const plainWord = vocab.has;
  vocab.has = word => plainWord(word) || (/-speaking$/i.test(word) && isSaid(String(word).replace(/-speaking$/i, ''))) || (String(word).length > 2 && isSaid(word));
  const jobVocab = buildVocabulary([{ text: [job.company, job.title, job.location, job.description || job.requirementsText].map(str).join('. ') }]);
  const nameVocab = buildVocabulary([{ text: [candidate.name, job.company, job.title, job.location, job.contact].map(str).join('. ') }]);
  const factNumbers = facts.flatMap(f => readNumbers(`${f.text}. ${f.extra || ''}`).map(n => ({ ...n, fact: f })));
  const factMonths = new Set(facts.flatMap(f => readMonths(f.text).map(m => m.key)));
  const titleFacts = [...employers.map(e => str(e.title)), ...facts.filter(f => f.kind === 'title').map(f => f.text)].filter(Boolean);
  for (const f of facts) for (const m of normal(f.text).matchAll(TITLE_CONTEXT_RE)) titleFacts.push((m[1] || m[2]).trim());
  const titleText = titleFacts.join(' ; ');
  const factText = facts.map(f => `${f.text} ${f.extra || ''}`).join(' ; ');
  const factsAreArabic = isArabic(factText) && (factText.match(/[\u0600-\u06FF]/g) || []).length > factText.length * 0.3;
  const blocks = [];
  const warnings = [];
  const seen = new Set();

  const push = (list, kind, words, piece, yours, fix) => {
    const key = `${kind}|${piece.where}|${piece.part || 0}|${words.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ kind, words, sentence: stripTags(piece.text), where: piece.where, ...(piece.jobIndex !== undefined ? { jobIndex: piece.jobIndex, bulletIndex: piece.bulletIndex } : {}), ...(piece.part !== undefined ? { part: piece.part } : {}), yours: yours || '', fix });
  };
  const block = (...a) => push(blocks, ...a);
  const warn = (...a) => push(warnings, ...a);

  // Skills the user has not answered about yet, in the profile or in the draft.
  const questions = [resolveSkillQuarantine(dossier), resolveSkillQuarantine(draft && typeof draft === 'object' ? draft : {})];
  const heldSkill = text => {
    if (!questions.some(q => q.containsQuarantinedSkill(text))) return '';
    // A whole list imported as "to confirm" does not overrule a skill the user described themself.
    if (questions.every(q => q.quarantinedSet.size === 0 && [...q.statusMap.values()].every(v => v === 'VERIFIED')) && facts.some(f => f.kind === 'claim' && normal(f.text).toLowerCase().includes(normal(text).toLowerCase()))) return '';
    return text;
  };

  // --- numbers and dates -----------------------------------------------------
  const numberKnown = (n, piece, about, source) => {
    const near = (a, b) => Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(a));
    const draftUnits = new Set(readNumbers(piece.text).map(x => x.unit).filter(Boolean));
    const stems = contentStems(piece.text).filter(t => !/\d/.test(t));
    const crossLanguage = isArabic(piece.text) !== factsAreArabic;
    const sameThing = fact => {
      if (crossLanguage || !stems.length || (source && source.facts.includes(fact))) return true;
      const own = new Set(contentStems(`${fact.text} ${fact.extra || ''}`));
      return stems.some(t => own.has(t));
    };
    const same = factNumbers.filter(f => {
      if (n.pct !== f.pct) return false;
      if (n.unit && f.unit) return n.unit === f.unit && Math.abs(f.base - n.base) <= Math.max(1e-6, n.base * 0.02);
      return near(f.value, n.value);
    });
    // The same figure must be about the same thing: "3 doctors" does not support "3 minutes".
    const fitting = same.filter(f => {
      if (n.unit && !f.unit && !factNumbers.some(x => x.fact === f.fact && x.unit === n.unit)) return false;
      // "It took 12." names nothing else the figure could be about.
      if (f.unit && !n.unit && !draftUnits.has(f.unit) && n.of.length) return false;
      // In a letter the sentence before says what it is: "It took 12."
      return n.isYear || sameThing(f.fact) || (typeof draft === 'string' && !n.unit && !n.pct && n.of.length === 0);
    });
    if (fitting.length) {
      // The right year of another event: "a new labeller in 2023" when the user said 2022.
      const years = n.isYear && source && source.score >= 0.6 ? [...new Set(factNumbers.filter(f => f.isYear && source.facts.includes(f.fact)).map(f => f.value))] : [];
      const elsewhere = years.length && fitting.some(f => f.fact.kind !== 'claim' || (!source.facts.includes(f.fact) && contentStems(f.fact.text).filter(t => stems.includes(t)).length > 1));
      if (years.length === 1 && years[0] !== n.value && readNumbers(piece.text).filter(x => x.isYear).length === 1 && !elsewhere) return { ok: false, from: [] };
      return { ok: true, from: fitting };
    }
    if (about && readNumbers(str(job.description)).some(f => near(f.value, n.value))) return { ok: true, from: [] };
    if (n.isYear) return { ok: employers.some(e => e.start.year === n.value || e.end.year === n.value), from: [] };
    // "over 200" when the user said 214; "almost 50%" when the user said 48%; "under two hours" when the user said 1.2.
    // A round figure may sit further below the real one ("100+" for 150): it gives less away and never claims more.
    const isRound = !n.pct && n.value >= 10 && /^[1-9]\d?0*$/.test(String(n.value));
    const loose = n.plus || /(?:over|more than|above|at least|exceeding|upwards of|أكثر من|[يت]زيد (?:على|عن)|[يت]تجاوز)\s*$/i.test(n.before) || (isArabic(piece.text) && /\+\s*$/.test(n.before)) ? [1, isRound ? 2 : 1.25]
      : /(?:under|below|less than|fewer than|أقل من)\s*$/i.test(n.before) ? [0.5, 1]
        : /(?:about|around|almost|nearly|roughly|some|approximately|up to|close to|~|حوالي|نحو|قرابة|ما يقارب)\s*$/i.test(n.before) ? [0.9, 1.1] : null;
    const within = (real, said) => real >= said * loose[0] && real <= said * loose[1];
    const closeTo = loose ? factNumbers.filter(f => f.pct === n.pct && !f.isYear && !(n.unit && f.unit && n.unit !== f.unit) && (n.unit && f.unit ? within(f.base, n.base) : within(f.value, n.value)) && sameThing(f.fact)) : [];
    // "18,000+ vehicles" when the user said 16,000 vehicles and 20,000 rides: the figure given for the same thing decides.
    const sameNoun = f => f.of.some(t => n.of.includes(t));
    const rival = !n.pct && !closeTo.some(sameNoun) && factNumbers.some(f => !f.pct && !f.isYear && sameNoun(f) && f.value >= n.value / 2 && f.value <= n.value * 2);
    if (closeTo.length && !rival) return { ok: true, from: closeTo };
    // Length of service worked out from the user's own dates: one job when one is named, otherwise any of the jobs together.
    const months = n.unit === 'day' ? n.base / 30.42 : (!n.unit && !n.pct && n.value < 45 && draftUnits.has('day') && /\b(?:years?|yrs?)\b|سنوات|سنة|عام/iu.test(piece.text) ? n.value * 12 : 0);
    if (months >= 10) {
      const byName = employers.filter(e => e.months > 0 && (e.id === piece.employerId || normal(piece.text).toLowerCase().includes(normal(e.name).toLowerCase())));
      const byTitle = byName.length > 1 ? byName.filter(e => normal(piece.text).toLowerCase().includes(normal(e.title).toLowerCase())) : [];
      const named = byTitle.length ? byTitle : byName;
      const spans = (named.length ? named : employers.filter(e => e.months > 0)).map(e => e.months);
      const gapsInMonths = (Array.isArray(dossier.gaps) ? dossier.gaps : []).map(g => monthsBetween(parseDate(g.from), parseDate(g.to)) || 0);
      const sums = spans.slice(0, 10).reduce((all, m) => [...all, ...all.map(x => x + m)], [0]).slice(1).concat(gapsInMonths.flatMap(m => [m, m + 1]));
      if (sums.some(m => months <= m + 6 && months >= (loose ? 10 : m - 11))) return { ok: true, from: [] };
    }
    if (workedOut(n, piece, source, loose, within)) return { ok: true, from: [] };
    return { ok: false, from: same.length ? same : [] };
  };

  /** A percentage or difference worked out from two numbers in one statement. */
  const workedOut = (n, piece, source, loose, within) => {
    const stems = contentStems(piece.text).filter(t => !/\d/.test(t));
    const crossLanguage = isArabic(piece.text) !== factsAreArabic;
    for (const f of facts.filter(x => x.kind === 'claim' && (crossLanguage || (source && source.facts.includes(x)) || contentStems(x.text).filter(t => stems.includes(t)).length > 1))) {
      const list = readNumbers(f.text).filter(x => !x.isYear);
      for (const a of list) for (const b of list) {
        if (a.pct !== b.pct) continue;
        if (a !== b && (a.unit === b.unit || !a.unit || !b.unit) && a.value - b.value === n.value && n.value > 1 && (a.pct ? n.pct || /percentage point|نقطة/i.test(piece.text) : !n.pct && (!n.unit || n.unit === a.unit))) return true;
        if (a === b || !a.value) continue;
        const change = Math.abs(a.value - b.value) / a.value * 100;
        if (n.pct && (Math.abs(change - n.value) < 1 || (loose && within(change, n.value)))) return true;
      }
    }
    return false;
  };

  const checkNumbers = (piece, source, about) => {
    for (const m of readMonths(piece.text)) {
      if (!factMonths.has(m.key) && [...factMonths].some(k => k.startsWith(m.key.slice(0, 4)))) {
        block('date', m.raw, piece, [...factMonths].filter(k => k.startsWith(m.key.slice(0, 4))).join(', '), 'Use the month the user gave, or the year alone.');
      }
    }
    for (const size of readSizes(piece.text)) {
      const stems = contentStems(piece.text.replace(SIZE_RE, ' '));
      const fits = factNumbers.some(f => !f.pct && !f.unit && !f.isYear && f.value >= size.min && f.value < size.max && (isArabic(piece.text) !== factsAreArabic || (source && source.facts.includes(f.fact)) || contentStems(f.fact.text).some(t => stems.includes(t))));
      if (!fits && !facts.some(f => normal(f.text).toLowerCase().includes(size.raw.toLowerCase()))) block('number', size.raw, piece, source ? source.text : '', 'Use the size the user gave, or leave it out.');
    }
    for (const n of readNumbers(piece.text)) {
      if (n.value === 1 || n.value === 0 || (n.value === 2 && !n.pct && !n.unit) || (n.value === 100 && n.pct && /\b(?:all|every|full|whole)\b/i.test(factText))) continue;
      const res = numberKnown(n, piece, about, source);
      if (!res.ok) {
        const yours = source ? source.text : (res.from[0] ? res.from[0].fact.text : '');
        const twin = factNumbers.find(f => f.value === n.value && !n.isYear && ((f.pct !== n.pct && contentStems(f.fact.text).some(t => contentStems(piece.text).includes(t))) || (n.unit && f.unit && f.unit !== n.unit))); // 60% is not "60 days" in another unit
        if (twin) block('number', n.raw, piece, twin.fact.text, 'The user gave this figure in a different unit. Use theirs.');
        else block(n.isYear ? 'date' : 'number', n.raw, piece, yours, yours && readNumbers(yours).length ? 'Use the figure in the user\'s own words, or leave the figure out.' : 'Leave the figure out, or ask the user for it.');
      } else if (piece.employerId && res.from.length && !n.isYear && !n.unit && n.value > 2 && res.from.every(f => f.fact.employerId && !piece.employerIds.includes(f.fact.employerId)) && !workedOut(n, piece, source)) {
        const other = employers.find(e => e.id === res.from[0].fact.employerId);
        block('number', n.raw, piece, res.from[0].fact.text, `This figure belongs to ${other ? other.name : 'another employer'}. Move the bullet there.`);
      }
    }
  };

  // --- names: tools, employers, certificates, places --------------------------
  const nameCandidates = text => {
    const out = [];
    const s = normal(text);
    const re = /(?<![\p{L}\p{N}])(?:\p{Lu}[\p{L}\p{N}+#&'./-]*[\p{L}\p{N}+#]|\p{Lu}|\p{Ll}{1,2}\p{Lu}[\p{L}\p{N}]*)(?:\s+(?:(?:of|and|for|the|de|al|el|&)\s+)?(?:\p{Lu}[\p{L}\p{N}+#&'./-]*[\p{L}\p{N}+#]|\p{Lu}(?![\p{L}])|\d{2,4}(?![\d,.%])))*/gu;
    for (const m of s.matchAll(re)) out.push({ phrase: m[0].replace(/[.,'-]+$/, ''), index: m.index, before: s.slice(0, m.index) });
    return out;
  };
  const toolHits = (text, isField = false) => {
    const clean = normal(text);
    const hits = [];
    if (isField) for (const part of clean.split(/[,;/|&()]+/)) if (/^(?:c|r|go|golang)$/i.test(part.trim())) hits.push(part.trim());
    for (const t of TECH_CATALOG) if (techMatchesText(t, clean)) hits.push(t.name);
    for (const t of MORE_TOOLS) if (new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t)}(?![\\p{L}\\p{N}])`, 'iu').test(clean)) hits.push(t);
    return hits.filter(name => {
      if (isField || !EVERYDAY_WORDS.has(name.toLowerCase())) return true;
      // An ordinary word counts as a tool only with a capital that a sentence start does not explain.
      const at = clean.search(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(name[0].toUpperCase() + name.slice(1))}(?![\\p{L}\\p{N}])`, 'u'));
      return at > 0 && !/[.!?:]\s*$/.test(clean.slice(0, at));
    });
  };
  const HEDGE_RE = /\b(?:limited to|only (?:read|seen|watched)|have(?:n't| not)|never|not (?:yet )?(?:used|built|worked))\b/i;
  const toolKnown = name => {
    if (vocab.hasPhrase(name)) return true;
    const tech = TECH_CATALOG.find(t => t.name === name);
    if (!tech || name === 'c' || name === 'go') return false;
    return facts.some(f => { const t = normal(`${f.text}. ${f.extra || ''}`); return techMatchesText(tech, t) && !isToolMentionNegated(t, t.search(tech.regex), (t.match(tech.regex) || [''])[0].length); });
  };

  // Recruiting PhD graduates is not holding a PhD: work history proves a credential only when it says so.
  const HOLD_RE = /\b(?:hold(?:s|ing)?|i (?:have|am)|have (?:a|an|my)|earned|obtained|complet\w+|passed|got (?:my|a|the)|graduated|studied|studying|finished|enrolled|pursuing)\b|حصلت|حاصل|أحمل|أتممت|شهادة|رخصة/iu;
  const credentialFacts = facts.filter(f => f.kind === 'credential' || f.kind === 'title' || f.kind === 'employer' || f.kind === 'language' || f.kind === 'candidate' || f.kind === 'skill' || HOLD_RE.test(normal(f.text)));
  const FIELD_STOP = new Set('from at with and or the a an of in for to by degree honours honors hons first class'.split(' '));
  /** Words that say which degree or certificate it is: "in Nursing", "Certified Solutions Architect". */
  const subjectOf = (text, at, term) => {
    const after = text.slice(at + term.length);
    const m = after.match(/^\.?(?:\s+degree)?((?:,?\s+(?:of|in)\s+[^,.;|()]{2,60})+|\s*[,|(-]\s*(?!\d)\p{Lu}[^,.;|()]{2,40}|(?:\s+\p{Lu}[\p{L}+#]*){1,4})/u);
    return m ? tokensOf(m[1].split(/\s+(?:from|at|with|and|while|who|where|\d{4})\b/i)[0]).filter(t => t.length > 1 && !FIELD_STOP.has(t) && !/^\d+$/.test(t)) : [];
  };
  const checkCredentials = (piece, about) => {
    const text = normal(piece.text).replace(/\b(?:[A-Z]\.){2,}/g, m => m.replace(/\./g, '')); // M.B.A.
    let any = false;
    for (const [name, re] of CREDENTIAL_GROUPS) {
      const m = text.match(re);
      if (!m) continue;
      any = true;
      const exact = /^(?:kubernetes cert|cisco|apics|tefl)$/.test(name) ? foldToken(m[0]) : ''; // CKA does not prove CKAD
      const mine = (name === 'award' ? facts : credentialFacts).filter(f => (!exact || tokensOf(f.text).includes(exact)) && re.test(normal(`${f.text} ${f.extra || ''}`)) && !DENIAL_RE.test(normal(f.text)) && !(vocab.denied.has(foldToken(m[0]))));
      if (!mine.length) {
        if (about || NOT_MINE_RE.test(text.slice(0, m.index))) continue;
        block('certificate', m[0], piece, '', `Remove "${m[0]}", or ask the user whether they hold it.`);
        continue;
      }
      if (['bachelor', 'master', 'doctorate', 'diploma', 'law degree'].includes(name) && isArabic(text) === mine.some(f => isArabic(f.text))) {
        let subject = subjectOf(text, m.index, m[0]);
        const front = piece.where !== 'text' && !subject.length ? text.slice(0, m.index).match(/([^,|]+)[,|]\s*$/) : null; // "Nursing, MS"
        const tail = piece.where !== 'text' && !front ? text.slice(m.index).match(/^[^,|]*[,|]\s*(\p{Lu}[^,|]*)$/u) : null; // "Bachelor of Science, Nursing"
        if (tail && !/^(?:education|certifications)/.test(piece.where) && !ROLE_NOUN_RE.test(tail[1]) && !toolKnown(tail[1]) && !mine.some(f => tokensOf(tail[1]).every(t => tokensOf(f.text).includes(t)))) subject = [...subject, ...tokensOf(tail[1])];
        if (front && !ROLE_NOUN_RE.test(front[1]) && !employers.some(e => normal(e.name).toLowerCase() === front[1].trim().toLowerCase())) subject = tokensOf(front[1]).filter(t => t.length > 2 && !FIELD_STOP.has(t) && !toolKnown(t));
        // The whole subject belongs to one degree: "BSc in Nursing" is not proved by a BSc in Chemistry and a nursing job.
        if (subject.length && !mine.some(f => { const own = new Set(tokensOf(spellDegree(f.main || f.text))); const letters = tokensOf(f.main || f.text).map(t => t[0]).join(''); return subject.every(t => own.has(t) || own.has(t.replace(/s$/, '')) || stem(t).length > 3 && [...own].some(o => stem(o) === stem(t)) || letters.includes(t)); })) {
          block('certificate', `${m[0]} ${subject.join(' ')}`, piece, mine.map(f => f.text).join('; '), 'Write the degree exactly as the user gave it.');
          continue;
        }
      }
      if (name === 'six sigma') {
        const belt = text.match(/\b(green|black|yellow|white) belt\b/i);
        if (belt && !mine.some(f => new RegExp(`\\b${belt[1]} belt`, 'i').test(normal(f.text)))) block('certificate', belt[0], piece, mine[0].text, 'Use the exact level the user gave.');
      }
      const hasPart = f => { const p = (f.main || '').match(/\b(?:part|module|stage|level)\s+\w+/i); return Boolean(p && text.toLowerCase().includes(p[0].toLowerCase())); }; // "CPIM Part 1" is held although part 2 is not
      const holds = mine.filter(f => hasPart(f) || !UNFINISHED_RE.test(normal(f.text)) || f.kind !== 'credential' && /\b(?:passed|obtained|earned|hold)\b/i.test(f.text));
      if (!holds.length && !UNFINISHED_RE.test(text)) {
        block('certificate', m[0], piece, mine[0].text, 'Say that it is unfinished or expired, in the user\'s own words, or leave it out.');
      }
    }
    const draftTokens = new Set(tokensOf(text));
    for (const f of facts) {
      if (f.kind !== 'credential' || !f.main || UNFINISHED_RE.test(text) || blocks.some(b => b.where === piece.where && b.sentence === stripTags(piece.text) && b.kind === 'certificate')) continue;
      const [base, part] = f.main.split(/(?<!\()\b(?=(?:part|level|module|stage)\s+\w+)/i);
      const words = tokensOf(base).filter(t => t.length > 2 && !STOP.has(t) && !/^(?:certification|course)$/.test(t));
      const short = (base.match(/\(([A-Z]{2,6})\)/) || [])[1];
      const isNamed = words.length > 0 && (words.filter(w => foldToken(short || '') !== w).every(w => draftTokens.has(w)) || Boolean(short && draftTokens.has(foldToken(short))));
      if (!isNamed || facts.some(o => o !== f && o.kind === 'credential' && !UNFINISHED_RE.test(normal(o.text)) && words.every(w => tokensOf(o.text).includes(w)))) continue;
      const isFinished = !UNFINISHED_RE.test(normal(f.text));
      if (part && !/\b(?:part|level|module|stage)\b/i.test(text)) block('certificate', base.trim(), piece, f.text, 'Say which part the user holds.');
      else if (!part && !isFinished) block('certificate', base.trim(), piece, f.text, 'Say that it is unfinished or expired, in the user\'s own words, or leave it out.');
    }
    const cert = text.match(CERT_WORD_RE);
    if (cert && !about && !(any && !/certified|chartered/i.test(cert[0])) && !NOT_MINE_RE.test(text.slice(0, cert.index))) {
      const backed = credentialFacts.filter(f => CERT_WORD_RE.test(normal(f.text)) || f.kind === 'credential');
      const around = `${(text.slice(0, cert.index).match(/(?:\p{Lu}[\p{L}\p{N}+#]*\s+){1,3}$/u) || [''])[0]} ${text.slice(cert.index + cert[0].length)}`;
      const words = tokensOf(around.split(/[,.;|]|\s+(?:with|who|and|since|from|by|at)\s+/)[0]).filter(t => t.length > 1 && !STOP.has(t) && !VENDOR.has(t) && !/^(?:professional|associate|certified)$/.test(t));
      const loose = tokensOf(text).filter(t => t.length > 2 && !STOP.has(t) && !CERT_WORD_RE.test(t));
      const named = words.length && /^\s+\p{Lu}/u.test(text.slice(cert.index + cert[0].length));
      const match = backed.filter(f => { const own = tokensOf(f.text); return named ? words.every(w => own.includes(w) || own.some(o => stem(o) === stem(w))) : loose.some(w => own.includes(w)); });
      if (!match.length) block('certificate', cert[0], piece, closestText(piece) || backed.map(f => f.text).join('; '), 'A course or experience is not a licence or certificate. Use the user\'s own words.');
      else if (match.every(f => UNFINISHED_RE.test(normal(f.text))) && !UNFINISHED_RE.test(text)) block('certificate', cert[0], piece, match[0].text, 'Say that it is unfinished or expired, or leave it out.');
    }
  };
  const closestText = piece => { const c = closestFact(piece.text, facts, piece); return c ? c.text : ''; };

  /** "Reads trends on SCADA" when the user said "never worked on it properly, I only read trends off it". */
  const isHedgedAsSaid = (term, text) => {
    const key = foldToken(term);
    return facts.some(f => {
      const said = normal(f.text);
      const limit = said.match(/\b(?:only|just|a little|some|basic|seen)\b.*$/i);
      return Boolean(limit && tokensOf(said).includes(key) && contentStems(limit[0]).filter(t => t !== stem(key)).some(t => contentStems(text).includes(t)));
    });
  };
  const checkNames = (piece, source, about) => {
    const text = normal(piece.text);
    for (const tool of toolHits(text)) {
      if (toolKnown(tool) || isHedgedAsSaid(tool, text) || (HEDGE_RE.test(text) && tokensOf(tool).every(t => vocab.has(t) || vocab.denied.has(t)))) continue;
      if (about && (jobVocab.hasPhrase(tool) || nameVocab.hasPhrase(tool)) && !/\b(?:i|my)\b[^.]*\b(?:use[ds]?|using|know|experience|skilled|work(?:ed)?)\b/i.test(text)) continue;
      if (saysLacking(text, tool)) continue;
      if (NOT_MINE_RE.test(text.slice(0, Math.max(0, text.toLowerCase().indexOf(tokensOf(tool)[0]))))) continue;
      block('tool', tool, piece, source ? source.text : '', `Remove "${tool}", or ask the user "Have you used ${tool}?"`);
    }
    const letters = text.replace(/[^\p{L}\s]/gu, '');
    const titled = letters.split(/\s+/).filter(w => w.length > 3);
    if (titled.length > 1 && titled.every(w => /^\p{Lu}/u.test(w))) return; // a heading: capitals say nothing
    for (const { phrase, before } of nameCandidates(text)) {
      const start = !before.trim() || /[.!?:;|]\s*$|^\s*[-•]\s*$/.test(before);
      // An organisation is one name: "University College London" is not proved by "University College Cork" and "London".
      const isOrg = /\b(?:University|College|Hospital|Bank|Group|Holding|Company|Trust|Ministry|Authority|Institute|Konsortium|Consortium|Clinic|Airlines?|Ltd|LLC|Inc|GmbH)\b/.test(phrase) && phrase.split(/\s+/).length > 1;
      if (isOrg && !about) {
        const list = tokensOf(phrase).filter(t => !STOP.has(t));
        const whole = [...facts.map(f => f.text), [job.company, job.location].map(str).join(' ')];
        if (!whole.some(t => { const own = new Set(tokensOf(t)); return list.every(x => own.has(x)); })) { block('employer', phrase, piece, employers.map(e => e.name).join(', '), 'Use only employers and clients the user named.'); continue; }
      }
      let words = phrase.split(/\s+/);
      if (start && !vocab.has(words[0]) && !/^\p{Lu}{2,}|\p{Ll}\p{Lu}|\d/u.test(words[0])) words = words.slice(1); // ordinary word at a sentence start
      words = words.filter(w => !/^(?:of|and|for|the|de|al|el|&)$/i.test(w));
      if (!words.length) continue;
      const rest = words.join(' ');
      if (words.every(w => saysLacking(text, w))) continue;
      if (vocab.hasPhrase(rest) || nameVocab.hasPhrase(rest) || (about && jobVocab.hasPhrase(rest)) || isHedgedAsSaid(rest, text) || NOT_MINE_RE.test(before) || (HEDGE_RE.test(text) && tokensOf(rest).every(t => vocab.has(t) || vocab.denied.has(t)))) continue;
      // "GOSI and Wage Protection System" holds two names; each is looked up by itself.
      const covered = new Set(findTerms(phrase).filter(t => isSaid(t.word)).flatMap(t => t.word.split(/\s+/)));
      const unknown = words.filter(w => {
        if (covered.has(w)) return false;
        const t = foldToken(w);
        // "Kenyan" is covered by "Kenya".
        if (t.length > 4 && [...COUNTRY_STEMS].some(c => t.startsWith(c) && vocab.text.includes(c))) return false;
        return /\p{L}/u.test(w) && !vocab.has(w) && !nameVocab.has(w) && !PLAIN_ACRONYMS.has(t) && !COMMON_CAPS.has(t) && !COMMON_CAPS.has(t.replace(/s$/, '')) && !VENDOR.has(t) && !LANGUAGES.includes(t) && !(about && jobVocab.has(w)) && !ROLE_NOUN_RE.test(w);
      });
      if (!unknown.length) continue;
      if (placesIn(rest).length || blocks.some(b => b.where === piece.where && b.sentence === stripTags(piece.text) && normal(rest).toLowerCase().includes(b.words.toLowerCase()))) continue;
      if (CREDENTIAL_GROUPS.some(([, re]) => re.test(rest))) continue;
      const name = unknown.join(' ');
      const lead = before.slice(-28);
      const isSymbol = unknown.some(w => /^\p{Lu}[\p{Lu}\p{N}&+#-]{1,}$/u.test(w) || /\p{Ll}\p{Lu}/u.test(w) || (/\d/.test(w) && /\p{L}/u.test(w)));
      if (!isSymbol && (/\b(?:at|joined|joining|left|worked for|working for|including|such as|clients? like|(?:apprenticeship|job|role|post|position|placement|internship|contract|career|years?) (?:with|for))\s+(?:the\s+)?$/i.test(lead) || (unknown.length > 1 && /\bfor\s+(?:the\s+)?$/i.test(lead)))) {
        block('employer', name, piece, employers.map(e => e.name).join(', '), 'Use only employers the user named.');
      } else if (isArabic(text) || (/(?:^|\s)(\p{Lu}\S*|\S*\d\S*)\s*(?:,|and|&|\/)\s*$/u.test(lead) && !placesIn(lead).length && vocab.has((lead.match(/(\S+)\s*(?:,|and|&|\/)\s*$/) || ['', ''])[1].replace(/,$/, ''))) || /\b(?:using|used|use|via|proficient in|skilled in|experience (?:in|with)|expert in|administered|configured)\s+(?:[\p{L}\p{N}+#.-]+(?:,\s*|\s+and\s+)){0,4}$/iu.test(lead) || isSymbol) {
        block('tool', name, piece, source ? source.text : '', `The user never mentioned "${name}". Remove it, or ask about it.`);
      } else {
        warn('name', name, piece, source ? source.text : '', `The user never mentioned "${name}". Check it before sending.`);
      }
    }
    for (const denied of vocab.denied) {
      if (denied.length > 1 && !STOP.has(denied) && !isHedgedAsSaid(denied, text) && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(denied)}(?![\\p{L}\\p{N}])`, 'iu').test(text) && /\p{Lu}/u.test((text.match(new RegExp(escapeRe(denied), 'i')) || [''])[0]) && !DENIAL_RE.test(text) && !/\b(?:limited|only|not|never|basic|seen|demo)\b|n't\b/i.test(text) && !about) {
        const said = facts.find(f => tokensOf(f.text).includes(denied));
        block('tool', denied.toUpperCase().length <= 4 ? denied.toUpperCase() : denied, piece, said ? said.text : '', 'The user said they do not have this. Remove it.');
      }
    }
  };

  // --- titles ------------------------------------------------------------------
  const OFFICE_NAMES = { ceo: 'chief executive officer', cto: 'chief technology officer', cfo: 'chief financial officer', coo: 'chief operating officer', cio: 'chief information officer', vp: 'vice president', evp: 'executive vice president', svp: 'senior vice president' };
  const officeWords = text => tokensOf(normal(text).replace(/\b(?:[A-Za-z]\.){2,}/g, m => m.replace(/\./g, ''))).flatMap(t => t.split(/[-_/.]/)).filter(t => t !== 'the').flatMap(t => (OFFICE_NAMES[t] || t).split(' '));
  /** "Chief Revenue Officer" is not proved by "Revenue Officer" plus "Section Chief": the words must stand together in one held title. */
  const wrongOffice = (text, titles) => {
    const words = officeWords(text);
    const lone = normal(text).match(/(\p{L}+)\s+chief\s*(?:[,|;•·—–\n]|$)/iu); // "Revenue Chief, Technology"
    const held = titles.map(t => ` ${officeWords(t).join(' ')} `);
    if (lone && !held.some(h => h.includes(` ${lone[1].toLowerCase()} chief `))) return `${lone[1]} chief`;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (!/^(?:chief|officer|president|partner)$/.test(w)) continue;
      const pair = w === 'chief' && i + 1 < words.length ? words.slice(i, words[i + 1] === 'of' ? i + 3 : i + 2) : words.slice(Math.max(0, i - 1), i + 1);
      if (!held.some(h => h.includes(` ${pair.join(' ')} `))) return pair.join(' ');
    }
    return '';
  };
  const rankOf = text => RANKS.filter(([, re]) => re.test(normal(text))).map(([name]) => name);
  const checkTitle = (phrase, piece, allowed, kind = 'title') => {
    // "Deputy to the Finance Manager" names somebody else's title.
    const clean = normal(phrase).replace(/\b(?:deputy|reporting|reports|support|stand-in) (?:to|of|for)\b.*$/i, '').trim() || normal(phrase);
    // "Operations leader" and "senior operations professional" describe a person; they are not a title on a badge.
    const raised = rankOf(clean).filter(r => !rankOf(allowed).includes(r) && r !== 'lead' && r !== 'senior');
    const yours = titleFacts.filter((t, i, a) => a.indexOf(t) === i).join('; ');
    if (raised.length) { block(kind, phrase, piece, allowed || yours, 'Use the title the user held.'); return; }
    if (isArabic(clean) !== isArabic(allowed) || !allowed) return; // a translated title is compared by rank only
    const office = wrongOffice(clean, allowed.split(' ; '));
    if (office) { block(kind, phrase, piece, yours, 'Use the title the user held.'); return; }
    const neighbours = findTerms(clean).filter(t => isSaid(t.word)).map(t => t.word.toLowerCase());
    const role = [...clean.matchAll(new RegExp(ROLE_NOUN_RE.source, 'gi'))].map(m => m[0].toLowerCase().replace(/s$/, ''));
    const missing = role.filter(r => !neighbours.some(t => t.includes(r)) && !/^(?:lead|leader|specialist|professional)$/.test(r) && !new RegExp(`\\b${r}`, 'i').test(allowed) && !new RegExp(`\\b${r}`, 'i').test(vocab.text));
    if (missing.length) block(kind, phrase, piece, yours, 'Use the title the user held, or write "moving into ..." for the target job.');
  };
  const checkProseTitles = (piece) => {
    const text = normal(piece.text);
    if (AIM_RE.test(text)) return;
    const found = [];
    for (const m of text.matchAll(TITLE_CONTEXT_RE)) found.push(m[1] || m[2]);
    const opening = text.split(/\s+(?:with|who|and|across|in|on|of|under|for|at|from|specialis\w+|specializ\w+|bringing|offering|ب\S+|لدي\S*|في)(?=\s|$)|[,.;:|(-]/iu)[0];
    if (new RegExp(`${ROLE_NOUN_SRC}s?$`, 'i').test(opening) || (isArabic(opening) && rankOf(opening.split(/\s+/)[0]).length)) found.push(opening);
    if (piece.summary && !piece.part && !found.length) found.push(text.split(/\s+(?:with|who|and|across|in|for|at|from|specialis\w+|specializ\w+|bringing|offering)\s+|[,.;:|(-]/i)[0]);
    if (isArabic(text)) for (const m of text.matchAll(ARABIC_TITLE_RE)) if (rankOf(m[1].trim().split(/\s+/)[0]).length) found.push(m[1].trim());
    for (const raw of found) {
      const phrase = (raw || '').split(/\s+(?:with|who|and|across|in|for|at|from|on|of|where|under|to|since|during|reporting)\s+/i)[0].trim();
      if (!phrase || phrase.split(/\s+/).length > 6 || !(ROLE_NOUN_RE.test(phrase) || rankOf(phrase).length)) continue;
      if (/^(?:part|a result|well|soon)/i.test(phrase)) continue;
      // "You want a Head of Science" and "approved by the head of pharmacy" speak of somebody else.
      const lead = text.slice(0, text.indexOf(phrase) < 0 ? 0 : text.indexOf(phrase));
      if ((/^\s*(?:you|your)\b/i.test(text) && !/\b(?:I|my)\b/.test(lead)) || /\b(?:by|with|to|for|from) the\s+$/i.test(lead)) continue;
      checkTitle(phrase, piece, titleText);
    }
  };

  // --- direction: a figure that went down told as one that went up --------------------
  const checkMeaning = (piece, source, about) => {
    const text = normal(piece.text);
    if (about || !source) return;
    const said = normal(source.text);
    const flip = (UP_RE.test(text) && !DOWN_RE.test(text) && DOWN_RE.test(said) && !UP_RE.test(said)) || (DOWN_RE.test(text) && !UP_RE.test(text) && UP_RE.test(said) && !DOWN_RE.test(said));
    if (flip && readNumbers(text).some(n => readNumbers(said).some(x => x.value === n.value))) warn('direction', stripTags(piece.text).split(/\s+/).slice(0, 5).join(' '), piece, source.text, 'The result goes the other way in the user\'s words.');
  };
  /** "…, so that nothing is left open at year end" when the user never said what came of it. */
  const checkOutcome = (piece, about) => {
    const m = about ? null : OUTCOME_RE.exec(normal(piece.text));
    if (!m || isArabic(piece.text) !== factsAreArabic) return;
    const stems = contentStems(m[1]).filter(t => !/\d/.test(t));
    const own = stems.filter(t => vocab.stems.has(t));
    if (stems.length >= 2 && own.length * 2 <= stems.length) warn('result', m[1].replace(/[.;]$/, ''), piece, closestText(piece), 'The user never said that this came of it. Fine if it only says in other words what they told you; otherwise leave it out.');
  };
  const savedLevels = (() => {
    const out = new Map();
    const take = text => { for (const l of languagesIn(text)) if (!out.has(l.name) || l.level > out.get(l.name).level) out.set(l.name, { ...l, text }); };
    facts.filter(f => f.kind !== 'skill').forEach(f => take(f.kind === 'language' ? f.text.replace(/[,;،؛]/g, ' ') : f.text));
    return out;
  })();
  /** "French (fluent)" when the user said good, or said no level at all. Names and levels never said are checked elsewhere. */
  const checkLevels = piece => {
    for (const l of languagesIn(piece.text)) {
      const own = savedLevels.get(l.name);
      if (!own || l.level < 5 || own.level >= l.level || (l.level === 5 && own.level === 6)) continue;
      warn('language', `${l.name} (${l.word})`, piece, own.text, own.level ? `The user said "${own.word}". Write their level.` : 'The user gave no level for this language. Ask for it, or leave the word out.');
    }
  };
  const wishes = dossier.preferences || {};
  const spoken = [...facts.map(f => f.text), ...[wishes.cities, wishes.countries].flatMap(v => (Array.isArray(v) ? v : [])).map(str), str(candidate.nationality), str(job.location), str(job.title), str(job.company)].join(' ; ');
  const ownPlaces = new Set(placesIn(spoken));
  const ownCountries = new Set([...placesIn(spoken), ...employers.map(e => str(e.location)), str(candidate.location), str(job.location)].flatMap(p => resolvePlace(p).countries));
  /** A country, city or part of the world that the user never named. */
  const checkPlaces = piece => {
    const text = normal(piece.text);
    for (const [name, re, countries] of REGIONS) {
      const m = text.match(re);
      if (m && !re.test(normal(spoken)) && !countries.some(c => ownCountries.has(c))) warn('place', m[0], piece, closestText(piece), `The user never spoke of ${name}. Use the places they named.`);
    }
    for (const m of text.matchAll(placeRe)) {
      const key = PLACE_PAIRS[m[1]] || m[1].toLowerCase();
      if (ownPlaces.has(key) || !/^[\p{Lu}\p{Script=Arabic}]/u.test(m[1]) || nameVocab.hasPhrase(m[1]) || vocab.hasPhrase(m[1])) continue;
      // A part of an employer's name, or the country of a city they named, is theirs.
      const { countries, cities } = resolvePlace(m[1]);
      if (!countries.length || (!cities.length && countries.some(c => ownCountries.has(c)))) continue;
      warn('place', m[1], piece, closestText(piece), 'The user never named this place. Check it.');
    }
  };
  /** Hours and days somebody offers to work are promises: only what the user said. */
  const checkHours = piece => {
    for (const [name, re] of HOURS) {
      const m = normal(piece.text).match(re);
      if (m && !re.test(normal(spoken))) warn('availability', m[0], piece, '', `The user never offered ${name}. Ask, or leave it out.`);
    }
  };
  const checkLanguages = (piece) => {
    const low = normal(piece.text).toLowerCase();
    for (const lang of LANGUAGES) {
      const at = low.search(new RegExp(`(?<![\\p{L}])${escapeRe(lang)}(?![\\p{L}])`, 'u'));
      if (at < 0) continue;
      const around = low.slice(Math.max(0, at - 30), at + lang.length + 30);
      if (!/\b(?:fluent|speak\w*|native|bilingual|proficien\w+|language|written|spoken|c[12]|b[12]|a[12])\b|بطلاقة|اللغة/iu.test(around)) continue;
      const mine = facts.filter(f => normal(f.text).toLowerCase().includes(lang));
      if (!mine.length) warn('language', lang, piece, facts.filter(f => f.kind === 'language').map(f => f.text).join('; '), 'The user never mentioned this language. Remove it.');
    }
    checkLevels(piece);
  };
  // --- run ------------------------------------------------------------------------
  const isLetter = typeof draft === 'string';
  const phone = str(candidate.phone).replace(/\D/g, '');
  for (const raw of draftPieces(draft)) {
    const sameName = raw.employer ? employers.filter(e => normal(e.name).toLowerCase() === normal(raw.employer).toLowerCase()) : [];
    const employer = sameName.find(e => normal(e.title).toLowerCase() === normal(raw.title || '').toLowerCase()) || sameName[0] || null;
    const piece = { ...raw, employerId: employer ? employer.id : undefined, employerIds: sameName.map(e => e.id) };
    if (!piece.text || (isLetter && piece.text.length < 90 && /^(?:dear|to whom|kind regards|yours|best regards|sincerely|السادة|عزيزي|مع خالص|وتفضلوا|تحية)(?![\p{L}])/iu.test(piece.text.trim()))) continue;
    if (piece.held || CONFIRM_RE.test(piece.text)) {
      block('open question', (piece.text.match(CONFIRM_RE) || ['[CONFIRM]'])[0], piece, '', 'Ask the user, then write the answer or remove the line.');
      continue;
    }
    piece.text = stripTags(piece.text);
    for (const q of questions) for (const key of [...q.quarantinedSet, ...[...q.statusMap].filter(([, v]) => v !== 'VERIFIED').map(([k]) => k)]) if (tokensOf(key).every(t => tokensOf(piece.text).includes(t))) block('open question', key, piece, '', 'The user has not confirmed this skill yet. Ask, or remove it.');
    if (isLetter) {
      // Contact lines carry digits that are not achievements.
      const digits = normal(piece.text).replace(/\D/g, '');
      if (candidate.email && piece.text.includes(candidate.email)) continue;
      if (phone && digits.length >= 8 && digits.includes(phone.slice(-8))) continue;
    }
    const about = isLetter && isAboutThem(piece.text, job);
    const source = closestFact(piece.text, facts, piece);
    checkNumbers(piece, source, about);
    checkCredentials(piece, about);
    checkNames(piece, source, about);
    checkProseTitles(piece);
    checkMeaning(piece, source, about);
    checkOutcome(piece, about);
    if (!about) { checkPlaces(piece); checkHours(piece); }
    checkLanguages(piece);
  }

  if (!isLetter && draft && typeof draft === 'object') checkFields();

  function checkFields() {
    const cand = draft.candidate || {};
    const at = (where, text, more = {}) => ({ where, text: str(text), ...more });
    const headline = str(cand.headline || cand.title);
    if (CONFIRM_RE.test(headline)) block('open question', headline, at('candidate.headline', headline), '', 'Ask the user, or remove it.');
    else if (headline) {
      const piece = at('candidate.headline', headline);
      const [held] = AIM_RE.test(headline) ? headline.split(AIM_RE) : [headline];
      if (held.trim()) checkTitle(held.trim(), piece, titleText, 'headline');
      if (heldSkill(headline)) block('open question', heldSkill(headline), piece, '', 'This skill is still an open question. Ask the user, or remove it.');
      const strangers = tokensOf(held).filter(t => VENDOR.has(t) && !vocab.has(t));
      if (strangers.length) block('employer', strangers[0], piece, employers.map(e => e.name).join(', '), 'Use only employers and tools the user named.');
      for (const d of tokensOf(held)) if (vocab.denied.has(d)) block('tool', d, piece, '', 'The user said they do not have this. Remove it.');
      checkLevels(piece);
      checkNumbers(piece, null, false);
      checkCredentials(piece, false);
      for (const tool of toolHits(headline)) if (!toolKnown(tool)) block('tool', tool, piece, '', `Remove "${tool}" from the headline.`);
    }
    if (str(cand.name) && str(candidate.name) && normal(cand.name).toLowerCase().replace(/\s+/g, ' ') !== normal(candidate.name).toLowerCase().replace(/\s+/g, ' ') && isArabic(cand.name) === isArabic(candidate.name)) {
      block('name', cand.name, at('candidate.name', cand.name), candidate.name, 'Use the user\'s own name.');
    }
    const contact = cand.contact || {};
    const mine = { email: candidate.email, phone: candidate.phone, linkedin: candidate.linkedin || candidate.linkedIn || candidate.linkedinUrl, website: candidate.website || candidate.portfolio };
    for (const key of Object.keys(mine)) {
      const value = str(contact[key]);
      if (!value) continue;
      const squash = v => (key === 'phone' ? normal(v).replace(/\D/g, '') : normal(v).toLowerCase().replace(/^https?:\/\/(?:www\.)?|\/$/g, ''));
      if (squash(value) !== squash(str(mine[key])) || (key === 'phone' && /\p{L}/u.test(value))) block('contact', value, at(`candidate.contact.${key}`, value), str(mine[key]), 'Use the contact detail the user gave.');
    }
    const place = str(contact.location);
    if (place && candidate.location && isArabic(place) === isArabic(candidate.location) && !tokensOf(place).every(t => vocab.has(t))) block('contact', place, at('candidate.contact.location', place), candidate.location, 'Use the place the user gave.');
    (Array.isArray(draft.experience) ? draft.experience : []).forEach((job2, j) => {
      const name = str(job2 && (job2.employer || job2.company || job2.name));
      const piece = at(`experience[${j}]`, [job2 && job2.title, name].map(str).filter(Boolean).join(', '), { jobIndex: j });
      const translated = employers.length && isArabic(name) !== isArabic(employers.map(e => e.name).join(' '));
      const candidates = employers.filter(e => normal(e.name).toLowerCase() === normal(name).toLowerCase());
      const byDates = employers.filter(e => e.start.year && e.start.year === parseDate(job2.startDate || job2.startYear).year);
      if (CONFIRM_RE.test(JSON.stringify([job2.title, name, job2.location, job2.startDate, job2.endDate]))) { block('open question', '[CONFIRM]', piece, '', 'Ask the user, or remove it.'); return; }
      if (isHeld(job2)) { block('open question', name, piece, '', 'Ask the user, or remove this job.'); return; }
      if (!name) { block('employer', str(job2.title) || '(no employer)', piece, employers.map(e => e.name).join(', '), 'Name the employer the user gave.'); return; }
      if (!candidates.length && !(translated && byDates.length)) { block('employer', name, piece, employers.map(e => e.name).join(', '), 'Use only employers the user named.'); return; }
      const pool = candidates.length ? candidates : byDates;
      // Two roles at one employer told as one job: "(promoted from Accountant in 2019)", from the first start to the last end.
      const isJoined = pool.length > 1;
      const title = isJoined ? str(job2.title || job2.role).replace(/\s*[(,،–—-]\s*(?:promoted|previously|formerly|before that|ترقية|سابق[اً]*)(?!\p{L}).*$/iu, '') : str(job2.title || job2.role);
      const exact = pool.filter(e => normal(e.title).toLowerCase() === normal(title).toLowerCase());
      if (title && !exact.length) {
        const allowed = pool.map(e => str(e.title)).join(' ; ');
        const extraWords = isArabic(title) === isArabic(allowed) ? tokensOf(title).filter(t => !STOP.has(t) && !tokensOf(allowed).map(stem).includes(stem(t))) : [];
        if (extraWords.length || rankOf(title).some(r => !rankOf(allowed).includes(r))) block('title', title, piece, allowed, 'Use the title the user held.');
      }
      const from = parseDate(job2.startDate || job2.startYear);
      const to = job2.isCurrent ? { current: true } : parseDate(job2.endDate || job2.endYear);
      const isBroken = v => (/^\d{4}-\d+/.test(str(v)) && !readMonths(str(v)).length) || (/^\d{4}-\d\d-\d\d$/.test(str(v)) && (d => Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(str(v).slice(8)))(new Date(`${str(v)}T00:00:00Z`)));
      const fits = (got, own) => got.empty || (got.current ? own.current : Boolean(got.year) && got.year === own.year && (!got.month || got.month === own.month));
      if (isBroken(job2.startDate) || isBroken(job2.endDate) || !((exact.length ? exact : pool).some(e => fits(from, e.start) && fits(to, e.end)) || (isJoined && pool.some(e => fits(from, e.start)) && pool.some(e => fits(to, e.end))))) {
        block('date', [job2.startDate || job2.startYear, job2.isCurrent ? 'present' : (job2.endDate || job2.endYear)].map(str).filter(Boolean).join(' to '), piece,
          (exact.length ? exact : pool).map(e => [e.startDate || e.startYear, e.isCurrent ? 'present' : (e.endDate || e.endYear)].map(str).filter(Boolean).join(' to ')).join('; '), 'Use the dates the user gave.');
      }
      const home = [...pool.map(e => str(e.location)), str(candidate.location)].join(' ');
      const away = tokensOf(str(job2.location)).filter(t => t.length > 2 && !/^(?:remote|hybrid|onsite|on-site|عن|بعد)$/.test(t) && !tokensOf(home).includes(t));
      if (away.length && home.trim() && isArabic(str(job2.location)) === isArabic(home) && !placesIn(str(job2.location)).some(x => placesIn(home).includes(x))) warn('place', str(job2.location), piece, pool.map(e => str(e.location)).join('; '), 'Use the place the user gave.');
    });
    (Array.isArray(draft.skillGroups) ? draft.skillGroups : []).forEach((g, gi) => {
      const label = str(g && g.category);
      const piece = at(`skillGroups[${gi}].category`, label, { groupIndex: gi });
      if (isHeld(g) || heldSkill(label)) block('tool', label, piece, '', 'Ask the user, or rename the group.');
      if (!label) return;
      if (!isArabic(label) && wrongOffice(label, titleFacts)) block('title', label, piece, titleFacts.join('; '), 'Rename the group.');
      checkCredentials(piece, false);
      checkNumbers(piece, null, false);
      for (const tool of toolHits(label, true)) if (!toolKnown(tool)) block('tool', tool, piece, '', `Remove "${tool}" from the group name.`);
    });
    (Array.isArray(draft.skillGroups) ? draft.skillGroups : []).forEach((g, gi) => (g && Array.isArray(g.items) ? g.items : []).forEach((item, i) => {
      const text = str(item && typeof item === 'object' ? item.name : item);
      const piece = at(`skillGroups[${gi}].items[${i}]`, text, { groupIndex: gi, itemIndex: i });
      if (!text) return;
      checkLevels(piece);
      checkHours(piece);
      if (CONFIRM_RE.test(text) || isHeld(item)) { block('open question', text, piece, '', 'Ask the user, or remove it.'); return; }
      if (heldSkill(text)) { block('open question', text, piece, '', 'This skill is still an open question. Ask the user, or remove it.'); return; }
      checkCredentials(piece, false);
      if (blocks.some(b => b.where === piece.where) || vocab.hasPhrase(text)) return;
      checkNumbers(piece, null, false);
      const refused = tokensOf(text).find(t => vocab.denied.has(t));
      if (refused && !isHedgedAsSaid(refused, text)) { block('tool', text, piece, '', 'The user said they do not have this. Remove it.'); return; }
      for (const tool of toolHits(text, true)) if (!toolKnown(tool) && !isHedgedAsSaid(tool, text)) block('tool', tool, piece, '', `Remove "${tool}", or ask the user about it.`);
      // "Solutions Architect III" when the certificate says "Solutions Architect II".
      const level = normal(text).match(/\s(?:[IVX]{1,4}|\d)$/);
      if (level && !facts.some(f => new RegExp(`${escapeRe(normal(text))}(?![\\p{L}\\p{N}])`, 'iu').test(normal(f.text)))) block('certificate', text, piece, closestText(piece), 'Use the exact level the user gave.');
      if (blocks.some(b => b.where === piece.where)) return;
      const odd = text.split(/[\s,()]+/).filter(w => /^\p{Lu}[\p{Lu}\p{N}&+#]{1,}$|\p{Ll}\p{Lu}/u.test(w) && !vocab.has(w) && !PLAIN_ACRONYMS.has(w.toLowerCase()) && !isHedgedAsSaid(w, text));
      if (odd.length) block('tool', odd.join(' '), piece, '', `The user never mentioned "${odd.join(' ')}". Remove it, or ask about it.`);
      else if (isArabic(text) === factsAreArabic && contentStems(text).length && contentStems(text).filter(s => vocab.stems.has(s)).length * 2 <= contentStems(text).length && !tokensOf(text).every(t => vocab.has(t)) && !(findTerms(text).length && findTerms(text).every(t => isSaid(t.word)))) warn('skill', text, piece, '', 'The user never mentioned this skill. Ask about it, or remove it.');
    }));
    for (const key of ['education', 'certifications']) (Array.isArray(draft[key]) ? draft[key] : []).forEach((entry, i) => {
      const text = typeof entry === 'string' ? entry : [entry.degree || entry.name, entry.institution || entry.issuer, entry.year || entry.date, entry.note].map(str).filter(Boolean).join(', ');
      const piece = at(`${key}[${i}]`, text, { entryIndex: i });
      if (CONFIRM_RE.test(text) || isHeld(entry)) { block('open question', text, piece, '', 'Ask the user, or remove it.'); return; }
      checkNumbers(piece, null, false);
      checkCredentials(piece, false);
      if (blocks.some(b => b.where === piece.where) || isArabic(text) !== factsAreArabic) return;
      const credentials = facts.filter(f => f.kind === 'credential' || f.kind === 'claim' || f.kind === 'language');
      // "Strategic Business Reporting (SBR)" when the user said SBR.
      const unspelled = text.replace(/((?:\p{Lu}\p{L}+\s+(?:(?:of|and|for|in)\s+)?){2,6})\(([A-Z]{2,6})\)/gu, (m, long, acronym) => (vocab.has(acronym) ? acronym : m));
      const words = tokensOf(unspelled).filter(t => t.length > 2 && !STOP.has(t) && !/^\d+$/.test(t));
      const cover = words.filter(w => credentials.some(f => tokensOf(f.text).includes(w)) || vocab.has(w)).length / Math.max(1, words.length);
      const isNamed = credentials.some(f => f.main && tokensOf(f.main).every(t => tokensOf(text).includes(t)));
      if (cover < (isNamed ? 0.4 : 0.7)) block('certificate', text, piece, credentials.filter(f => f.kind === 'credential').map(f => f.text).join('; '), 'Use the user\'s own degrees and certificates.');
    });
    (Array.isArray(draft.gaps) ? draft.gaps : []).forEach((g, i) => {
      const piece = at(`gaps[${i}]`, [g.from, g.to, g.note].map(str).join(' '), { gapIndex: i });
      const own = Array.isArray(dossier.gaps) ? dossier.gaps : [];
      const year = v => parseDate(v).year;
      if (!own.some(o => (!g.from || year(o.from) === year(g.from)) && (!g.to || year(o.to) === year(g.to))) && !vocab.hasPhrase(str(g.note))) {
        warn('gap', piece.text, piece, own.map(o => `${str(o.from)} to ${str(o.to)}: ${str(o.note)}`).join('; '), 'Describe a break only in the user\'s own words.');
      }
    });
  }

  return { ok: blocks.length === 0, blocks, warnings };
}

/** What is never printed: a question still open ("[CONFIRM]"), or a wrong name or phone number. The rest stays as written. */
const MUST_FIX = new Set(['open question', 'contact', 'name']);
const mustFix = blocks => blocks.filter(b => MUST_FIX.has(b.kind));

/** Takes the given items out of a CV: header facts are corrected, sentences and items removed. */
function repairDocument(doc, blocks, dossier) {
  if (!blocks.length) return doc;
  const out = JSON.parse(JSON.stringify(doc));
  const { employers, candidate } = collectFacts(dossier);
  const dropped = { bullets: new Set(), items: new Set(), entries: new Set(), jobs: new Set(), parts: new Set(), intros: new Set() };
  for (const b of blocks) {
    if (b.where === 'summary') dropped.parts.add(b.part || 0);
    else if (b.where === 'candidate.headline') out.candidate.headline = str(candidate.currentTitle) || (employers[0] ? str(employers[0].title) : '');
    else if (b.where === 'candidate.name') out.candidate.name = b.yours;
    else if (b.where.startsWith('candidate.contact.')) out.candidate.contact[b.where.split('.').pop()] = b.yours;
    else if (b.where.endsWith('.intro')) dropped.intros.add(`${b.jobIndex}.${b.part || 0}`);
    else if (b.bulletIndex !== undefined) dropped.bullets.add(`${b.jobIndex}.${b.bulletIndex}`);
    else if (b.jobIndex !== undefined) {
      const job = out.experience[b.jobIndex];
      const own = employers.filter(e => normal(e.name).toLowerCase() === normal(job.employer || job.company || job.name).toLowerCase());
      const e = own.find(x => normal(x.title).toLowerCase() === normal(job.title).toLowerCase()) || own[0];
      if (!e) dropped.jobs.add(b.jobIndex);
      else Object.assign(job, { title: e.title, location: job.location || e.location, startDate: e.startDate || str(e.startYear), endDate: e.isCurrent ? '' : (e.endDate || str(e.endYear)), isCurrent: Boolean(e.isCurrent) });
    } else dropped.items.add(b.where);
  }
  if (dropped.parts.size) {
    const text = typeof out.summary === 'object' ? str(out.summary.text) : str(out.summary);
    const kept = splitSentences(text).filter((_, i) => !dropped.parts.has(i)).join(' ');
    if (typeof out.summary === 'object') out.summary.text = kept; else out.summary = kept;
  }
  out.experience = (out.experience || []).map((job, j) => ({ ...job, ...(job.intro ? { intro: splitSentences(job.intro).filter((_, i) => !dropped.intros.has(`${j}.${i}`)).join(' ') } : {}), bullets: (job.bullets || []).filter((_, i) => !dropped.bullets.has(`${j}.${i}`)) })).filter((_, j) => !dropped.jobs.has(j));
  if (Array.isArray(out.skillGroups)) out.skillGroups = out.skillGroups.map((g, gi) => ({ ...g, items: (g.items || []).filter((_, i) => !dropped.items.has(`skillGroups[${gi}].items[${i}]`)) })).filter(g => g.items.length);
  if (Array.isArray(out.sections)) out.sections = out.sections.map((x, si) => ({ ...x, items: x.items.filter((_, i) => !dropped.items.has(`sections[${si}].items[${i}]`)) })).filter(x => x.items.length);
  for (const key of ['education', 'certifications']) if (Array.isArray(out[key])) out[key] = out[key].filter((_, i) => !dropped.items.has(`${key}[${i}]`));
  return out;
}

/** Same for a letter: the unsupported sentences are left out. */
function repairText(text, blocks) {
  let out = String(text || '');
  const bad = new Set(blocks.map(b => stripTags(b.sentence)));
  out = out.split(/\r?\n/).map(line => {
    const sentences = splitSentences(line);
    return sentences.some(s => bad.has(stripTags(s))) ? sentences.filter(s => !bad.has(stripTags(s))).join(' ') : line;
  }).join('\n');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { PLACE_PAIRS, checkFacts, collectFacts, mustFix, repairDocument, repairText, stripTags, contentStems, parseDate, readNumbers };
