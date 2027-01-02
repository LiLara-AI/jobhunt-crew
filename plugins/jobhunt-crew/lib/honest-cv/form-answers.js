'use strict';

/**
 * JobHunt Crew — Answers for an application form, in clean sentences
 *
 * "work visa from my hotel now" is how somebody talks, not what a form needs. Each answer is written from what the
 * user said, in the language of the CV; what cannot be said cleanly stays open and is asked.
 *
 * @module lib/honest-cv/form-answers
 */

const { resolvePlace, countryCode } = require('../discovery/places');
const { PLACE_PAIRS } = require('./fact-check');

const str = v => String(v === null || v === undefined ? '' : v).trim();
const isArabic = s => /[\u0600-\u06FF]/.test(s);
// Spoken to somebody, not written in a form.
const LOOSE_RE = /(?<!\p{L})(?:my|i|i'm|we|now|got|gonna|must|ok|okay|best|maybe|معايا|عندي|معي|دلوقتي|الحين|هلق)(?!\p{L})/u;
const isLoose = s => LOOSE_RE.test(s) || /(?<!\p{L})(?:My|I|We)(?!\p{L})/u.test(s);

// What gives the right to work, in the order it is looked for.
const RIGHTS = [
  ['free', /\b(?:no|without)\b[^.;]{0,20}\b(?:visa|permit)[^.;]{0,10}\b(?:needed|required|necessary)|\b(?:not|don't|doesn't) (?:need|require)\b[^.;]{0,20}\b(?:visa|permit)|لا (?:أحتاج|يحتاج|حاجة)/iu, 'No work permit needed{in}.', 'لا حاجة إلى تصريح عمل{in}.'],
  ['need', /\b(?:need|require)s?\b[^.;]{0,25}\b(?:visa|permit|sponsor\w*)|\bsponsorship (?:needed|required)|(?:أحتاج|محتاج)/iu, 'I need a work visa{for}.', 'أحتاج إلى تأشيرة عمل{for}.'],
  // Only the bare word: "Hungarian citizen" beside a job in Germany is no citizen of Germany.
  ['citizen', /^(?:an? )?(?:citizen|national|مواطن(?:ة)?)[.]?$/iu, 'Citizen{of}.', 'حق العمل بحكم الجنسية{in}.'],
  ['permanent', /permanent resid|إقامة دائمة/iu, 'Permanent resident{of}.', 'إقامة دائمة{in}.'],
  ['transferable', /transferable|قابلة للنقل|نقل (?:ال)?كفالة/iu, 'Transferable residence permit{in}.', 'إقامة قابلة للنقل{in}.'],
  ['employer', /(?:visa|permit|iqama|residen|تأشيرة|إقامة)[^.;]{0,40}(?:hotel|employer|company|job|work\s?place|clinic|hospital|restaurant|shop|school|جهة العمل|صاحب العمل|الشركة|الفندق)|(?:employer|company)[- ](?:visa|sponsored)/iu, 'Work visa{for} through my present employer.', 'تأشيرة عمل{in} عن طريق جهة العمل الحالية.'],
  ['family', /\b(?:spouse|dependent|dependant|husband|wife|family)\b[^.;]{0,30}\b(?:visa|permit|iqama|residen\w+)|\b(?:visa|permit|iqama|residen\w+)[^.;]{0,30}\b(?:spouse|dependent|dependant|husband|wife|family)\b|إقامة عائلية|إقامة مرافق/iu, 'Residence permit{in} through my family.', 'إقامة عائلية{in}.'],
  ['visa', /work(?:ing)? (?:visa|permit)|تأشيرة عمل/iu, 'Work visa{for}.', 'تأشيرة عمل{in}.'],
  ['residence', /residence permit|iqama|إقامة/iu, 'Residence permit{in}.', 'إقامة{in}.']
];
const NEGATED_RE = /(?<!\p{L})(?:no|not|non|cannot|can't|without|cancel\w*|refused|لا|غير|بدون)(?!\p{L})/iu;
// On the way to a permit, or here for something else.
const PENDING_RE = /(?<!\p{L})(?:look\w*|search\w*|seek\w*|appl(?:y|ied|ying|ication)|pending|process\w*|wait\w*|visit\w*|touris\w*|student|study|studies|training|trainee|temporary|short[- ]term|until|expir\w*|renew\w*|soon|will|job ?seeker|internship|asylum|refugee|beantragt|arbeitssuche|en cours|en trámite|زيارة|سياحة|سياحية|طالب|دراسة|قيد|انتظار|أبحث|بحث|تنتهي|منتهية|انتهت|تجديد|مؤقتة)(?!\p{L})/iu;
function nameOfCountry(code, lang) {
  try {
    const name = new Intl.DisplayNames([lang], { type: 'region' }).of(code) || '';
    return lang === 'en' && /^(?:United|Netherlands|Philippines)/.test(name) ? `the ${name}` : name;
  } catch (_) { return code; }
}

/** @returns {string} a clean sentence, the user's own words when they are fit for a form, or '' for an open question */
function rightAnswer(said, country, language) {
  const text = str(said);
  const lang = language === 'ar' ? 'ar' : 'en';
  if (!text) return '';
  const isSpoken = isLoose(text) || /^\p{Ll}/u.test(text);
  if (!isSpoken && isArabic(text) === (lang === 'ar')) return text;
  const hit = RIGHTS.find(([, re]) => re.test(text));
  // "Cannot be transferred", "expired", "looking for a work permit": a template would say more than they did.
  const isLimited = PENDING_RE.test(text) || (hit && hit[0] !== 'free' && NEGATED_RE.test(text));
  // One plain thing in a few words; a date, a condition or two things at once stay as they were told.
  const told = RIGHTS.filter(([kind, re]) => !['visa', 'residence'].includes(kind) && re.test(text)).length;
  const isMore = told > 1 || /\d/.test(text) || text.split(/\s+/).length > 9 || /(?<!\p{L})(?:that|but|if|only|لكن|فقط)(?!\p{L})/iu.test(text);
  const asSaid = `${text[0].toUpperCase()}${text.slice(1)}`;
  if (isLimited || (hit && isMore)) return asSaid;
  if (!hit) return isLoose(text) ? '' : asSaid;
  const place = country ? nameOfCountry(country, lang) : '';
  const join = word => (place ? ` ${word} ${place}` : '');
  return (lang === 'ar' ? hit[3] : hit[2]).replace(/\{(for|of|in)\}/g, (m, word) => join(lang === 'ar' ? 'في' : word));
}

const AR_UNITS = { day: ['يومًا', 'أيام', 'يومان'], week: ['أسبوعًا', 'أسابيع', 'أسبوعان'], month: ['شهرًا', 'أشهر', 'شهران'] };
const arabicSpan = (n, unit) => { const [many, few, two] = AR_UNITS[unit]; return n === 1 ? many.replace(/[ًا]+$/u, '') : n === 2 ? two : `${n} ${n >= 3 && n <= 10 ? few : many}`; };
function noticeAnswer(words, days, language) {
  const text = str(words);
  const n = Number.isFinite(days) ? days : null;
  if (language === 'ar' && !isArabic(text)) {
    if (n !== null) return arabicSpan(n, 'day');
    const m = text.match(/^(\d{1,3})[- ](day|week|month)s?\b(?:\s*notice)?\s*(?:\(|$)/i);
    return m ? arabicSpan(Number(m[1]), m[2].toLowerCase()) : text;
  }
  if (text && !isLoose(text)) return text;
  const own = text.match(/\b\d{1,3}[- ](?:days?|weeks?|months?)\b/i);
  return n !== null ? `${n} days` : own ? own[0] : text;
}

const toArabic = new Map(Object.entries(PLACE_PAIRS).map(([ar, en]) => [en, ar]));
/** Whether they would move for this job: from where they live and what they said. */
function moveAnswer(said, home, place, language) {
  const text = str(said);
  const isAr = language === 'ar';
  const there = resolvePlace(str(place));
  // Nobody moves for a job done from home.
  if ((there.remote && !there.spots.length) || /^\s*(?:remote|home ?office|عن بعد|télétravail|teletrabajo)/iu.test(str(place))) return '';
  const city = str(place).split(/[,،|(]/)[0].trim();
  // The same town, not one of the same name: York is not New York, London in Ontario is not London.
  const named = v => {
    const r = resolvePlace(str(v));
    if (r.spots.length && there.spots.length) return r.spots.some(a => there.spots.some(b => a.city === b.city && a.cc === b.cc && (!a.region || !b.region || a.region === b.region)));
    const isSameCountry = !r.countries.length || !there.countries.length || r.countries.some(c => there.countries.includes(c));
    return city.length > 2 && isSameCountry && new RegExp(`(?<!\\p{L}|new )${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'iu').test(str(v));
  };
  const shown = isAr ? toArabic.get(city.toLowerCase().replace(/^al[- ]/, '')) || city : city;
  if (city && !countryCode(city) && named(home)) return isAr ? `السكن الحالي في ${shown}.` : `I already live in ${shown}.`;
  if (!text) return '';
  if (/^(?:yes|true|نعم)$/i.test(text)) return isAr ? 'نعم' : 'Yes';
  const isNo = /(?<!\p{L})(?:no|not|never|cannot|can't|won't|don't|لا|لن)(?!\p{L})/iu.test(text);
  if (named(text) && !isNo) return isAr ? `نعم، مع الاستعداد للانتقال إلى ${shown}.` : `Yes, ready to move to ${shown}.`;
  return isLoose(text) || isArabic(text) !== isAr ? (isNo ? text : '') : `${text[0].toUpperCase()}${text.slice(1)}`;
}

module.exports = { rightAnswer, noticeAnswer, moveAnswer };
