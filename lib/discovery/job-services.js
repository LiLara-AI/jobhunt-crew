'use strict';

/**
 * JobHunt Crew — Job data services with the user's own key
 *
 * Large boards that refuse a program can often be searched through a service that offers their
 * adverts by API. A service is used only when its key is in the environment. Each one has a cap per
 * run, so that one search never uses up a free allowance, and every report says what was found,
 * what is left and what failed. Keys never appear in a result, a report or an error.
 *
 * @module lib/discovery/job-services
 */

const { BaseAtsAdapter } = require('./ats/base-adapter');
const { assertZeroCandidatePii } = require('./connectors');
const { readOutsideResults } = require('./outside-results');
const { countryName, languagesOf, resolvePlace } = require('./places');

const CHECKED = '2027-01-02';
const isArabic = s => /[\u0600-\u06ff]/.test(s);
const languageFor = (title, country) => (isArabic(title) ? 'ar' : country && languagesOf(country).includes('ar') ? 'en' : '');
const placeText = u => [u.city, u.country && countryName(u.country)].filter(Boolean).join(', ');
const googleQuery = u => (u.remote ? `${u.title} remote` : `${u.title} in ${placeText(u)}`);
const googleCountry = u => (u.country || 'us').toLowerCase().replace(/^gb$/, 'uk');
const address = (base, params) => `${base}?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null))}`;
const basic = key => `Basic ${Buffer.from(`${key}:`).toString('base64')}`;
const BAYT = 'AE SA EG QA KW BH OM JO LB MA IQ DZ TN LY PS SY YE PK IN US'.split(' ');
const ADZUNA = 'GB US AT AU BE BR CA CH DE ES FR IN IT MX NL NZ PL SG ZA'.split(' ');

/**
 * keys: names of the environment variable; an inner list holds names of which one is enough.
 * perRun: most requests in one run. ask(): the request for one search. read(): { entries, next } of its answer,
 * where next is what the following page needs. tried: how the reader was checked.
 */
const SERVICES = [
  {
    id: 'jsearch', name: 'JSearch (OpenWeb Ninja)', keys: [['OPENWEBNINJA_API_KEY', 'JSEARCH_API_KEY']],
    covers: 'Google Jobs, which carries LinkedIn, Indeed, Bayt and other boards', countries: null, gulf: 'Saudi Arabia, UAE and Egypt are on its country list',
    free: '200 requests a month, one request for each page of 10 jobs, no card', price: '10,000 requests for 25 USD a month', perRun: 20,
    keep: 'yes, for your own use; not to be passed on as data', site: 'https://www.openwebninja.com/api/jsearch', checked: CHECKED, tried: 'built from the documentation',
    ask: (u, [key]) => ({ url: address('https://api.openwebninja.com/jsearch/search-v2', { query: googleQuery(u), country: (u.country || 'us').toLowerCase(), language: languageFor(u.title, u.country), work_from_home: u.remote ? 'true' : '', num_pages: 1, cursor: u.next }), headers: { 'x-api-key': key } }),
    read: d => ({ entries: d.data && d.data.jobs || d.data, next: d.data && d.data.cursor })
  },
  {
    id: 'searchapi', name: 'SearchApi', keys: [['SEARCHAPI_API_KEY', 'SEARCHAPI_KEY']],
    covers: 'Bayt, LinkedIn, Indeed and Google Jobs, each searched by itself', countries: null, gulf: 'Bayt: Saudi Arabia, UAE and Egypt are on its country list; LinkedIn: any place',
    free: '100 searches, no card; its pages do not say whether they come back each month', price: '10,000 searches for 40 USD a month', perRun: 20,
    keep: 'not forbidden; the duty to use the data lawfully is yours', site: 'https://www.searchapi.io/pricing', checked: CHECKED, tried: 'built from the documentation',
    engines: u => [...(BAYT.includes(u.country) ? ['bayt_jobs'] : []), 'linkedin_jobs', ...(u.country ? ['indeed_jobs'] : []), 'google_jobs'],
    boards: { bayt_jobs: 'bayt', linkedin_jobs: 'linkedin', indeed_jobs: 'indeed' },
    ask: (u, [key]) => {
      const city = u.anyCity ? '' : u.city;
      const own = {
        bayt_jobs: { q: u.title, country: (u.country || '').toLowerCase(), location: city, work_arrangement: u.remote ? 'remote' : '', hl: isArabic(u.title) ? 'ar' : 'en', page: u.next },
        linkedin_jobs: { q: u.remote ? `${u.title} remote` : u.title, location: placeText(u), page: u.next },
        indeed_jobs: { q: u.remote ? `${u.title} remote` : u.title, location: city, gl: (u.country || '').toLowerCase() },
        google_jobs: { q: googleQuery(u), gl: googleCountry(u), hl: languageFor(u.title, u.country), next_page_token: u.next }
      }[u.engine];
      return { url: address('https://www.searchapi.io/api/v1/search', { engine: u.engine, ...own }), headers: { Authorization: `Bearer ${key}` } };
    },
    read: (d, u) => {
      const p = d.pagination || {};
      // LinkedIn's next is an address, the next page is counted here; Indeed names no way to ask for a second page.
      const next = { bayt_jobs: p.next, linkedin_jobs: p.next && (Number(u.next) || 1) + 1, google_jobs: p.next_page_token }[u.engine];
      return { entries: d.jobs, next };
    },
    // A city the board does not know gives an error: ask once more for the whole country.
    again: (u, status) => (status < 500 && ['bayt_jobs', 'indeed_jobs'].includes(u.engine) && u.city && !u.anyCity ? { ...u, anyCity: true } : null)
  },
  {
    id: 'serpapi', name: 'SerpApi', keys: [['SERPAPI_API_KEY', 'SERPAPI_KEY']],
    covers: 'Google Jobs, which carries LinkedIn, Indeed, Bayt and other boards', countries: null, gulf: 'Saudi Arabia, UAE and Egypt are on its country list',
    free: '250 searches a month, 50 an hour, one search for each page of 10 jobs', price: '1,000 searches for 25 USD a month', perRun: 25,
    keep: 'not forbidden; its service itself may not be resold', site: 'https://serpapi.com/google-jobs-api', checked: CHECKED, tried: 'built from the documentation',
    ask: (u, [key]) => ({ url: address('https://serpapi.com/search.json', { engine: 'google_jobs', q: googleQuery(u), gl: googleCountry(u), hl: languageFor(u.title, u.country), next_page_token: u.next, api_key: key }) }),
    read: d => ({ entries: d.jobs_results, next: d.serpapi_pagination && d.serpapi_pagination.next_page_token })
  },
  {
    id: 'theirstack', name: 'TheirStack', keys: ['THEIRSTACK_API_KEY'],
    covers: 'LinkedIn, Indeed and employers\' own sites, from its own collection', countries: null, gulf: 'takes any country code; how many jobs it has there is not stated',
    free: '350 jobs a month, but its terms allow the free plan only for trying the service out', price: '1,500 jobs for 19 USD, one credit for each job', perRun: 3,
    keep: 'yes, for the purpose it was obtained for', site: 'https://theirstack.com/en/pricing', checked: CHECKED, tried: 'built from the documentation',
    together: true, // one request takes every title and country
    ask: (u, [key]) => ({ url: 'https://api.theirstack.com/v1/jobs/search', method: 'POST', headers: { Authorization: `Bearer ${key}` },
      body: { page: Number(u.next) || 0, limit: 25, posted_at_max_age_days: 90, job_title_or: u.titles.filter(t => !t.includes(',')), ...(u.countries.length > 0 ? { job_country_code_or: u.countries } : {}), ...(u.remote ? { remote: true } : {}) } }),
    read: (d, u) => ({ entries: d.data, next: (d.data || []).length === 25 && (Number(u.next) || 0) + 1 })
  },
  {
    id: 'jobdatalake', name: 'JobDataLake', keys: ['JOBDATALAKE_API_KEY'],
    covers: 'employers\' own career sites', countries: null, gulf: 'has jobs in the UAE and Egypt, but few (2 and 1 for "accountant" on the day checked)',
    free: '100 requests a month with up to 100 jobs each, no card, for hobby use and trying out', price: '100,000 requests for 50 USD a month', perRun: 15,
    keep: 'yes on paid plans, with the link to the employer\'s advert; the free plan does not say', site: 'https://jobdatalake.com/docs', checked: CHECKED, tried: 'built from the documentation; the form of the answer was seen live',
    ask: (u, [key]) => ({ url: address('https://api.jobdatalake.com/v1/jobs', { q: u.title, countries: u.country, location: u.city, remote_type: u.remote ? 'fully_remote' : '', per_page: 100, page: u.next || 1 }), headers: { 'X-API-Key': key } }),
    read: d => ({
      // Its salaries are in thousands of US dollars a year.
      entries: (d.jobs || []).map(j => (j.salary_min_usd || j.salary_max_usd ? { ...j, salary: `${[j.salary_min_usd, j.salary_max_usd].filter(Boolean).map(n => n * 1000).join(' - ')} USD (year)` } : j)),
      next: d.found > (d.page || 1) * (d.per_page || 100) && (d.page || 1) + 1
    })
  },
  {
    id: 'adzuna', name: 'Adzuna', keys: ['ADZUNA_APP_ID', 'ADZUNA_APP_KEY'],
    covers: 'its own collection of boards and employers', countries: ADZUNA, gulf: 'no Arab country',
    free: 'yes, for a personal job search; the limits stand in your account', price: 'on request', perRun: 25, cut: true,
    keep: 'not ruled out for a personal job search', site: 'https://developer.adzuna.com/overview', checked: CHECKED, tried: 'built from the documentation',
    ask: (u, [id, key]) => ({ url: address(`https://api.adzuna.com/v1/api/jobs/${u.country.toLowerCase()}/search/${u.next || 1}`, { app_id: id, app_key: key, what: u.remote ? `${u.title} remote` : u.title, where: u.city, distance: u.city ? 50 : '', results_per_page: 50 }), headers: { Accept: 'application/json' } }),
    read: (d, u) => ({ entries: d.results, next: (d.results || []).length === 50 && (Number(u.next) || 1) + 1 })
  },
  {
    id: 'reed', name: 'Reed', keys: ['REED_API_KEY'],
    covers: 'reed.co.uk', countries: ['GB'], gulf: 'no', free: 'yes; no limit is stated', price: 'none stated', perRun: 25, cut: true, dayFirst: true,
    keep: 'not stated', site: 'https://www.reed.co.uk/developers/jobseeker', checked: CHECKED, tried: 'built from the documentation, which describes the fields in words only',
    ask: (u, [key]) => ({ url: address('https://www.reed.co.uk/api/1.0/search', { keywords: u.remote ? `${u.title} remote` : u.title, locationName: u.city, distanceFromLocation: u.city ? 30 : '', resultsToTake: 100, resultsToSkip: u.next }), headers: { Authorization: basic(key) } }),
    read: (d, u) => { const entries = Array.isArray(d) ? d : d.results; return { entries, next: (entries || []).length === 100 && (Number(u.next) || 0) + 100 }; }
  },
  {
    id: 'usajobs', name: 'USAJOBS', keys: ['USAJOBS_API_KEY', 'USAJOBS_EMAIL'],
    covers: 'posts of the United States government', countries: ['US'], gulf: 'no', free: 'yes; no limit on the number of searches is stated', price: 'none', perRun: 10,
    keep: 'yes, public data', site: 'https://developer.usajobs.gov/', checked: CHECKED, tried: 'built from the documentation',
    // The service asks for the address the key was given to in this header.
    ask: (u, [key, email]) => ({ url: address('https://data.usajobs.gov/api/Search', { Keyword: u.title, LocationName: u.city, RemoteIndicator: u.remote ? 'True' : '', ResultsPerPage: 250, Page: u.next || 1, Fields: 'Full' }), headers: { 'Authorization-Key': key, 'User-Agent': email } }),
    read: (d, u) => {
      const result = d.SearchResult || {};
      const page = Number(u.next) || 1;
      return { entries: (result.SearchResultItems || []).map(usaJob), next: Number(((result.UserArea || {}).NumberOfPages)) > page && page + 1 };
    }
  }
];

function usaJob({ MatchedObjectDescriptor: j = {} }) {
  const d = (j.UserArea || {}).Details || {};
  const pay = (j.PositionRemuneration || [])[0];
  const may = d.WhoMayApply && d.WhoMayApply.Name;
  return {
    title: j.PositionTitle, company: j.OrganizationName, location: j.PositionLocationDisplay, country: 'US', url: j.PositionURI, id: j.PositionID,
    date_posted: j.PublicationStartDate, closing_date: j.ApplicationCloseDate, is_remote: d.RemoteIndicator === true,
    description: [d.JobSummary, d.MajorDuties, may && `Who may apply: ${may}`, d.Requirements, j.QualificationSummary, d.Education].flat().filter(Boolean).join('\n'),
    ...(pay ? { salary: `${pay.MinimumRange} - ${pay.MaximumRange} USD (${pay.Description || pay.RateIntervalCode || ''})` } : {})
  };
}

// Looked at on the same day and not used.
const LEFT_OUT = [
  { name: 'Careerjet', why: 'its terms are for websites that send visitors to it, bar a job collection of one\'s own, and ask for a fixed internet address' },
  { name: 'Jooble', why: 'its terms bar automatic reading, a key is asked for with a website, and the address of its API answers a program with a check for robots' },
  { name: 'Apify', why: 'its terms are for business use only, and its job scrapers read sites that refuse programs; a result file the user already has is read like any other' },
  { name: 'France Travail', why: 'open to companies, associations and public bodies on request, not to private persons' },
  { name: 'Bundesagentur für Arbeit', why: 'has no official API; the known one is described by volunteers without a permission' },
  { name: 'Fantastic.jobs', why: 'LinkedIn and employer sites, but only 14 days free and then from 45 USD a month; the form of its answers was not open to read' },
  { name: 'Jobdata API', why: 'from 345 USD a month, and without a key only a first page for testing' },
  { name: 'Serper', why: 'has no job search' },
  { name: 'The Muse', why: 'its documentation refused to open, so its terms are not known' }
];

const keysOf = (service, env) => service.keys.map(names => [].concat(names).map(n => String(env[n] || '').trim()).find(Boolean) || '');
const serves = (service, plan) => !plan || !service.countries || plan.countries.some(c => service.countries.includes(c.code));

/**
 * What is there, for which countries, at what price, and which of them the user has a key for.
 * @param {{env?: object, plan?: object}} [options]
 */
function services({ env = process.env, plan = null } = {}) {
  return {
    services: SERVICES.map(s => ({
      id: s.id, name: s.name, ready: keysOf(s, env).every(Boolean), keys: s.keys.map(k => [].concat(k)[0]), fitsPlan: serves(s, plan),
      covers: s.covers, countries: s.countries || 'any', gulf: s.gulf, free: s.free, price: s.price, mostPerRun: s.perRun, mayBeKept: s.keep, site: s.site, checked: s.checked, tried: s.tried
    })),
    leftOut: LEFT_OUT.map(s => ({ ...s, checked: CHECKED }))
  };
}

/** Every title in every place. The user's own titles come before the added ones, and their second page too. */
function searchesFor(service, plan) {
  const own = new Set([...plan.titles, ...(plan.also || [])]);
  const titles = [...new Set([...own, ...plan.terms])];
  const countries = plan.countries.map(c => c.code).filter(c => !service.countries || service.countries.includes(c));
  if (service.together) return [{ titles, countries, remote: plan.remoteOnly, rank: 0 }];
  const towns = plan.cities.filter(c => countries.includes(c.country));
  const where = plan.remoteOnly ? [] : countries.flatMap(country => { const here = towns.filter(t => t.country === country); return here.length > 0 ? here.map(t => ({ city: t.name, country })) : [{ city: '', country }]; });
  if (plan.remote) where.push(...(countries.length > 0 ? countries : service.countries ? [] : ['']).map(country => ({ city: '', country, remote: true })));
  return titles.flatMap((title, i) => {
    const rank = own.has(title) ? 0 : 1.5 + i / 100;
    const units = where.map(w => ({ title, ...w, rank }));
    if (!service.engines) return units;
    // One board after the other: each of them in all places before the next.
    const engines = [...new Set(units.flatMap(u => service.engines(u)))];
    return engines.flatMap(engine => units.filter(u => service.engines(u).includes(engine)).map(u => ({ ...u, engine })));
  });
}

const describe = u => (u.titles ? u.titles.slice(0, 3).join(', ') : [u.title, u.remote ? 'remote' : placeText(u), u.engine && u.engine.replace('_jobs', '').replace('google', 'Google Jobs')].filter(Boolean).join(', '));

/** A text without keys: as written, as part of an address, or packed for a header. */
function withoutKeys(message, keys) {
  let out = String(message);
  for (const key of keys.filter(Boolean)) for (const form of [key, encodeURIComponent(key), new URLSearchParams({ k: key }).toString().slice(2), basic(key).slice(6)]) out = out.split(form).join('[key]');
  return out;
}

const USED_UP = /run out|used up|quota|(?:rate|hourly|daily|monthly|plan|usage) limit|limit (?:reached|exceeded)|exceeded|credits?\b|allowance|too many|throughput/i;
const NOTHING_FOUND = /any results|no results|no jobs|not find any/i;
const messageOf = d => { const e = d && (d.error || d.message || d.display); return !e ? '' : typeof e === 'string' ? e : e.title || e.message || e.description || JSON.stringify(e).slice(0, 200); };

async function searchOne(service, plan, options, deadline) {
  const keys = keysOf(service, options.env);
  const clean = message => withoutKeys(message, keys).replace(/https?:\/\/([^\s/?]+)\S*/g, '$1').slice(0, 200);
  const queue = options.rest && options.rest[service.id] ? [...options.rest[service.id]] : searchesFor(service, plan);
  const cap = options.maxRequests === undefined ? service.perRun : Math.max(0, options.maxRequests);
  const report = { service: service.id, name: service.name, state: 'searched', requests: 0, answered: 0, found: 0, repeated: 0, notUsable: 0, left: 0, failed: [], tried: service.tried };
  const rows = [];
  const seen = new Set();
  const searched = new Set();
  let stopped = false;
  let failuresInARow = 0;

  const runUnit = async unit => {
    try {
      // Only job words and places go out. The same check as for every other outside search.
      assertZeroCandidatePii({ query: unit.titles ? unit.titles.join(' ; ') : unit.title, location: unit.titles ? '' : placeText(unit) }, options.dossier || null, { workspaceDir: options.workspaceDir });
      const res = await options.send(service.ask(unit, keys));
      const said = messageOf(res.data);
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      if (!ok || (said && !NOTHING_FOUND.test(said) && !(service.read(res.data, unit).entries || []).length)) {
        if (res.statusCode === 402 || res.statusCode === 429 || (!ok && res.statusCode < 500 && USED_UP.test(said)) || (ok && /run out|quota|credits/i.test(said))) {
          report.state = 'allowance reached';
        } else if ([401, 403].includes(res.statusCode) || (service.id === 'adzuna' && res.statusCode === 410)) {
          report.state = 'key refused';
        }
        if (report.state !== 'searched') { stopped = true; report.why = clean(said || `HTTP ${res.statusCode}`); queue.push(unit); return; }
        const second = service.again && service.again(unit, res.statusCode);
        if (second) { queue.push(second); return; }
        throw new Error(said || `HTTP ${res.statusCode}`);
      }
      failuresInARow = 0;
      report.answered++;
      const { entries, next } = res.data && typeof res.data === 'object' ? service.read(res.data, unit) : {};
      const board = service.boards && service.boards[unit.engine];
      if (board) searched.add(board);
      const read = readOutsideResults(Array.isArray(entries) ? entries : [], { source: board || service.id, tool: unit.engine === 'google_jobs' ? `Google Jobs (${service.name})` : service.name, at: options.now, cut: service.cut, dayFirst: service.dayFirst });
      report.notUsable += read.unused.length;
      let fresh = 0;
      for (const row of read.rows) {
        // A street or a small town without its country: it is the country that was asked for.
        if (row.location && !row.country && unit.country && !unit.remote && resolvePlace(row.location).countries.length === 0) row.country = unit.country;
        const key = row.url || `${row.title}|${row.company}|${row.location}`;
        if (seen.has(key)) { report.repeated++; continue; }
        seen.add(key);
        rows.push(row);
        fresh++;
      }
      if (next && fresh > 0) queue.push({ ...unit, next, rank: unit.rank + 1 });
    } catch (err) {
      report.failed.push({ search: clean(describe(unit)), why: clean(err.message) });
      if (++failuresInARow >= 3) { stopped = true; report.state = 'not reachable'; }
    }
  };

  const worker = async () => {
    while (!stopped && queue.length > 0 && report.requests < cap && Date.now() < deadline) {
      let best = 0;
      queue.forEach((u, i) => { if (u.rank < queue[best].rank) best = i; });
      report.requests++;
      await runUnit(queue.splice(best, 1)[0]);
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  report.found = rows.length;
  report.left = queue.length;
  if (report.state === 'searched' && queue.length > 0) report.why = report.requests >= cap ? `stopped after ${cap} requests to spare the allowance` : 'time was up';
  const text = JSON.stringify(rows);
  const safe = withoutKeys(text, keys);
  return { report, rows: safe === text ? rows : JSON.parse(safe), rest: queue, searched: [...searched] };
}

/**
 * Searches every service the user has a key for, all at the same time.
 * @param {object} plan - from buildPlan()
 * @param {object} [options]
 * @param {string} [options.workspaceDir] - its .pii-denylist is kept out of every query
 * @param {string[]} [options.only] - ids of the services to use
 * @param {number} [options.maxRequests] - most requests per service in this run, instead of each service's own cap
 * @param {object} [options.rest] - `rest` of an earlier run: goes on there instead of repeating it
 * @param {number} [options.seconds=90]
 * @param {object} [options.env] @param {Function} [options.send] - for tests: async ({url, method, headers, body}) => ({statusCode, data})
 * @returns {Promise<{rows: object[], reports: object[], searched: string[], rest: object, noKey: object[]}>} rows and searched go to importJobs()
 */
async function searchServices(plan, options = {}) {
  const env = options.env || process.env;
  const client = new BaseAtsAdapter('job-service', { timeoutMs: 30000 });
  const send = options.send || (({ url, ...request }) => client.request(url, { ...request, maxBytes: 40 * 1024 * 1024 }));
  const wanted = SERVICES.filter(s => serves(s, plan) && (!options.only || options.only.includes(s.id)));
  const ready = wanted.filter(s => keysOf(s, env).every(Boolean) && !(options.rest && !options.rest[s.id]));
  const deadline = Date.now() + (options.seconds === undefined ? 90 : options.seconds) * 1000;
  const done = await Promise.all(ready.map(s => searchOne(s, plan, { ...options, env, send }, deadline)));
  return {
    rows: done.flatMap(d => d.rows),
    reports: done.map(d => d.report),
    searched: [...new Set(done.flatMap(d => d.searched))],
    rest: Object.fromEntries(done.filter(d => d.rest.length > 0).map(d => [d.report.service, d.rest])),
    noKey: wanted.filter(s => !keysOf(s, env).every(Boolean)).map(s => ({ id: s.id, name: s.name, keys: s.keys.map(k => [].concat(k)[0]) }))
  };
}

module.exports = { services, searchServices };
