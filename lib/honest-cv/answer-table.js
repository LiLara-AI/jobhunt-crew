'use strict';

/**
 * JobHunt Crew — The answer table: what the advert asks for, and where the CV answers it
 *
 * One row for each requirement and main duty of an advert, those named once included. Benefits, the company's
 * own story, equal-opportunity text and how to apply are left out. The writer works through the rows; nothing
 * here changes a CV, and nothing tells the user to claim a thing they do not have.
 *
 * @module lib/honest-cv/answer-table
 */

const { readLines } = require('../discovery/job-judge');
const { resolvePlace, countryName } = require('../discovery/places');
const { PROJECTS_RE } = require('./cv-format');
const { TECH_CATALOG, techMatchesText } = require('./verify-claims');
const { collectFacts, contentStems, stripTags, parseDate } = require('./fact-check');
const { findTerms, readTerms, languagesIn, saysLacking, isPaper, isInBothLanguages, isArabic, keyOf } = require('./same-terms');

const str = v => String(v === null || v === undefined ? '' : v).trim();
const list = v => (Array.isArray(v) ? v.filter(Boolean) : []);
const textOf = v => stripTags(v && typeof v === 'object' ? str(v.text || v.name) : str(v));
const words = src => new RegExp(`(?<![\\p{L}])(?:${src})(?![\\p{L}])`, 'iu');

// ---------------------------------------------------------------------------
// The advert, line by line
// ---------------------------------------------------------------------------

// The first that fits a heading decides what the lines below it are.
const PARTS = [
  ['skip', words('benefits?|perks|(?:what )?we offer|what(?:\'s| is) in it for you|what you(?:\'ll| will)? (?:get|receive)|about (?:us|the (?:company|team|employer|brand|group|hotel|organi[sz]ation))|who we are|our (?:story|values|culture|mission|vision|commitment)|why (?:you should )?(?:join|work|choose|us)(?: .*)?|company (?:description|overview|profile)|equal(?: employment)? opportunit(?:y|ies)|diversity(?: .*)?|how to apply|(?:job )?application (?:tips?|process|deadline)|apply now|compensation|salary(?: .*)?|package|additional information|disclaimer|privacy(?: .*)?|recruitment process|' +
    'المزايا|مزايا الوظيفة|ما نقدمه|نقدم لك|نبذة عن (?:ال)?(?:شركة|نا)|عن الشركة|من نحن|كيفية التقديم|طريقة التقديم|للتقديم|الراتب|wir bieten|das bieten wir|über uns|ihre vorteile|avantages|qui sommes-nous|nous offrons|ofrecemos|sobre nosotros|cosa offriamo|wat bieden wij')],
  ['plus', words('preferred(?: .*)?|nice[- ]to[- ]haves?|bonus(?: points)?|desirable|desired|optional|advantageous|(?:would be|considered) (?:great|an? (?:plus|advantage|bonus))|pluses|يفضل|مزايا إضافية|wünschenswert|von vorteil|deseable|souhaité')],
  ['must', words('requirements?|required|qualifications?|must[- ]haves?|essentials?|minimum|competenc(?:y|ies)|what you(?:\'ll| will)? (?:bring|need|have)|what we(?:\'re| are)? (?:need|expect|look\\p{L}*)(?: .*)?|who (?:you are|we(?:\'re| are) looking)(?: .*)?|you(?:\'ll| will)? (?:be (?:a )?(?:great|good|perfect|ideal)|bring|need|have)(?: .*)?|about you|your (?:profile|skills|experience|background)|skills|experience|education|ideal candidate|candidate profile|person specification|' +
    'المؤهلات|المتطلبات|متطلبات(?: الوظيفة)?|الشروط|شروط(?: .*)?|المهارات|الخبرات?|المطلوب|qualifikation(?:en)?|anforderung(?:en)?|(?:ihr|dein) profil|das bringst du mit|voraussetzung(?:en)?|requisitos|perfil|votre profil|profil recherché|profiel')],
  ['duty', words('responsibilit(?:y|ies)|duties|tasks|what you(?:\'ll| will)? (?:do|be doing|own)|the role|(?:your|job) role|role (?:overview|summary)|about the (?:role|job|position)|job (?:description|purpose|summary)|day[- ]to[- ]day|your (?:mission|day)|accountabilities|المسؤوليات|المهام|مهام الوظيفة|الواجبات|الوصف الوظيفي|aufgaben|ihre aufgaben|funciones|missions?|vos missions|responsabilit(?:à|ades)|taken')]
];
// In the opening text only a plain demand counts as one: "the services needed to help merchants" does not.
const DEMAND_RE = words('must|essential|required|mandatory|non-negotiable|will not be considered|at least|minimum|يجب|يشترط|ضروري|لا تقل|لا يقل|zwingend|erforderlich|obligatoire|imprescindible');
const EEO_RE = /equal (?:employment )?opportunit|regardless of|protected by (?:applicable )?law|بغض النظر/iu;

/** Splits an advert into what it asks for: [{ ask: 'must'|'duty'|'plus'|'intro', text }] */
function readAdvert(description) {
  const raw = stripTags(str(description)).replace(/<(?:br|\/p|\/li|\/h\d|\/div)[^>]{0,200}>/gi, '\n').replace(/<[^>]{1,300}>/g, ' ').replace(/[‘’]/g, "'").replace(/https?:\/\/\S{1,500}/g, ' ').split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(l => /\p{L}/u.test(l));
  const isBullet = l => /^(?:[-*•▪●·◦‣–]|\d{1,2}[.)])\s*/.test(l);
  const long = raw.filter(l => l.split(' ').length > 7);
  // Where whole statements end in a full stop or stand as bullets, a short plain line is a sub-heading.
  const isTidy = long.length > 2 && long.filter(l => isBullet(l) || /[.;؛:]$/.test(l)).length > long.length * 0.7;
  const out = [];
  let part = 'intro';
  for (const line of raw) {
    const bare = line.replace(/^(?:[-*•▪●·◦‣–#]+|\d{1,2}[.)])\s*/, '').replace(/[*_:：]+$/g, '').replace(/^[*_]+/, '').trim();
    const isShort = bare.length < 70 && bare.split(' ').length <= 10 && !/[.;,!؛]$/.test(bare) && (!isBullet(line) || /[:：]$/.test(line));
    if (isShort) {
      const hit = PARTS.find(([, re]) => re.test(bare)) || (/^about \p{Lu}/u.test(bare.replace(/^About/, 'about')) ? ['skip'] : null);
      // "3 years of experience" is a demand, not a heading.
      if (hit && !/\d/.test(bare) && (bare.split(' ').length <= 5 || /[:：]$/.test(line) || /^(?:why|what|who|you|any|how)\b/i.test(bare))) { part = hit[0]; continue; }
      if (isTidy && !isBullet(line) && bare.split(' ').length <= 7) continue;
    }
    if (part === 'skip' || EEO_RE.test(line)) continue;
    for (const l of readLines(line)) {
      if (l.noise || !l.text) continue;
      const ask = part === 'intro' ? (l.must && DEMAND_RE.test(l.text) ? 'must' : 'intro') : part === 'must' ? (l.soft ? 'plus' : 'must') : part;
      out.push({ ask, text: l.text.trim() });
    }
  }
  // An advert without headings is all duty and demand.
  if (!out.some(l => l.ask !== 'intro' && l.ask !== 'must')) out.forEach(l => { if (l.ask === 'intro') l.ask = 'duty'; });
  return out;
}

// ---------------------------------------------------------------------------
// The key terms of a line
// ---------------------------------------------------------------------------

// Words of every advert. They say how somebody should be, or nothing at all.
const NOISE = new Set(contentStems(`ability able abilities accurate accurately achieve across act active actively additional adhere advanced all alongside also any applicable appropriate approach area areas around as assigned assist assistance attitude aware awareness based basic basis best better build building business calm candidate candidates capabilities capability capable carry cohesive clear clearly close closely collaborate collaborating collaborative collaboratively comfortable command commercial commitment committed communicate communication communicator company complete comprehensive compromising concept confident consistently continuous continuously contribute contributing coordinate coordinating core corporate courteous courteously create creating culture current daily deliver delivering delivery demeanor demonstrable demonstrated depth detail details develop developing development different direct directly drive duties dynamic each effective effectively efficient efficiently end energetic enhance ensure ensuring enthusiastic environment equivalent essential established etc every evidence excellent exceptional execution exercise existing expected experience experienced expert expertise exposure extended external facing familiarity fast feel field flexibility flexible focus friendly full fully function functional general good great group grow growing growth guidelines hands hard have heavy help helpful high highest highly hold home hours ideal ideally identify immediately implement important improve improvement include includes including individual industry informative initiative innovative inside integral interest interested internal interpersonal involve involving issue issues job join keen keep key kind knowledge large lead leading learn least level levels like line listen little local long look looking main maintain maintaining maintenance major make making manage management managing manner market matter meet meeting member members methods mindset minimum modern motivated multiple must natural necessary need needed needs new nice objectives office ongoing operate operating operation operational operations opportunities opportunity organisation organisational organise organised organization organizational organize organized other others outstanding overall own ownership pace participate people per perform performance person personal personalized plus policies position positive possess possible practical practices precise preferably preferred prepare present pressure previous pride priorities prioritise prioritize proactive problem problems process processes product professional professionalism professionally proficiency proficient progressive promptly proper proven provide providing quality quickly range ready related relevant reliable report required requirement requirements respond responsibilities responsibility responsible responsive results rigorous role run running same seamless seek seeking self senior sense serve setting several shape share sharing short similar simple simultaneously skill skilled skills small smooth solid solution solutions solve solving someone specific staff standard standards start starting state strong success successful successfully such suitable support supporting sure take taking talent task tasks team teams technical technology technologies thoughtful thorough thrive time timely together tool tools top track understand understanding unique use used user using valid valuable value values various verbal verified via warm well whenever while willing willingness within without word work working world written year years young
  dedicated demonstrate passionate passion judgement judgment backbone exploring ideas innovative refining selection writing maintainable testable integrations utilizing platform platforms system systems software language languages programming computer application applications concerns requests inquiries approachable guests customers clients customer client guest member employee employees attention multitask courtesy additional asset valuable record remain administrative analytical part parts paced service services procedure procedures global iteratively iterative available availability transformation unified stack sources source released permanent full-time part-time category strategy highly feel scope stakeholders stakeholder kingdom phase know numbers leadership leaders leader detail-oriented oriented enforce can explain customer-facing matrix non-negotiable negotiable non old older age aged history alt years year vous avez votre ans expérience maîtrise logiciel courant berufserfahrung mehrjährige mehrjähriger umgang sicherer sichere sicher teamfähigkeit zuverlässigkeit arbeitsweise selbstständige selbständige selbstständig qualifikation vergleichbare wort schrift kenntnisse erfahrung erfahrungen idealerweise sehr gute guter gutes ihre ihr bereich aufgaben belastbarkeit flexibilität kommunikationsstärke eigenverantwortliche strukturierte abgeschlossene abgeschlossenes erstellung bearbeitung ansprechpartner unterstützung mitarbeit durchführung coach mentor jahr jahre jahren periodic annual monthly weekly
  القدرة على العمل الخبرة خبرة سنوات مهارات مهارة المهارات جيد جيدة ممتاز ممتازة إجادة معرفة المعرفة قوي قوية فريق الفريق ضمن شركة الشركة وظيفة الوظيفة المطلوب مطلوب يجب يفضل دعم تنفيذ ضمان تقديم إعداد متابعة إدارة تطوير تحسين عالية عالي روح ضغط التواصل الالتزام المشاركة المساهمة التعامل استخدام برامج بشكل وفق حسب لدى أي جميع مجال درجة تقل يقل تقلل اللغة لغة أداء استفسارات استفسار يومية يومي شهرية أسبوعية حل الرد العملاء`));
// Known, but too wide to ask for when a line names something better.
const WIDE = new Set(['compliance', 'finance', 'financial management', 'strategy', 'innovation', 'governance', 'customer experience', 'financial', 'reporting', 'delivery', 'distribution', 'suppliers', 'vendors'].map(keyOf));
const PLACES_OF_WORK = new Set(['hotel', 'restaurant', 'resort', 'فندق', 'مطعم'].map(keyOf));
// German writes every noun with a capital, so there a capital alone names nothing.
const GERMAN_RE = /(?<!\p{L})(?:und|oder|der|die|das|mit|für|wir|sie|ihre?|eine?[nrms]?|zur?|bei|von|im|sehr|gute?n?|ist|sind|werden)(?!\p{L})/giu;
let germanText = null;
let germanIs = false;
function isGerman(text) {
  if (text !== germanText) {
    const s = str(text).slice(0, 6000);
    germanText = text;
    germanIs = (s.match(GERMAN_RE) || []).length * 12 >= (s.match(/\p{L}+/gu) || []).length;
  }
  return germanIs;
}
// "Work with the Finance Operations Specialist": somebody else's job, and nothing to have.
const ROLE_NAME_RE = /(?:specialist|manager|officer|assistant|coordinator|director|supervisor|executive|analyst|engineer|developer|consultant|administrator|representative|associate|controller|partner|lead(?:er)?|head|team|department|group)s?$/i;
const TITLE_NAME_RE = /(?:\p{Lu}[\p{L}&-]{1,24} ){1,4}(?:Specialist|Manager|Officer|Assistant|Coordinator|Director|Supervisor|Executive|Analyst|Engineer|Developer|Consultant|Administrator|Representative|Associate|Controller|Leader|Lead)s?(?!\p{L})/gu;
const isNoise = w => w.split('-').every(x => { const [s] = contentStems(x); return !s || NOISE.has(s); });
const VERB_RE = /^(?:\p{L}+(?:ing|ed))$/iu;
const SEPARATOR_RE = /[,;:()/|•–—"“”]|\.(?=\s|$)|،|؛|(?<!\p{L})(?:and|or|with|for|from|to|of|in|on|at|by|as|the|a|an|into|through|under|using|such|including|like|that|which|who|where|when|while|you|your|our|we|is|are|be|will|und|oder|mit|für|der|das|des|dem|im|von|zu|zur|zum|bei|sowie|nach|eine[nrms]?|ein|et|ou|du|les|avec|dans|para|del|los|las|een|het|و|أو|في|من|على|مع|إلى|عن)(?!\p{L})/giu;
const uniq = items => { const seen = new Set(); return items.filter(t => { const k = keyOf(t); if (!k || seen.has(k)) return false; seen.add(k); return true; }); };

/**
 * The things a line asks for, strongest first.
 * `strong`: known things, tools, names and abbreviations. `plain`: its own nouns, for lines without any.
 */
function termsOfLine(line, job = {}) {
  // A colleague's title is blanked out; a title that people hold as this trade ("Backend Engineer") stays.
  const text = str(line).replace(TITLE_NAME_RE, m => (findTerms(m).some(t => t.end === m.length && /\s/.test(t.word)) ? m : ' '.repeat(m.length)));
  const employer = new Set(contentStems(str(job.company)));
  let known = findTerms(text).filter(t => !keyOf(str(job.company)).includes(keyOf(t.word)) && !PLACES_OF_WORK.has(keyOf(t.word)));
  if (known.some(t => !WIDE.has(keyOf(t.word)))) known = known.filter(t => !WIDE.has(keyOf(t.word)));
  const at = known.map(t => [t.at, t.end]);
  const isFree = (a, b) => !at.some(([x, y]) => a < y && b > x);
  const strong = known.map(t => ({ word: t.word, at: t.at }));
  const names = new Set();
  const add = (word, index, isName) => { if (isFree(index, index + word.length)) { strong.push({ word, at: index }); at.push([index, index + word.length]); if (isName) names.add(word); } };
  for (const tech of TECH_CATALOG) {
    if (tech.customMatch || !techMatchesText(tech, text)) continue;
    const m = text.match(tech.regex);
    // Everyday words ("spark interest") need their capital.
    if (m && /^\p{Lu}|[\d+#.]/u.test(m[0])) add(m[0], m.index);
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])(?:\p{Lu}[\p{Lu}\d&]{1,}(?:[-/]\p{Lu}[\p{L}\d]*)*|\p{Lu}?\p{Ll}+\p{Lu}[\p{L}\d]*|\p{Lu}\p{Ll}{2,}(?:[ -]\p{Lu}\p{Ll}+)*)(?![\p{L}])/gu)) {
    const isStart = !text.slice(0, m.index).trim() || /[.!?:]\s*$/.test(text.slice(0, m.index));
    const isPlainWord = /^\p{Lu}\p{Ll}+$/u.test(m[0]);
    if ((isStart && isPlainWord) || m[0].split(/[\s-]/).every(w => isNoise(w) || contentStems(w).every(s => employer.has(s))) || /^(?:KSA|UAE|UK|USA?|EU|GCC|CEO|CFO|COO|CTO|HR|AM|PM|OK)$/.test(m[0])) continue;
    if (isPlainWord || / /.test(m[0])) { if (isGerman(job.description || text) || ROLE_NAME_RE.test(m[0])) continue; }
    if (resolvePlace(m[0]).countries.length || /^(?:Saudi|Gulf|Arab|European|Middle)(?: \p{Lu}\p{Ll}+)*$/u.test(m[0])) continue;
    add(m[0], m.index, true);
  }
  const plain = [];
  let rest = text.split('').map((ch, i) => (isFree(i, i + 1) ? ch : '|')).join('');
  // Arabic writes "and" onto the next word.
  rest = rest.replace(/\d[\d,.–-]*\+?/g, '|').replace(/\sو(?!ظيف|صف|قت|سائل|زار|اجب|كيل|ثائق|رش|حد|ضع|جبات|رد)(?=\p{L}{3})/gu, ' | ');
  for (const piece of rest.split(SEPARATOR_RE)) {
    const own = (piece.match(/[\p{L}][\p{L}'-]{2,}/gu) || []).filter(w => !isNoise(w) && !contentStems(w).every(s => employer.has(s)));
    if (!own.length) continue;
    const noun = own.filter((w, i) => i > 0 || own.length === 1 || !VERB_RE.test(w));
    // English puts the thing last, Arabic first.
    noun.splice(...(isArabic(piece) ? [3] : [0, Math.max(0, noun.length - 3)]));
    if ((noun.length === 1 && VERB_RE.test(noun[0])) || resolvePlace(noun.join(' ')).countries.length) continue;
    plain.push(noun.join(' ').toLowerCase());
  }
  return { strong: uniq(strong.sort((a, b) => a.at - b.at).map(t => t.word)), plain: uniq(plain), names };
}

/** What an advert asks for by name, required first: the one term finder behind the table, the file check and the review. */
function advertTerms(description, job = {}) {
  const rank = { must: 0, duty: 1, intro: 1, plus: 2 };
  const out = new Map();
  for (const line of readAdvert(description)) {
    const { strong: all, plain: nouns, names } = termsOfLine(line.text, job);
    const isStory = line.ask === 'intro';
    const strong = isStory ? all.filter(t => !names.has(t)) : all;
    const plain = isStory ? [] : nouns;
    for (const term of strong.length ? strong : plain) {
      const key = keyOf(term);
      const seen = out.get(key);
      if (!seen || rank[line.ask] < rank[seen.ask]) out.set(key, { term, ask: line.ask, isStrong: strong.length > 0 });
    }
  }
  return [...out.values()].sort((a, b) => rank[a.ask] - rank[b.ask]);
}

// ---------------------------------------------------------------------------
// The CV and the profile
// ---------------------------------------------------------------------------

const ready = lines => lines.filter(l => l.text).map(l => ({ ...l, terms: readTerms(l.text), stems: new Set(contentStems(l.text)) }));
/** Any text, such as a file read back, as lines that can be asked what they show. */
const textLines = text => ready(String(text || '').split(/\r?\n/).map(t => ({ where: 'file', text: t.trim() })));

/** The CV as lines that can be asked what they show. */
function cvLines(doc) {
  const d = doc || {};
  const jobs = list(d.experience);
  const proof = jobs.flatMap(j => { const where = str(j.employer || j.company); return [str(j.title), str(j.intro), ...list(j.bullets).map(textOf)].filter(Boolean).map(text => ({ where, text })); });
  // Projects prove a thing by themselves, and so does any section of somebody without jobs. A section of results only repeats the jobs.
  const top = [];
  for (const x of list(d.sections)) (jobs.length && x.before === 'experience' && !PROJECTS_RE.test(str(x.heading)) ? top : proof).push(...list(x.items).map(i => ({ where: str(x.heading), text: textOf(i) })));
  const rest = [
    ...list(d.skillGroups).map(g => ({ where: 'skills', text: `${str(g.category)}: ${list(g.items).map(textOf).join(', ')}` })),
    ...list(d.education).map(e => ({ where: 'education', text: textOf(e) || Object.values(e).filter(v => typeof v !== 'object').join(', ') })),
    ...list(d.certifications).map(e => ({ where: 'certificates', text: textOf(e) }))
  ];
  top.push({ where: 'summary', text: textOf(d.summary) }, { where: 'headline', text: str((d.candidate || {}).headline) });
  return { proof: ready(proof), top: ready(top), rest: ready(rest) };
}

function findIn(lines, term, isStrong) {
  let loose = null;
  for (const line of lines) {
    const hit = line.terms.shows(term);
    if (hit && hit.exact) return { line, ...hit };
    if (hit && !loose) loose = { line, ...hit };
  }
  if (loose || isStrong) return loose;
  const stems = contentStems(term);
  const line = stems.length ? lines.find(l => stems.every(s => l.stems.has(s))) : null;
  return line ? { line, word: term, exact: true } : null;
}

const scriptOf = lines => { const t = lines.map(l => l.text).join(' '); return !t ? '' : (t.match(/[\u0600-\u06FF]/g) || []).length > t.length * 0.3 ? 'ar' : 'latin'; };
/** A name in capitals, or one listed in both languages, can be looked for in any CV; a plain English noun cannot be found in an Arabic one. */
const canCompare = (term, isStrong, script) => !script || (isArabic(term) ? 'ar' : 'latin') === script || isInBothLanguages(term) || (isStrong && !isArabic(term) && /\p{Lu}/u.test(term));

const YEARS_RE = /(\d{1,2})(?:\s*(?:[-–—]|to|إلى)\s*(\d{1,2}))?\s*\+?\s*(?:years?|yrs?|سنوات|سنة|أعوام|عام|jahren?|ans|années|años|anos|anni|jaar|lat|let|år|ani|év|έτη|χρόνια)(?!\p{L})/iu;
const AGE_RE = /^[^.;]{0,30}?(?:\bof age\b|\bold(?:er)?\b|\balt\b|\bâgée?\b|\bd'âge\b|\brévolus\b|\bde edad\b|\bdi età\b|\boud\b|\bde idade\b|من العمر)/iu;
const AGED_RE = /(?:\bage[ds]?\b|\balter\b|\bâge\b|\bedad\b|\betà\b|\bidade\b|\bleeftijd\b|\bwiek\b|العمر|السن|عمر|سن)[^.;]{0,25}$/iu;
const HISTORY_RE = /\b(?:history|heritage|tradition|in business|in the market|founded|established|anniversary|track record of the company|warranty|guarantee|contract|geschichte|firmengeschichte|bestehen|vertrag|garantie|d'histoire|historia|trayectoria de la empresa|storia|geschiedenis)\b|تاريخ|عريقة|ضمان|عقد لمدة|منذ تأسيس/iu;
const monthNow = () => { const d = new Date(); return d.getFullYear() * 12 + d.getMonth() + 1; };
function yearsIn(jobs) {
  const spans = jobs.map(j => {
    const from = parseDate(j.startDate || j.startYear || '');
    const to = j.isCurrent ? { current: true } : parseDate(j.endDate || j.endYear || '');
    return from.year && (to.year || to.current) ? [from.year * 12 + (from.month || 1), to.current ? monthNow() : to.year * 12 + (to.month || 12)] : null;
  }).filter(Boolean).sort((a, b) => a[0] - b[0]);
  let sum = 0;
  let until = 0;
  for (const [a, b] of spans) { if (b > until) sum += b - Math.max(a, until) + 1; until = Math.max(until, b); }
  return Math.round(sum / 1.2) / 10;
}

const LEADING_RE = words('managing|manag(?:er|ement)|supervis\\p{L}+|lead(?:er|ing|ership)?|head|director|قيادة|إدارة|إشراف|مدير(?:ة)?|مشرف(?:ة)?|رئيس(?:ة)?');
/** "4–5 years in Saudi Arabia" against the dates of the jobs in that country. */
function readYears(text, jobs, job) {
  const m = YEARS_RE.exec(text);
  // "At least 18 years old" is an age, and "50 years of history" is the company's.
  if (m && (AGE_RE.test(text.slice(m.index)) || AGED_RE.test(text.slice(Math.max(0, m.index - 30), m.index)) || HISTORY_RE.test(text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 45)))) return null;
  if (!m || !jobs.length) return null;
  const named = /\b(?:KSA|kingdom of saudi arabia)\b/i.test(text) ? ['SA'] : /\b(?:UAE|emirates)\b/i.test(text) ? ['AE'] : resolvePlace(text.slice(m.index)).countries;
  const code = named.length === 1 ? named[0] : '';
  const there = code ? jobs.filter(j => resolvePlace(str(j.location)).countries.includes(code)) : jobs;
  if (!code && LEADING_RE.test(text)) {
    const led = yearsIn(jobs.filter(j => LEADING_RE.test(str(j.title))));
    return led ? { text: `asks ${m[1]} of leading, dates show ${led}`, isMet: led >= Number(m[1]) } : { text: `asks ${m[1]} of leading; no date says since when`, isMet: false };
  }
  const total = yearsIn(there);
  return total ? { text: `asks ${m[1]}, dates show ${total}${code ? ` in ${countryName(code)}` : ' in all jobs'}`, isMet: total >= Number(m[1]) } : null;
}

const short = (text, max) => (text.length <= max ? text : `${text.slice(0, text.lastIndexOf(' ', max) > max / 2 ? text.lastIndexOf(' ', max) : max)}…`);

/** How well the user said they speak each language: name -> { level, word }. The CV's own words count only where the profile is silent. */
function spokenLevels(dossier, facts, rest) {
  const d = dossier || {};
  const out = new Map();
  const take = (text, always) => { for (const l of languagesIn(text)) if (always || !out.has(l.name)) out.set(l.name, l); };
  rest.forEach(l => take(l.text, false));
  const saved = [...list((d.preferences || {}).languages), ...list(d.languages)];
  for (const l of saved) take(typeof l === 'string' ? l : `${str(l.name || l.language)}: ${str(l.level || l.fluency).replace(/[,;،؛]/g, ' ')}`, true);
  for (const f of facts) for (const l of languagesIn(str(f && f.text ? f.text : f))) if (l.level) out.set(l.name, l);
  return out;
}

const LEVEL_NAMES = ['', 'A1', 'basic', 'fair', 'good', 'fluent', 'native'];
/** "asks excellent English; on record: fair", or '' when the level is met or none is asked. */
function levelGap(text, spoken, terms) {
  const asked = languagesIn(text).filter(l => l.level >= 4 && spoken.has(l.name));
  // "Excellent verbal and written communication skills in English": the word stands far before the name.
  const gaps = asked.filter(l => spoken.get(l.name).level < l.level).map(l => `asks ${l.word} ${l.name}; ${spoken.get(l.name).level ? `on record: ${spoken.get(l.name).word || LEVEL_NAMES[spoken.get(l.name).level]}` : 'no level on record'}`);
  return terms.length ? gaps.join('. ') : '';
}

/**
 * @param {{job: Object, doc?: Object, dossier?: Object, facts?: string[], limit?: number}} input without `doc` the advert is held against the profile alone
 * @returns {{rows: Object[], more: number, character: number}} each row: { ask: 'must'|'duty'|'plus', line, answer, and where they apply:
 *   where, years, level, sayAlso, topOnly, skillsOnly, known: [{term, fact}], saidNo, nowhere, notCompared }. `answer` is 'shown', 'partly',
 *   'top only' (in the summary or the results, not under the job where it happened), 'skills only', 'known, not used', 'nowhere' or 'compare yourself'. `character` counts the lines that only describe a personality.
 */
function answerTable({ job: about = {}, doc = null, dossier = {}, facts = [], limit = 32 } = {}) {
  const job = about || {};
  const { proof, top, rest } = doc ? cvLines(doc) : { proof: [], top: [], rest: [] };
  const everything = [...proof, ...top, ...rest];
  const own = collectFacts(dossier, facts).facts.map(f => ({ kind: f.kind, text: [f.text, f.extra].filter(Boolean).join('. ') }));
  const known = own.map(f => ({ ...f, terms: readTerms(f.text), stems: new Set(contentStems(f.text)) })).sort((a, b) => (a.kind === 'skill') - (b.kind === 'skill'));
  const cvScript = scriptOf(everything);
  const factScript = scriptOf(own);
  const spoken = spokenLevels(dossier, facts, rest);
  const jobs = doc ? list(doc.experience) : list(dossier && dossier.employers);

  const rows = [];
  const asked = new Set();
  const told = new Set(); // a fact is quoted once
  const advert = readTerms(stripTags(str(job.description)));
  const cvStems = new Set(everything.flatMap(l => contentStems(l.text.replace(/-/g, ' '))));
  let character = 0;
  const lines = readAdvert(job.description);
  const ORDER = { must: 0, duty: 1, plus: 2, intro: 3 };
  for (const { ask, text } of lines.sort((a, b) => ORDER[a.ask] - ORDER[b.ask])) {
    let { strong, plain, names } = termsOfLine(text, job);
    const years = readYears(text, jobs, job);
    // The opening text tells a story; only known things in it that no other line asks for are worth a row.
    if (ask === 'intro') { strong = strong.filter(t => !asked.has(keyOf(t)) && !names.has(t)); plain = []; }
    // Two known things carry a line; its other nouns would only repeat it.
    const terms = [...strong.slice(0, 8).map(t => [t, true]), ...(strong.length > 1 ? [] : plain.slice(0, strong.length ? 2 : 4).map(t => [t, false]))];
    if (!terms.length && !years) { if (ask !== 'intro') character++; continue; }
    strong.forEach(t => asked.add(keyOf(t)));
    const isIntro = ask === 'intro';

    const shown = [];
    const row = { topOnly: [], skillsOnly: [], known: [], saidNo: [], nowhere: [], notCompared: [] };
    const sayAlso = [];
    for (const [term, isStrong] of terms) {
      const isOnPaper = isPaper(term);
      const onPaper = isOnPaper && (findIn(rest, term, isStrong) || findIn(top, term, isStrong));
      const inProof = !onPaper && findIn(proof, term, isStrong);
      const atTop = !onPaper && !inProof && findIn(top, term, isStrong);
      const hit = onPaper || inProof || atTop || findIn(rest, term, isStrong);
      // The advert's own word helps a search that compares letters only.
      if (hit && !hit.exact && isStrong && !isOnPaper && hit.word.split(' ').length < 4 && (isArabic(term) ? 'ar' : 'latin') === cvScript && !advert.shows(hit.word) && !contentStems(term.replace(/-/g, ' ')).some(s => cvStems.has(s))) sayAlso.push(`${term} (the CV says ${hit.word})`);
      if (inProof || onPaper) { shown.push([term, hit.line.where]); continue; }
      // A wish may stand anywhere; a demand or a main duty is believed where it happened.
      if (atTop && ask === 'plus') { shown.push([term, atTop.line.where]); continue; }
      if (atTop) { row.topOnly.push(term); continue; }
      if (hit) { row.skillsOnly.push(term); continue; }
      // "No SOCPA membership" is an answer too: nobody asks again, and nothing is offered as a fact.
      if (isStrong && own.some(f => saysLacking(f.text, term))) { row.saidNo.push(term); continue; }
      const fact = findIn(known, term, isStrong);
      if (fact) { row.known.push(told.has(fact.line.text) ? { term } : { term, fact: short(fact.line.text, 150) }); told.add(fact.line.text); continue; }
      if (!canCompare(term, isStrong, cvScript) || !canCompare(term, isStrong, factScript)) row.notCompared.push(term);
      else row.nowhere.push(term);
    }
    // "CPA, ACCA or equivalent": one is enough.
    if (/(?<!\p{L})(?:or|أو|oder|ou|either|e\.g\.)(?!\p{L})/iu.test(text) && (shown.length || row.topOnly.length || row.skillsOnly.length || row.known.length)) row.nowhere = row.saidNo = [];
    // A line of plain nouns is answered once the larger part of it is.
    if (!strong.length && shown.length > row.nowhere.length) row.nowhere = [];
    const level = doc || spoken.size ? levelGap(text, spoken, terms) : '';
    const open = row.topOnly.length + row.skillsOnly.length + row.known.length + row.saidNo.length + row.nowhere.length + row.notCompared.length;
    const isMet = !years || years.isMet;
    const answer = !terms.length ? (isMet ? 'shown' : 'partly') : !open ? (isMet && !level ? 'shown' : 'partly') : shown.length || level ? 'partly' : row.topOnly.length ? 'top only' : row.skillsOnly.length ? 'skills only' : row.known.length ? 'known, not used' : row.nowhere.length || row.saidNo.length ? 'nowhere' : 'compare yourself';
    if (isIntro && answer === 'shown') continue;
    const where = [...new Set(shown.map(([, w]) => w).filter(Boolean))].slice(0, 2).join('; ');
    rows.push({
      ask: isIntro ? 'duty' : ask, line: short(text, answer === 'shown' ? 60 : 110), answer, ...(where ? { where } : {}), ...(years ? { years: years.text } : {}), ...(level ? { level } : {}),
      ...(sayAlso.length ? { sayAlso } : {}), ...Object.fromEntries(Object.entries(row).filter(([, v]) => v.length))
    });
  }
  rows.sort((a, b) => ORDER[a.ask] - ORDER[b.ask]);
  return { rows: rows.slice(0, limit), more: Math.max(0, rows.length - limit), character };
}

/** The named things of a table that are required and that nobody has said anything about; its plain nouns are left out. */
function requiredGaps(table, job = {}) {
  const named = new Set(advertTerms(job.description, job).filter(t => t.isStrong).map(t => keyOf(t.term)));
  return [...new Set(table.rows.filter(r => r.ask === 'must').flatMap(r => [...(r.saidNo || []), ...(r.nowhere || [])]))].filter(t => named.has(keyOf(t))).slice(0, 15);
}

/** What an advert requires by name and the profile never mentions. */
const openNeeds = ({ job = {}, dossier = {}, facts = [] } = {}) => requiredGaps(answerTable({ job, dossier, facts }), job);

module.exports = { answerTable, openNeeds, requiredGaps, advertTerms, cvLines, textLines, findIn, scriptOf, canCompare };
