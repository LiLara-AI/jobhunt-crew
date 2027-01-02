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
  ['free', /\b(?:no|without)\b[^.;]{0,20}\b(?:visa|permit|sponsorship)[^.;]{0,10}\b(?:needed|required|necessary)|\b(?:not|don't|doesn't) (?:need|require)\b|لا (?:أحتاج|يحتاج|حاجة)/iu, 'No work permit needed{in}.', 'لا حاجة إلى تصريح عمل{in}.'],
  ['need', /\b(?:need|require)s?\b[^.;]{0,25}\b(?:visa|permit|sponsor\w*)|\bsponsorship (?:needed|required)|(?:أحتاج|محتاج)/iu, 'I need a work visa{for}.', 'أحتاج إلى تأشيرة عمل{for}.'],
  // Only the bare word: "Hungarian citizen" beside a job in Germany is no citizen of Germany.
  ['citizen', /^(?:an? )?(?:citizen|national|مواطن(?:ة)?)[.]?$/iu, 'Citizen{of}.', 'حق العمل بحكم الجنسية{in}.'],
  ['permanent', /permanent resid|إقامة دائمة/iu, 'Permanent resident{of}.', 'إقامة دائمة{in}.'],
  ['transferable', /transferable|قابلة للنقل|نقل (?:ال)?كفالة/iu, 'Transferable residence permit{in}.', 'إقامة قابلة للنقل{in}.'],
  ['employer', /(?:visa|permit|iqama|residen|تأشيرة|إقامة)[^.;]{0,40}(?:hotel|employer|company|job|work\s?place|clinic|hospital|restaurant|shop|school|جهة العمل|صاحب العمل|الشركة|الفندق)|(?:employer|company)[- ](?:visa|sponsored)/iu, 'Work visa{for} through my present employer.', 'تأشيرة عمل{in} عن طريق جهة العمل الحالية.'],
  ['family', /\b(?:spouse|dependent|dependant|husband|wife|family)\b[^.;]{0,30}\b(?:visa|permit|iqama|residen\w+)|\b(?:visa|permit|iqama|residen\w+)[^.;]{0,30}\b(?:spouse|dependent|dependant|husband|wife|family)\b|إقامة عائلية|إقامة مرافق/iu, 'Residence permit{in} through my family.', 'إقامة عائلية{in}.'],
  ['visa', /work(?:ing)? (?:visa|permit)|residence permit|iqama|تأشيرة عمل|إقامة/iu, 'Work visa{for}.', 'تأشيرة عمل{in}.']
];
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
  // "Cannot be transferred", "expired": a template would say less than they did.
  const isLimited = hit && !['free', 'need'].includes(hit[0]) && /(?<!\p{L})(?:no|not|non|cannot|can't|expire[sd]?|cancel\w*|refused|until|لا|غير|منتهية|انتهت)(?!\p{L})/iu.test(text);
  if (!hit || isLimited) return isLoose(text) ? '' : `${text[0].toUpperCase()}${text.slice(1)}`;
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
  const city = str(place).split(/[,،|(]/)[0].trim();
  const named = v => { const r = resolvePlace(str(v)); return Boolean(city) && (r.cities.some(c => there.cities.includes(c)) || str(v).toLowerCase().includes(city.toLowerCase())); };
  const shown = isAr ? toArabic.get(city.toLowerCase().replace(/^al[- ]/, '')) || city : city;
  if (city && !countryCode(city) && named(home)) return isAr ? `السكن الحالي في ${shown}.` : `I already live in ${shown}.`;
  if (!text) return '';
  if (/^(?:yes|true|نعم)$/i.test(text)) return isAr ? 'نعم' : 'Yes';
  const isNo = /(?<!\p{L})(?:no|not|never|cannot|can't|won't|don't|لا|لن)(?!\p{L})/iu.test(text);
  if (named(text) && !isNo) return isAr ? `نعم، مع الاستعداد للانتقال إلى ${shown}.` : `Yes, ready to move to ${shown}.`;
  return isLoose(text) || isArabic(text) !== isAr ? (isNo ? text : '') : `${text[0].toUpperCase()}${text.slice(1)}`;
}

module.exports = { rightAnswer, noticeAnswer, moveAnswer };
