'use strict';

/**
 * JobHunt Crew — What a letter needs around its text: place and date, a subject line and a sign-off,
 * each where the country of the job or the language of the letter expects it, and only when the writer left it out.
 *
 * @module lib/honest-cv/letter-format
 */

const SUBJECT_RE = /^(?:\*\*)?(?:subject|re|betreff|betrifft|objet|asunto|oggetto|betreft|onderwerp|assunto|dotyczy|ang|ämne|emne|الموضوع|application for|bewerbung (?:als|um)|candidature (?:au|pour)|sollicitatie)(?![\p{L}])/iu;
const GREETING_RE = /^(?:dear|hello|hi|to whom|sehr geehrte|guten tag|liebe|hallo|madame|monsieur|bonjour|estimad|a la atención|gentil|egregi|spettabile|geachte|beste|exm|caro|prezad|szanown|السادة|السيد|السيدة|سعادة|عزيز|الأستاذ)/iu;
const CLOSING_RE = /^(?:(?:kind|best|warm) (?:regards|wishes)|regards|yours|sincerely|respectfully|many thanks|thank you|mit (?:freundlichen|besten)|freundliche|viele grüße|beste grüße|cordialement|bien à vous|veuillez agréer|je vous prie|salutations|atentamente|un (?:cordial )?saludo|saludos|cordiali|distinti|met vriendelijke|hoogachtend|com os melhores|atenciosamente|z poważaniem|med vänlig|med venlig|med vennlig|ystävällisin|s pozdravem|cu stimă|üdvözlettel|με εκτίμηση|وتفضلوا|مع (?:خالص|فائق|أطيب)|تفضلوا|ولكم|خالص)/iu;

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
  const greeting = body.findIndex(l => l.length < 90 && GREETING_RE.test(l));
  const opening = body.slice(0, greeting < 0 ? 0 : greeting);
  const hasDate = opening.some(l => l.length < 60 && /(?:19|20)\d\d/.test(l));
  const hasSubject = body.slice(0, 6).some(l => l.length < 160 && SUBJECT_RE.test(l));
  const blocks = [
    { kind: 'name', text: name },
    { kind: 'contact', text: [contact.phone, contact.email, contact.location, contact.linkedin].filter(Boolean).join(' | ') },
    { kind: 'para', text: hasDate ? '' : letterDate(language, country, contact.location, now) },
    ...opening.map(line => ({ kind: 'para', text: line })),
    { kind: 'subject', text: !hasSubject && title && (SUBJECT_COUNTRIES.has(country) || (!country && language !== 'en')) ? (SUBJECTS[language] || '{t}').replace('{t}', title) : '' },
    ...body.slice(opening.length).map(line => ({ kind: !opening.includes(line) && SUBJECT_RE.test(line) && line.length < 160 ? 'subject' : 'para', text: line }))
  ];
  const last = blocks.slice(-4).map(b => b.text);
  if (body.length > 1 && !last.some(l => CLOSING_RE.test(l))) {
    const signature = name && blocks[blocks.length - 1].text.toLowerCase() === name.toLowerCase() ? blocks.pop() : { kind: 'para', text: name };
    blocks.push({ kind: 'para', text: CLOSINGS[language] || CLOSINGS.en }, signature);
  }
  return blocks.filter(b => b.text);
}

module.exports = { letterBlocks };
