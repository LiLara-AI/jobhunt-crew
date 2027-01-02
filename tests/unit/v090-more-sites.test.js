'use strict';

/**
 * More career systems, agencies and boards, the order of the plan, and the web searches.
 * No network: both transports are replaced before the readers load, and every employer is invented.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const portal = require('../../lib/discovery/portal-discovery');
const { BaseAtsAdapter } = require('../../lib/discovery/ats/base-adapter');

let site = () => ({ statusCode: 404, body: '' });
const asked = [];
portal.safeFetchPublicUrl = async (url, options) => {
  asked.push(url);
  assert.equal(options.respectRobots, true, 'every page is read under robots.txt');
  const answer = site(url);
  return typeof answer === 'string' ? { statusCode: 200, body: answer } : answer;
};
BaseAtsAdapter.prototype.fetchWithRetry = async (url, options) => {
  asked.push(url);
  const data = site(url, options.body);
  return data && data.statusCode ? { success: false, statusCode: data.statusCode, error: `HTTP ${data.statusCode}` } : { success: true, data };
};

const { SEARCHES, readEmployer, fillDescription, readAdvertPage } = require('../../lib/discovery/sources');
const { jsonAfter } = require('../../lib/discovery/sites-systems');
const { boardFromUrl } = require('../../lib/discovery/own-boards');
const { buildPlan, employersFor } = require('../../lib/discovery/search-plan');

const LONG = 'You lead the daily work of the branch and its team. '.repeat(12);
const attribute = value => JSON.stringify(value).replace(/&/g, '&amp;').replace(/"/g, '&#34;').replace(/</g, '&lt;');
const read = (ats, slug, more = {}) => { asked.length = 0; return readEmployer({ ats, slug, company: 'Example Group', countries: ['SA'], terms: ['Accountant'], cities: [], ...more }); };

// ---------------------------------------------------------------------------
// Career systems
// ---------------------------------------------------------------------------

test('zoho: one page gives every open advert with its full text', async () => {
  site = () => `<html><input type="hidden" value="${attribute([
    { id: '11', Posting_Title: 'Accountant "A"', City: 'Riyadh', Country: 'Saudi Arabia', Date_Opened: '2026-12-20', Job_Description: `<p>${LONG}</p>`, Publish: true },
    { id: '12', Posting_Title: 'Hidden post', Country: 'Saudi Arabia', Publish: false }])}" id="jobs"><input value="{}" id="meta"></html>`;
  const jobs = await read('zoho', 'example.zohorecruit.com/Careers');
  assert.deepEqual(jobs.map(j => [j.title, j.location, j.url, j.descriptionStatus]), [['Accountant "A"', 'Riyadh, Saudi Arabia', 'https://example.zohorecruit.com/jobs/Careers/11', 'full']]);
  site = () => '<html>nothing here</html>';
  await assert.rejects(read('zoho', 'other.zohorecruit.com/Careers'), /shows no list/);
});

test('phenom: asks for the country, goes on page by page, and reads the advert behind the hidden "filled" notice', async () => {
  const row = n => ({ reqId: `R${n}`, title: `Accountant ${n}`, city: 'Jeddah', country: 'Saudi Arabia', descriptionTeaser: 'Short. ', postedDate: '2026-12-01T00:00:00.000+0000' });
  site = url => {
    if (url.includes('/job/')) return `<h2>We're sorry, the job you are trying to apply for has been filled.</h2><script>phApp.ddo = {"jobDetail":{"status":200,"data":{"job":{"title":"Accountant 1","city":"Jeddah","country":"Saudi Arabia","description":${JSON.stringify(`<p>${LONG}</p>`)}}}}};</script>`;
    const from = Number(new URL(url).searchParams.get('from') || 0);
    return `<script>phApp.ddo = {"eagerLoadRefineSearch":${JSON.stringify({ totalHits: 12, data: { jobs: Array.from({ length: from === 0 ? 10 : 2 }, (_, i) => row(from + i + 1)) } })}};</script>`;
  };
  const jobs = await read('phenom', 'careers.example.com/global/en');
  assert.equal(jobs.length, 12);
  assert.ok(asked.every(u => u.includes('keywords=Saudi%20Arabia')));
  await fillDescription(jobs[0]);
  assert.match(jobs[0].description, /^You lead the daily work/);
  assert.equal(jobs[0].descriptionStatus, 'full');
});

test('taleo: a large group is asked for the places of its own filter that lie in the user\'s country', async () => {
  const bodies = [];
  site = (url, body) => {
    if (url.includes('jobsearch.ftl')) return '<a href="?portal=77&lang=en">';
    if (url.includes('jobdetail.ftl')) return `<input id="initialHistory" value="a!|!!*!%3Cp style=%22width%5C: 9pt%22%3EDuties%5C: ${encodeURIComponent(LONG)}%3C/p%3E 100% effort!|!b" />`;
    bodies.push(body);
    const places = body.filterSelectionParam.searchFilterSelections.find(f => f.id === 'LOCATION').selectedValues;
    return {
      pagingData: { totalCount: places.length > 0 ? 1 : 900 },
      facetResults: [{ id: 'LOCATION', facetValueResults: [{ id: '5', text: 'Saudi Arabia' }, { id: '6', text: 'France' }] }],
      requisitionList: [{ contestNo: places.length > 0 ? 'KSA1' : 'FRA1', column: ['Accountant', places.length > 0 ? '["Saudi Arabia-Riyadh"]' : '["France"]', 'Dec 20, 2026'], locationsColumns: [1] }]
    };
  };
  const jobs = await read('taleo', 'example.taleo.net/external');
  assert.deepEqual(bodies[1].filterSelectionParam.searchFilterSelections.find(f => f.id === 'LOCATION').selectedValues, ['5']);
  assert.deepEqual(jobs.map(j => [j.requisitionId, j.location, String(j.postedAt).slice(0, 4)]), [['KSA1', 'Riyadh, Saudi Arabia', '2026']]);
  await fillDescription(jobs[0]);
  assert.match(jobs[0].description, /^Duties: You lead[\s\S]*100% effort$/);
});

test('avature: reads all pages of the country, and takes the place from the advert where the list has none', async () => {
  const article = (n, place) => `<article class="article article--result"><h3><a class="link" href="https://jobs.example.com/careers/JobDetail/Accountant/${n}"> Accountant ${n} </a></h3><div class="article__header__text__subtitle"><span>Finance</span><span>&nbsp;&#8226;&nbsp;</span><span>${place}</span></div><div>Apply</div></article>`;
  site = url => {
    if (url.includes('JobDetail')) return `<main><p>Location: Saudi Arabia-Riyadh</p><p>${LONG}</p></main>`;
    const many = '1-2 of 70 results <a href="?jobRecordsPerPage=2&amp;jobOffset=2">2</a>';
    if (!url.includes('Saudi')) return many + article(1, 'France');
    return url.includes('jobOffset=2') ? article(3, '') : '1-2 of 3 results <a href="?jobRecordsPerPage=2&amp;jobOffset=2">2</a>' + article(1, 'Jeddah, Saudi Arabia') + article(2, 'Saudi Arabia');
  };
  const jobs = await read('avature', 'jobs.example.com/careers');
  assert.deepEqual(jobs.map(j => j.location), ['Jeddah, Saudi Arabia', 'Saudi Arabia', '']);
  await fillDescription(jobs[2]);
  assert.equal(jobs[2].location, 'Saudi Arabia, Riyadh');
  assert.equal(jobs[2].title, 'Accountant 3');
});

test('eightfold: both generations of the system', async () => {
  const list = [{ id: 9, name: 'Accountant', locations: ['Riyadh, Saudi Arabia'], postedTs: 1796626262, displayJobId: 'A9' }];
  site = url => (url.endsWith('/careers') ? '<code>{&#34;domain&#34;: &#34;example.com&#34;, &#34;pcsxConfig&#34;: {}}</code>' : url.includes('position_details') ? JSON.stringify({ data: { jobDescription: LONG } }) : JSON.stringify({ data: { count: 1, positions: list } }));
  const [job] = await read('eightfold', 'example.eightfold.ai');
  assert.ok(asked.some(u => u.includes('/api/pcsx/search?domain=example.com&query=&location=Saudi%20Arabia')));
  await fillDescription(job);
  assert.deepEqual([job.title, job.requisitionId, job.descriptionStatus], ['Accountant', 'A9', 'full']);
  // The older page answers 404 to a program although it is there, and its adverts are for a person to open.
  site = url => (url.endsWith('/careers') ? { statusCode: 404, body: '"domain": "example.org"' } : JSON.stringify({ count: 1, positions: [{ id: 7, name: 'Auditor', location: 'NEOM, Saudi Arabia', canonicalPositionUrl: 'https://careers.example.org/careers/job/7' }] }));
  const [old] = await read('eightfold', 'careers.example.org');
  assert.deepEqual([old.title, old.url, old.more], ['Auditor', 'https://careers.example.org/careers/job/7', undefined]);
});

test('smaller systems: breezy, jazzhr, recruiterflow, trakstar and smartrecruiters', async () => {
  site = () => [{ friendly_id: 'x1', name: 'Accountant', url: 'https://example.breezy.hr/p/x1', published_date: '2026-11-09T00:00:00Z', location: { name: 'Riyadh, SA', country: { name: 'Saudi Arabia' }, is_remote: false } }];
  assert.deepEqual((await read('breezy', 'example')).map(j => [j.title, j.location]), [['Accountant', 'Riyadh, SA, Saudi Arabia']]);

  site = () => '<ul><li class="list-group-item"><h3><a href="http://example.applytojob.com/apply/Ab1/Site-Accountant"> Site Accountant </a></h3><ul><li><i class=\'fa fa-map-marker\'></i>Dammam, Saudi Arabia</li></ul></li></ul>';
  assert.deepEqual((await read('jazzhr', 'example')).map(j => [j.title, j.location, j.url, j.requisitionId]), [['Site Accountant', 'Dammam, Saudi Arabia', 'https://example.applytojob.com/apply/Ab1/Site-Accountant', 'Ab1']]);

  const post = { job_id: 5, job_name: 'Accountant', details: 'Jeddah, Saudi Arabia', last_opened: '2026-12-06T14:53:53+0000' };
  site = () => `<script>window.jobsList = ${JSON.stringify({ department: [['Finance', [post]]], location: [['Jeddah', [{ ...post, details: 'Finance' }]]] })};</script>`;
  assert.deepEqual((await read('recruiterflow', 'example')).map(j => [j.url, j.location]), [['https://recruiterflow.com/example/jobs/5', 'Jeddah, Saudi Arabia']]);

  site = () => '<div class="js-careers-page-job-list-item" data-href="/jobs/fk1/"><a href="/jobs/fk1/"><h3 class="js-job-list-opening-name" title="x"> Teacher </h3><span class="meta-job-location-city"> Dubai</span>, <span class="meta-job-location-country">United Arab Emirates</span></a></div>';
  assert.deepEqual((await read('trakstar', 'example')).map(j => [j.title, j.location]), [['Teacher', 'Dubai, United Arab Emirates']]);

  site = () => ({ totalFound: 1, content: [{ id: '74', name: 'Accountant', releasedDate: '2026-12-31T00:00:00Z', location: { city: 'Riyadh', country: 'sa' } }] });
  assert.deepEqual((await read('smartrecruiters', 'Example')).map(j => [j.location, j.country, j.url]), [['Riyadh, Saudi Arabia', 'SA', 'https://jobs.smartrecruiters.com/Example/74']]);
  assert.match(asked[0], /country=sa$/);
});

test('a site that refuses once is not asked again', async () => {
  site = () => ({ statusCode: 403, body: 'no' });
  await assert.rejects(read('jazzhr', 'closed'), err => err.statusCode === 403);
  await assert.rejects(read('jazzhr', 'closed'), /refused automatic reading/);
  assert.equal(asked.length, 0);
});

test('json inside a page: nested brackets and quotes, and a cut page gives nothing', () => {
  assert.deepEqual(jsonAfter('x "list": {"a":"}\\"{","b":[1,{"c":2}]} tail {', '"list":'), { a: '}"{', b: [1, { c: 2 }] });
  assert.equal(jsonAfter('"list": {"a": [1,', '"list":'), null);
  assert.equal(jsonAfter('nothing', '"list":'), null);
});

// ---------------------------------------------------------------------------
// Agencies
// ---------------------------------------------------------------------------

test('michael page: the office of the user\'s country, one list per wanted title, and empty for words it does not know', async () => {
  const gulf = SEARCHES.michaelpage.queries({ terms: ['Operations Manager', 'مدير عمليات'], countries: ['SA', 'AE'], cities: [{ name: 'Riyadh', country: 'SA' }] });
  assert.deepEqual(gulf.map(q => `${q.site}/${q.words}`), ['ae/operations-manager', 'ae/riyadh']);
  assert.equal(SEARCHES.michaelpage.queries({ terms: ['Nurse'], countries: ['EG'], cities: [] }).length, 0);
  site = url => (url.includes('unknown') ? { statusCode: 404, body: '' } : '<span class="no-of-jobs"><span>45</span></span><div about="/x" class="job-tile"><h3><a href="/job-detail/a/ref/jn-1" rel="bookmark">Head of Finance &amp; Tax</a></h3><div class="job-location"><i></i> Leeds</div><div class="job-summary"><p>Lead a team.</p></div><div class="job-links"></div></div>');
  const page = await SEARCHES.michaelpage.read({ site: 'co.uk', country: 'GB', words: 'finance' });
  assert.deepEqual([page.jobs[0].title, page.jobs[0].location, page.jobs[0].description, page.next.from], ['Head of Finance & Tax', 'Leeds, United Kingdom', 'Lead a team.', 1]);
  assert.deepEqual((await SEARCHES.michaelpage.read({ site: 'co.uk', country: 'GB', words: 'unknown' })).jobs, []);
});

test('nadia and randstad: title and city come from the list', async () => {
  site = () => '<div class="search-job-scroll-tmb"><h5>Sales Manager - ID 35896</h5><li><label><img src="/location.svg" alt="x" /></label> UAE / Dubai </li><a href="https://www.nadia-me.com/job/details/825">More</a></div>';
  assert.deepEqual((await SEARCHES.nadia.read({})).jobs.map(j => [j.title, j.location]), [['Sales Manager', 'Dubai, UAE']]);
  // "GCC" is a region, not a place: with it an Omani job would be shown in Riyadh.
  site = () => '<div class="search-job-scroll-tmb"><h5>Operations Executive ID - 35859</h5><li><label><img src="/location.svg" alt="x" /></label> GCC / Oman </li><a href="https://www.nadia-me.com/job/details/786">More</a></div>';
  assert.deepEqual((await SEARCHES.nadia.read({})).jobs.map(j => [j.title, j.location]), [['Operations Executive', 'Oman']]);
  site = () => '<urlset><url><loc>https://www.randstad.ca/jobs/machine-operator_north-york_479/</loc></url><url><loc>https://www.randstad.ca/jobs/</loc></url></urlset>';
  assert.deepEqual((await SEARCHES.randstad.read({ country: 'CA' })).jobs.map(j => [j.title, j.location, j.requisitionId]), [['machine operator', 'north york, Canada', '479']]);
});

test('agencies: an advert that was filled, or whose deadline passed, is closed', async () => {
  site = () => '<loc>https://www.charterhouseme.ae/job/head-of-hr-53773</loc><loc>https://www.charterhouseme.ae/job/accountant-53774</loc><loc>https://www.charterhouseme.ae/about</loc>';
  const [open, closed] = (await SEARCHES.agencies.read({ agency: 'Charterhouse' })).jobs;
  assert.deepEqual([open.title, closed.title], ['head of hr', 'accountant']);
  const advert = until => `<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Head of HR', description: LONG, validThrough: until, hiringOrganization: { name: 'Example Agency' }, jobLocation: { address: { addressLocality: 'Dubai', addressCountry: 'AE' } } })}</script>`;
  site = () => advert('2999-01-01');
  await fillDescription(open);
  assert.deepEqual([open.title, open.location, open.explicitlyClosed], ['Head of HR', 'Dubai, AE', undefined]);
  site = () => advert('2020-01-01');
  await fillDescription(closed);
  assert.equal(closed.explicitlyClosed, true);
  const empty = (site = () => '<loc>https://www.airswift.com/jobs/welder-1285293</loc>', await SEARCHES.agencies.read({ agency: 'Airswift' })).jobs[0];
  site = () => '<h1>Thank you, this job is filled</h1>';
  await fillDescription(empty);
  assert.equal(empty.explicitlyClosed, true);
});

test('an advert page with raw line breaks in its data, or its posting inside a list, is still read', async () => {
  site = () => `<script type="application/ld+json">{"@type":"WebPage","mainEntity":{"@type":"JobPosting","title":"Accountant","description":"First line\n${LONG}","jobLocation":{"address":{"addressLocality":"Doha","addressCountry":"QA"}}}}</script>`;
  const got = await readAdvertPage('https://jobs.example.net/1');
  assert.deepEqual([got.title, got.location, got.status], ['Accountant', 'Doha, QA', 'full']);
});

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

test('directory: the added systems bring employers for every country of the Gulf, Egypt and Jordan', () => {
  for (const country of ['SA', 'AE', 'QA', 'KW', 'BH', 'OM', 'EG', 'JO']) {
    const found = employersFor({ countries: [country], remote: false, fields: ['finance'] });
    assert.ok(found.filter(e => ['zoho', 'smartrecruiters', 'phenom', 'taleo', 'avature', 'eightfold'].includes(e.ats)).length >= 15, country);
  }
});

test('a board behind a found job is recognised for the added systems', () => {
  const key = url => { const b = boardFromUrl(url); return b && `${b.ats}:${b.slug}`; };
  assert.equal(key('https://example.zohorecruit.com/jobs/Careers/123/Accountant'), 'zoho:example.zohorecruit.com/Careers');
  assert.equal(key('https://example.taleo.net/careersection/ext/jobdetail.ftl?job=1'), 'taleo:example.taleo.net/ext');
  assert.equal(key('https://careers.example.com/en_US/careers/JobDetail/Accountant/1'), 'avature:careers.example.com/en_US/careers');
  assert.equal(key('https://jobs.smartrecruiters.com/Example/74-accountant'), 'smartrecruiters:Example');
  assert.equal(key('https://recruiterflow.com/blog/hiring'), null);
});

test('plan: the board with the most adverts of the country stands first', () => {
  const first = (country, n = 3) => buildPlan({ titles: ['Accountant'], countries: [country] }).browser.slice(0, n).map(s => s.id);
  assert.deepEqual(first('OM'), ['naukrigulf', 'indeed', 'linkedin']);
  assert.deepEqual(first('JO', 2), ['bayt', 'linkedin']);
  assert.equal(first('AU', 1)[0], 'seek');
  const { order, sources } = require('../../lib/discovery/data/job-sources.json');
  for (const [country, ids] of Object.entries(order)) if (country !== 'note') for (const id of ids) {
    const s = sources.find(x => x.id === id);
    assert.ok(s && s.mode !== 'api' && (s.countries.includes('*') || s.countries.includes(country)), `${country} ${id}`);
  }
});

test('plan: large employers without a public list are named, and none that the program reads', () => {
  const hand = buildPlan({ titles: ['Accountant'], countries: ['SA'] }).careerPagesByHand.map(e => e.company);
  assert.ok(hand.includes('Saudi Aramco'));
  assert.ok(!hand.includes('NEOM'), 'its list is read now');
  assert.ok(buildPlan({ titles: ['Nurse'], countries: ['EG'] }).careerPagesByHand.some(e => /Cleopatra/.test(e.company)));
});

test('web searches: single adverts on closed boards, in both languages, and never more than an assistant can run', () => {
  const one = buildPlan({ titles: ['Operations Manager'], countries: ['SA'], cities: ['Riyadh'] }).generalSearches;
  assert.ok(one.length <= 8);
  const closed = one.find(q => q.includes('site:linkedin.com/jobs/view') && q.includes('"Operations Manager"'));
  assert.match(closed, /OR "operations director"/);
  assert.match(closed, /Riyadh \(.*site:bayt\.com/);
  assert.ok(one.some(q => /الرياض \(site:/.test(q)));
  const many = buildPlan({ titles: ['Accountant', 'Auditor', 'Finance Manager'], countries: ['SA', 'AE', 'QA'], cities: ['Riyadh', 'Jeddah', 'Dubai', 'Doha'], workModes: ['remote', 'onsite'] }).generalSearches;
  assert.ok(many.length <= 24);
  assert.ok(many.some(q => /remote jobs/.test(q)));
  assert.ok(many.some(q => q.includes('Dubai (site:linkedin.com/jobs/view OR site:naukrigulf.com')), 'each city gets the boards of its own country');
});
