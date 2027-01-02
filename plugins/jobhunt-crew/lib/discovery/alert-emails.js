'use strict';

/**
 * JobHunt Crew — Job alert emails
 *
 * The boards that refuse programs send their new jobs to the user by mail. This reads those
 * mails into rows for importJobs, names the exact mail searches that find them, and lists the
 * alerts worth switching on. It never opens a link and never touches a mail account.
 *
 * @module lib/discovery/alert-emails
 */

const fs = require('fs');
const path = require('path');
const { sanitizeUntrustedText, detectPromptInjection } = require('../guardrails/untrusted-content');
const { decodeHtmlEntities } = require('./ats/public-feeds');
const { sanitizeAlertJobUrl } = require('./linkedin-importer');
const { fold, resolvePlace, countryName } = require('./places');
const { boardTitles } = require('./titles');

const MAX_MAIL = 3 * 1024 * 1024;
const MAX_FILE = 25 * 1024 * 1024;

// ---------------------------------------------------------------------------
// The boards: who sends, and what a job link looks like
// ---------------------------------------------------------------------------

const www = (u, p) => `https://www.${u.hostname.replace(/^www\./, '')}${p}`;
const byPath = re => u => (re.test(u.pathname) ? u.origin + u.pathname : '');
const sites = (name, endings) => endings.split(' ').map(e => `${name}.${e}`);

/**
 * `senders`: the only addresses that carry alerts. `agency`: recruiters write from the same domain.
 * `job(url)`: the clean job link, or '' when it is another page.
 */
const BOARDS = [
  {
    id: 'linkedin', name: 'LinkedIn', domains: ['linkedin.com'], strict: true,
    senders: ['jobalerts-noreply@linkedin.com', 'jobs-listings@linkedin.com', 'jobs-noreply@linkedin.com'],
    job: u => { const m = u.pathname.match(/^\/(?:comm\/)?jobs\/view\/(?:[^/]*-)?(\d+)\/?$/i); return m ? `https://www.linkedin.com/jobs/view/${m[1]}` : ''; }
  },
  {
    id: 'indeed', name: 'Indeed', domains: ['indeed.com'], strict: true,
    job: u => {
      const id = u.searchParams.get('jk') || u.searchParams.get('vjk') || '';
      return /^[0-9a-z]{8,32}$/i.test(id) ? `https://${/^[a-z]{2}\.indeed\.com$/.test(u.hostname) ? u.hostname : 'www.indeed.com'}/viewjob?jk=${id}` : '';
    }
  },
  { id: 'bayt', name: 'Bayt', domains: ['bayt.com'], job: byPath(/^\/[a-z]{2}\/[^/]+\/jobs\/[^/]*-\d{5,}\/?$/i) },
  { id: 'gulftalent', name: 'GulfTalent', domains: ['gulftalent.com'], job: u => { const m = u.pathname.match(/^\/(?:mobile\/)?([^/]+\/jobs\/[^/]+-\d{4,})\/?$/i); return m ? www(u, `/${m[1]}`) : ''; } },
  { id: 'naukrigulf', name: 'Naukrigulf', domains: ['naukrigulf.com'], job: byPath(/-jid-\d+/i) },
  {
    id: 'glassdoor', name: 'Glassdoor', domains: sites('glassdoor', 'com co.uk co.in co.nz com.au com.br com.mx com.ar com.hk ca de fr ie it es nl be at ch sg'), strict: true,
    job: u => { const id = u.searchParams.get('jl') || u.searchParams.get('jobListingId') || ''; return /^\d{5,}$/.test(id) ? www(u, `/job-listing/j?jl=${id}`) : ''; }
  },
  {
    // The job's id sits behind the #, which is dropped when a link is saved, so it moves into the query.
    id: 'google', name: 'Google', domains: sites('google', 'com ae com.sa com.eg com.kw com.qa com.bh com.om jo com.lb co.uk de fr es it nl'), strict: true, senders: ['notify-noreply@google.com'],
    job: u => {
      const hash = new URLSearchParams(u.hash.slice(1));
      const id = u.searchParams.get('htidocid') || hash.get('htidocid') || '';
      return id && u.pathname === '/search' ? `https://www.google.com/search?${new URLSearchParams({ ibp: 'htl;jobs', q: u.searchParams.get('q') || hash.get('q') || 'jobs', htidocid: id })}` : '';
    }
  },
  { id: 'wuzzuf', name: 'Wuzzuf', domains: ['wuzzuf.net', 'wuzzuf.com'], job: byPath(/^\/(?:[a-z]{2}\/)?(?:jobs\/p|internship)\/[^/]+/i) },
  { id: 'akhtaboot', name: 'Akhtaboot', domains: ['akhtaboot.com'], job: byPath(/\/jobs\/(?:[^/]+\/)*\d{4,}[^/]*\/?$/i) },
  { id: 'tanqeeb', name: 'Tanqeeb', domains: ['tanqeeb.com'], job: byPath(/\/jobs\/\d{5,}\.html$/i) },
  { id: 'jooble', name: 'Jooble', domains: ['jooble.org', 'jooble.com'], job: byPath(/^\/(?:[a-z]{2}\/)?(?:desc|jdp|away)\/-?\d+/i) },
  { id: 'michaelpage', name: 'Michael Page', agency: true, domains: sites('michaelpage', 'ae com co.uk fr de nl es it ie be ch at pt pl se com.au com.sg com.hk com.my co.in co.za com.br com.mx com.tr us'), job: byPath(/^\/job-detail\/[^/]+\/ref\/[^/]+/i) },
  { id: 'hays', name: 'Hays', agency: true, domains: sites('hays', 'ae com co.uk de fr es it nl ie be ch at pt pl se ca com.au com.sg com.my net.nz'), job: byPath(/^\/(?:[a-z]{2}\/)?job-?detail\/[^/]+_\d+/i) }
];

const onDomain = (host, domain) => host === domain || host.endsWith(`.${domain}`);
const boardOfHost = host => BOARDS.find(b => b.domains.some(d => onDomain(String(host || '').toLowerCase(), d))) || null;

// ---------------------------------------------------------------------------
// Links: the real address out of a tracking link, without opening it
// ---------------------------------------------------------------------------

const JOB_SEGMENT = /^(?:jobs?|job-?(?:details?|listings?|ads?|posts?|postings?|views?|offers?|openings?)|careers?|vacanc(?:y|ies)|positions?|openings?|postings?|requisitions?|stellen?|stellenangebote?(?:-.*)?|jobangebote?|offres?(?:-d-?emploi|-emploi)?|emplois?|empleos?|ofertas?(?:-de-(?:trabajo|empleo))?|trabajos?|vagas?|vacatures?|lavoro|offerte-(?:di-)?lavoro|praca|oferta-pracy|وظائف|وظيفة)$/iu;
const OTHER_SEGMENT = /^(?:blogs?|articles?|news|courses?|advice|learning|webinars?|unsubscribe|alerts?|job-?alerts?|settings|preferences|login|signin|register|privacy|terms|search|salar(?:y|ies)|reviews?|help|premium)$/i;
const JOB_ID_KEY = /^(?:job_?id|jk|jid|vacancy_?id|req_?id|gh_jid|offer_?id|posting_?id)$/i;
const ATS_HOST = /(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|myworkdayjobs\.com|teamtailor\.com|recruitee\.com|personio\.(?:de|com)|icims\.com|taleo\.net|oraclecloud\.com|bamboohr\.com|breezy\.hr)$/i;
const HAS_ID = /\d{4,}|[0-9a-f]{8}-[0-9a-f]{4}-/i;
const TRACKER_HOST = /^(?:clicks?|links?|track(?:ing)?|trk|cts|ct|go|e|r|t|c|url\d*|lnk|e?mail(?:er|ing)?|em\d*|news(?:letter)?|notifications?)\d*\./i;
const TRACKER_SEGMENT = /^(?:clicks?|track(?:ing)?|redirect(?:ion)?|redir|clk|cl0|out|away|mailer|email-?redirect|lnk|go|ls)$/i;

const parseUrl = (raw, base) => { try { const u = new URL(raw, base); return /^https?:$/.test(u.protocol) ? u : null; } catch (_) { return null; } };
const decode = s => { try { return decodeURIComponent(s); } catch (_) { return s; } };

/** @returns {{kind: 'job'|'unknown'|'no', url: string, board: object|null}} unknown: a tracking link that hides where it goes */
function judgeLink(u) {
  const board = boardOfHost(u.hostname);
  const own = board ? board.job(u) : '';
  if (own) return { kind: 'job', url: own, board };
  const segments = u.pathname.split('/').filter(Boolean).map(decode);
  if (!(board && board.strict) && !segments.some(s => OTHER_SEGMENT.test(s))) {
    const at = segments.findIndex(s => JOB_SEGMENT.test(s));
    const after = at === -1 ? '' : segments.slice(at).join('/');
    const named = [...u.searchParams].some(([k, v]) => JOB_ID_KEY.test(k) && /^[\w-]{3,}$/.test(v));
    if (HAS_ID.test(after) || named || (ATS_HOST.test(u.hostname) && HAS_ID.test(u.pathname))) return { kind: 'job', url: sanitizeAlertJobUrl(u.href), board };
  }
  const long = [...segments, ...u.searchParams.values()].some(s => s.length >= 40 && !/[\s/]/.test(s) && /\d/.test(s));
  const tracked = TRACKER_HOST.test(u.hostname) || segments.some(s => TRACKER_SEGMENT.test(s)) || long;
  // On an ordinary page of a board the address says enough: it is not a job.
  return { kind: tracked && !segments.some(s => OTHER_SEGMENT.test(s)) ? 'unknown' : 'no', url: u.href, board };
}

/** Addresses carried inside another address: as a parameter, in the path, or in base64. */
function innerLinks(u) {
  const found = [];
  const add = s => {
    let v = String(s || '');
    if (/^aHR0c[A-Za-z0-9+/_-]{8,}={0,2}$/.test(v)) v = Buffer.from(v, 'base64').toString('utf8');
    if (/^https?%3A/i.test(v)) v = decode(v);
    if (/^https?:\/\//i.test(v)) found.push(v);
  };
  const guarded = u.href.match(/\/__(https?:.{4,4000}?)__;/i);
  if (guarded) add(guarded[1].replace(/^(https?):\/+/i, '$1://'));
  for (const [, v] of u.searchParams) {
    add(v);
    if (/^\/[^/]/.test(v)) { const local = parseUrl(v, u.origin); if (local && judgeLink(local).kind === 'job') found.push(local.href); }
  }
  for (const s of u.pathname.split('/')) add(/^https?:?%/i.test(s) ? decode(s) : s);
  const open = u.pathname.slice(1).search(/https?:\/{1,2}[^/%]/i);
  if (open >= 0) add((u.pathname.slice(1 + open) + u.search).replace(/^(https?):\/+/i, '$1://'));
  return found;
}

/** Follows a link on paper as far as its address allows. */
function readLink(raw) {
  let u = parseUrl(String(raw || '').trim());
  if (!u) return null;
  let link = { ...judgeLink(u), link: u.href };
  for (let depth = 0; depth < 5 && !(link.kind === 'job' && link.board); depth++) {
    const inside = innerLinks(u).map(s => parseUrl(s)).filter(Boolean);
    const job = inside.find(x => judgeLink(x).kind === 'job');
    if (inside.length === 0 || (link.kind === 'job' && !job)) break;
    u = job || inside[0];
    link = { ...judgeLink(u), link: u.href };
  }
  return link;
}

// ---------------------------------------------------------------------------
// From a mail body to a row of texts, each with the link it stood in
// ---------------------------------------------------------------------------

const ENTITIES = { middot: '·', bull: '•', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', copy: '©', reg: '®', trade: '™', zwnj: '', zwj: '', rlm: '', lrm: '', shy: '', euro: '€', pound: '£', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â', ccedil: 'ç', ntilde: 'ñ', oacute: 'ó', aacute: 'á', iacute: 'í', uacute: 'ú' };
const unescapeHtml = s => decodeHtmlEntities(s.replace(/&([a-zA-Z]{2,7});/g, (m, n) => (Object.prototype.hasOwnProperty.call(ENTITIES, n) ? ENTITIES[n] : m)));
const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\u00AD\u034F\u061C\uFEFF]/g;
const tidy = s => String(s || '').replace(INVISIBLE, '').replace(/[\s\u00A0]+/g, ' ').trim();
const hasWord = s => /[\p{L}\p{N}]/u.test(s);

const BREAKS = new Set('p div br tr td th table li ul ol h1 h2 h3 h4 h5 h6 section article header footer center blockquote hr body dd dt pre tbody'.split(' '));
const VOIDS = new Set('area base br col embed hr img input link meta source track wbr'.split(' '));
const SILENT = new Set(['style', 'script', 'title', 'template', 'textarea', 'select']);
const isHtml = s => /<(?:html|body|table|div|a|p|td|br|span)\b/i.test(s);

/**
 * One pass over the markup. Hidden parts are left out. A wrapper with font-size 0 is normal in
 * mails and hides nothing that sets its own size, so it is followed through the nesting.
 * @returns {{text: string, href: string, gap?: boolean, rule?: boolean}[]}
 */
function htmlItems(html) {
  const lower = html.replace(/[A-Z]+/g, s => s.toLowerCase());
  const never = new Set();
  // Once a mark is missing from here on, it is missing for the rest, so nothing is searched twice.
  const next = (mark, from) => { if (never.has(mark)) return -1; const at = lower.indexOf(mark, from); if (at === -1) never.add(mark); return at; };
  const items = [];
  const stack = [{ tag: '', hide: false, zero: false }];
  let href = '';
  let text = '';
  const flush = () => { pushText(items, tidy(text), href); text = ''; };
  let pos = 0;
  while (pos < html.length) {
    const lt = next('<', pos);
    const top = stack[stack.length - 1];
    const chunk = html.slice(pos, lt === -1 ? html.length : lt);
    if (chunk && !top.hide && !top.zero) text += unescapeHtml(chunk);
    if (lt === -1) break;
    if (lower.startsWith('<!--', lt)) { const end = next('-->', lt + 4); pos = end === -1 ? lt + 4 : end + 3; continue; }
    if (!/[a-z/!?]/.test(lower[lt + 1] || '')) { text += '<'; pos = lt + 1; continue; }
    let end = lt + 1;
    while (end < html.length && html[end] !== '>') {
      const quote = html[end] === '"' || html[end] === "'" ? next(html[end], end + 1) : -1;
      end = quote === -1 ? end + 1 : quote + 1;
    }
    const name = (lower.slice(lt + 1, lt + 20).match(/^\/?([a-z][a-z0-9]*)/) || [])[1] || '';
    const closing = lower[lt + 1] === '/';
    const attrs = html.slice(lt + 1 + name.length, Math.min(end, lt + 20000));
    pos = end + 1;
    if (BREAKS.has(name)) { flush(); if (name === 'hr') items.push({ text: '', href: '', rule: true }); }
    if (closing) {
      if (name === 'a') { flush(); href = ''; }
      for (let i = stack.length - 1; i > 0 && i > stack.length - 200; i--) if (stack[i].tag === name) { stack.length = i; break; }
      continue;
    }
    if (SILENT.has(name)) { const stop = next(`</${name}`, pos); if (stop !== -1) pos = stop; continue; }
    if (name === 'a') {
      flush();
      const m = attrs.match(/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
      href = m ? unescapeHtml(m[1] || m[2] || m[3] || '').trim() : '';
    }
    if (VOIDS.has(name) || /\/$/.test(attrs)) continue;
    const style = ((attrs.match(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || []).slice(1).find(Boolean) || '').toLowerCase();
    const size = style.match(/(?:^|;)\s*font-size\s*:\s*([\d.]+)/);
    stack.push({
      tag: name,
      hide: top.hide || /display\s*:\s*none|visibility\s*:\s*hidden|max-height\s*:\s*0(?![\d.])|(?:^|;)\s*opacity\s*:\s*0(?![\d.])/.test(style) || /\shidden(?=[\s=]|$)/i.test(attrs.replace(/"[^"]*"|'[^']*'/g, '""')),
      zero: size ? Number(size[1]) === 0 : top.zero
    });
  }
  flush();
  return items;
}

/** A text that carries a bare address is that text with that link. */
function pushText(items, text, href) {
  if (!text) return;
  if (href || !/https?:\/\//i.test(text)) { if (hasWord(text)) items.push({ text, href }); return; }
  let from = 0;
  for (const m of text.matchAll(/[<([]?(https?:\/\/[^\s<>"')\]]+)[>)\]]?/gi)) {
    const before = text.slice(from, m.index).trim();
    items.push({ text: hasWord(before) ? before : '', href: m[1].replace(/[.,;:]+$/, '') });
    from = m.index + m[0].length;
  }
  const rest = text.slice(from).trim();
  if (hasWord(rest)) items.push({ text: rest, href: '' });
}

function textItems(text) {
  const items = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = tidy(raw.slice(0, 20000).replace(/^(?:\s*>)+/, '').replace(/\[([^\]]{1,300})\]\((https?:[^)\s]{1,4000})\)/g, '$1 <$2>').replace(/\*\*/g, ''));
    if (!line) items.push({ text: '', href: '', gap: true });
    else if (/^[-=_*~–—]{3,}$/.test(line)) items.push({ text: '', href: '', rule: true });
    else pushText(items, line.replace(/^[-•*]\s+/, ''), '');
  }
  return items;
}

// ---------------------------------------------------------------------------
// What a short text in such a mail is
// ---------------------------------------------------------------------------

const any = (...res) => s => res.some(re => re.test(s));
/** Words on buttons and menus. */
const isButton = any(
  /^(?:view|see|show|browse|explore|find|discover|search|open|read)(?: (?:all|more|my|your|the|this|these|full|other|similar|details?|jobs?|offers?|vacanc\w*|on|in|it|now|\d+)\b.*)?[:>»→.! ]*$/i,
  /^(?:easy |quick )?apply(?: (?:now|here|today|online|on|with|for|to|easily)\b.*)?[:>»→.! ]*$/i,
  /^(?:click here|learn more|more(?: info\w*| details| jobs)?|details|job details|full details|save(?: (?:this )?job)?|share|forward|not interested|dismiss|here|download|get the app|app store|google play|facebook|twitter|x|instagram|youtube|linkedin|whatsapp|telegram|help(?: cent(?:er|re))?|contact(?: us)?|about(?: us)?|home|settings|my account|log ?in|sign ?(?:in|up|out)|register|terms.{0,40}|privacy(?: (?:policy|notice|statement|cent(?:er|re)).*)?|cookies?.{0,20}|faqs?|feedback|email preferences|view in browser|web version)[:>»→.! ]*$/i,
  /^(?:manage|edit|change|update|create|modify|pause|delete|stop|turn off|set up|switch off)\b.{0,40}\b(?:alerts?|preferences|settings|emails?|profile|cv|resume|search|notifications?|subscriptions?)\b/i,
  /^(?:get|earn|learn|save|win|master) (?:your|an?|up to|the)\b/i,
  /\bunsubscribe\b|^(?:try|get|upgrade|start|unlock|join|activate)\b.{0,40}\b(?:premium|free|trial|plus|pro|app|today)\b|^(?:upload|improve|build|boost|complete|refresh|review)\b.{0,20}\b(?:cv|resume|profile)\b/i,
  /^(?:عرض|شاهد|مشاهدة|تصفح|اعرض|اطلع)(?: (?:على |كل |جميع |المزيد|الوظيفة|الوظائف|التفاصيل|تفاصيل|وظائف|هذه).*)?$|^(?:المزيد|التفاصيل|تفاصيل الوظيفة|حفظ|مشاركة|هنا|اضغط هنا|تسجيل الدخول|الإعدادات|المساعدة|اتصل بنا|من نحن|سياسة الخصوصية|الشروط والأحكام)$/,
  /^(?:قدم|قدّم|تقدم|تقدّم|التقديم|التقدم|سجل|سجّل)(?: (?:الآن|الان|لل|على|هنا|إلى|الى).*)?$|(?:إلغاء|الغاء) الاشتراك|(?:إدارة|ادارة|تعديل|تغيير|تحديث|إيقاف) .{0,20}(?:التنبيه|تنبيه|الإعدادات|السيرة|ملفك|البريد)/,
  /^(?:zum |zur |alle |mehr |jetzt )(?:jobs?|stellen\w*|angebote?|anzeigen|anzeige|erfahren|bewerben|details)\b.{0,30}$|^(?:voir|consulter|postuler|ver|aplicar|postular|inscribirse|solicitar|bekijk|solliciteer|vedi|candidati|zobacz|aplikuj)(?: .{0,40})?$/i
);
/** Headings and greetings: whatever follows is not part of the job above. */
const isHeading = any(
  /^jobs? (?:you|we|that|in|near|for|picked|recommended|selected)\b/i,
  /^(?:(?:your|new|top|latest|recommended|more|today['’]?s|\d+\+?) ){1,4}(?:jobs?|vacanc(?:y|ies)|positions?|openings?|roles?|matches|results)\b/i,
  /\bjob alerts?\b|\bjobs? (?:that )?match|\bmatching (?:your|jobs)|\bjobs? (?:picked |selected |recommended )?for you\b|\bjobs similar\b|\bbased on your\b|\bjobs found\b/i,
  /^(?:hi|hello|dear|good (?:morning|day)|hallo|guten tag|bonjour|hola|ciao|مرحبا|مرحبًا|مرحباً|أهلا|أهلاً|عزيزي|عزيزتي|السلام عليكم|تحية طيبة)(?=[\s,،!]|$)/i,
  /(?:تنبيه|تنبيهات) ?(?:الوظائف|وظائف|وظيفي|وظيفة)|وظائف (?:جديدة|مناسبة|مقترحة|تناسبك|مشابهة|لك|قد)|وظيفة جديدة|الوظائف الجديدة|أحدث الوظائف/,
  /\b(?:neue|passende|aktuelle) (?:jobs|stellen)|\bnouvelles? offres?|\boffres? (?:correspondant|pour vous)|\bnuevas? (?:ofertas|vacantes)|\bofertas para ti/i
);
const isFooter = any(
  /\bunsubscribe\b|\bthis (?:e-?mail|message) (?:was|is) (?:intended|sent)|\byou(?: are|['’]re| have)? (?:receiv(?:ed|ing)) (?:this|these|job|our)|©|\(c\) ?20\d\d|\ball rights reserved\b|\bprivacy policy\b/i,
  /(?:إلغاء|الغاء) الاشتراك|(?:تلقيت|وصلتك|وصلك|تصلك|استلمت) هذ|جميع الحقوق|سياسة الخصوصية/,
  /\babmelden\b|\babbestellen\b|désabonner|désinscri|darse de baja|cancelar (?:la )?suscripci|\bafmelden\b|disiscri|wypisz/i
);
/** Small labels the boards put on a card; they say nothing about the job. */
const isBadge = any(
  /^(?:new|promoted|sponsored|featured|hot|urgent|ad|verified|premium|remote ok|viewed|closing soon|easily apply|easy apply|quick apply|actively (?:recruiting|hiring)|urgently hiring|hiring multiple candidates|fast growing|this company is actively hiring.*|be (?:an early|among the first).*|apply with .*|responds? (?:within|in|to) .*|often responds.*|top applicant.*|your (?:profile|skills?) match.*|\d+ (?:of \d+ )?(?:skills?|applicants?)\b.*)$/i,
  /^(?:\d+\+? |one |a )?.{0,40}\b(?:connections?|alum(?:ni|nus|na|s)?|school alum\w*|followers)(?: works? here| work here)?$/i,
  /^[\d.,]+ ?(?:★|☆|⭐|stars?|\/ ?5)?$|^(?:جديد|جديدة|مميز|مميزة|ممول|إعلان ممول|عاجل|التقديم السهل|تقديم سهل|موصى به)$/
);

const LABELS = [
  ['company', /^(?:company|employer|hiring company|الشركة|جهة العمل|اسم الشركة|entreprise|société|unternehmen|firma|arbeitgeber|empresa|bedrijf|azienda)\s*[:：]\s*/i],
  ['location', /^(?:job )?(?:location|city|place|region|الموقع|المدينة|مكان العمل|المكان|lieu|localisation|ort|standort|arbeitsort|ubicación|lugar|plaats|luogo|lokalizacja)\s*[:：]\s*/i],
  ['salary', /^(?:salary|pay|compensation|الراتب|salaire|gehalt|salario|stipendio)\s*[:：]\s*/i],
  ['title', /^(?:job title|position|title|المسمى الوظيفي|الوظيفة|poste|stelle|puesto)\s*[:：]\s*/i],
  ['posted', /^(?:posted(?: on)?|date(?: posted)?|published(?: on)?|تاريخ النشر|نشرت|نشر)\s*[:：]?\s*(?=\S)/i]
];

const MONEY = /(?:\b(?:SAR|AED|QAR|KWD|BHD|OMR|EGP|JOD|USD|EUR|GBP|CHF|CAD|AUD|INR|SR)\b|[$€£]|ريال|درهم|دينار|جنيه|دولار)/i;
const isSalary = s => s.length <= 90 && /[\d٠-٩]/.test(s) && MONEY.test(s);
const KIND_OF_WORK = '(?:full|part)[ -]?time|permanent|contract(?:or)?|temporary|temp|freelance|internship|fixed[ -]term|دوام كامل|دوام جزئي|عقد مؤقت|عقد|تدريب|دائم|vollzeit|teilzeit|festanstellung|befristet|temps plein|temps partiel|cdi|cdd|jornada completa|media jornada|tempo pieno';
const KIND_RE = new RegExp(`^(?:job type\\s*:\\s*|نوع (?:الوظيفة|العمل)\\s*:\\s*)?(?:${KIND_OF_WORK})(?:[ ,/|-]+(?:${KIND_OF_WORK}|job|position))*$`, 'i');
const isKindOfWork = s => KIND_RE.test(s);
const isDemand = s => /^(?:experience|الخبرة|خبرة)\b.{0,40}$|^[\d ٠-٩+–-]+(?:to [\d ]+)?(?:years?|yrs?|سنوات|سنة)\b.{0,30}$/i.test(s);

const WORK_MODES = [['remote', /\bremote\b|work from home|عن بعد|télétravail|homeoffice|teletrabajo|\bremoto\b/i], ['hybrid', /\bhybrid|هجين|hybride|híbrido/i], ['onsite', /\bon-?site\b|في الموقع|حضوري|من مقر|vor ort|sur site|presencial/i]];
const workModeOf = s => (WORK_MODES.find(([, re]) => re.test(s)) || [''])[0];
const MODE_WORD = /\s*[([]?\s*(?:\bremote\b|\bhybrid\b|\bon-?site\b|عن بعد|هجين|في الموقع|حضوري)\s*[)\]]?\s*/gi;

const DAY = 86400000;
const isoDay = ms => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '');
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

/** "2 days ago" counted from the mail's date, or a date as written. null: not about a date; '': no exact day. */
function postedDay(s, mailDate) {
  const t = s.toLowerCase().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/^(?:posted|active|published|reposted|updated|نشرت|تم النشر)\s*:?\s*/, '').trim();
  const back = n => (Number.isFinite(mailDate) ? isoDay(mailDate - n * DAY) : '');
  if (/^(?:just (?:posted|now)|today|new today|اليوم|الآن|heute|aujourd['’]hui|hoy)$/.test(t)) return back(0);
  if (/^(?:yesterday|أمس|امس|gestern|hier|ayer|منذ يوم(?: واحد)?)$/.test(t)) return back(1);
  if (/^منذ يومين$/.test(t)) return back(2);
  let m = t.match(/^(\d{1,3})(\+?)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mo)(?: ago)?$/) || t.match(/^(?:vor|il y a|hace|منذ)\s+(\d{1,3})(\+?)\s*(\S+)$/);
  if (m) {
    const n = Number(m[1]);
    const unit = m[3];
    if (m[2]) return '';
    if (/^(?:m|min|minut|h|hr|hour|stund|heure|hora|دقيق|دقائق|ساع)/.test(unit) && !/^mo/.test(unit)) return back(0);
    if (/^(?:d|day|tag|jour|día|dia|يوم|أيام|ايام)/.test(unit)) return back(n);
    if (/^(?:w|semaine|semana|أسبوع|اسبوع|أسابيع)/.test(unit)) return back(n * 7);
    return '';
  }
  if (/^منذ\s/.test(t)) return '';
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return isoDay(Date.UTC(m[1], m[2] - 1, m[3]));
  m = t.match(/^(\d{1,2})[ -]([a-z]{3})[a-z]*[ ,-]+(\d{4})$/) || (t.match(/^([a-z]{3})[a-z]* (\d{1,2}),? (\d{4})$/) || []).filter((x, i) => i < 4).reduce((a, x, i) => { a[[0, 2, 1, 3][i]] = x; return a; }, []);
  if (m.length === 4 && MONTHS.includes(m[2])) return isoDay(Date.UTC(m[3], MONTHS.indexOf(m[2]), m[1]));
  return null;
}

const EMPLOYER_WORD = /\b(?:group|company|co|ltd|llc|inc|corp|plc|gmbh|est|trading|services|solutions|hospital|clinics?|bank|hotels?|holdings?|contracting|industries|university|school|consult\w*|recruitment|agency|airlines?|airport)\b\.?|شركة|مجموعة|مؤسسة|مستشفى|بنك|مصرف|جامعة|مدارس|فندق/i;
const RATING = /^[1-5][.,]\d ?(?:★|☆|⭐|stars?)?$/i;
const RATED_NAME = /^(.{2,100}?) [1-5][.,]\d ?(?:★|⭐)$/;
const DASH = /\s+[-–—]\s+/;
const placeCache = new Map();
/** Is this whole text a place? "Example - Gulf" and an employer named after a city are not. */
function isPlace(s) {
  if (!s || s.length > 90) return false;
  const first = s.split(DASH)[0];
  if (first !== s && !isPlace(first)) return false;
  if (!placeCache.has(s)) {
    if (placeCache.size > 5000) placeCache.clear();
    const p = EMPLOYER_WORD.test(s) && !/,|،/.test(s) ? null : resolvePlace(s);
    placeCache.set(s, Boolean(p && (p.countries.length > 0 || p.remote)));
  }
  return placeCache.get(s);
}

// ---------------------------------------------------------------------------
// Cards: the texts that belong to one job
// ---------------------------------------------------------------------------

const isBoardName = s => /^(?:[\w-]+\.)+[a-z]{2,}$/i.test(s) || BOARDS.some(b => b.name.toLowerCase() === s.toLowerCase());
const isTitle = s => s.length >= 2 && s.length <= 200 && /\p{L}{2}/u.test(s) && !/^https?:/i.test(s) && !isButton(s) && !isHeading(s) && !isBadge(s) && !isFooter(s) && !isBoardName(s);

/** Groups the texts of a mail by the job they belong to. */
function collectCards(items, { opaque = true } = {}) {
  const links = new Map();
  const linkOf = href => { if (!links.has(href)) links.set(href, readLink(href)); return links.get(href); };
  const cards = [];
  const byKey = new Map();
  const titled = items.some(i => i.href && isTitle(i.text) && (linkOf(i.href) || {}).kind === 'unknown');
  let current = null; // the card being filled, from its title on
  let waiting = []; // texts before a link that only says "View job"
  let ended = false;
  const start = (link, lines, above) => {
    const card = { key: link.kind === 'job' ? link.url : link.link, link: link.link, url: link.url, kind: link.kind, board: link.board, lines, above };
    cards.push(card);
    byKey.set(card.key, card);
    waiting = [];
    return card;
  };
  for (const item of items) {
    if (item.gap || item.rule) {
      if (item.rule) current = null;
      if (!current) waiting.push(item);
      continue;
    }
    const link = item.href ? linkOf(item.href) : null;
    const live = link && (link.kind === 'job' || (link.kind === 'unknown' && opaque && !ended));
    if (!live) {
      if (isFooter(item.text)) { if (cards.length > 0) ended = true; current = null; waiting = []; continue; }
      if (isHeading(item.text)) { current = null; waiting.push({ rule: true }); continue; }
      if (isButton(item.text) || isBadge(item.text)) continue;
      // A linked text on another page may still be the employer's name; further down it is an advert.
      if (item.href && current && current.lines.length > 2) continue;
      if (current) { if (current.lines.length < 10) current.lines.push(item.text); } else waiting.push(item);
      continue;
    }
    const key = link.kind === 'job' ? link.url : link.link;
    const title = isTitle(item.text);
    // A small label at the top of a linked card: the title comes next.
    if (!title && isBadge(item.text)) { if (current && current.key === key && current.lines.length === 1 && RATING.test(item.text)) current.rated = true; continue; }
    if (current && current.key === key) { if (!isButton(item.text) && !isHeading(item.text) && current.lines.length < 10) current.lines.push(item.text); continue; }
    const known = byKey.get(key);
    if (known) { if (title && !known.above && known.lines.length === 1) { known.lines.push(item.text); current = known; } continue; }
    // The employer's own name is often a second tracking link right under the title.
    if (title && link.kind === 'unknown' && current && current.lines.length === 1) { current.lines.push(item.text); continue; }
    if (title) { current = start(link, [item.text], false); continue; }
    // "View job" under a title whose own link hides its address: this is the better one.
    if (current) { if (link.kind === 'job' && current.kind === 'unknown') { Object.assign(current, { url: link.url, link: link.link, kind: 'job', board: link.board }); byKey.set(key, current); } continue; }
    if (link.kind === 'unknown' && titled) continue;
    if (waiting.some(w => w.text)) start(link, waiting, true);
  }
  // Texts above a link: find where the job begins.
  const above = cards.filter(c => c.above);
  for (const card of above) card.lines = blockAbove(card.lines);
  if (above.length > 0) {
    const first = above[0];
    const at = lines => lines.findIndex(l => splitParts(l).some(isPlace) || LABELS[1][1].test(l));
    const here = at(first.lines);
    const second = above.slice(1).map(c => at(c.lines)).find(n => n > 0);
    const size = second || (here > 0 && splitParts(first.lines[here]).length > 1 ? 1 : 2);
    if (here > size) first.lines = first.lines.slice(here - size);
  }
  // A rating right after the first text belongs to an employer, and one mail writes all its cards alike.
  const employerFirst = cards.some(c => c.rated || RATED_NAME.test(c.lines[0] || ''));
  for (const c of cards) if (employerFirst && !c.above && c.lines.length > 1) c.lines = [c.lines[1], c.lines[0].replace(RATED_NAME, '$1'), ...c.lines.slice(2)];
  return cards.filter(c => c.lines.length > 0);
}

/** The last paragraph above the link, and the ones before it while it is too short to be a job. */
function blockAbove(waiting) {
  const lines = [];
  let paragraphs = 0;
  for (let i = waiting.length - 1; i >= 0; i--) {
    if (waiting[i].rule) { if (lines.length > 0) break; continue; }
    if (waiting[i].gap) {
      // Some mails put a blank line between title, employer and place as well.
      const spread = lines.length === paragraphs && !(lines.length === 2 && splitParts(lines[1]).length > 1);
      if (lines.length >= (spread ? 3 : 2) || (lines.length === 1 && splitTitle(lines[0]).company)) break;
      continue;
    }
    if (i === waiting.length - 1 || waiting[i + 1].gap || waiting[i + 1].rule) paragraphs++;
    lines.unshift(waiting[i].text);
  }
  return lines;
}

const splitParts = line => {
  const parts = line.split(/\s*[·•|]\s*/).map(s => s.trim()).filter(hasWord);
  // "Example - Gulf · Jeddah": where dots separate, a dash belongs to the name.
  return parts.length > 1 ? parts : parts.flatMap(p => { const d = p.split(DASH); return d.length > 1 && d.some(isPlace) ? d.map(s => s.trim()).filter(hasWord) : [p]; });
};

/** "Accountant at Example Co (Riyadh)", "محاسب في شركة المثال", "Accountant - Example Co - Riyadh" */
function splitTitle(text) {
  const out = { title: text, company: '', location: '' };
  const at = text.match(/^(.{2,150}?)\s+(?:at|@|bei|chez|لدى|في)\s+(.{2,150})$/i);
  if (at) {
    const tail = at[2].match(/^([^(]+)\(([^)]+)\)\s*$/) || at[2].match(/^(.+?)(?:,|،|\s+(?:in|في)|\s+[-–—])\s+(.+)$/i);
    if (tail && !isPlace(tail[1].trim()) && isPlace(tail[2])) return { title: at[1].trim(), company: tail[1].trim(), location: tail[2].trim() };
    return isPlace(at[2]) ? { title: at[1].trim(), company: '', location: at[2].trim() } : { title: at[1].trim(), company: at[2].trim(), location: '' };
  }
  const parts = text.split(/\s+[-–—|·]\s+/).map(s => s.trim()).filter(Boolean);
  if (parts.length >= 2 && isPlace(parts[parts.length - 1])) return { title: parts.length > 2 ? parts.slice(0, -2).join(' - ') : parts[0], company: parts.length > 2 ? parts[parts.length - 2] : '', location: parts[parts.length - 1] };
  return out;
}

/** The fields of one card, from its texts alone. */
function readCard(card, mailDate) {
  const job = { title: '', company: '', location: '', workMode: '', salary: '', postedAt: '', details: [] };
  const parts = []; // { text, line }
  let title = '';
  card.lines.forEach((raw, line) => {
    let text = tidy(sanitizeUntrustedText(raw));
    const label = LABELS.find(([, re]) => re.test(text));
    if (label) {
      const value = text.replace(label[1], '').trim();
      if (label[0] === 'title' && !title) { title = value; return; }
      if (label[0] === 'posted') { const day = postedDay(value, mailDate); if (day !== null) { job.postedAt = day; return; } } else if (label[0] !== 'title') { if (!job[label[0]]) job[label[0]] = value; return; }
    }
    if (!title) { title = text; return; }
    if (fold(text) === fold(title) || isBadge(text)) return;
    if (text.length > 100 || (text.length > 50 && /[.!?؟…]$/.test(text))) { job.details.push(text); return; }
    for (const part of splitParts(text)) {
      const day = postedDay(part, mailDate);
      if (day !== null) { job.postedAt = job.postedAt || day; continue; }
      if (isSalary(part)) { job.salary = job.salary || part; continue; }
      if (isKindOfWork(part) || isDemand(part)) { job.details.push(part); continue; }
      if (!isBadge(part) && !isButton(part)) parts.push({ text: part, line });
    }
  });
  const near = parts.slice(0, 5);
  const places = near.filter(p => isPlace(p.text));
  const names = near.filter(p => !isPlace(p.text));
  const used = new Set();
  const take = list => { list.forEach(p => used.add(p)); return list.map(p => p.text); };
  if (!job.company) {
    // Two lines that both name a place: the first is an employer called after its city.
    const namesake = places.length > 1 && parts[0] === places[0] && places[1].line !== places[0].line && (names.length === 0 || parts.indexOf(names[0]) > parts.indexOf(places[1]));
    if (namesake) job.company = take([places.shift()])[0];
    else if (names.length > 0) job.company = take([names[0]])[0];
  }
  if (!job.location) {
    const first = places[0];
    if (first) job.location = take(places.filter(p => p.line === first.line)).filter((p, i, all) => all.indexOf(p) === i).join(', ');
    // No place we know: after "Employer ·" it is still the place.
    else { const second = parts.find(p => !used.has(p) && names[0] && p.line === names[0].line); if (second) job.location = take([second])[0]; }
  }
  if (!job.company || !job.location) {
    const split = splitTitle(title);
    if (!job.company && split.company) { job.company = split.company; title = split.title; if (!job.location) job.location = split.location; } else if (!job.company && !job.location && split.location) { job.location = split.location; title = split.title; }
  }
  job.details.push(...parts.filter(p => !used.has(p)).map(p => p.text));
  job.title = title.replace(/^(?:new|جديد)\s*[:!]\s*/i, '');
  job.company = job.company.replace(/^(?:at|by|bei|chez|لدى)\s+/i, '');
  job.workMode = workModeOf(`${job.location} ${parts.map(p => p.text).join(' ')}`);
  const bare = job.location.replace(MODE_WORD, ' ').replace(/\s+,/g, ',').replace(/^[\s,،-]+|[\s,،-]+$/g, '').trim();
  job.location = hasWord(bare) ? bare : job.location;
  return job;
}

/** All jobs of one body, as cards with their fields. */
function readBody(body, { mailDate = NaN, opaque = true, host = '' } = {}) {
  const src = String(body || '').slice(0, MAX_MAIL);
  const items = isHtml(src) ? htmlItems(src) : textItems(src);
  const jobs = [];
  for (const card of collectCards(items, { opaque })) {
    const job = readCard(card, mailDate);
    if (!isTitle(job.title)) continue;
    // A link that hides its address counts as a job only when employer and place stand beside it.
    if (card.kind === 'unknown' && !(job.company && !isSender(job.company, host) && isPlace(job.location))) continue;
    const twin = card.kind === 'unknown' ? jobs.find(j => cardKey(j) === cardKey(job)) : null;
    if (!twin) jobs.push({ ...job, url: card.url, link: card.link, kind: card.kind, board: card.board });
  }
  return { jobs, items };
}

/** The board's own name and address in the footer look like an employer and a place. */
const isSender = (name, host) => {
  const n = name.toLowerCase().replace(/^www\./, '');
  const board = boardOfHost(host);
  return Boolean(host) && (onDomain(host, n) || Boolean(board && (board.name.toLowerCase() === n || board.domains.includes(n))));
};
const cardKey = j => `${fold(j.title)}|${fold(j.company)}|${fold(j.location)}`;

// ---------------------------------------------------------------------------
// Which mail is this?
// ---------------------------------------------------------------------------

const ALERT_WORDS = /\bjob ?(?:alerts?|matches|recommendations?|digest|mail|agent)\b|\b(?:new|latest|recommended|daily|matching|more|\d+\+?) (?:new )?(?:jobs?|vacanc(?:y|ies)|openings?|roles|positions)\b|\bjobs? (?:for|in|near|matching|at|you)\b|\bvacanc(?:y|ies)\b|وظائف|وظيفة|تنبيه وظيفي|stellenangebot|stellenanzeige|neue stellen|suchagent|offres? d['’]emploi|alerte emploi|nouvelles offres|ofertas? de (?:empleo|trabajo)|alerta de empleo|\bvagas?\b|\bvacatures?\b|offerte di lavoro|oferty pracy/i;
const OTHER_SUBJECT = /\b(?:sent you|messaged you|replied to you|new message|inmail|wants to connect|invitation to|connection request|your (?:job )?application|application (?:was |has been )?(?:sent|received|submitted|viewed|confirmation|status)|you applied|thank(?:s| you) for (?:applying|your)|interview (?:invitation|request|scheduled|confirmation)|verify your|verification code|security (?:alert|code)|reset your|your password|receipt|invoice|viewed your profile|profile views?)\b|رسالة جديدة|أرسل(?:ت)? (?:لك|إليك)|طلب(?:ك| التوظيف| التقديم)|دعوة (?:لمقابلة|للتواصل|إلى)|موعد المقابلة|رمز التحقق|كلمة المرور|deine bewerbung|ihre bewerbung|votre candidature|tu candidatura/i;
const PERSONAL = /\b(?:came across|found|saw|reviewed|looked at|impressed by) your (?:profile|cv|resume|background|experience)\b|\byour (?:profile|cv|background|experience) (?:caught|stood|looks|seems|matches what)\b|\bi(?:['’]m| am) (?:currently )?(?:recruiting|hiring|reaching out|working on|looking for|a recruiter)\b|\bwould you be (?:open|interested|available)\b|\bare you (?:open to|available|interested)\b|\blet me know (?:if|when|your)\b|\b(?:quick|short) (?:call|chat)\b|(?:اطلعت على|شاهدت|راجعت) (?:ملفك|سيرتك)|هل أنت مهتم|يسعدني التواصل|أتواصل معك|ihr profil|votre profil a|tu perfil me/i;
const AUTOMATED = /no-?reply|alert|notif|mailer/i;
const WEBMAIL = /^(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|proton|protonmail|aol|gmx)\./i;

const addressIn = s => (String(s || '').match(/[\w.+=-]+@[\w-]+(?:\.[\w-]+)+/) || [''])[0].toLowerCase();

/** The sender and subject a forwarded mail quotes above the original. */
function forwardedFrom(items) {
  const head = items.slice(0, 40).map(i => i.text).join('\n');
  const from = head.match(/(?:^|\n)\*?(?:from|von|de|من)\s*:\*?\s*([^\n]{3,300})(?:\n([^\n]{0,200}))?/i);
  const address = from && (addressIn(from[1]) || addressIn(from[2]));
  const subject = head.match(/(?:^|\n|\s)\*?(?:subject|betreff|objet|asunto|الموضوع)\s*:\*?\s*([^\n]{2,300})/i);
  return address ? { from: address, subject: subject ? subject[1] : '' } : null;
}

/** @returns {{board: object|null, why: string, opaque: boolean}} why: the reason it is not read, '' when it is */
function recogniseSender(from, subject, { personal = false } = {}) {
  const address = addressIn(from);
  const [local, host = ''] = address.split('@');
  const board = boardOfHost(host);
  const subj = String(subject || '');
  const says = ALERT_WORDS.test(subj) || /\bjobs?\b|\balerts?\b|وظائف/i.test(address ? `${from}`.replace(address, '') + ` ${local.replace(/[-_.]/g, ' ')}` : from || '');
  const not = why => ({ board, why, opaque: false });
  if (OTHER_SUBJECT.test(subj)) return not('a message or an application notice, not a job alert');
  if (board && board.senders && !board.senders.includes(address)) return not(`${board.name} does not send job alerts from this address`);
  if (board && board.agency && (personal || !(says || AUTOMATED.test(local)))) return not('a recruiter’s own message, not a job alert');
  if (board) return { board, why: '', opaque: true };
  if (personal) return not('a personal message, not a job alert');
  if (WEBMAIL.test(host)) return not('sent by a person, not by a job board');
  if ((address || subj) && !says) return not('nothing in the sender or subject says it is a job alert');
  // A sender that only calls itself by a board's name gets its plain job links read, nothing hidden.
  const shown = String(from || '').replace(address, '').toLowerCase();
  const borrowed = address && BOARDS.some(b => shown.includes(b.name.toLowerCase()));
  return { board: null, why: '', opaque: !borrowed };
}

/**
 * Reads one job alert mail. Opens no link and sends nothing.
 * @param {{from?: string, subject?: string, date?: string|number|Date, html?: string, text?: string}} mail
 * @returns {{board: string, name: string, isAlert: boolean, why: string, jobs: object[], warnings: object[]}}
 *   `jobs` are rows for importJobs; `why` says why a mail gave none
 */
function readAlertEmail({ from = '', subject = '', date = '', html = '', text = '' } = {}) {
  const mailDate = date === '' || date === null || date === undefined ? NaN : new Date(date).getTime();
  const src = String(html || text || '').slice(0, MAX_MAIL);
  const items = isHtml(src) ? htmlItems(src) : textItems(src);
  const seen = items.map(i => i.text).filter(Boolean).join('\n');
  // Three jobs or an automatic address make a mailing, however friendly its words.
  const posts = new Set(items.filter(i => i.href).map(i => readLink(i.href)).filter(l => l && l.kind === 'job').map(l => l.url));
  const personal = posts.size < 3 && !AUTOMATED.test(addressIn(from).split('@')[0]) && PERSONAL.test(seen.slice(0, 20000));
  let sender = recogniseSender(from, subject, { personal });
  if (!sender.board) {
    const original = forwardedFrom(items);
    if (original) sender = recogniseSender(original.from, original.subject || subject, { personal });
  }
  const answer = (why, jobs = []) => ({ board: sender.board ? sender.board.id : '', name: sender.board ? sender.board.name : '', isAlert: !sender.why, why, jobs, warnings: detectPromptInjection(`${subject}\n${seen}`).findings });
  if (sender.why) return answer(sender.why);

  const bodies = [html, text].filter(b => String(b || '').trim()).map(b => readBody(b, { mailDate, opaque: sender.opaque, host: addressIn(from).split('@')[1] || '' }).jobs);
  const fullness = jobs => jobs.reduce((n, j) => n + 1 + Boolean(j.company) + Boolean(j.location), 0);
  const [best = [], other = []] = bodies.sort((a, b) => fullness(b) - fullness(a));
  const jobs = best.map(j => {
    const same = other.find(o => o.url === j.url) || {};
    return toRow({ ...j, company: j.company || same.company || '', location: j.location || same.location || '' }, sender.board);
  });
  return answer(jobs.length > 0 ? '' : 'no job found in this mail', jobs);
}

function toRow(j, board) {
  const source = (j.board || board || { id: 'web' }).id;
  const place = resolvePlace(j.location);
  const description = [j.salary, ...j.details].filter(Boolean).join('\n').slice(0, 2000);
  return {
    title: j.title, company: j.company, location: j.location, country: place.countries.length === 1 ? place.countries[0] : '', url: j.url, source,
    ...(j.postedAt ? { postedAt: j.postedAt } : {}), ...(j.workMode ? { workMode: j.workMode } : {}), ...(j.salary ? { salary: j.salary } : {}),
    ...(description ? { description, descriptionStatus: 'partial' } : {})
  };
}

/**
 * Reads many mails and merges what several of them carry.
 * @param {object[]} mails - as for readAlertEmail; a mail may have `error` instead when its file could not be read
 * @returns {{jobs: object[], boards: string[], mails: object[], repeated: number}}
 */
function readAlertEmails(mails) {
  const jobs = [];
  const byUrl = new Map();
  const byText = new Map();
  const report = [];
  let repeated = 0;
  for (const mail of Array.isArray(mails) ? mails : []) {
    const label = { ...(mail && mail.file ? { file: mail.file } : {}), subject: tidy(mail && mail.subject).slice(0, 150) };
    if (!mail || mail.error) { report.push({ ...label, board: '', found: 0, why: (mail && mail.error) || 'empty' }); continue; }
    const read = readAlertEmail(mail);
    report.push({ ...label, board: read.board, found: read.jobs.length, why: read.why, ...(read.warnings.length > 0 ? { warnings: read.warnings } : {}) });
    for (const row of read.jobs) {
      const key = row.company && row.location ? cardKey(row) : '';
      const hidden = r => (readLink(r.url) || {}).kind !== 'job';
      const alike = key ? byText.get(key) : null;
      // The same words behind two real job links may be two posts, so the save decides that. A link that hides its address has only its words.
      const known = byUrl.get(row.url) || (alike && (hidden(row) || hidden(alike)) ? alike : null);
      if (!known) {
        const kept = { ...row };
        jobs.push(kept);
        byUrl.set(kept.url, kept);
        if (key && !alike) byText.set(key, kept);
        continue;
      }
      repeated++;
      if (hidden(known) && !hidden(row)) Object.assign(known, { url: row.url, source: row.source });
      for (const [k, v] of Object.entries(row)) if (!known[k]) known[k] = v;
      if (row.postedAt && row.postedAt < known.postedAt) known.postedAt = row.postedAt;
      if ((row.description || '').length > (known.description || '').length) known.description = row.description;
      byUrl.set(row.url, known);
    }
  }
  return { jobs, boards: [...new Set(report.filter(r => r.found > 0 && r.board).map(r => r.board))], mails: report, repeated };
}

// ---------------------------------------------------------------------------
// Saved mails: .eml, .html, .txt
// ---------------------------------------------------------------------------

function toText(bytes, charset) {
  try { return new TextDecoder(String(charset || 'utf-8').trim() || 'utf-8').decode(bytes); } catch (_) { return bytes.toString('utf8'); }
}

function fromQuotedPrintable(s, { header = false } = {}) {
  const src = header ? s.replace(/_/g, ' ') : s.replace(/=[ \t]*\r?\n/g, '');
  return Buffer.from(src.replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
}

/** "=?UTF-8?B?...?=" as written in subjects and names. */
function readHeaderText(value) {
  const joined = String(value || '').replace(/(\?=)\s+(=\?)/g, '$1$2');
  const decoded = joined.replace(/=\?([\w.:-]{2,40})(?:\*[\w-]*)?\?([bq])\?([^?\s]*)\?=/gi, (_, charset, how, data) => toText(/b/i.test(how) ? Buffer.from(data, 'base64') : fromQuotedPrintable(data, { header: true }), charset));
  // Headers sent as plain UTF-8 arrive here byte by byte.
  return /[\u0080-\u00ff]/.test(decoded) && !/[\u0100-\uffff]/.test(decoded) ? toText(Buffer.from(decoded, 'latin1'), 'utf-8') : decoded;
}

/** A part's headers and body. `raw` holds one character per byte. */
function splitPart(raw) {
  const gap = raw.match(/\r?\n\r?\n/);
  const head = gap ? raw.slice(0, gap.index) : raw;
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = line.match(/^([\w-]+):\s?(.*)$/);
    if (m && !(m[1].toLowerCase() in headers)) headers[m[1].toLowerCase()] = m[2].trim();
  }
  return { headers, body: gap ? raw.slice(gap.index + gap[0].length) : '' };
}

const param = (header, name) => { const m = String(header || '').match(new RegExp(`[;\\s]${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i')); return m ? m[1] || m[2] || '' : ''; };

/**
 * A saved mail as readAlertEmail wants it. Mails attached to it come in `attached`.
 * @param {Buffer|string} source
 */
function readEml(source, depth = 0) {
  const raw = Buffer.isBuffer(source) ? source.toString('latin1') : Buffer.from(String(source), 'utf8').toString('latin1');
  const top = splitPart(raw.replace(/^(?:\u00ef\u00bb\u00bf)?\s*/, ''));
  const mail = { from: readHeaderText(top.headers.from), subject: readHeaderText(top.headers.subject), date: top.headers.date || '', html: '', text: '', attached: [] };
  const walk = ({ headers, body }, level) => {
    const type = (headers['content-type'] || 'text/plain').toLowerCase();
    if (type.startsWith('multipart/') && level < 10) {
      const boundary = param(headers['content-type'], 'boundary');
      if (boundary) for (const part of `\n${body}`.split(`\n--${boundary}`).slice(1)) if (!part.startsWith('--')) walk(splitPart(part.replace(/^[ \t]*\r?\n/, '')), level + 1);
      return;
    }
    const how = (headers['content-transfer-encoding'] || '').toLowerCase().trim();
    const bytes = how === 'base64' ? Buffer.from(body, 'base64') : how === 'quoted-printable' ? fromQuotedPrintable(body) : Buffer.from(body, 'latin1');
    if (type.startsWith('message/rfc822')) { if (depth < 3) mail.attached.push(readEml(bytes, depth + 1)); return; }
    if (/^attachment/i.test(headers['content-disposition'] || '')) return;
    const kind = type.startsWith('text/html') ? 'html' : type.startsWith('text/plain') ? 'text' : '';
    if (kind && !mail[kind]) mail[kind] = toText(bytes, param(headers['content-type'], 'charset'));
  };
  walk(top, 0);
  return mail;
}

/** Text or a page a person saved or pasted, with the mail's own first lines if they are there. */
function readLoose(source) {
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(String(source || ''), 'utf8');
  const start = bytes.subarray(0, 4000).toString('latin1');
  if (/^(?:\u00ef\u00bb\u00bf)?\s*[\w-]+:[^\n]*\n/.test(start) && /^(?:mime-version|content-type|received|delivered-to|message-id)\s*:/im.test(start)) return readEml(bytes);
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
  const body = toText(bytes, wide || (start.match(/<meta[^>]{0,200}charset\s*=\s*["']?([\w-]+)/i) || [])[1] || 'utf-8');
  if (isHtml(body)) return { from: '', subject: unescapeHtml((body.slice(0, 20000).match(/<title[^>]{0,200}>([^<]{0,300})/i) || [])[1] || ''), date: '', html: body, text: '', attached: [] };
  const head = {};
  for (const line of body.slice(0, 3000).split(/\r?\n/, 12)) {
    const m = line.match(/^\s*(from|subject|date|sent|من|الموضوع|التاريخ)\s*:\s*(.+)$/i);
    if (m) head[{ 'من': 'from', 'الموضوع': 'subject', 'التاريخ': 'date', sent: 'date' }[m[1].toLowerCase()] || m[1].toLowerCase()] = m[2].trim();
  }
  return { from: head.from || '', subject: head.subject || '', date: Number.isNaN(Date.parse(head.date)) ? '' : head.date, html: '', text: body, attached: [] };
}

/**
 * The same for saved mails. A folder stands for the mails in it.
 * @param {string|string[]} files
 */
function readAlertFiles(files) {
  const mails = [];
  const open = (file, listed) => {
    const name = path.basename(file);
    const failed = error => mails.push({ file: name, subject: '', error });
    try {
      const info = fs.statSync(file);
      if (info.isDirectory()) { if (!listed) for (const f of fs.readdirSync(file).sort()) if (/\.(?:eml|html?|txt)$/i.test(f)) open(path.join(file, f), true); return; }
      if (!/\.(?:eml|html?|txt)$/i.test(name)) { failed('only .eml, .html and .txt can be read; save the mail as one of these'); return; }
      if (info.size > MAX_FILE) { failed('the file is larger than 25 MB'); return; }
      const bytes = fs.readFileSync(file);
      const mail = /\.eml$/i.test(name) ? readEml(bytes) : readLoose(bytes);
      const add = m => { mails.push({ ...m, file: name }); m.attached.forEach(add); };
      // A wrapper that only carries other mails has nothing of its own to read.
      if (mail.attached.length > 0 && !recogniseSender(mail.from, mail.subject).board) mail.attached.forEach(add); else add(mail);
    } catch (err) { failed(`could not be read (${err.code || err.message})`); }
  };
  for (const f of [].concat(files || [])) open(String(f), false);
  return readAlertEmails(mails);
}

// ---------------------------------------------------------------------------
// The mail searches
// ---------------------------------------------------------------------------

const INDEED_SENDERS = ['alert@indeed.com', 'jobalerts@indeed.com', 'jobalert.indeed.com', 'match.indeed.com'];
const SUBJECT_WORDS = ['job', 'jobs', 'vacancy', 'vacancies', 'alert', 'وظائف', 'وظيفة', 'الوظائف'];
const ALERT_SUBJECTS = ['job alert', 'job alerts', 'new jobs', 'jobs for you', 'recommended jobs', 'تنبيه وظائف', 'تنبيه الوظائف', 'وظائف جديدة', 'وظائف مناسبة', 'neue jobs', 'neue stellen', "offres d'emploi", 'ofertas de empleo'];
const LEAVE_OUT = ['your application', 'sent you a message', 'interview', 'verification', 'password'];

/**
 * Searches that find job alerts and nothing private: by sender and subject only.
 * @param {{since?: number|string|Date, now?: number}} [options] - days back, or a date; 14 days when left out
 */
function alertSearches({ since = 14, now = Date.now() } = {}) {
  const back = typeof since === 'number' || /^\d{1,3}$/.test(String(since)) ? now - Number(since) * DAY : new Date(since).getTime();
  const day = isoDay(back);
  if (!day) throw new Error('"since" must be a number of days or a date');
  const exact = [...BOARDS.flatMap(b => b.senders || []), ...INDEED_SENDERS];
  const domains = BOARDS.filter(b => !b.senders && b.id !== 'indeed').flatMap(b => (b.agency || b.id === 'glassdoor' ? [b.domains.find(d => d.endsWith('.com')), ...b.domains.filter(d => /\.(?:ae|co\.uk)$/.test(d))] : b.domains));
  const q = s => `"${s}"`;
  const groups = [
    { what: 'LinkedIn, Indeed and Google, by their alert addresses', from: exact, subject: [] },
    { what: 'the other boards, when the subject speaks of jobs', from: domains, subject: SUBJECT_WORDS },
    { what: 'alerts from any other board, by their subject', from: [], subject: ALERT_SUBJECTS }
  ];
  const gmail = ({ from, subject }) => [from.length > 0 ? `from:(${from.join(' OR ')})` : '', subject.length > 0 ? `subject:(${subject.map(s => (/\s/.test(s) ? q(s) : s)).join(' OR ')})` : '', `-subject:(${LEAVE_OUT.map(s => (/\s/.test(s) ? q(s) : s)).join(' OR ')})`, `after:${day.replace(/-/g, '/')}`].filter(Boolean).join(' ');
  const outlook = ({ from, subject }) => [from.length > 0 ? `(${from.map(s => `from:${q(s)}`).join(' OR ')})` : '', subject.length > 0 ? `(${subject.map(s => `subject:${q(s)}`).join(' OR ')})` : '', `received>=${day}`, ...LEAVE_OUT.map(s => `NOT subject:${q(s)}`)].filter(Boolean).join(' AND ').replace(/ AND NOT /g, ' NOT ');
  return {
    since: day,
    gmail: groups.map(g => ({ what: g.what, query: gmail(g) })),
    outlook: groups.map(g => ({ what: g.what, query: outlook(g) })),
    plain: groups.map(g => ({ ...g, notSubject: LEAVE_OUT, after: day }))
  };
}

// ---------------------------------------------------------------------------
// Which alerts to switch on
// ---------------------------------------------------------------------------

const slug = s => fold(s).replace(/ /g, '-');
const enc = encodeURIComponent;
const GULF = ['SA', 'AE', 'QA', 'KW', 'BH', 'OM'];
const LEVANT_EGYPT = ['EG', 'JO', 'LB'];
const countrySlug = cc => slug(countryName(cc)).replace('united-arab-emirates', 'uae');
const TANQEEB = { SA: 'saudi', AE: 'uae', EG: 'egypt', KW: 'kuwait', QA: 'qatar', JO: 'jordan' };
const PAGE_GROUP = { AE: 'michaelpage.ae', GB: 'michaelpage.co.uk', FR: 'michaelpage.fr', DE: 'michaelpage.de', NL: 'michaelpage.nl' };
const NO_INDEED = ['JO', 'LB', 'TN', 'DZ', 'IQ', 'LY', 'YE', 'SY', 'SD', 'PS'];
const inGoogle = (t, p) => `https://www.google.com/search?q=${enc(`${t} jobs ${p.city || countryName(p.cc)}`)}&udm=8`;
const ON_RESULTS = 'On the results page press the job alert button ("Create job alert", "Email me jobs like these"), confirm the email address and pick daily.';

/** In the order of what they usually bring. `perPlace: false`: one alert covers all cities of a country. */
const SETUP = [
  { id: 'linkedin', account: true, page: (t, p) => `https://www.linkedin.com/jobs/search/?keywords=${enc(t)}&location=${enc([p.city, countryName(p.cc)].filter(Boolean).join(', '))}${p.remote ? '&f_WT=2' : ''}`, how: 'Switch on "Set alert" above the list. Then open "Job alerts" on the Jobs page and choose Daily and Email.' },
  { id: 'bayt', in: [...GULF, ...LEVANT_EGYPT, 'MA', 'TN', 'DZ', 'IQ', 'PK'], account: true, page: (t, p) => `https://www.bayt.com/en/${countrySlug(p.cc)}/jobs/${slug(t)}-jobs${p.city ? `-in-${slug(p.city)}` : ''}/`, how: `${ON_RESULTS} One account holds 15 alerts.` },
  { id: 'gulftalent', in: [...GULF, ...LEVANT_EGYPT], account: true, page: (t, p) => (p.city ? `https://www.gulftalent.com/${countrySlug(p.cc)}/jobs/${slug(p.city)}/title/${slug(t)}` : `https://www.gulftalent.com/jobs/search?pos_title=${enc(t)}`), how: ON_RESULTS },
  { id: 'naukrigulf', in: GULF, account: true, page: (t, p) => `https://www.naukrigulf.com/${slug(t)}-jobs-in-${p.city ? slug(p.city) : countrySlug(p.cc)}`, how: ON_RESULTS },
  { id: 'wuzzuf', in: ['EG'], account: true, page: t => `https://wuzzuf.net/search/jobs/?q=${enc(t)}`, perPlace: false, how: ON_RESULTS },
  { id: 'indeed', notIn: NO_INDEED, account: false, page: (t, p) => `https://${p.cc === 'US' ? 'www' : p.cc === 'GB' ? 'uk' : p.cc.toLowerCase()}.indeed.com/jobs?q=${enc(t)}&l=${enc(p.city)}`, how: 'Enter the email address in the box "Get new jobs for this search by email", then confirm it in the mail Indeed sends.' },
  { id: 'google', account: true, page: inGoogle, how: 'Switch on the alert for this search beside the job list. Google does not show it in every country; where it is missing, leave it out.' },
  { id: 'michaelpage', in: Object.keys(PAGE_GROUP), account: false, page: (t, p) => `https://www.${PAGE_GROUP[p.cc]}/jobs/${slug(t)}${p.city ? `/${slug(p.city)}` : ''}`, how: 'Press "Create job alert", enter the email address and pick daily.' },
  { id: 'hays', in: [...GULF, 'GB'], account: false, page: (t, p) => (p.cc === 'GB' ? 'https://www.hays.co.uk/jobs/alerts' : 'https://www.hays.ae/jobs/alerts'), perPlace: false, perTitle: false, how: 'Search for the title and place, press "Get alerts for this search" and confirm it by mail.' },
  { id: 'akhtaboot', in: ['JO', 'SA', 'AE', 'QA', 'LB'], account: true, page: (t, p) => `https://www.akhtaboot.com/en/${countrySlug(p.cc).replace(/^uae$/, 'united-arab-emirates')}/jobs`, perPlace: false, how: ON_RESULTS },
  { id: 'tanqeeb', in: Object.keys(TANQEEB), account: true, page: (t, p) => `https://${TANQEEB[p.cc]}.tanqeeb.com/jobs/search?keywords=${enc(t)}`, perPlace: false, how: ON_RESULTS },
  { id: 'glassdoor', account: true, page: (t, p) => `https://www.glassdoor.com/Job/jobs.htm?sc.keyword=${enc([t, p.city || countryName(p.cc)].join(' '))}`, how: 'Press "Create job alert" and pick daily.' },
  { id: 'jooble', account: false, page: (t, p) => `https://${p.cc === 'US' ? '' : `${p.cc === 'GB' ? 'uk' : p.cc.toLowerCase()}.`}jooble.org/SearchResult?ukw=${enc(t)}&rgns=${enc(p.city)}`, how: 'Switch on "Get new jobs by email" on the results page.' }
];

// About half a minute each: five minutes in all.
const IN_ONE_SITTING = 10;

/**
 * The alerts worth having for this user, the best ten first. The user creates them, never the assistant.
 * @param {object} plan - from buildPlan()
 */
function alertSetup(plan) {
  const titles = (plan && plan.titles) || [];
  const countries = (plan && plan.countries) || [];
  const cities = (plan && plan.cities) || [];
  if (titles.length === 0) throw new Error('No job title yet. Ask the user what work they want.');
  const remote = Boolean(plan.remoteOnly);
  const places = [
    ...cities.map(c => ({ city: remote ? '' : c.name, cc: c.country, remote })),
    ...countries.filter(c => !cities.some(x => x.country === c.code)).map(c => ({ city: '', cc: c.code, remote }))
  ].filter((p, i, all) => all.findIndex(x => x.city === p.city && x.cc === p.cc) === i);
  if (places.length === 0) throw new Error('No country yet. Ask the user where they want to work.');
  const rows = [];
  SETUP.forEach((s, rank) => boardTitles(titles, 4).forEach((title, t) => places.slice(0, 6).forEach((p, i) => {
    if ((s.in && !s.in.includes(p.cc)) || (s.notIn && s.notIn.includes(p.cc)) || (s.perTitle === false && t > 0)) return;
    const open = s.page(title, p);
    const city = s.perPlace === false ? '' : p.city;
    if (rows.some(r => r.open === open && r.title === title)) return;
    // Every board once comes first; LinkedIn is worth a second title and city before the smallest boards.
    rows.push({ order: rank + (t + i) * (s.id === 'linkedin' ? 5 : 20), board: s.id, name: BOARDS.find(b => b.id === s.id).name, title, place: [city, countryName(p.cc)].filter(Boolean).join(', '), open, frequency: 'daily', how: s.how, account: s.account });
  })));
  const ordered = rows.sort((a, b) => a.order - b.order).map(({ order, ...r }) => r);
  return { now: ordered.slice(0, IN_ONE_SITTING), later: ordered.slice(IN_ONE_SITTING), minutes: Math.ceil(Math.min(ordered.length, IN_ONE_SITTING) / 2), who: 'the user switches these on, signed in as themselves' };
}

module.exports = { readAlertEmail, readAlertEmails, readAlertFiles, readEml, readLoose, readBody, alertSearches, alertSetup };
