'use strict';

/**
 * JobHunt Crew — Job Judge
 *
 * Reads every line of a posting, its title and its location line, compares them with what the
 * user told us, and returns the shared judge result:
 *   { score, verdict: 'apply'|'maybe'|'skip', blockers: [{type, quote, why}], fits, gaps, confidence, needsReading }
 *
 * It helps the assistant and never overrules it (skills/judge-job/SKILL.md). `quote` is always the
 * posting's own words. Something it cannot settle is a "Check:" line in `gaps`, never a guess.
 * With a blocker it never says apply, and with no description it never says apply.
 *
 * @module lib/discovery/job-judge
 */

const { loadGlobalBoards } = require('./portal-discovery');
const { resolvePlace, distanceKm } = require('./places');
const { readTerms, otherNames } = require('../honest-cv/same-terms');
const { englishTitle } = require('./titles');

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole-word pattern that also works for Arabic and accented letters, where \b does not. */
const words = (src, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{N}])(?:${src})(?![\\p{L}\\p{N}])`, flags);
const lower = v => String(v === null || v === undefined ? '' : v).toLowerCase().trim();
const list = v => (Array.isArray(v) ? v : v ? [v] : []);
const uniq = a => [...new Set(a)];

const SOFT_RE = /\b(?:prefer\w*|(?:do not|don't) need to|nice[- ]to[- ]have|good to have|bonus|(?<!c )plus(?! plus)|asset|advantage\w*|beneficial|desir(?:able|ed)|optional|ideally|valu(?:ed|able)|welcomed?|encouraged|helpful|priority|not (?:required|mandatory|essential|necessary|a must)|no [\p{L} ]{0,30} (?:required|needed|necessary))\b|von vorteil|wünschenswert|idealerweise|gern gesehen|يفضل|يُفضل|ميزة|أفضلية|الأولوية|valorable|se valorar|souhaité|un atout|apprécié|valoriza|é um plus|een pré/iu;
const MUST_RE = /\b(?:must|requir(?:e|es|ed|ement)|mandatory|essential|need(?:s|ed)?|necessary|minimum|at least|only|non[- ]?negotiable|imperative|have to|has to|strictly|restricted|reserved)\b|zwingend|erforderlich|voraussetzung|mindestens|nur für|يجب|يشترط|ضروري|مطلوب|المطلوبة|إلزامي|لا تقل|لا يقل|فقط|obligatoire|exigé|imprescindible|obligatorio|necesario|vereist/iu;
// "As needed", "if required" and "you don't need to" ask for nothing.
const HEDGE_RE = /\b(?:as|if|when|where|whenever)(?: and when)? (?:needed|required|necessary)\b|\b(?:do not|don't|doesn't|does not|no) need\b/giu;
const insists = text => MUST_RE.test(String(text).replace(HEDGE_RE, ''));
const NOISE_RE = /equal[- ]opportunit|regardless of|without regard|(?:not|nor|never) (?:unlawfully )?discriminat|all qualified applicants|we (?:warmly )?welcome (?:applic|the unique|candidates)|protected (?:status|characteristic|veteran)|unabhängig von|ungeachtet|sin distinción|sans distinction|e-verify|ethnicity|sexual orientation|بغض النظر/iu;

const HEADINGS = [
  ['preferred', /preferred|nice[- ]to[- ]have|bonus|desirable|desired|optional|advantageous|would be (?:great|a plus|considered an? (?:plus|advantage|bonus))|pluses|يفضل|مزايا إضافية|wünschenswert|deseable|souhait/iu],
  ['required', /requirement|required|qualification|must[- ]have|essential|minimum|what (?:you(?:'|’)?(?:ll| will)?|we) (?:bring|need|have|are looking|expect|look)|what we(?:'|’)?re looking|who (?:you are|are we looking)|you(?:'|’)?ll (?:bring|need|be$|be (?:a )?(?:great|good|perfect|ideal))|you (?:have|bring|are)\b|about you|your (?:profile|skills|experience|background)|skills|experience|education|certificat|licen[cs]e|candidate|المؤهلات|المتطلبات|متطلبات|الشروط|شروط|المهارات|الخبر|qualifikation|anforderung|profil|bringst du|bringen sie|voraussetzung|requisitos|perfil|qualificaç|profiel|wie ben jij|wat (?:vragen|breng)/iu],
  ['other', /responsibilit|duties|what you(?:'|’)?ll (?:do|own|get)|what you will|role|benefit|we offer|offer|about (?:us|the|our)|why (?:you should )?(?:join|us|work|this)|additional information|perks|compensation|salary|how (?:to|we)|job description|المسؤوليات|المهام|المزايا|نبذة|معلومات|كيفية|وصف|aufgaben|wir bieten|über uns|warum|zusätzliche|stellenbeschreibung|funciones|ofrecemos|descripci|información adicional|missions|avantages/iu]
];

/** Splits a posting into lines and says for each whether it is a requirement, a wish, or neither. */
function readLines(text) {
  const out = [];
  let section = 'none';
  // "Registered pharmacist –" with "Essential" on the next line is one statement.
  const joined = String(text || '').replace(/[‘’]/g, "'").replace(/([–—-])[ \t]*\r?\n\s*(essential|required|mandatory|preferred|desirable)[ \t]*(?=\r?\n|$)/giu, '$1 $2');
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    const bullet = /^(?:[-*•▪●·◦‣–]|\d+[.)])\s*/.test(line);
    const body = line.replace(/^(?:[-*•▪●·◦‣–]\s*|\d+[.)]\s+)/, '').trim();
    const bare = body.replace(/^#+\s*/, '').replace(/[*_]+/g, '').trim();
    // A Markdown or "Tools:" sub-heading asks for nothing and keeps the section it sits in.
    const subheading = /^#{1,6}\s/.test(body) || (/:$/.test(bare) && !MUST_RE.test(bare));
    const headingShape = bare.length < 70 && !/[.;,!]$/.test(bare) && !/:\s*\S/.test(bare) && !/\d/.test(bare);
    if (headingShape && (!bullet || /:$/.test(bare))) {
      const hit = HEADINGS.find(([, re]) => re.test(bare));
      const wordy = bare.split(' ').length > 7 && !/[:?]$/.test(bare);
      if (hit && !wordy && !(MUST_RE.test(bare) && /\b(?:must be|only)\b/i.test(bare))) {
        section = hit[0];
        out.push({ text: bare, section, heading: true });
        continue;
      }
    }
    if (subheading) { out.push({ text: bare, section, heading: true }); continue; }
    // A long paragraph holds several statements; each is read on its own.
    const parts = body.length > 160 || SOFT_RE.test(body) ? body.split(/(?<=[.!?؟;])\s+(?=[\p{Lu}\p{Script=Arabic}•-])/u) : [body];
    for (const part of parts) {
      const soft = SOFT_RE.test(part);
      const strong = insists(part);
      out.push({
        text: part,
        section,
        heading: false,
        bullet,
        soft: soft || (section === 'preferred' && !strong),
        hard: !soft && (strong || section === 'required'),
        must: !soft && strong,
        noise: NOISE_RE.test(part)
      });
    }
  }
  return out;
}

/** Splits a line at commas so "Spanish a must, Catalan is a plus" is read as two statements. */
function clauses(line) {
  const parts = line.text.split(/[,;]|\.\s|،|؛/).map(s => s.trim()).filter(Boolean);
  return parts.map(text => ({ text, soft: line.section === 'preferred' ? line.soft : SOFT_RE.test(text) || /\be\.g\b|\betc\b/i.test(text) || (line.soft && parts.length === 1) }));
}

const quoteOf = text => String(text).trim().slice(0, 240);

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

const EU = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' ');
const EEA = [...EU, 'NO', 'IS', 'LI'];
const GCC = ['SA', 'AE', 'QA', 'KW', 'BH', 'OM'];
const EUROPE = [...EEA, 'GB', 'CH', 'UA', 'RS', 'AL', 'BA', 'MK', 'ME', 'MD', 'TR'];
const MENA = [...GCC, 'EG', 'JO', 'LB', 'IQ', 'YE', 'SY', 'PS', 'MA', 'DZ', 'TN', 'LY', 'SD'];
const LATAM = 'MX BR AR CL CO PE UY PY BO EC VE CR PA GT HN NI SV DO CU PR'.split(' ');
const REGIONS = [
  [words('eu|e\\.u\\.|european union|eea|الاتحاد الأوروبي'), EEA],
  [words('europe|europa'), EUROPE],
  [words('dach'), ['DE', 'AT', 'CH']],
  [words('emea'), [...EUROPE, ...MENA, 'ZA', 'NG', 'KE', 'GH']],
  [words('gcc|gulf|الخليج|دول الخليج'), GCC],
  [words('mena|middle east|الشرق الأوسط'), MENA],
  [words('north america'), ['US', 'CA', 'MX']],
  [words('latam|latin america|south america'), LATAM],
  [words('americas'), ['US', 'CA', ...LATAM]],
  [words('apac|asia pacific|asia'), 'IN CN JP KR SG MY TH VN ID PH AU NZ PK BD LK HK TW'.split(' ')],
  [words('africa'), 'EG MA DZ TN LY SD ZA NG KE GH ET TZ UG RW ZM ZW SN CI CM'.split(' ')]
];
const ANYWHERE_RE = words('worldwide|anywhere|global|globally|any location|من أي مكان|weltweit');
const US_STATE_RE = /,\s*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)\b/;
const CA_PROVINCE_RE = /,\s*(?:ON|BC|AB|QC|NS|MB|SK|NB|NL|PE)\b|(?<!\p{L})(?:ontario|british columbia|alberta|qu[eé]bec|nova scotia|manitoba|saskatchewan)(?!\p{L})/iu;
// shortcut: big cities only, used when a location line names no country. Add a city when one is missed.
const CITY_EXTRA = {
  SA: 'riyadh|jeddah|jiddah|dammam|khobar|al khobar|dhahran|jubail|makkah|mecca|madinah|medina|tabuk|yanbu|neom|الرياض|جدة|الدمام|الخبر|مكة|المدينة المنورة|الظهران|نجران|السعودية|ksa',
  AE: 'dubai|abu dhabi|sharjah|ajman|al ain|uae|u.a.e|دبي|أبوظبي|أبو ظبي|الشارقة|الإمارات',
  QA: 'doha|lusail|الدوحة', KW: 'kuwait city|الكويت', BH: 'manama|المنامة', OM: 'muscat|مسقط', EG: 'cairo|giza|alexandria|القاهرة|الجيزة|الإسكندرية',
  JO: 'amman|عمّان', GB: 'uk|u.k|england|scotland|wales|northern ireland|london|great britain', US: 'usa|u.s|u.s.a|new york|san francisco|chicago|boston|seattle|austin|los angeles',
  DE: 'munich|münchen|köln|düsseldorf|leipzig|essen|nürnberg|deutschland', AT: 'vienna|wien|österreich', CH: 'zürich|zurich|geneva|basel|schweiz|suisse', ES: 'españa', NL: 'holland|nederland',
  PT: 'lisbon|lisboa|porto', IT: 'rome|milan|roma|milano', TR: 'istanbul', IN: 'bangalore|bengaluru|mumbai|delhi|hyderabad|pune|chennai', KE: 'nairobi', NG: 'lagos', PK: 'karachi|lahore', PL: 'warsaw|krakow'
};

let gazetteer = null;
/** Country names in five languages come from the runtime itself, so no country list is kept here. */
function getGazetteer() {
  if (gazetteer) return gazetteer;
  const codeOf = new Map();
  const add = (code, name) => { if (name && name.length > 3) codeOf.set(name.toLowerCase(), code); };
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  const names = ['en', 'ar', 'de', 'fr', 'es'].map(l => new Intl.DisplayNames([l], { type: 'region', fallback: 'none' }));
  for (const pair of letters.flatMap(a => letters.map(b => a + b))) {
    const code = new Intl.Locale(`und-${pair}`).region;
    if (!code || /^(?:EU|EZ|UN|ZZ|XA|XB|QO)$/.test(code)) continue;
    for (const n of names) add(code, n.of(code));
  }
  const boards = (loadGlobalBoards() || {}).countries || {};
  for (const [code, c] of Object.entries(boards)) [c.name, c.nameAr, ...(c.cities || []), ...(c.citiesAr || [])].forEach(n => add(code, n));
  for (const [code, src] of Object.entries(CITY_EXTRA)) src.split('|').forEach(n => codeOf.set(n, code));
  // Longest first, so "South Sudan" is not read as "Sudan".
  const re = words([...codeOf.keys()].sort((a, b) => b.length - a.length).map(esc).join('|'), 'giu');
  gazetteer = { codeOf, re };
  return gazetteer;
}

/** Countries named in a short text: { codes: Set, any: boolean }. */
function placesIn(text) {
  const s = String(text || '').replace(/ـ/g, '');
  const codes = new Set();
  if (!s.trim()) return { codes, any: false };
  const { codeOf, re: placeRe } = getGazetteer();
  for (const m of s.matchAll(placeRe)) codes.add(codeOf.get(m[0].toLowerCase()));
  if (/(?<![\p{L}.])US(?![\p{L}])/u.test(s)) codes.add('US');
  // Georgia the state, Jersey in "New Jersey", Mexico in "New Mexico".
  if (codes.has('US')) for (const [code, re] of [['GE', /georgia/i], ['JE', /new jersey/i], ['MX', /new mexico/i]]) if (re.test(s)) codes.delete(code);
  for (const [re, members] of REGIONS) if (re.test(s)) members.forEach(c => codes.add(c));
  if (codes.size === 0) {
    if (CA_PROVINCE_RE.test(s)) codes.add('CA');
    else if (US_STATE_RE.test(s)) codes.add('US');
    else if (/^[A-Z]{2}$/.test(s.trim()) || /,\s*[A-Z]{2}$/.test(s.trim())) {
      try { codes.add(new Intl.Locale(`und-${s.trim().slice(-2)}`).region); } catch (_) { /* not a region code */ }
    }
  }
  return { codes, any: ANYWHERE_RE.test(s) };
}

const countryName = code => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code); } catch (_) { return code; } };

// People words for nationality lines: English stem, then Arabic stem.
const PEOPLE = {
  SA: ['saudis?|ksa', 'سعودي'], AE: ['emiratis?|uae', 'إماراتي|اماراتي'], QA: ['qataris?', 'قطري'], KW: ['kuwaitis?', 'كويتي'], BH: ['bahrainis?', 'بحريني'], OM: ['omanis?', 'عماني|عُماني'],
  EG: ['egyptians?', 'مصري'], JO: ['jordanians?', 'أردني|اردني'], YE: ['yemenis?', 'يمني'], SY: ['syrians?', 'سوري'], LB: ['lebanese', 'لبناني'], PS: ['palestinians?', 'فلسطيني'], IQ: ['iraqis?', 'عراقي'], SD: ['sudanese', 'سوداني'],
  MA: ['moroccans?', 'مغربي'], TN: ['tunisians?', 'تونسي'], DZ: ['algerians?', 'جزائري'], IN: ['indians?', 'هندي'], PK: ['pakistanis?', 'باكستاني'], BD: ['bangladeshis?', 'بنغالي'], PH: ['filipin[oa]s?|philippine', 'فلبيني'], LK: ['sri lankans?'], NP: ['nepal(?:i|ese)'],
  US: ['u\\.?s\\.?|american|united states'], GB: ['u\\.?k\\.?|british'], CA: ['canadians?'], AU: ['australians?'], NZ: ['new zealand(?:ers?)?'], IE: ['irish'], DE: ['german|deutsche'], FR: ['french'], ES: ['spanish'], IT: ['italian'], NL: ['dutch'], PT: ['portuguese'], PL: ['polish'],
  CH: ['swiss'], SG: ['singapore(?:ans?)?'], ZA: ['south africans?'], KE: ['kenyans?'], NG: ['nigerians?'], GH: ['ghanaians?'], TR: ['turkish'], MY: ['malaysians?'], ID: ['indonesians?'], CN: ['chinese'], JP: ['japanese'], KR: ['korean'], BR: ['brazilians?'], MX: ['mexicans?'], RU: ['russians?'], UA: ['ukrainians?'],
  CZ: ['czech'], SK: ['slovak'], RO: ['romanians?'], HU: ['hungarians?'], BG: ['bulgarians?'], GR: ['greek'], HR: ['croatians?'], RS: ['serbians?'], AT: ['austrians?'], BE: ['belgians?'], SE: ['swedish'], NO: ['norwegians?'], DK: ['danish'], FI: ['finnish'],
  ET: ['ethiopians?', 'إثيوبي'], UG: ['ugandans?'], TZ: ['tanzanians?'], ZW: ['zimbabweans?'], CM: ['cameroonians?'], SN: ['senegalese'], IR: ['iranians?', 'إيراني'], AF: ['afghans?', 'أفغاني'], VN: ['vietnamese'], TH: ['thai'], AR: ['argentin(?:e|ian)s?'], CO: ['colombians?'], CL: ['chileans?'], PE: ['peruvians?'], VE: ['venezuelans?']
};
const PEOPLE_RE = Object.fromEntries(Object.entries(PEOPLE).map(([code, [en, ar]]) => [code, {
  en,
  re: words(ar ? `${en}|(?:و|لل|ال|وال)?(?:${ar})(?:ة|ين|ون|ات|يين|يات)?` : en),
  ar: ar ? new RegExp(`(?<!\\p{L})(?:و|لل|ال|وال)?(?:${ar})(?:ة|ين|ون|ات|يين|يات)?(?!\\p{L})`, 'u') : null
}]));

function nationalityCode(text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  // The first people named counts, not the first in the table.
  const hit = Object.entries(PEOPLE_RE).map(([code, p]) => [code, p.re.exec(s)]).filter(([, m]) => m).sort((a, b) => a[1].index - b[1].index)[0];
  return hit ? hit[0] : [...placesIn(s).codes][0] || null;
}

// ---------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------

const LANGUAGES = {
  English: 'english|englisch\\p{L}*|anglais|inglés|ingles|inglês|engels|(?:ال|بال)?(?:إ|ا)نجليزي(?:ة)?', Arabic: 'arabic|arabisch\\p{L}*|arabe|árabe|(?:ال|بال)?عربي(?:ة)?',
  German: 'german|deutsch(?:kenntnisse|e|er|en|em)?|allemand|alemán|alemão|duits|(?:ال|بال)?ألماني(?:ة)?', French: 'french|französisch\\p{L}*|français|francés|francês|frans|(?:ال|بال)?فرنسي(?:ة)?',
  Spanish: 'spanish|spanisch\\p{L}*|espagnol|español|castellano|espanhol|spaans', Italian: 'italian|italienisch\\p{L}*|italien|italiano|italiaans', Portuguese: 'portuguese|portugiesisch\\p{L}*|português|portugués|portugais',
  Dutch: 'dutch|niederländisch\\p{L}*|néerlandais|holandés|nederlandse?|flemish', Catalan: 'catalan|catalán|català', Polish: 'polish|polnisch\\p{L}*', Turkish: 'turkish|türkisch\\p{L}*|التركية', Russian: 'russian|russisch\\p{L}*', Ukrainian: 'ukrainian',
  Hindi: 'hindi|الهندية', Urdu: 'urdu|الأردية', Bengali: 'bengali|bangla', Tamil: 'tamil', Mandarin: 'mandarin|chinese|cantonese', Japanese: 'japanese|japanisch\\p{L}*', Korean: 'korean', Swedish: 'swedish|svenska', Norwegian: 'norwegian|norsk', Danish: 'danish|dansk',
  Finnish: 'finnish', Czech: 'czech', Greek: 'greek', Hebrew: 'hebrew', Tagalog: 'tagalog|filipino', Swahili: 'swahili|kiswahili', Malay: 'malay|bahasa', Romanian: 'romanian', Hungarian: 'hungarian', Vietnamese: 'vietnamese', Thai: 'thai'
};
const LANGUAGE_RE = Object.fromEntries(Object.entries(LANGUAGES).map(([n, src]) => [n, words(src)]));
const LANGUAGE_CONTEXT_RE = /ausdrucksweise|wort (?:und|&) schrift|fluen|native|proficien|speak|spoken|written|verbal|language|bilingual|mother tongue|command of|\b[abc][12]\b|(?:business|professional|working|conversational|basic|good|excellent|strong)(?: level| knowledge)?(?: of| in)? \p{Lu}|knowledge of|kenntnis|fließend|verhandlungssicher|mutterspra|sprach|sprich|niveau|إجادة|اجادة|يجيد|تجيد|لغة|اللغة|بطلاقة|تحدث|التحدث|idioma|hablad|parl|courant|maîtris|nivel|fluente|beheers|vloeiend|a must|required|mandatory|erforderlich|مطلوب/iu;
const LEVELS = [[6, /native|mother tongue|mutterspra|c2|(?:اللغة|لغتي|لغته|لغتها) (?:ال)?أم|لغة أم/iu], [5, /very good|sehr gut|très b(?:on|ien)|muy bueno|جيدة? جد[اًا]|ممتاز|fluen|c1|verhandlungssicher|fließend|excellent|advanced|بطلاقة|courant|vloeiend|perfect|full professional/iu], [2, /a2|basic|beginner|grundkenntnis|elementary/iu], [1, /a1/iu], [3, /b1|intermediate|conversational|working knowledge|limited/iu], [4, /b2|professional|business|proficien|good|strong|gut|جيد/iu]];
const levelOf = text => { const s = String(text || ''); const hit = LEVELS.find(([, re]) => re.test(s)); return hit ? hit[0] : 4; };

const COMMON_WORDS = {
  English: 'the and of to you with for our we are will your', German: 'und der die das mit für wir du sie ein eine zu oder bei', French: 'et les des vous nous une pour dans avec votre est le la', Spanish: 'y los las para con una del que en el nuestro tu se',
  Dutch: 'en het een van je wij met voor bij onze jij zijn de', Portuguese: 'e os as para com uma do da que em nossa você ou', Italian: 'e di il per con una che nel della sei nostro gli', Polish: 'i w z na do oraz się dla jest'
};
/** The language a whole posting is written in, or null when it is English, mixed or too short to tell. */
function postingLanguage(text) {
  const tokens = lower(text).split(/[^\p{L}]+/u).filter(Boolean);
  if (tokens.length < 40) return null;
  const count = Object.fromEntries(Object.entries(COMMON_WORDS).map(([l, w]) => { const set = new Set(w.split(' ')); return [l, tokens.filter(t => set.has(t)).length]; }));
  count.Arabic = tokens.filter(t => /\p{Script=Arabic}/u.test(t)).length / 3;
  const [best, second] = Object.entries(count).filter(([l]) => l !== 'English').sort((a, b) => b[1] - a[1]);
  if (best[1] < tokens.length * 0.08 || best[1] < count.English * 2 || best[1] <= second[1] * 1.1) return null;
  return best[0];
}

// ---------------------------------------------------------------------------
// Kinds of work, for any field. No match means no label.
// ---------------------------------------------------------------------------

const KINDS = [
  ['nursing', 'nurs\\p{L}*|midwi\\p{L}*|infirmi\\p{L}*|enfermer\\p{L}*|pflegefach\\p{L}*|\\p{L}*krankenpfleg\\p{L}*|(?:ال)?(?:ممرض|تمريض)\\p{L}*'],
  ['medicine', 'physicians?|doctors?|surgeons?|dentists?|veterinar\\p{L}*|\\p{L}*arzt|\\p{L}*ärztin|médecins?|médicos?|(?:ال)?طبيب\\p{L}*|general practitioner'],
  ['pharmacy', 'pharma\\p{L}*|apothek\\p{L}*|farmac\\p{L}*|(?:ال)?صيدل\\p{L}*'],
  ['therapy_and_care', 'physio\\p{L}*|(?:occupational|speech|massage|spa|beauty) therap\\p{L}*|therapists?|care ?(?:giver|worker|assistant)s?|support worker|social worker|dental (?:assistant|hygienist)|paramedics?|radiograph\\p{L}*|psycholog\\p{L}*|counsell?ors?|sozial\\p{L}*|pflege(?:helfer|kraft|hilfs)\\p{L}*'],
  ['laboratory', 'laborator\\p{L}*|lab|labor\\p{L}*|microbiolog\\p{L}*|chemists?|biologists?|(?:ال)?مختبر\\p{L}*'],
  ['teaching', 'teach\\p{L}*|lecturers?|professors?|tutors?|instructors?|lehr(?:er|kraft|erin)\\p{L}*|erzieher\\p{L}*|profesora?|maestr[oa]|enseignant\\p{L}*|(?:ال)?(?:معلم|مدرس)\\p{L}*|principal of school'],
  ['cyber_security', 'cyber ?security|cyber|infosec|information security|security (?:engineer|analyst|architect)|soc analyst|appsec|devsecops|penetration tester'],
  ['data_and_ai', 'data (?:scien\\p{L}*|engineer\\p{L}*|analy\\p{L}*|architect\\p{L}*)|machine learning|ml|ai|artificial intelligence|genai|llm|business intelligence|bi (?:analyst|developer)|(?:ال)?بيانات'],
  ['software', 'software|developers?|programmers?|entwickler\\p{L}*|desarrollador\\p{L}*|développeu\\p{L}*|full[- ]?stack|back[- ]?end|front[- ]?end|dev ?ops|sre|site reliability|cloud (?:engineer|architect)|platform engineer|solutions? architect|enterprise architect|(?:ios|android|mobile|web) (?:developer|engineer)|(?:ال)?(?:مبرمج|مطور|برمجيات)\\p{L}*'],
  ['it_support', 'it (?:support|technician|specialist|administrator|manager|officer)|help ?desk|service desk|system(?:s)? (?:administrator|engineer)|network (?:engineer|administrator)|sysadmin|technical support|desktop support|تقنية المعلومات|الدعم الفني'],
  ['product_management', 'product (?:managers?|owners?|lead|director)|head of product'],
  ['design', '(?:graphic|ux|ui|ux/ui|product|web|visual|interior|fashion|motion|trainee|senior|junior|brand) designers?|designers?|ux|ui|illustrators?|art director|grafik\\p{L}*|(?:ال)?(?:مصمم|تصميم)\\p{L}*'],
  ['marketing', 'marketing|marketer|seo|sem|content|brand|social media|copywrit\\p{L}*|communications?|public relations|pr|campaigns?|influencer|digital media|media (?:buyer|planner|specialist)|editor|journalists?|redakteur\\p{L}*|(?:ال)?(?:تسويق|محتوى|إعلام)\\p{L}*'],
  ['sales', 'sales|account (?:executives?|managers?)|business development|sdr|bdr|vertrieb\\p{L}*|ventas|vendedor\\p{L}*|commercial (?:manager|executive)|comercial|(?:ال)?مبيعات'],
  ['customer_service', '(?:customer|client|member) (?:care|services?|support|success|experience|operations)|call cent(?:er|re)|contact cent(?:er|re)|kunden\\p{L}*|atención al cliente|خدمة العملاء|customer engagement'],
  ['hotel_reception', 'front (?:office|desk)|reception\\p{L}*|guest (?:relations?|services?|experience)|concierge|night (?:auditor|manager|receptionist)|nachtreceptionist\\p{L}*|recepcion\\p{L}*|recepção|réception\\p{L}*|rezeption\\p{L}*|empfang\\p{L}*|hotel (?:manager|operations)|duty manager|bell ?(?:boy|man|desk)|reservations?|(?:ال)?استقبال'],
  ['food_and_kitchen', 'chefs?|cooks?|kitchen|commis|sous|köch\\p{L}*|koch|waiter|waitress|waiters?|baristas?|bartender|barkeeper|stewards?|restaurants?|food (?:and|&) beverage|f&b|cociner\\p{L}*|camarer\\p{L}*|cuisin\\p{L}*|serveur|pastry|baker|(?:ال)?(?:طاهي|طباخ|نادل|شيف)'],
  ['cleaning_and_housekeeping', 'housekeep\\p{L}*|clean(?:er|ers|ing)|laundry|janitor|room attendant|reinigung\\p{L}*|limpieza|gouvernante|(?:ال)?نظافة'],
  ['finance_and_accounting', 'accountants?|accounting|accounts (?:payable|receivable|assistant|clerk|officer)|bookkeep\\p{L}*|(?<!night )audit(?:or|ors)?|finance|financial|tax|treasury|payroll|ar clerk|ap clerk|cost controller|controller|controlling|buchhalt\\p{L}*|contable|comptab\\p{L}*|(?:ال)?(?:محاسب|مالي|مدقق)\\p{L}*|credit analyst'],
  ['human_resources', 'human resources?|hr|recruit\\p{L}*|talent (?:acquisition|partner|manager)|people (?:partner|operations|ops|manager)|personal(?:referent|wesen)\\p{L}*|موارد بشرية|الموارد البشرية|توظيف'],
  ['legal', 'lawyers?|attorneys?|legal|counsel|paralegals?|jurist\\p{L}*|rechtsanw\\p{L}*|abogad\\p{L}*|avocat\\p{L}*|compliance|(?:ال)?(?:محامي|محام|قانوني)\\p{L}*'],
  ['health_and_safety', 'hse|ehs|qhse|safety|(?:ال)?سلامة'],
  ['electrical_engineering', 'electric\\p{L}*|elektr\\p{L}*|eléctric\\p{L}*|électri\\p{L}*|(?:ال)?كهربا\\p{L}*'],
  ['mechanical_engineering', 'mechanic\\p{L}*|hvac|mechatron\\p{L}*|maschinenbau\\p{L}*|mecánic\\p{L}*|mécani\\p{L}*|automotive|(?:ال)?ميكانيك\\p{L}*'],
  ['civil_and_construction', 'civil|site (?:engineer|supervisor|manager)|resident engineer|structural|roads?|highways?|bridges?|construction|quantity surveyors?|bauleiter\\p{L}*|bauingenieur\\p{L}*|(?:ال)?مدني(?:ة)?|(?:ال)?إنشائ\\p{L}*|مهندس موقع|infrastructure engineer|geotechnical'],
  ['architecture', 'architects?|landscape|urban plann\\p{L}*|architekt\\p{L}*|arquitect\\p{L}*|(?:ال)?معماري\\p{L}*'],
  ['project_management', 'projects? (?:managers?|engineers?|coordinators?|directors?|leads?|controls?)|program(?:me)? (?:managers?|directors?)|pmo|projektleit\\p{L}*|projektmanag\\p{L}*|jefe de proyecto|chef de projet|scrum master|مدير مشروع|إدارة المشاريع|planning engineer'],
  ['logistics_and_purchasing', 'logisti\\p{L}*|warehouse|supply chain|procurement|purchas\\p{L}*|buyer|inventory|store ?keeper|lager\\p{L}*|almacén|mozo|einkäufer\\p{L}*|(?:ال)?(?:مستودع|مشتريات|لوجست)\\p{L}*|import|export|shipping|demand planner'],
  ['driving_and_delivery', 'drivers?|couriers?|riders?|fahrer\\p{L}*|kraftfahrer|chauffeur|chofer|(?:ال)?سائق'],
  ['retail', 'retail|store|shop|cashiers?|verkäufer\\p{L}*|dependient\\p{L}*|merchandis\\p{L}*|(?:ال)?(?:بائع|كاشير|صندوق)'],
  ['security_guarding', 'security (?:guards?|officers?|agents?)|guards?|حارس\\p{L}*'],
  ['office_administration', 'administrat(?:or|ive|ion)|secretar\\p{L}*|office (?:manager|assistant|coordinator|clerk)|(?:executive|personal) assistant|data entry|sekret\\p{L}*|bürokauf\\p{L}*|auxiliar administrativo|(?:ال)?(?:سكرتير|إداري)\\p{L}*'],
  ['production_and_trades', 'production|manufactur\\p{L}*|machine operator|machinist|assembl\\p{L}*|welder|plumber|carpenter|painter|maintenance|mechatroniker|produktion\\p{L}*|schweißer|(?:ال)?صيانة'],
  ['consulting_and_strategy', 'strategy|management consultant|strategist|business analyst'],
  ['research', 'research\\p{L}*|scien(?:ce|tist)s?|wissenschaft\\p{L}*']
].map(([id, src]) => [id, words(src, 'giu')]);

const NEAR = new Set([
  'civil_and_construction|project_management', 'civil_and_construction|health_and_safety', 'civil_and_construction|architecture',
  'hotel_reception|customer_service', 'hotel_reception|office_administration', 'retail|sales', 'retail|customer_service', 'sales|customer_service', 'sales|marketing', 'data_and_ai|software', 'it_support|software', 'cyber_security|it_support', 'cyber_security|software',
  'product_management|project_management', 'product_management|software', 'human_resources|office_administration', 'nursing|therapy_and_care', 'mechanical_engineering|production_and_trades', 'electrical_engineering|production_and_trades', 'laboratory|research', 'data_and_ai|research',
  'office_administration|customer_service', 'finance_and_accounting|office_administration', 'logistics_and_purchasing|driving_and_delivery', 'consulting_and_strategy|project_management', 'consulting_and_strategy|data_and_ai', 'food_and_kitchen|retail', 'logistics_and_purchasing|retail'
]);
const isNear = (a, b) => NEAR.has(`${a}|${b}`) || NEAR.has(`${b}|${a}`);

// "Site Engineer, Electrical": the site title says where, the trade says what.
const WEAK_KIND_RE = /^(?:site (?:engineer|supervisor|manager)|resident engineer)$/i;

/** The kind of work a title names, or null. In "Software Sales Manager" the last word that names work decides. */
function kindOfWork(shown) {
  const title = String(shown || '').replace(/\bCX\b/g, 'Customer Experience').replace(/\bclient (services?|support|care|experience)\b/gi, 'Customer $1');
  // "Restaurant Manager, Marina" and "Remote | Front Office": the first part that names work decides.
  let weak = null;
  for (const part of String(title || '').split(/[,|(–—:]|\s-\s|\s\/\s/)) {
    let best = null;
    for (const [id, re] of KINDS) {
      for (const m of part.matchAll(re)) {
        if (WEAK_KIND_RE.test(m[0])) { weak = weak || id; continue; }
        const end = m.index + m[0].length;
        if (!best || end > best.end || (end === best.end && m[0].length > best.length)) best = { id, end, length: m[0].length };
      }
    }
    if (best) return best.id;
  }
  return weak;
}

const TITLE_NOISE = new Set('senior junior lead head chief principal staff associate assistant manager director officer specialist executive supervisor coordinator expert intern trainee vice president deputy general group team engineer consultant analyst agent representative member full time part remote hybrid temporary contract the and for with من في'.split(' '));
const titleTokens = t => lower(t).replace(/\bcx\b/g, 'customer experience').split(/[^\p{L}\p{N}+#.]+/u).filter(w => (w.length > 2 || /^(?:ai|ml|qa|hr|ui|ux|it|c#|go|r)$/.test(w)) && !TITLE_NOISE.has(w));
const stem = w => (/^[\p{Script=Latin}]{6,}$/u.test(w) ? w.slice(0, 5) : w);

/** 0 student or trainee, 1 junior, 2 regular, 3 senior or supervisor, 4 manager or lead, 5 director and above. */
function titleLevel(title) {
  const t = String(title || '');
  if (words('intern|internship|trainee|apprentice\\p{L}*|werkstudent\\p{L}*|praktik\\p{L}*|ausbildung|azubi|working student|prácticas|becari[oa]|stagiaire|stage|alternan\\p{L}*|estágio|graduate|student|متدرب|تدريب').test(t)) return 0;
  if (words('director|vp|vice president|chief (?!accountant|engineer|steward)\\p{L}+|c[etfom]o|head of|directeur\\p{L}*|geschäftsführer\\p{L}*|general manager|مدير عام').test(t)) return 5;
  if (words('manager|lead|leader|leiter\\p{L}*|principal|head|chief|jefe|jefa|responsable|مدير|رئيس').test(t) || /\bstaff (?:\w+ )?(?:engineer|scientist|developer|designer)/i.test(t)) return /\bassistant\b/i.test(t) ? 3 : 4;
  if (words('senior|sr|supervisor|expert|مشرف|أول|consultant').test(t)) return 3;
  if (words('junior|jr|entry[- ]level|assistant|coordinator|مبتدئ|مساعد').test(t)) return 1;
  return 2;
}

// ---------------------------------------------------------------------------
// The user
// ---------------------------------------------------------------------------

const held = v => /\[\s*CONFIRM\b/i.test(typeof v === 'string' ? v : JSON.stringify(v || ''));
const unconfirmed = r => !r || held(r) || r.pendingConfirmation === true || (r.status !== undefined && lower(r.status) !== 'verified');

function monthIndex(value, year, atEnd) {
  const m = /^(\d{4})(?:-(\d{1,2}))?/.exec(String(value || year || ''));
  return m ? Number(m[1]) * 12 + (m[2] ? Number(m[2]) - 1 : atEnd ? 11 : 0) : null;
}

/** Years worked, overlapping jobs counted once; null when no dates are known. */
function yearsWorked(employers, now, filter = () => true) {
  const spans = list(employers).filter(e => e && filter(e)).map(e => {
    const from = monthIndex(e.startDate, e.startYear, false);
    const to = e.isCurrent || !(e.endDate || e.endYear) ? now : monthIndex(e.endDate, e.endYear, true);
    return from === null || to === null ? null : [from, Math.min(to, now) + 1];
  }).filter(Boolean).sort((a, b) => a[0] - b[0]);
  if (!spans.length) return null;
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of spans) { total += Math.max(0, to - Math.max(from, end)); end = Math.max(end, to); }
  return total / 12;
}

/** Gathers what is known about the user from the dossier and preferences, in the shared or the older shape. */
function readPerson({ dossier = {}, preferences, skills = [], workAuth } = {}) {
  const d = dossier || {};
  const c = d.candidate || {};
  const p = preferences || d.preferences || {};
  const loc = p.targetLocations || {};
  const knock = p.knockouts || {};
  const now = new Date();
  const nowMonth = now.getFullYear() * 12 + now.getMonth();
  const employers = list(d.employers).filter(e => !unconfirmed(e));
  const wantedTitles = [...list(p.titles), ...list(p.targetTitles)].map(String);
  const pastTitles = [c.currentTitle, ...employers.map(e => e.title)].filter(t => t && !held(t)).map(String);
  const cities = [...list(p.cities), ...list(p.targetCities), ...list(Array.isArray(loc) ? loc : loc.cities)].map(String);
  const countries = [...list(p.countries), ...list(p.targetCountries), ...list(Array.isArray(loc) ? [] : loc.countries)].map(String);
  const wanted = new Set([...countries, ...cities].flatMap(t => [...placesIn(t).codes]));

  const auth = workAuth || c.workAuthorization || c.workAuth || p.candidateStatus || '';
  const authText = typeof auth === 'object' ? Object.entries(auth).map(([k, v]) => (v === true ? k : `${v}`)).join(' ') : String(auth);
  let nationality = nationalityCode(c.nationality || c.citizenship || (auth && (auth.nationality || auth.citizenship)));
  // "Portuguese citizen. No right to work in the US": only the sentence that names a citizenship speaks of one.
  const citizen = authText.split(/[.;,؛،]\s*/).find(s => /national|citizen|سعودي|إماراتي|مصري/iu.test(s) && !/\b(?:non|not|no)\b|need|requir|محتاج/iu.test(s));
  if (!nationality && citizen) nationality = nationalityCode(citizen);
  // "Egypt: citizen" in the rights to work is a nationality too.
  if (!nationality) {
    const own = list(p.workRights).find(r => r && r.country && /\b(?:citizen|national|passport)\b|مواطن/iu.test(String(r.status || '')) && !/\bnon|\bnot\b|غير/iu.test(String(r.status)));
    if (own) nationality = nationalityCode(own.country);
  }
  // "Egyptian, no residence in the Gulf" names the people first.
  if (!nationality && auth && typeof auth !== 'object') {
    const first = Object.entries(PEOPLE_RE).find(([, re]) => new RegExp(`^\\W*(?:${re.en})\\b`, 'iu').test(authText));
    if (first) nationality = first[0];
  }
  const notFrom = new Set([/non[- ]?saudi|iqama|expat/i.test(authText) && !nationality ? 'SA' : null].filter(Boolean));
  const home = placesIn(c.location).codes;
  const rights = new Set();
  const group = code => (EU.includes(code) ? EEA : GCC.includes(code) ? GCC : [code]);
  if (nationality) group(nationality).forEach(x => rights.add(x));
  for (const r of list(p.workRights)) {
    const status = lower(typeof r === 'string' ? r : r && r.status);
    if (/^(?:none|no\b|needs?|requires?|expired|refused)|no right|needs? (?:a )?(?:visa|sponsor)/.test(status)) continue;
    const where = placesIn(typeof r === 'string' ? r : r && r.country).codes;
    where.forEach(x => rights.add(x));
    // Someone who lives there on a permit is not one of its nationals.
    if (/\bnon[- ]|not (?:an? )?(?:national|citizen)|resident|iqama|visa|permit|expat|مقيم|إقامة/iu.test(status)) where.forEach(x => { if (x !== nationality) notFrom.add(x); });
  }
  if (/iqama/i.test(authText)) rights.add('SA');
  if (/^(?:authori[sz]ed|permanent resident|work permit)/i.test(authText)) home.forEach(x => rights.add(x));
  const rightsKnown = rights.size > 0 || /sponsor|visa/i.test(authText);

  const skillBuckets = Array.isArray(d.skills) ? { skills: d.skills } : d.skills || {};
  const skillNames = [...list(skills), ...Object.values(skillBuckets).flat()].map(s => (s && typeof s === 'object' ? s.name || s.skill : s)).filter(s => s && !held(s)).map(String);
  const claims = list(d.claims).filter(x => x && !unconfirmed(x) && lower(x.visibility || 'public') === 'public');
  const certificates = [...list(d.certifications), ...list(d.licenses), ...list(d.licences)].filter(x => x && !unconfirmed(typeof x === 'string' ? { x } : x)).map(x => (typeof x === 'string' ? x : [x.name, x.issuer].filter(Boolean).join(' ')));
  const degrees = list(d.degrees).filter(x => !unconfirmed(x)).map(x => (typeof x === 'string' ? x : [x.degree, x.field, x.major].filter(Boolean).join(' ')));
  const languages = {};
  for (const l of [...list(p.languages), ...list(c.languages), ...list(d.languages)]) {
    const name = typeof l === 'string' ? l : l && (l.name || l.language);
    const key = Object.keys(LANGUAGE_RE).find(k => LANGUAGE_RE[k].test(String(name || '')));
    if (key) languages[key] = Math.max(languages[key] || 0, levelOf(typeof l === 'string' ? l : l.level || l.proficiency));
  }
  const said = [...pastTitles, ...skillNames, ...certificates, ...degrees, ...claims.map(x => [x.text, x.statement, x.summary, ...list(x.tools), ...list(x.tags), ...list(x.keywords)].filter(Boolean).join(' ')), ...list(p.fields)].join(' \n ');
  const isArabicRecord = /\p{Script=Arabic}/u.test(said);
  const evidence = isArabicRecord ? [said, ...otherNames(said), ...pastTitles.filter(t => /\p{Script=Arabic}/u.test(t)).map(englishTitle)].join(' \n ') : said;
  const workedIn = new Set([...employers.flatMap(e => [...placesIn(e.location).codes]), ...home]);
  const statedYears = Number(c.yearsExperience ?? c.totalYearsExperience ?? d.yearsExperience);
  return {
    wantedTitles, pastTitles, cities, wanted, home, workedIn, homeText: lower(c.location), homeName: String(c.location || ''), nationality, notFrom, rights, rightsKnown, languages, certificates, degrees, skillNames,
    languagesKnown: Object.keys(languages).length > 0,
    refuses: [...list(p.refuses), ...list(p.excludedIndustries), ...list(knock.excludedIndustries), ...list(knock.excludedSubIndustries)].map(String).filter(Boolean),
    workModes: list(p.workModes).map(lower),
    yearsIn: code => yearsWorked(employers.filter(e => placesIn(e.location).codes.has(code)), nowMonth) || 0,
    years: yearsWorked(employers, nowMonth) ?? (Number.isFinite(statedYears) ? statedYears : null),
    leadYears: yearsWorked(employers, nowMonth, e => titleLevel(e.title) >= 4 || /supervis|مشرف/iu.test(String(e.title))) || 0,
    evidence, evidenceStems: new Set(lower(evidence).split(/[^\p{L}\p{N}+#]+/u).filter(Boolean).map(stem))
  };
}

// ---------------------------------------------------------------------------
// Checks. Each adds to found.blockers (clear), found.checks (ask or unsure) or found.fits.
// ---------------------------------------------------------------------------

function block(found, type, quote, why) {
  if (!found.blockers.some(b => b.type === type && b.quote === quoteOf(quote))) found.blockers.push({ type, quote: quoteOf(quote), why });
}

const NATIONAL_WORDS = 'nationals?|citizens?|citizenship|nationality|passport(?: holders?)?|candidates? only|applicants? only';
// "Saudis only" is about people; "United States only" and "UAE only" are about the place.
const COUNTRY_LIKE_RE = /ksa|uae|u\\\.|united states|singapore|new zealand|philippine/;
const NATIONAL_NEAR = new Map(Object.entries(PEOPLE_RE).map(([code, p]) => [code, words(`(?:${p.en})(?:[ /&-]+(?:and|or|\\p{L}+))?[ /-]+(?:${NATIONAL_WORDS})|${COUNTRY_LIKE_RE.test(p.en) && code !== 'SA' && code !== 'AE' ? '' : `(?:${p.en.replace(/\|(?:ksa|uae)$/, '')}) only|`}(?:nationality|citizenship)\\s*(?:[:=-]|must be|is)?\\s*(?:${p.en})|(?:for|to) (?:${p.en}) only`)]));

const NATIONAL_HINT_RE = /national|citizen|passport|\bonly\b|[sz]ation\b|staatsangeh|deutsche[rn]? pass|nacionalidad|\p{Script=Arabic}/iu;

function checkNationality(lines, title, jobCodes, me, found) {
  const titleLine = { text: title, title: true, hard: true };
  for (const line of [titleLine, ...lines]) {
    if (line.noise || line.heading || !NATIONAL_HINT_RE.test(line.text)) continue;
    const t = line.text;
    const labelled = /^\W*(?:nationality|citizenship|staatsangehörigkeit|nacionalidad)\s*[:=-]|(?:الجنسية|الجنسيه)\s*[:：-]/iu.test(t);
    const arabicWords = /الجنسية|فقط|مواطن|خلاصة القيد|حصر|توطين|يشترط/u.test(t) || (line.title && /\p{Script=Arabic}/u.test(t));
    const german = /(?:deutsche|eu-?)\s*staatsangehörigkeit|deutsche[rn]? pass/iu.test(t);
    let codes = Object.keys(PEOPLE_RE).filter(code => NATIONAL_NEAR.get(code).test(t) || (labelled && PEOPLE_RE[code].re.test(t)) || (arabicWords && PEOPLE_RE[code].ar && PEOPLE_RE[code].ar.test(t)));
    if (/للمواطنين\s+فقط|مخصصة?\s+للمواطنين|على المواطنين|\b(?:nationals only|only nationals|local nationals only)\b/iu.test(t) && !codes.length) codes = [...jobCodes].slice(0, 1);
    if (/\b(?:saudi[sz]ation|emirati[sz]ation|omani[sz]ation|qatari[sz]ation)\b/i.test(t) && !codes.length && /\b(?:role|position|vacancy|only|under)\b/i.test(t)) codes = /saudi/i.test(t) ? ['SA'] : /emirati/i.test(t) ? ['AE'] : /omani/i.test(t) ? ['OM'] : ['QA'];
    if (/\b(?:gcc|gulf) (?:nationals?|citizens?)\b/i.test(t)) codes.push(...GCC);
    if (/\b(?:eu|eea|european union)[ -](?:nationals?|citizens?|citizenship|passport)/i.test(t) || german) codes.push(...(german && !/eu-/i.test(t) ? ['DE'] : EEA));
    codes = uniq(codes);
    if (!codes.length || /any nationality|all nationalities|جميع الجنسيات/iu.test(t)) continue;
    // "Citizens or permanent residents" is about the right to work, not the passport.
    if (/permanent residen|green card|settled status|right to work|work permit|visa/i.test(t)) {
      codes.forEach(c => found.workCountries.push({ codes: [c], line }));
      continue;
    }
    // A bare "Saudi national" or "Be a Saudi national" is a demand; the same words inside a story about the company are not.
    const short = t.length < 60;
    const plain = /\b(?:be|are|is) (?:an? )?(?:\p{L}+ )?(?:national|citizen)/iu.test(t);
    if (line.soft && !labelled) { if (!codes.includes(me.nationality)) found.checks.push(`Prefers ${codes.slice(0, 2).map(countryName).join(' or ')} nationals: "${quoteOf(t)}"`); continue; }
    if (!(line.title || labelled || arabicWords || line.hard || short || plain)) continue;
    if (me.nationality && codes.includes(me.nationality)) { found.fits.push('Your nationality is one the posting asks for.'); continue; }
    const names = codes.length > 4 ? 'a named group of nationalities' : codes.map(countryName).join(' or ');
    if (me.nationality || codes.every(c => me.notFrom.has(c))) block(found, 'nationality', t, `Only for nationals of ${names}.`);
    else found.checks.push(`Check: open only to nationals of ${names} ("${quoteOf(t)}"), and your nationality is not on record.`);
  }
}

const NO_SPONSOR_RE = /\b(?:unable|not able|cannot|can't|do(?:es)? not|don't|won't|will not|not|no|without|never)\b[^.]{0,70}\bsponsor|sponsorship\s+(?:is|will be)?\s*(?:not|un)[ -]?(?:available|provided|offered|possible)|no (?:visa|work permit) (?:support|assistance)|kein[e]? visa|(?:لا|بدون)\s[^.]{0,30}(?:كفالة|تأشيرة|كفاله)/iu;
const YES_SPONSOR_RE = /(?:visa|sponsorship|work permit)[^.]{0,40}(?:provided|available|offered|support|sponsor|covered|assist|included|process)|(?:offer|provide|support|cover|arrange)\w*[^.]{0,30}(?:visa|sponsorship|work permit)|(?:تأشيرة|تاشيرة|نقل كفالة)[^.]{0,20}(?:متوفر|توفر|على الشركة)|توفير (?:التأشيرة|تأشيرة|الإقامة)/iu;
// "You will work under our work permit" is an offer; "a valid work permit is required" is a demand.
const PERMIT_OFFER_RE = /(?:under|receive|obtain|get|arrange|process|provide|sponsor)\b[^.]{0,25}(?:work permit|work(?:ing)? visa|work authori[sz]ation)/iu;
const RIGHT_RE = /\b(?:right|rights|eligib\p{L}*|authori[sz]\p{L}*|entitled|entitlement|permission|permitted|legally (?:able|allowed)|allowed)\b[^.]{0,30}\bto (?:live and |legally )?work\b(?! (?:remotely|from|on|with|under|as|for|flex|week|night|in a |in an |in teams?))|\bwork(?:ing)? (?:authori[sz]ation|permit|visa)\b|arbeitserlaubnis|aufenthaltstitel|permiso de trabajo|permis de travail|(?:transferable|valid) iqama|إقامة (?:سارية|قابلة)|قابلة للتحويل|نقل الكفالة/iu;

function checkRightToWork(lines, jobCodes, me, found) {
  const claims = found.workCountries.slice();
  let sponsors = false;
  for (const line of lines) {
    if (line.noise) continue;
    const no = NO_SPONSOR_RE.test(line.text);
    if (!no && YES_SPONSOR_RE.test(line.text) && !/must (?:have|hold)/i.test(line.text)) { sponsors = true; continue; }
    if (!no && PERMIT_OFFER_RE.test(line.text) && !/\b(?:must|own|already)\b/i.test(line.text)) { sponsors = true; continue; }
    if (!no && !RIGHT_RE.test(line.text)) continue;
    // Export rules about technology, and "wherever you have work authorization", ask for no passport.
    // "Available for Work Visa Sponsorship?" is an empty form field.
    if (/(?:visa|sponsorship)\s*\?/i.test(line.text) && !no) continue;
    if (/\bexport (?:control|law)|technology controlled|(?:wherever|anywhere) you (?:have|are)/i.test(line.text)) continue;
    if (line.soft && !no) continue;
    const named = /iqama|إقامة|كفالة/iu.test(line.text) ? new Set(['SA']) : placesIn(line.text).codes;
    claims.push({ codes: [...(named.size ? named : jobCodes)], line });
  }
  found.sponsors = sponsors;
  for (const { codes, line } of claims) {
    if (codes.some(c => me.rights.has(c))) { found.fits.push(`You have the right to work in ${countryName(codes.find(c => me.rights.has(c)))}.`); found.rightSettled = true; continue; }
    if (sponsors) continue;
    const where = codes.length === 1 ? countryName(codes[0]) : codes.length ? 'the countries it names' : 'the country of the job';
    if (me.rightsKnown && codes.length) block(found, 'right_to_work', line.text, `It needs the right to work in ${where}, which you do not have on record.`);
    else found.checks.push(`Check: do you have the right to work in ${where}? ("${quoteOf(line.text)}")`);
  }
  const clearance = lines.find(l => !l.noise && l.hard && /security clearance|\b(?:sc|dv|ts\/sci|secret|nato) clear(?:ance|ed)/i.test(l.text));
  if (clearance) {
    if (me.rightsKnown && jobCodes.size && ![...jobCodes].some(c => me.rights.has(c))) block(found, 'right_to_work', clearance.text, 'It needs a security clearance, which normally goes to citizens or long-term residents.');
    else found.checks.push(`Check: it needs a security clearance ("${quoteOf(clearance.text)}").`);
  }
}

const RESIDENCE_RE = /\b(?:based|located|resid(?:e|es|ing|ent|ents)|liv(?:e|es|ing)|hiring|available)\s+(?:locally\s+)?(?:with)?in\s+(?:the\s+|our\s+)?(.{2,90})/iu;

function checkPlace(job, lines, jobPlaces, remote, me, found) {
  const location = String(job.location || '').trim();
  const { codes, any } = jobPlaces;
  // A demand about where the person lives, wherever it is written.
  for (const line of lines) {
    if (line.noise || line.soft) continue;
    const m = RESIDENCE_RE.exec(line.text);
    if (!m || !/\b(?:must|only|requir\p{L}*|need(?:s|ed)?|eligible|currently (?:based|located|resid|liv))\b/iu.test(line.text) || /\b(?:client|customer|office|headquarter|team is|teams are|company is)\b/i.test(line.text.slice(0, m.index))) continue;
    const named = placesIn(m[1]);
    const phrase = lower(m[1]).split(/\b(?:who|and be|to|for|as|with)\b|[.;:]/)[0].trim();
    const myCities = [...me.cities, me.homeText.split(',')[0]].map(lower).filter(x => x.length > 2);
    // "Currently resident in Ireland" is about today; "based in Ireland" can be met by moving.
    const already = /\b(?:currently|already|presently)\b/i.test(line.text);
    const cityOk = already && me.home.size > 0 ? phrase.includes(myCities[myCities.length - 1]) : myCities.some(x => phrase.includes(x));
    if (cityOk) { found.fits.push(`You are where the posting needs you (${quoteOf(m[1]).slice(0, phrase.length)}).`); continue; }
    const jobCity = lower(location.split(/[,;|/(]/)[0]);
    const namesCity = jobCity.length > 2 && phrase.includes(jobCity) && placesIn(jobCity).codes.size <= 1 && !lower([...named.codes].map(countryName).join(' ')).includes(jobCity);
    const known = me.home.size > 0 || me.cities.length > 0;
    if (!known) { found.checks.push(`Check: you must live there ("${quoteOf(line.text)}").`); continue; }
    if (namesCity) block(found, 'place', line.text, `It only takes people who live there, and you are in ${me.homeName || 'another city'}.`);
    else if (named.codes.size && ![...named.codes].some(c => me.home.has(c) || ((!already || me.home.size === 0) && me.rights.has(c) && me.wanted.has(c)))) block(found, 'place', line.text, 'It only takes people who live there.');
    else if (!named.codes.size) found.checks.push(`Check where you must live: "${quoteOf(line.text)}"`);
  }
  if (!location && !codes.size) { found.place = null; found.checks.push('Check: the posting gives no place.'); return; }
  if (any && remote) { found.place = 5; found.fits.push('Remote, open to any country.'); return; }
  if (!codes.size) { found.place = null; return; }
  const can = [...codes].filter(c => me.rights.has(c));
  const named = location || [...codes].map(countryName).join(', ');

  if (remote) {
    if (can.length || [...codes].some(c => me.home.has(c))) { found.place = 5; found.fits.push(`Remote work open to ${countryName(can[0] || [...codes].find(c => me.home.has(c)))}.`); return; }
    if (me.rightsKnown || me.home.size) { block(found, 'place', named, 'Remote only for people in the places it names, and you are not in one of them.'); found.place = 1; return; }
    found.place = 3;
    found.checks.push(`Check: remote only inside ${named}.`);
    return;
  }

  const wanted = [...codes].filter(c => me.wanted.has(c));
  if (!me.wanted.size && !me.home.size && !me.rightsKnown) { found.place = null; return; }
  const near = wanted.length || (!me.wanted.size && (can.length || [...codes].some(c => me.home.has(c))));
  if (!near) {
    found.place = 1;
    if (!me.wanted.size && !me.rightsKnown) { found.checks.push(`Check: the job is in ${named}; would you move there?`); found.caps.push('place'); return; }
    if (can.length) { found.place = 2; found.checks.push(`${named} is not one of the places you asked for.`); found.caps.push('place'); return; }
    if (found.sponsors && !me.wanted.size) { found.place = 3; found.checks.push(`The job is in ${named}; the posting offers visa help.`); found.caps.push('place'); return; }
    block(found, 'place', named, me.rightsKnown ? 'It is in a country you did not ask for and have no right to work in.' : 'It is in a country you did not ask for.');
    return;
  }
  found.place = 5;
  const code = wanted[0] || can[0] || [...codes][0];
  const lowLoc = lower(location);
  // Compared as places, not as spelling: Lisboa is Lisbon and القاهرة is Cairo.
  const spots = resolvePlace(location).spots;
  const mySpots = [...me.cities, me.homeName].flatMap(c => resolvePlace(c).spots);
  const km = Math.min(...spots.flatMap(s => mySpots.filter(m => m.cc === s.cc).map(m => distanceKm(s, m))));
  const myCities = [...me.cities, ...me.homeText.split(',').slice(0, 1)].map(lower).filter(x => x.length > 2);
  // Whoever names a country and no city means the whole country.
  const hereCities = (me.cities.length || !me.wanted.size ? myCities : []).filter(x => [...placesIn(x).codes].some(c => codes.has(c)) || (me.home.has(code) && me.homeText.startsWith(x)));
  if (km <= 40 || myCities.some(x => lowLoc.includes(x))) found.fits.push(`In a place you asked for: ${named}.`);
  else if (hereCities.length && placesIn(lowLoc.split(',')[0]).codes.size + (lowLoc.includes(',') ? 1 : 0) > 0 && lowLoc !== lower(countryName(code))) {
    found.place = 3;
    found.checks.push(`It is in ${named}, not in ${uniq(hereCities).map(x => [...me.cities, me.homeName.split(',')[0]].find(o => lower(o) === x) || x).join(' or ')}${Number.isFinite(km) ? ` (${uniq(hereCities).length > 1 ? 'the nearest ' : ''}about ${km} km away)` : ''}.`);
    found.caps.push('city');
  } else found.fits.push(`In a country you asked for: ${named}.`);
  if (me.workModes.length && !me.workModes.some(m => /on-?site|office|hybrid|any/.test(m)) && !/hybrid/i.test(`${job.workMode || ''} ${location}`)) { found.checks.push('You asked for remote work; this one is on site.'); found.caps.push('mode'); }
  if (!can.length && me.rightsKnown && !found.rightSettled && !found.blockers.some(b => b.type === 'right_to_work')) {
    if (found.sponsors) found.fits.push('The posting offers visa help.');
    else if (GCC.includes(code)) found.notes.push(`You would need an employer visa for ${countryName(code)}; Gulf employers normally arrange it.`);
    else { found.checks.push(`Check: you need a visa for ${countryName(code)}, and the posting does not say it sponsors one.`); found.caps.push('visa'); }
  }
}

function checkLanguages(lines, title, text, me, found) {
  const settled = new Set();
  for (const line of [{ text: title, title: true, hard: true, section: 'none' }, ...lines]) {
    if (line.noise || line.heading) continue;
    if (/\b(?:classes|courses?|lessons|speaking (?:countr|market)|market)\b|sprachkurs|\bno need to (?:speak|know)/iu.test(line.text) || /\band polish\b/u.test(line.text)) continue;
    // "Fluency in Spanish, written and verbal, is preferred": the last word softens the whole line.
    const wish = line.soft && /\b(?:preferred|a plus|an asset|an advantage|advantageous|desirable|optional|a bonus|nice to have)\W*$/i.test(line.text) || /\b(?:additional|extra|higher) (?:compensation|pay)\b/i.test(line.text);
    const parts = clauses(line);
    const lineContext = LANGUAGE_CONTEXT_RE.test(line.text);
    const hits = [];
    for (const part of parts) {
      for (const [name, re] of Object.entries(LANGUAGE_RE)) {
        if (!re.test(part.text)) continue;
        if (line.title ? !/speak|native|fluent|sprach|muttersprache|language|parl|bilingual|ناطق/iu.test(line.text) : !lineContext) continue;
        const strong = /fluen|native|mother tongue|proficien|bilingual|\b[bc][12]\b|fließend|verhandlungssicher|mutterspra|kenntnis|إجادة|اجادة|بطلاقة|courant|command of/iu.test(line.text);
        // A duty such as "talk to French-speaking clients" is not a demand unless it says so.
        if (wish || part.soft || (line.soft && line.section === 'preferred')) { hits.push({ name, soft: true }); continue; }
        if (!(line.hard || line.title || strong || insists(part.text))) continue;
        hits.push({ name, soft: false, need: Math.min(levelOf(part.text) === 4 && !LEVELS[5][1].test(part.text) ? levelOf(line.text) : levelOf(part.text), 5) });
      }
    }
    const hard = hits.filter(h => !h.soft);
    if (!hard.length) continue;
    const enough = h => (me.languages[h.name] || 0) >= h.need;
    // "German or French": one is enough. "English, French and Arabic": all are needed.
    if (hard.length > 1 && /\b(?:or|oder|ou|either)\b|\sأو\s/iu.test(line.text) && hard.some(enough)) { hard.forEach(h => settled.add(h.name)); continue; }
    for (const h of hard) {
      if (settled.has(h.name)) continue;
      settled.add(h.name);
      const have = me.languages[h.name] || 0;
      if (enough(h)) { found.languageOk = true; found.fits.push(`You have the ${h.name} it asks for.`); continue; }
      if (!me.languagesKnown) { if (h.name !== 'English') { found.checks.push(`Check: it asks for ${h.name} ("${quoteOf(line.text)}").`); found.caps.push('language'); } continue; }
      if (have && h.need - have === 1) { found.checks.push(`It asks for stronger ${h.name} than you listed.`); found.caps.push('language'); continue; }
      if (h.need <= 2) { found.checks.push(`It asks for basic ${h.name}.`); continue; }
      block(found, 'language', line.text, have ? `It needs strong ${h.name}; yours is basic.` : `It needs ${h.name}, which is not among your languages.`);
    }
  }
  const written = postingLanguage(text);
  if (written && me.languagesKnown && (me.languages[written] || 0) < 3 && !settled.has(written)) {
    const first = lines.find(l => !l.heading && l.text.length > 25) || lines[0];
    if (found.languageOk) { found.checks.push(`Check: the posting is written in ${written}; ask whether the job needs it.`); found.caps.push('language'); }
    else block(found, 'language', first.text, me.languages[written] ? `The whole posting is in ${written}, and yours is basic.` : `The whole posting is in ${written}, which is not among your languages.`);
  }
}

// Bodies that decide who may practise. The name in the posting must be in what the user holds.
// Short names are matched in capitals only: "bon" is French for good.
const REGULATOR_RE = /\b(?:NMC|HCPC|GMC|GDC|GPhC|AHPRA|NMBI|CORU|SCFHS|DHA|HAAD|MOHAP|MOH|DOH|QCHP|DHP|NHRA|OMSB|QTS|CRNO|CNO|BON|NCLEX(?:-RN)?|SIA|FCA|CSCS|Gas Safe)\b|\b[Ss]tate of \p{Lu}\p{L}+/u;
const REGULATOR_NAME_RE = /الهيئة السعودية للتخصصات الصحية|saudi (?:commission|council) for health special\p{L}*|approbation|staatlich (?:anerkannt|geprüft)\p{L}*|examinierte?\p{L}*|(?:ausbildung|abschluss) (?:als|zum|zur) (?:pflege|gesundheits)\p{L}*/iu;
const ON_ARRIVAL_RE = /\b(?:MMUP|UPDA|SOCPA(?![- ](?:endorsed|compliant|standards|certified advis)))\b|saudi council of engineers|society of engineers|الهيئة السعودية للمهندسين|هيئة المهندسين/iu;
const LICENCE_RE = /\b(?:licen[cs]e[ds]?|licensure|registration (?:with|as|number)|registered (?:with|as|nurse|midwife|pharmacist|architect|teacher|professional)|registrable|admitted to (?:the )?bar|bar admission|chartered|board[- ]certified)\b|ترخيص|رخصة|تصنيف مهني|führerschein|zulassung|carnet de conducir|permis b/iu;
const OBTAINABLE_RE = /\b(?:eligib\p{L}*|able to (?:obtain|get)|ability to obtain|obtain|willing(?:ness)?|in (?:the )?process|working towards?|or equivalent|upon (?:hire|joining)|dataflow|within \p{L}+ (?:months|weeks))\b/iu;

function checkLicences(lines, title, jobCodes, me, found) {
  const mine = me.certificates.join(' \n ');
  for (const line of lines) {
    if (line.noise || line.heading || line.soft || !line.hard) continue;
    const t = line.text;
    // "We are an FCA-regulated company" says nothing about the person.
    const regulator = /\b(?:we are|we're|is an?|an?)\b[^.]{0,30}[- ](?:regulated|authori[sz]ed|licen[cs]ed) (?:firm|company|fintech|business|bank|entity|institution|broker)/i.test(t) ? null : REGULATOR_RE.exec(t) || REGULATOR_NAME_RE.exec(t);
    const licence = LICENCE_RE.test(t);
    if (ON_ARRIVAL_RE.test(t)) {
      if (!lower(mine).includes(lower(ON_ARRIVAL_RE.exec(t)[0]))) { found.checks.push(`Check: it asks for a local engineering or professional registration ("${quoteOf(t)}").`); found.caps.push('licence'); }
      continue;
    }
    if (!regulator && !licence) continue;
    // In France a "licence" is a bachelor's degree.
    if (!regulator && /\bbac\s?\+|\blicence (?:pro|en|de|ou)\b|\b(?:formation|dipl[oô]me|master|niveau)\b/iu.test(t) && !/licen[cs]ed\b|\blicense\b/i.test(t)) continue;
    // "Ensure compliance with Ministry of Health regulations" is a duty, not a paper the person holds.
    if (/\bcompl(?:y|ies|iance|iant)\b/i.test(t) && !/\b(?:hold\p{L}*|valid|registered|registration|licen[cs]ed?)\b/iu.test(t)) continue;
    // Talk about licensing as a subject ("software licences", "licence fees") is not a demand on the person.
    if (!regulator && !/\b(?:hold\p{L}*|valid|current|active|full|unrestricted|clean|have|possess\p{L}*|required?|must|need\p{L}*|professional|nursing|medical|teaching|driv\p{L}*|registered|admitted|chartered|essential)\b|سار|رخصة|ترخيص|führerschein|carnet|permis/iu.test(t)) continue;
    if (/\b(?:software|product|content|patent|user) licen/i.test(t)) continue;
    const quote = t;
    if (/driv(?:er|ing)|führerschein|رخصة قيادة|رخصة القيادة|carnet de conducir|permis b/iu.test(t)) {
      const own = me.certificates.find(x => /driv|قيادة|führerschein/iu.test(x));
      const foreign = own && [...placesIn(t).codes].some(c => !placesIn(own).codes.has(c));
      if (own && !foreign) found.fits.push('You have the driving licence it asks for.');
      else { found.checks.push(`Check: it needs a driving licence ("${quoteOf(quote)}").`); }
      continue;
    }
    // A state licence is held when the user's own paper, or home, names that state.
    const state = regulator && /^state of (.+)$/i.exec(regulator[0]);
    const papers = me.certificates.filter(x => /licen|regist|charter|ترخيص|رخصة/iu.test(x));
    // "Current RN licence" asked of a nurse who has one: the same trade, whatever the wording.
    const ownTrade = papers.length > 0 && titleTokens(title).some(w => w.length > 3 && me.pastTitles.some(p => titleTokens(p).includes(w)));
    const match = state ? ownTrade && lower(`${mine} ${me.homeText}`).includes(lower(state[1])) : regulator ? lower(mine).includes(lower(regulator[0])) : ownTrade || me.certificates.some(x => /licen|regist|charter|ترخيص|رخصة/iu.test(x) && titleTokens(t).some(w => w.length > 4 && !/licen|regis|valid|curre|profe|requi/.test(w) && lower(x).includes(w.slice(0, 4))));
    if (match) {
      const ownPlaces = placesIn(mine).codes;
      const abroad = !regulator && jobCodes.size && ownPlaces.size && ![...jobCodes].some(c => ownPlaces.has(c));
      if (abroad) { found.checks.push(`Check: your licence is from another country ("${quoteOf(quote)}").`); found.caps.push('licence'); } else found.fits.push(`You hold the licence it asks for: ${quoteOf(quote).slice(0, 80)}.`);
      continue;
    }
    if (OBTAINABLE_RE.test(t)) { found.checks.push(`Check: you would need to get this licence: "${quoteOf(quote)}"`); found.caps.push('licence'); continue; }
    // A licence nobody asked the user about is only a clear blocker when their field has licences and theirs are on record.
    if (regulator || me.certificates.some(x => /licen|regist|council|board|ترخيص|رخصة/iu.test(x))) block(found, 'licence', quote, 'It needs a licence or registration you do not hold.');
    else { found.checks.push(`Check: do you hold this? "${quoteOf(quote)}"`); found.caps.push('licence'); }
  }
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, zwei: 2, drei: 3, fünf: 5, 'ثلاث': 3, 'أربع': 4, 'خمس': 5, 'ست': 6, 'سبع': 7, 'ثمان': 8, 'ثماني': 8, 'تسع': 9, 'عشر': 10 };
const YEARS_RE = new RegExp(`(?<![\\d.,])(\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')})\\s*(?:\\(\\d+\\))?\\s*\\+?\\s*(?:(?:-|–|—|to|bis|a|à|إلى|الى)\\s*(\\d{1,2})\\s*)?(?:\\+|plus|or more|and above)?\\s*(?:years?|yrs?|jahre?n?|años|anos|ans|jaar|سنوات|سنة|أعوام)(?!\\p{L})`, 'giu');
const EXPERIENCE_RE = /experien|erfahrung|experiencia|expérience|ervaring|خبرة|background|track record/iu;
const YEARS_NOISE_RE = /years?[- ]olds?\b|after (?:\p{L}+|\d+) years (?:at|with|in|as)\b|age[ds]?\b|within (?:\p{L}+ )?\p{L}+ years?|history|founded|since|warranty|anniversar|over the (?:past|last)|(?:past|last) [\p{L}\d]+ years?|contract|fixed[- ]term|probation|(?:our|company|group|we (?:have|bring))\b[^.]{0,40}years|serving|vacation|leave|bonus|degree of/iu;
const arabicDigits = s => s.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x660));

function checkYears(lines, me, found) {
  let most = null;
  let lead = null;
  for (const line of lines) {
    if (line.noise || line.heading || (line.soft && line.section === 'preferred')) continue;
    const t = arabicDigits(line.text);
    if (YEARS_NOISE_RE.test(t) || !(EXPERIENCE_RE.test(t) || line.section === 'required')) continue;
    const hits = [...t.matchAll(YEARS_RE)].map(m => ({ min: NUMBER_WORDS[lower(m[1])] || Number(m[1]), max: m[2] ? Number(m[2]) : null, at: m.index, end: m.index + m[0].length }))
      .filter(h => h.min > 0 || h.max).filter(h => !SOFT_RE.test(t.slice(Math.max(0, h.at - 25), h.at)));
    if (!hits.length) continue;
    // "A partner with 18 years of experience", "avec 27 ans d'expertise": the employer speaks of itself.
    if (hits.every(h => h.min > 20 || /\bup to\s*$/i.test(t.slice(0, h.at))) || (line.section !== 'required' && hits[0].min > 12 && !line.must)) continue;
    // "5 years with a degree or 8 without": the easier way in counts. Otherwise the first number is the total.
    const hit = /\bor\b|\boder\b|\sأو\s/iu.test(t) && hits.length > 1 ? hits.reduce((a, b) => (b.min < a.min ? b : a)) : hits[0];
    if (SOFT_RE.test(t.slice(hit.end, hit.end + 14))) continue;
    if (/management|managing (?:a |people|teams?)|leadership|supervisory|people manage/i.test(t.slice(hit.end, hit.end + 45))) { if (!lead || hit.min > lead.min) lead = { ...hit, text: line.text }; }
    else if (!most || hit.min > most.min) most = { ...hit, text: line.text };
    if (!checkYearsInCountry(t.slice(hit.end), hit.min, me, found)) checkSubject(t.slice(hit.end), line, me, found);
  }
  found.yearsAsked = most ? most.min : null;
  if (lead && me.years !== null && me.leadYears + 1 < lead.min) { found.checks.push(`It asks for ${lead.min}+ years of managing; your record shows about ${Math.round(me.leadYears)}.`); found.caps.push('lead'); }
  if (!most) return;
  if (me.years === null) { found.checks.push(`Check: it asks for ${most.min}+ years, and your dates are not on record.`); return; }
  const have = Math.round(me.years * 10) / 10;
  if (me.years >= most.min - 0.25) {
    found.fits.push(`It asks for ${most.min}+ years; you have about ${have}.`);
    if (most.max && me.years > most.max * 2 && me.years - most.max >= 4) { found.checks.push(`It wants ${most.min}-${most.max} years; you have far more, so expect a lower level and pay.`); found.caps.push('over'); }
  } else if (me.years < most.min * 0.67 && most.min - me.years >= 2.5) block(found, 'years', most.text, `It asks for at least ${most.min} years; you have about ${have}.`);
  else { found.checks.push(`It asks for ${most.min}+ years; you have about ${have}.`); found.caps.push('years'); }
}

const GENERIC = new Set('years year experience experienced professional relevant related similar proven work working role roles field area areas industry environment environments position positions minimum least must have hands strong solid within across including include other atleast post qualification required with and the for from that this their our your you who has had been any all more than plus preferably ideally equivalent practical progressive successful successfully combined direct previous prior demonstrated least capacity level using either both company companies multi multiple setting enjoys versatile background track record'.split(' '));
const contentWords = t => uniq(lower(t).split(/[^\p{L}\p{N}+#]+/u).filter(w => w.length > 2 && !GENERIC.has(w)).map(stem));

/** "4 to 5 years inside the Kingdom of Saudi Arabia" is counted from where the jobs were. */
function checkYearsInCountry(tail, min, me, found) {
  // "8 years in accounting, role based in Saudi Arabia" says where the post is, not where the years were.
  const own = tail.slice(0, 90).split(/[.;]|,?\s(?:role|position|job|post|based|located)\b/i)[0];
  const near = own.match(/\b(?:in|inside|within|across) (?:the )?[^.;]{0,50}/i);
  const code = near && [...placesIn(near[0].replace(/\bkingdom of saudi arabia\b|\bksa\b/i, 'Saudi Arabia')).codes].find(c => me.yearsIn(c) > 0);
  if (!code) return false;
  const have = Math.round(me.yearsIn(code) * 10) / 10;
  if (have >= min - 0.25) found.fits.push(`It asks for ${min}+ years in ${countryName(code)}; you have about ${have}.`);
  else { found.checks.push(`It asks for ${min}+ years in ${countryName(code)}; you have about ${have}.`); found.caps.push('years'); }
  return true;
}

/** "5 years of electrical supervision" is not met by five years of something else. */
function checkSubject(tail, line, me, found) {
  if (/\p{Script=Arabic}/u.test(tail) || !me.evidenceStems.size) return;
  const subject = contentWords(tail.split(/\b(?:prefer\w*|ideally|such as|or higher)\b|[.;(]/i)[0]).slice(0, 12);
  if (!subject.length || (subject.length === 1 && placesIn(subject[0]).codes.size)) return;
  // "10 years in contact centres, customer care, operations, insurance or digital services": one of them is enough.
  const choices = /\bor\b/i.test(tail) ? tail.split(/,|;|\/|\bor\b/i).map(contentWords).filter(w => w.length) : [];
  if (choices.length >= 3 && choices.some(c => c.every(w => me.evidenceStems.has(w)))) return;
  const known = subject.filter(w => me.evidenceStems.has(w)).length;
  if (known / subject.length < 0.25) { found.checks.push(`Your record does not show this kind of experience: "${quoteOf(line.text)}"`); found.caps.push('subject'); }
}

const FIRM_ASK_RES = [
  /^([^,.;:]{3,45}?) (?:is|are) (?:a must|mandatory|essential|required|a requirement)\b/i,
  /\bmust (?:have|possess|bring)\b(.{3,90}?)\b(?:experience|background|exposure)\b/i,
  /\b(?:experience|background) (?:in|with|of|as) (.{3,80}?),? (?:is |are )?(?:a must|required|mandatory|essential)\b/i,
  /^(.{3,60}?) (?:experience|background) (?:is )?(?:a must|required|mandatory|essential)\b/i
];
const TRAITS_RE = /communicat|team|attitude|flexib|motivat|availab|abilit|able to|skills?\b|willing|attention|punctual|organi[sz]|interpersonal|customer focus|passion|licen[cs]|degree|bachelor|diploma|english|arabic|travel|relocat|vaccin|background check|visa|permit|nationa|employee|applicant|candidate|\bhires?\b|\b(?:you|this|all|we)\b/i;

/** "Banking is a must", "must have hotel pre-opening experience": a must-have the record says nothing about. */
function checkFirmAsks(lines, me, found) {
  if (!me.evidenceStems.size) return;
  for (const line of lines) {
    if (line.noise || line.heading || line.soft) continue;
    const m = FIRM_ASK_RES.map(re => re.exec(line.text)).find(Boolean);
    if (!m || TRAITS_RE.test(m[1])) continue;
    const subject = contentWords(m[1]).filter(w => !/^\d+$/.test(w) && !placesIn(w).codes.size);
    if (subject.length && !subject.some(w => me.evidenceStems.has(w))) { found.checks.push(`A must-have your record does not show: "${quoteOf(line.text)}"`); found.caps.push('must'); }
  }
}

const QUALIFICATION_RE = /\b(?:ACCA|ACA|CPA|CMA|CIA|CIMA|CFA|SOCPA|CISA|CISSP|PMP|CIPD|SHRM(?:-S?CP)?|PHR|NEBOSH|IOSH|CCNA|CEng|PRINCE2)(?![- ](?:endorsed|compliant|standards|certified advis))\b/gu;

/** Two demands that look like wishes and are not: years worked in that very country, and a named professional title. */
function checkLocalAsks(lines, me, found) {
  const held = `${me.certificates.join(' ')} ${me.evidence}`;
  for (const line of lines) {
    if (line.noise || line.heading || line.soft || !line.hard) continue;
    const t = line.text;
    const there = t.length < 260 && EXPERIENCE_RE.test(t) ? [...placesIn(t).codes] : [];
    if (there.length > 0 && there.length <= GCC.length && me.workedIn.size > 0 && !there.some(c => me.workedIn.has(c)) && !found.caps.includes('local')) {
      found.checks.unshift(`It asks for experience in ${there.length > 2 ? 'the region' : there.map(countryName).join(' or ')}, and yours is elsewhere: "${quoteOf(t)}"`);
      found.caps.push('local');
    }
    const named = uniq([...t.matchAll(QUALIFICATION_RE)].map(m => m[0]));
    if (named.length > 0 && !named.some(q => held.includes(q)) && !/equivalent|similar|progress|pursuing|studying/i.test(t) && !found.caps.includes('qualification')) {
      found.checks.unshift(`It requires ${named.join(' or ')}, which you have not mentioned.`);
      found.caps.push('qualification');
    }
  }
}

// [what the user may say, how postings say it, true when it is about the employer's whole business, lines that must say it: 'title' = only the title counts]
const REFUSALS = [
  [/night|nacht|ليل/iu, /\bnight(?:s)? (?:shifts?|audit\p{L}*|manager|receptionist|work|duty|porter|pack)\b|\bovernight\b|(?:work|rotating|some|and|[-–]) nights\b|24\/7(?=.{0,20}(?:shift|rota|roster))|nightpack|nachtschicht|nachtdienst|nachtreceptionist|turno (?:de )?noche|nocturn|ليلي/iu],
  [/gambl|casino|betting|قمار|مراهن/iu, /\bi?gaming (?:experience|industry|operator|license)|igaming|real money gaming|gambling|casinos?|\bbets?\b|betting|sportsbook|bookmaker|lottery|poker|wager|\bslots? (?:games?|studio|machines?)|\bslots\b/iu, true],
  [/commission|عمولة/iu, /commission[- ]only|100% commission|only commission|purely commission|unpaid|uncapped commission only|عمولة فقط/iu],
  [/cosmetic|beauty|skin ?care|تجميل|بشرة/iu, /cosmetic|beauty|skin ?care|تجميل|البشرة/iu, false, 3],
  [/tutor|دروس خصوصية/iu, /\btutor(?:s|ing)?\b|دروس خصوصية/iu, false, 'title'],
  [/supply (?:work|teach|cover)|day-to-day supply/iu, /\bsupply (?:teach\p{L}*|cover|work)|day[- ]to[- ]day supply/iu, false, 'title'],
  [/\bsales\b|\bselling\b|مبيعات/iu, /\b(?:tele)?sales\b|account executive|business development|\b[sb]dr\b|vertrieb\p{L}*|مبيعات/iu, false, 'title'],
  [/alcohol|كحول/iu, /alcohol|wine|spirits|brewer|beer|liquor|\bbar\b/iu],
  [/tobacco|smok|تبغ|تدخين/iu, /tobacco|cigarette|vap(?:e|ing)|nicotine|التبغ/iu, true],
  [/travel|سفر/iu, /(?:frequent|extensive|regular|willing(?:ness)? to|up to \d+%?) travel|travel (?:up to )?\d+ ?%|السفر/iu],
  [/weekend|نهاية الأسبوع/iu, /weekends?|saturday|sunday|wochenende|نهاية الأسبوع/iu],
  [/cold call|telesales/iu, /cold[- ]call\p{L}*|telesales|outbound calls/iu],
  [/weapon|defen[cs]e|military|سلاح/iu, /weapons?|defen[cs]e (?:industry|contractor|sector)|military|munition/iu, true]
];

/** The refusal a title or company name runs into, or null. The search uses the same reading as the judge. */
function refusedByName(job, refuses) {
  return refuses.find(r => { const known = REFUSALS.find(([ask]) => ask.test(r)); return (known ? known[1] : words(esc(r))).test(`${job.title || ''} | ${job.company || ''}`); }) || null;
}

/** A refusal about the employer's whole business (gambling, tobacco) that at least two lines of the text show, or null. */
function refusedByBusiness(text, refuses) {
  const lines = readLines(text).filter(l => !l.noise);
  return refuses.find(r => { const known = REFUSALS.find(([ask]) => ask.test(r)); return known && known[2] && lines.filter(l => known[1].test(l.text)).length > 1; }) || null;
}

function checkRefusals(job, lines, me, found) {
  const header = `${job.title || ''} | ${job.company || ''}`;
  for (const refusal of me.refuses) {
    const known = REFUSALS.find(([ask]) => ask.test(refusal));
    const re = known ? known[1] : words(esc(refusal));
    const least = known && known[3] ? known[3] : 2;
    if (re.test(header)) { block(found, 'refusal', re.test(String(job.title)) ? job.title : job.company, `You said no to: ${refusal}.`); continue; }
    if (least === 'title') continue;
    const hits = lines.filter(l => !l.noise && re.test(l.text));
    const firm = hits.filter(l => !l.soft && !/\b(?:if needed|occasional\p{L}*|may|might|e\.g\.|such as|could|rotat\p{L}*)\b|24\/7/iu.test(l.text));
    if (firm.length >= least || (least === 2 && firm.length === 1 && (firm[0].hard || (known && known[2])))) block(found, 'refusal', firm[0].text, `You said no to: ${refusal}.`);
    else if (hits.length) { found.checks.push(`Check: this touches something you refuse (${refusal}): "${quoteOf(hits[0].text)}"`); found.caps.push('refusal'); }
  }
}

const TITLE_GENERIC = new Set('service services operations operation business global regional international national digital brand growth quality professional ii iii registered staff site day night shift permanent english speaking position job description opportunity opportunities new private public internal financial project group multi company centre center'.split(' '));
const KNOWN_TOOL_RE = /^(?:C\+\+|C#|\.NET|Java|JavaScript|TypeScript|Python|Golang|Rust|Ruby|PHP|Kotlin|Swift|Scala|Perl|MATLAB|React|Angular|Vue|SQL|SAP|Salesforce|ServiceNow|AutoCAD|Revit|SolidWorks|CATIA|Kubernetes|AWS|Azure|Tableau|Workday|Oracle|Photoshop|Figma)$/i;
const TOOL_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:C\\+\\+|C#|\\.NET|${KNOWN_TOOL_RE.source.slice(4, -2).split('|').filter(t => /^\w+$/.test(t)).join('|')}|[A-Z][a-z]*[A-Z0-9][A-Za-z0-9]*|[A-Z]{2,}[0-9]*|[A-Z][a-z]+\\.js)(?![\\p{L}\\p{N}])`, 'gu');
// Capital letters that are not tools: grades, places, degrees, common business shorthand.
const NOT_TOOLS = /^(?:SOCPA|[IVX]+|A[IM]|PM|UK|US|USA|UAE|KSA|EU|EN|GCC|EMEA|HR|IT|CV|OK|TV|PC|CEO|CFO|CTO|KPIs?|ROI|EEO|MBA|BSc|MSc|PhD|BA|BS|MS|BE|BSN|ADN|GPA|LI|B2[BC]|D2C|GED|ID|FAQ|NB|QA|QC|HSE|SLAs?|OTE|SaaS|GPs?|CPD|WiFi|DNA|VIP|CRB|DBS|REST|APIs?|CI|CD|SQL|ML|LLMs?|SUN|MON|TUE|WED|THU|FRI|SAT|ERP|CRM|POS|[0-9A-F]{8,}|[A-Z]+[0-9]{3,}[A-Z0-9]*|REQUIRED|QUALIFICATIONS?|ATTRIBUTES?|LinkedIn|WhatsApp|YouTube|PowerPoint|GDPR)$/;

function checkWork(job, lines, me, found) {
  const title = String(job.title || '');
  const kind = kindOfWork(title);
  const wantedKinds = me.wantedTitles.map(kindOfWork).filter(Boolean);
  const pastKinds = me.pastTitles.map(kindOfWork).filter(Boolean);
  const mine = uniq([...wantedKinds, ...pastKinds]);
  const mineTokens = uniq([...me.wantedTitles, ...me.pastTitles].flatMap(titleTokens).map(stem));
  const theirs = uniq(titleTokens(title).map(stem));
  const shared = theirs.filter(t => mineTokens.includes(t)).length;
  found.kind = kind;
  const label = kind ? kind.replace(/_/g, ' ') : null;

  if (!me.wantedTitles.length && !me.pastTitles.length) found.fit = 'unknown';
  else if (kind && wantedKinds.includes(kind)) found.fit = 'same';
  else if (kind && mine.includes(kind)) found.fit = wantedKinds.length ? 'near' : 'same';
  else if (kind && mine.length) found.fit = mine.some(k => isNear(k, kind)) ? 'near' : 'other';
  else if (theirs.length && shared / theirs.length >= 0.5) found.fit = 'same';
  else found.fit = shared ? 'near' : 'unknown';

  // How much of what the posting asks for shows in the user's own record.
  const asks = lines.filter(l => l.hard && !l.noise && !l.heading && !/\p{Script=Arabic}/u.test(l.text)).map(l => contentWords(l.text)).filter(w => w.length);
  found.coverage = asks.length && me.evidenceStems.size ? asks.filter(w => w.filter(x => me.evidenceStems.has(x)).length >= Math.min(2, w.length)).length / asks.length : null;

  // Every field has project managers, so the title alone does not settle it.
  if (found.fit === 'same' && kind === 'project_management' && found.coverage !== null && found.coverage < 0.25) found.fit = 'near';

  if (found.fit === 'same') found.fits.push(label ? `Your kind of work: ${label}.` : 'The title matches work you do or want.');
  else if (found.fit === 'near') { found.checks.push(label ? `Close to your work, not the same: ${label}.` : 'The title is only close to your work.'); found.caps.push('kind'); }
  else if (found.fit === 'other') found.checks.push(`Another kind of work: ${label}.`);
  else { found.caps.push('kind'); if (me.wantedTitles.length + me.pastTitles.length) found.checks.push('Check: the title does not say clearly whether this is your kind of work.'); }

  // A speciality in the title ("Bridge Maintenance", "Maternity Nurse") that the requirements repeat and the record never shows.
  if (found.fit === 'same' && me.evidenceStems.size) {
    const head = title.split(/[(|]/)[0];
    const speciality = titleTokens(head).filter(w => /^[\p{Script=Latin}]{3,}$/u.test(w) && !GENERIC.has(w) && !TITLE_GENERIC.has(w) && !mineTokens.includes(stem(w)) && !me.evidenceStems.has(stem(w)) && !placesIn(w).codes.size);
    const count = (w, pool) => pool.filter(l => lower(l.text).includes(w.slice(0, 5))).length;
    const real = lines.filter(l => !l.noise);
    // "Infrastructure Engineer - Road" for someone who built roads: one known speciality is enough.
    const known = titleTokens(head).some(w => !GENERIC.has(w) && !TITLE_GENERIC.has(w) && !mineTokens.includes(stem(w)) && me.evidenceStems.has(stem(w)));
    const missing = known ? null : speciality.find(w => count(w, real.filter(l => l.hard)) >= 1 && count(w, real) >= 3);
    if (missing) { found.checks.push(`It centres on ${missing}, which your record does not show.`); found.caps.push('speciality'); }
  }

  // Named tools the posting insists on and the user never mentioned.
  if (me.skillNames.length) {
    const mine = readTerms(me.evidence);
    const has = (t, hay) => new RegExp(`(?<![\\p{L}\\p{N}])${esc(t)}(?![\\p{L}\\p{N}+#])`, 'iu').test(hay);
    const missing = new Map();
    for (const l of lines) {
      if (!l.hard || l.noise || l.heading || (l.section === 'other' && !l.must) || l.text === l.text.toUpperCase()) continue;
      // "LE CANDIDAT IDEAL" is a loud heading, not three tools.
      const calm = l.text.replace(/\p{Lu}{2,}(?:[\s:'’-]+\p{Lu}{2,}){2,}/gu, ' ');
      const named = uniq([...calm.matchAll(TOOL_RE)].map(m => m[0])).filter(t => !NOT_TOOLS.test(t) && !has(t, String(job.company || '')));
      const lacking = named.filter(t => !has(t, me.evidence) && !mine.shows(t));
      const examples = /\b(?:such as|e\.g\.|like|similar|equivalent|one of|any of|or)\b/i.test(l.text);
      if (examples && lacking.length < named.length) continue;
      const firm = !examples && /\b(?:expert\p{L}*|strong|proficien\p{L}*|advanced|solid|deep|extensive|excellent|fluent|years|must|required|experience (?:in|with))\b/iu.test(l.text);
      for (const t of lacking) missing.set(t, Math.max(missing.get(t) || 0, firm ? (KNOWN_TOOL_RE.test(t) ? 2 : 1) : 0));
    }
    if (missing.size) {
      found.checks.push(`Named in the requirements and not in your record: ${[...missing.keys()].slice(0, 6).join(', ')}.`);
      const core = [...missing.keys()].find(t => KNOWN_TOOL_RE.test(t) && has(t, title));
      if (core) found.coreMissing = core;
      else if ([...missing.values()].includes(2)) found.caps.push('tools');
    }
  }

  // Level.
  const level = titleLevel(title);
  const mineLevels = [...me.pastTitles.slice(0, 1), ...me.wantedTitles].map(titleLevel);
  found.levelGap = 0;
  if (mineLevels.length) {
    const top = Math.max(...mineLevels);
    const low = Math.min(...mineLevels);
    const gap = level > top ? level - top : level < low ? low - level : 0;
    found.levelGap = gap;
    if (level === 0 && low > 1 && (me.years === null || me.years >= 2)) { found.wrongLevel = true; found.checks.push('It is a student or trainee post, below your level.'); }
    else if (gap >= 3) { found.wrongLevel = true; found.checks.push(level > top ? 'It is far above your level.' : 'It is far below your level.'); }
    else if (gap >= 2 || (level === 5 && top < 5)) { found.checks.push(level > top ? 'It is a step above your level.' : 'It is below your level.'); found.caps.push('level'); }
    else found.fits.push('The level fits.');
  }
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

const BANDS = { apply: [3.5, 5], maybe: [2.8, 3.4], skip: [0, 2.7] };

/**
 * @param {Object} job - { title, company, location, country, workMode, description | jdText, descriptionStatus }
 * @param {Object} person - from readPerson()
 * @returns {{score:number, verdict:string, blockers:Array, fits:string[], gaps:string[], confidence:string, needsReading:boolean, kindOfWork:(string|null), workMatch:('same'|'near'|'other'|'unknown')}}
 */
function judgeJob(job = {}, person = readPerson()) {
  const me = person;
  const text = String(job.description || job.jdText || '').trim();
  const status = lower(job.descriptionStatus) || (text ? (text.length < 200 ? 'partial' : 'full') : 'none');
  const lines = readLines(text);
  const location = /^unknown$/i.test(String(job.location || '').trim()) ? '' : String(job.location || '');
  const jobPlaces = placesIn(location);
  // "Jaipur, IN" is India, not Indiana, when the country is known.
  const known = [job.country, job.countryCode].find(c => /^[A-Z]{2}$/.test(c || ''));
  if (known && new RegExp(`,\\s*${known}$`).test(location.trim())) { jobPlaces.codes.clear(); jobPlaces.codes.add(known); }
  if (!jobPlaces.codes.size && job.country) placesIn(job.country).codes.forEach(c => jobPlaces.codes.add(c));
  if (!jobPlaces.codes.size) {
    const stated = lines.find(l => /^(?:location|place of work|based in|standort|ubicación|الموقع|مكان العمل)\s*[:：-]/iu.test(l.text));
    if (stated) placesIn(stated.text).codes.forEach(c => jobPlaces.codes.add(c));
  }
  const remote = /^remote|fully remote/i.test(String(job.workMode || job.remoteStatus || '')) || job.remote === true || (/\bremote\b|عن بعد/iu.test(location) && !/hybrid/i.test(location));

  const found = { blockers: [], checks: [], notes: [], fits: [], caps: [], workCountries: [], place: null };
  const jobView = { ...job, location };
  checkNationality(lines, String(job.title || ''), jobPlaces.codes, me, found);
  checkLanguages(lines, String(job.title || ''), text, me, found);
  checkLicences(lines, String(job.title || ''), jobPlaces.codes, me, found);
  checkRightToWork(lines, jobPlaces.codes, me, found);
  checkPlace(jobView, lines, jobPlaces, remote, me, found);
  checkYears(lines, me, found);
  checkFirmAsks(lines, me, found);
  checkLocalAsks(lines, me, found);
  checkRefusals(job, lines, me, found);
  checkWork(job, lines, me, found);

  const read = text.length > 0;
  let verdict = 'apply';
  if (found.blockers.length || found.fit === 'other' || found.wrongLevel || found.coreMissing) verdict = 'skip';
  else if (read && found.fit === 'unknown' && me.evidenceStems.size && (found.coverage ?? 1) < 0.15) verdict = 'skip';
  else if (!read || found.caps.length) verdict = 'maybe';
  if (found.coreMissing) found.checks.unshift(`The job is built on ${found.coreMissing}, which is not in your record.`);

  const parts = [
    [0.4, { same: 5, near: 3.2, unknown: 2.8, other: 0.8 }[found.fit]],
    [0.2, found.place === null ? 3 : found.place],
    [0.2, Math.max(1, 5 - found.levelGap * 1.3)],
    [0.2, found.coverage === null ? 3.5 : 2 + 3 * Math.min(1, found.coverage * 1.5)]
  ];
  let score = parts.reduce((sum, [w, v]) => sum + w * v, 0) - 0.15 * uniq(found.caps).length;
  if (found.blockers.length) score = Math.min(score, 1.5);
  const [min, max] = BANDS[verdict];
  score = Math.round(Math.min(max, Math.max(min, score)) * 10) / 10;

  // A clear blocker is a firm answer; otherwise unanswered questions and a thin text lower the confidence.
  const open = found.checks.filter(c => /^Check/.test(c)).length;
  let confidence = found.blockers.length ? 'high' : open > 1 || found.fit === 'unknown' ? 'low' : open || found.caps.length ? 'medium' : 'high';
  if (status !== 'full' && !found.blockers.length) confidence = 'low';
  return {
    score,
    verdict,
    blockers: found.blockers,
    fits: uniq(found.fits),
    gaps: uniq([...found.checks, ...found.notes]),
    confidence,
    needsReading: status !== 'full' || confidence !== 'high',
    kindOfWork: found.kind,
    workMatch: found.fit,
    levelMatch: found.wrongLevel ? 'far' : found.levelGap >= 2 ? 'off' : 'fits'
  };
}

module.exports = { judgeJob, readPerson, readLines, kindOfWork, placesIn, refusedByName, refusedByBusiness };
