'use strict';

/**
 * JobHunt Crew — Words the engine itself writes into a CV: section headings, months and "present".
 * The CV's own text comes from its author; these must be in the same language.
 *
 * @module lib/honest-cv/cv-labels
 */

const KEYS = ['summary', 'experience', 'education', 'certifications', 'skills', 'present', 'gap', 'languages', 'projects'];
const LABELS = Object.fromEntries(Object.entries({
  en: ['Professional Summary', 'Experience', 'Education', 'Certifications', 'Skills', 'Present', 'Career break', 'Languages', 'Projects'],
  ar: ['الملخص المهني', 'الخبرات المهنية', 'التعليم', 'الشهادات', 'المهارات', 'حتى الآن', 'انقطاع مهني', 'اللغات', 'المشاريع'],
  fr: ['Profil', 'Expérience professionnelle', 'Formation', 'Certifications', 'Compétences', 'aujourd\'hui', 'Interruption de carrière', 'Langues', 'Projets'],
  de: ['Profil', 'Berufserfahrung', 'Ausbildung', 'Zertifikate', 'Kenntnisse', 'heute', 'Berufliche Auszeit', 'Sprachen', 'Projekte'],
  es: ['Perfil profesional', 'Experiencia profesional', 'Formación', 'Certificaciones', 'Competencias', 'actualidad', 'Pausa profesional', 'Idiomas', 'Proyectos'],
  it: ['Profilo', 'Esperienza professionale', 'Istruzione e formazione', 'Certificazioni', 'Competenze', 'oggi', 'Pausa lavorativa', 'Lingue', 'Progetti'],
  nl: ['Profiel', 'Werkervaring', 'Opleiding', 'Certificaten', 'Vaardigheden', 'heden', 'Loopbaanonderbreking', 'Talen', 'Projecten'],
  pt: ['Perfil profissional', 'Experiência profissional', 'Formação', 'Certificações', 'Competências', 'atual', 'Pausa na carreira', 'Idiomas', 'Projetos'],
  pl: ['Profil zawodowy', 'Doświadczenie zawodowe', 'Wykształcenie', 'Certyfikaty', 'Umiejętności', 'obecnie', 'Przerwa zawodowa', 'Języki', 'Projekty'],
  sv: ['Profil', 'Arbetslivserfarenhet', 'Utbildning', 'Certifikat', 'Kompetenser', 'nu', 'Karriäruppehåll', 'Språk', 'Projekt'],
  da: ['Profil', 'Erhvervserfaring', 'Uddannelse', 'Certifikater', 'Kompetencer', 'nu', 'Karrierepause', 'Sprog', 'Projekter'],
  no: ['Profil', 'Arbeidserfaring', 'Utdanning', 'Sertifikater', 'Kompetanse', 'nå', 'Karrierepause', 'Språk', 'Prosjekter'],
  fi: ['Profiili', 'Työkokemus', 'Koulutus', 'Sertifikaatit', 'Osaaminen', 'nykyhetki', 'Urakatko', 'Kielet', 'Projektit'],
  cs: ['Profil', 'Pracovní zkušenosti', 'Vzdělání', 'Certifikáty', 'Dovednosti', 'současnost', 'Přestávka v kariéře', 'Jazyky', 'Projekty'],
  ro: ['Profil profesional', 'Experiență profesională', 'Educație', 'Certificări', 'Competențe', 'prezent', 'Pauză profesională', 'Limbi străine', 'Proiecte'],
  hu: ['Szakmai profil', 'Szakmai tapasztalat', 'Tanulmányok', 'Tanúsítványok', 'Készségek', 'jelenleg', 'Karrierszünet', 'Nyelvek', 'Projektek'],
  el: ['Επαγγελματικό προφίλ', 'Επαγγελματική εμπειρία', 'Εκπαίδευση', 'Πιστοποιήσεις', 'Δεξιότητες', 'σήμερα', 'Διακοπή σταδιοδρομίας', 'Γλώσσες', 'Έργα']
}).map(([lang, words]) => [lang, Object.freeze(Object.fromEntries(KEYS.map((k, i) => [k, words[i]])))]));

const MONTHS = {
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  ar: ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر']
};

/** "fr-FR", "FR" -> "fr"; a language without headings here -> "en". */
function cvLanguage(value) {
  const code = String(value || '').toLowerCase().split(/[-_]/)[0];
  return LABELS[code] ? code : 'en';
}

const cvLabels = value => LABELS[cvLanguage(value)];

function monthYear(year, month, value) {
  const lang = cvLanguage(value);
  if (MONTHS[lang]) return `${MONTHS[lang][month - 1]} ${year}`;
  return new Intl.DateTimeFormat(lang, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, 15)));
}

const bare = s => String(s || '').normalize('NFC').toLowerCase().trim();
let written = null;
/** Reads back a date that monthYear() or the "present" word wrote: {year, month}, {current: true} or null. */
function readWrittenDate(text) {
  if (!written) {
    written = new Map();
    for (const lang of Object.keys(LABELS)) {
      written.set(bare(LABELS[lang].present), { current: true });
      for (let m = 1; m <= 12; m++) written.set(bare(monthYear(2000, m, lang)), { month: m });
    }
  }
  const key = bare(text);
  if (written.has(key)) return written.get(key);
  const year = (key.match(/(?:19|20)\d\d/) || [])[0];
  const hit = year && written.get(key.replace(year, '2000'));
  return hit ? { year: Number(year), month: hit.month } : null;
}

// Capitals drop their accents in Greek, and some readers put spaces into a word: neither changes a heading.
const headingKey = s => bare(s).normalize('NFD').replace(/[\u0300-\u036f\s]+/g, '').replace(/ς/g, 'σ');
/** Which section a heading line opens, in any of these languages, or null. */
function sectionOfHeading(text) {
  const key = headingKey(text);
  for (const words of Object.values(LABELS)) for (const k of KEYS.slice(0, 5)) if (headingKey(words[k]) === key) return k;
  return null;
}

module.exports = { LABELS, cvLanguage, cvLabels, monthYear, readWrittenDate, sectionOfHeading };
