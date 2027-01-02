'use strict';

/**
 * JobHunt Crew — Results of other tools
 *
 * Takes the jobs that a scraper, a job data service or a connector of the user's own brought home:
 * a file or the answer itself, as JSON, JSON lines, a table (CSV, tabs, Markdown) or "Label: value"
 * text. Columns are found by their name and, when the names say nothing, by what is in them.
 * Returns rows for importJobs(), and every entry it could not use with the reason.
 *
 * @module lib/discovery/outside-results
 */

const fs = require('fs');
const { fold, countryCode, resolvePlace } = require('./places');
const { fieldOf } = require('./titles');
const { boardFromUrl } = require('./own-boards');
const { coerceEpochOrIso, stripTagsLinear, decodeHtmlEntities } = require('./ats/public-feeds');

const MAX_FILE_BYTES = 400 * 1024 * 1024; // shortcut: read in one piece, stream it if larger exports turn up
const DAY = 86400000;

const keyOf = name => fold(name).replace(/ /g, '');
const words = s => s.split(' ').map(keyOf);

// Column names, best first, compared without case, spaces and signs. A nested field is its path: company.name -> companyname.
const NAMES = {
  title: [...words('job_title title position_title position_name job_name vacancy_title vacancy job_position designation role stellenangebotstitel intitule position'), ...['المسمى الوظيفي', 'مسمى الوظيفة', 'عنوان الوظيفة', 'الوظيفة'].map(keyOf)],
  company: [...words('company_name company company_display_name company_object.name employer_name employer employer_display_name organization_name organisation_name organization organisation hiring_organization.name hiring_organization arbeitgeber entreprise.nom'), ...['اسم الشركة', 'الشركة', 'جهة العمل'].map(keyOf)],
  location: [...words('location job_location location_display_name location_name location.name position_location_display formatted_location locations place job_location.address workplace lieu_travail.libelle job_geo candidate_required_location location_restrictions'), ...['الموقع', 'مكان العمل', 'المكان'].map(keyOf)],
  city: [...words('city job_city job_location.address.address_locality location.city address_locality arbeitsort.ort'), keyOf('المدينة')],
  country: [...words('country_code job_country country countries job_location.address.address_country location.country location.country_code address_country'), ...['الدولة', 'البلد'].map(keyOf)],
  own: words('job_url_direct external_apply_link external_url externe_url company_apply_url final_url employer_url'),
  link: [...words('job_url url link job_link job_page_url position_uri redirect_url source_url jobposting_url apply_link apply_url job_apply_link application_url source_link absolute_url application_link href job_google_link sharing_link share_link'), ...['الرابط', 'رابط الوظيفة', 'رابط'].map(keyOf)],
  posted: [...words('date_posted job_posted_at_datetime_utc iso_date posted_at_timestamp job_posted_at_timestamp posted_at published_at first_published posted_date publication_start_date published created created_at posted_on posting_date date_creation publication_date pub_date date posted_time posted detected_extensions.posted_at job_posted_at posted_at_relative updated'), ...['تاريخ النشر', 'تاريخ الإعلان', 'التاريخ'].map(keyOf)],
  deadline: [...words('valid_through application_close_date expiration_date expire_at deadline closing_date apply_by'), ...['آخر موعد للتقديم', 'تاريخ الانتهاء'].map(keyOf)],
  description: [...words('description job_description description_text full_description description_html description_md job_details details body content text qualification_summary snippet summary listing_summary'), ...['الوصف الوظيفي', 'وصف الوظيفة', 'الوصف'].map(keyOf)],
  salary: [...words('salary salary.text salary_text salary_string salary_info salary_range compensation detected_extensions.salary pay'), keyOf('الراتب')],
  salaryMin: words('min_amount salary_min min_salary job_min_salary salary.min minimum_salary'),
  salaryMax: words('max_amount salary_max max_salary job_max_salary salary.max maximum_salary'),
  currency: words('currency salary_currency job_salary_currency salary.currency salary_currency_code'),
  period: words('interval salary_period job_salary_period salary.period pay_period'),
  mode: [...words('is_remote job_is_remote remote has_remote work_from_home is_work_from_home work_from_home_type detected_extensions.work_from_home work_arrangement workplace_types workplace_type work_mode remote_type work_type remote_status work_remote_allowed is_hybrid hybrid'), ...['طريقة العمل', 'نمط العمل'].map(keyOf)],
  site: words('site source board job_board platform portal source_name site_name'),
  via: words('via job_publisher publisher'),
  id: words('job_id id position_id job_key job_handle requisition_id reference refnr'),
  closed: words('is_expired is_closed expired closed'),
  seenAt: words('scraped_at crawled_at fetched_at extracted_at')
};
// Conditions such as "nationals only" often stand apart from the main text.
const EXTRA_TEXT = words('preferred_candidate requirements qualifications skills_text');
const NAMED = new Set([...Object.values(NAMES).flat(), ...EXTRA_TEXT]);
const ONLY_A_PART = new Set(words('snippet summary listing_summary qualification_summary'));
const EMPTY = /^(?:nan|nat|none|null|undefined|n\/a|-)?$/i;

const plain = v => {
  if (typeof v === 'string') { const s = v.trim(); return EMPTY.test(s) ? '' : s; }
  return v === null || v === undefined || Number.isNaN(v) ? '' : v;
};
const isLink = v => typeof v === 'string' && /^(?:https?:\/\/|www\.)[^\s]+$/i.test(v);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

const keys = new Map();
const keyFor = name => { if (!keys.has(name)) { if (keys.size > 20000) keys.clear(); keys.set(name, keyOf(name)); } return keys.get(name); };

/** One entry as a map from cleaned path to value, three levels deep. */
function flatten(entry) {
  const flat = new Map();
  const walk = (node, prefix, depth) => {
    for (const [name, raw] of Object.entries(node)) {
      const key = prefix + keyFor(name);
      const value = plain(raw);
      if (value === '') continue;
      if (isObject(value)) { if (depth < 3) walk(value, key, depth + 1); continue; }
      if (!flat.has(key)) flat.set(key, value);
    }
  };
  walk(entry, '', 1);
  return flat;
}

const text = v => (Array.isArray(v) ? v.map(x => (isObject(x) ? x.name || x.title || '' : plain(x))).filter(Boolean).slice(0, 3).join(' / ') : typeof v === 'object' ? '' : String(v)).replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const UNIT_DAYS = [[/^(?:s|sec|second|m|min|minute|h|hr|hour)s?$|^(?:ثانيه|ثواني|دقيقه|دقائق|ساعه|ساعات)$/, 0], [/^(?:d|day)s?$|^(?:يوم|ايام|يوما)$/, 1], [/^(?:w|wk|week)s?$|^(?:اسبوع|اسابيع|اسبوعا)$/, 7], [/^(?:mo|mon|month)s?$|^(?:شهر|اشهر|شهور|شهرا)$/, 30], [/^(?:y|yr|year)s?$|^(?:سنه|سنوات|عام|اعوام)$/, 365]];
const WORD_DAYS = [[/^(?:just now|today|new|just posted|اليوم|الان)$/, 0], [/^(?:yesterday|امس|الامس|في الامس)$/, 1], [/يومين$/, 2], [/اسبوعين$/, 14], [/شهرين$/, 60], [/^(?:قبل|منذ) (?:ساعه|ساعتين)$/, 0], [/^(?:قبل|منذ) يوم$/, 1], [/^(?:قبل|منذ) اسبوع$/, 7], [/^(?:قبل|منذ) شهر$/, 30]];
const westernDigits = s => s.replace(/[\u0660-\u0669]/g, c => c.charCodeAt(0) - 0x660).replace(/[\u06f0-\u06f9]/g, c => c.charCodeAt(0) - 0x6f0);
const SLASHED = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T,]|$)/;
const calendarDay = (y, m, d) => {
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString() : null;
};

/** Any date a site or tool writes, as ISO text; null when it is not certain. `seenAt` is when a relative date was read. */
function readDate(value, seenAt = Date.now(), dayFirst = null) {
  if (typeof value !== 'string') return Array.isArray(value) ? null : coerceEpochOrIso(value);
  const s = westernDigits(value.trim()).slice(0, 60);
  const exact = coerceEpochOrIso(s) || (/^\d{4}-\d\d-\d\d \d/.test(s) ? coerceEpochOrIso(s.slice(0, 10)) : null);
  if (exact) return exact;
  const slashed = s.match(SLASHED);
  if (slashed) {
    const [a, b, y] = slashed.slice(1).map(Number);
    if (a > 12 || (dayFirst === true && b <= 12)) return calendarDay(y, b, a);
    if (b > 12 || dayFirst === false) return calendarDay(y, a, b);
    return a === b ? calendarDay(y, a, b) : null;
  }
  if (s.includes('+')) return null; // "30+ days ago" names no day
  const f = fold(s).replace(/^(?:posted|reposted|published|active|نشرت|نشر) (?:on |في )?/, '');
  const ago = days => new Date(new Date(seenAt).getTime() - days * DAY).toISOString().slice(0, 10) + 'T00:00:00.000Z';
  const word = WORD_DAYS.find(([re]) => re.test(f));
  if (word) return ago(word[1]);
  const count = f.match(/^(?:about |قبل |منذ )?(\d{1,3}|an?) ?(\p{L}+)(?: ago| مضت)?$/u);
  const unit = count && UNIT_DAYS.find(([re]) => re.test(count[2]));
  if (unit) return ago((Number(count[1]) || 1) * unit[1]);
  if (/\d{4}/.test(s) && /[a-z]{3}/i.test(s) && /\d{1,2}\b/.test(s)) {
    const named = f.match(/(\d{1,2}) ([a-z]{3})[a-z]* (\d{4})/) || (f.match(/([a-z]{3})[a-z]* (\d{1,2}) (\d{4})/) || []).filter((_, i) => i < 4);
    const [d, m] = /^\d/.test(named[1] || '') ? [named[1], named[2]] : [named[2], named[1]];
    const month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(m) + 1;
    return month > 0 ? calendarDay(Number(named[3]), month, Number(d)) : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Links and boards
// ---------------------------------------------------------------------------

let boards = null;
function loadBoards() {
  if (boards) return boards;
  boards = { byHost: new Map(), byName: new Map() };
  // The automatic readers include employers' own job systems, so only sites the user or assistant opens count as boards.
  for (const s of require('./data/job-sources.json').sources) {
    const name = s.name.replace(/ \(.*| Jobs$/g, '');
    const host = s.url.replace(/^https?:\/\//, '').split('/')[0].replace(/\{\w+\}\./, '').replace(/^www\./, '');
    const site = { id: s.id, name };
    for (const n of [s.id, name, host.split('.')[0]]) if (!boards.byName.has(keyOf(n))) boards.byName.set(keyOf(n), site);
    if (s.mode !== 'api' && !boards.byHost.has(host)) boards.byHost.set(host, site);
  }
  return boards;
}

const hostOf = link => { try { return new URL(link).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return ''; } };
/** The job board a link or a name such as "via Bayt.com" belongs to, or null. */
function boardOf(nameOrLink) {
  const { byHost, byName } = loadBoards();
  const host = isLink(nameOrLink) ? hostOf(nameOrLink) : '';
  if (!host) return byName.get(keyOf(String(nameOrLink).replace(/^(?:via|from|عبر)\s+/i, '').replace(/\.(?:com|net|org|co\.\w\w|\w\w)$/i, '').replace(/ jobs$/i, ''))) || null;
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) { const hit = byHost.get(parts.slice(i).join('.')); if (hit) return hit; }
  return /^(?:\w\w\.)?(?:linkedin|indeed|glassdoor|bayt|naukrigulf)\.\w+(?:\.\w+)?$/.test(host) ? byName.get(host.replace(/^\w\w\./, '').split('.')[0]) || null : null;
}

/** 0: the employer's own page. 1: some other site. 2: a job board. 3: only a search engine's page. */
function rankLink(link, { publisher = '', direct = false } = {}, company = '') {
  const host = hostOf(link);
  if (/(?:^|\.)google\.[a-z.]+$|serpapi\.com$|searchapi\.io$/.test(host)) return 3;
  if (boardOf(link)) return 2;
  const name = fold(company).split(' ').filter(w => w.length > 3)[0];
  return boardFromUrl(link) || direct || /career/i.test(`${publisher} ${host}`) || (name && keyOf(host).includes(keyOf(name))) ? 0 : 1;
}

function linksOf(entry, flat, guessed, company) {
  const found = [];
  const add = (value, facts) => {
    let link = String(value || '').trim();
    if (/^www\./i.test(link)) link = `https://${link}`;
    if (/^https?:\/\/\S+$/i.test(link) && !found.some(f => f.link === link)) found.push({ link, rank: rankLink(link, facts, company) });
  };
  for (const key of NAMES.own) add(flat.get(key), { direct: true });
  for (const key of [guessed, ...NAMES.link]) if (key) [].concat(flat.get(key) || []).forEach(v => add(v, { direct: key === 'jobapplylink' && entry.job_apply_is_direct === true }));
  for (const list of [entry.apply_options, entry.apply_links, entry.applyOptions, entry.ApplyURI]) {
    if (!Array.isArray(list)) continue;
    for (const o of list) if (isObject(o)) add(o.link || o.apply_link || o.url, { publisher: o.title || o.publisher || o.source, direct: o.is_direct === true }); else add(o);
  }
  return found.map((f, i) => ({ ...f, i })).sort((a, b) => a.rank - b.rank || a.i - b.i).map(f => f.link);
}

// ---------------------------------------------------------------------------
// One entry -> one row
// ---------------------------------------------------------------------------

const places = new Map();
/** "Riyadh Saudi Arabia" -> "Riyadh, Saudi Arabia", so that the city is recognised. */
function readablePlace(location) {
  if (/[,/|،-]/.test(location)) return location;
  if (!places.has(location)) {
    if (places.size > 20000) places.clear();
    const parts = location.split(' ');
    const at = [3, 2, 1].map(n => parts.length - n).find(i => i > 0 && countryCode(parts.slice(i).join(' ')));
    places.set(location, at ? `${parts.slice(0, at).join(' ')}, ${parts.slice(at).join(' ')}` : location);
  }
  return places.get(location);
}

function salaryOf(get, flat) {
  const stated = get('salary');
  if (typeof stated === 'string' && /\p{Nd}/u.test(stated)) return stated.slice(0, 120);
  if (['1', 1, true].includes(flat.get('salaryispredicted'))) return ''; // the site's own estimate, the advert names none
  const [min, max] = [get('salaryMin'), get('salaryMax')].map(v => Number(v) || 0);
  if (!min && !max) return '';
  const range = [...new Set([min, max].filter(Boolean))].join(' - ');
  const period = get('period');
  return `${range} ${get('currency')}`.trim() + (period ? ` (${String(period).toLowerCase()})` : '');
}

function workModeOf(flat) {
  const said = NAMES.mode.filter(k => flat.has(k)).map(k => [k, flat.get(k)]);
  const all = said.map(([, v]) => (Array.isArray(v) ? v.join(' ') : typeof v === 'string' ? v : '')).join(' ').replace(/_/g, ' ');
  const yes = re => said.some(([k, v]) => re.test(k) && (v === true || v === 1 || /^(?:true|yes|1|نعم)$/i.test(v)));
  if (yes(/hybrid/) || /hybrid|هجين/i.test(all)) return 'hybrid';
  if (yes(/remote|home/) || /\bremote\b|from home|عن بعد/i.test(all) && !/not? remote/i.test(all)) return 'remote';
  return /on.?site|in.?office|حضوري/i.test(all) ? 'onsite' : '';
}

const ended = s => /(?:\.\.\.|…)\s*$/.test(s);

function readEntry(entry, ctx) {
  if (!isObject(entry)) return { why: 'not a job entry' };
  const flat = flatten(entry);
  const key = target => (ctx.columns[target] && flat.has(ctx.columns[target]) ? ctx.columns[target] : NAMES[target].find(k => flat.has(k)));
  const get = target => { const k = key(target); return k === undefined ? '' : flat.get(k); };

  // "position" is a job title for some tools and the place in the list for others.
  const titleKey = ctx.columns.title && flat.has(ctx.columns.title) ? ctx.columns.title : NAMES.title.find(k => flat.has(k) && /\p{L}/u.test(text(flat.get(k))));
  const title = titleKey ? text(flat.get(titleKey)).slice(0, 300) : '';
  if (!title) {
    const error = flat.get('errordescription') || flat.get('error') || flat.get('errormessage');
    return { why: error ? `the tool reported: ${text(error).slice(0, 120)}` : 'no job title' };
  }
  if (NAMES.closed.some(k => flat.get(k) === true || /^true$/i.test(flat.get(k)))) return { why: 'the tool marks it as closed', title };
  const company = text(get('company')).slice(0, 200);
  const links = linksOf(entry, flat, ctx.columns.link, company);
  if (links.length === 0 && !company) return { why: 'no link and no employer', title };

  const country = text(get('country')).split(' / ')[0];
  const code = countryCode(country) || '';
  let location = readablePlace(text(get('location')));
  const city = text(get('city'));
  if (!location || isLink(location)) location = [city, country.length > 2 ? country : ''].filter(Boolean).join(', ');
  if (!location && code) location = country;

  const textKeys = [ctx.columns.description, ...NAMES.description].filter(k => k && typeof flat.get(k) === 'string');
  const textKey = textKeys.find(k => flat.get(k).length >= 400) || textKeys[0];
  let description = textKey ? flat.get(textKey) : '';
  const cut = !description || ONLY_A_PART.has(textKey) || ended(description) || ctx.cut;
  for (const k of EXTRA_TEXT) {
    const more = flat.get(k);
    const lines = Array.isArray(more) ? more.filter(x => typeof x === 'string').join('\n') : more;
    if (typeof lines === 'string' && lines && !description.includes(lines)) description += `\n${lines}`;
  }

  // Where it was found: a site the tool read, or the board a search engine names.
  const site = text(get('site'));
  const read = site && boardOf(site);
  const via = text(get('via')).replace(/^(?:via|from|عبر)\s+/i, '');
  const board = read || (via ? null : links.map(boardOf).find(Boolean));
  const original = (board && board.name) || via || (isLink(site) ? hostOf(site) : site) || (links[0] && hostOf(links[0])) || '';
  const seenAt = readDate(get('seenAt')) || ctx.at;
  const posted = [ctx.columns.posted, ...NAMES.posted].filter(k => k && flat.has(k)).map(k => readDate(flat.get(k), seenAt, ctx.dayFirst)).find(Boolean);
  const deadline = readDate(get('deadline'), seenAt, ctx.dayFirst);
  const salary = salaryOf(get, flat);
  const id = get('id');
  const row = {
    title, company, location, country: code, url: links[0] || '',
    source: ctx.source || (board ? board.id : 'web'),
    sourceDetails: [original, ctx.tool].filter((s, i, a) => s && a.indexOf(s) === i).join(', through '),
    description, descriptionStatus: description ? (!cut && stripTagsLinear(decodeHtmlEntities(description)).length >= 400 ? 'full' : 'partial') : undefined,
    workMode: workModeOf(flat), requisitionId: typeof id === 'object' ? '' : String(id),
    ...(posted ? { postedAt: posted } : {}), ...(deadline ? { deadlineAt: deadline } : {}), ...(salary ? { compensation: salary } : {}),
    ...(links.length > 1 ? { alsoOn: links.slice(1, 6).filter(l => rankLink(l) < 3) } : {})
  };
  if (!row.description) { delete row.description; delete row.descriptionStatus; }
  return { row, used: { title: titleKey, company: key('company'), location: key('location') || key('city'), posted: key('posted'), description: textKey } };
}

// ---------------------------------------------------------------------------
// Finding the jobs in an answer, and the columns in a table of unknown names
// ---------------------------------------------------------------------------

function looksLikeJob(entry) {
  if (!isObject(entry)) return false;
  const flat = flatten(entry);
  const has = target => NAMES[target].some(k => flat.has(k));
  return NAMES.title.some(k => flat.has(k) && /\p{L}/u.test(text(flat.get(k)))) && (has('company') || has('link') || has('own') || has('location') || has('description'));
}

/** Every list of jobs inside an answer, however deep it sits; the largest list of anything when none has known names. */
function collect(data) {
  const jobs = [];
  let largest = [];
  const walk = (node, depth) => {
    if (depth > 6 || node === null || typeof node !== 'object') return;
    if (isObject(node)) {
      if (Array.isArray(node.content) && node.content.length > 0 && node.content.every(b => isObject(b) && b.type)) { // the answer of a connector
        for (const block of node.content) if (typeof block.text === 'string') { const inner = parseText(block.text); if (inner.entries) jobs.push(...inner.entries); else walk(inner.data, depth + 1); }
        return;
      }
      if (looksLikeJob(node)) { jobs.push(node); return; }
      for (const value of Object.values(node)) walk(value, depth + 1);
      return;
    }
    if (node.slice(0, 50).some(looksLikeJob)) { for (const e of node) jobs.push(e); return; }
    if (node.length > largest.length && node.some(isObject)) largest = node;
    for (const e of node) walk(e, depth + 1);
  };
  walk(data, 0);
  return jobs.length > 0 ? jobs : largest;
}

/** {title: {"0": ..}, company: {"0": ..}}, the way data frames are written, as a list of entries. */
function byColumns(data) {
  if (!isObject(data)) return data;
  const names = Object.keys(data);
  if (names.length < 2 || !names.every(n => isObject(data[n]) && '0' in data[n])) return data;
  return Object.keys(data[names[0]]).map(i => Object.fromEntries(names.map(n => [n, data[n][i]])));
}

const OTHER_THINGS = { link: /company|employer|logo|image|photo|profile|website/, posted: /updat|expir|valid|deadline|clos|end|start|scrap|crawl/ };

/** Names the columns whose headings say nothing, from a sample of what is in them. With `named`, title and employer are known already. */
function guessColumns(entries, named) {
  const sample = new Map();
  for (const e of entries.slice(0, 60)) if (isObject(e)) for (const [k, v] of flatten(e)) { if (!sample.has(k)) sample.set(k, []); if (typeof v !== 'object') sample.get(k).push(String(v)); }
  const columns = {};
  const known = target => NAMES[target].some(k => sample.has(k));
  const free = () => [...sample].filter(([k, v]) => v.length > 0 && !NAMED.has(k) && !Object.values(columns).includes(k));
  const share = (values, test) => values.filter(test).length / values.length;
  const best = (target, score, least) => {
    if (known(target) || (named && ['title', 'company'].includes(target))) return;
    const [top] = free().filter(([k]) => !(OTHER_THINGS[target] && OTHER_THINGS[target].test(k))).map(([k, v]) => [k, score(v)]).sort((a, b) => b[1] - a[1]);
    if (top && top[1] >= least) columns[target] = top[0];
  };
  const spread = v => new Set(v).size / v.length;
  const length = v => v.reduce((n, s) => n + s.length, 0) / v.length;
  best('link', v => share(v, s => isLink(s) && !/\.(?:png|jpe?g|svg|gif|webp)(?:\?|$)/i.test(s)) * (0.5 + spread(v) / 4 + share(v, s => /\/[^/]+\/[^/]*\d/.test(s)) / 4), 0.6);
  for (const [k, v] of free()) if (share(v, isLink) > 0.5) sample.delete(k); // other addresses: logos, company pages
  best('posted', v => share(v, s => !/^\d+$/.test(s) && (SLASHED.test(s) || readDate(s) !== null)), 0.8);
  best('description', v => (length(v) >= 120 ? length(v) : 0), 120);
  best('title', v => (length(v) < 100 ? share(v, s => fieldOf(s) !== null) : 0), 0.4);
  best('location', v => (length(v) < 80 ? share(v, s => { const p = resolvePlace(readablePlace(s)); return p.countries.length > 0 || p.remote; }) : 0), 0.6);
  best('company', v => (length(v) < 80 && share(v, s => /\p{L}{2}/u.test(s)) > 0.9 ? spread(v) : 0), 0.2);
  // Sentences with commas are no table of jobs.
  return named || columns.link || Object.keys(columns).length >= 3 ? columns : {};
}

// ---------------------------------------------------------------------------
// Files and text
// ---------------------------------------------------------------------------

/** Splits a table in linear time. Quotes, doubled quotes and line breaks inside quotes are kept. */
function splitTable(src, delimiter, maxRows = Infinity) {
  const rows = [];
  let row = [];
  let i = 0;
  const end = src.length;
  while (i < end && rows.length < maxRows) {
    let cell;
    if (src[i] === '"') {
      cell = '';
      let from = i + 1;
      while (true) {
        const quote = src.indexOf('"', from);
        if (quote < 0) { cell += src.slice(from); i = end; rows.open = rows.length + 1; break; }
        cell += src.slice(from, quote);
        if (src[quote + 1] === '"') { cell += '"'; from = quote + 2; continue; }
        i = quote + 1;
        break;
      }
      const from2 = i;
      while (i < end && src[i] !== delimiter && src[i] !== '\n' && src[i] !== '\r') i++;
      cell += src.slice(from2, i);
    } else {
      const from = i;
      while (i < end && src[i] !== delimiter && src[i] !== '\n' && src[i] !== '\r') i++;
      cell = src.slice(from, i);
    }
    row.push(cell);
    if (i < end && src[i] === delimiter) { i++; if (i === end || src[i] === '\n' || src[i] === '\r') row.push(''); else continue; }
    if (src[i] === '\r' && src[i + 1] === '\n') i++;
    i++;
    if (row.length > 1 || row[0].trim()) rows.push(row);
    row = [];
  }
  return rows;
}

function readTable(src) {
  const counted = [',', ';', '\t', '|'].map(d => {
    const head = splitTable(src.slice(0, 200000), d, 20);
    const width = head.length > 0 ? head[0].length : 0;
    return { d, width, even: head.filter(r => r.length === width).length / Math.max(1, head.length) };
  }).filter(c => c.width >= 2).sort((a, b) => (b.even >= 0.7) - (a.even >= 0.7) || b.width - a.width);
  if (counted.length === 0) return null;
  const { d } = counted[0];
  let rows = splitTable(src, d);
  const broken = rows.open ? [{ row: rows.open, why: 'a quotation mark in this line is never closed, so the lines after it could not be told apart' }] : [];
  if (d === '|') rows = rows.map(r => r.map(c => c.trim()).slice(r[0].trim() === '' ? 1 : 0, r[r.length - 1].trim() === '' ? -1 : undefined)).filter(r => !r.every(c => /^:?-+:?$/.test(c)));
  if (rows.length === 0) return null;
  // A first line that already holds a link or a date is a job, not headings.
  const headless = rows[0].some(c => isLink(c.trim()) || /^\d{4}-\d\d-\d\d/.test(c.trim()));
  const names = (headless ? rows[0].map((_, i) => `column ${i + 1}`) : rows[0]).map(n => n.trim());
  return Object.assign(rows.slice(headless ? 0 : 1).map(r => Object.fromEntries(r.map((c, i) => [names[i] || `column ${i + 1}`, c]))), { broken });
}

/** "Job Title: ..." lines, one block per job, as some connectors answer. */
function readLabels(src) {
  const entries = [];
  let now = null;
  let last = '';
  for (const line of src.split(/\r?\n/)) {
    const clean = line.replace(/\*\*|__/g, '').replace(/^[\s>#*•-]+/, '');
    const colon = clean.slice(0, 41).indexOf(':');
    const label = colon > 0 ? clean.slice(0, colon).trim() : '';
    const key = label ? keyOf(label) : '';
    const value = clean.slice(colon + 1).trim();
    if (label && (NAMED.has(key) || key === 'viewjoburl')) {
      const name = key === 'viewjoburl' ? 'job_url' : label;
      if (!now || (NAMES.title.includes(key) && Object.keys(now).some(k => NAMES.title.includes(keyOf(k))))) { now = {}; entries.push(now); }
      const link = value.match(/\((https?:\/\/[^\s)]+)\)/);
      now[name] = link && NAMES.link.includes(keyOf(name)) ? link[1] : value;
      last = name;
    } else if (now && clean && NAMES.description.includes(keyOf(last))) now[last] += `\n${clean}`;
  }
  return entries.filter(e => Object.keys(e).length > 1);
}

/** @returns {{data?: any, entries?: object[], broken?: object[], format: string}} */
function parseText(raw) {
  const src = raw.replace(/^\ufeff/, '').trim();
  if (!src) return { entries: [], format: 'empty' };
  if (/^<(?:!doctype|html|\?xml|rss)/i.test(src)) throw new Error('This is a web page or a feed, not a list of results. Export the results as JSON or CSV.');
  const tryJson = s => { try { return { data: JSON.parse(s) }; } catch (_) { return null; } };
  if (/^[[{]/.test(src)) {
    const whole = tryJson(src);
    if (whole) return { ...whole, format: 'JSON' };
    const broken = [];
    const entries = [];
    src.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const one = tryJson(line);
      if (one) entries.push(one.data); else broken.push({ row: i + 1, why: 'this line is not valid JSON' });
    });
    if (entries.some(isObject)) return { data: entries, broken, format: 'JSON lines' };
    if (!/^\[[^{["\d]/.test(src)) throw new Error('This looks like JSON but is damaged or cut off. Export it again, or save it as CSV.');
  }
  const open = src.search(/^[ \t]*(?:```(?:json)?\s*)?[[{]/m);
  if (open >= 0) {
    const start = src.slice(open).search(/[[{]/) + open;
    const inside = tryJson(src.slice(start, src.lastIndexOf(src[start] === '[' ? ']' : '}') + 1));
    if (inside && typeof inside.data === 'object') return { ...inside, format: 'JSON' };
  }
  const labelled = readLabels(src);
  const table = readTable(src);
  // A table has its known names in the headings; labelled text has them at the start of its lines.
  const known = table && table[0] ? Object.keys(table[0]).filter(n => NAMED.has(keyOf(n))).length : 0;
  if (labelled.length > 0 && known < 2) return { entries: labelled, format: 'text' };
  if (table && (table.length > 0 || known > 0)) return { entries: table, broken: table.broken, format: 'table' };
  return { entries: [], format: 'text' };
}

function decode(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le');
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch (_) {
    // Spreadsheets on older settings write Arabic in the Windows table for Arabic.
    const arabic = new TextDecoder('windows-1256').decode(buffer);
    return /[\u0621-\u064a]{3}/.test(arabic) ? arabic : new TextDecoder('windows-1252').decode(buffer);
  }
}

function readFile(file) {
  const { size } = fs.statSync(file);
  if (size > MAX_FILE_BYTES) throw new Error(`The file has ${Math.round(size / 1048576)} MB, more than can be read at once. Split it into parts.`);
  const buffer = fs.readFileSync(file);
  if (buffer.toString('latin1', 0, 2) === 'PK') throw new Error('This is a spreadsheet or an archive. Save it as CSV or JSON first.');
  return decode(buffer);
}

/**
 * @param {string|object|object[]} fileOrData - a file path, the text of an answer, or the answer as data
 * @param {object} [options]
 * @param {string} [options.tool] - name of the tool, shown in `sourceDetails`
 * @param {string} [options.source] - fixed `source` id for every row; otherwise the board each row comes from, or "web"
 * @param {object} [options.columns] - corrections by name, e.g. {title: "Berufsbezeichnung", link: "Adresse"}
 * @param {boolean} [options.dayFirst] - 03/04/2026 is 3 April; worked out from the list when left out
 * @param {boolean} [options.cut] - the descriptions are known to be excerpts
 * @param {Date|string|number} [options.at] - when the tool ran, for dates such as "3 days ago"
 * @returns {{rows: object[], unused: object[], repeated: number, total: number, format: string, columns: object}}
 */
function readOutsideResults(fileOrData, options = {}) {
  let parsed = { data: fileOrData, format: 'data' };
  let at = options.at || Date.now();
  if (typeof fileOrData === 'string') {
    const name = fileOrData.trim();
    const short = name.length < 1000 && !name.includes('\n') && !/^[[{]/.test(name);
    const isFile = short && fs.existsSync(fileOrData);
    if (short && !isFile && !/^https?:/.test(name) && /\.(?:json|jsonl|ndjson|csv|tsv|txt|md)$/i.test(fileOrData)) throw new Error(`File not found: ${fileOrData}`);
    if (isFile && !options.at) at = fs.statSync(fileOrData).mtimeMs;
    parsed = parseText(isFile ? readFile(fileOrData) : fileOrData);
  }
  const entries = parsed.entries || collect(byColumns(parsed.data));
  const chosen = {};
  for (const [target, name] of Object.entries(options.columns || {})) {
    if (!NAMES[target]) throw new Error(`Unknown column "${target}". Use one of: ${Object.keys(NAMES).join(', ')}`);
    chosen[target] = String(name).split('.').map(keyOf).join('');
  }
  const first = entries.slice(0, 50);
  const named = first.filter(looksLikeJob).length >= first.length / 2;
  const ctx = { columns: { ...guessColumns(entries, named), ...chosen }, at, source: options.source, tool: options.tool, cut: options.cut === true };

  // 03/04/2026 is settled by the other dates in the same list, for example 25/04/2026.
  const order = { day: 0, month: 0 };
  for (const e of entries.slice(0, 2000)) {
    if (!isObject(e)) continue;
    for (const v of Object.values(e)) {
      const m = typeof v === 'string' && v.length < 30 && westernDigits(v.trim()).match(SLASHED);
      if (m && Number(m[1]) > 12) order.day++; else if (m && Number(m[2]) > 12) order.month++;
    }
  }
  ctx.dayFirst = typeof options.dayFirst === 'boolean' ? options.dayFirst : order.day > 0 && order.month === 0 ? true : order.month > 0 && order.day === 0 ? false : null;

  const rows = [];
  const unused = [...(parsed.broken || [])];
  const used = {};
  const seen = new Set();
  let repeated = 0;
  entries.forEach((entry, i) => {
    const { row, why, title, used: from } = readEntry(entry, ctx);
    if (!row) { unused.push({ row: i + 1, why, ...(title ? { title } : {}) }); return; }
    const same = row.url || JSON.stringify([row.title, row.company, row.location, row.requisitionId, row.description]);
    if (seen.has(same)) { repeated++; return; }
    seen.add(same);
    rows.push(row);
    for (const [target, key] of Object.entries(from)) if (key && !used[target]) used[target] = key;
    if (ctx.columns.link && !used.link) used.link = ctx.columns.link;
  });
  return { rows, unused, repeated, total: entries.length + (parsed.broken || []).length, format: parsed.format, columns: used };
}

module.exports = { readOutsideResults, readDate, boardOf };
