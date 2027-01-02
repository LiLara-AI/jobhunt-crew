'use strict';

/**
 * JobHunt Crew — Sources the engine reads itself
 *
 * Every reader here answers without a key or a login, and was checked live together with
 * its robots.txt (dates and rules in data/job-sources.json). A reader receives a query and
 * returns { jobs, total } in the shared job shape; it never filters by fit. With more pages
 * to come it also returns `next`, the query that goes on.
 *
 * @module lib/discovery/sources
 */

const { BaseAtsAdapter, safeIsoDate } = require('./ats/base-adapter');
const { DomainTokenBucketRateLimiter } = require('./rate-limiter');
const { stripTagsLinear, decodeHtmlEntities, coerceEpochOrIso, ArbeitnowAdapter, RemotiveAdapter, RemoteOkAdapter, JobicyAdapter, HimalayasAdapter, WeWorkRemotelyAdapter } = require('./ats/public-feeds');
const { extractJsonLdJobPostings, safeFetchPublicUrl } = require('./portal-discovery');
const { normalizeJobUrl } = require('../guardrails/dedup');
const { WorkdayAdapter } = require('./ats/workday');
const { phenomAdvert } = require('./sites-systems');
const { countryName, resolvePlace, nutsForCity, nutsName, nutsWithin } = require('./places');

// Requests per second and burst per host family. Company subdomains share one entry.
const PACE = {
  'boards-api.greenhouse.io': [5, 5], 'api.ashbyhq.com': [4, 4], 'api.lever.co': [1, 1], 'recruitee.com': [4, 4], 'jobs.personio.de': [1, 2], 'teamtailor.com': [4, 4], 'www.careers-page.com': [0.6, 2],
  'bamboohr.com': [4, 4], 'pinpointhq.com': [2, 2], 'api.rippling.com': [3, 3], 'myworkdayjobs.com': [3, 4], 'oraclecloud.com': [3, 4],
  'jobs.workable.com': [1, 2], 'apply.workable.com': [1, 2], 'jobs.smartrecruiters.com': [3, 4], 'europa.eu': [3, 4], 'www.jobbank.gc.ca': [0.2, 1], 'wuzzuf.net': [3, 4], 'arbeidsplassen.nav.no': [1, 2], 'berlinstartupjobs.com': [0.1, 1], 'teaching-vacancies.service.gov.uk': [4, 4],
  'zohorecruit.com': [3, 3], 'zohorecruit.in': [3, 3], 'zohorecruit.eu': [3, 3], 'api.smartrecruiters.com': [3, 4], 'breezy.hr': [3, 3], 'applytojob.com': [3, 3], 'taleo.net': [2, 3], 'eightfold.ai': [2, 3], 'recruiterflow.com': [1, 2], 'hire.trakstar.com': [2, 2], 'www.nadia-me.com': [1, 2], 'mansbkjobs.com': [0.25, 3]
};
const escapeDots = s => s.replace(/\./g, '\\.');
const limiter = new DomainTokenBucketRateLimiter([
  ...Object.entries(PACE).map(([host, [refillRate, capacity]]) => ({ pattern: new RegExp(`^${escapeDots(host)}$`), refillRate, capacity })),
  { pattern: /.*/, refillRate: 2, capacity: 3 }
]);
const paceKey = host => Object.keys(PACE).find(k => host === k || host.endsWith(`.${k}`)) || host;

let finishBy = Infinity;
/** After this moment (epoch ms) running requests are cut and new ones refused. */
function setFinishBy(moment) { finishBy = moment; }

/** One request through the shared guarded transport. Throws an Error with statusCode on failure. */
async function request(url, { body, headers, accept, maxBytes = 40 * 1024 * 1024, timeoutMs = 20000, maxRetries = 1 } = {}) {
  const left = finishBy - Date.now();
  if (left <= 0) throw Object.assign(new Error('time was up'), { timeUp: true });
  const client = new BaseAtsAdapter('search', { timeoutMs: Math.min(timeoutMs, left), rateLimiter: { acquire: host => limiter.acquire(paceKey(host)) } });
  const options = { method: body ? 'POST' : 'GET', body, maxBytes, maxRetries, headers: { ...(accept ? { Accept: accept } : {}), ...headers } };
  let res = await client.fetchWithRetry(url, options);
  // A dropped connection carries no HTTP status of its own; one second try settles most of them.
  if (!res.success && /ECONNRESET|socket hang up|EAI_AGAIN/.test(res.error || '')) res = await client.fetchWithRetry(url, options);
  if (!res.success) {
    if (Date.now() >= finishBy) throw Object.assign(new Error('time was up'), { timeUp: true });
    const err = new Error(res.statusCode === 429 ? 'the site asked us to slow down' : res.error || res.message || 'no answer');
    err.statusCode = res.statusCode;
    throw err;
  }
  return res.data;
}

const robotsSeen = new Map();
const refusedBy = new Set();

/** One public page of a site, if its robots.txt allows it. A site that refuses once is not asked again. */
async function page(url, { accept = 'text/html', maxBytes = 12 * 1024 * 1024 } = {}) {
  const host = new URL(url).hostname;
  const refuse = why => Object.assign(new Error(why), { statusCode: 403 });
  if (refusedBy.has(host)) throw refuse('the site refused automatic reading');
  await limiter.acquire(paceKey(host));
  const left = finishBy - Date.now();
  if (left <= 0) throw Object.assign(new Error('time was up'), { timeUp: true });
  const res = await safeFetchPublicUrl(url, { accept, maxBytes, timeoutMs: Math.min(20000, left), respectRobots: true, robotsCache: robotsSeen }).catch(err => {
    if (/ROBOTS_DISALLOWED/.test(err.message)) throw refuse('the site does not allow automatic reading');
    throw Date.now() >= finishBy ? Object.assign(new Error('time was up'), { timeUp: true }) : err;
  });
  if (res.statusCode === 403) refusedBy.add(host);
  if (res.statusCode !== 200) throw Object.assign(new Error(res.statusCode === 429 ? 'the site asked us to slow down' : `HTTP ${res.statusCode}`), { statusCode: res.statusCode, body: res.body });
  return res.body;
}

/** The addresses a sitemap lists. */
const xmlLinks = xml => [...new Set((xml.match(/<loc>[^<]+/g) || []).map(x => decodeHtmlEntities(x.slice(5)).trim()))];

/** Every job posting in the structured data of a page, also inside lists, and where the site left raw line breaks in its texts. */
function postingsIn(html) {
  const found = [];
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    if (!Array.isArray(node) && [node['@type']].flat().includes('JobPosting')) { found.push(node); return; }
    Object.values(node).forEach(v => walk(v, depth + 1));
  };
  for (const part of String(html).split(/<script\b[^>]*ld\+json[^>]*>/i).slice(1)) {
    try { walk(JSON.parse(part.split('</script')[0].replace(/[\u0000-\u001f]+/g, ' ')), 0); } catch (_) { /* not readable, the page text remains */ }
  }
  return found;
}

const text = html => stripTagsLinear(decodeHtmlEntities(String(html || '')));
const join = (...parts) => parts.map(p => String(p || '').trim()).filter((p, i, all) => p && all.findIndex(x => x.toLowerCase() === p.toLowerCase()) === i).join(', ');
const enc = encodeURIComponent;

/** Shared job shape. `more` names the place to read the full description from. */
function job(source, f) {
  const description = f.description ? text(f.description) : '';
  return {
    title: String(f.title || '').replace(/\s+/g, ' ').trim(),
    company: String(f.company || '').trim(),
    location: String(f.location || '').trim(),
    country: f.country || '',
    url: normalizeJobUrl(f.url || ''),
    source,
    postedAt: coerceEpochOrIso(f.postedAt),
    description,
    descriptionStatus: description ? (f.cut || description.length < 400 ? 'partial' : 'full') : 'none',
    workMode: f.workMode || '',
    requisitionId: f.id ? String(f.id) : '',
    ...(f.deadlineAt ? { deadlineAt: safeIsoDate(f.deadlineAt) } : {}),
    ...(f.compensation ? { compensation: f.compensation } : {}),
    ...(f.regions ? { regions: f.regions } : {}),
    ...(f.more ? { more: f.more } : {})
  };
}

const fromAdapter = source => j => job(source, {
  title: j.title, company: j.company, location: j.location, url: j.url, postedAt: j.postedAt, id: j.requisitionId,
  description: j.description, compensation: j.compensation, workMode: j.remoteStatus === 'unknown' ? '' : j.remoteStatus, more: j.more
});

/** Cells of every table row that ends in a link: "| Title | Company | ... | [View](url) |". */
function markdownRows(page) {
  return page.split('\n').filter(l => /^\| .*\]\(https?:/.test(l))
    .map(l => l.replace(/^\|\s*|\s*\|\s*$/g, '').split(/(?<!\\) \|(?: |(?=\s*\|))/).map(c => c.trim().replace(/\\\|/g, '|')));
}

// ---------------------------------------------------------------------------
// Searches across many employers. `queries` lists the units of work; `read` runs one.
// ---------------------------------------------------------------------------

const perTerm = ctx => ctx.terms.map(term => ({ term }));
const perTermAndCountry = codes => ctx => ctx.countries.filter(c => codes.includes(c)).flatMap(country => ctx.terms.map(term => ({ term, country })));
const once = () => [{}];
const EURES = 'AT BE BG CH CY CZ DE DK EE ES FI FR GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK'.split(' ');
const LATAM = 'AR BO CL CO CR DO EC GT MX PA PE PY UY VE BR'.split(' ');

function placesFor(ctx) {
  // Cities first; the country itself catches adverts that name no city.
  return ctx.countries.flatMap(country => [
    ...ctx.cities.filter(c => c.country === country).map(c => ({ country, city: c.name })),
    { country }
  ]);
}

const SEARCHES = {
  workable: {
    workers: 2,
    name: 'Workable (all employers)',
    // The site publishes this page for assistants. It shows 30 results, so a fuller search is cut by city and work mode.
    queries: ctx => placesFor(ctx).flatMap(({ country, city }) => ctx.terms.map(term => ({ term, place: city ? `${city}, ${countryName(country)}` : countryName(country) }))),
    async read({ term, place, workplace, days }) {
      const params = new URLSearchParams({ query: term, location: place, ...(workplace ? { workplace } : {}), ...(days ? { day_range: String(days) } : {}) });
      const page = String(await request(`https://jobs.workable.com/jobs.md?${params}`, { accept: 'text/markdown' }));
      const jobs = markdownRows(page).map(([title, company, location, mode, , link]) => {
        const id = (link.match(/\/jobs\/([\w-]+)\.md/) || [])[1];
        return job('workable', { title, company, location, workMode: { 'on site': 'onsite', hybrid: 'hybrid', remote: 'remote' }[mode], url: `https://jobs.workable.com/view/${id}`, id, more: { api: 'workable', id } });
      });
      const total = Number((page.match(/Found \*\*([\d,]+)\*\*/) || [])[1]?.replace(/,/g, '') || jobs.length);
      const cuts = total <= jobs.length ? [] : !workplace ? ['on_site', 'hybrid', 'remote'].map(w => ({ term, place, workplace: w })) : !days ? [{ term, place, workplace, days: 30 }] : [];
      return { jobs, total, next: cuts };
    }
  },

  smartrecruiters: {
    workers: 3,
    name: 'SmartRecruiters (all employers)',
    // The search has no place filter, but it ranks a place name first and returns the best 100.
    queries: ctx => placesFor(ctx).flatMap(({ country, city }) => [
      { term: city || countryName(country) },
      ...ctx.terms.slice(0, city ? 8 : 4).map(term => ({ term: `${term} ${city || countryName(country)}` }))
    ]),
    async read({ term }) {
      const data = await request(`https://jobs.smartrecruiters.com/sr-jobs/search?limit=100&keyword=${enc(term)}`);
      const jobs = (data.content || []).map(j => {
        const place = j.location || {};
        const url = String(j.applyUrl || `https://jobs.smartrecruiters.com/${j.company && j.company.identifier}/${j.id}`).split('?')[0];
        return job('smartrecruiters', {
          title: j.name, company: j.company && j.company.name, location: join(place.city, place.country && countryName(place.country.toUpperCase())), country: (place.country || '').toUpperCase(),
          url, id: j.id, postedAt: j.releasedDate, workMode: place.remote ? 'remote' : place.hybrid ? 'hybrid' : '', more: { page: url }
        });
      });
      return { jobs, total: 0 };
    }
  },

  eures: {
    workers: 3,
    name: 'EURES (public employment services of Europe)',
    queries: ctx => ctx.countries.filter(c => EURES.includes(c)).flatMap(country => {
      const regions = [...new Set(ctx.cities.filter(c => c.country === country).flatMap(c => [...nutsForCity(c.name, country), ...nutsWithin(c, country, 100)]).map(code => code.slice(0, 4)))];
      return ctx.terms.map(term => ({ term, country, regions }));
    }),
    async read({ term, country, regions, from = 1 }) {
      const code = country === 'GR' ? 'el' : country.toLowerCase();
      const jobs = [];
      let total = 0;
      // The service files France under middle-sized regions (FRK2) and Germany under the largest (DE2): the smaller is asked first, the whole country last.
      const wider = [...new Set(regions.map(r => r.slice(0, 3)))].filter(r => !regions.includes(r));
      const steps = [regions, wider, [code]].filter(s => s.length > 0).map(s => s.map(r => r.toLowerCase()));
      let locationCodes = steps.shift();
      let page = from;
      for (; page < from + 4; page++) {
        const data = await request('https://europa.eu/eures/api/jv-searchengine/public/jv-search/search', {
          body: {
            resultsPerPage: 50, page, sortSearch: 'BEST_MATCH', keywords: [{ keyword: term, specificSearchCode: 'TITLE' }], publicationPeriod: null,
            occupationUris: [], skillUris: [], requiredExperienceCodes: [], positionScheduleCodes: [], sectorCodes: [], educationAndQualificationLevelCodes: [], positionOfferingCodes: [],
            locationCodes, euresFlagCodes: [], otherBenefitsCodes: [], requiredLanguages: [], minNumberPost: null, sessionId: 'search', requestLanguage: 'en'
          }
        });
        total = data.numberRecords || 0;
        if (total === 0 && page === 1 && steps.length > 0) { locationCodes = steps.shift(); page = 0; continue; }
        for (const j of data.jvs || []) {
          const regionNames = Object.entries(j.locationMap || {}).flatMap(([cc, codes]) => (codes || []).slice(0, 3).map(n => join(nutsName(n), countryName(cc === 'EL' ? 'GR' : cc))));
          jobs.push(job('eures', {
            title: String(j.title || '').replace(/<[^>]+>/g, ''), company: j.employer && j.employer.name, location: regionNames.join(' / ') || countryName(country), country, regions: j.locationMap ? Object.values(j.locationMap).flat().filter(Boolean) : null,
            url: `https://europa.eu/eures/portal/jv-se/jv-details/${j.id}?lang=en`, id: j.id, postedAt: j.creationDate, description: j.description
          }));
        }
        if (page * 50 >= total || (data.jvs || []).length === 0) return { jobs, total: jobs.length };
      }
      return { jobs, total: total - (from - 1) * 50, next: page <= 20 ? { term, country, regions: locationCodes[0] === code ? [] : locationCodes, from: page } : null };
    }
  },

  jobtech: {
    workers: 2,
    name: 'Platsbanken (Swedish employment service)',
    queries: perTermAndCountry(['SE']),
    async read({ term }) {
      const jobs = [];
      let total = 0;
      for (let offset = 0; offset < 300; offset += 100) {
        const data = await request(`https://jobsearch.api.jobtechdev.se/search?q=${enc(term)}&limit=100&offset=${offset}`);
        total = data.total ? data.total.value : 0;
        for (const j of data.hits || []) {
          const a = j.workplace_address || {};
          jobs.push(job('jobtech', { title: j.headline, company: j.employer && j.employer.name, location: join(a.city || a.municipality, a.region, 'Sweden'), country: 'SE', url: j.webpage_url, id: j.id, postedAt: j.publication_date, deadlineAt: j.application_deadline, description: j.description && j.description.text }));
        }
        if (offset + 100 >= total) break;
      }
      return { jobs, total };
    }
  },

  nav: {
    name: 'Arbeidsplassen (Norwegian employment service)',
    queries: perTermAndCountry(['NO']),
    async read({ term }) {
      const jobs = [];
      let total = 0;
      for (let from = 0; from < 200; from += 25) {
        const data = await request(`https://arbeidsplassen.nav.no/stillinger/api/search?q=${enc(term)}&size=25&from=${from}`);
        total = data.hits && data.hits.total ? data.hits.total.value : 0;
        for (const { _source: j } of (data.hits && data.hits.hits) || []) {
          const a = (j.locationList || [])[0] || {};
          const url = `https://arbeidsplassen.nav.no/stillinger/stilling/${j.uuid}`;
          jobs.push(job('nav', { title: j.title, company: j.businessName || (j.employer && j.employer.name), location: join(a.city, a.county, 'Norway'), country: 'NO', url, id: j.uuid, postedAt: j.published, deadlineAt: j.expires, description: j.generatedSearchMetadata && j.generatedSearchMetadata.shortSummary, cut: true, more: { page: url } }));
        }
        if (from + 25 >= total) break;
      }
      return { jobs, total };
    }
  },

  jobroom: {
    name: 'Job-Room (Swiss employment service)',
    queries: perTermAndCountry(['CH']),
    async read({ term }) {
      const jobs = [];
      let size = 0;
      for (let page = 0; page < 10; page++) {
        const list = await request(`https://www.job-room.ch/jobadservice/api/jobAdvertisements/_search?page=${page}&size=50`, { body: { keywords: [term] } });
        for (const { jobAdvertisement: j } of list || []) {
          const c = j.jobContent || {};
          const d = (c.jobDescriptions || [])[0] || {};
          const place = c.location || {};
          jobs.push(job('jobroom', { title: String(d.title || '').replace(/<\/?em>/g, ''), company: c.company && c.company.name, location: join(place.city, place.cantonCode, 'Switzerland'), country: 'CH', url: c.externalUrl || `https://www.job-room.ch/job-search/${j.id}`, id: j.id, postedAt: j.publication && j.publication.startDate, description: d.description, cut: true, more: { api: 'jobroom', id: j.id } }));
        }
        size = (list || []).length;
        if (size < 50) break;
      }
      return { jobs, total: size < 50 ? jobs.length : 0 };
    }
  },

  mycareersfuture: {
    name: 'MyCareersFuture (Singapore government)',
    queries: perTermAndCountry(['SG']),
    async read({ term }) {
      const jobs = [];
      let total = 0;
      for (let page = 0; page < 4; page++) {
        const data = await request(`https://api.mycareersfuture.gov.sg/v2/search?limit=100&page=${page}`, { body: { search: term } });
        total = data.total || (page === 0 ? (data.results || []).length : total);
        for (const j of data.results || []) {
          jobs.push(job('mycareersfuture', { title: j.title, company: j.postedCompany && j.postedCompany.name, location: 'Singapore', country: 'SG', url: j.metadata && j.metadata.jobDetailsUrl, id: j.uuid, postedAt: j.metadata && j.metadata.newPostingDate, compensation: j.salary ? { min: j.salary.minimum, max: j.salary.maximum, currency: 'SGD', period: 'month' } : null, more: { api: 'mycareersfuture', id: j.uuid } }));
        }
        if ((data.results || []).length < 100) break;
      }
      return { jobs, total };
    }
  },

  nhs: {
    name: 'NHS Jobs',
    queries: perTermAndCountry(['GB']),
    async read({ term }) {
      const jobs = [];
      let pages = 1;
      for (let page = 1; page <= Math.min(pages, 10); page++) {
        const xml = String(await request(`https://www.jobs.nhs.uk/api/v1/search_xml?keyword=${enc(term)}&page=${page}`, { accept: 'application/xml' }));
        pages = Number((xml.match(/<totalPages>(\d+)/) || [])[1] || 1);
        for (const block of xml.split('<vacancyDetails>').slice(1)) {
          const tag = name => decodeHtmlEntities((block.match(new RegExp(`<${name}>([^<]*)</${name}>`)) || [])[1] || '').trim();
          const url = tag('url');
          jobs.push(job('nhs', { title: tag('title'), company: tag('employer'), location: join(tag('location'), 'United Kingdom'), country: 'GB', url, id: tag('reference'), postedAt: tag('postDate').slice(0, 10), deadlineAt: tag('closeDate'), description: tag('description'), cut: true, more: { page: url } }));
        }
      }
      return { jobs, total: 0 };
    }
  },

  teachingvacancies: {
    name: 'Teaching Vacancies (schools in England)',
    workers: 4,
    // The open data has no search of its own: every page is read, newest first. A page after the last one is empty.
    queries: ctx => (ctx.countries.includes('GB') && ctx.fields.includes('education') ? Array.from({ length: 90 }, (_, i) => ({ page: i + 1 })) : []),
    async read({ page }) {
      const data = await request(`https://teaching-vacancies.service.gov.uk/api/v1/jobs.json?page=${page}`);
      const rows = page > ((data.meta || {}).totalPages || 0) ? [] : data.data || [];
      return {
        total: rows.length,
        jobs: rows.map(j => {
          const at = (j.jobLocation && j.jobLocation.address) || {};
          const pay = (j.baseSalary && j.baseSalary.value) || {};
          return job('teachingvacancies', { title: j.title, company: j.hiringOrganization && j.hiringOrganization.name, location: join(at.addressLocality, 'United Kingdom'), country: 'GB', url: j.url, postedAt: j.datePosted, deadlineAt: j.validThrough, description: j.description, compensation: pay.value ? `${pay.value} ${String(pay.unitText || '').toLowerCase()}`.trim() : null });
        })
      };
    }
  },

  teachingpersonnel: {
    name: 'Teaching Personnel (school staffing agency)',
    queries: ctx => (ctx.countries.includes('GB') && ctx.fields.includes('education') ? [{}] : []),
    async read() {
      const xml = String(await request('https://www.teachingpersonnel.com/vacanciessitemap.xml', { accept: 'application/xml' }));
      // ".../job/science-teacher-in-oldham-jid-545424"; the page itself gives the exact fields later.
      const jobs = [...xml.matchAll(/<loc>\s*(https:\/\/www\.teachingpersonnel\.com\/job\/([\w-]+)-in-([\w-]+?)-jid-(\d+))\s*<\/loc>/g)].map(([, url, title, town, id]) =>
        job('teachingpersonnel', { title: title.replace(/-/g, ' '), company: 'Teaching Personnel', location: `${town.replace(/-/g, ' ')}, United Kingdom`, country: 'GB', url, id, more: { page: url, rough: true } }));
      return { jobs, total: jobs.length };
    }
  },

  charityjob: {
    name: 'CharityJob (UK charities)',
    queries: perTermAndCountry(['GB']),
    async read({ term, page = 1 }) {
      const reply = String(await request('https://mcp.charityjob.co.uk/mcp', { accept: 'application/json, text/event-stream', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_jobs', arguments: { request: { keywords: term, page } } } } }));
      const data = JSON.parse(JSON.parse(reply.match(/^data: (.*)$/m)[1]).result.content[0].text);
      return {
        total: data.total || 0, next: data.next_page && page < 5 ? { term, page: data.next_page } : null,
        jobs: (data.jobs || []).map(j => job('charityjob', { title: j.title, company: j.organisation, location: join((j.locations || []).join(' / '), 'United Kingdom'), country: 'GB', url: String(j.url).split('?')[0], id: j.job_id, postedAt: j.posted_at, deadlineAt: j.closes_at, workMode: { 'on-site': 'onsite', hybrid: 'hybrid', remote: 'remote' }[j.workplace], compensation: j.salary || null, more: { page: String(j.url).split('?')[0] } }))
      };
    }
  },

  jobbank: {
    name: 'Job Bank (Canadian government)',
    // The feed ignores a place and answers slowly by its own rule of one call in five seconds.
    queries: ctx => (ctx.countries.includes('CA') ? ctx.terms.slice(0, 6).map(term => ({ term })) : []),
    async read({ term }) {
      const xml = String(await request(`https://www.jobbank.gc.ca/jobsearch/feed/jobSearchRSSfeed?searchstring=${enc(term)}&rows=100`, { accept: 'application/atom+xml' }));
      const jobs = xml.split('<entry>').slice(1).map(block => {
        const cdata = name => decodeHtmlEntities((block.match(new RegExp(`<${name}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${name}>`)) || [])[1] || '');
        const field = name => text((cdata('summary').match(new RegExp(`${name}:</strong>([^<]*)`)) || [])[1]);
        const url = (block.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '';
        return job('jobbank', { title: cdata('title'), company: field('Employer'), location: join(field('Location').replace(/\((\w\w)\)/, ', $1'), 'Canada'), country: 'CA', url, id: url.split('/').pop(), postedAt: cdata('updated'), more: { page: url } });
      });
      return { jobs, total: 0 };
    }
  },

  wuzzuf: {
    name: 'Wuzzuf (every open advert)',
    queries: ctx => [...(ctx.countries.includes('EG') ? [{ map: 'sitemap-job-1.xml', country: 'EG' }] : []), ...(ctx.countries.includes('SA') ? [{ map: 'sitemap-saudi-job-1.xml', country: 'SA' }] : [])],
    async read({ map, country }) {
      const xml = String(await request(`https://wuzzuf.net/${map}`, { accept: 'application/xml' }));
      const jobs = xml.split('<url>').slice(1).map(block => {
        const url = (block.match(/<loc>([^<]+)/) || [])[1] || '';
        // ".../p/<id>-senior-accountant-<employer>-cairo-egypt": the page itself gives the exact fields later.
        const slug = decodeURIComponent(url.split('/p/')[1] || '');
        const words = slug.split('-').slice(1).join(' ').replace(/ (egypt|saudi arabia)$/, '');
        return job('wuzzuf', { title: words, location: join(words, countryName(country)), country, url, id: slug.split('-')[0], postedAt: (block.match(/<lastmod>([^<]+)/) || [])[1], more: { page: url, rough: true } });
      }).filter(j => j.title);
      return { jobs, total: jobs.length };
    }
  },

  arbeitnow: {
    workers: 3,
    name: 'Arbeitnow',
    queries: ctx => (ctx.countries.some(c => ['DE', 'AT', 'CH'].includes(c)) || ctx.remote ? Array.from({ length: 12 }, (_, i) => ({ page: i + 1 })) : []),
    read: async ({ page }) => ({ jobs: ArbeitnowAdapter.parseJobs(await request(`https://www.arbeitnow.com/api/job-board-api?page=${page}`)).map(fromAdapter('arbeitnow')), total: 0 })
  },

  himalayas: {
    name: 'Himalayas (remote jobs)', remoteOnly: true,
    queries: ctx => (ctx.countries.length > 0 ? ctx.countries : ['']).flatMap(country => ctx.terms.slice(0, 5).map(term => ({ term, country }))),
    async read({ term, country, from = 1 }) {
      const jobs = [];
      let total = 0;
      for (let page = from; page < from + 5; page++) {
        const data = await request(`https://himalayas.app/jobs/api/search?q=${enc(term)}${country ? `&country=${country}` : ''}&page=${page}`);
        total = data.totalCount || 0;
        const rows = HimalayasAdapter.parseJobs(data).map(fromAdapter('himalayas'));
        // A long list of allowed countries reads as "Remote"; the search already checked this one.
        for (const j of rows) j.location = j.location === 'Remote' ? j.location : `Remote - ${country && j.location.split(',').length > 5 ? countryName(country) : j.location}`;
        jobs.push(...rows);
        if (rows.length < 20 || page * 20 >= total) return { jobs, total: jobs.length };
      }
      return { jobs, total: total - (from - 1) * 20, next: from < 20 ? { term, country, from: from + 5 } : null };
    }
  },

  remotive: { name: 'Remotive (remote jobs)', remoteOnly: true, queries: once, read: async () => ({ jobs: RemotiveAdapter.parseJobs(await request('https://remotive.com/api/remote-jobs')).map(fromAdapter('remotive')), total: 0 }) },
  remoteok: { name: 'Remote OK (remote jobs)', remoteOnly: true, queries: once, read: async () => ({ jobs: RemoteOkAdapter.parseJobs(await request('https://remoteok.com/api')).map(fromAdapter('remoteok')), total: 0 }) },
  jobicy: { name: 'Jobicy (remote jobs)', remoteOnly: true, queries: ctx => [{}, ...ctx.terms.slice(0, 3).map(term => ({ term }))], read: async ({ term }) => ({ jobs: JobicyAdapter.parseJobs(await request(`https://jobicy.com/api/v2/remote-jobs?count=100${term ? `&tag=${enc(term)}` : ''}`)).map(fromAdapter('jobicy')), total: 0 }) },
  weworkremotely: { name: 'We Work Remotely', remoteOnly: true, queries: once, read: async () => ({ jobs: WeWorkRemotelyAdapter.parseJobs(await request('https://weworkremotely.com/remote-jobs.rss', { accept: 'application/rss+xml' })).map(fromAdapter('weworkremotely')), total: 0 }) },
  workingnomads: {
    name: 'Working Nomads (remote jobs)', remoteOnly: true, queries: once,
    read: async () => ({ jobs: (await request('https://www.workingnomads.com/api/exposed_jobs/')).map(j => job('workingnomads', { title: j.title, company: j.company_name, location: `Remote - ${j.location || 'anywhere'}`, url: j.url, id: j.url.split('/').filter(Boolean).pop(), postedAt: j.pub_date, description: j.description, workMode: 'remote' })), total: 0 })
  },

  getonbrd: {
    name: 'Get on Board (Latin America)',
    queries: ctx => (ctx.countries.some(c => LATAM.includes(c)) ? perTerm(ctx).slice(0, 6) : []),
    async read({ term }) {
      const data = await request(`https://www.getonbrd.com/api/v0/search/jobs?query=${enc(term)}&per_page=100&expand=${enc('["company"]')}`);
      return {
        total: data.meta ? data.meta.total_pages * 100 : 0,
        jobs: (data.data || []).map(({ id, attributes: a, links }) => job('getonbrd', { title: a.title, company: a.company && a.company.data.attributes && a.company.data.attributes.name, location: join(a.remote ? 'Remote' : '', (a.countries || []).join(' / ')), url: links && links.public_url, id, postedAt: a.published_at, description: [a.description, a.functions, a.projects, a.desirable, a.benefits].filter(Boolean).join('\n'), workMode: a.remote ? 'remote' : '' }))
      };
    }
  },

  uncareers: {
    name: 'UN Careers', queries: once,
    async read() {
      const data = await request('https://careers.un.org/api/public/opening/jo/list/filteredV2/en', { body: { filterConfig: {}, pagination: { page: 0, itemPerPage: 1000, sortBy: 'startDate', sortDirection: -1 } } });
      return { total: data.data.count, jobs: data.data.list.map(j => job('uncareers', { title: j.postingTitle || j.jobTitle, company: `United Nations - ${(j.dept && j.dept.name) || ''}`.replace(/ - $/, ''), location: (j.dutyStation || []).map(d => d.description).join(' / '), url: `https://careers.un.org/jobSearchDescription/${j.jobId}?language=en`, id: j.jobId, postedAt: j.startDate, deadlineAt: j.endDate, description: j.jobDescription })) };
    }
  }
};

// ---------------------------------------------------------------------------
// One employer's own board
// ---------------------------------------------------------------------------

const xmlTag = (block, name) => decodeHtmlEntities((block.match(new RegExp(`<${name}[^>]*>(?:\\s*<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>\\s*)?</${name}>`)) || [])[1] || '').trim();

async function leverPages(slug) {
  const rows = [];
  for (let skip = 0; skip < 1000; skip += 100) {
    const page = await request(`https://api.lever.co/v0/postings/${enc(slug)}?mode=json&limit=100&skip=${skip}`);
    rows.push(...page);
    if (page.length < 100) break;
  }
  return rows;
}

let agenciesRefused = false;

/** The choices of a Workday "location" filter that lie in one country, most general first. */
function workdayPlaces(facets, country) {
  const found = [];
  const walk = (list, param) => {
    for (const f of list || []) {
      if (f.values) walk(f.values, f.facetParameter || param);
      else if (f.id && /locat|countr|region|cit(?:y|ies)|state/i.test(param || '') && resolvePlace(f.descriptor || '').countries[0] === country) found.push({ param, id: f.id, count: f.count || 0, name: f.descriptor });
    }
  };
  walk(facets, '');
  const whole = found.find(f => f.name === countryName(country));
  if (whole) return [whole];
  const param = found[0] && found[0].param;
  return found.filter(f => f.param === param).slice(0, 40);
}

/** Some employers serve the same list under their own address: "careers.example.com". "acme.na" is still the system's. */
const ownHost = (slug, system) => (slug.includes('.') && !/^[a-z0-9-]+\.(?:na|eu|au)$/.test(slug) ? slug : `${slug}.${system}`);

const BOARDS = {
  workable: async (slug, company) => markdownRows(String(await request(`https://apply.workable.com/${enc(slug)}/jobs.md`, { accept: 'text/markdown' }))).map(cells => {
    const page = (cells[cells.length - 1].match(/\((https:[^)]+)\.md\)/) || [])[1] || '';
    const id = page.split('/').pop();
    return job('workable', { title: cells[0], company, location: cells[2], url: `https://apply.workable.com/${slug}/j/${id}/`, id, postedAt: cells[5], more: { api: 'workableEmployer', slug, id } });
  }),
  greenhouse: async (slug, company) => (await request(`https://boards-api.greenhouse.io/v1/boards/${enc(slug)}/jobs`)).jobs.map(j => job('greenhouse', { title: j.title, company: j.company_name || company, location: j.location && j.location.name, url: j.absolute_url, id: j.id, postedAt: j.first_published || j.updated_at, more: { api: 'greenhouse', slug, id: j.id } })),
  ashby: async (slug, company) => (await request(`https://api.ashbyhq.com/posting-api/job-board/${enc(slug)}`)).jobs.filter(j => j.isListed !== false).map(j => {
    const places = [j, ...(j.secondaryLocations || [])].map(p => { const a = (p.address && p.address.postalAddress) || {}; return join(p.location, a.addressLocality, a.addressCountry); });
    return job('ashby', { title: j.title, company, location: join(j.isRemote ? 'Remote' : '', places.filter(Boolean).join(' / ')), url: j.jobUrl, id: j.id, postedAt: j.publishedAt, description: j.descriptionHtml || j.descriptionPlain, workMode: { Remote: 'remote', Hybrid: 'hybrid', OnSite: 'onsite' }[j.workplaceType] });
  }),
  lever: async (slug, company) => (await leverPages(slug)).map(j => job('lever', { title: j.text, company, location: join(((j.categories || {}).allLocations || []).join(' / ') || (j.categories || {}).location, j.country && countryName(j.country)), url: j.hostedUrl, id: j.id, postedAt: j.createdAt, description: [j.description, ...(j.lists || []).map(l => `${l.text} ${l.content}`), j.additional].filter(Boolean).join('\n'), workMode: j.workplaceType === 'unspecified' ? '' : j.workplaceType })),
  recruitee: async (slug, company) => (await request(`https://${ownHost(slug, 'recruitee.com')}/api/offers/`)).offers.map(j => job('recruitee', { title: j.title, company: j.company_name || company, location: join(j.remote ? 'Remote' : '', (j.locations || []).map(l => join(l.city || l.name, l.country)).join(' / ') || join(j.city, j.country)), country: j.country_code, url: j.careers_url, id: j.id, postedAt: String(j.published_at || j.created_at || '').replace(' UTC', 'Z').replace(' ', 'T'), description: `${j.description || ''} ${j.requirements || ''}`, workMode: j.remote ? 'remote' : j.hybrid ? 'hybrid' : '' })),
  personio: async (slug, company) => String(await request(`https://${slug}.jobs.personio.de/xml`, { accept: 'application/xml' })).split('<position>').slice(1).map(block => {
    const [head, rest = ''] = block.split('<jobDescriptions>');
    const [body, tail = ''] = rest.split('</jobDescriptions>');
    const offices = [xmlTag(head + tail, 'office'), ...(block.match(/<additionalOffices>[\s\S]*?<\/additionalOffices>/) || [''])[0].split('<office>').slice(1).map(o => o.split('<')[0])];
    return job('personio', { title: xmlTag(head + tail, 'name'), company: xmlTag(head, 'subcompany') || company, location: offices.filter(Boolean).join(' / '), url: `https://${slug}.jobs.personio.de/job/${xmlTag(head, 'id')}`, id: xmlTag(head, 'id'), postedAt: xmlTag(tail || head, 'createdAt'), description: body.replace(/<!\[CDATA\[|\]\]>/g, ' ') });
  }),
  teamtailor: async (slug, company) => {
    const xml = String(await request(`https://${ownHost(slug, 'teamtailor.com')}/jobs.rss`, { accept: 'application/rss+xml' }));
    return xml.split('<item>').slice(1).map(block => job('teamtailor', { title: xmlTag(block, 'title'), company: company || xmlTag(xml, 'title'), location: join(/fully/.test(xmlTag(block, 'remoteStatus')) ? 'Remote' : '', block.split('<tt:location>').slice(1).map(l => join(xmlTag(l, 'tt:city'), xmlTag(l, 'tt:country'))).join(' / ')), url: xmlTag(block, 'link'), id: xmlTag(block, 'guid'), postedAt: xmlTag(block, 'pubDate'), description: xmlTag(block, 'description') }));
  },
  // Recruitment agencies, above all in the Gulf. The list carries the whole advert, 20 to a page.
  // All agencies share one site, and it refuses a visitor who asks often: read slowly, and after one refusal not at all.
  // An agency with hundreds of openings is asked for the user's cities only. shortcut: at most 160 openings of each.
  manatal: async (slug, company, { openings = 0, cities = [] } = {}) => {
    const rows = [];
    for (const city of openings > 100 && cities.length > 0 ? cities.slice(0, 4) : ['']) for (let page = 1; page <= 8; page++) {
      if (agenciesRefused) throw new Error('the site asked us to slow down');
      const data = await request(`https://www.careers-page.com/api/v1.0/c/${enc(slug)}/jobs/?page=${page}&page_size=20${city ? `&search=${enc(city)}` : ''}`)
        .catch(err => { if (err.statusCode === 403) agenciesRefused = true; throw err; });
      rows.push(...data.results);
      if (!data.next) break;
    }
    return [...new Map(rows.map(j => [j.hash, j])).values()].map(j => job('manatal', { title: j.position_name, company, location: j.location_display || join(j.city, j.state, j.country), url: `https://www.careers-page.com/${slug}/job/${j.hash}`, id: j.hash, description: j.description }));
  },
  // Large employers have thousands of openings worldwide, so they are asked for the user's countries only.
  workday: async (slug, company, { countries = [], terms = [] } = {}) => {
    const [head, site] = slug.split('/');
    const host = `${head}.myworkdayjobs.com`;
    const rows = new Map();
    const ask = async (filter, pages, country) => {
      let begin = null;
      for (let page = 0, total = 1; page < pages && page * 20 < total; page++) {
        const data = await request(`https://${host}/wday/cxs/${head.split('.')[0]}/${site}/jobs`, { body: { appliedFacets: {}, searchText: '', ...filter, limit: 20, offset: page * 20 } });
        if (page === 0) { total = data.total || 0; begin = data; }
        for (const j of data.jobPostings || []) {
          const named = /^\d+ locations?$/i.test(j.locationsText || '') ? '' : j.locationsText || '';
          const url = `https://${host}/${site}${j.externalPath}`;
          if (j.title && j.externalPath && !rows.has(url)) rows.set(url, job('workday', { title: j.title, company, location: country && !resolvePlace(named).countries.includes(country) ? countryName(country) : named, country, url, id: (j.bulletFields || [])[0], postedAt: WorkdayAdapter.parsePostedDate(j.postedOn), more: { page: url, rough: !named && !country } }));
        }
      }
      return begin;
    };
    const first = await ask({}, 1);
    if (countries.length === 0) { await ask({}, 10); return [...rows.values()]; }
    rows.clear();
    for (const country of countries) {
      const places = workdayPlaces(first.facets, country);
      if (places.length === 0 && first.total <= 60) { await ask({}, 3); continue; }
      const filter = places.length > 0 ? { appliedFacets: { [places[0].param]: places.map(p => p.id) } } : {};
      const many = places.length === 0 || places.reduce((n, p) => n + p.count, 0) > 160;
      if (many) for (const searchText of terms.slice(0, 4)) await ask({ ...filter, searchText }, 2, places.length > 0 ? country : '');
      else await ask(filter, 8, country);
    }
    return [...rows.values()];
  },
  oracle: async (slug, company, { countries = [], terms = [] } = {}) => {
    const [host, site] = slug.split('/');
    const rows = new Map();
    const ask = async (filter, pages = 1, limit = 200, country = '') => {
      let data = {};
      for (let page = 0; page < pages && (page === 0 || page * limit < data.TotalJobsCount); page++) {
        data = ((await request(`https://${host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList&finder=findReqs;siteNumber=${enc(site)},limit=${limit},offset=${page * limit}${filter}`)).items || [])[0] || {};
        for (const j of data.requisitionList || []) rows.set(String(j.Id), job('oracle', { title: j.Title, company, location: country && !resolvePlace(j.PrimaryLocation || '').countries.includes(country) ? countryName(country) : j.PrimaryLocation, url: `https://${host}/hcmUI/CandidateExperience/en/sites/${site}/job/${j.Id}`, id: j.Id, postedAt: j.PostedDate, description: j.ShortDescriptionStr, cut: true, more: { api: 'oracle', host, site, id: j.Id } }));
      }
      return data;
    };
    const first = await ask('');
    if ((first.TotalJobsCount || 0) <= 200) return [...rows.values()];
    if (first.TotalJobsCount <= 600 || countries.length === 0) { await ask('', 5); return [...rows.values()]; }
    rows.clear();
    for (const country of countries) {
      const name = countryName(country);
      const places = (await ask(`,facetsList=LOCATIONS,userTargetFacetName=LOCATIONS,userTargetFacetInputTerm=${enc(name)}`, 1, 1)).locationsFacet || [];
      const here = places.find(p => p.Name === name) || places.find(p => resolvePlace(p.Name).countries[0] === country);
      if (here) await ask(`,selectedLocationsFacet=${here.Id}`, 3, 200, country);
      else for (const term of terms.slice(0, 4)) await ask(`,keyword=${enc(`"${term}"`)}`, 1, 50);
    }
    return [...rows.values()];
  },
  bamboohr: async (slug, company) => (await request(`https://${slug}.bamboohr.com/careers/list`)).result.map(j => {
    const [a, l] = [j.atsLocation || {}, j.location || {}];
    return job('bamboohr', { title: j.jobOpeningName, company, location: join(j.isRemote ? 'Remote' : '', a.city || l.city, a.state || l.state, a.country), url: `https://${slug}.bamboohr.com/careers/${j.id}`, id: j.id, more: { api: 'bamboohr', slug, id: j.id } });
  }),
  pinpoint: async (slug, company) => (await request(`https://${ownHost(slug, 'pinpointhq.com')}/postings.json`)).data.map(j => job('pinpoint', { title: j.title, company, location: join(j.location && j.location.city, j.location && j.location.name), url: j.url, id: j.id, description: [j.description, j.key_responsibilities, j.skills_knowledge_expertise, j.benefits].filter(Boolean).join('\n'), workMode: j.workplace_type })),
  rippling: async (slug, company) => (await request(`https://api.rippling.com/platform/api/ats/v1/board/${enc(slug)}/jobs`)).map(j => job('rippling', { title: j.name, company, location: j.workLocation && j.workLocation.label, url: j.url, id: j.uuid, more: { api: 'rippling', slug, id: j.uuid } }))
};

// The readers kept in files of their own use the same tools.
const tools = { request, page, job, text, join, enc, decode: decodeHtmlEntities, countryName, resolvePlace, xmlLinks, readAdvertPage };
const systems = require('./sites-systems')(tools);
const boards = require('./sites-boards')(tools);
Object.assign(BOARDS, systems.BOARDS);
Object.assign(SEARCHES, boards.SEARCHES);

/** Reads one employer board; systems outside BOARDS go through the career-system adapters. */
async function readEmployer({ ats, slug, company, target, terms, countries, openings, cities }) {
  // "skalbach-gmbh" -> "Skalbach GmbH" when the directory has no name for the board.
  const name = company || slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).replace(/\bGmbh\b/, 'GmbH').trim();
  if (target && target.site && (ats === 'workday' || ats === 'oracle')) {
    const head = ats === 'oracle' ? target.host : target.host ? target.host.replace(/\.myworkdayjobs\.com$/, '') : target.tenant && target.dc ? `${target.tenant}.${target.dc}` : '';
    if (head) return BOARDS[ats](`${head}/${target.site}`, name, { terms, countries });
  }
  if (BOARDS[ats] && (slug.includes('/') || !/^(?:workday|oracle)$/.test(ats))) return BOARDS[ats](slug, name, { terms, countries, openings, cities });
  const { fetchAtsBoard } = require('./ats');
  // A hospital group can have 700 openings on one Oracle site: read them in large pages.
  const options = { company: name, maxPages: 5, timeoutMs: 15000, maxRetries: 1, ...(ats === 'oracle' ? { limit: 200 } : {}) };
  const lists = ats === 'workday'
    ? await Promise.all((terms || ['']).slice(0, 3).map(searchText => fetchAtsBoard(ats, target || slug, { ...options, searchText })))
    : [await fetchAtsBoard(ats, target || slug, options)];
  return lists.flat().map(j => fromAdapter(ats)({ ...j, description: j.description || (j.rawPayload && j.rawPayload.descriptionPlain) || '', more: { page: j.url } }));
}

/** An employer's own career site, through the sitemap it publishes. The job page gives the exact fields later. */
async function readCareerSite({ host, company, countries }) {
  const xml = String(await request(`https://${host}/sitemap.xml`, { accept: 'application/xml' }));
  const links = [...new Set((xml.match(/<loc>[^<]+/g) || []).map(x => decodeHtmlEntities(x.slice(5)).trim()).filter(u => /\/jobs?\//.test(u)))];
  return links.map(url => {
    const parts = decodeURIComponent(new URL(url).pathname).split('/').filter(Boolean);
    const words = parts.filter(p => !/^\d+$/.test(p)).pop().replace(/[-_,]+/g, ' ').trim();
    return job('careersite', { title: words, company, location: countries.length === 1 ? join(words, countryName(countries[0])) : words, url, id: parts.find(p => /^\d{3,}$/.test(p)), more: { page: url, rough: true } });
  });
}

// ---------------------------------------------------------------------------
// Full descriptions
// ---------------------------------------------------------------------------

/** Inner HTML of every element that carries the attribute value, following nested tags of the same name. */
function marked(html, attribute) {
  const out = [];
  const re = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*\\b(?:itemprop|property)="${attribute}"[^>]*>`, 'gi');
  let m;
  while ((m = re.exec(html)) && out.length < 10) {
    if (/^(?:meta|link|input|img|br)$/i.test(m[1])) continue;
    const walk = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, 'gi');
    walk.lastIndex = re.lastIndex;
    let depth = 1;
    let t;
    while (depth > 0 && (t = walk.exec(html))) depth += t[1] ? -1 : 1;
    out.push(html.slice(re.lastIndex, t ? t.index : re.lastIndex + 20000));
    re.lastIndex = t ? t.index : html.length;
  }
  return out;
}

/** Reads a public advert page: structured data first, then the page's main text. */
async function readAdvertPage(url) {
  await limiter.acquire(paceKey(new URL(url).hostname));
  const page = await safeFetchPublicUrl(url, { accept: 'text/html', maxBytes: 4 * 1024 * 1024, timeoutMs: Math.max(1, Math.min(15000, finishBy - Date.now())), respectRobots: true, robotsCache: robotsSeen })
    .catch(err => { throw new Error(/ROBOTS_DISALLOWED/.test(err.message) ? 'the site does not allow automatic reading' : err.message); });
  if (page.statusCode === 404 || page.statusCode === 410) throw Object.assign(new Error('the advert is gone'), { gone: true });
  if (page.statusCode !== 200) throw new Error(`the page answered ${page.statusCode}`);
  const html = page.body;
  const posting = extractJsonLdJobPostings(html).find(p => p.title);
  if (posting && posting.description) return { ...posting, description: text(posting.description), status: 'full' };
  const phenom = phenomAdvert(html);
  if (phenom) return { ...phenom, title: text(phenom.title), description: text(phenom.description), status: 'full' };
  const nested = postingsIn(html).find(p => p.title && p.description);
  if (nested) {
    const at = ([nested.jobLocation].flat()[0] || {}).address || {};
    return { title: text(nested.title), company: text((nested.hiringOrganization || {}).name), location: join(at.addressLocality, at.addressRegion, typeof at.addressCountry === 'string' ? at.addressCountry : (at.addressCountry || {}).name), postedAt: nested.datePosted, description: text(nested.description), status: 'full' };
  }
  const parts = marked(html, 'description').map(text).filter(Boolean);
  if (parts.join(' ').length > 300) {
    const value = name => (html.match(new RegExp(`itemprop="${name}"[^>]*content="([^"]*)"`)) || html.match(new RegExp(`content="([^"]*)"[^>]*itemprop="${name}"`)) || [])[1] || '';
    return {
      description: parts.join('\n'), status: 'full', title: text(marked(html, 'title')[0]) || value('title'), company: value('hiringOrganization'),
      location: join(value('streetAddress'), value('addressLocality'), value('addressCountry')), postedAt: value('datePosted')
    };
  }
  const body = html.replace(/<(script|style|nav|header|footer|noscript)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = text((body.match(/<main\b[\s\S]*?<\/main>/i) || body.match(/<article\b[\s\S]*?<\/article>/i) || [''])[0]).slice(0, 20000);
  if (main.length > 300) return { description: main, status: main.length > 1500 ? 'full' : 'partial' };
  throw new Error('the page shows no description');
}

const markdownBody = page => page.split(/^## /m).slice(1).join('\n').replace(/^\s*[*+]\s+/gm, '- ').replace(/[*#_|]+/g, ' ');

const DETAILS = {
  workable: async ({ id }) => ({ description: markdownBody(String(await request(`https://jobs.workable.com/jobs/${id}.md`, { accept: 'text/markdown' }))) }),
  workableEmployer: async ({ slug, id }) => ({ description: markdownBody(String(await request(`https://apply.workable.com/${enc(slug)}/jobs/view/${id}.md`, { accept: 'text/markdown' }))) }),
  greenhouse: async ({ slug, id }) => { const j = await request(`https://boards-api.greenhouse.io/v1/boards/${enc(slug)}/jobs/${id}`); return { description: j.content }; },
  bamboohr: async ({ slug, id }) => { const j = (await request(`https://${slug}.bamboohr.com/careers/${id}/detail`)).result.jobOpening; return { description: j.description, postedAt: j.datePosted }; },
  rippling: async ({ slug, id }) => { const j = await request(`https://api.rippling.com/platform/api/ats/v1/board/${enc(slug)}/jobs/${id}`); return { description: Object.values(j.description || {}).join('\n'), postedAt: j.createdOn, company: j.companyName }; },
  oracle: async ({ host, site, id }) => {
    const d = ((await request(`https://${host}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?expand=all&onlyData=true&finder=ById;Id=%22${enc(id)}%22,siteNumber=${enc(site)}`)).items || [])[0] || {};
    return { description: [d.ExternalDescriptionStr, d.ExternalResponsibilitiesStr && `<h3>Responsibilities</h3>${d.ExternalResponsibilitiesStr}`, d.ExternalQualificationsStr && `<h3>Qualifications</h3>${d.ExternalQualificationsStr}`].filter(Boolean).join('\n'), postedAt: d.ExternalPostedStartDate };
  },
  jobroom: async ({ id }) => { const j = await request(`https://www.job-room.ch/jobadservice/api/jobAdvertisements/${id}`); return { description: j.jobContent.jobDescriptions[0].description }; },
  mycareersfuture: async ({ id }) => ({ description: (await request(`https://api.mycareersfuture.gov.sg/v2/jobs/${id}`)).description }),
  ...systems.DETAILS,
  ...boards.DETAILS
};

/** Adds the full description to a job, in place. A failure leaves the job as it was, with the reason. */
async function fillDescription(found) {
  if (found.descriptionStatus === 'full' || !found.more) return found;
  try {
    const more = found.more;
    const got = more.api ? { ...(await DETAILS[more.api](more)), status: 'full' } : await readAdvertPage(more.page);
    const description = text(got.description);
    if (description.length > found.description.length) {
      found.description = description;
      found.descriptionStatus = got.status === 'full' && description.length >= 200 ? 'full' : 'partial';
    }
    if (got.postedAt && (!found.postedAt || more.rough)) found.postedAt = coerceEpochOrIso(got.postedAt);
    if (more.rough) {
      // The list only gave a web address; the page has the real title, employer and city.
      if (got.title) found.title = decodeHtmlEntities(got.title);
      if (got.company) found.company = decodeHtmlEntities(got.company);
      if (got.location) found.location = got.location;
      // What stood in the address was the title, not a town.
      else if (resolvePlace(found.location).cities.length === 0) found.location = resolvePlace(found.location).countries.map(c => countryName(c)).join(' / ');
    }
    delete found.more;
  } catch (err) {
    if (err.timeUp || Date.now() >= finishBy) return found;
    found.descriptionError = err.message;
    if (err.gone) found.explicitlyClosed = true;
  }
  return found;
}

module.exports = { SEARCHES, BOARDS, readEmployer, readCareerSite, setFinishBy, readAdvertPage, fillDescription, makeJob: job, marked };
