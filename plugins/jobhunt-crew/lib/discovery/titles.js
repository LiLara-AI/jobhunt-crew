'use strict';

/**
 * JobHunt Crew — Titles
 *
 * Widens the user's job titles with real synonyms in the languages of the target
 * countries, and tells whether an advert's title is the same kind of work and level.
 * Labels come from the EU occupation list (ESCO) plus data/title-synonyms.json.
 *
 * @module lib/discovery/titles
 */

const { fold, readPacked } = require('./places');

// ISCO-08 prefix -> field. The longest prefix wins.
const FIELD_BY_ISCO = {
  25: 'software', 35: 'software', 133: 'software', 21: 'engineering', 211: 'science', 212: 'science', 213: 'science', 216: 'design', 2161: 'engineering', 2165: 'engineering',
  31: 'engineering', 312: 'trades', 313: 'trades', 314: 'science', 315: 'logistics', 22: 'health', 32: 'health', 53: 'health', 5311: 'education', 5312: 'education', 134: 'health', 1345: 'education',
  23: 'education', 24: 'management', 241: 'finance', 242: 'management', 2423: 'hr', 2424: 'hr', 243: 'marketing', 2433: 'sales', 2434: 'sales', 33: 'admin', 331: 'finance', 332: 'sales', 3323: 'logistics', 3331: 'logistics', 3333: 'hr', 335: 'government', 334: 'admin',
  26: 'legal', 262: 'education', 263: 'science', 2635: 'social', 264: 'media', 265: 'media', 341: 'social', 3411: 'legal', 342: 'sport', 343: 'media', 3434: 'hospitality',
  11: 'management', 12: 'management', 1211: 'finance', 1212: 'hr', 1221: 'sales', 1222: 'marketing', 13: 'management', 131: 'agriculture', 132: 'engineering', 1324: 'logistics', 14: 'management', 141: 'hospitality', 142: 'sales',
  41: 'admin', 42: 'admin', 421: 'finance', 4222: 'support', 4225: 'support', 4227: 'support', 422: 'support', 4226: 'admin', 4221: 'hospitality', 4224: 'hospitality', 43: 'finance', 432: 'logistics', 4311: 'finance', 44: 'admin',
  51: 'hospitality', 5111: 'logistics', 514: 'beauty', 515: 'hospitality', 516: 'social', 52: 'sales', 5244: 'support', 5246: 'hospitality', 54: 'security', 6: 'agriculture', 7: 'trades', 751: 'manufacturing', 81: 'manufacturing', 82: 'manufacturing', 83: 'logistics',
  91: 'cleaning', 92: 'agriculture', 93: 'manufacturing', 933: 'logistics', 931: 'trades', 94: 'hospitality', 95: 'sales', 96: 'cleaning', 3112: 'engineering', 3119: 'engineering', 2263: 'safety', 3257: 'safety', 2149: 'engineering'
};

// Nouns that name a post but not the kind of work.
const GENERIC = new Set(('engineer developer manager specialist agent representative associate officer executive lead leader supervisor coordinator assistant consultant advisor adviser administrator analyst technician operator expert head director chief staff member worker professional ' +
  'team senior junior principal clerk general controller designer partner trainer trainee intern ' +
  'ingenieur entwickler leiter mitarbeiter spezialist berater sachbearbeiter fachkraft techniker referent teamleiter ' +
  'equipe ingenieur responsable charge chargee technicien conseiller assistant assistante directeur gestionnaire consultant ' +
  'ingeniero gerente jefe tecnico especialista asistente auxiliar analista coordinador supervisor desarrollador agente asesor director ' +
  'مهندس مدير اخصايي اخصائي مسوول مسؤول مشرف مساعد منسق فني قايد قائد فريق موظف ممثل محلل خبير رييس رئيس عام عامه مندوب مستشار اول').split(' ').map(fold));

const NOISE = new Set(('m w d f x h div mwd fmd gn all genders gender alle geschlechter the of for and or und oder et ou de la le les du des d l en y e o a an in im am at to with mit avec con para por i ds do da dos ' +
  'innen job jobs vacancy hiring urgent urgently required needed wanted new nuevo neu ab sofort full part time fulltime parttime vollzeit teilzeit cdi cdd temps plein remote hybrid onsite').split(' '));

const LEVELS = [
  [7, /\b(?:vp|svp|evp|vice president|president|c[eftoim]o|chief \w+ officer|geschaftsfuhrer|directeur general|director general)\b|نايب رييس|نائب رئيس|الرييس التنفيذي|رئيس تنفيذي/],
  [6, /\b(?:director|head of|direktor|directeur|directrice|global head)\b|مدير عام|مدير اداره/],
  [4, /\b(?:assistant manager|deputy manager|team ?lead(?:er)?|tech lead|lead|leader|supervisor|foreman|principal|staff (?:software )?engineer|teamleiter(?:in)?|gruppenleiter|schichtleiter|superviseur|chef(?:fe)? d equipe|responsable d equipe|chef de quai|jefe de equipo|charge nurse|shift manager)\b|قايد|قائد|مشرف/],
  [5, /\b(?:manager|leiter(?:in)?|responsable|gerente|jefe|chief|head|kierownik|manageress)\b|leiter\b|مدير|رييس|رئيس/],
  [0, /\b(?:intern|internship|trainee|traineeship|apprentice(?:ship)?|working student|werkstudent(?:in)?|praktik(?:um|ant|antin)|ausbildung|auszubildende[rn]?|azubi|stage|stagiaire|alternance|alternant|becari[oa]|practicas|estagio|tirocinio|graduate programme?|tamheer)\b|متدرب|تدريب|تمهير/],
  [1, /\b(?:junior|jr|entry level|berufseinsteiger|debutant)\b|مبتد/],
  [3, /\b(?:senior|sr|snr|experienced|expert)\b|(?<=\s)اولى?(?=\s|$)/]
];
const LEVEL_NAMES = ['a trainee or internship post', 'a junior post', 'a post without staff to lead', 'a senior post', 'a team-lead post', 'a manager post', 'a director post', 'a top executive post'];
// "Operations" is said of every trade. These words in a title mean a trade of its own, with its own career.
const TRADE_RE = /\b(?:security|patrols?|utilities|electrical|electromechanical|water|waste ?water|fire|life safety|parks|green spaces|landscap\w*|ict|it|network|cyber|cloud|devops|salesforce|revenue|nursing|clinical|medical|hospital|pharmacy|laborator\w*|flight|airport|ramp|marine|vessel|port|rail|metro|f ?b|food|beverage|kitchen|culinary|housekeeping|hotel|treasury|finance|financial|legal|talent|people|hr|power|plant|refinery|drilling|mining|hvac|facilit(?:y|ies)|maintenance|warehouse|supply chain|game|ad|school|academic|studio|data ?cent(?:er|re)|broadcast|construction)\b|امن|كهربا\S*|صيانه|مستودع\S*/;
// Said of a post with no people to lead. Too common in manager-level searches to rule out there, never a director's post.
const SUPPORT_POST_RE = /\b(?:(?:coordinator|specialist|administrator|analyst|officer)s?|executive assistant|koordinator(?:in)?|spezialist(?:in)?|coordinateur|coordinatrice|coordinador|especialista)\b|منسق|اخصايي|أخصائي/;
const NO_STAFF_RE = /\b(?:(?:agent|representative|clerk|advisor|adviser|cashier|assistant|receptionist|operator|associate)s?|mitarbeiter(?:in)?|conseiller|technicien(?:ne)?|operateur|operatrice|preparat(?:eur|rice)|receptionnaire|employee?|cariste|magasinier|teleoperador|agente|asesor)\b|موظف|ممثل|وكيل/;

const BOSS_RE = /\b(?:(?:cluster |regional |group |country |branch )?general manager|managing director|(?:country|regional) (?:manager|director|head)|director general|geschaftsfuhrer(?:in)?|directeur general)\b|مدير عام|المدير العام|مدير اقليمي/;

/** Ladder position named in a title (0 trainee ... 7 executive), or null when it names none. */
function levelOf(title) {
  const text = fold(title);
  const hit = LEVELS.find(([, re]) => re.test(text));
  return hit ? hit[0] : null;
}

// In French a "chef" leads a team, a site or a project. Only in a kitchen or a dining room is it the job itself.
const CHEF_RE = /\bchef(?:fe|\.fe|·fe|\(fe\))?s? (?=d['’ ]|de |du |des )(?!d[eu]s? (?:cuisine|partie|rang|salle|bar)\b)/gi;

function tokensOf(title) {
  return fold(String(title || '').replace(CHEF_RE, 'responsable ').replace(/back[\s-]end/gi, 'backend').replace(/front[\s-]end/gi, 'frontend').replace(/full[\s-]stack/gi, 'fullstack').replace(/\bcentre\b/gi, 'center').replace(/call ?center/gi, 'call center').replace(/\bhelp ?desk\b/gi, 'helpdesk').replace(/\.net\b/gi, ' net').replace(/\bCX\b/g, 'customer experience').replace(/\bend[ -]user experience\b/gi, 'customer experience').replace(/\b(employee|learning|developer) experience\b/gi, '$1 staffjourney').replace(/(^|\s)المستفيدين(?=\s|$)/g, '$1العملاء').replace(/\boperational (excellence|readiness|performance|efficiency|improvement)\b/gi, 'operations $1').replace(/\bclient (services?|support|care|experience|success)\b/gi, 'customer $1').replace(/\baccount (executive|manager|director)\b/gi, 'accountsales $1').replace(/\bCOO\b/g, 'chief operating officer'))
    .split(' ')
    // "المدير الأول لتجربة العملاء وتحليلات السوق": "for" and "and" are written onto the word.
    .map(t => (/^(?:لل|ل)(?=(?:عمليات|تجرب|خدم|مبيع|تسويق|موارد|مشاريع|شؤون|شوون|تطوير|قطاع|اداره|نقل|سلسله|رعايه|عنايه|مشتريات|حسابات|ماليه|تشغيل|صيانه|جوده))/.test(t) ? t.replace(/^(?:لل|ل)/, '') : t))
    .map(t => (/^و(?=(?:عمليات|تجرب|خدم|مبيع|تسويق|تطوير|تحليلات|تشغيل|اداره|رعايه|عنايه))/.test(t) ? t.slice(1) : t))
    .map(t => (/^ال[\u0600-\u06ff]{3,}$/.test(t) ? t.slice(2) : t))
    .filter(t => t && !NOISE.has(t));
}

const ENDINGS = new Set(['s', 'es', 'e', 'n', 'en', 'in', 'innen', 'er', 'r', 'a', 'as', 'o', 'os', 'i', 'ere', 'ين', 'ون', 'ات', 'ه']);
/** "Buchhalterin" and "Finanzbuchhalter" are both a "Buchhalter"; "nursery" is not a "nurse". */
function sameWord(wanted, found) {
  if (wanted === found) return true;
  if (wanted.length >= 4 && found.startsWith(wanted) && ENDINGS.has(found.slice(wanted.length))) return true;
  if (found.length >= 4 && wanted.startsWith(found) && ENDINGS.has(wanted.slice(found.length))) return true;
  return wanted.length >= 7 && found.length > wanted.length && !GENERIC.has(wanted) && (found.endsWith(wanted) || found.endsWith(`${wanted}in`));
}

function fieldOfIsco(code) {
  const digits = String(code).replace(/\D.*$/, '');
  for (let n = 4; n > 0; n--) if (FIELD_BY_ISCO[digits.slice(0, n)]) return FIELD_BY_ISCO[digits.slice(0, n)];
  return 'other';
}

let allGroups = null;
function loadGroups() {
  if (allGroups) return allGroups;
  const groups = require('./data/title-synonyms.json').groups.map(({ field, ...labels }) => ({ field, labels, name: labels.en[0], everyday: true }));
  for (const [code, uri, labels] of readPacked('occupations.json.gz')) {
    groups.push({ field: fieldOfIsco(code), labels, name: (labels.en || Object.values(labels)[0])[0], uri, isco: String(code).slice(0, 4) });
  }
  allGroups = groups;
  return groups;
}

const indexes = new Map();
/** Index of known titles in the given languages: first letters of a word -> terms. Reading 18 languages takes seconds, 3 take a moment. */
function loadCatalog(languages = null) {
  const cacheKey = languages ? [...languages].sort().join() : 'all';
  if (indexes.has(cacheKey)) return indexes.get(cacheKey);
  const groups = loadGroups();
  const byToken = new Map();
  groups.forEach((group, g) => {
    const seen = new Set();
    for (const [lang, list] of Object.entries(group.labels)) {
      if (languages && !languages.includes(lang)) continue;
      list.forEach((label, position) => {
        const tokens = [...new Set(tokensOf(label))];
        const key = tokens.slice().sort().join(' ');
        const core = tokens.filter(t => !GENERIC.has(t));
        if (core.length === 0 || tokens.length > 5 || seen.has(key)) return;
        seen.add(key);
        const term = { group: g, tokens, core, label, main: group.everyday || position === 0, everyday: Boolean(group.everyday) };
        // Filed under its first four letters so inflected forms still meet.
        const stem = core[0].slice(0, 4);
        if (!byToken.has(stem)) byToken.set(stem, []);
        byToken.get(stem).push(term);
      });
    }
  });
  const built = { groups, byToken };
  indexes.set(cacheKey, built);
  return built;
}

const covers = (termTokens, titleTokens) => termTokens.every(t => titleTokens.some(x => sameWord(t, x)));

/** Known jobs named inside a title, strongest first. With `part` = 'core' the general noun may differ ("... team leader" / "... supervisor"). */
function jobsNamedIn(titleTokens, languages, part = 'tokens') {
  const { byToken } = loadCatalog(languages);
  const hits = [];
  const looked = new Set();
  for (const token of titleTokens) {
    const stem = token.slice(0, 4);
    if (looked.has(stem)) continue;
    looked.add(stem);
    for (const term of byToken.get(stem) || []) if (covers(term[part], titleTokens)) hits.push(term);
  }
  return hits.sort((a, b) => b.tokens.length - a.tokens.length || b.core.length - a.core.length || Number(b.everyday) - Number(a.everyday) || Number(b.main) - Number(a.main));
}

/** Broad field of an advert title ("finance", "health", ...), or null when nothing in it is known. */
function fieldOf(title, languages = null) {
  const hit = jobsNamedIn([...new Set(tokensOf(title))], languages)[0];
  return hit ? loadGroups()[hit.group].field : null;
}

/**
 * @param {string[]} titles - the user's target titles, any language
 * @param {string[]} languages - advert languages to cover, e.g. ['en', 'de']
 * @param {string[]} [extra] - titles the assistant adds from its own knowledge
 */
function widenTitles(titles, languages, extra = []) {
  const groups = loadGroups();
  // The user may write a title in a language other than the target country's.
  const reading = [...new Set([...languages, 'en', ...(titles.some(t => /[^\x00-\x7f]/.test(t)) ? ['ar', 'de', 'fr', 'es'] : [])])];
  const chosen = new Set();
  const unknown = [];
  for (const title of titles) {
    const tokens = [...new Set(tokensOf(title))];
    const hits = jobsNamedIn(tokens, reading);
    // The whole title; else a job with the same subject at the same level; else the longest known job inside it.
    let best = hits.filter(h => h.tokens.length === tokens.length);
    if (best.length === 0) {
      const core = tokens.filter(t => !GENERIC.has(t));
      const level = levelOf(title);
      const near = l => (level === null || l === null ? level === l : Math.abs(level - l) <= 1);
      // A side label with another noun is two steps away: "product developer" also sits under a footwear manager.
      best = jobsNamedIn(tokens, reading, 'core').filter(h => h.main && h.core.length === core.length && near(levelOf(h.label)));
      if (best.length === 0) best = hits.filter(h => h.core.length === core.length);
      if (best.length === 0) {
        // Only part of the title is known: use it, and let the assistant add the right words.
        unknown.push(title);
        best = hits.filter(h => h.main && h.tokens.length > 1 && h.tokens.length === hits[0].tokens.length);
        // "صيدلي مستشفى" is still a pharmacist.
        if (best.length === 0) best = hits.filter(h => h.everyday && h.tokens.length === 1 && h.core.length === 1);
      }
    }
    // A side label of an official job is a loose link: "accountant" also sits under "budget manager".
    const main = best.filter(h => h.main);
    for (const hit of (main.length > 0 ? main : best.slice(0, 2))) chosen.add(hit.group);
  }

  const seen = new Set();
  const terms = [];
  const add = (text, lang, from) => {
    const key = fold(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    const tokens = [...new Set(tokensOf(text))];
    terms.push({ text, lang, from, tokens, core: tokens.filter(t => !GENERIC.has(t)) });
  };
  titles.forEach(t => add(t, null, 'user'));
  extra.forEach(t => add(t, null, 'assistant'));
  const groupList = [...chosen].map(g => groups[g]).sort((a, b) => Number(Boolean(b.everyday)) - Number(Boolean(a.everyday)));
  const localFirst = [...languages.filter(l => l !== 'en'), 'en'];
  // Labels that share the user's own words lead: "procurement manager" before "logistics coordinator".
  const ownWords = new Set(terms.flatMap(t => t.core));
  const shares = label => (tokensOf(label).some(t => ownWords.has(t)) ? 0 : 1);
  for (const lang of localFirst) for (const g of groupList) for (const label of (g.labels[lang] || []).slice().sort((a, b) => shares(a) - shares(b))) if (tokensOf(label).some(t => !GENERIC.has(t))) add(label, lang, g.everyday ? 'everyday' : 'official');

  // The user's own titles are English when the English lists know them.
  const english = titles.some(title => { const own = [...new Set(tokensOf(title))]; return groupList.some(g => (g.labels.en || []).some(l => covers(tokensOf(l), own) && tokensOf(l).some(x => !GENERIC.has(x)))); });
  const named = titles.map(levelOf);
  // "Teacher" and "Head of Science" together: what lies between the two fits as well.
  const levels = named.some(l => l !== null) ? named.map(l => (l === null ? 3 : l)) : [];
  return {
    terms, english, groups: [...chosen], unknown, languages: [...new Set(['en', ...languages])],
    fields: [...new Set(groupList.map(g => g.field))],
    occupations: groupList.filter(g => g.uri).map(g => ({ name: g.name, uri: g.uri })),
    level: levels.length > 0 ? { min: Math.min(...levels), max: Math.max(...levels) } : null
  };
}

/** A "specialist" or a "clerk" names no rung, but it is none that a person who leads others is looking for. */
function supportLevel(title, target) {
  const text = fold(title);
  return (target.min >= 4 && NO_STAFF_RE.test(text)) || (target.min >= 6 && SUPPORT_POST_RE.test(text)) ? 2 : null;
}

/** Search words for sources that take a free-text query: the user's own first, then each language in turn. */
function searchTerms(widened, languages, max = 12) {
  const own = widened.terms.filter(t => t.from === 'user' || t.from === 'assistant');
  // A director's search does not spend its few words on "operations supervisor".
  const inReach = t => {
    if (!widened.level) return true;
    const level = levelOf(t.text) === null ? supportLevel(t.text, widened.level) : levelOf(t.text);
    return level === null || (level >= widened.level.min - 1 && level <= widened.level.max + 1);
  };
  // Someone with a dozen English titles lacks the Arabic ones, not a thirteenth.
  const enough = own.length >= max;
  const queues = (enough ? [...languages].sort((a, b) => (a === 'en') - (b === 'en')) : languages).map(lang => (lang === 'en' ? widened.terms.filter(t => t.lang === lang && t.tokens.length <= 4 && inReach(t)) : localTitles(widened, lang, max).map(text => ({ text }))));
  const out = own.map(t => t.text);
  out.push(...boardTitles(out, 6).filter(t => own.length > 1 || !LEADS_RE.test(t)));
  // The shared root ("customer service") finds the adverts whose last word nobody guessed.
  const roots = {};
  for (const t of widened.terms) if (t.lang === 'en' && t.core.length >= 2) { const k = t.core.join(' '); roots[k] = (roots[k] || 0) + 1; }
  if (!enough) out.push(...Object.entries(roots).filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k));
  if (enough) out.push(...queues.flatMap(q => q.map(t => t.text)));
  else for (let i = 0; queues.some(q => q.length > i); i++) for (const q of queues) if (q[i]) out.push(q[i].text);
  const seen = new Set();
  return out.filter(t => { const k = fold(t); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, Math.max(max, own.length + 12)); // many titles of their own still leave room for the other languages
}

// "Director of Operations", "Head of Operations", "VP Operations", "Operations Director": all lead operations.
const LEADS_RE = /^(?:global |group |regional |senior )?(?:(?:head|director|vp|svp|vice president) of|vp|svp) (?:the )?(.+)$|^(?!(?:managing|executive|creative|art|medical|clinical|nursing|music|funeral|regional|country|general|account) )(.+?) (?:director|head)$/i;

/**
 * The titles as employers write them most, for boards that look for the very words: "Operations Manager" brings 29
 * adverts where "Director of Operations" brings one, directors' posts among them. Each subject first as a manager's post,
 * then as a director's, then the user's own wording.
 */
function boardTitles(titles, max = 8) {
  const forms = bySubject([...new Set((titles || []).map(String))]).map(title => {
    const m = LEADS_RE.exec(title.trim());
    const subject = m && (m[1] || m[2]).trim();
    // A head of science teaches.
    if (!subject || tokensOf(subject).every(t => GENERIC.has(t)) || subjectsOf(title).length > 0 || /\b(?:year|school|department|faculty|stage)\b/i.test(subject)) return { first: title, own: title };
    return { first: `${subject} Manager`, second: `${subject} Director`, third: `Head of ${subject}`, own: title };
  });
  const seen = new Set();
  // Boards that look for the very words file "Head of Operations" apart from both others.
  const firsts = new Set();
  const subjects = forms.filter(f => !firsts.has(fold(f.first)) && firsts.add(fold(f.first)));
  const few = max > 6 ? Math.floor(max / 2) : Math.ceil(max * 2 / 3);
  const some = Math.ceil((max - few) / 2);
  const wanted = [...subjects.slice(0, few).map(f => f.first), ...subjects.slice(0, some).map(f => f.second), ...subjects.slice(0, max - few - some).map(f => f.third), ...subjects.slice(few).map(f => f.first), ...forms.map(f => f.second), ...forms.map(f => f.third), ...forms.map(f => f.own)].filter(Boolean);
  return wanted.filter(t => { const k = fold(t); return !seen.has(k) && seen.add(k); }).slice(0, max);
}

/**
 * The words that make a title on a board worth handing over in full, as the source of a pattern for a title in small
 * letters without accents (see pageScript).
 * Everything else on the page comes back as its bare title, so that a page costs few words and nothing is hidden.
 */
function wantedWords(plan) {
  const languages = ['en', ...Object.keys(plan.local || {})];
  const { terms } = widenTitles([...(plan.titles || []), ...(plan.also || [])], languages);
  const words = new Set();
  for (const t of terms) if (t.from !== 'official' && (!t.lang || languages.includes(t.lang))) for (const w of t.core) if (!/^(?:vice|president|centre|center)$/.test(w)) words.add(w.slice(0, 6));
  // The page writes Arabic letters in all their forms.
  const loose = w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ا/g, '[اأإآ]').replace(/ي/g, '[يى]').replace(/ه$/, '[هة]').replace(/و/g, '[وؤ]');
  const boss = terms.some(t => t.from === 'user' && BOSS_RE.test(fold(t.text))) ? ['general manager', 'managing director', 'director general', '(?:country|regional) (?:manager|director|head)', 'مدير عام', 'المدير العام'] : [];
  // "HR" and "QA" stand alone; inside other words they mean nothing.
  const edged = w => (w.length < 4 && /^[a-z]+$/.test(w) ? `(?<![a-z])${w}(?![a-z])` : loose(w));
  const own = terms.filter(t => t.from === 'user' || t.from === 'assistant').map(t => loose(fold(t.text)));
  if (words.has('custom') && words.has('experi')) own.push('(?<![a-z])cx(?![a-z])', 'مستفيدين');
  return [...new Set([...[...words].slice(0, 120).map(edged), ...boss, ...own])].join('|');
}

/** "محاسب أول" -> "Senior Accountant": the English wording for boards that read English alone, or '' when unknown. */
function englishTitle(title) {
  const names = widenTitles([title], ['en']).terms.filter(t => t.lang === 'en' && t.from === 'everyday').map(t => t.text);
  if (names.length === 0) return '';
  const level = levelOf(title);
  const same = level === null ? null : names.find(n => levelOf(n) === level);
  const best = same || (level === 3 ? `senior ${names.find(n => levelOf(n) === null) || names[0]}` : names[0]);
  return best.replace(/(?<![\p{L}])\p{Ll}/gu, c => c.toUpperCase());
}

/** The wanted jobs in one of the country's languages: each kind of work once, those at the wanted level first. */
function localTitles(widened, lang, max = 4) {
  const min = widened.level ? widened.level.min : 0;
  const rows = widened.terms.filter(t => t.lang === lang && t.tokens.length <= 4);
  const level = t => { const l = levelOf(t.text); return l === null ? min : l; };
  const fits = rows.filter(t => level(t) >= Math.min(min, 5));
  return mainTitles([...fits, ...rows.filter(t => !fits.includes(t) && level(t) >= min - 1)].map(t => t.text), max);
}

/**
 * The titles to ask a board for when it takes one at a time: each kind of work once before any twice.
 * Someone who wants "Head of CX", "VP CX" and "Head of Operations" must not get two searches for CX and none for operations.
 */
function mainTitles(titles, max = 6) {
  const all = [...new Set((titles || []).map(String))];
  return all.length <= max ? all : bySubject(all).slice(0, max);
}

function bySubject(all) {
  const subject = title => { const t = tokensOf(title); const core = t.filter(w => !GENERIC.has(w)); return core.length > 0 ? core : t; };
  const rows = all.map(title => ({ title, core: subject(title) }));
  const seen = [];
  const again = [];
  // "Fleet operations" is mostly found by "operations", so it waits until every other subject had its turn.
  const inside = (a, b) => a.length > b.length && b.every(w => a.includes(w));
  const narrow = [];
  for (const r of rows) {
    if (seen.some(s => s.core.join(' ') === r.core.join(' ')) || narrow.some(s => s.core.join(' ') === r.core.join(' '))) again.push(r);
    else if (rows.some(o => inside(r.core, o.core))) narrow.push(r);
    else seen.push(r);
  }
  return [...seen, ...narrow, ...again].map(r => r.title);
}

/**
 * Is this advert the same kind of work, at a level the user could take?
 * @returns {{fit: 'yes'|'check'|'no', why: string}}
 */
function matchTitle(jobTitle, widened, targetLevel = null) {
  const tokens = [...new Set(tokensOf(jobTitle))];
  if (tokens.length === 0) return { fit: 'check', why: 'the advert has no readable title' };
  // "General Manager" and its like name no trade: whoever runs whole businesses reads what this one does.
  const boss = BOSS_RE.test(fold(jobTitle)) && widened.terms.some(t => t.from === 'user' && BOSS_RE.test(fold(t.text))) ? { fit: 'check', why: 'a general-management post, see what the business does' } : null;
  if (tokens.every(t => GENERIC.has(t))) {
    // "Team Leader" may be the user's post when they look for "Customer Care Team Leader"; "Head of" alone is not a nurse.
    const mineToo = new Set(widened.terms.filter(t => t.from === 'user').flatMap(t => t.tokens));
    if (boss) return boss;
    return tokens.some(t => mineToo.has(t)) ? { fit: 'check', why: 'the title does not say what kind of work it is' } : { fit: 'no', why: 'another kind of work' };
  }
  const groups = loadGroups();
  const mine = new Set(widened.groups);
  const isMyTerm = t => widened.terms.some(m => m.tokens.length === t.tokens.length && covers(m.tokens, t.tokens));

  let full = null;
  let partial = null;
  for (const term of widened.terms) {
    if (term.tokens.length === 0) continue;
    if (covers(term.tokens, tokens)) { if (!full || term.tokens.length > full.tokens.length) full = term; }
    else if (term.core.length > 0 && covers(term.core, tokens) && (!partial || term.core.length > partial.core.length)) partial = term;
  }
  // A title of generic words only ("Manager") cannot prove the kind of work.
  const strength = full && full.core.length > 0 ? full.tokens.length : 0;
  const rival = jobsNamedIn(tokens, widened.languages).find(t => !mine.has(t.group) && !(full && t.tokens.length <= full.tokens.length && covers(t.tokens, full.tokens)) && !isMyTerm(t));
  const rivalField = rival ? groups[rival.group].field : null;
  const sameField = rivalField && widened.fields.includes(rivalField);
  const other = rival ? `another kind of work (${rival.label})` : 'another kind of work';

  let kind;
  if (strength > 0) {
    // In the same field an equal second job is an extra ("Backend (AI)"), and a longer one that contains ours a speciality.
    const inside = rival && covers(full.core, rival.tokens);
    // Found through a synonym only ("project engineer" for a civil engineer), a second trade in the title raises a doubt.
    const ownSubject = widened.terms.some(t => t.from === 'user' && t.core.some(c => full.core.some(x => sameWord(c, x))));
    // "Rental Operations Manager" names the operations manager outright; "rental manager" is only read across it.
    const inOneGo = words => { const at = tokens.findIndex((_, i) => words.every((w, k) => tokens[i + k] && sameWord(w, tokens[i + k]))); return at >= 0; };
    const ours = Boolean(rival) && ownSubject && inOneGo(full.tokens) && !inOneGo(rival.tokens);
    const onlyOurs = Boolean(rival) && ownSubject && rival.core.length > 0 && rival.core.every(c => full.core.some(x => sameWord(x, c)));
    if (!rival || onlyOurs || rival.tokens.length < strength || (ours && rival.tokens.length === strength) || (sameField && (inside || (ownSubject && rival.tokens.length === strength)))) kind = { fit: 'yes', why: '' };
    else if (sameField || rival.tokens.length === strength) kind = { fit: 'check', why: `may be a different job (${rival.label})` };
    else kind = { fit: 'no', why: other };
  } else if (partial && partial.core.length >= 2) {
    // "Customer Service Director" stands in another list than "Head of Customer Service", and is the same work.
    const sameSubject = rival && partial.from === 'user' && rival.core.length > 0 && rival.core.every(c => partial.core.some(x => sameWord(x, c)));
    kind = rival && !sameField && !sameSubject && rival.tokens.length >= partial.core.length ? { fit: 'no', why: other } : { fit: 'yes', why: '' };
  } else if (rival && widened.terms.some(t => t.from === 'user' && t.core.length > 0 && t.core.length === rival.core.length && covers(t.core, rival.core))) {
    // Same subject, another noun: "payroll administrator" for a "payroll specialist".
    kind = { fit: 'check', why: `close title (${rival.label})` };
  } else if (partial) {
    const inOwnTitle = widened.terms.some(t => t.from === 'user' && t.core.length === 1 && covers(t.core, tokens));
    kind = rival && !sameField && !(inOwnTitle && rival.tokens.length === 1) ? { fit: 'no', why: other } : { fit: 'check', why: 'similar title, read it to be sure' };
  } else if (rival && (widened.groups.some(g => related(groups[g], groups[rival.group]) && (!BROAD_ISCO.has(groups[rival.group].isco) || sharesSubject(rival, widened))) ||
      (sameField && widened.terms.some(t => t.from === 'user' && t.core.some(c => rival.core.some(x => sameWord(c, x))))))) {
    kind = { fit: 'check', why: `related job (${rival.label})` };
  } else {
    kind = { fit: 'no', why: other };
  }
  if (kind.fit === 'no' && boss) return boss;
  const trade = kind.fit === 'yes' ? foreignTrade(jobTitle, widened) : '';
  // The official list files the auditor under the accountant. Without a word in common it is a neighbour, not the same job.
  if (kind.fit === 'yes' && full && full.from === 'official' && full.lang === 'en' && widened.english && !full.core.some(c => widened.terms.some(t => t.from === 'user' && t.core.some(x => x.slice(0, 6) === c.slice(0, 6))))) kind = { fit: 'check', why: `close title (${full.text})` };
  if (trade) kind = { fit: 'check', why: `operations of another trade (${trade})` };
  const subject = compareSubject(jobTitle, widened);
  if (subject === 'other') return { fit: 'no', why: 'another subject or school post' };
  if (subject === 'close' && !outsideCraft(jobTitle, widened)) kind = { fit: 'check', why: 'a neighbouring subject, read it to be sure' };
  if (subject === 'open' && kind.fit === 'yes') kind = { fit: 'check', why: 'the subject is not stated' };
  if (kind.fit === 'check' && outsideCraft(jobTitle, widened)) kind = { fit: 'no', why: other };
  if (kind.fit === 'no') return kind;

  const target = targetLevel === null ? widened.level : { min: targetLevel, max: targetLevel };
  let level = levelOf(jobTitle);
  if (level === null && target) level = supportLevel(jobTitle, target);
  if (level === null && target && target.min === 5 && SUPPORT_POST_RE.test(fold(jobTitle)) && kind.fit === 'yes') return { fit: 'check', why: 'may be a post without staff to lead' };
  if (level === null) return kind;
  if (!target) return level === 0 || (level >= 5 && !(full && levelOf(full.text) === level)) ? { fit: 'check', why: LEVEL_NAMES[level] } : kind;
  if (level - target.max >= 2 || target.min - level >= 2) return { fit: 'no', why: `${LEVEL_NAMES[level]}, not your level` };
  return kind;
}

// Crafts whose titles lean on a word many other jobs use: "science" in "science teacher", "product" in "product designer".
const CRAFTS = {
  education: /teach|tutor|lectur|school|secondary|primary|key stage|\bks ?\d|gcse|\ba level|\bqts\b|\bect\b|\bsend?\b|academ|head of|second in|curriculum|faculty|instruct|educat|lehr|profes|enseign|docent|maestr|leerkracht|leraar|larare|laerer|nauczyciel|opettaj|معلم|مدرس|تعليم|تدريس/,
  design: /design|\bux|\bui\b|user experience|user interface|interact|gestalt|gra(?:ph|f)i|creativ|creatif|illustrat|art director|interior|decorat|brand|stylis|ontwerp|vormgev|disen|formgiv|projektant|مصمم|تصميم/
};
/** True when the user's work is one such craft and the advert's title never names it. */
function outsideCraft(jobTitle, widened) {
  const craft = widened.fields.length === 1 && CRAFTS[widened.fields[0]];
  return Boolean(craft) && !craft.test(fold(jobTitle));
}

/** "Director, Security Operations" for someone who runs customer operations: the trade named in the title, or ''. */
function foreignTrade(jobTitle, widened) {
  const text = fold(jobTitle).replace(/ & /g, ' ');
  if (!/\boperations?\b|عمليات|تشغيل/.test(text)) return '';
  const own = widened.terms.filter(t => t.from === 'user' || t.from === 'assistant').map(t => fold(t.text)).join(' ; ');
  if (!/\boperations?\b|عمليات|تشغيل/.test(own)) return '';
  const hit = text.match(TRADE_RE);
  return hit && !own.includes(hit[0]) ? hit[0].replace(/^f ?b$/, 'F&B') : '';
}

// What a teaching post is for. Sciences stand together: schools advertise one teacher under any of these names.
const SUBJECTS = {
  science: /\b(?:sciences?|physics|chemistry|biology|stem)\b|naturwissenschaft|physique|chimie|biologie|علوم|فيزياء|كيمياء|احياء/, maths: /\b(?:maths?|mathematics|numeracy|mathe|mathematik|mathematiques|matematicas?)\b|رياضيات/,
  english: /\b(?:english|literacy|esl|efl|eal|ell|esol|tefl|englisch|anglais|ingles)\b|انجليزي/, languages: /\b(?:mfl|languages?|french|spanish|german|mandarin|chinese|arabic|italian|latin|urdu)\b|عربي|فرنسي/,
  computing: /\b(?:computing|computer|computers|ict|it|coding)\b|حاسب/, humanities: /\b(?:humanities|history|geography|religious|re|rs|philosophy|sociology|psychology|politics|citizenship|pshe|pshce|law|criminology|social studies)\b|تاريخ|جغرافيا|اسلامي/,
  arts: /\b(?:arts?|music|drama|dance|media|photography|textiles)\b|موسيقي|فنيه/, sport: /\b(?:pe|physical education|sports?|swim|swimming)\b|رياضه|بدنيه/, business: /\b(?:business|economics|accounting|enterprise)\b/,
  technology: /\b(?:technology|dt|food|engineering|construction|plumbing|electrical|hair|beauty|catering)\b/,
  primary: /\b(?:primary|ks1|ks2|eyfs|early years|nursery|reception|preschool|kindergarten|toddler|montessori|class ?teacher|classroom teacher|elementary|year [1-6]|[1-5](?:st|nd|rd|th) grade)\b|ابتدايي|روضه/, headship: /\b(?:head ?teacher|head ?master|head ?mistress|principal)\b/
};
const subjectsOf = title => {
  const text = fold(title).replace(/\b(?:computer|sports?|social|food) sciences?\b/g, m => m.split(' ')[0]);
  return Object.keys(SUBJECTS).filter(s => SUBJECTS[s].test(text));
};

/** A teacher is hired for a subject: "Teacher of Spanish" is not the science teacher's post, "Teacher of Physics" may well be. */
function compareSubject(jobTitle, widened) {
  if (!widened.fields.includes('education')) return '';
  const own = widened.terms.filter(t => t.from !== 'everyday' && t.from !== 'official');
  const wanted = new Set(own.flatMap(t => subjectsOf(t.text)));
  if (wanted.size === 0) return '';
  const named = subjectsOf(jobTitle);
  if (named.length === 0) return 'open';
  if (!named.some(s => wanted.has(s))) return 'other';
  return own.some(t => t.core.length > 0 && covers(t.core, [...new Set(tokensOf(jobTitle))])) ? '' : 'close';
}

// Official groups that hold very different jobs: "marketing professionals" has both the copywriter and the customer experience manager.
const BROAD_ISCO = new Set(['1112', '1120', '1213', '1219', '1221', '1222', '1324', '1349', '1439', '2421', '2422', '2431', '3339', '3343', '4110']);
const sharesSubject = (rival, widened) => widened.terms.some(t => t.from === 'user' && t.core.some(c => rival.core.some(x => sameWord(c, x))));

/** Two known jobs an employer would call neighbours: two shared everyday titles, or the same official group. */
function related(a, b) {
  if (a.isco && b.isco) return a.isco === b.isco;
  if (a.field !== b.field || !a.labels.en || !b.labels.en) return false;
  const names = new Set(a.labels.en.map(fold));
  return b.labels.en.filter(l => names.has(fold(l))).length >= 2;
}

module.exports = { levelOf, tokensOf, fieldOf, widenTitles, searchTerms, mainTitles, boardTitles, englishTitle, localTitles, wantedWords, matchTitle, LEVEL_NAMES };
