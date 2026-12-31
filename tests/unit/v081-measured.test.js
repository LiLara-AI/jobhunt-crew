'use strict';

// Each case comes from a real posting or CV that was read wrongly before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { judgeJob, readPerson, refusedByName, refusedByBusiness } = require('../../lib/discovery/job-judge');
const { normalizeJobUrl } = require('../../lib/guardrails/dedup');
const { resolvePlace } = require('../../lib/discovery/places');
const { widenTitles, matchTitle } = require('../../lib/discovery/titles');
const { judgeFit, runSearch, importJobs, readCoverage } = require('../../lib/discovery/search');
const { buildPlan } = require('../../lib/discovery/search-plan');
const { checkFacts } = require('../../lib/honest-cv/fact-check');
const { normalizeTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');

const person = (preferences, candidate = {}, more = {}) => readPerson({ dossier: { candidate, preferences, employers: [{ id: 'e1', name: 'Example', title: preferences.titles[0], startDate: '2018-01', isCurrent: true }], ...more } });
const designer = person({ titles: ['Product Designer'], cities: ['Lisbon'], countries: ['PT'], refuses: ['betting and gambling companies'], workRights: [{ country: 'PT', status: 'citizen' }] },
  { location: 'Lisbon, Portugal', workAuthorization: 'Portuguese citizen, can work anywhere in the EU. No right to work in the UK, US or Canada.' });

test('a country named in "no right to work in the US" is not the nationality', () => {
  assert.equal(designer.nationality, 'PT');
  const r = judgeJob({ title: 'Product Designer', location: 'Remote - North America', description: 'You design our product with engineers.' }, designer);
  assert.equal(r.verdict, 'skip');
  assert.equal(r.blockers[0].type, 'place');
});

test('a city is compared as a place, in any spelling', () => {
  const cairo = person({ titles: ['Accountant'], cities: ['Cairo'], countries: ['EG'] }, { location: 'Cairo, Egypt', nationality: 'Egyptian' });
  assert.ok(!judgeJob({ title: 'Accountant', location: 'القاهرة، مصر', description: 'x' }, cairo).gaps.some(g => /not in Cairo/.test(g)));
  assert.ok(!judgeJob({ title: 'Product Designer', location: 'Lisboa (Híbrido)', description: 'x' }, designer).gaps.some(g => /not in Lisbon/.test(g)));
  assert.match(judgeJob({ title: 'Product Designer', location: 'Faro, Portugal', description: 'x' }, designer).gaps.join(' '), /not in Lisbon \(about \d+ km away\)/);
  assert.deepEqual(resolvePlace('مدينة نصر، القاهرة، مصر').cities, ['Cairo']);
  assert.deepEqual(resolvePlace('المدينة المنورة').cities, ['Madinah']);
});

test('"currently based in" is about today, not about a wanted city', () => {
  const cairo = person({ titles: ['Accountant'], cities: ['Dubai'], countries: ['AE'] }, { location: 'Cairo, Egypt', nationality: 'Egyptian' });
  const r = judgeJob({ title: 'Accountant', location: 'Dubai, United Arab Emirates', description: 'Requirements:\n- Must be currently based in Dubai' }, cairo);
  assert.equal(r.blockers[0].type, 'place');
});

test('ages and a company\'s history are not years of experience', () => {
  const teacher = person({ titles: ['Teacher of Science'], cities: ['Manchester'], countries: ['GB'] }, { location: 'Manchester, UK' });
  for (const line of ['We teach 11 to 16 year-olds and value experience.', 'After 19 years at the academy our head retires; experience matters.']) {
    assert.ok(!judgeJob({ title: 'Teacher of Science', location: 'Manchester', description: `Requirements:\n- ${line}` }, teacher).gaps.some(g => /asks for \d+\+ years/.test(g)), line);
  }
});

test('a requirement whose "Essential" stands on the next line is a requirement', () => {
  const pharmacist = person({ titles: ['Hospital Pharmacist'], cities: ['Riyadh'], countries: ['SA'] }, { location: 'Cairo, Egypt', nationality: 'Egyptian' });
  const r = judgeJob({ title: 'Clinical Pharmacist', location: 'Riyadh, Saudi Arabia', description: 'Registration with Saudi Commission for Health Specialties as a Senior Clinical Pharmacist –\nEssential' }, pharmacist);
  assert.equal(r.blockers[0].type, 'licence');
});

test('refusals are read by meaning, and a passing word does not refuse a job', () => {
  assert.ok(refusedByName({ title: 'Science Tutor' }, ['one-to-one tutoring']));
  assert.ok(refusedByName({ title: 'Account Executive' }, ['Sales roles, including selling financial products']));
  assert.equal(refusedByName({ title: 'Senior Accountant' }, ['Sales roles']), null);
  assert.ok(refusedByBusiness('We build slot games.\nOur casino partners love us.', ['gambling companies']));
  assert.equal(refusedByBusiness('We once built a poker app for charity.\nToday we do maps.', ['gambling companies']), null);
  const accountant = person({ titles: ['Accountant'], countries: ['EG'], refuses: ['Sales roles'] }, { location: 'Cairo, Egypt', nationality: 'Egyptian' });
  assert.equal(judgeJob({ title: 'Accountant', location: 'Cairo, Egypt', description: 'Requirements:\n- Post sales invoices\n- Reconcile sales ledgers' }, accountant).blockers.length, 0);
});

test('the job number in an employer\'s own address is kept', () => {
  assert.notEqual(normalizeJobUrl('https://careers.example.com/job?gh_jid=1'), normalizeJobUrl('https://careers.example.com/job?gh_jid=2'));
  assert.equal(normalizeJobUrl('https://boards.greenhouse.io/corp/jobs/999?gh_jid=999'), 'https://boards.greenhouse.io/corp/jobs/999');
});

test('titles: an Arabic hospital pharmacist is a pharmacist, a designer does not make shoes, English is not science', () => {
  const ar = widenTitles(['صيدلي مستشفى'], ['ar', 'en']);
  assert.equal(matchTitle('Pharmacist', ar).fit, 'yes');
  assert.ok(!widenTitles(['Product Designer', 'Senior Product Designer'], ['pt', 'en']).terms.some(t => /footwear|calçado/i.test(t.text)));
  const science = widenTitles(['Teacher of Science'], ['en']);
  assert.equal(matchTitle('Teacher of Science', science).fit, 'yes');
  assert.equal(matchTitle('Teacher of English', science).fit, 'check');
  assert.equal(matchTitle('Headteacher', science).fit === 'yes', false);
  assert.equal(matchTitle('Class Teacher', widenTitles(['Teacher'], ['en'])).fit, 'yes');
});

test('the search leaves refused work out and says why', () => {
  const plan = buildPlan({ titles: ['Teacher of Science'], countries: ['GB'], cities: ['Manchester'], refuses: ['one-to-one tutoring'] });
  assert.ok(plan.api.some(s => s.id === 'teachingvacancies'));
  assert.deepEqual(judgeFit({ title: 'Science Tutor', company: 'X', location: 'Manchester' }, plan), { fit: 'no', why: 'you refuse one-to-one tutoring' });
  assert.ok(!buildPlan({ titles: ['Accountant'], countries: ['GB'] }).api.some(s => s.id === 'teachingvacancies'));
});

test('a site read before the first automatic round still counts as searched', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cov-'));
  try {
    const plan = buildPlan({ titles: ['Teacher of Science'], countries: ['GB'], cities: ['Manchester'] });
    await importJobs(ws, [], plan, ['tes']);
    await runSearch(ws, plan, { seconds: 5, only: ['teachingvacancies'], readers: { SEARCHES: { teachingvacancies: { name: 'T', queries: () => [{ page: 1 }], read: async () => ({ total: 0, jobs: [] }) } }, fillDescription: async () => {} } });
    assert.ok(readCoverage(ws, plan).searched.some(s => s.id === 'tes'));
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('the letter may speak of the job, and of a month the user gave in a range', () => {
  const dossier = { candidate: { name: 'A B' }, employers: [{ id: 'e1', name: 'Example', title: 'Accountant', startDate: '2020-01', isCurrent: true }], claims: [{ id: 'C-01', employerId: 'e1', text: 'Errors fell from 9 to 4 between January and October 2025.', status: 'VERIFIED' }] };
  const kinds = draft => checkFacts({ dossier, draft, job: { title: 'Finance Director', company: 'Other' } }).blocks.map(b => b.kind);
  assert.deepEqual(kinds('In January 2025 there were 9 errors.'), []);
  assert.deepEqual(kinds('You need a Finance Director who knows the ledger.'), []);
  assert.ok(kinds('I am a Finance Director at Example.').includes('title'));
  assert.ok(kinds('In March 2023 there were 9 errors.').length > 0);
});

test('an English CV carries the address in English, and never a guessed country', () => {
  const at = (language, location) => normalizeTailoredCvDocument({ language, candidate: {}, experience: [] }, { candidate: { location } }).candidate.contact.location;
  assert.equal(at('en', 'مدينة نصر، القاهرة، مصر'), 'Cairo, Egypt');
  assert.equal(at('en', 'مدينة نصر'), 'مدينة نصر');
  assert.equal(at('ar', 'القاهرة، مصر'), 'القاهرة، مصر');
});

test('the salary answer uses the floor for the place of the job', () => {
  const dossier = { candidate: {}, preferences: { salaryFloors: [{ amount: 7000, currency: 'SAR', place: 'السعودية' }, { amount: 9000, currency: 'AED', place: 'دبي' }] } };
  assert.match(ApplyPackGenerator.generateScreeningAnswers(dossier, { title: 'x', company: 'y', location: 'Dubai, UAE' }).salaryExpectations, /9,000 \(AED\)/);
});
