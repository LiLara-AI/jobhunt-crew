'use strict';

/**
 * JobHunt Crew — Which format fits this person
 *
 * Reads the real career (years, jobs, level, field, breaks, a change of field) and the country of
 * the job, and decides the look, the pages, the order of the sections and the room each job gets.
 * A wish of the user always wins. Nothing here removes a word from a CV.
 *
 * @module lib/honest-cv/cv-format
 */

const { parseDate, contentStems, stripTags } = require('./fact-check');
const { resolvePlace, countryCode } = require('../discovery/places');
const { readTerms } = require('./same-terms');
const { resolvePageLengthPolicy } = require('./page-length-policy');

const words = list => new RegExp(`(?<![\\p{L}])(?:${list})(?![\\p{L}])`, 'iu');

const EXECUTIVE_RE = words('ceo|cto|cfo|coo|cio|ciso|cpo|cmo|chro|[se]?vp|vice[ -]president|president|chief \\p{L}+(?: \\p{L}+)? officer|chief executive|managing director|executive director|board member|member of the board|operations executive|executive leader|' +
  'geschäftsführer(?:in)?|vorstand|directeur général|directrice générale|director general|directora general|amministrat(?:ore|rice) delegat[oa]|algemeen directeur|' +
  '(?:ال)?رئيس (?:ال)?تنفيذي|(?:ال)?رئيسة (?:ال)?تنفيذية|نائب(?:ة)? (?:ال)?رئيس|عضو(?:ة)? مجلس (?:ال)?إدارة');
// A director or general manager is an executive once the years are there, and a manager before that.
const DIRECTOR_RE = words('general manager|director|country manager|directeur|directrice|directora?|direttore|direttrice|direktor(?:in)?|(?:ال)?مدير(?:ة)? (?:ال)?عام(?:ة)?');
const MANAGER_RE = words('manager|head of(?: \\p{L}+)?|head (?:chef|nurse|teacher)|team lead(?:er)?|shift lead(?:er)?|lead(?:er)?(?! gen)|supervisor|superintendent|foreman|forewoman|matron|' +
  '(?:\\p{L}*)leiter(?:in)?|(?:\\p{L}*)leitung|responsable|chef(?:fe)? d.(?: ?\\p{L}+)?|gérante?|jef[ea]|encargad[oa]|gerente|responsabile|capo|chefe|kierowni(?:k|czka)|leidinggevende|' +
  '(?:ال)?مدير(?:ة)?|(?:ال)?مشرف(?:ة)?|رئيس(?:ة)? (?:ال)?(?:قسم|فريق|وردية)|(?:ال)?قائد(?:ة)?');
// "Manager" of a thing, not of people, unless the text says who was led.
const NOT_PEOPLE_RE = words('(?:product|project|account|community|social media|case|content|brand|category|relationship|customer success|office|property|event) manager|produktmanager(?:in)?|projektmanager(?:in)?|chef(?:fe)? de (?:projet|produit)|jef[ea] de (?:proyecto|producto)|مدير(?:ة)? (?:ال)?(?:منتج|مشروع|حسابات|محتوى)');
const LED_PEOPLE_RE = /(?<!\p{L})(?:team of|team von|équipe de|equipo de|squad of|فريق(?:ًا)? من|led|leads?|leading|managed?|manages|managing|supervised?|supervises|supervising|قيادة|إدارة|أقود|يقود|تقود|الإشراف على)\s+(?:a team of\s+|فريق(?:ًا)? من\s+)?(?:\d|(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|ثلاثة|أربعة|خمسة|ستة|سبعة|ثمانية|تسعة|عشرة)\s+(?!sites|stores|shops|branches|projects|countries|months|years|weeks|days|hours|فروع|مشاريع|أشهر|سنوات|أيام)\p{L}{4,})|(?<!\p{L})\d[\d,.]*\+?\s+(?:people|staff|employees|engineers|nurses|agents|reports|drivers|personnes|mitarbeiter\p{L}*|personas|موظف\p{L}*|موظف)(?!\p{L})/iu;
// Work beside study: real, and worth showing, but not years of a profession.
const SIDE_JOB_RE = words('intern(?:ship)?|trainee|part[- ]time|student|volunteer|working student|summer job|praktikant(?:in)?|praktikum|werkstudent(?:in)?|auszubildende[rn]?|azubi|aushilfe|stagiaire|alternan(?:t|te|ce)|bénévole|becari[oa]|en prácticas|tirocinante|estagiári[oa]|متدرب(?:ة)?|متطوع(?:ة)?|دوام جزئي|طالب(?:ة)?');
const OWN_PROJECTS_RE = words('freelance[rn]?|contractor|self[- ]employed|independent consultant|freiberufl\\p{L}*|selbst(?:st)?ändig\\p{L}*|indépendante?|autónom[oa]|libero professionista|مستقل(?:ة)?|عمل حر');
const STUDYING_RE = /(?:expected|in progress|final year|currently studying|voraussichtlich|laufend|en cours|prévu|en curso|previst[oa]|متوقع|قيد الدراسة|السنة الأخيرة)/iu;
const MOVING_RE = /(?:moving into|changing (?:career|to)|career change|transition(?:ing)? (?:in)?to|retrain|quereinst|umsteiger|reconversion|hacia|en transición|الانتقال إلى|تغيير المجال)/iu;

// The first that fits wins. `own` is how the field is named in the reason.
const FIELDS = [
  ['academic', 'research and teaching', words('professor|lecturer|post-?doc(?:toral)?(?: \\p{L}+)?|research (?:fellow|associate|scientist|assistant)|phd (?:candidate|student|researcher)|principal investigator|faculty member|wissenschaftliche[rn]? mitarbeiter(?:in)?|dozent(?:in)?|enseignante?-chercheure?|maître de conférences|investigador(?:a)?|profesor(?:a)? (?:titular|asociad[oa])|أستاذ(?:ة)? (?:مساعد|مشارك|جامعي)(?:ة)?|باحث(?:ة)?|محاضر(?:ة)?')],
  ['doctor', 'medicine', words('physician|surgeon|cardiolog\\p{L}+|radiolog(?:ist|ue|e|in)|an[ae]+sth?esi\\p{L}+|p[ae]+diatri\\p{L}+|psychiatr\\p{L}+|neurolog\\p{L}+|oncolog\\p{L}+|dermatolog\\p{L}+|general practitioner|specialty registrar|resident doctor|foundation doctor|medical doctor|dentist|medical officer|fach[aä]rzt(?:in)?|[aä]rzt(?:in)?|oberarzt|médecin|chirurgien(?:ne)?|médic[oa]|cirujan[oa]|طبيب(?:ة)?|جراح(?:ة)?|استشاري(?:ة)? (?:قلب|جراحة|أطفال|باطنة|أشعة|تخدير)')],
  ['health', 'nursing and care', words('nurse|nursing|midwife|paramedic|pharmacist|pharmacy technician|physiotherapist|radiographer|care (?:worker|assistant|giver)|carer|caregiver|healthcare assistant|dental assistant|lab(?:oratory)? technician|krankenpfleger(?:in)?|krankenschwester|pflegefach\\p{L}+|altenpfleger(?:in)?|apotheker(?:in)?|hebamme|infirmi(?:er|ère)|aide-soignante?|pharmacien(?:ne)?|sage-femme|enfermer[oa]|auxiliar de enfermería|farmacéutic[oa]|infermier[ea]|verpleegkundige|(?:أخصائي(?:ة)? )?(?:ال)?تمريض|ممرض(?:ة)?|صيدلي(?:ة)?|صيدلاني(?:ة)?|مسعف(?:ة)?|قابلة')],
  ['trade', 'hands-on work', words('electrician|plumber|welder|mechanic|carpenter|joiner|mason|bricklayer|painter|roofer|fitter|machinist|hvac(?: \\p{L}+)?|maintenance technician|technician|(?:\\p{L}+ )?driver|forklift operator|warehouse (?:worker|operative|associate)|operative|cleaner|housekeeper|janitor|security guard|gardener|barber|hairdresser|cook|chef(?! d)|sous chef|baker|butcher|waiter|waitress|barista|bartender|receptionist|front desk(?: \\p{L}+)?|cashier|(?:sales|shop|store) (?:assistant|associate)|retail associate|flight attendant|nanny|' +
    'elektriker(?:in)?|elektroniker(?:in)?|betriebselektriker(?:in)?|(?:\\p{L}*)mechaniker(?:in)?|mechatroniker(?:in)?|schweißer(?:in)?|tischler(?:in)?|maurer(?:in)?|klempner(?:in)?|(?:\\p{L}*)fahrer(?:in)?|koch|köchin|kellner(?:in)?|verkäufer(?:in)?|lagerist(?:in)?|bäcker(?:in)?|' +
    'électricien(?:ne)?|plombi(?:er|ère)|soudeu(?:r|se)|menuisi(?:er|ère)|cuisini(?:er|ère)|serveu(?:r|se)|vendeu(?:r|se)|caissi(?:er|ère)|chauffeur|conseill(?:er|ère) de vente|electricista|fontaner[oa]|soldador(?:a)?|cociner[oa]|camarer[oa]|dependient[ea]|cajer[oa]|conductor(?:a)?|' +
    'فني(?:ة)?(?: \\p{L}+)?|كهربائي|سباك|لحام|ميكانيكي|نجار|سائق(?:ة)?|طباخ(?:ة)?|شيف|نادل(?:ة)?|باريستا|بائع(?:ة)?|كاشير|أمين صندوق|حارس(?: أمن)?|عامل(?:ة)?(?: \\p{L}+)?|موظف(?:ة)? استقبال|حلاق')],
  ['tech', 'software and data', words('(?:software|backend|back-end|frontend|front-end|full[- ]?stack|web|mobile|android|ios|game|cloud|data|platform|devops|machine learning|ml|ai|security|qa|test automation|site reliability|embedded) (?:engineer|developer|scientist|analyst|architect)|developer|programmer|sre|devops|software architect|data scientist|(?:software|web|anwendungs)entwickler(?:in)?|entwickler(?:in)?|fachinformatiker(?:in)?|développeu(?:r|se)(?: \\p{L}+)?|ingénieure? logiciel|desarrollador(?:a)?|programador(?:a)?|sviluppat(?:ore|rice)|ontwikkelaar|مطور(?:ة)?(?: \\p{L}+)?|مبرمج(?:ة)?|مهندس(?:ة)? برمجيات|عالم(?:ة)? بيانات')],
  ['creative', 'creative work', words('(?:graphic|ux|ui|ux/ui|product|web|motion|interior|fashion|game|visual) designer|designer|art director|illustrator|photographer|videographer|video editor|animator|copywriter|architectural designer|grafiker(?:in)?|mediengestalter(?:in)?|graphiste|photographe|diseñador(?:a)?(?: \\p{L}+)?|fotógraf[oa]|مصمم(?:ة)?(?: \\p{L}+)?|مصور(?:ة)?|كاتب(?:ة)? محتوى')],
  ['classic', 'a formal field', words('lawyer|attorney|solicitor|barrister|legal counsel|counsel|paralegal|judge|notary|auditor|accountant|actuary|controller|financial analyst|investment (?:banker|analyst)|civil servant|policy (?:officer|advisor|adviser|analyst)|diplomat|government affairs(?: \\p{L}+)?|rechtsanw[aä]lt(?:in)?|steuerberater(?:in)?|buchhalter(?:in)?|beamt(?:er|in)|referent(?:in)?|avocate?|juriste|comptable|fonctionnaire|abogad[oa]|contador(?:a)?|contable|funcionari[oa]|avvocat[oa]|محام(?:ي|ية)|مستشار(?:ة)? قانوني(?:ة)?|محاسب(?:ة)?|مدقق(?:ة)?|مراجع(?:ة)? حسابات')],
  ['teaching', 'teaching', words('teacher|tutor|teaching assistant|lehrer(?:in)?|erzieher(?:in)?|enseignante?|professeure? des écoles|maestr[oa](?: de primaria)?|profesor(?:a)?|insegnante|docent|معلم(?:ة)?|مدرس(?:ة)?')]
];
const PUBLIC_RE = words('ministry|ministries|government|municipality|city council|county council|public authority|federal|embassy|ministerium|behörde|stadtverwaltung|ministère|préfecture|mairie|ministerio|ayuntamiento|وزارة|أمانة|بلدية|هيئة حكومية|ديوان|إمارة');

// Papers an employer checks before reading on. A course certificate is not one of them.
const LICENCE_RE = /licen[cs]|registration|registered|(?<!\p{L})(?:gmc|nmc|scfhs|dha|haad|bls|acls|cscs|gas safe|haccp|nebosh|iosh)(?!\p{L})|food (?:hygiene|safety)|forklift|staplerschein|führerschein|approbation|examen|permis|caces|carnet|ترخيص|رخصة|مزاولة|الهيئة السعودية للتخصصات/iu;
// Hands-on work is many trades: years behind a till are not years at a reception.
const TRADES = [
  words('receptionist|front desk(?: \\p{L}+)?|waiter|waitress|housekeeper|barista|bartender|cook|(?:sous )?chef|baker|kellner(?:in)?|koch|köchin|serveu(?:r|se)|cuisini(?:er|ère)|camarer[oa]|cociner[oa]|نادل(?:ة)?|شيف|طباخ(?:ة)?|باريستا|موظف(?:ة)? استقبال'),
  words('cashier|(?:sales|shop|store) (?:assistant|associate)|retail associate|verkäufer(?:in)?|vendeu(?:r|se)|caissi(?:er|ère)|dependient[ea]|cajer[oa]|بائع(?:ة)?|كاشير|أمين صندوق'),
  words('(?:\\p{L}+ )?driver|(?:\\p{L}*)fahrer(?:in)?|chauffeur|conductor(?:a)?|سائق(?:ة)?')
];
const tradeOf = title => TRADES.findIndex(re => re.test(title));
const PROJECTS_RE = /projects?(?!\p{L})|projekte?(?!\p{L})|projets?(?!\p{L})|proyectos?(?!\p{L})|progetti|projetos|projecten|portfolio|selected work|commissions|engagements|مشاريع|مشروعات|أعمال مختارة|معرض أعمال/iu;
const LETTER_PAPER = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'CR', 'GT', 'PA', 'DO', 'PR']);
const MARKET = { us: ['US', 'CA'], gcc: ['SA', 'AE', 'QA', 'KW', 'BH', 'OM'] };

// What comes in which order. Anything a CV has beyond this list follows at the end.
const ORDERS = {
  'first-job': ['summary', 'results', 'education', 'projects', 'experience', 'sections', 'certifications', 'skills'],
  trade: ['summary', 'results', 'certifications', 'skills', 'experience', 'projects', 'education', 'sections'],
  // Only a licence goes before the work; a course stands with the studies.
  'trade-plain': ['summary', 'results', 'skills', 'experience', 'projects', 'certifications', 'education', 'sections'],
  doctor: ['summary', 'results', 'certifications', 'education', 'experience', 'sections', 'skills'],
  academic: ['summary', 'results', 'education', 'experience', 'sections', 'certifications', 'skills'],
  tech: ['summary', 'results', 'skills', 'experience', 'projects', 'education', 'certifications', 'sections'],
  'tech-early': ['summary', 'results', 'skills', 'projects', 'experience', 'education', 'certifications', 'sections'],
  projects: ['summary', 'results', 'projects', 'skills', 'experience', 'education', 'certifications', 'sections'],
  changer: ['summary', 'results', 'skills', 'projects', 'certifications', 'experience', 'education', 'sections'],
  leader: ['summary', 'results', 'experience', 'projects', 'sections', 'education', 'certifications', 'skills'],
  long: ['summary', 'results', 'skills', 'experience', 'projects', 'sections', 'education', 'certifications'],
  standard: ['summary', 'results', 'experience', 'projects', 'skills', 'education', 'certifications', 'sections']
};

const str = v => String(v === null || v === undefined ? '' : v).trim();
const list = v => (Array.isArray(v) ? v.filter(Boolean) : []);
const textOf = v => stripTags(v && typeof v === 'object' ? str(v.text || v.name || v.degree) : str(v));
const held = x => x.pendingConfirmation === true || (x.status !== undefined && str(x.status).toUpperCase() !== 'VERIFIED');
const monthNow = () => { const d = new Date(); return d.getFullYear() * 12 + d.getMonth() + 1; };

/** The jobs of a finished CV or of a saved profile, newest first. */
function readJobs(profile) {
  const isCv = Array.isArray(profile.experience) && profile.experience.length > 0;
  const claims = list(profile.claims).filter(c => !held(c));
  return (isCv ? list(profile.experience) : list(profile.employers)).filter(e => !held(e)).map(e => {
    const from = parseDate(e.startDate || e.startYear || '');
    const to = e.isCurrent ? { current: true } : parseDate(e.endDate || e.endYear || '');
    const start = from.year ? from.year * 12 + (from.month || 1) : 0;
    const end = to.current ? monthNow() : to.year ? to.year * 12 + (to.month || 12) : 0;
    const bullets = isCv ? list(e.bullets).map(textOf) : claims.filter(c => c.employerId === e.id).map(textOf);
    return { employer: str(e.employer || e.company || e.name), title: str(e.title || e.role), start, end, isCurrent: Boolean(to.current), text: [e.intro, ...bullets].map(str).join(' '), bullets: bullets.length };
  }).sort((a, b) => b.end - a.end || b.start - a.start);
}

/** Months really worked: overlapping jobs count once. Null when no job has its dates. */
function monthsWorked(jobs) {
  const spans = jobs.filter(j => j.start && j.end >= j.start).map(j => [j.start, j.end]).sort((a, b) => a[0] - b[0]);
  if (!spans.length) return null;
  let sum = 0;
  let until = 0;
  for (const [a, b] of spans) { if (b > until) sum += b - Math.max(a, until) + 1; until = Math.max(until, b); }
  return sum;
}

const fieldOf = text => { const hit = FIELDS.find(([, , re]) => re.test(text)); return hit ? hit[0] : 'general'; };
const fieldName = id => (FIELDS.find(f => f[0] === id) || [])[1] || '';

/** A break of six months or more between two jobs, or after the last one. */
function findGap(jobs) {
  const dated = jobs.filter(j => j.start && j.end);
  if (!dated.length) return null;
  if (!dated[0].isCurrent && monthNow() - dated[0].end >= 6) return { months: monthNow() - dated[0].end, isNow: true };
  let from = dated[0].start;
  for (const j of dated.slice(1)) {
    if (from - j.end > 6) return { months: from - j.end - 1, isNow: false };
    from = Math.min(from, j.start);
  }
  return null;
}

/** What the career itself says, before any rule is applied. */
function readCareer(profile = {}, job = {}, wish = {}) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const c = p.candidate || {};
  const jobs = readJobs(p);
  const headline = str(c.headline || c.currentTitle);
  const target = str(job.title);
  const proper = jobs.filter(j => !SIDE_JOB_RE.test(j.title));
  const months = monthsWorked(proper);
  const years = months === null ? (proper.length ? null : 0) : Math.round(months / 1.2) / 10;
  const schooling = [...list(p.education), ...list(p.degrees)].map(e => (typeof e === 'string' ? e : Object.values(e).filter(v => typeof v !== 'object').join(' ')));
  const lastDegree = Math.max(0, ...schooling.flatMap(t => t.match(/(?:19|20)\d\d/g) || []).map(Number));
  const isStudying = schooling.some(t => STUDYING_RE.test(t));
  const isFresh = isStudying || lastDegree >= new Date().getFullYear() - 1;

  // Without any title of their own, the title they ask about is all there is to go by.
  const own = [headline, ...jobs.map(j => j.title)].filter(Boolean);
  const isKnown = own.length > 0;
  const recent = isKnown ? [headline, ...(proper.length ? proper : jobs).slice(0, 2).map(j => j.title)].filter(Boolean) : [target];
  const ledPeople = proper.slice(0, 2).some(j => LED_PEOPLE_RE.test(j.text)) || LED_PEOPLE_RE.test(textOf(p.summary || c.summary));
  const leads = t => MANAGER_RE.test(t) && (!NOT_PEOPLE_RE.test(t) || ledPeople);
  const isFirst = jobs.length || schooling.length ? years !== null && (years < 1.5 || (isFresh && years < 3)) && !recent.some(leads) : false;

  let level = 'specialist';
  if (isFirst) level = 'first-job';
  else if (recent.some(t => EXECUTIVE_RE.test(t)) || (recent.some(t => DIRECTOR_RE.test(t)) && years >= 12)) level = 'executive';
  else if (recent.some(t => leads(t) || DIRECTOR_RE.test(t))) level = 'manager';
  // Someone who already leads people and applies for a post that leads them is read as a leader.
  else if (ledPeople && MANAGER_RE.test(target) && !NOT_PEOPLE_RE.test(target)) level = 'manager';
  if (['first-job', 'specialist', 'manager', 'executive'].includes(wish.level)) level = wish.level;

  // The latest jobs say what somebody is; an early one, or the headline of a changer, does not.
  const ownField = recent.slice().reverse().map(fieldOf).find(f => f !== 'general') || 'general';
  const jobField = fieldOf(target);
  const latest = (proper[0] || jobs[0] || {}).title || '';
  const near = proper.filter((j, i) => { const f = fieldOf(j.title); return i === 0 || ownField === 'general' || f === 'general' || (f === ownField && (f !== 'trade' || tradeOf(j.title) === tradeOf(latest))); });
  const nearMonths = monthsWorked(near);
  const ownStems = new Set(contentStems([...own, ...jobs.slice(0, 3).map(j => j.text)].join('. ')));
  // A step up, or a posting that asks for the present trade, is no change of field.
  const isSameField = ownField === 'general' || jobField === ownField || (jobField === 'general' && MANAGER_RE.test(target)) ||
    (FIELDS.find(f => f[0] === ownField) || [])[2].test(stripTags(str(job.description))) || contentStems(target).some(s => ownStems.has(s));
  const isNewField = Boolean(isKnown && target && level !== 'first-job') && (MOVING_RE.test(headline) || !isSameField);
  const isOwnBoss = jobs.length > 0 && (jobs.filter(j => OWN_PROJECTS_RE.test(`${j.title} ${j.employer}`)).length * 2 >= jobs.length ||
    (jobs.length >= 4 && proper.filter(j => j.start && j.end - j.start < 11).length * 2 > jobs.length && level !== 'first-job'));

  const headings = list(p.sections).map(s => str(s.heading));
  return {
    jobs, years, level,
    // Years in this line of work: what "after nine years" may say.
    ownYears: nearMonths === null ? years : Math.round(nearMonths / 1.2) / 10, isKnown, isStudying, isOwnBoss, isNewField,
    field: isNewField || !isKnown ? (jobField === 'general' ? ownField : jobField) : (ownField === 'general' ? jobField : ownField),
    isPublic: PUBLIC_RE.test(`${str(job.company)} ${jobs.slice(0, 2).map(j => j.employer).join(' ')}`),
    bullets: jobs.reduce((n, j) => n + j.bullets, 0),
    // A finished CV is judged by what it holds; a profile by what it could hold.
    lacksResults: Array.isArray(p.experience) && !list(p.sections).some(s => s.before === 'experience'),
    certificates: list(p.certifications).map(x => (typeof x === 'string' ? x : str(x.name))),
    hasResearch: headings.some(h => /publication|papers|veröffentlichung|publicaci|منشورات|أبحاث|pubblicazion/iu.test(h)) || list(p.publications).length > 0,
    hasProjects: headings.some(h => PROJECTS_RE.test(h)) || list(p.projects).length > 0,
    gap: findGap(jobs)
  };
}

function countryOf(job, profile) {
  for (const place of [job.country, job.location, profile && profile.candidate && (profile.candidate.location || (profile.candidate.contact || {}).location)]) {
    const text = str(place);
    if (!text) continue;
    const named = countryCode(text) || countryCode(text.split(/[,،]/).pop());
    if (named) return named;
    const { countries } = resolvePlace(text);
    if (countries.length === 1) return countries[0];
  }
  return '';
}

/**
 * Bullets each job deserves: the newest and the closest to this posting get the room, old ones one line.
 * By the title of the posting alone, so that every tool gives the same plan, and never more lines than facts are known.
 */
function planJobs(career, job, room, isProfile, most) {
  const wanted = new Set(contentStems(str(job.title)));
  const hasFacts = isProfile && career.jobs.some(j => j.bullets > 0);
  return career.jobs.map((j, i) => {
    const age = j.end ? (monthNow() - j.end) / 12 : i * 4;
    const close = contentStems(j.title).some(s => wanted.has(s)) || readTerms(str(job.title)).shows(j.title) !== null;
    // The latest job carries the main duties itself: the more is known about it, the more lines it gets.
    if (i === 0 && hasFacts) return { employer: j.employer, title: j.title, bullets: Math.min(j.bullets, most, Math.max(room, Math.ceil(j.bullets / 2))) };
    // An earlier job gets one or two lines; only the last one before this may take more when it is close.
    let bullets = i === 0 ? room : age < 5 ? room - 1 : age < 10 ? 2 : age < 15 ? 1 : 0;
    if (close && i === 1) bullets = Math.min(room - 1, bullets + 1);
    if (!close && i > 1) bullets -= 1;
    return { employer: j.employer, title: j.title, bullets: Math.max(0, Math.min(room, bullets, hasFacts ? j.bullets : room)) };
  });
}

/** One page early on, two for most, more only where the field expects a full record. */
function planPages(career, country, limits) {
  const { level, years, field, hasResearch } = career;
  const isShortMarket = MARKET.us.includes(country) || country === 'FR';
  let [min, max] = [1, 2];
  if (field === 'academic' || (field === 'doctor' && hasResearch)) [min, max] = [2, level === 'first-job' ? 3 : null];
  else if (level === 'first-job') max = 1;
  else if (field === 'doctor') max = 3;
  else if (years === null) max = 2;
  else if (years < (isShortMarket ? 10 : 8)) max = level === 'specialist' ? 1 : 2;
  else if (level === 'executive' || years >= 15) [min, max] = [2, years >= 20 && !isShortMarket ? 3 : 2];
  const { hardLimit } = resolvePageLengthPolicy(limits);
  if (hardLimit) { max = max ? Math.min(max, hardLimit) : hardLimit; min = Math.min(min, max); }
  return { min, max, hardLimit };
}

const NUMBERS = ['no', 'one', 'two', 'three'];
const countPages = n => `${NUMBERS[n] || n} page${n === 1 ? '' : 's'}`;
function sizeOf({ min, max }) {
  if (max === null) return 'as many pages as the record needs';
  return min === max ? countPages(max) : `${NUMBERS[min] || min} to ${countPages(max)}`;
}
/** One plain sentence for the user; `pages` is the real number once the file exists. */
function explainFormat(format, pages) {
  const size = pages ? countPages(pages) : sizeOf(format.pages);
  return `${size[0].toUpperCase()}${size.slice(1)}${format.why}`;
}

const listed = items => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0] || '');

/**
 * @param {Object} profile a saved profile or a finished CV
 * @param {{title?: string, description?: string, company?: string, location?: string, country?: string, language?: string}} [job]
 * @param {{template?: string, pageSize?: string, pages?: number, order?: string[], level?: string, language?: string, statedPageLimit?: number, destination?: string, market?: string}} [wish] what the user asked for; it always wins
 * @returns {{template: string, pageSize: string, pages: {min: number, max: number|null, hardLimit: number|null}, level: string, field: string, years: number|null, order: string[], front: string[], jobs: Object[], gap: Object|null, headings: Object, reason: string}}
 */
function chooseFormat(profile = {}, job = {}, wish = {}) {
  const p = profile || {};
  const career = readCareer(p, job || {}, wish);
  const { level, field, years, ownYears, jobs, isNewField, isOwnBoss } = career;
  const country = countryOf(job || {}, p);
  const language = str(wish.language || (job && job.language) || p.language || 'en').slice(0, 2).toLowerCase();
  const isArabic = language === 'ar';
  const span = ownYears === null ? '' : `${Math.max(1, Math.floor(ownYears))} year${ownYears >= 2 ? 's' : ''}`;
  const isLong = jobs.length >= 5 && (career.bullets >= 20 || (years >= 20 && level !== 'executive'));

  const results = (then, otherwise) => (career.lacksResults ? otherwise : then);
  // [look, order, what stands first, why]
  let pick;
  if (field === 'academic' || (field === 'doctor' && level !== 'first-job')) {
    pick = ['academic-medical', field === 'doctor' ? 'doctor' : 'academic', field === 'doctor' ? 'your registration and training' : 'your degrees and posts', `a ${field === 'doctor' ? 'hospital' : 'university'} panel reads the full record`];
  } else if (level === 'first-job') {
    pick = ['first-job', 'first-job', listed(['your education', ...(career.hasProjects ? ['projects'] : [])]), jobs.length ? 'they say more about you than a short work history' : 'you have no job history yet, and this shows what you can do'];
  } else if (isOwnBoss) {
    pick = [field === 'tech' ? 'jake-engineering' : 'minimal-clean', 'projects', 'your projects', 'you worked project by project, and clients and results say more than a list of short contracts'];
  } else if (isNewField) {
    pick = [level === 'manager' || level === 'executive' ? 'executive-modern' : 'minimal-clean', 'changer', 'the experience and skills that fit the new field', `you are moving from ${fieldName(fieldOf([p.candidate && p.candidate.headline, ...jobs.map(j => j.title)].join('. '))) || 'another field'}, and the reader must see the link at once`];
  } else if (isLong) {
    pick = ['long-career', 'long', results('your main results', 'your latest job'), `you have ${jobs.length} jobs${span ? ` over ${span}` : ''}, and the compact look keeps them readable`];
  } else if (level === 'executive') {
    pick = ['board-brief', 'leader', results('your main results', 'the scale of your latest post'), 'a board reads for size and outcome before duties'];
  } else if (level === 'manager') {
    pick = [field === 'classic' || career.isPublic ? 'harvard-classic' : 'executive-modern', 'leader', results('your main results', 'your latest job'), `${span ? `after ${span} ` : ''}people look first at what your team achieved`];
  } else if (field === 'health' || field === 'trade') {
    const isLicensed = career.certificates.some(t => LICENCE_RE.test(t));
    pick = ['hands-on', field === 'health' || isLicensed ? 'trade' : 'trade-plain', isLicensed ? (field === 'health' ? 'your licence and certificates' : 'your licence and skills') : 'your skills', 'the employer checks them before reading on'];
  } else if (field === 'tech') {
    pick = ['jake-engineering', years !== null && years < 3 ? 'tech-early' : 'tech', 'your technical skills', `technical readers look for the tools first, then for ${career.hasProjects ? 'what you built' : 'what you did with them'}`];
  } else if (field === 'creative') {
    pick = ['minimal-clean', 'projects', career.hasProjects ? 'your selected work' : 'your skills', `people hire for this kind of work by what you ${career.hasProjects ? 'have made' : 'can make'}`];
  } else if (field === 'classic' || career.isPublic) {
    pick = ['harvard-classic', 'standard', 'your experience', 'this field expects a quiet, formal look'];
  } else if (!career.isKnown || !jobs.length) {
    pick = ['executive-modern', 'standard', 'your experience', 'it suits any employer'];
  } else {
    pick = ['minimal-clean', 'standard', 'your experience', `${span ? `after ${span} ` : ''}your recent work is your strongest proof`];
  }
  const [look, orderName, first, because] = pick;

  const pages = planPages(career, country, { statedPageLimit: wish.statedPageLimit, destination: wish.destination, market: wish.market, userPageLimit: wish.pages });
  const asked = wish.template && str(wish.template).toLowerCase() !== 'auto' ? str(wish.template) : '';
  const order = Array.isArray(wish.order) && wish.order.length ? wish.order : ORDERS[orderName];
  const room = level === 'first-job' ? 3 : level === 'specialist' ? 4 : pages.max === 1 ? 4 : 5;
  const headings = {};
  if (career.certificates.some(t => LICENCE_RE.test(t))) Object.assign(headings, isArabic ? { certifications: 'التراخيص والشهادات' } : language === 'en' ? { certifications: 'Licences and Certifications' } : {});
  if (level === 'first-job' && language === 'en') headings.summary = 'Profile';

  const format = {
    template: asked || (isArabic ? 'arabic-rtl' : look),
    look: asked || look,
    pageSize: wish.pageSize || (!isArabic && LETTER_PAPER.has(country) ? 'Letter' : 'A4'),
    pages,
    level,
    field,
    country,
    years: ownYears,
    order,
    front: order.slice(1, order.indexOf('experience')),
    jobs: planJobs(career, job || {}, room, !(Array.isArray(p.experience) && p.experience.length), level === 'first-job' ? 4 : pages.max === 1 ? 6 : 7),
    gap: career.gap,
    headings,
    why: `${wish.pages ? ', as you asked,' : ''} ${wish.order ? 'in the order you asked for' : `with ${first} first, because ${because}`}${asked ? '; the look is the one you chose' : ''}.`
  };
  return { ...format, reason: explainFormat(format) };
}

module.exports = { chooseFormat, explainFormat, PROJECTS_RE };
