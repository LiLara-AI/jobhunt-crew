'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stripTagsLinear } = require('../../lib/discovery/ats/public-feeds');
const { readLines } = require('../../lib/discovery/job-judge');
const { bestFirst } = require('../../lib/discovery/best-first');
const { writeJobPage } = require('../../lib/discovery/job-page');
const { widenTitles, matchTitle } = require('../../lib/discovery/titles');
const { recordApplied } = require('../../lib/crew/applied');

const USER = {
  candidate: { name: 'Sami Example' },
  employers: [{ id: 'e1', name: 'Blue Rides', title: 'Head of Operations', startDate: '2014-01', isCurrent: true }],
  claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Led customer operations, suppliers and service levels for a team of 60.' }],
  skills: ['Excel'],
  preferences: { titles: ['Operations Director', 'Head of Operations'], countries: ['Saudi Arabia'], cities: ['Riyadh'], workModes: ['onsite'], languages: [{ name: 'Arabic', level: 'native' }, { name: 'English', level: 'fluent' }], workRights: [{ country: 'SA', status: 'resident, non-Saudi national' }] }
};
const body = extra => `Lead operations, suppliers and service levels.\nRequirements\n- 10 years of experience in operations\n${extra}\n${'We run a growing service company with friendly teams in many places. '.repeat(8)}`;
const job = (id, over = {}) => ({ id, title: 'Operations Director', company: `Company ${id}`, location: 'Riyadh, Saudi Arabia', country: 'SA', url: `https://example.com/${id}`, fit: 'yes', fitNote: '', descriptionStatus: 'full', description: body(`- Point ${id}`), ...over });
const tmp = () => { const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-best-')); fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(USER)); return ws; };

test('an advert keeps its lines, so a requirement is read as one', () => {
  const text = stripTagsLinear('<h3>Requirements</h3>\n<ul>\n <li><p>Must be a Saudi\n national</p></li><li>Arabic</li><li></li></ul><p>We <b>offer</b> a car<br>and more</p>');
  assert.equal(text, 'Requirements\n- Must be a Saudi national\n- Arabic\nWe offer a car\nand more');
  assert.equal(stripTagsLinear(text), text, 'reading it twice changes nothing');
  const lines = readLines(text);
  assert.equal(lines[0].heading, true);
  assert.equal(lines[1].section, 'required');
});

test('strong jobs come first, a stated condition stands apart with its own words, and nothing disappears', () => {
  const ws = tmp();
  try {
    const jobs = [
      job('far', { title: 'Creative Director', fit: 'check', fitNote: 'related job (creative director); the place is not stated', location: '', country: '' }),
      job('silent', { fit: 'check', fitNote: 'place not clear (Springfield)', location: 'Springfield', country: '' }),
      job('closed-door', { description: body('- Must be a Saudi national') }),
      job('near', { title: 'Operations Manager', fit: 'check', fitNote: 'the city is not stated (Saudi Arabia)', location: 'Saudi Arabia' }),
      job('good'),
      job('asked', { title: 'Head of Operations' })
    ];
    const order = bestFirst(ws, jobs);
    assert.deepEqual(order.strong.map(j => j.id).sort(), ['asked', 'good']);
    assert.deepEqual(order.look.map(j => j.id), ['near']);
    assert.deepEqual(order.blocked.map(j => j.id), ['closed-door']);
    assert.match(order.blocked[0].quote, /Must be a Saudi national/);
    assert.deepEqual(order.unlikely.map(j => j.id).sort(), ['far', 'silent']);
    assert.match(order.unlikely.find(j => j.id === 'silent').doubt, /never names your country/);
    assert.deepEqual(bestFirst(ws, jobs), order, 'the saved order is the same order');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('the same advert under two names and earlier applications are pointed out', () => {
  const ws = tmp();
  try {
    recordApplied(ws, { company: 'Company one', title: 'Operations Director', jobId: 'one', appliedOn: '2027-01-01', country: 'SA' });
    const text = body('- Keep the promise made to each customer, every day, in every branch of the company');
    const order = bestFirst(ws, [job('one', { description: text }), job('two', { company: 'Some Agency', description: text }), job('three', { company: 'Company one LLC', title: 'Head of Operations', description: body('- Something else entirely: night fleet, ports and ferries, with travel each week') })]);
    const all = Object.fromEntries([...order.strong, ...order.look].map(j => [j.id, j]));
    assert.equal(all.one.applied, '2027-01-01');
    assert.match(all.three.appliedThere, /Operations Director/);
    assert.ok(all.one.sameAs || all.two.sameAs);
    assert.equal(bestFirst(ws, [job('old', { company: 'Blue Rides Group' })]).strong[0].workedThere, true, 'a former employer is pointed out');
    assert.ok(!(all.one.sameAs && all.two.sameAs), 'only the later one points to the first');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('the page shows every group, escapes advert text and links only to web pages', () => {
  const ws = tmp();
  try {
    const file = writeJobPage(ws, { strong: [job('a', { title: 'A <img src=x onerror=1>' })], look: [], blocked: [job('b', { quote: 'Must be "local" <b>' })], unlikely: [job('c', { url: 'javascript:alert(1)' })] }, { arabic: true });
    const page = fs.readFileSync(path.join(ws, file), 'utf8');
    assert.equal(page.match(/<li>/g).length, 3);
    assert.doesNotMatch(page, /<img src=x|href="javascript/);
    assert.match(page, /<blockquote dir="auto">Must be &#34;local&#34;/);
    assert.match(page, /الأقوى ليك/);
    writeJobPage(ws, { strong: [job('a')] });
    assert.doesNotMatch(fs.readFileSync(path.join(ws, file), 'utf8'), /[\u0600-\u06ff]/, 'no Arabic for a user who does not read it');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('operations of another trade are a doubt, unless the user named that trade', () => {
  const customer = widenTitles(['Operations Director'], ['en']);
  for (const t of ['Director - Security Operations', 'Director - Utilities Operations - Electrical']) assert.notEqual(matchTitle(t, customer).fit, 'yes', t);
  assert.equal(matchTitle('Director, Operations', customer).fit, 'yes');
  assert.equal(matchTitle('Security Operations Director', widenTitles(['Security Operations Director'], ['en'])).fit, 'yes');
  const cx = widenTitles(['Customer Experience Director'], ['en']);
  assert.equal(matchTitle('Copywriter', cx).fit, 'no');
  assert.equal(matchTitle('Creative Director', cx).fit, 'no');
});

test('a board is recognised from an advert\'s address, and a system\'s own pages are not employers', () => {
  const { boardFromUrl } = require('../../lib/discovery/own-boards');
  for (const [url, ats, slug] of [
    ['https://job-boards.greenhouse.io/acme/jobs/123', 'greenhouse', 'acme'], ['https://jobs.lever.co/acme/1-2-3/apply', 'lever', 'acme'], ['https://apply.workable.com/acme/j/AB12/', 'workable', 'acme'],
    ['https://www.careers-page.com/acme-hr/job/X1', 'manatal', 'acme-hr'], ['https://acme.teamtailor.com/jobs/1-lead', 'teamtailor', 'acme'], ['https://acme.bamboohr.com/careers/12', 'bamboohr', 'acme'],
    ['https://acme.wd3.myworkdayjobs.com/en-US/External/job/Riyadh/Lead_R1', 'workday', 'acme.wd3/External'], ['https://abc.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/9', 'oracle', 'abc.fa.em2.oraclecloud.com/CX_1']
  ]) { const b = boardFromUrl(url); assert.deepEqual([b && b.ats, b && b.slug], [ats, slug], url); }
  for (const url of ['https://example.com/jobs/1', 'https://www.recruitee.com/x', 'https://boards.greenhouse.io/embed/job_app?token=1', 'not a link', 'javascript:alert(1)']) assert.equal(boardFromUrl(url), null, url);
});

test('every find teaches the next search, and a missed job is explained and repaired', async () => {
  const { importJobs } = require('../../lib/discovery/search');
  const { myBoards, explainJob } = require('../../lib/discovery/own-boards');
  const { loadPlan } = require('../../lib/cli/commands/discover');
  const ws = tmp();
  try {
    const found = { title: 'Operations Director', company: 'Unknown Example Co', location: 'Riyadh, Saudi Arabia', url: 'https://unknown-example-co.recruitee.com/o/operations-director' };
    const added = await importJobs(ws, [found, { ...found, title: 'Night Nurse', url: 'https://other-example.recruitee.com/o/nurse' }], loadPlan(ws, {}));
    assert.deepEqual(added.newBoards, ['Unknown Example Co'], 'only the boards of jobs that fit are kept');
    assert.ok(loadPlan(ws, {}).internal.employers.some(e => e.ats === 'recruitee' && e.slug === 'unknown-example-co'));

    const why = (over, plan = loadPlan(ws, {})) => explainJob(ws, plan, { ...found, ...over });
    assert.equal((await why({})).reason, 'found');
    assert.equal((await why({ title: 'Pastry Chef', url: 'https://example.com/1' })).reason, 'title');
    assert.equal((await why({ location: 'Lyon, France', url: 'https://example.com/2' })).reason, 'place');
    const source = await why({ company: 'Second Example', url: 'https://www.careers-page.com/second-example/job/Z9' });
    assert.equal(source.reason, 'source');
    assert.ok(source.savedAs, 'the job itself is saved at once');
    assert.equal(myBoards(ws).length, 2);
    await assert.rejects(why({ title: '' }), /title is needed/);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('a large employer is asked for the user\'s country only', async () => {
  const { BaseAtsAdapter } = require('../../lib/discovery/ats/base-adapter');
  const { readEmployer, fillDescription } = require('../../lib/discovery/sources');
  const original = BaseAtsAdapter.prototype.fetchWithRetry;
  const asked = [];
  BaseAtsAdapter.prototype.fetchWithRetry = async (url, { body } = {}) => {
    asked.push(body || url);
    if (/myworkdayjobs/.test(url)) {
      const here = Object.keys(body.appliedFacets).length > 0;
      return { success: true, data: here
        ? { total: 1, jobPostings: [{ title: 'Operations Director', externalPath: '/job/x_R1', locationsText: '2 Locations', postedOn: 'Posted Today' }] }
        : { total: 900, jobPostings: [{ title: 'Clerk', externalPath: '/job/y_R2', locationsText: 'Ohio' }], facets: [{ facetParameter: 'locationMainGroup', values: [{ facetParameter: 'locationCountry', values: [{ descriptor: 'Saudi Arabia', id: 'sa-id', count: 1 }, { descriptor: 'India', id: 'in-id', count: 400 }] }] }] } };
    }
    if (/Details/.test(url)) return { success: true, data: { items: [{ ExternalDescriptionStr: `<p>${'Lead the site. '.repeat(30)}</p>`, ExternalQualificationsStr: '<ul><li>Ten years</li></ul>' }] } };
    if (/userTargetFacet/.test(url)) return { success: true, data: { items: [{ TotalJobsCount: 2, locationsFacet: [{ Id: 7, Name: 'Saudi Arabia' }], requisitionList: [] }] } };
    if (/selectedLocationsFacet=7/.test(url)) return { success: true, data: { items: [{ TotalJobsCount: 1, requisitionList: [{ Id: 55, Title: 'Head of Operations', PrimaryLocation: 'Riyadh, Saudi Arabia', PostedDate: '2026-12-20' }] }] } };
    return { success: true, data: { items: [{ TotalJobsCount: 5000, requisitionList: [{ Id: 1, Title: 'Clerk', PrimaryLocation: 'Texas' }] }] } };
  };
  try {
    const workday = await readEmployer({ ats: 'workday', slug: 'acme.wd3/Careers', company: 'Acme', countries: ['SA'], terms: ['Operations Director'] });
    assert.deepEqual(workday.map(j => [j.title, j.location, j.url]), [['Operations Director', 'Saudi Arabia', 'https://acme.wd3.myworkdayjobs.com/careers/job/x_r1']]);
    assert.deepEqual(asked.at(-1).appliedFacets, { locationCountry: ['sa-id'] });
    const oracle = await readEmployer({ ats: 'oracle', slug: 'acme.fa.em2.oraclecloud.com/CX_1', company: 'Acme', countries: ['SA'], terms: [] });
    assert.deepEqual(oracle.map(j => j.title), ['Head of Operations']);
    await fillDescription(oracle[0]);
    assert.match(oracle[0].description, /Qualifications\n- Ten years/);
  } finally {
    BaseAtsAdapter.prototype.fetchWithRetry = original;
  }
});

test('a plan stays readable in the largest market, and says what it left out', () => {
  const { buildPlan } = require('../../lib/discovery/search-plan');
  const us = buildPlan({ titles: ['Registered Nurse'], countries: ['US'], cities: ['Chicago'] });
  assert.ok(us.internal.employers.length < 8000 && us.internal.leftOut > 1000);
  const sa = buildPlan({ titles: ['Operations Director'], countries: ['SA'], cities: ['Riyadh'] }).internal;
  for (const [ats, least] of [['workday', 100], ['oracle', 60], ['manatal', 50]]) assert.ok(sa.employers.filter(e => e.ats === ats && e.tier === 1).length >= least, ats);
  assert.ok(sa.careerSites.length >= 30);
});

test('the text of a PDF keeps its words whole, whether Word or a browser made it', () => {
  const { inspectAtsTextLayer } = require('../../lib/honest-cv/doc-generator');
  const pdf = stream => Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n%%EOF`, 'latin1');
  const read = stream => inspectAtsTextLayer(pdf(stream), [], { format: 'pdf' }).normalizedText;
  assert.equal(read('BT [(Op)-3(er)4(ations)-250(Director)] TJ ET BT 1 0 0 1 0 20 Tm (Riyadh) Tj ET'), 'Operations Director Riyadh');
  assert.equal(read('BT /F1 10 Tf [(Acme)-333(Corp)] TJ 252.69 0 Td [(Jan)-333(2020)] TJ ET'), 'Acme Corp Jan 2020');
  assert.equal(read('BT (C) Tj 6.1 0 Td (V) Tj 2.4 0 Td ( ) Tj 4 0 Td (A) Tj 0 -12 Td (B) Tj ET'), 'CV A B');
});

test('nationality is read where people write it, and false alarms stay quiet', () => {
  const { readPerson, judgeJob } = require('../../lib/discovery/job-judge');
  const nationality = (workAuthorization, workRights = []) => readPerson({ dossier: { candidate: { workAuthorization } }, preferences: { workRights } }).nationality;
  assert.equal(nationality('Egyptian, no residence in the Gulf'), 'EG');
  assert.equal(nationality('', [{ country: 'PT', status: 'citizen' }]), 'PT');
  assert.equal(nationality('', [{ country: 'SA', status: 'resident, non-Saudi national' }]), null);

  const me = readPerson({ dossier: { employers: [{ name: 'X', title: 'Backend Engineer', startDate: '2016-01', isCurrent: true }], claims: [], skills: ['Go'] }, preferences: { titles: ['Backend Engineer'], countries: ['Portugal'], cities: ['Lisbon'], workModes: ['remote'], languages: [{ name: 'English', level: 'fluent' }], workRights: [{ country: 'PT', status: 'citizen' }] } });
  const barriers = line => judgeJob({ title: 'Backend Engineer', company: 'Y', location: 'Remote - Portugal', workMode: 'remote', descriptionStatus: 'full', description: `About us\nWe build things people use every day, and we like to do it well.\nRequirements\n- ${line}\n- Go and PostgreSQL in production\n${'We work in small teams and ship every week. '.repeat(6)}` }, me).blockers.map(b => b.type);
  for (const line of [
    'We are an FCA-regulated fintech',
    'Candidates must be based in Portugal, so applicants should already be based in Portugal',
    'Fluent in English (no need to speak French)',
    'Offers depend on your authorization to receive technology controlled under export laws',
    'Available for Work Visa Sponsorship?',
    'Up to 15 years of experience',
    'Fluency in Spanish, both written and verbal, is preferred',
    'Analyze the current state of these services and how to improve them',
    'Ensure compliance with Ministry of Health (MOH) requirements'
  ]) assert.deepEqual(barriers(line), [], line);
  assert.deepEqual(barriers('Fluent German is required'), ['language']);
  assert.deepEqual(barriers('You must be based in the United States'), ['place']);
});

test('a town in the user\'s own country is never read as a US state, and local names count', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-in-'));
  try {
    const save = preferences => fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify({ ...USER, preferences: { ...USER.preferences, ...preferences } }));
    save({ countries: ['India'], cities: ['Jaipur'], workRights: [{ country: 'IN', status: 'citizen' }] });
    assert.equal(bestFirst(ws, [job('j', { location: 'Jaipur, IN', country: 'IN' })]).strong.length, 1);
    save({ countries: ['Spain'], cities: ['Madrid'], languages: [{ name: 'Spanish', level: 'native' }, { name: 'English', level: 'fluent' }], workRights: [{ country: 'ES', status: 'citizen' }] });
    const spain = job('s', { location: '', country: '', fit: 'check', fitNote: 'the place is not stated', description: `${body('- Viajes')}\nOficina en España` });
    assert.equal(bestFirst(ws, [spain]).unlikely.length, 0);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('local experience and a professional title are pointed out, and the user\'s own nationality lifts a job', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-eg-'));
  try {
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify({ ...USER, candidate: { name: 'Sami', nationality: 'Egyptian', location: 'Cairo, Egypt' } }));
    const order = bestFirst(ws, [
      job('local', { description: body('- At least 2 years of experience in Saudi Arabia is required') }),
      job('title', { description: body('- ACCA or CPA is required') }),
      job('plain'),
      job('wanted', { description: body('- Egyptian nationality is required') })
    ]);
    assert.deepEqual(order.strong.map(j => j.id), ['wanted', 'plain']);
    assert.match(order.look.find(j => j.id === 'local').doubt, /experience in Saudi Arabia/);
    assert.match(order.look.find(j => j.id === 'title').doubt, /ACCA or CPA/);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('a post for many people is read like a post for one', () => {
  const lead = widenTitles(['Customer Service Supervisor'], ['en']);
  for (const t of ['Customer Service Representative', 'Customer Service Representatives', 'Customer Service Agents | B2']) assert.equal(matchTitle(t, lead).fit, 'no', t);
  assert.equal(matchTitle('Customer Service Team Leaders', lead).fit, 'yes');
  assert.equal(matchTitle('Customer Service Representatives', widenTitles(['Customer Service Representative'], ['en'])).fit, 'yes');
});

test('an auditor is a neighbour of the accountant, not the same job', () => {
  const wanted = widenTitles(['Accountant'], ['en', 'ar']);
  assert.equal(matchTitle('Internal Auditor', wanted).fit, 'check');
  for (const t of ['Senior Accountant', 'Accounts Payable Specialist', 'محاسب عام']) assert.equal(matchTitle(t, wanted).fit, 'yes', t);
  assert.equal(matchTitle('Buchhalter', widenTitles(['Accountant'], ['en', 'de'])).fit, 'yes');
});

test('structured data on a page keeps its lines, and a link without https still explains a miss', async () => {
  const { extractJsonLdJobPostings } = require('../../lib/discovery/portal-discovery');
  const [posting] = extractJsonLdJobPostings('<script type="application/ld+json">{"@type":"JobPosting","title":"Lead","description":"&lt;p&gt;Requirements&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Saudi nationals only&lt;/li&gt;&lt;/ul&gt;"}</script>');
  assert.equal(posting.description, 'Requirements\n- Saudi nationals only');
  const { explainJob } = require('../../lib/discovery/own-boards');
  const { loadPlan } = require('../../lib/cli/commands/discover');
  const ws = tmp();
  try {
    const plan = loadPlan(ws, {});
    assert.ok((await explainJob(ws, plan, { title: 'Operations Director', location: 'Riyadh', url: 'www.example.com/jobs/5' })).savedAs);
    const bare = await explainJob(ws, plan, { title: 'Head of Operations', location: 'Riyadh' });
    assert.equal(bare.savedAs, undefined);
    assert.match(bare.fix, /could not be saved/);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('a licensed nurse is not stopped by the licence she holds, and a French degree is no licence', () => {
  const { readPerson, judgeJob } = require('../../lib/discovery/job-judge');
  const nurse = readPerson({ dossier: { candidate: { location: 'Chicago, Illinois' }, employers: [{ name: 'X', title: 'Registered Nurse', location: 'Chicago, IL', startDate: '2018-01', isCurrent: true }], certifications: [{ name: 'RN license, Illinois' }], claims: [], skills: [] }, preferences: { titles: ['Registered Nurse'], countries: ['United States'], cities: ['Chicago'], languages: [{ name: 'English', level: 'native' }], workRights: [{ country: 'US', status: 'citizen' }] } });
  const types = (title, location, line, me) => judgeJob({ title, company: 'Y', location, descriptionStatus: 'full', description: `About\nA hospital that cares for people from the whole city and beyond.\nRequirements\n- ${line}\n${'We work in teams and look after each other. '.repeat(6)}` }, me).blockers.map(b => b.type);
  for (const line of ['Current State of Illinois Registered Professional Nurse Licensure', 'Current Registered Nurse License', 'Required professional licensure']) assert.deepEqual(types('Registered Nurse ICU', 'Chicago, IL', line, nurse), [], line);
  assert.deepEqual(types('Registered Nurse ICU', 'Dallas, TX', 'Current State of Texas Registered Nurse License', nurse), ['licence']);
  const lead = readPerson({ dossier: { employers: [{ name: 'X', title: 'Chef d\'équipe logistique', startDate: '2018-01', isCurrent: true }], claims: [{ id: 'C-01', employerId: 'x', status: 'VERIFIED', text: 'Encadre 14 préparateurs' }], skills: ['WMS'] }, preferences: { titles: ['Responsable logistique'], countries: ['France'], cities: ['Lyon'], languages: [{ name: 'French', level: 'native' }] } });
  assert.deepEqual(types('Responsable logistique', 'Lyon, France', 'De formation Bac+3 (BUT / Licence Pro Logistique) exigée', lead), []);
});
