'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { BOARDS, boardLinks, searchLink, boardOf, pageScript, readBoardPage, readDate, parseHtml } = require('../../lib/discovery/board-pages');
const { BrowserSweeps, SUPPORTED_BOARDS } = require('../../lib/discovery/browser-sweeps');
const { buildPlan } = require('../../lib/discovery/search-plan');
const { importJobs } = require('../../lib/discovery/search');

// Invented employers and adverts, in the structure of the real pages of 2 January 2027.
const NOW = Date.parse('2027-01-02T10:00:00Z');
const read = input => readBoardPage({ now: NOW, ...input });
const BAYT = 'https://www.bayt.com/en/saudi-arabia/jobs/operations-manager-jobs-in-riyadh/';
const baytCard = (id, title, company, extra = '') => `<li data-js-job="" class="col" data-job-id="${id}"><div><h2><a data-js-aid="jobID" href="/en/saudi-arabia/jobs/some-title-${id}/?utm_source=x" target="_blank">${title}</a></h2>
  <div><a href="/en/company/example-${id}/">${company}</a></div></div><div class="jb-descr"><span> Summary: </span> Lead daily work of a large depot.</div>
  <dl><dt><a href="/en/saudi-arabia/jobs/operations-manager-jobs-in-riyadh/"><span>Riyadh</span></a>, <a href="/en/saudi-arabia/jobs/operations-manager-jobs/"><span>Saudi Arabia</span></a></dt>${extra}</dl>
  <div><span data-automation-jobactivedate="1797412852">16 days ago</span></div><div><a class="btn" href="/en/register-j/?jb_id=${id}">Easy Apply</a></div></li>`;
const baytPage = `<html><head><title>Operations Manager Jobs in Riyadh (Jan 2027) - Bayt.com</title><script>var a = "<li>";</script></head><body><h1>Operations Manager Jobs in Riyadh</h1><div>64 jobs found</div>
  <ul>${baytCard(5519301, 'Manager of <b>Operations</b>', 'Example Desert Transport CO.', '<dt>SAR 7,500 - SAR 11,250</dt>')}${baytCard(5519302, 'Duty Manager', 'Sample Holding')}</ul><div style="display:none">${baytCard(5519303, 'Hidden Job', 'Nobody')}</div></body></html>`;

test('links: the right boards for each country, with city codes, freshness and next pages', () => {
  const plan = buildPlan({ titles: ['Operations Manager'], countries: ['Saudi Arabia'], cities: ['Riyadh'] });
  const links = boardLinks(plan, { days: 7, pages: 2 });
  const of = id => links.find(b => b.board === id);
  assert.equal(of('bayt').links[0].url, 'https://www.bayt.com/en/saudi-arabia/jobs/operations-manager-jobs-in-riyadh/?filters%5Bjb_last_modification_date_interval%5D%5B%5D=2');
  assert.match(of('bayt').links[0].pages[0], /&page=2$/);
  assert.match(of('gulftalent').links[0].url, /\/jobs\/search\?search_keyword=Operations%20Manager&country=10111112000000&city=10111112000121$/);
  assert.match(of('gulftalent').more, /press the page number/);
  assert.equal(of('naukrigulf').links[0].pages[0], 'https://www.naukrigulf.com/operations-manager-jobs-in-riyadh-2?freshness=7');
  assert.match(of('tanqeeb').links[0].pages[0], /^https:\/\/saudi\.tanqeeb\.com\/jobs\/search\/page\/2\?.*state=6/);
  assert.match(of('linkedin').links[0].url, /location=Riyadh%2C%20Saudi%20Arabia&f_TPR=r604800$/);
  assert.match(of('indeed').links[0].url, /^https:\/\/sa\.indeed\.com\/jobs\?q=Operations%20Manager&l=Riyadh&fromage=7$/);
  assert.match(of('jadarat').note, /type it in the search box/);
  assert.equal(of('naukri'), undefined);
  assert.equal(of('linkedin').live, 'login');
  assert.equal(of('wuzzuf').live, 'check');
  // No freshness asked: no filter, because age never counts against an advert.
  assert.ok(boardLinks(plan).every(b => b.links.every(l => !/fromage|f_TPR|qdr|freshness|search_period|interval/.test(l.url))));
});

test('links: Arabic titles go only to the boards that answer them, with the Arabic city where the address needs it', () => {
  const links = boardLinks({ titles: ['Accountant', 'محاسب'], countries: ['Saudi Arabia'], cities: ['Jeddah'] });
  const urls = id => decodeURIComponent(links.find(b => b.board === id).links.map(l => l.url).join(' '));
  assert.match(urls('bayt'), /\/ar\/saudi-arabia\/jobs\/محاسب-jobs-in-jeddah\//);
  assert.match(urls('sabbar'), /\/ar\/jobs\/c-جدة-r-محاسب/);
  assert.match(urls('tanqeeb'), /\/ar\/jobs\/search\?keywords=محاسب/);
  assert.match(urls('google'), /وظائف محاسب/);
  assert.doesNotMatch(urls('naukrigulf') + urls('akhtaboot') + urls('gulftalent'), /محاسب/);
});

test('links: other regions', () => {
  const ids = plan => boardLinks(plan).map(b => b.board);
  assert.deepEqual(ids({ titles: ['Buchhalter'], countries: ['DE'], cities: ['Berlin'] }), ['google', 'stepstone', 'linkedin', 'indeed', 'glassdoor']);
  assert.ok(ids({ titles: ['Operations Manager'], countries: ['India'], cities: ['Mumbai'] }).includes('naukri'));
  assert.ok(ids({ titles: ['Accountant'], countries: ['Egypt'], cities: ['Cairo'] }).includes('forasna'));
  assert.ok(ids({ titles: ['Accountant'], countries: ['Canada'], cities: [] }).includes('ziprecruiter'));
  assert.equal(searchLink('indeed', { title: 'Nurse', city: 'Leeds', country: 'GB' }), 'https://uk.indeed.com/jobs?q=Nurse&l=Leeds');
  assert.equal(searchLink('naukrigulf', { title: 'Nurse', country: 'DE' }), '');
  // A city alone is enough: its country follows.
  assert.ok(ids({ titles: ['Nurse'], cities: ['Dubai'], countries: [] }).includes('gulftalent'));
  assert.equal(boardOf('https://arabic.naukrigulf.com/x'), 'naukrigulf');
  assert.equal(boardOf('https://notbayt.com/x'), '');
});

test('sweeps: links for any country, and boards that open without an account do not ask for a login', () => {
  assert.equal(BrowserSweeps.buildSearchUrl('tanqeeb', 'Accountant', 'Cairo, Egypt'), 'https://egypt.tanqeeb.com/jobs/search?keywords=Accountant&state=1');
  assert.equal(BrowserSweeps.buildSearchUrl('naukrigulf', 'Accountant', 'Berlin, Germany'), null);
  assert.equal(BrowserSweeps.buildSearchUrl('nowhere', 'Accountant'), null);
  assert.equal(BrowserSweeps.evaluateSessionHealth('bayt', { html: '<form id="loginForm">' }).needsLogin, false);
  assert.equal(BrowserSweeps.evaluateSessionHealth('linkedin', { html: '<input id="session_key">' }).needsLogin, true);
  assert.ok(!('taqat' in SUPPORTED_BOARDS), 'its address is only a sign-in page now');
});

test('a result list from HTML: clean links, ids, exact days, pay, and nothing hidden', () => {
  const page = read({ url: BAYT, html: baytPage });
  assert.equal(page.kind, 'list');
  assert.equal(page.searched, true);
  assert.equal(page.total, 64);
  assert.equal(page.rows.length, 2);
  assert.deepEqual({ ...page.rows[0], description: undefined }, {
    title: 'Manager of Operations', company: 'Example Desert Transport CO.', location: 'Riyadh, Saudi Arabia', country: 'SA', url: 'https://www.bayt.com/en/saudi-arabia/jobs/some-title-5519301',
    source: 'bayt', postedAt: '2026-12-16', description: undefined, descriptionStatus: 'partial', requisitionId: '5519301', salary: 'SAR 7,500 - SAR 11,250'
  });
  assert.match(page.rows[0].description, /Lead daily work/);
  assert.doesNotMatch(page.rows[0].description, /Easy Apply/);
});

/** Runs the script text in a page made of saved HTML, as a browser would. */
const runScript = (id, html, url) => JSON.parse(JSON.stringify(vm.runInNewContext(pageScript(id), { document: Object.assign(parseHtml(html), { title: 'Jobs' }), location: { href: url, hostname: new URL(url).hostname } })));

test('the page script only looks: no request, click or change, and it is valid for every board', () => {
  for (const id of [...Object.keys(BOARDS), '']) {
    const text = pageScript(id);
    new vm.Script(text);
    assert.doesNotMatch(text, /fetch|XMLHttp|sendBeacon|\.click|\.submit|dispatchEvent|localStorage|cookie|innerHTML|setAttribute|scroll|navigator|import\(/);
    assert.ok(text.length < 6000, `${id} ${text.length}`);
  }
  const answer = runScript('bayt', baytPage, BAYT);
  assert.deepEqual(read({ json: answer }).rows, read({ url: BAYT, html: baytPage }).rows);
  assert.ok(JSON.stringify(answer).length < 1200, 'a card costs a few hundred characters');
});

test('the answer of the page script gives the same rows', () => {
  const json = {
    url: BAYT, title: 'Operations Manager Jobs in Riyadh', h1: '', self: '', head: ['64 jobs found'], ld: [],
    cards: [['5519301', '/en/saudi-arabia/jobs/some-title-5519301/', '1797412852', 'Manager of Operations', 'Manager of Operations', 'Example Desert Transport CO.', 'Summary: Lead daily work.', 'Riyadh, Saudi Arabia', '16 days ago', 'Easy Apply']]
  };
  for (const given of [json, JSON.stringify(json), JSON.stringify(JSON.stringify(json))]) {
    const page = read({ json: given });
    assert.equal(page.board, 'bayt');
    assert.equal(page.total, 64);
    assert.equal(page.rows[0].url, 'https://www.bayt.com/en/saudi-arabia/jobs/some-title-5519301');
    assert.equal(page.rows[0].postedAt, '2026-12-16');
  }
});

test('GulfTalent: both forms of advert address, and a page that lists everything is not a search', () => {
  const row = (href, title, company, day) => `<tr data-cy="job-result-row"><td><div><a data-cy="job-link" href="${href}"><span><div style="display: inline;"><strong>${title}</strong></div></span></a></div><a href="/companies/x-careers">${company}</a></td><td><a href="/saudi-arabia/jobs/city/riyadh"><span>Riyadh</span></a></td><td>${day}</td><td><a href="/companies/x-careers"></a></td></tr>`;
  const html = `<h1>Search Results</h1><p>27 Jobs found: Showing 1 - 25</p><table>${row('/saudi-arabia/jobs/operations-manager-saudi-national_638920', 'Operations Manager - Saudi National', 'Black Pearl Example', '23 Sep')}${row('/saudi-arabia/jobs/duty-manager-669010', 'Duty Manager', 'Sample Group', '1 Jan')}</table>`;
  const page = read({ url: 'https://www.gulftalent.com/jobs/search?category=&search_keyword=manager', html });
  assert.deepEqual(page.rows.map(r => [r.requisitionId, r.company, r.location, r.postedAt]), [['638920', 'Black Pearl Example', 'Riyadh', '2026-09-23'], ['669010', 'Sample Group', 'Riyadh', '2027-01-01']]);
  assert.equal(page.total, 27);
  const all = read({ url: 'https://www.gulftalent.com/saudi-arabia/jobs?pos_title=manager', html });
  assert.equal(all.searched, false);
  assert.match(all.note, /every job/);
});

test('Naukrigulf: Arabic cards, and the day inside the advert number when the card says only "30+ days"', () => {
  const card = (jid, title, when) => `<div class="srp-tuple"><a class="info-position" href="https://arabic.naukrigulf.com/some-manager-jobs-in-riyadh-in-example-3-to-5-years-n-cd-1-jid-${jid}"><p>${title}</p></a><a href="/example-careers-cid-1">شركة المثال</a><ul><li><span></span><span>3 - 5 سنوات</span></li><li><span>الرياض، المملكة العربية السعودية</span></li></ul><p>الإشراف على الفريق.</p><span><span>التقديم السهل</span><span><span>${when}</span></span></span></div>`;
  const page = read({ url: 'https://arabic.naukrigulf.com/operations-manager-jobs-in-riyadh', html: `<h1>عرض 29 وظائف في الرياض</h1><div>${card('210926500274', 'مدير عمليات', 'قبل أكثر من 30 يومًا')}${card('311226000087', 'مدير الإدارة', '31 ديسبمر 26')}</div>` });
  assert.deepEqual(page.rows.map(r => [r.title, r.company, r.country, r.postedAt]), [['Some Manager', 'شركة المثال', 'SA', '2026-09-21'], ['Some Manager', 'شركة المثال', 'SA', '2026-12-31']], 'the title of the address, not its translation');
  assert.match(page.rows[0].description, /^مدير عمليات/);
  assert.equal(page.total, 29);
});

test('Google: rows from cards without links, the board behind each, and the side panel with the full text', () => {
  const card = (id, title, company, via) => `<div><div><div role="button" aria-haspopup="dialog"><div>${title}</div><div>${company}</div><div> Riyadh • via ${via} </div><div>8 days ago</div></div><div><div style="display:none"><div data-share-url="https://www.google.com/search?ibp=htl;jobs&amp;q=x&amp;htidocid=${id}%3D%3D&amp;shem=abc"></div></div></div></div></div>`;
  const url = 'https://www.google.com/search?q=operations+manager+jobs+riyadh&udm=8&sei=abc';
  const html = `<body>${card('AAA', 'Retail Operations Manager', 'Example Stores', 'LinkedIn')}${card('BBB', 'Operations Lead', 'Sample Foods', 'Indeed')}</body>`;
  const page = read({ url, html });
  assert.equal(page.rows.length, 2);
  assert.equal(page.rows[0].company, 'Example Stores');
  assert.equal(page.rows[0].location, 'Riyadh');
  assert.equal(page.rows[0].postedAt, '2026-12-25');
  assert.match(page.rows[0].description, /advert on LinkedIn/);
  assert.match(page.rows[0].url, /htidocid=AAA%3D%3D/);
  assert.doesNotMatch(page.rows[0].url, /shem|sei/);

  const panel = `Example Stores\nRetail Operations Manager\nExample Stores · Riyadh · via LinkedIn\n8 days ago\nFull-time\nApply on LinkedIn\nApply directly on Example Careers\nJob description\n${'You lead twelve stores and their managers. '.repeat(12)}\nReport this listing`;
  const open = read({ url, text: panel });
  assert.equal(open.kind, 'advert');
  assert.deepEqual([open.rows[0].title, open.rows[0].company, open.rows[0].location, open.rows[0].descriptionStatus], ['Retail Operations Manager', 'Example Stores', 'Riyadh', 'full']);
  assert.match(open.rows[0].description, /Apply on: LinkedIn, Example Careers/);
  assert.equal(open.rows[0].url, '', 'the address of the search would make every advert the same job');
});

test('Tanqeeb, Akhtaboot and Jadarat as plain text: fields stay with their own card', () => {
  const tanqeeb = read({ url: 'https://saudi.tanqeeb.com/jobs/search?keywords=x', text: '1030 Jobs Found\nFull Time\nsabbar\nOperations Director\nRemote - Saudi - Riyadh\n·\n2 hours ago\nInformation Technology\nExample Platform\nSaudi - Riyadh\nFull Time\nsabbar\nOperations Manager\nOn-site - Saudi - Jeddah\n·\nTuesday\nAdministration\nSample Hour\nSaudi - Jeddah' });
  assert.deepEqual(tanqeeb.rows.map(r => [r.title, r.company, r.location, r.workMode, r.postedAt]), [['Operations Director', 'Example Platform', 'Riyadh, Saudi Arabia', 'remote', '2027-01-02'], ['Operations Manager', 'Sample Hour', 'Jeddah, Saudi Arabia', 'onsite', '2026-12-29']]);
  assert.match(tanqeeb.note, /No links/);

  const akhtaboot = read({ url: 'https://www.akhtaboot.com/en/jobs/search?x=1', text: 'Ref. Number: 1\nDate Posted: 04-11-2026\nCost Controller\n\nEXAMPLE GROUP - Riyadh, Saudi Arabia\nCareer Level: Senior\nRef. Number: 2\nDate Posted: 20-12-2026\nPlanner (SAUDI NATIONAL)\n\nEXAMPLE - NORTH - Jeddah, Saudi Arabia\nThis is for Saudi Nationals Only' });
  assert.deepEqual(akhtaboot.rows.map(r => [r.company, r.postedAt]), [['EXAMPLE GROUP', '2026-11-04'], ['EXAMPLE - NORTH', '2026-12-20']]);
  assert.match(akhtaboot.rows[1].description, /Saudi Nationals Only/);

  const jadarat = read({ url: 'https://jadarat.sa/ExploreJobs?JobTab=1', text: 'عدد الوظائف :6887\nمساعد إداري\n\nشركة المثال المحدودة\n\nمتابعة تنفيذ القرارات\n\nالوظائف المتاحة: 1\nتاريخ النشر: 23/07/1448\nالدمام\nالقطاع الخاص\nدوام كامل' });
  const many = '<body><p>عدد الوظائف :6887</p>' + Array.from({ length: 9 }, (_, i) => `<div>وظيفة رقم ${i}</div><div>شركة ${i} المثال</div><div>${'وصف طويل للعمل '.repeat(15)}</div><div>الوظائف المتاحة: 1</div><div>تاريخ النشر: 22/07/1448</div><div>جدة</div>`).join('') + '</body>';
  assert.equal(read({ json: runScript('jadarat', many, 'https://jadarat.sa/ExploreJobs?JobTab=1') }).rows.length, 9);
  assert.deepEqual([jadarat.total, jadarat.rows[0].title, jadarat.rows[0].company, jadarat.rows[0].location, jadarat.rows[0].postedAt], [6887, 'مساعد إداري', 'شركة المثال المحدودة', 'الدمام', '2027-01-01']);
});

test('LinkedIn and Indeed cards keep one short address per advert', () => {
  const li = (id, t, c) => `<li><div data-job-id="${id}"><a href="/jobs/view/${id}/?eBP=abc&amp;refId=x&amp;trackingId=y"><span aria-hidden="true"><strong>${t}</strong></span><span>${t} with verification</span></a><div><span>${c}</span></div><div><span>Riyadh, Saudi Arabia (On-site)</span></div><div>Promoted</div><div>2 weeks ago</div></div></li>`;
  const linkedin = read({ url: 'https://www.linkedin.com/jobs/search/?keywords=x', html: `<small>814 results</small><ul>${li(4100000001, 'Operations Manager', 'Example Logistics')}${li(4100000002, 'Duty Manager', 'Sample Air')}</ul>` });
  assert.equal(linkedin.total, 814);
  assert.deepEqual({ ...linkedin.rows[0] }, { title: 'Operations Manager', company: 'Example Logistics', location: 'Riyadh, Saudi Arabia', country: 'SA', url: 'https://www.linkedin.com/jobs/view/4100000001', source: 'linkedin', postedAt: '2026-12-19', workMode: 'onsite', requisitionId: '4100000001' });

  const jk = (id, t, c) => `<td><div class="job_seen_beacon"><h2><a data-jk="${id}" href="/rc/clk?jk=${id}&amp;bb=longtracking"><span>${t}</span></a></h2><div><span data-testid="company-name">${c}</span><div data-testid="text-location">Riyadh</div></div></div></td>`;
  const indeed = read({ url: 'https://sa.indeed.com/jobs?q=x&l=Riyadh', html: `<table><tr>${jk('0a1b2c3d4e5f6071', 'Operations Manager', 'Example Foods')}${jk('1a1b2c3d4e5f6071', 'Site Manager', 'Sample Build')}</tr></table>` });
  assert.deepEqual(indeed.rows.map(r => [r.url, r.company, r.location]), [['https://sa.indeed.com/viewjob?jk=0a1b2c3d4e5f6071', 'Example Foods', 'Riyadh'], ['https://sa.indeed.com/viewjob?jk=1a1b2c3d4e5f6071', 'Sample Build', 'Riyadh']]);
});

test('LinkedIn without an account: its public list, and no text longer than a browser tool passes on', () => {
  const card = (id, t, c) => `<li><div class="base-card" data-entity-urn="urn:li:jobPosting:${id}"><a href="https://sa.linkedin.com/jobs/view/some-title-at-%D8%A7%D9%84-${id}?position=1&amp;refId=x"><span class="sr-only"> ${t} </span></a><div><h3> ${t} </h3><h4><a href="https://sa.linkedin.com/company/x"> ${c} </a></h4><div><span> Riyadh, Riyadh, Saudi Arabia </span><div>Actively Hiring</div><time datetime="2026-12-24">1 week ago</time></div></div></div></li>`;
  const url = 'https://www.linkedin.com/jobs/operations-director-jobs-riyadh?position=1&pageNum=0';
  const html = `<button>Sign in</button><div>Already on LinkedIn? Sign in</div><h1>772 Operations Director Jobs in Riyadh</h1><ul>${card(4100000011, 'Operations Director', 'Example | مثال')}${card(4100000012, 'Duty Manager', 'Sample Air')}</ul>`;
  const page = read({ json: runScript('linkedin', html, url) });
  assert.deepEqual([page.kind, page.total, page.rows.length], ['list', 772, 2]);
  assert.deepEqual({ ...page.rows[0] }, { title: 'Operations Director', company: 'Example | مثال', location: 'Riyadh, Riyadh, Saudi Arabia', country: 'SA', url: 'https://www.linkedin.com/jobs/view/4100000011', source: 'linkedin', postedAt: '2026-12-26', requisitionId: '4100000011' });
  const link = boardLinks({ titles: ['Operations Director'], countries: ['SA'], cities: ['Riyadh'] }, { boards: ['linkedin'] })[0].links[0];
  assert.equal(link.withoutAccount, 'https://www.linkedin.com/jobs/operations-manager-jobs-riyadh');

  const advert = runScript('linkedin', `<h1>Operations Director</h1><h4>Example</h4><div>Riyadh, Saudi Arabia</div><p>${'Lead the daily work of six depots. '.repeat(90)}</p>`, 'https://www.linkedin.com/jobs/view/4100000011/');
  const longest = v => (typeof v === 'string' ? v.length : Math.max(0, ...Object.values(v || {}).map(longest)));
  assert.ok(longest(advert) <= 950, String(longest(advert)));
  const full = read({ json: advert });
  assert.equal(full.kind, 'advert');
  assert.equal(full.rows[0].description.match(/six depots/g).length, 90);
});

test('LinkedIn signed in, the list whose cards have no link', () => {
  const card = (id, t, c, place, state = '') => `<div><div role="button" componentkey="job-card-component-ref-${id}"><div componentkey="job-card-component-ref-${id}"><p><span>${state}${t} (Verified job)</span><span aria-hidden="true">${t} </span></p><p>${c}</p><p>${place}</p><p>Viewed</p><p><span>Posted 2 weeks ago</span><span aria-hidden="true">2 weeks ago</span></p></div></div><button aria-label="Dismiss ${t} job"></button></div>`;
  const html = `<p>51 results</p><div>${card(4100000021, 'Director - Client Success', 'Example Pay', 'Riyadh Region (On-site)', 'Selected, ')}${card(4100000022, 'General Manager – Pre-Opening | Earth', 'Sample Hotels', 'Riyadh (Hybrid)')}${card(4100000023, 'Services Director', 'Sample Rail', 'Riyadh')}</div><div><a href="/jobs/view/4100000021/?x=1">Director - Client Success</a></div>`;
  const page = read({ json: runScript('linkedin', html, 'https://www.linkedin.com/jobs/search-results/?currentJobId=4100000021&keywords=Director') });
  assert.equal(page.total, 51);
  assert.deepEqual(page.rows.map(r => [r.title, r.company, r.location, r.workMode, r.postedAt, r.url.split('/').pop()]), [
    ['Director - Client Success', 'Example Pay', 'Riyadh Region', 'onsite', '2026-12-19', '4100000021'],
    ['General Manager – Pre-Opening | Earth', 'Sample Hotels', 'Riyadh', 'hybrid', '2026-12-19', '4100000022'],
    ['Services Director', 'Sample Rail', 'Riyadh', undefined, '2026-12-19', '4100000023']
  ]);
  assert.ok(page.rows.every(r => !/ago|Viewed/.test(r.description || '')));
  // A browser tool that hides addresses with a search in them.
  const answer = runScript('linkedin', html, 'https://www.linkedin.com/jobs/search-results/?currentJobId=4100000021&keywords=Director');
  const hidden = read({ json: { ...answer, url: '[BLOCKED]' } });
  assert.deepEqual([hidden.board, hidden.rows[2].url], ['linkedin', 'https://www.linkedin.com/jobs/view/4100000023']);
  const bayt = runScript('bayt', baytPage, BAYT);
  assert.equal(read({ json: { ...bayt, url: '' } }).rows[0].url, 'https://www.bayt.com/en/saudi-arabia/jobs/some-title-5519301');
  assert.doesNotMatch(bayt.cards.join(), /utm_source/);
});

test('accessibility trees of three browser tools', () => {
  const trees = [
    'heading "Operations Manager Jobs in Riyadh" [ref_1]\ngeneric "64 jobs found" [ref_2]\nlist [ref_3]\n listitem [ref_4]\n  heading "Depot Manager" [ref_5]\n   link "Depot Manager" [ref_6] href="/en/saudi-arabia/jobs/depot-manager-5519301/"\n  link "Example Transport" [ref_7] href="/en/company/example-1/"\n  generic "Riyadh, Saudi Arabia" [ref_8]\n  generic "2 days ago" [ref_9]\n listitem [ref_10]\n  link "Duty Manager" [ref_11] href="/en/saudi-arabia/jobs/duty-manager-5519302/"\n  link "Sample Holding" [ref_12] href="/en/company/sample-2/"\n  generic "Jeddah, Saudi Arabia" [ref_13]\n  generic "Yesterday" [ref_14]',
    '- generic [ref=e1]:\n  - text: 64 jobs found\n  - list [ref=e2]:\n    - listitem [ref=e3]:\n      - heading "Depot Manager" [level=2] [ref=e4]:\n        - link "Depot Manager" [ref=e5] [cursor=pointer]:\n          - /url: /en/saudi-arabia/jobs/depot-manager-5519301/\n      - link "Example Transport" [ref=e6]:\n        - /url: /en/company/example-1/\n      - generic [ref=e7]: Riyadh, Saudi Arabia\n      - generic [ref=e8]: 2 days ago\n    - listitem [ref=e9]:\n      - link "Duty Manager" [ref=e10]:\n        - /url: /en/saudi-arabia/jobs/duty-manager-5519302/\n      - link "Sample Holding" [ref=e11]:\n        - /url: /en/company/sample-2/\n      - generic [ref=e12]: Jeddah, Saudi Arabia\n      - generic [ref=e13]: Yesterday',
    'uid=1_0 RootWebArea "Jobs"\n  uid=1_1 StaticText "64 jobs found"\n  uid=1_2 listitem\n    uid=1_3 link "Depot Manager" url="https://www.bayt.com/en/saudi-arabia/jobs/depot-manager-5519301/"\n      uid=1_4 StaticText "Depot Manager"\n    uid=1_5 StaticText "Example Transport"\n    uid=1_6 StaticText "Riyadh, Saudi Arabia"\n    uid=1_7 StaticText "2 days ago"\n  uid=1_8 listitem\n    uid=1_9 link "Duty Manager" url="https://www.bayt.com/en/saudi-arabia/jobs/duty-manager-5519302/"\n      uid=1_10 StaticText "Duty Manager"\n    uid=1_11 StaticText "Sample Holding"\n    uid=1_12 StaticText "Jeddah, Saudi Arabia"\n    uid=1_13 StaticText "Yesterday"'
  ];
  for (const snapshot of trees) {
    const page = read({ url: BAYT, snapshot });
    assert.deepEqual(page.rows.map(r => [r.title, r.company, r.location, r.postedAt, r.requisitionId]), [['Depot Manager', 'Example Transport', 'Riyadh, Saudi Arabia', '2026-12-31', '5519301'], ['Duty Manager', 'Sample Holding', 'Jeddah, Saudi Arabia', '2027-01-01', '5519302']]);
    assert.equal(page.total, 64);
  }
});

test('one advert: structured text and the page together, with the nationality that only the page states', () => {
  const text = 'We run a depot. '.repeat(40);
  const ld = { '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Depot Manager', description: `<p>${text}</p><ul><li>Lead 40 people</li></ul>`, datePosted: '2026-12-31', validThrough: 'Wed, 03 Mar 2027 00:00:00 GMT', hiringOrganization: { '@type': 'Organization', name: 'Example Transport' }, jobLocation: { '@type': 'Place', address: { addressLocality: 'Riyadh', addressRegion: 'Riyadh', addressCountry: 'SA' } } };
  const url = 'https://www.bayt.com/en/saudi-arabia/jobs/depot-manager-5519301/?from=list';
  const html = `<head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><h1>Depot Manager</h1><div>Example Transport</div><div>Riyadh, Saudi Arabia</div><div>Nationality</div><div>Saudi Arabia</div><div>Gender</div><div>Any</div><div>Similar Jobs</div>${baytCard(5519399, 'Another Job', 'Else')}</body>`;
  const page = read({ url, html });
  assert.equal(page.kind, 'advert');
  assert.equal(page.searched, false, 'one advert is not a searched board');
  const [row] = page.rows;
  assert.equal(row.url, 'https://www.bayt.com/en/saudi-arabia/jobs/depot-manager-5519301');
  assert.deepEqual([row.company, row.location, row.postedAt, row.deadlineAt, row.descriptionStatus], ['Example Transport', 'Riyadh, SA', '2026-12-31', '2027-03-03', 'full']);
  assert.match(row.description, /^Nationality: Saudi Arabia\n/);
  assert.match(row.description, /- Lead 40 people/);
  assert.doesNotMatch(row.description, /Gender|Another Job/);

  // Plain text: the title is a line the tab title repeats, never a cookie banner.
  const plain = `We value your privacy\nAccept cookies\nDepot Manager\nBlack Pearl Example\nRiyadh, Saudi Arabia\nPosted 3 days ago\nNationality\nSaudi Arabia\n${text}`;
  const byText = read({ url: 'https://www.gulftalent.com/saudi-arabia/jobs/depot-manager-669010', title: 'Depot Manager | Jobs in Riyadh', text: plain }).rows[0];
  assert.deepEqual([byText.title, byText.company, byText.location, byText.postedAt], ['Depot Manager', 'Black Pearl Example', 'Riyadh, Saudi Arabia', '2026-12-30']);
  const arabic = read({ url: 'https://arabic.naukrigulf.com/depot-manager-jobs-in-riyadh-n-cd-1-jid-311226000087', title: 'وظائف مدير المستودع في شركة المثال', text: 'وظائف\nخدمات\nمدير المستودع\nشركة المثال\nنشرت في 31 ديسبمر 26\nالرياض - السعودية\nالجنسية\nصيني' }).rows[0];
  assert.deepEqual([arabic.title, arabic.company, arabic.country, arabic.postedAt], ['مدير المستودع', 'شركة المثال', 'SA', '2026-12-31']);
  assert.equal(read({ url, text: 'We value your privacy\nAccept cookies\nMenu' }).kind, 'unread');
});

test('checks, sign-in walls, empty and unloaded pages are told apart and never count as searched', () => {
  const kind = input => { const p = read(input); assert.equal(p.rows.length, 0); return [p.kind, p.searched]; };
  assert.deepEqual(kind({ url: 'https://wuzzuf.net/search/jobs/?q=x', title: 'Just a moment...', text: 'wuzzuf.net\nPerforming security verification\nThis website uses a security service' }), ['check', false]);
  assert.deepEqual(kind({ url: 'https://sa.indeed.com/jobs?q=x', html: '<title>Just a moment...</title><body>Additional Verification Required</body>' }), ['check', false]);
  assert.deepEqual(kind({ url: 'https://www.google.com/sorry/index?continue=x', text: 'Our systems have detected unusual traffic' }), ['check', false]);
  assert.deepEqual(kind({ url: 'https://www.linkedin.com/authwall?trk=bf', html: '<title>Sign Up | LinkedIn</title><body>Join LinkedIn<br>Already on LinkedIn? Sign in</body>' }), ['login', false]);
  assert.deepEqual(kind({ url: BAYT, html: '<h1>Jobs</h1><p>No jobs found</p>' }), ['empty', true]);
  assert.deepEqual(kind({ url: BAYT, html: '<h1>Jobs</h1><div class="spinner"></div>' }), ['unread', false]);
  // Words about something else, or a count that says otherwise, are no proof of an empty list.
  assert.deepEqual(kind({ url: BAYT, html: '<h1>وظائف</h1><p>لم يتم العثور على إشعارات جديدة</p>' }), ['unread', false]);
  assert.deepEqual(kind({ url: BAYT, html: '<h1>64 jobs found</h1><p>No results found</p>' }), ['unread', false]);
  // A menu is not a list of jobs: plain text of a board without a marked card is refused, not guessed at.
  assert.deepEqual(kind({ url: 'https://www.stepstone.de/jobs/x', text: 'Keine Disziplin\n26\nAdministration\n30\nIT\nStandorte\nBerlin\nStuttgart\nHannover' }), ['unread', false]);
  assert.deepEqual(kind({}), ['unread', false]);
});

test('an unknown site: structured data first, then cards, never its menu', () => {
  const menu = '<nav>' + ['engineering', 'finance', 'human-resources', 'customer-service', 'real-estate'].map(x => `<a href="/jobs-in-${x}">Jobs in ${x}</a>`).join('') + '</nav>';
  const card = (id, t, c, p) => `<div class="c"><a href="/vacancy/${id}"><h3>${t}</h3></a><p>${c}</p><p>${p}</p><p>3 days ago</p></div>`;
  const html = `${menu}<section>${card(10001, 'Site Engineer', 'Example Build', 'Nairobi, Kenya')}${card(10002, 'Nurse', 'Sample Clinic', 'Mombasa, Kenya')}${card(10003, 'Driver', 'Example Cargo', 'Kisumu, Kenya')}</section>`;
  const page = read({ url: 'https://jobs.example.org/list', html });
  assert.equal(page.board, 'web');
  assert.deepEqual(page.rows.map(r => [r.title, r.company, r.country, r.url]), [['Site Engineer', 'Example Build', 'KE', 'https://jobs.example.org/vacancy/10001'], ['Nurse', 'Sample Clinic', 'KE', 'https://jobs.example.org/vacancy/10002'], ['Driver', 'Example Cargo', 'KE', 'https://jobs.example.org/vacancy/10003']]);
  assert.match(page.note, /compare the first rows/);
  assert.equal(read({ url: 'https://jobs.example.org/', html: menu }).kind, 'unread');

  const posting = (t, n) => ({ '@type': 'JobPosting', title: t, url: `https://jobs.example.org/j/${n}?utm_source=a`, hiringOrganization: { name: 'Example Build' }, jobLocation: { address: { addressLocality: 'Nairobi', addressCountry: 'KE' } }, datePosted: '2026-12-30' });
  const ld = read({ url: 'https://jobs.example.org/list', json: { '@graph': [posting('Foreman', 1), posting('Surveyor', 2)] } });
  assert.deepEqual(ld.rows.map(r => [r.title, r.url, r.postedAt]), [['Foreman', 'https://jobs.example.org/j/1', '2026-12-30'], ['Surveyor', 'https://jobs.example.org/j/2', '2026-12-30']]);

  const state = read({ url: 'https://jobs.example.org/list', json: { props: { results: [{ jobTitle: 'Planner', company: { name: 'Sample Rail' }, location: { city: 'Nairobi', country: 'Kenya' }, url: '/j/3', postedAt: 1798675200000 }], menu: [{ title: 'Home' }] } } });
  assert.deepEqual(state.rows, [{ title: 'Planner', company: 'Sample Rail', location: 'Nairobi, Kenya', country: 'KE', url: 'https://jobs.example.org/j/3', source: 'web', postedAt: '2026-12-31' }]);
});

test('dates as boards write them', () => {
  const cases = {
    '4 days ago': '2026-12-29', 'Posted 2 weeks ago': '2026-12-19', Yesterday: '2027-01-01', 'an hour ago': '2027-01-02', '5d': '2026-12-28', 'vor 3 Tagen': '2026-12-30',
    'قبل يومين': '2026-12-31', 'منذ ١٠ ساعة': '2027-01-02', 'قبل 6 أيام': '2026-12-27', 'منذ أسبوع': '2026-12-26', 'الأمس': '2027-01-01', 'الثلاثاء': '2026-12-29', '31 ديسبمر 26': '2026-12-31',
    '23 Sep': '2026-09-23', '1 Jan': '2027-01-01', 'Dec 5, 2026': '2026-12-05', 'Date Posted: 04-11-2026': '2026-11-04', '2026-12-03': '2026-12-03', 'تاريخ النشر: 01/01/1448': '2026-06-16',
    '30+ days ago': '', 'قبل أكثر من 30 يومًا': ''
  };
  for (const [line, day] of Object.entries(cases)) assert.equal(readDate(line, NOW), day, line);
  for (const line of ['Operations Manager', 'May Flowers Co', 'Riyadh', '3 - 5 years', '64 jobs found', '', '99/99/2026']) assert.equal(readDate(line, NOW), null, line);
});

test('broken and hostile markup stays fast and never throws', () => {
  const started = Date.now();
  for (const html of ['<a "'.repeat(50000), '<div>'.repeat(50000) + 'x', '<li><a href="/en/x/jobs/a-12345/">'.repeat(3000), '</b>'.repeat(50000), '<!--'.repeat(30000), '<script>'.repeat(20000), `<p ${'a="1" '.repeat(50000)}>x`]) read({ url: BAYT, html });
  read({ url: BAYT, text: `${'1 - '.repeat(30000)}\n${'a '.repeat(50000)}` });
  read({ url: BAYT, snapshot: 'link "'.repeat(20000) });
  assert.ok(Date.now() - started < 15000, `${Date.now() - started} ms`);
});

test('the rows go straight into the saved jobs, and a full advert completes the card from the list', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-boards-'));
  const plan = buildPlan({ titles: ['Operations Manager'], countries: ['Saudi Arabia'], cities: ['Riyadh'] });
  const list = read({ url: BAYT, html: baytPage.replace('Manager of <b>Operations</b>', 'Operations Manager') });
  const first = await importJobs(ws, list.rows, plan, [list.board]);
  assert.equal(first.rejected.length, 0);
  assert.ok(first.added.some(j => j.title === 'Operations Manager' && j.fit === 'yes'));
  const advert = read({ url: 'https://www.bayt.com/en/saudi-arabia/jobs/some-title-5519301/', html: `<h1>Operations Manager</h1><div>Example Desert Transport CO.</div><div>Riyadh, Saudi Arabia</div><p>${'Lead the depot and its people. '.repeat(20)}</p>` });
  const second = await importJobs(ws, advert.rows, plan, []);
  assert.equal(second.added.length, 0);
  assert.equal(second.updated.length, 1);
  fs.rmSync(ws, { recursive: true, force: true });
});
