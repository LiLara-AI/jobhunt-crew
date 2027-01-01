'use strict';

/** What a job seeker in France needs: the right district, the right "chef", and a CV in one language. No network. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPlan } = require('../../lib/discovery/search-plan');
const { matchPlace } = require('../../lib/discovery/search');
const { nutsForCity, nutsName } = require('../../lib/discovery/places');
const { widenTitles, matchTitle } = require('../../lib/discovery/titles');
const { LABELS, monthYear, readWrittenDate, cvLanguage } = require('../../lib/honest-cv/cv-labels');
const { normalizeTailoredCvDocument, stripClaimTagsForRender } = require('../../lib/honest-cv/cv-document');
const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');

test('a city belongs to its district even when the names differ', () => {
  const names = (city, cc) => nutsForCity(city, cc).map(nutsName);
  assert.deepEqual(names('Lyon', 'FR'), ['Rhône']);
  assert.deepEqual(names('Lille', 'FR'), ['Nord']);
  assert.deepEqual(names('Graz', 'AT'), ['Graz']);
  assert.ok(!names('Vienne', 'FR').includes('Vienne'), 'the town near Lyon is not the district in the west');
});

test('an advert that names only the district is kept, next door is a check, far away is out', () => {
  const plan = buildPlan({ titles: ['Responsable logistique'], countries: ['FR'], cities: ['Lyon', 'Vienne'] });
  const fit = (regions, location) => matchPlace({ location, country: 'FR', regions }, plan).fit;
  assert.equal(fit(['FRK26'], 'Rhône, France'), 'yes');
  assert.equal(fit(['FRK24'], 'Isère, France'), 'check');
  assert.equal(fit(['FRI34'], 'Vienne, France'), 'no');
  assert.equal(fit(['FR101'], 'Paris, France'), 'no');
});

test('a French "chef" leads a team, unless it is a kitchen', () => {
  const logistics = widenTitles(['Responsable logistique', 'Chef d\'équipe logistique'], ['en', 'fr']);
  assert.deepEqual(logistics.unknown, []);
  assert.deepEqual(logistics.level, { min: 4, max: 5 });
  assert.equal(matchTitle('Agent logistique', logistics).fit, 'no', 'no team to lead');
  for (const t of ['Chef(fe) d\'équipe logistique H/F', 'Cheffe d’équipe logistique', 'Responsable d\'équipe logistique', 'Chef de quai']) assert.equal(matchTitle(t, logistics).fit, 'yes', t);
  for (const t of ['Chef de partie H/F', 'Chef.fe de rang', 'Chef de cuisine', 'Chef d\'équipe mécanique', 'Procurement Manager', 'Acheteur']) assert.equal(matchTitle(t, logistics).fit, 'no', t);
  const kitchen = widenTitles(['Chef de partie'], ['en', 'fr']);
  assert.equal(matchTitle('Demi-chef de Partie', kitchen).fit, 'yes');
  assert.equal(matchTitle('Chef d\'équipe logistique', kitchen).fit, 'no');
});

test('headings, months and "present" are in the language of the CV', () => {
  const dossier = {
    candidate: { name: 'Example Person' },
    employers: [{ id: 'emp_01', name: 'Example SA', title: 'Chef', startDate: '2022-04', isCurrent: true }],
    gaps: [{ from: '2021-06', to: '2022-03', note: '' }]
  };
  const text = language => DocGenerator.generatePlainTextAts(stripClaimTagsForRender(normalizeTailoredCvDocument({
    schemaVersion: '1.0', language, summary: { text: 'Planning : équipe de nuit [C-01].' },
    experience: [{ employer: 'Example SA', title: 'Chef', startDate: '2022-04', isCurrent: true, bullets: ['x'] }, { employer: 'Autre', title: 'Agent', startDate: '2018-03', endDate: '2021-05', bullets: ['y'] }]
  }, dossier, {})));
  const fr = text('fr-FR');
  for (const part of ['PROFIL', 'EXPÉRIENCE PROFESSIONNELLE', 'avr. 2022 – aujourd\'hui', 'Planning : équipe de nuit.']) assert.ok(fr.includes(part), part);
  assert.ok(fr.indexOf('Interruption de carrière') > fr.indexOf('avr. 2022') && fr.indexOf('Interruption de carrière') < fr.indexOf('mars 2018'), 'a break stands between the two jobs');
  assert.ok(text('de').includes('Apr. 2022 – heute'));
  assert.ok(text('en').includes('Apr 2022 – Present'));
  assert.ok(text('xx').includes('EXPERIENCE'), 'an unknown language falls back to English');
  for (const lang of Object.keys(LABELS)) {
    assert.deepEqual(readWrittenDate(monthYear(2022, 9, lang)), { year: 2022, month: 9 }, lang);
    assert.ok(Object.values(LABELS[lang]).every(Boolean), lang);
  }
  assert.equal(cvLanguage('PT_br'), 'pt');
});

test('the form never gets the lowest pay the user would take as its answer', () => {
  const answers = ApplyPackGenerator.generateScreeningAnswers({ candidate: {}, preferences: { salaryFloors: [{ amount: 2700, currency: 'EUR', period: 'month' }] } }, {});
  assert.match(answers.salaryExpectations, /upper part of the posting's range/);
  assert.doesNotMatch(answers.salaryExpectations, /enter 2,?700/);
});

test('the European service is asked for the region first, then wider, and goes on where it stopped', async () => {
  const { SEARCHES } = require('../../lib/discovery/sources');
  const plan = buildPlan({ titles: ['Lagerleiter'], countries: ['DE'], cities: ['München'] });
  const [query] = SEARCHES.eures.queries({ countries: ['DE'], cities: plan.cities, terms: ['Lagerleiter'] });
  assert.ok(query.regions.includes('DE21'));
  const asked = [];
  const { BaseAtsAdapter } = require('../../lib/discovery/ats/base-adapter');
  const original = BaseAtsAdapter.prototype.fetchWithRetry;
  BaseAtsAdapter.prototype.fetchWithRetry = async (url, { body }) => {
    const { locationCodes } = body;
    asked.push(locationCodes[0]);
    return { success: true, data: locationCodes[0] === 'de2' ? { numberRecords: 900, jvs: [{ id: '1', title: 'Lagerleiter', locationMap: { DE: ['DE212'] } }] } : { numberRecords: 0, jvs: [] } };
  };
  try {
    const first = await SEARCHES.eures.read(query);
    assert.deepEqual([...new Set(asked)], ['de21', 'de2']);
    assert.deepEqual(first.next.regions, ['de2'], 'the next pages come from the region that had results');
    assert.equal(matchPlace(first.jobs[0], plan).fit, 'yes');
  } finally {
    BaseAtsAdapter.prototype.fetchWithRetry = original;
  }
});
