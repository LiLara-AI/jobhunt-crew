'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readOutsideResults, readDate, boardOf } = require('../../lib/discovery/outside-results');
const { services, searchServices } = require('../../lib/discovery/job-services');
const { connectorQueries } = require('../../lib/discovery/connectors');
const { buildPlan } = require('../../lib/discovery/search-plan');
const { importJobs } = require('../../lib/discovery/search');

// Invented adverts in the form the tools and services document.
const LONG = 'You lead the finance team, close the books each month and report to the board. '.repeat(8);
const PLAN = buildPlan({ titles: ['Accountant'], countries: ['Saudi Arabia', 'United Arab Emirates'], cities: ['Riyadh', 'Dubai'], workModes: [] });
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crew-services-'));
const inFile = (name, content, run) => {
  const dir = folder();
  try { const file = path.join(dir, name); fs.writeFileSync(file, content); return run(file, dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('a JobSpy table: the site, the direct link, the pay and the remote mark are kept', () => {
  const csv = [
    'id,site,job_url,job_url_direct,title,company,location,date_posted,job_type,interval,min_amount,max_amount,currency,is_remote,emails,description',
    `in-1,indeed,https://sa.indeed.com/viewjob?jk=1,https://careers.example.com/jobs/77,Accountant,Example Trading,"Riyadh, SA",2026-12-20,fulltime,monthly,9000,12000,SAR,False,person@example.com,"Line one\nsays ""hello"", ${LONG}"`,
    'li-2,linkedin,https://www.linkedin.com/jobs/view/2,,Senior Accountant,Sample Group,"Dubai, United Arab Emirates",,,,nan,nan,,True,,nan',
    'li-3,linkedin,https://www.linkedin.com/jobs/view/3,,,Sample Group,Dubai,,,,,,,,,'
  ].join('\r\n');
  const { rows, unused, format } = inFile('jobs.csv', '\ufeff' + csv, file => readOutsideResults(file, { tool: 'JobSpy' }));
  assert.equal(format, 'table');
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.equal(a.url, 'https://careers.example.com/jobs/77');
  assert.deepEqual(a.alsoOn, ['https://sa.indeed.com/viewjob?jk=1']);
  assert.equal(a.source, 'indeed');
  assert.equal(a.sourceDetails, 'Indeed, through JobSpy');
  assert.equal(a.compensation, '9000 - 12000 SAR (monthly)');
  assert.equal(a.postedAt, '2026-12-20T00:00:00.000Z');
  assert.equal(a.descriptionStatus, 'full');
  assert.match(a.description, /^Line one\nsays "hello"/);
  assert.equal(a.country, '');
  assert.equal(b.source, 'linkedin');
  assert.equal(b.workMode, 'remote');
  assert.equal(b.description, undefined);
  assert.equal(b.compensation, undefined);
  assert.ok(!JSON.stringify(rows).includes('person@example.com'), 'contact columns are not taken over');
  assert.deepEqual(unused, [{ row: 3, why: 'no job title' }]);
});

test('scraper results as JSON and JSON lines: nested fields, closed adverts, error entries and broken lines', () => {
  const items = [
    { positionName: 'Chief Accountant', company: 'Example Foods', location: 'Jeddah', url: 'https://sa.indeed.com/viewjob?jk=9', externalApplyLink: 'https://jobs.lever.co/examplefoods/9', postedAt: '3 days ago', scrapedAt: '2026-12-30T10:00:00.000Z', isExpired: false, salary: 'SAR 10,000 a month', description: LONG },
    { positionName: 'Accountant', company: 'Gone Ltd', url: 'https://sa.indeed.com/viewjob?jk=10', isExpired: true },
    { error: 'FOUND_NO_RESULTS', errorDescription: 'Nothing for this search' }
  ];
  const expect = ({ rows, unused }, broken) => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'Chief Accountant');
    assert.equal(rows[0].url, 'https://jobs.lever.co/examplefoods/9');
    assert.equal(rows[0].postedAt, '2026-12-27T00:00:00.000Z', 'counted from the day the tool read it');
    assert.equal(rows[0].compensation, 'SAR 10,000 a month');
    assert.deepEqual(unused.map(u => u.why).sort(), ['the tool marks it as closed', 'the tool reported: Nothing for this search', ...broken].sort());
  };
  expect(readOutsideResults(JSON.stringify(items)), []);
  expect(readOutsideResults(items), []);
  expect(readOutsideResults(items.map(i => JSON.stringify(i)).join('\n') + '\n{"positionName": "cut o'), ['this line is not valid JSON']);
  assert.throws(() => readOutsideResults('[{"title":"Accountant","company":"Example'), /damaged or cut off/);
  assert.throws(() => readOutsideResults('<!DOCTYPE html><p>Accountant, Riyadh</p>'), /web page/);
  assert.throws(() => readOutsideResults('no-such-file.csv'), /File not found/);
  const open = readOutsideResults('title,company\nClerk,Example\n"Cashier,Sample\nDriver,Model');
  assert.match(open.unused[0].why, /never closed/, 'lines swallowed by an open quotation mark are not lost in silence');
  assert.deepEqual(readOutsideResults('We looked, and we searched, but found nothing.\nPlease try again, or later, in Riyadh.').rows, []);
});

test('the answer of a service, as it came: jobs deep inside, the board named, the employer\'s page before the boards', () => {
  const google = { search_metadata: { status: 'Success' }, filters: [{ name: 'Date', options: [{ text: 'Today' }] }], jobs_results: [{ title: 'Accountant', company_name: 'Example Trading', location: 'Riyadh Saudi Arabia', via: 'LinkedIn', share_link: 'https://www.google.com/search?ibp=htl;jobs#x', detected_extensions: { posted_at: '2 days ago', work_from_home: true }, description: LONG, apply_options: [{ title: 'LinkedIn', link: 'https://sa.linkedin.com/jobs/view/5' }, { title: 'Example Trading Careers', link: 'https://exampletrading.test/careers/5' }, { title: 'Bayt.com', link: 'https://www.bayt.com/en/saudi-arabia/jobs/accountant-5/' }] }] };
  const { rows: [row] } = readOutsideResults(google, { tool: 'Google Jobs', at: '2027-01-02T12:00:00Z' });
  assert.equal(row.url, 'https://exampletrading.test/careers/5');
  assert.deepEqual(row.alsoOn, ['https://sa.linkedin.com/jobs/view/5', 'https://www.bayt.com/en/saudi-arabia/jobs/accountant-5/']);
  assert.equal(row.sourceDetails, 'LinkedIn, through Google Jobs');
  assert.equal(row.location, 'Riyadh, Saudi Arabia');
  assert.equal(row.postedAt, '2026-12-31T00:00:00.000Z');
  assert.equal(row.workMode, 'remote');
});

test('the same table in Arabic, in the Windows table for Arabic and in UTF-16', () => {
  const table = 'المسمى الوظيفي;الشركة;المدينة;رابط الوظيفة;تاريخ النشر;الراتب;الوصف\nمحاسب أول;شركة المثال;الرياض;https://www.bayt.com/ar/saudi-arabia/jobs/1/;منذ 3 أيام;٩٠٠٠ ريال;للسعوديين فقط\nمدير مالي;مؤسسة النموذج;جدة;https://www.bayt.com/ar/saudi-arabia/jobs/2/;أمس;;عمل عن بعد';
  const windows1256 = (() => { const map = new Map(); for (let i = 0; i < 256; i++) map.set(new TextDecoder('windows-1256').decode(Uint8Array.of(i)), i); return Buffer.from([...table.replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x660)].map(c => map.get(c))); })();
  for (const bytes of [Buffer.from(table), windows1256, Buffer.from('\ufeff' + table, 'utf16le')]) {
    const { rows, unused } = inFile('jobs.csv', bytes, file => readOutsideResults(file, { at: '2027-01-02T08:00:00Z' }));
    assert.equal(unused.length, 0);
    assert.deepEqual(rows.map(r => [r.title, r.company, r.location, r.source, r.postedAt]), [
      ['محاسب أول', 'شركة المثال', 'الرياض', 'bayt', '2026-12-30T00:00:00.000Z'],
      ['مدير مالي', 'مؤسسة النموذج', 'جدة', 'bayt', '2027-01-01T00:00:00.000Z']
    ]);
    assert.match(rows[0].compensation, /ريال/);
    assert.equal(rows[0].description, 'للسعوديين فقط');
  }
});

test('columns with names that say nothing are found by what is in them, and can be corrected', () => {
  const entries = [['Accountant', 'Blue Example', 'Riyadh, Saudi Arabia'], ['Registered Nurse', 'Green Sample', 'Dubai, UAE'], ['Civil Engineer', 'Red Model', 'Cairo, Egypt']]
    .map(([a, b, c], i) => ({ f1: a, f2: b, f3: c, f4: `https://jobs.example.org/ad/${i + 10}`, f5: `https://cdn.example.org/logo${i}.png`, f6: `2026-12-1${i}`, f7: LONG }));
  const { rows } = readOutsideResults(entries);
  assert.deepEqual([rows[1].title, rows[1].company, rows[1].location, rows[1].url, rows[1].postedAt], ['Registered Nurse', 'Green Sample', 'Dubai, UAE', 'https://jobs.example.org/ad/11', '2026-12-11T00:00:00.000Z']);
  const noHeadings = entries.map(e => [e.f4, e.f1, e.f2, e.f3].map(c => `"${c}"`).join(',')).join('\n');
  assert.deepEqual(readOutsideResults(noHeadings).rows.map(r => r.title), ['Accountant', 'Registered Nurse', 'Civil Engineer'], 'a table without headings loses no line');
  const half = readOutsideResults(['1', '2'].map(n => ({ title: 'Clerk', company: 'Example', companyPage: 'https://example.com/about-12', seeIt: `https://example.com/jobs/${n}`, whereabouts: 'Jeddah, Saudi Arabia', internal_number: 1796431819 + Number(n) }))).rows;
  assert.equal(half[0].postedAt, undefined, 'a long number is not taken for a date');
  assert.deepEqual(half.map(h => [h.url, h.location]), [['https://example.com/jobs/1', 'Jeddah, Saudi Arabia'], ['https://example.com/jobs/2', 'Jeddah, Saudi Arabia']], 'one unknown name among known ones');
  assert.equal(readOutsideResults([{ id: 1, title: 'Clerk', company: 'Example' }, { id: 2, title: 'Clerk', company: 'Example' }]).rows.length, 2, 'two posts without a link stay two');
  const odd = readOutsideResults([{ Kennung: 'Zauberer', Haus: 'Example AG', Adresse: 'https://example.org/1' }], { columns: { title: 'Kennung', company: 'Haus', link: 'Adresse' } });
  assert.deepEqual([odd.rows[0].title, odd.rows[0].company, odd.rows[0].url], ['Zauberer', 'Example AG', 'https://example.org/1']);
  assert.throws(() => readOutsideResults([], { columns: { wage: 'x' } }), /Unknown column/);
});

test('answers of connectors: wrapped JSON, text with labels, a Markdown table, and a data frame by columns', () => {
  const wrapped = { content: [{ type: 'text', text: 'Found 1 job:\n```json\n{"found":1,"jobs":[{"title":"Accountant","company_name":"Example","locations":["Dubai, UAE","Remote"],"countries":["AE"],"remote_type":"fully_remote","url":"https://example.com/a","posted_at":1796431819026}]}\n```' }] };
  const [w] = readOutsideResults(wrapped).rows;
  assert.deepEqual([w.company, w.location, w.country, w.workMode, w.postedAt.slice(0, 4)], ['Example', 'Dubai, UAE / Remote', 'AE', 'remote', '2026']);
  const labels = '**Job Title:** Accountant\n**Company:** Example One\n**Location:** Riyadh\n**Posted on:** December 30, 2026\n**View Job URL:** [Open](https://to.indeed.com/aa)\n\n**Job Title:** Senior Accountant\n**Company:** Example Two\n**Location:** Jeddah\n**URL:** https://to.indeed.com/bb';
  const l = readOutsideResults(labels).rows;
  assert.deepEqual(l.map(r => [r.title, r.company, r.url, r.source]), [['Accountant', 'Example One', 'https://to.indeed.com/aa', 'indeed'], ['Senior Accountant', 'Example Two', 'https://to.indeed.com/bb', 'indeed']]);
  assert.equal(l[0].postedAt, '2026-12-30T00:00:00.000Z');
  const pages = Array.from({ length: 300 }, (_, i) => ({ data: { jobs: [{ job_title: 'Clerk', job_apply_link: `https://example.com/jobs/${i}` }] } }));
  assert.equal(readOutsideResults(pages).rows.length, 300, 'the answers of many pages in one list');
  const table = '| Title | Company | Link |\n|---|:---:|---|\n| Accountant | Example | https://example.com/1 |';
  assert.equal(readOutsideResults(table).rows[0].url, 'https://example.com/1');
  const frame = { title: { 0: 'Accountant', 1: 'Cashier' }, company: { 0: 'Example', 1: 'Sample' }, job_url: { 0: 'https://example.com/1', 1: 'https://example.com/2' } };
  assert.deepEqual(readOutsideResults(frame).rows.map(r => r.company), ['Example', 'Sample']);
});

test('dates are read as written and never guessed', () => {
  const at = '2027-01-02T12:00:00Z';
  const day = (s, first = null) => { const d = readDate(s, at, first); return d && d.slice(0, 10); };
  assert.deepEqual(['yesterday', '2 weeks ago', '5d', 'قبل يومين', 'منذ ٤ أيام', 'Posted 3 hours ago'].map(s => day(s)), ['2027-01-01', '2026-12-19', '2026-12-28', '2026-12-31', '2026-12-29', '2027-01-02']);
  assert.deepEqual(['30+ days ago', '03/04/2026', 'soon', '31/02/2026', ''].map(s => day(s)), [null, null, null, null, null]);
  assert.equal(day('03/04/2026', true), '2026-04-03');
  assert.equal(day('25/04/2026'), '2026-04-25');
  assert.equal(day('29 December 2026'), '2026-12-29');
  assert.equal(day('2026-12-29 14:05:11'), '2026-12-29');
  const rows = readOutsideResults([{ title: 'A clerk', company: 'X', date: '03/04/2026' }, { title: 'B clerk', company: 'X', date: '25/04/2026' }]).rows;
  assert.equal(rows[0].postedAt.slice(0, 10), '2026-04-03', 'another date in the list settles the order');
});

test('boards are known by name and by address, and an employer is not taken for one', () => {
  assert.deepEqual(['via LinkedIn', 'Bayt.com', 'zip_recruiter', 'GulfTalent', 'https://eg.linkedin.com/jobs/view/1', 'https://www.naukrigulf.com/x'].map(s => (boardOf(s) || {}).id), ['linkedin', 'bayt', 'ziprecruiter', 'gulftalent', 'linkedin', 'naukrigulf']);
  assert.equal(boardOf('https://careers.example.com/1'), null);
  assert.equal(boardOf('Example Trading Careers'), null);
});

test('a large file is read in reasonable time', () => {
  const line = i => `${i},Accountant ${i},"Example, Company ${i % 500}",Riyadh Saudi Arabia,https://example.com/jobs/${i},2026-12-20,"${LONG}"`;
  const csv = ['n,title,company,location,url,date,description', ...Array.from({ length: 20000 }, (_, i) => line(i))].join('\n');
  const started = Date.now();
  const { rows, unused } = inFile('big.csv', csv, file => readOutsideResults(file));
  assert.equal(rows.length, 20000);
  assert.equal(unused.length, 0);
  assert.ok(Date.now() - started < 20000, `took ${Date.now() - started} ms`);
});

// ---------------------------------------------------------------------------

const KEYS = { OPENWEBNINJA_API_KEY: 'ninja+secret/1', SEARCHAPI_API_KEY: 'search-secret-2', SERPAPI_API_KEY: 'serp&secret 3', THEIRSTACK_API_KEY: 'their-secret-4', JOBDATALAKE_API_KEY: 'lake-secret-5', ADZUNA_APP_ID: 'adz-id-6', ADZUNA_APP_KEY: 'adz-secret-7', REED_API_KEY: 'reed-secret-8', USAJOBS_API_KEY: 'usa-secret-9', USAJOBS_EMAIL: 'someone@example.com' };
const noKeys = value => { const s = JSON.stringify(value); for (const k of Object.values(KEYS)) for (const form of [k, encodeURIComponent(k), Buffer.from(`${k}:`).toString('base64')]) assert.ok(!s.includes(form), `${form} must not appear`); };
const run = (plan, only, send, options = {}) => searchServices(plan, { env: KEYS, only: [].concat(only), send, now: '2027-01-02T12:00:00Z', ...options });

test('only services with a key are used, and the list says what each one costs and when that was checked', async () => {
  const list = services({ env: { SERPAPI_KEY: 'x' }, plan: PLAN });
  assert.deepEqual(list.services.filter(s => s.ready).map(s => s.id), ['serpapi']);
  for (const s of list.services) for (const field of ['covers', 'gulf', 'free', 'price', 'mayBeKept', 'checked', 'tried']) assert.ok(s[field], `${s.id} ${field}`);
  assert.equal(list.services.find(s => s.id === 'adzuna').fitsPlan, false);
  assert.ok(list.leftOut.every(s => s.why && s.checked));
  let calls = 0;
  const none = await searchServices(PLAN, { env: {}, send: async () => { calls++; } });
  assert.equal(calls, 0);
  assert.deepEqual(none.rows, []);
  assert.ok(none.noKey.some(s => s.id === 'jsearch'));
  assert.ok(!none.noKey.some(s => s.id === 'reed'), 'a British service is no loss in the Gulf');
});

test('JSearch: every title and city, the user\'s own title first, more pages while they bring something, and a cap', async () => {
  const asked = [];
  const send = async ({ url, headers }) => {
    const u = new URL(url);
    asked.push(u.searchParams);
    assert.equal(headers['x-api-key'], KEYS.OPENWEBNINJA_API_KEY);
    const n = asked.length;
    return { statusCode: 200, data: { status: 'OK', data: { cursor: `c${n}`, jobs: [{ job_id: `id${n}`, job_title: 'Accountant', employer_name: 'Example Trading', job_publisher: 'LinkedIn', job_apply_link: `https://sa.linkedin.com/jobs/view/${n}`, job_apply_is_direct: false, apply_options: [{ publisher: 'Example Trading Careers', apply_link: `https://exampletrading.test/careers/${n}`, is_direct: true }], job_description: LONG, job_is_remote: false, job_posted_at_datetime_utc: '2026-12-20T00:00:00.000Z', job_location: 'Riyadh', job_country: 'SA', job_min_salary: 9000, job_max_salary: 9000, job_salary_period: 'MONTH' }] } } };
  };
  const out = await run(PLAN, 'jsearch', send, { maxRequests: 6 });
  assert.equal(asked.length, 6);
  assert.deepEqual(asked.slice(0, 2).map(p => [p.get('query'), p.get('country')]), [['Accountant in Riyadh, Saudi Arabia', 'sa'], ['Accountant in Dubai, United Arab Emirates', 'ae']]);
  assert.ok(asked.some(p => p.get('cursor')), 'the second page of the own title comes before added titles are finished');
  const [report] = out.reports;
  assert.deepEqual([report.state, report.requests, report.found], ['searched', 6, 6]);
  assert.match(report.why, /spare the allowance/);
  assert.ok(report.left > 0);
  const row = out.rows[0];
  assert.match(row.url, /^https:\/\/exampletrading\.test/);
  assert.deepEqual([row.source, row.sourceDetails, row.country, row.compensation], ['jsearch', 'LinkedIn, through JSearch (OpenWeb Ninja)', 'SA', '9000 (month)']);
  noKeys(out);

  const before = new Set(asked.map(String));
  const more = await run(PLAN, 'jsearch', send, { maxRequests: 3, rest: JSON.parse(JSON.stringify(out.rest)) });
  assert.equal(more.reports[0].requests, 3);
  assert.ok(asked.slice(6).every(p => !before.has(String(p))), 'a run that goes on repeats nothing');
});

test('SearchApi: Bayt, LinkedIn and Indeed are searched by themselves and named; an unknown city is asked again without it', async () => {
  const asked = [];
  const send = async ({ url, headers }) => {
    const p = new URL(url).searchParams;
    asked.push(p);
    assert.equal(headers.Authorization, `Bearer ${KEYS.SEARCHAPI_API_KEY}`);
    if (p.get('engine') === 'bayt_jobs' && p.get('location') === 'Dubai') return { statusCode: 400, data: { error: 'Unknown `location`.' } };
    if (p.get('engine') === 'bayt_jobs') return { statusCode: 200, data: { jobs: [{ position: 1, job_id: p.get('country'), title: 'Accountant', link: `https://www.bayt.com/en/x/jobs/accountant-${p.get('country')}/`, company_name: 'Confidential Company', location: 'Riyadh, Saudi Arabia', description: 'Short text', salary: { text: 'SAR 3,000 - SAR 4,000', min: 3000, max: 4000, currency: 'SAR', period: 'month' }, posted_at: 'yesterday', iso_date: '2027-01-01T06:32:34Z' }], pagination: { current: 1, total_pages: 1 } } };
    if (p.get('engine') === 'linkedin_jobs') return { statusCode: 200, data: { jobs: [], pagination: { current: 1 } } };
    return { statusCode: 200, data: { error: "Google hasn't returned any results for this query." } };
  };
  const out = await run({ ...PLAN, terms: ['Accountant'] }, 'searchapi', send);
  assert.deepEqual(asked.slice(0, 2).map(p => `${p.get('engine')} ${p.get('country')} ${p.get('location')}`), ['bayt_jobs sa Riyadh', 'bayt_jobs ae Dubai']);
  assert.ok(asked.some(p => p.get('country') === 'ae' && !p.has('location')));
  assert.deepEqual(out.searched.sort(), ['bayt', 'indeed', 'linkedin']);
  assert.deepEqual(out.reports[0].failed, []);
  assert.equal(out.rows.length, 2);
  assert.deepEqual([out.rows[0].source, out.rows[0].sourceDetails, out.rows[0].compensation, out.rows[0].descriptionStatus, out.rows[0].postedAt], ['bayt', 'Bayt, through SearchApi', 'SAR 3,000 - SAR 4,000', 'partial', '2027-01-01T06:32:34.000Z']);
});

test('an allowance that is used up or a refused key stops that service at once and is said plainly, without the key', async () => {
  const answers = { jsearch: { statusCode: 429, data: { message: 'You have exceeded the MONTHLY quota' } }, serpapi: { statusCode: 401, data: { error: `Invalid API key ${KEYS.SERPAPI_API_KEY}.` } }, theirstack: { statusCode: 402, data: { error: { title: 'Payment Required' } } } };
  const hosts = { 'api.openwebninja.com': 'jsearch', 'serpapi.com': 'serpapi', 'api.theirstack.com': 'theirstack' };
  const count = {};
  const out = await run(PLAN, Object.keys(answers), async ({ url }) => { const id = hosts[new URL(url).hostname]; count[id] = (count[id] || 0) + 1; return answers[id]; });
  const state = Object.fromEntries(out.reports.map(r => [r.service, r.state]));
  assert.deepEqual(state, { jsearch: 'allowance reached', serpapi: 'key refused', theirstack: 'allowance reached' });
  assert.ok(Object.values(count).every(n => n <= 3));
  assert.match(out.reports.find(r => r.service === 'serpapi').why, /Invalid API key \[key\]/);
  noKeys(out);

  const broken = await run(PLAN, 'serpapi', async ({ url }) => { throw new Error(`HTTP request exceeded 30000ms deadline: ${url}`); });
  assert.equal(broken.reports[0].state, 'not reachable');
  assert.ok(broken.reports[0].failed.length <= 5);
  noKeys(broken);
});

test('a name from the private list never leaves in a query', async () => {
  const dir = folder();
  try {
    fs.writeFileSync(path.join(dir, '.pii-denylist'), 'Accountant\n');
    let calls = 0;
    const out = await run(PLAN, 'jsearch', async () => { calls++; return { statusCode: 200, data: {} }; }, { workspaceDir: dir, maxRequests: 2 });
    assert.equal(calls, 0);
    assert.equal(out.reports[0].failed.length, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Adzuna, Reed, USAJOBS, TheirStack and JobDataLake in their documented form', async () => {
  const plan = { ...buildPlan({ titles: ['Accountant'], countries: ['United Kingdom', 'United States'], cities: ['London'], workModes: [] }), terms: ['Accountant'] };
  const bodies = [];
  const send = async ({ url, headers, body }) => {
    const u = new URL(url);
    if (u.hostname === 'api.adzuna.com') return { statusCode: 200, data: { count: 1, results: [{ id: '1', title: 'Accountant', company: { display_name: 'Example Ltd' }, location: { display_name: 'London, UK', area: ['UK', 'London'] }, description: LONG, created: '2026-12-08T18:07:39Z', redirect_url: `https://www.adzuna.co.uk/jobs/land/ad/1${u.pathname.includes('/us/') ? 'us' : ''}`, salary_min: 20000, salary_max: 50000, salary_is_predicted: '1' }] } };
    if (u.hostname === 'www.reed.co.uk') { assert.equal(headers.Authorization, `Basic ${Buffer.from(`${KEYS.REED_API_KEY}:`).toString('base64')}`); return { statusCode: 200, data: { totalResults: 1, results: [{ jobId: 2, employerName: 'Sample plc', jobTitle: 'Accountant', locationName: 'London', minimumSalary: 30000, maximumSalary: 35000, currency: 'GBP', date: '03/12/2026', expirationDate: '04/01/2027', jobDescription: 'Short', jobUrl: 'https://www.reed.co.uk/jobs/accountant/2' }] } }; }
    if (u.hostname === 'data.usajobs.gov') { assert.equal(headers['User-Agent'], KEYS.USAJOBS_EMAIL); return { statusCode: 200, data: { SearchResult: { SearchResultCountAll: 1, SearchResultItems: [{ MatchedObjectId: '3', MatchedObjectDescriptor: { PositionID: 'EX-3', PositionTitle: 'Accountant', PositionURI: 'https://www.usajobs.gov/job/3', PositionLocationDisplay: 'Denver, Colorado', OrganizationName: 'Example Agency', PositionRemuneration: [{ MinimumRange: '60000', MaximumRange: '70000', Description: 'Per Year' }], PublicationStartDate: '2026-12-01', ApplicationCloseDate: '2027-01-20', QualificationSummary: LONG, UserArea: { Details: { JobSummary: 'Keep the books.', WhoMayApply: { Name: 'United States Citizens' }, MajorDuties: ['Report'] } } } }], UserArea: { NumberOfPages: '1' } } } }; }
    if (u.hostname === 'api.theirstack.com') { bodies.push(body); return { statusCode: 200, data: { data: [{ id: 4, job_title: 'Accountant', company_object: { name: 'Stack Example' }, location: 'London', country_code: 'GB', date_posted: '2026-12-01', url: 'https://www.linkedin.com/jobs/view/4', final_url: 'https://stackexample.test/jobs/4', description: LONG, remote: false }] } }; }
    return { statusCode: 200, data: { found: 1, page: 1, per_page: 100, jobs: [{ title: 'Accountant', company_name: 'Lake Example', locations: ['London, United Kingdom'], countries: ['GB'], salary_min_usd: 50, salary_max_usd: 60, url: 'https://lakeexample.test/5', posted_at: 1796431819026 }] } };
  };
  const out = await run(plan, ['adzuna', 'reed', 'usajobs', 'theirstack', 'jobdatalake'], send);
  const of = id => out.rows.find(r => r.source === id);
  assert.deepEqual([of('adzuna').company, of('adzuna').descriptionStatus, of('adzuna').compensation], ['Example Ltd', 'partial', undefined], 'a pay the site estimated is not the advert\'s');
  assert.deepEqual([of('reed').title, of('reed').postedAt.slice(0, 10), of('reed').deadlineAt.slice(0, 10), of('reed').compensation, of('reed').country], ['Accountant', '2026-12-03', '2027-01-04', '30000 - 35000 GBP', '']);
  assert.match(of('usajobs').description, /Who may apply: United States Citizens/);
  assert.deepEqual([of('usajobs').compensation, of('usajobs').country, of('usajobs').descriptionStatus], ['60000 - 70000 USD (Per Year)', 'US', 'full']);
  assert.deepEqual([of('theirstack').url, of('theirstack').company], ['https://stackexample.test/jobs/4', 'Stack Example']);
  assert.deepEqual([bodies.length, bodies[0].job_country_code_or], [1, ['GB', 'US']]);
  assert.equal(of('jobdatalake').compensation, '50000 - 60000 USD (year)');
  noKeys(out);
});

test('connector queries cover every title and place, and their answers are saved with the rest', async () => {
  const q = connectorQueries(PLAN);
  assert.deepEqual(q.searches.slice(0, 2), [{ query: 'Accountant', location: 'Riyadh, Saudi Arabia', country: 'SA' }, { query: 'Accountant', location: 'Dubai, United Arab Emirates', country: 'AE' }]);
  assert.equal(q.searches.length, PLAN.terms.length * 2);
  assert.equal(q.jobdatalake[0].countries, 'SA,AE');
  assert.ok(connectorQueries(buildPlan({ titles: ['Accountant'], workModes: ['remote'] })).searches.every(s => s.remote));

  const dir = folder();
  try {
    const { rows } = readOutsideResults([{ title: 'Accountant', company: 'Example Trading', location: 'Riyadh Saudi Arabia', url: 'https://www.bayt.com/en/saudi-arabia/jobs/accountant-1/', description: LONG }, { title: 'محاسب', company: 'شركة المثال', location: 'الرياض، السعودية', url: 'https://www.bayt.com/ar/saudi-arabia/jobs/2/' }]);
    const saved = await importJobs(dir, rows, PLAN, ['linkedin']);
    assert.equal(saved.added.length, 2);
    assert.deepEqual(saved.rejected, []);
    assert.ok(saved.added.every(j => j.fit === 'yes'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
