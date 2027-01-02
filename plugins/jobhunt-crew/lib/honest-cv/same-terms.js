'use strict';

/**
 * JobHunt Crew — Names for the same thing
 *
 * One reader for every check that asks "does this text show that?": spelling variants (Argo CD and ArgoCD),
 * a product for its category (Opera is a PMS), neighbouring job titles, and English and Arabic names.
 * A thing named only to say that the person lacks it ("Kotlin would be new to me") does not count.
 * The names live in data/same-terms.json and in bilingual-concepts.js.
 *
 * @module lib/honest-cv/same-terms
 */

const DATA = require('./data/same-terms.json');
const { BILINGUAL_CONCEPTS } = require('./bilingual-concepts');

const TOKEN_RE = /\.net(?![\p{L}])|[\p{L}\p{N}]+(?:\.[\p{L}]{2,4}(?![\p{L}]))?[+#]*/giu;
const isArabic = s => /[\u0600-\u06FF]/.test(s);

/** One word without case, plural s, accents of spelling, or the small words Arabic writes onto it. */
function foldWord(raw) {
  let w = raw.normalize('NFKC').toLowerCase();
  if (!isArabic(w)) return (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w).replace(/\./g, '');
  w = w.replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه');
  w = w.replace(/(?<=.{3})ت(?:ها|هم|هما)$/, 'ه').replace(/(?<=.{4})(?:ها|هم|هما)$/, '');
  for (let before = ''; before !== w;) { before = w; w = w.replace(/^ال(?=.{3})/, '').replace(/^لل(?=.{3})/, '').replace(/^[وفبلك](?=.{4})/, ''); }
  return w;
}

function wordsOf(text) {
  const s = String(text || '').replace(/[\u064B-\u065F\u0640\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  return { s, list: [...s.matchAll(TOKEN_RE)].map(m => ({ key: foldWord(m[0]), raw: m[0], at: m.index, end: m.index + m[0].length })) };
}
/** Words joined without spaces, so "Argo CD", "Argo-CD" and "ArgoCD" are one key. */
const keyOf = text => wordsOf(text).list.map(w => w.key).join('');

// "Go live", "go to market" and "Go further" are not the language.
const GO_ON_RE = /^[\s-]*(?:live|to|ahead|global|digital|beyond|further|green|out|above|the|on|back|for|with|and get)(?!\p{L})/iu;
/** An ordinary word names a product only with its capital. */
const isProduct = (s, key, m) => !CASED.has(key) || (/^\p{Lu}/u.test(s.slice(m.at)) && !(key === 'go' && GO_ON_RE.test(s.slice(m.end, m.end + 12))));

// ---------------------------------------------------------------------------
// The index: key of a name -> what it means
// ---------------------------------------------------------------------------

const MEANS = new Map();
const KINDS = new Map(); // meaning -> the categories it belongs to
const PAPERS = new Set(); // languages, degrees, licences and certificates
const CASED = new Set(DATA.cased.map(keyOf));
let LONGEST = 1;
let next = 0;

function name(form, id) {
  const key = keyOf(form);
  if (!key) return;
  if (!MEANS.has(key)) MEANS.set(key, new Set());
  MEANS.get(key).add(id);
  LONGEST = Math.max(LONGEST, wordsOf(form).list.length);
}
const FIRST = new Map();
const FORMS = new Map();
function row(forms) {
  const id = ++next;
  FORMS.set(id, forms);
  if (!FIRST.has(keyOf(forms[0]))) FIRST.set(keyOf(forms[0]), id);
  forms.forEach(f => name(f, id));
  return id;
}

for (const forms of DATA.same) row(forms);
for (const forms of DATA.papers) PAPERS.add(row(forms));
for (const [own, others] of Object.entries(DATA.languages)) PAPERS.add(row([own, ...others]));
for (const c of BILINGUAL_CONCEPTS) row([...c.en, ...c.ar]);
for (const forms of DATA.titles) row(forms);
for (const [names, members] of DATA.kinds) {
  const kind = row(names);
  if (/degree|qualification|multilingual/.test(names[0])) PAPERS.add(kind);
  const kinds = [kind, ...names.map(n => FIRST.get(keyOf(n))).filter(Boolean)];
  for (const m of members) {
    // A member that heads a row brings its other names along ("K8s" is a container tool too).
    const id = FIRST.get(keyOf(m)) || row([m]);
    if (!KINDS.has(id)) KINDS.set(id, new Set());
    kinds.forEach(k => KINDS.get(id).add(k));
  }
}

// ---------------------------------------------------------------------------
// Said, or said to be missing
// ---------------------------------------------------------------------------

const LACK_BEFORE_RE = /(?:\b(?:never|not(?: yet)?|haven't|hasn't|didn't|don't|doesn't) (?:\p{L}+ ){0,2}?(?:used|use|worked|work|touched|tried|learned|learnt|know|held|hold|had|have)\b|\b(?:no|without|lack\p{L}*|little) (?:\p{L}+[ -]){0,3}?(?:experience|knowledge|exposure|background|training)\b|\bnot (?:yet )?(?:an?|familiar|certified|qualified|licen[cs]ed)\b|\b(?:want|like|hope|plan|keen|eager|ready|willing)s? to (?:learn|try|study)\b|\b(?:new to|yet to)\b|(?:^|[\s،])(?:لم|ليس|ليست|لا|بدون|دون) (?:\p{L}+ ){0,2}?(?:استخدم|أستخدم|أعمل|اعمل|أعرف|اعرف|لدي|لدى|أملك|خبرة|يسبق)|أرغب في تعلم|أود تعلم)[^.;:!?؟]{0,60}$/iu;
const NO_RE = /(?<!\p{L})(?:no|without|not an?|لا (?:توجد|يوجد|أملك)|بدون)\s+(?:\p{L}+\s)?$/iu;
const NO_END_RE = /^\s*(?:$|[.,;:)،؛]|(?:yet|so far|and|or|membership|certificate|certification|licen[cs]e|experience|عضوية)(?!\p{L}))/iu;
const LACK_AFTER_RE = /^[^.;!?؟]{0,60}?(?:\b(?:(?:would be|is|are|was|were) (?:all )?new (?:to|for) (?:me|him|her|them)|(?:never|not) (?:yet )?(?:used|touched|tried|held|done)|(?:is|are) (?:the one|something|what) i (?:want|would like|hope) to learn|i (?:want|would like|'d like) to learn)\b|(?:^|\s)(?:جديدة? علي|لم أستخدم))/iu;
const isLacking = (s, m) => {
  const before = LACK_BEFORE_RE.exec(s.slice(Math.max(0, m.at - 140), m.at));
  // "No SOCPA membership", "no SAP yet", "SOCPA: no"; but "no payroll errors" is no lack of payroll.
  const after = s.slice(m.end, m.end + 40);
  if ((NO_RE.test(s.slice(Math.max(0, m.at - 40), m.at)) && NO_END_RE.test(after)) || /^\s*[:=–-]?\s*(?:no|none|لا)\s*(?:$|[.,;\n])/iu.test(after)) return true;
  // "Never used SAP, only Odoo" says that Odoo is there.
  return Boolean(before && !/(?<!\p{L})(?:but|only|except|instead|just|لكن|سوى|فقط)(?!\p{L})/iu.test(before[0])) || LACK_AFTER_RE.test(s.slice(m.end, m.end + 140));
};

// Said with words in between, so that no list can hold it.
const PATTERNS = [
  ['people management', /(?<!\p{L})(?:led|leads?|leading|manag(?:ed|es|ing)|supervis(?:ed|es|ing)|قيادة|إدارة|الإشراف على)\s(?:a team of\s|فريق من\s)?(?:\d{1,4}|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|ثلاثة|أربعة|خمسة|ستة|سبعة|ثمانية|تسعة|عشرة)\s\p{L}{4,20}/giu],
  ['check-in', /(?<!\p{L})check(?:s|ed|ing)?\s(?:\p{L}{1,15}\s|\d{1,4}\s){1,3}in(?!\p{L})/giu],
  ['check-out', /(?<!\p{L})check(?:s|ed|ing)?\s(?:\p{L}{1,15}\s|\d{1,4}\s){1,3}(?:in and )?out(?!\p{L})/giu]
].map(([term, re]) => [keyOf(term), re]);

/** Every known thing a text names: [{ word, at, end, ids, lacking }], longest name first at each place. */
function findTerms(text) {
  const { s, list } = wordsOf(text);
  const out = [];
  for (let i = 0; i < list.length;) {
    let hit = null;
    for (let n = Math.min(LONGEST, list.length - i); n >= 1 && !hit; n--) {
      const part = list.slice(i, i + n);
      const key = part.map(w => w.key).join('');
      const ids = MEANS.get(key);
      // A name never runs across a full stop, a comma or a bracket.
      if (!ids || (n > 1 && /[.,;:()،؛\n|]/.test(s.slice(part[0].end, part[n - 1].at).replace(/\b[A-Za-z]\./g, '')))) continue;
      if (list.length > 2 && !isProduct(s, key, { at: part[0].at, end: part[n - 1].end })) continue;
      hit = { word: s.slice(part[0].at, part[n - 1].end).replace(/^و/, w => (part[0].key[0] === 'و' ? w : '')), at: part[0].at, end: part[n - 1].end, ids, words: n };
    }
    if (hit) { hit.lacking = isLacking(s, hit); out.push(hit); }
    i += hit ? hit.words : 1;
  }
  // "Leads three accountants" is leading people, whoever they are.
  for (const [key, re] of PATTERNS) for (const m of s.matchAll(re)) out.push({ word: m[0], at: m.index, end: m.index + m[0].length, ids: MEANS.get(key), words: 1, lacking: isLacking(s, { at: m.index, end: m.index + m[0].length }) });
  return out;
}

/** A text that can be asked what it shows. */
function readTerms(text) {
  const { s, list } = wordsOf(text);
  const found = findTerms(text).filter(t => !t.lacking);
  const spans = new Map(); // joined words -> their places, for names no list knows
  for (let n = 1; n <= 4; n++) for (let i = 0; i + n <= list.length; i++) {
    const key = list.slice(i, i + n).map(w => w.key).join('');
    if (!spans.has(key)) spans.set(key, []);
    spans.get(key).push({ at: list[i].at, end: list[i + n - 1].end });
  }
  /** @returns {null|{word: string, exact: boolean}} the words that show the term, or null */
  const shows = term => {
    const key = keyOf(term);
    if (!key) return null;
    const ids = MEANS.get(key);
    const own = (spans.get(key) || []).find(m => !isLacking(s, m) && (list.length < 3 || isProduct(s, key, m)));
    if (own) return { word: s.slice(own.at, own.end), exact: true };
    if (!ids) return null;
    const other = found.find(t => [...t.ids].some(id => ids.has(id))) || found.find(t => [...t.ids].some(id => [...(KINDS.get(id) || [])].some(k => ids.has(k))));
    return other ? { word: other.word, exact: false } : null;
  };
  return { shows, found };
}

/** Does the text name this thing only to say that the person lacks it? */
function saysLacking(text, term) {
  const { s, list } = wordsOf(text);
  const key = keyOf(term);
  const places = [];
  for (let n = 1; n <= 4; n++) for (let i = 0; i + n <= list.length; i++) if (list.slice(i, i + n).map(w => w.key).join('') === key) places.push({ at: list[i].at, end: list[i + n - 1].end });
  return places.length > 0 && places.every(m => isLacking(s, m));
}

// How well somebody speaks a language, 1 to 6. A text without any such word has no level: 0.
const LEVELS = [
  [6, /\b(?:native|mother[- ]tongue|first language|muttersprach\w*|langue maternelle|nativo|madrelingua|moedertaal)\b|اللغة الأم|لغة أم|اللغة الام/iu],
  [5, /\b(?:fluen\w+|excellent|c[12]|advanced|perfect|full professional|bilingual|(?<!not )very good|sehr gute?[nrs]?|fließend|verhandlungssicher|courant|fluido|fluente|vloeiend)\b|بطلاقة|طلاقة|ممتاز|إجادة تامة|جيد جد[اً]/iu],
  [3, /\b(?:b1|intermediate|conversational|fair|limited working|working (?:level|knowledge)|average|okay|not (?:so |very |yet )?(?:good|fluent))\b|متوسط|مقبول/iu],
  [2, /\b(?:a2|basic|beginner|elementary|little|weak|poor|grundkenntnisse)\b|مبتدئ|أساسي|ضعيف/iu], [1, /\ba1\b/iu],
  [4, /\b(?:b2|professional|business|proficien\w+|good|strong|solid|gute?[nrs]?|bon(?:ne)?)\b|جيد/iu]
];
const languageLevel = text => { const hit = LEVELS.find(([, re]) => re.test(String(text || ''))); return hit ? { level: hit[0], word: String(text).match(hit[1])[0].toLowerCase() } : { level: 0, word: '' }; };
const LANGUAGE_IDS = new Map(Object.keys(DATA.languages).map(n => [FIRST.get(keyOf(n)), n]));
/** The languages a text names, each with the level that stands beside it: [{ name, level, word }] */
function languagesIn(text) {
  const s = String(text || '');
  const hits = findTerms(s).filter(t => !t.lacking).map(t => ({ ...t, name: [...t.ids].map(id => LANGUAGE_IDS.get(id)).find(Boolean) })).filter(t => t.name);
  let shared = null;
  return hits.map((t, i) => {
    const next = i + 1 < hits.length ? hits[i + 1].at : t.end + 60;
    const after = s.slice(t.end, next).split(/[;,\n،؛)]/)[0];
    const before = s.slice(i ? hits[i - 1].end : Math.max(0, t.at - 90), t.at).split(i ? /[;,)\n،؛]/ : /[;\n؛]|\.\s/).pop();
    // "English: good", "English (C1)", "English is fluent" say it after the name, "fluent in Arabic and good English" before it.
    const isAfter = /^\s*(?:[:(–—-]|(?:is|language|proficiency|skills|at|level)(?!\p{L}))/iu.test(after) || isArabic(after);
    const order = isAfter ? [after, before] : [before, (after.match(/^\s*\S+/) || [''])[0]];
    // "Fluent in English and Arabic" says it once for both.
    const isJoined = i > 0 && /^\s*(?:,|and|&|und|et|y|و)\s*$/iu.test(s.slice(hits[i - 1].end, t.at)) && !isAfter;
    const own = order.map(languageLevel).find(l => l.level) || (isJoined ? shared : null);
    shared = isAfter ? null : own;
    return { name: t.name, ...(own || { level: 0, word: '' }) };
  });
}

const meaningOf = term => MEANS.get(keyOf(term)) || null;
const isPaper = term => [...(meaningOf(term) || [])].some(id => PAPERS.has(id));
/** Has this thing a name in Arabic letters and one in Latin letters here? Then texts in both languages can be compared. */
const IN_ARABIC = new Set();
for (const [key, ids] of MEANS) if (isArabic(key)) ids.forEach(id => IN_ARABIC.add(id));
const isInBothLanguages = term => [...(meaningOf(term) || [])].some(id => IN_ARABIC.has(id));

/** What the known things in a text are called in the other script: an Arabic record then answers an English advert. */
function otherNames(text) {
  const out = new Set();
  for (const t of findTerms(text)) if (!t.lacking) for (const id of t.ids) for (const form of FORMS.get(id) || []) if (isArabic(form) !== isArabic(t.word)) out.add(form);
  return [...out];
}

module.exports = { otherNames, findTerms, readTerms, saysLacking, languagesIn, languageLevel, keyOf, meaningOf, isPaper, isInBothLanguages, isArabic };
