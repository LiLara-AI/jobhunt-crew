'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findWeakSpots, postingSubjects } = require('../../lib/honest-cv/cv-strength');
const { recordApplied, followUpDay } = require('../../lib/crew/applied');
const { widenTitles, matchTitle, searchTerms } = require('../../lib/discovery/titles');
const { McpServer } = require('../../lib/mcp/server');

const JOB = {
  title: 'Warehouse Director', company: 'Northline Stores',
  description: 'Northline Stores opens three sites. You negotiate supplier contracts and keep suppliers to their contracts. Automation projects: plan automation with IT. Inventory accuracy and inventory counts. Safety first: safety walks every week.'
};
const MAYA = {
  candidate: { name: 'Maya Example', currentTitle: 'Warehouse Manager' },
  employers: [{ id: 'e1', name: 'Harbour Depot', title: 'Warehouse Manager', startDate: '2020-01', isCurrent: true }, { id: 'e2', name: 'Kiln Foods', title: 'Shift Lead', startDate: '2016-01', endDate: '2019-12' }],
  claims: [
    { id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Raised inventory accuracy from 91% to 99%.' },
    { id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Negotiated 14 supplier contracts.' },
    { id: 'C-03', employerId: 'e2', status: 'VERIFIED', text: 'Ran the automation pilot for the packing line.' }
  ]
};
const cv = (over = {}) => ({
  candidate: { headline: 'Warehouse leader' }, summary: { text: 'Warehouse leader who raised inventory accuracy to 99%.' }, skillGroups: [], sections: [],
  experience: [{ employer: 'Harbour Depot', title: 'Warehouse Manager', bullets: [{ text: 'Raised inventory accuracy from 91% to 99% with weekly safety walks.' }, { text: 'Negotiated 14 supplier contracts.' }] }, { employer: 'Kiln Foods', title: 'Shift Lead', bullets: [{ text: 'Ran the automation pilot for the packing line.' }] }],
  ...over
});

test('the posting\'s own subjects are found, without its employer\'s name', () => {
  const words = postingSubjects(JOB).map(s => s.word).join(' ');
  for (const w of ['inventory', 'automation', 'safety']) assert.match(words, new RegExp(w, 'i')); // written as the advert writes them
  assert.doesNotMatch(words, /northline|stores/);
});

test('proof that is missing or stands too low comes first, and a strong CV gets little advice', () => {
  const low = findWeakSpots(cv(), { job: JOB, dossier: MAYA });
  assert.deepEqual(low.map(x => x.where), ['first page']);
  assert.match(low[0].words, /automation/);

  const thin = cv({ summary: { text: 'Passionate warehouse leader.' }, experience: [{ employer: 'Harbour Depot', title: 'Warehouse Manager', bullets: [{ text: 'Responsible for daily work.' }, { text: 'Raised inventory accuracy to 99%.' }] }] });
  const spots = findWeakSpots(thin, { job: JOB, dossier: MAYA });
  assert.equal(spots[0].where, 'cv');
  assert.match(spots[0].words, /automation/);
  for (const where of ['summary', 'bullet', 'Harbour Depot', 'wording']) assert.ok(spots.some(s => s.where === where), where);
  assert.ok(findWeakSpots(cv(), {}).length === 0, 'no posting, nothing wrong: silence');
});

test('an Arabic line that opens with a duty is named', () => {
  const doc = cv({ experience: [{ employer: 'مخازن', title: 'مدير مخزن', bullets: [{ text: 'قمت بمتابعة الجرد اليومي.' }] }] });
  assert.ok(findWeakSpots(doc, {}).some(s => /قمت/.test(s.words)));
});

test('a sent application is saved once, with a follow-up on a working day and earlier ones named', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-applied-'));
  try {
    assert.equal(followUpDay('2027-01-01', 'SA'), '2027-01-10', 'a Friday in Riyadh moves to Sunday');
    assert.equal(followUpDay('2027-01-02', 'FR'), '2027-01-11', 'a Saturday in Paris moves to Monday');
    assert.equal(followUpDay('2027-01-04', 'SA'), '2027-01-11');

    const first = recordApplied(ws, { company: 'Northline Stores LLC', title: 'Warehouse Director', appliedOn: '2027-01-01', country: 'SA', answers: { 'Notice period': '30 days' }, letter: 'Dear team' });
    const text = fs.readFileSync(first.file, 'utf8');
    assert.match(text, /Follow up on: 2027-01-10/);
    assert.match(text, /\| Notice period \| 30 days \|/);
    assert.deepEqual(recordApplied(ws, { company: 'Northline Stores', title: 'Site Lead', appliedOn: '2027-01-03' }).earlier.map(e => e.title), ['Warehouse Director']);

    const server = new McpServer({ workspace: ws });
    const due = await server.callTool('crew_cadence', { action: 'evaluate', reference_date: '2027-01-09' });
    assert.equal(due.applications.find(a => a.title === 'Warehouse Director').nextAction, 'DUE_CADENCE_7');
    await server.callTool('crew_cadence', { action: 'applied', company: 'Northline Stores', role_title: 'Warehouse Director', day7_sent: true });
    const after = await server.callTool('crew_cadence', { action: 'evaluate', reference_date: '2027-01-09' });
    assert.equal(after.count, 2, 'an update never adds a second entry');
    assert.equal(after.applications.find(a => a.title === 'Warehouse Director').nextAction, 'WAITING_DAY_14');
    assert.match(fs.readFileSync(first.file, 'utf8'), /30 days/, 'ticking the follow-up keeps the answers');
    await assert.rejects(server.callTool('crew_cadence', { action: 'applied', company: 'Northline Stores' }), /job title/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('a director\'s search finds the posts above and beside, not the ones far below', () => {
  const wanted = widenTitles(['Operations Director', 'Customer Experience Director'], ['en', 'ar']);
  for (const t of ['VP Operations', 'Chief Operating Officer', 'COO', 'VP Experience', 'Fleet Operations Manager', 'Senior Manager - Digital CX & Research', 'Head - Call Center']) assert.equal(matchTitle(t, wanted).fit, 'yes', t);
  for (const t of ['Operations Coordinator', 'Customer Care Specialist', 'Operations Supervisor']) assert.equal(matchTitle(t, wanted).fit, 'no', t);
  assert.doesNotMatch(searchTerms(wanted, ['en', 'ar']).join(' | '), /supervisor|specialist|coordinator|مشرف/i);
  // A manager may still want to look at one.
  assert.equal(matchTitle('Operations Coordinator', widenTitles(['Operations Manager'], ['en'])).fit, 'check');
  assert.equal(matchTitle('Operations Coordinator', widenTitles(['Operations Coordinator'], ['en'])).fit, 'yes');
});

test('agencies are read page by page with the whole advert, and after one refusal the site is left alone', async () => {
  const { BaseAtsAdapter } = require('../../lib/discovery/ats/base-adapter');
  const { readEmployer } = require('../../lib/discovery/sources');
  const { employersFor } = require('../../lib/discovery/search-plan');
  const original = BaseAtsAdapter.prototype.fetchWithRetry;
  const asked = [];
  const row = n => ({ hash: `H${n}`, position_name: `Post ${n}`, location_display: 'Riyadh, Saudi Arabia', description: `<p>${'Runs the site. '.repeat(40)}</p>` });
  BaseAtsAdapter.prototype.fetchWithRetry = async url => {
    asked.push(url);
    if (/closed-door/.test(url)) return { success: false, statusCode: 403, error: 'refused' };
    if (/jobs\.rss/.test(url)) return { success: true, data: '<rss><title>Own Address</title><item><title>Site Lead</title><link>https://careers.example.org/jobs/1</link></item></rss>' };
    const second = /[?&]page=2&/.test(url);
    return { success: true, data: { next: second ? null : 'more', results: second ? [row(3)] : [row(1), row(2)] } };
  };
  try {
    const jobs = await readEmployer({ ats: 'manatal', slug: 'sample-agency', company: 'Sample Agency' });
    assert.deepEqual(jobs.map(j => j.title), ['Post 1', 'Post 2', 'Post 3']);
    assert.equal(jobs[0].url, 'https://www.careers-page.com/sample-agency/job/H1');
    assert.equal(jobs[0].descriptionStatus, 'full');
    await readEmployer({ ats: 'teamtailor', slug: 'careers.example.org', company: 'Own Address' });
    assert.equal(asked.at(-1), 'https://careers.example.org/jobs.rss');

    await assert.rejects(readEmployer({ ats: 'manatal', slug: 'closed-door', company: 'X' }));
    const before = asked.length;
    await assert.rejects(readEmployer({ ats: 'manatal', slug: 'another', company: 'Y' }), /slow down/);
    assert.equal(asked.length, before, 'no further request after a refusal');
  } finally {
    BaseAtsAdapter.prototype.fetchWithRetry = original;
  }
  const found = employersFor({ countries: ['SA'], remote: false, fields: ['management'] });
  assert.ok(found.filter(e => e.ats === 'manatal').length >= 5, 'agencies hiring in Saudi Arabia are in the directory');
});
