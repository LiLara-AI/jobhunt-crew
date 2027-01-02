'use strict';

/**
 * JobHunt Crew — Nothing saved gets lost without a word
 *
 * Prints the languages from the profile when the draft forgot them, and names what else the user once told us
 * that this CV does not show, so that the writer decides it and does not overlook it.
 *
 * @module lib/honest-cv/saved-details
 */

const { cvLabels, cvLanguage } = require('./cv-labels');
const { readTerms } = require('./same-terms');
const { hasConfirmMarker } = require('./dossier');
const { stripTags } = require('./fact-check');

const str = v => String(v === null || v === undefined ? '' : v).trim();
const list = v => (Array.isArray(v) ? v.filter(Boolean) : []);
const textOf = v => stripTags(v && typeof v === 'object' ? str(v.text || v.name || v.degree) : str(v));

const CODES = 'en ar fr de es it nl pt pl sv da no fi cs ro hu el tr ru uk zh ja ko hi ur bn ta ml te pa gu mr ne si fa ps ku he sw am so ha yo ig zu tl id ms vi th bg hr sr bs sk sl et lv lt ca sq mk hy ka az kk uz'.split(' ');
const ALSO = { mandarin: 'zh', farsi: 'fa', filipino: 'tl', tagalog: 'tl', norwegian: 'no', 'البنغالية': 'bn' };
const nameIn = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'language' }).of(code) || ''; } catch (_) { return ''; } };
let byName = null;
function languageCode(name) {
  if (!byName) { byName = new Map(Object.entries(ALSO)); for (const lang of ['en', 'ar', 'de', 'fr', 'es']) for (const code of CODES) byName.set(nameIn(code, lang).toLowerCase(), code); }
  return byName.get(str(name).toLowerCase()) || '';
}
const NATIVE_RE = /\b(?:native|mother tongue|first language|muttersprache|langue maternelle|nativo)\b|اللغة الأم|لغة أم/iu;
const FLUENT_RE = /\bfluent\b|بطلاقة|طلاقة/iu;
const NATIVE = { en: 'native', ar: 'اللغة الأم', de: 'Muttersprache', fr: 'langue maternelle', es: 'lengua materna', it: 'madrelingua', nl: 'moedertaal', pt: 'língua materna', pl: 'ojczysty', sv: 'modersmål', da: 'modersmål', no: 'morsmål' };
const FLUENT = { en: 'fluent', ar: 'بطلاقة', de: 'fließend', fr: 'courant', es: 'fluido', it: 'fluente', nl: 'vloeiend', pt: 'fluente', pl: 'biegle', sv: 'flytande', da: 'flydende', no: 'flytende' };

/** "English (C1)" in the language of the CV, or '' when the saved words cannot be carried over faithfully. */
function languageLine(entry, lang) {
  const own = typeof entry === 'string' ? { name: entry } : entry;
  const code = languageCode(own.name || own.language);
  const name = code ? nameIn(code, lang) : '';
  if (!name) return '';
  const level = str(own.level || own.fluency || own.proficiency);
  const cefr = level.match(/\b[abc][12]\b/i);
  const said = !level ? '' : cefr ? cefr[0].toUpperCase() : NATIVE_RE.test(level) ? NATIVE[lang] : FLUENT_RE.test(level) ? FLUENT[lang]
    : (lang === 'ar') === /[\u0600-\u06FF]/.test(level) && (lang === 'ar' || lang === 'en') ? level.replace(/^\p{Lu}(?=\p{Ll})/u, c => c.toLowerCase()) : undefined;
  if (said === undefined) return '';
  return `${name[0].toUpperCase()}${name.slice(1)}${said ? ` (${said})` : ''}`;
}

const savedLanguages = d => [...list((d.preferences || {}).languages), ...list(d.languages), ...list((d.candidate || {}).languages)].filter(l => !hasConfirmMarker(l));
const savedLinks = c => [c.linkedin || c.linkedIn || c.linkedinUrl, c.github, c.website, c.portfolio, ...list(c.links).map(l => (typeof l === 'string' ? l : l.url))].map(str).filter(v => v && !hasConfirmMarker(v));
const bareLink = v => v.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '').replace(/\/$/, '');

/**
 * @param {Object} doc a normalized CV; `languages: []` in the draft means that the writer wants none
 * @param {Object} dossier
 * @returns {{doc: Object, notPrinted: string}} the CV with its languages, and one short note on the rest ('' when nothing is missing)
 */
function addSaved(doc, dossier, draftLanguages) {
  const d = dossier || {};
  const c = d.candidate || {};
  const lang = cvLanguage(doc.language);
  const left = [];
  let out = doc;

  // Languages: a row of their own in the skills, unless the writer placed them.
  const beside = [str((doc.candidate || {}).headline), textOf(doc.summary), ...list(doc.skillGroups).map(g => `${g.category}: ${list(g.items).map(textOf).join(', ')}`), ...list(doc.sections).map(x => `${x.heading}: ${list(x.items).map(textOf).join(', ')}`)].join('\n');
  const places = readTerms([...list(doc.skillGroups).map(g => list(g.items).map(textOf).join(', ')), ...list(doc.sections).flatMap(x => list(x.items).map(textOf))].join('\n'));
  const own = Array.isArray(draftLanguages) ? draftLanguages : savedLanguages(d);
  const isShown = l => { const n = str(typeof l === 'string' ? l : l.name || l.language); const code = languageCode(n); return [n, code && nameIn(code, lang)].filter(Boolean).some(x => places.shows(x) || beside.toLowerCase().includes(x.toLowerCase())); };
  const missing = own.filter(l => !isShown(l));
  const lines = own.map(l => languageLine(l, lang));
  if (missing.length && missing.length === own.length && lines.every(Boolean)) out = { ...doc, skillGroups: [...list(doc.skillGroups), { category: cvLabels(lang).languages, items: lines }] };
  else if (missing.length) left.push(...missing.map(l => (typeof l === 'string' ? l : `${str(l.name || l.language)}${l.level ? ` (${str(l.level)})` : ''}`)));

  const all = JSON.stringify([out.candidate, out.summary, out.experience, out.sections, out.skillGroups, out.education, out.certifications]);
  const low = all.toLowerCase();
  const has = v => low.includes(str(v).toLowerCase());
  const shown = readTerms(all.replace(/[{}[\]"]/g, ' '));
  const isOtherScript = v => /[\u0600-\u06FF]/.test(str(v)) !== (lang === 'ar');
  left.push(...savedLinks(c).filter(v => !low.includes(bareLink(v))));
  const p = d.preferences || {};
  const notice = str(p.noticePeriod) || (Number.isFinite(c.noticePeriodDays) ? `${c.noticePeriodDays} days` : '');
  if (notice && !/notice|إشعار|إخطار|kündigungsfrist|préavis|preaviso|preavviso|opzegtermijn/iu.test(all)) left.push(`notice period (${notice})`);
  const move = str(p.relocation || c.relocationPreference);
  if (move && !hasConfirmMarker(move) && !/relocat|(?:move|moving) to|umzug|mobilité|الانتقال|للانتقال/iu.test(all)) left.push(`relocation (${move})`);
  // Names in the other script cannot be looked up, so they are not called missing.
  for (const x of list(d.projects)) { const n = str(typeof x === 'string' ? x : x.name); if (n && !isOtherScript(n) && !has(n)) left.push(`project ${n.slice(0, 60)}`); }
  for (const e of list(d.employers)) if (str(e.name) && !isOtherScript(e.name) && !hasConfirmMarker(e) && !has(e.name) && !/^(?:side|own|personal) projects?$/i.test(str(e.name))) left.push(`the job at ${str(e.name)}`);
  for (const x of list(d.degrees)) {
    if (typeof x !== 'object' || hasConfirmMarker(x) || isOtherScript(x.degree)) continue;
    if (str(x.degree) && !shown.shows(x.degree) && !(x.institution && has(x.institution)) && !has(str(x.degree).slice(0, 20))) left.push(str(x.degree));
    else if (str(x.thesis) && !/thesis|dissertation|arbeit|mémoire|tesis/i.test(all)) left.push(`thesis (${str(x.thesis).slice(0, 60)})`);
  }
  for (const x of list(d.certifications)) { const n = str(typeof x === 'string' ? x : x.name); if (n && !isOtherScript(n) && !hasConfirmMarker(x) && !(x.status && str(x.status).toUpperCase() !== 'VERIFIED') && !has(n.split(/[,(–—-]/)[0].trim())) left.push(`certificate ${n.slice(0, 60)}`); }
  return { doc: out, notPrinted: left.length ? `Saved, but not in this CV: ${[...new Set(left)].join('; ')}.` : '' };
}

module.exports = { addSaved, savedLinks, languageLine };
