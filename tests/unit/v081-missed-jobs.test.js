'use strict';

// Each case comes from an open job the search had not shown.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolvePlace } = require('../../lib/discovery/places');
const { widenTitles, matchTitle } = require('../../lib/discovery/titles');
const { matchPlace, importJobs, readCoverage } = require('../../lib/discovery/search');
const { buildPlan } = require('../../lib/discovery/search-plan');

test('two places joined by "or" are both read, and Porto is not Bordeaux', () => {
  assert.deepEqual(resolvePlace('Porto or Lisbon (hybrid)').cities, ['Porto', 'Lisbon']);
  assert.deepEqual(resolvePlace('القاهرة أو الجيزة').cities, ['Cairo', 'Giza']);
  const zones = resolvePlace('Remote, EU or US time zones').countries;
  assert.ok(zones.includes('PT') && zones.includes('US'));
  assert.deepEqual(resolvePlace('Portland, OR').countries, ['US']);
  assert.deepEqual(resolvePlace('Bordeaux, France').cities, ['Bordeaux']);
});

test('"home based" is remote', () => {
  const plan = buildPlan({ titles: ['UX Designer'], countries: ['PT'], cities: ['Lisbon'], workModes: ['remote', 'hybrid'] });
  assert.equal(matchPlace({ location: 'Home based - EMEA' }, plan).fit, 'yes');
});

test('a shared word alone does not make another craft similar', () => {
  const teacher = widenTitles(['Teacher of Science', 'Head of Science'], ['en']);
  assert.equal(matchTitle('Neuroscience - AI Training', teacher).fit, 'no');
  assert.equal(matchTitle('Director of Data Science', teacher).fit, 'no');
  assert.notEqual(matchTitle('Secondary Science', teacher).fit, 'no');
  assert.notEqual(matchTitle('Curriculum Leader - Science', teacher).fit, 'no');
  const designer = widenTitles(['Product Designer'], ['en', 'pt']);
  assert.equal(matchTitle('Product Analyst', designer).fit, 'no');
  assert.equal(matchTitle('Product Design Lead', designer).fit, 'yes');
  // Someone who wants both keeps both.
  assert.notEqual(matchTitle('Product Manager', widenTitles(['Product Designer', 'Product Manager'], ['en'])).fit, 'no');
});

test('a subject teacher sees the neighbouring subjects, not every teaching post', () => {
  const teacher = widenTitles(['Teacher of Science', 'Head of Science'], ['en']);
  const fit = title => matchTitle(title, teacher).fit;
  for (const title of ['Teacher of Spanish', 'Headteacher', 'KS1 Class Teacher', 'Computer Science Teacher']) assert.equal(fit(title), 'no', title);
  for (const title of ['Head of Physics', 'Lead Teacher of Biology', 'Qualified Teacher (Secondary)']) assert.equal(fit(title), 'check', title);
  assert.equal(fit('Secondary Teachers Required | English, Maths & Science'), 'yes');
  assert.equal(matchTitle('Year 4 Primary Teacher', widenTitles(['Primary Teacher'], ['en'])).fit, 'yes');
});

test('a remote search also reads employers that hire in the countries around', () => {
  const prefs = { titles: ['Product Designer'], countries: ['PT'], cities: ['Lisbon'] };
  const near = plan => plan.internal.employers.filter(e => e.tier === 4);
  const remote = buildPlan({ ...prefs, workModes: ['remote'] });
  assert.ok(near(remote).length > 100);
  assert.ok(near(remote).every(e => !e.hiresIn.includes('PT')));
  assert.equal(near(buildPlan({ ...prefs, workModes: ['onsite'] })).length, 0);
  assert.ok(remote.generalSearches.some(q => /remote jobs Europe/.test(q)));
  assert.equal(matchPlace({ location: 'Remote', hiresIn: ['FR', 'DE'] }, remote).fit, 'check');
  assert.equal(matchPlace({ location: 'Remote', hiresIn: ['US'] }, remote).fit, 'no');
});

test('ready links cover every wanted city and country', () => {
  const plan = buildPlan({ titles: ['Pharmacist'], countries: ['SA', 'AE'], cities: ['Riyadh', 'Dubai'] });
  const open = plan.browser.find(s => s.id === 'bayt').open;
  assert.deepEqual(open.map(u => u.split('-in-')[1]), ['riyadh/', 'dubai/']);
});

test('coverage lists every fitting job, so that none is left out in silence', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'missed-'));
  try {
    const plan = buildPlan({ titles: ['Teacher of Science'], countries: ['GB'], cities: ['Manchester'] });
    await importJobs(ws, [
      { title: 'Science Teacher', company: 'Example Agency', location: 'Bolton', country: 'GB', url: 'https://example.com/jobs/1' },
      { title: 'Science Teacher', company: 'Example School', location: 'Manchester', country: 'GB', url: 'https://example.com/jobs/2' }
    ], plan, ['reed']);
    const all = r => [...r.strong, ...r.look, ...r.blocked];
    assert.deepEqual(all(readCoverage(ws, plan)).map(j => j.company).filter(c => /Agency|School/.test(c)).sort().slice(0, 2), ['Example Agency', 'Example School']);

    const added = await importJobs(ws, [
      { title: 'Plumber <b>', company: 'Kept "by hand"', location: 'Leeds', country: 'GB', url: 'https://example.com/jobs/3?a=1&b=2', keep: true },
      { title: 'Teacher', company: 'Unclear School', location: 'Manchester', country: 'GB', url: 'https://example.com/jobs/4' }
    ], plan);
    const report = readCoverage(ws, plan);
    assert.ok(all(report).some(j => j.company === 'Kept "by hand"'), 'a job the user wants is not forgotten');
    assert.ok(report.look.every(j => j.url), 'every job comes with its link');
    assert.equal(all(report).length + report.unlikely, 4);
    assert.deepEqual(report.listed, added.listed);
    const page = fs.readFileSync(path.join(ws, report.listed.file), 'utf8');
    assert.equal(page.match(/<li>/g).length, 4, 'the page has every saved job');
    assert.ok(!page.includes('Plumber <b>') && page.includes('a=1&#38;b=2'), 'advert text is escaped');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
