'use strict';

/**
 * JobHunt Crew — What a letter needs around its text: place and date, a subject line and a sign-off,
 * each where the country of the job or the language of the letter expects it, and only when the writer left it out.
 *
 * @module lib/honest-cv/letter-format
 */

const SUBJECT_RE = /^(?:\*\*)?(?:subject|re|betreff|betrifft|objet|asunto|oggetto|betreft|onderwerp|assunto|dotyczy|ang|ämne|emne|الموضوع|application for|bewerbung (?:als|um)|candidature (?:au|pour)|sollicitatie)(?![\p{L}])/iu;
const GREETING_RE = /^(?:dear|hello|hi|hej|hei|good (?:morning|afternoon|evening|day)|to (?:whom|the)|attention|guten (?:morgen|tag)|goedendag|buongiorno|buen(?:os|as)|bom dia|dzień dobry|إلى|تحية طيبة|السلام عليكم|sehr geehrte|guten tag|liebe|hallo|madame|monsieur|bonjour|estimad|a la atención|gentil|egregi|spettabile|geachte|beste|exm|caro|prezad|szanown|السادة|السيد|السيدة|سعادة|عزيز|الأستاذ)/iu;
const CLOSING_RE = /^(?:(?:with )?(?:kind(?:est)?|best|warm(?:est)?|many) (?:regards|wishes|thanks)|(?:best|thanks|warmly|cheers|faithfully|all the best|in gratitude|with (?:thanks|gratitude|appreciation))(?=[,.!]?$)|herzlich|hochachtungsvoll|bien (?:cordialement|à vous)|cordialmente|vriendelijke|groet|pozdrawiam|cumprimentos|vänliga|hälsningar|تحياتي|مع التحية|والسلام|regards|yours|sincerely|respectfully|many thanks|thank you|mit (?:freundlichen|besten)|freundliche|viele grüße|beste grüße|cordialement|bien à vous|veuillez agréer|je vous prie|salutations|atentamente|un (?:cordial )?saludo|saludos|cordiali|distinti|met vriendelijke|hoogachtend|com os melhores|atenciosamente|z poważaniem|med vänlig|med venlig|med vennlig|ystävällisin|s pozdravem|cu stimă|üdvözlettel|με εκτίμηση|وتفضلوا|مع (?:خالص|فائق|أطيب)|تفضلوا|ولكم|خالص)/iu;

// Where a formal letter names its subject. English letters to English-speaking countries do without.
const SUBJECT_COUNTRIES = new Set('DE AT CH FR BE LU ES IT PT NL PL CZ SK HU RO GR BR MX AR SA AE QA KW BH OM EG JO LB MA DZ TN IQ IN PK'.split(' '));
const SUBJECTS = { en: 'Application for the position of {t}', ar: 'الموضوع: التقدم لوظيفة {t}', de: 'Bewerbung als {t}', fr: 'Objet : Candidature au poste de {t}', es: 'Asunto: Candidatura al puesto de {t}', it: 'Oggetto: Candidatura per {t}', nl: 'Betreft: Sollicitatie naar de functie {t}', pt: 'Assunto: Candidatura a {t}', pl: 'Dotyczy: aplikacja na stanowisko {t}' };
const CLOSINGS = { en: 'Kind regards,', ar: 'وتفضلوا بقبول فائق الاحترام،', de: 'Mit freundlichen Grüßen', fr: 'Cordialement,', es: 'Atentamente,', it: 'Cordiali saluti,', nl: 'Met vriendelijke groet,', pt: 'Com os melhores cumprimentos,', pl: 'Z poważaniem', sv: 'Med vänliga hälsningar', da: 'Med venlig hilsen', no: 'Med vennlig hilsen', fi: 'Ystävällisin terveisin', cs: 'S pozdravem', ro: 'Cu stimă,', hu: 'Üdvözlettel,', el: 'Με εκτίμηση,' };
// These write the place before the date.
const PLACE_FIRST = new Set(['de', 'fr', 'es', 'it', 'pt', 'pl', 'nl']);

function letterDate(language, country, place, now = new Date()) {
  const locale = language === 'en' ? (country === 'US' ? 'en-US' : 'en-GB') : language === 'ar' ? (country === 'SA' ? 'ar-AE' : `ar-${country || 'AE'}`) : language;
  let text = '';
  try { text = new Intl.DateTimeFormat(`${locale}-u-ca-gregory-nu-latn`, { day: 'numeric', month: 'long', year: 'numeric' }).format(now); } catch (_) { text = now.toISOString().slice(0, 10); }
  const city = String(place || '').split(/[,،|]/)[0].trim();
  return PLACE_FIRST.has(language) && city ? `${city}, ${text}` : text;
}

/**
 * @param {string} text the letter as written
 * @param {{name?: string, contact?: Object}} candidate
 * @param {{language?: string, country?: string, title?: string, now?: Date}} [about]
 * @returns {Array<{kind: string, text: string}>} header, date, subject, paragraphs and sign-off; nothing of the writer's own text is changed
 */
function letterBlocks(text, candidate = {}, { language = 'en', country = '', title = '', now } = {}) {
  const contact = candidate.contact || {};
  const name = String(candidate.name || '').trim();
  const own = [name, contact.email, contact.phone].map(v => String(v || '').trim()).filter(Boolean);
  const lines = String(text).split(/\r?\n/).map(l => l.trim());
  // The header already carries the name and contact details.
  while (lines.length && (!lines[0] || own.some(v => lines[0] === v || (v !== name && lines[0].includes(v))))) lines.shift();
  const body = lines.filter(Boolean);
  const isDated = l => l.length < 60 && l.split(/\s+/).length <= 7 && /(?:19|20)\d\d|[٠-٩]{4}|\d{1,2}[./]\d{1,2}[./]\d{2}/.test(l);
  const greeting = body.slice(0, 7).findIndex(l => l.length < 90 && !isDated(l) && GREETING_RE.test(l));
  // Whoever the letter greets, and in whatever words: a date in its first lines is its date.
  const dated = body.slice(0, 4).findIndex(isDated);
  const opening = body.slice(0, greeting >= 0 ? greeting : dated + 1);
  const hasDate = dated >= 0;
  const hasSubject = body.slice(0, 6).some(l => l.length < 160 && SUBJECT_RE.test(l));
  const blocks = [
    { kind: 'name', text: name },
    { kind: 'contact', text: [contact.phone, contact.email, contact.location, contact.linkedin].filter(Boolean).join(' | ') },
    { kind: 'para', text: hasDate ? '' : letterDate(language, country, contact.location, now) },
    ...opening.map(line => ({ kind: 'para', text: line })),
    { kind: 'subject', text: !hasSubject && title && (SUBJECT_COUNTRIES.has(country) || (!country && language !== 'en')) ? (SUBJECTS[language] || '{t}').replace('{t}', title) : '' },
    ...body.slice(opening.length).map(line => ({ kind: !opening.includes(line) && SUBJECT_RE.test(line) && line.length < 160 ? 'subject' : 'para', text: line }))
  ];
  // The closing stands just before the name, in any words, or is a short line near the end that stops at a comma.
  const own1 = name.toLowerCase().split(/\s+/);
  const isName = t => Boolean(name) && t.replace(/[.,،]$/, '').toLowerCase().split(/\s+/).every(x => own1.includes(x));
  const isShort = t => t.length < 60 && t.split(/\s+/).length <= 7 && !/[.?!؟:]$/.test(t.replace(/^(?:best|thanks|cheers)[.!]$/i, ''));
  const tail = blocks.slice(-4).filter(b => b.kind === 'para').map(b => b.text);
  const isSigned = tail.length > 0 && isName(tail[tail.length - 1]);
  const hasClosing = tail.some((t, n) => t.length < 120 && n > 0 && CLOSING_RE.test(t) && !/^(?:many thanks|thank you)\b.{12,}[.]$/i.test(t)) || (isSigned && tail.length > 1 && isShort(tail[tail.length - 2])) || tail.slice(-2).some(t => isShort(t) && /[,،]$/.test(t) && !GREETING_RE.test(t));
  if (body.length > 1 && !hasClosing) {
    const signature = isSigned ? blocks.pop() : { kind: 'para', text: name };
    blocks.push({ kind: 'para', text: CLOSINGS[language] || CLOSINGS.en }, signature);
  }
  return blocks.filter(b => b.text);
}

module.exports = { letterBlocks };
