'use strict';

/** Finding jobs: plan, fit, duplicates, interrupted searches, batch import, coverage, completeness. No network. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { resolvePlace, countryCode, distanceKm } = require('../../lib/discovery/places');
const { widenTitles, searchTerms, matchTitle, levelOf } = require('../../lib/discovery/titles');
const { buildPlan, readPreferences } = require('../../lib/discovery/search-plan');
const { runSearch, importJobs, listAside, judgeFit, JobSet, readCoverage } = require('../../lib/discovery/search');
const { measureCompleteness } = require('../../lib/discovery/completeness');
const { makeJob, marked } = require('../../lib/discovery/sources');

const CLI = path.resolve(__dirname, '../../bin/crew.js');
const LONG = 'The advert text. '.repeat(40);

function workspace(preferences) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-jobs-'));
  if (preferences) fs.writeFileSync(path.join(dir, 'dossier.json'), JSON.stringify({ preferences }));
  return dir;
}
const crew = (dir, ...args) => spawnSync(process.execPath, [CLI, ...args, '--workspace', dir], { encoding: 'utf8' });
const snapshot = dir => Object.values(JSON.parse(fs.readFileSync(path.join(dir, '.crew', 'snapshot.json'), 'utf8')).jobs);
const pharmacist = () => buildPlan({ titles: ['Pharmacist'], countries: ['Oman'], cities: ['Muscat'] });

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

test('places: countries, cities and remote are read in several languages', () => {
  const cases = [
    ['Muscat, Oman', ['OM']], ['مسقط', ['OM']], ['Köln, NRW', ['DE']], ['Austin, TX', ['US']], ['Toronto, ON', ['CA']], ['Perth, WA, Australia', ['AU']],
    ['Birmingham', ['GB']], ['Birmingham, AL', ['US']], ['SG - Singapore', ['SG']], ['Remote - US', ['US']], ['Memorial Care Center', []]
  ];
  for (const [text, countries] of cases) assert.deepEqual(resolvePlace(text).countries, countries, text);
  assert.equal(resolvePlace('Remote').anywhere, true);
  assert.equal(countryCode('Allemagne'), 'DE');
  assert.equal(countryCode('الأردن'), 'JO');
  assert.ok(distanceKm(resolvePlace('Dubai').spots[0], resolvePlace('Sharjah').spots[0]) < 50);
});

// ---------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------

test('titles: synonyms come in the languages of the target country', () => {
  const words = searchTerms(widenTitles(['Pharmacist'], ['en', 'ar']), ['en', 'ar']);
  assert.equal(words[0], 'Pharmacist');
  assert.ok(words.includes('صيدلي'));
  assert.ok(searchTerms(widenTitles(['Electrician'], ['en', 'de']), ['en', 'de']).includes('Elektriker'));
  assert.deepEqual(widenTitles(['Zorbing Host'], ['en']).unknown, ['Zorbing Host']);
});

test('titles: kind of work and level decide, and every "no" and "check" has a reason', () => {
  const leader = widenTitles(['Contact Center Team Leader'], ['en', 'ar']);
  const fit = (t, w, level) => matchTitle(t, w, level).fit;
  assert.equal(fit('Customer Service Supervisor', leader), 'yes');
  assert.equal(fit('مشرف خدمة عملاء', leader), 'yes');
  assert.equal(fit('Fire Safety Director', leader), 'no');
  assert.equal(fit('Call Center Agent', leader), 'no');
  assert.equal(fit('VP Customer Service', leader), 'no');
  assert.equal(fit('Team Leader', leader), 'check');

  const nurse = widenTitles(['Registered Nurse'], ['en', 'de']);
  assert.equal(fit('Gesundheits- und Krankenpfleger*in (m/w/d)', nurse), 'yes');
  assert.equal(fit('Nursery Teacher', nurse), 'no');
  assert.equal(fit('Nurse Recruiter', nurse), 'check');
  assert.equal(fit('Head of M&A', nurse), 'no');

  const chef = widenTitles(['Chef de Partie'], ['en', 'fr']);
  assert.equal(fit('Chef de projet', chef), 'no');
  assert.equal(fit('Commis Chef', chef), 'yes');

  for (const title of ['Fire Safety Director', 'Call Center Agent', 'Team Leader']) assert.ok(matchTitle(title, leader).why.length > 5, title);
  assert.equal(levelOf('Praktikant Einkauf'), 0);
  assert.equal(levelOf('Accountant'), null);
});

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

test('plan: sources follow the country and the field', () => {
  const oman = pharmacist();
  const ids = p => [...p.api, ...p.web, ...p.browser].map(s => s.id);
  assert.ok(ids(oman).includes('bayt'));
  assert.ok(!ids(oman).includes('stepstone'));
  assert.ok(oman.generalSearches.some(q => q.includes('مسقط')));

  const sweden = buildPlan({ titles: ['Electrician'], countries: ['Sweden'] });
  assert.ok(ids(sweden).includes('jobtech'));
  assert.ok(ids(sweden).includes('eures'));
  assert.ok(!ids(sweden).includes('bayt'));
  assert.ok(!ids(sweden).includes('himalayas'), 'remote boards only when the user accepts remote work');
  assert.ok(ids(buildPlan({ titles: ['Electrician'], countries: ['Sweden'], workModes: ['remote'] })).includes('himalayas'));
  assert.notDeepEqual(oman.internal.employers.slice(0, 20), sweden.internal.employers.slice(0, 20));
});

test('plan: asks for what is missing and names what it did not understand', () => {
  assert.throws(() => buildPlan({ titles: [], countries: ['Oman'] }), /job title/);
  assert.throws(() => buildPlan({ titles: ['Pharmacist'] }), /country/);
  assert.deepEqual(buildPlan({ titles: ['Pharmacist'], countries: ['Oman', 'Atlantis'] }).notUnderstood.places, ['Atlantis']);
  assert.ok(buildPlan({ titles: ['Pharmacist'], countries: ['Oman'] }, { also: ['Dispensing Chemist'] }).terms.includes('Dispensing Chemist'));
});

test('plan: reads the new preference names and the older ones', () => {
  assert.deepEqual(readPreferences(workspace({ titles: ['Chef'], countries: ['Oman'] })).titles, ['Chef']);
  const old = workspace();
  fs.writeFileSync(path.join(old, 'search-config.json'), JSON.stringify({ targetTitles: ['Chef'], targetLocations: { countries: ['Oman'], cities: ['Muscat'] }, knockouts: { excludedCompanies: ['Bad Co'] } }));
  const prefs = readPreferences(old);
  assert.deepEqual([prefs.titles, prefs.countries, prefs.cities, prefs.excludedCompanies], [['Chef'], ['Oman'], ['Muscat'], ['Bad Co']]);
});

test('catalogue: every source has a mode, a check date, and a reason when it is left to the user', () => {
  const { sources } = require('../../lib/discovery/data/job-sources.json');
  assert.equal(new Set(sources.map(s => s.id)).size, sources.length);
  for (const s of sources) {
    assert.ok(['api', 'web', 'browser'].includes(s.mode), s.id);
    assert.match(s.checked, /^\d{4}-\d\d-\d\d$/, s.id);
    assert.match(s.url, /^https:\/\//, s.id);
    if (s.mode === 'browser') assert.ok(s.why, s.id);
    if (s.mode === 'api') { assert.ok(s.rules, s.id); assert.ok(require('../../lib/discovery/sources').SEARCHES[s.id], s.id); }
  }
});

// ---------------------------------------------------------------------------
// Fit
// ---------------------------------------------------------------------------

test('fit: unknown place is "check", another place is "no", a nearby city is "yes"', () => {
  const plan = pharmacist();
  const fit = job => judgeFit({ title: 'Pharmacist', company: 'Example Pharmacy', ...job }, plan);
  assert.equal(fit({ location: 'Muscat, Oman' }).fit, 'yes');
  assert.equal(fit({ location: '' }).fit, 'check');
  assert.equal(fit({ location: 'Main Branch' }).fit, 'check');
  assert.equal(fit({ location: 'Oman' }).fit, 'check');
  assert.deepEqual([fit({ location: 'Cairo, Egypt' }).fit, /Cairo/.test(fit({ location: 'Cairo, Egypt' }).why)], ['no', true]);
  assert.equal(fit({ location: 'Salalah, Oman' }).fit, 'no');
  assert.equal(fit({ location: 'Main Branch', hiresIn: ['US'] }).fit, 'no', 'the other posts of the employer settle a vague place');
  const sharjah = judgeFit({ title: 'Pharmacist', company: 'X', location: 'Sharjah' }, buildPlan({ titles: ['Pharmacist'], countries: ['UAE'], cities: ['Dubai'] }));
  assert.equal(sharjah.fit, 'yes');
});

test('fit: refused words and excluded employers are set aside with the user\'s own reason', () => {
  const plan = buildPlan({ titles: ['Pharmacist'], countries: ['Oman'], refuses: ['tobacco'], excludedCompanies: ['Bad Pharmacy LLC'] });
  assert.match(judgeFit({ title: 'Pharmacist', company: 'Bad Pharmacy', location: 'Oman' }, plan).why, /excluded/);
  assert.match(judgeFit({ title: 'Pharmacist', company: 'Tobacco World', location: 'Oman' }, plan).why, /refuse tobacco/);
});

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

test('duplicates: one job from two sources keeps the employer\'s own link and the longer text', () => {
  const set = new JobSet();
  set.add({ title: 'Pharmacist (m/f)', company: 'Example Pharmacy LLC', location: 'Muscat', url: 'https://board.example/1', source: 'arbeitnow', description: 'short' });
  const { entry, isNew } = set.add({ title: 'Pharmacist', company: 'Example Pharmacy', location: 'Muscat, Oman', url: 'https://boards.greenhouse.io/example/jobs/1', source: 'greenhouse', description: LONG, descriptionStatus: 'full' });
  assert.equal(isNew, false);
  assert.equal(entry.url, 'https://boards.greenhouse.io/example/jobs/1');
  assert.deepEqual(entry.alsoOn, ['https://board.example/1']);
  assert.equal(entry.descriptionStatus, 'full');
});

test('duplicates: the same title in another city or at another employer is another job', () => {
  const set = new JobSet();
  set.add({ title: 'Pharmacist', company: 'Example Pharmacy', location: 'Muscat, Oman', url: 'https://a.example/1' });
  assert.equal(set.add({ title: 'Pharmacist', company: 'Example Pharmacy', location: 'Salalah, Oman', url: 'https://a.example/2' }).isNew, true);
  assert.equal(set.add({ title: 'Pharmacist', company: 'Other Pharmacy', location: 'Muscat, Oman', url: 'https://a.example/3' }).isNew, true);
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** Two invented sources: one that works, one that fails until `healed`. */
function fakeReaders(state = {}) {
  const row = (title, location, n, extra = {}) => makeJob('good', { title, company: 'Example Pharmacy', location, url: `https://jobs.example/${n}`, id: n, ...extra });
  return {
    SEARCHES: {
      good: { name: 'Good source', queries: () => [{ page: 1 }], read: async ({ page }) => (page === 1
        ? { jobs: [row('Pharmacist', 'Muscat, Oman', 1, { more: { page: 'x' } }), row('Fire Safety Director', 'Muscat, Oman', 2, { description: LONG }), row('Pharmacist', 'Paris, France', 3, { description: LONG })], total: 4, next: { page: 2 } }
        : { jobs: [row('Clinical Pharmacist', 'Muscat, Oman', 4, { description: LONG })], total: 1 }) },
      bad: { name: 'Bad source', queries: () => [{}], read: async () => { if (!state.healed) throw Object.assign(new Error('no answer'), { statusCode: 500 }); return { jobs: [row('Pharmacist', '', 5, { company: 'Second Pharmacy', description: LONG })], total: 1 }; } }
    },
    readEmployer: async () => [], readCareerSite: async () => [],
    fillDescription: async job => { job.description = LONG; job.descriptionStatus = 'full'; delete job.more; return job; }
  };
}
function fakePlan() {
  const plan = pharmacist();
  plan.api = [{ id: 'good', name: 'Good source' }, { id: 'bad', name: 'Bad source' }];
  plan.internal.employers = [];
  plan.internal.careerSites = [];
  return plan;
}

test('search: keeps what fits with its full text, sets the rest aside with a reason, follows further pages', async () => {
  const dir = workspace();
  const result = await runSearch(dir, fakePlan(), { readers: fakeReaders(), seconds: 5 });
  assert.deepEqual(result.newJobs.map(j => j.title).sort(), ['Clinical Pharmacist', 'Pharmacist']);
  assert.ok(result.newJobs.every(j => j.descriptionStatus === 'full' && j.fit === 'yes'));
  assert.equal(snapshot(dir).length, 2);
  assert.ok(snapshot(dir).every(j => j.description.length > 400));

  const aside = listAside(dir);
  assert.equal(aside.length, 2);
  assert.match(listAside(dir, 'fire')[0].why, /another kind of work/);
  assert.match(listAside(dir, 'paris')[0].why, /Paris/);
});

test('search: a failed source is reported with what to do, retried next time, and old jobs are not repeated', async () => {
  const dir = workspace();
  const state = {};
  const first = await runSearch(dir, fakePlan(), { readers: fakeReaders(state), seconds: 5 });
  const failure = first.coverage.failed.find(f => f.source === 'Bad source');
  assert.equal(failure.why, 'no answer');
  assert.ok(failure.whatToDo.length > 10);
  assert.equal(first.coverage.searched[0].found, 4);

  state.healed = true;
  const second = await runSearch(dir, fakePlan(), { readers: fakeReaders(state), seconds: 5 });
  assert.deepEqual(second.newJobs.map(j => j.company), ['Second Pharmacy']);
  assert.equal(second.newJobs[0].fit, 'check');
  assert.equal(second.coverage.failed.length, 0);
});

test('search: stops at its time limit and goes on where it stopped', async () => {
  const dir = workspace();
  const plan = fakePlan();
  plan.api = [{ id: 'slow', name: 'Slow source' }];
  const read = [];
  const readers = { ...fakeReaders(), SEARCHES: { slow: { name: 'Slow source', queries: () => [1, 2, 3, 4].map(n => ({ n })), read: async ({ n }) => { read.push(n); await new Promise(r => setTimeout(r, 120)); return { jobs: [makeJob('slow', { title: 'Pharmacist', company: `Pharmacy ${n}`, location: 'Muscat, Oman', url: `https://slow.example/${n}`, description: LONG })], total: 1 }; } } } };
  const first = await runSearch(dir, plan, { readers, seconds: 0.2 });
  assert.equal(first.finished, false);
  assert.equal(first.goOn, true);
  assert.ok(first.progress.done >= 1 && first.progress.done < 4);
  const second = await runSearch(dir, plan, { readers, seconds: 5 });
  assert.equal(second.finished, true);
  assert.deepEqual(read, [1, 2, 3, 4], 'nothing is read twice');
  assert.equal(snapshot(dir).length, 4);
});

test('search: a call that was cut off loses nothing', async () => {
  const dir = workspace();
  const plan = fakePlan();
  const job = makeJob('good', { title: 'Hospital Pharmacist', company: 'Third Pharmacy', location: 'Muscat, Oman', url: 'https://jobs.example/7', description: LONG });
  fs.mkdirSync(path.join(dir, '.crew', 'search'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.crew', 'search', 'state.json'), JSON.stringify({
    key: plan.key, startedAt: new Date().toISOString(), rounds: 1, done: { 'good:{"page":1}': 1 }, reports: {}, aside: [], shown: [], pending: [{ ...job, fit: 'yes', why: '' }]
  }));
  const result = await runSearch(dir, plan, { readers: fakeReaders(), seconds: 5 });
  assert.deepEqual(result.newJobs.map(j => j.company), ['Third Pharmacy'], 'the first page is not read again, the waiting job is saved');
  assert.equal(snapshot(dir).length, 1);
});

test('search: a job saved earlier without its text is completed when a source has it', async () => {
  const dir = workspace();
  await importJobs(dir, [{ title: 'Clinical Pharmacist', company: 'Example Pharmacy', location: 'Muscat, Oman', url: 'https://board.example/9' }], pharmacist());
  const result = await runSearch(dir, fakePlan(), { readers: fakeReaders(), seconds: 5 });
  assert.ok(!result.newJobs.some(j => j.title === 'Clinical Pharmacist'));
  assert.ok(snapshot(dir).find(j => j.title === 'Clinical Pharmacist').description.length > 400);
});

// ---------------------------------------------------------------------------
// Batch import, coverage, completeness
// ---------------------------------------------------------------------------

const rows = [
  { title: 'Pharmacist', company: 'Al Noor Example Pharmacy', location: 'Muscat', url: 'https://noor.example/1', source: 'mihnati', description: LONG, postedAt: '2026-12-01' },
  { title: 'Pharmacist', company: 'Al Noor Example Pharmacy', location: 'Muscat, Oman', url: 'https://other.example/1', source: 'web', description: 'short' },
  { title: 'Forklift Driver', company: 'Example Stores', location: 'Muscat', url: 'https://stores.example/2' },
  { company: 'No title' },
  { title: 'Pharmacist', url: 'javascript:alert(1)' }
];

test('import: a batch is saved, merged, judged, and bad rows are named', async () => {
  const dir = workspace();
  const out = await importJobs(dir, rows, pharmacist(), ['mihnati', 'careerpages']);
  assert.equal(out.added.length, 1);
  assert.equal(out.added[0].descriptionStatus, 'full');
  assert.equal(out.duplicates, 1);
  assert.match(out.setAside[0].why, /another kind of work/);
  assert.deepEqual(out.rejected.map(r => r.row), [4, 5]);
  assert.match(listAside(dir, 'forklift')[0].why, /another kind/);
  const kept = await importJobs(dir, [{ ...rows[2], keep: true }], pharmacist());
  assert.equal(kept.added.length, 1, 'the user can overrule');
});

test('coverage: names what the assistant searched and what is left to do, with links', async () => {
  const dir = workspace();
  const plan = buildPlan({ titles: ['Pharmacist'], countries: ['Austria'], cities: ['Graz'] });
  const site = plan.web.find(s => s.id === 'karriereat');
  assert.match(site.open[0], /^https:\/\/www\.karriere\.at\/jobs\/pharmacist\/graz$/);
  await importJobs(dir, [{ ...rows[0], location: 'Graz, Austria', source: 'karriereat' }], plan, ['karriereat', 'jobsat']);
  const report = readCoverage(dir, plan);
  assert.deepEqual(report.searched.map(s => [s.id, s.found]).sort(), [['jobsat', 0], ['karriereat', 1]]);
  assert.ok(!report.notSearched.assistantCanSearch.some(s => s.id === 'karriereat'));
  const linkedin = report.notSearched.userCanSearch.find(s => s.id === 'linkedin');
  assert.ok(linkedin.why && linkedin.open.startsWith('https://'));
});

test('completeness: counts independent jobs that were found, set aside and missed', async () => {
  const dir = workspace();
  const plan = pharmacist();
  await importJobs(dir, rows, plan);
  const result = measureCompleteness(dir, [
    { title: 'Pharmacist (Full time)', company: 'Al Noor Example', location: 'Muscat' },
    { title: 'Senior Pharmacist', company: 'Unknown Example', location: 'Muscat' },
    { title: 'Baker', company: 'Example Bakery', location: 'Muscat' }
  ], plan);
  assert.deepEqual([result.checked, result.found, result.share], [2, 1, 50]);
  assert.equal(result.missed[0].company, 'Unknown Example');
  assert.equal(result.notAMatch.length, 1);
});

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

test('command line: --json is one valid JSON document, also for errors and the older sweep', () => {
  const dir = workspace({ titles: ['Pharmacist'], countries: ['Oman'], cities: ['Muscat'] });
  const file = path.join(dir, 'found.json');
  fs.writeFileSync(file, '\ufeff' + JSON.stringify({ jobs: rows }));
  assert.equal(JSON.parse(crew(dir, 'discover', 'plan', '--json').stdout).countries[0].code, 'OM');
  assert.equal(JSON.parse(crew(dir, 'job', 'add', '--file', file, '--searched', 'mihnati', '--json').stdout).added.length, 1);
  assert.equal(JSON.parse(crew(dir, 'discover', 'aside', '--about', 'driver', '--json').stdout).total, 1);
  assert.ok(JSON.parse(crew(dir, 'discover', 'coverage', '--json').stdout).notSearched);
  assert.equal(JSON.parse(crew(dir, 'discover', 'check', '--file', file, '--json').stdout).found, 2);

  const empty = workspace();
  const failed = crew(empty, 'discover', 'plan', '--json');
  assert.equal(failed.status, 1);
  assert.match(JSON.parse(failed.stdout).error, /job title/);
  const sweep = crew(empty, 'discover', 'sweep', '--offline', '--json');
  assert.ok(JSON.parse(sweep.stdout).added > 0, sweep.stderr);
  assert.equal(JSON.parse(crew(empty, 'discover', 'smoke', '--offline', '--json').stdout).passed, true);
});

test('advert pages: a marked description is read to its matching end tag', () => {
  const html = '<div itemprop="description"><div>one</div><div>two</div></div><div>menu</div>';
  assert.deepEqual(marked(html, 'description'), ['<div>one</div><div>two</div>']);
});
