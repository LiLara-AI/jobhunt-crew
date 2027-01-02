'use strict';

/**
 * A figure rounded down to keep a company's numbers private is still true, and a
 * long career gets a compact look with a line about each job.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');

const { checkFacts, repairDocument } = require('../../lib/honest-cv/fact-check');
const { normalizeTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
const { DocGenerator, recommendTemplate } = require('../../lib/honest-cv/doc-generator');
const { extractDocxOoxmlText } = require('../../lib/honest-cv/ats-audit');

const OMAR = {
  candidate: { name: 'Omar Nassar', currentTitle: 'Operations Manager', location: 'Muscat', phone: '+968 9000 3344', email: 'omar@example.org' },
  employers: [
    { id: 'e1', name: 'Falaj Rentals', title: 'Operations Manager', location: 'Muscat', startDate: '2021-03', isCurrent: true },
    { id: 'e2', name: 'Noor Clinics', title: 'Service Supervisor', location: 'Muscat', startDate: '2016-06', endDate: '2021-02' }
  ],
  claims: [
    ['e1', 'Works with 150 dealer partners on 16,000 listed vehicles and 1,500 monthly bookings.'],
    ['e1', 'Runs a rental fleet of 120 cars.'],
    ['e1', 'Cut the time to recover a car from 60 to 35 days.'],
    ['e1', 'New audits cut inventory leakage by 100,000 dollars a month.'],
    ['e1', 'Recovered 6.5 million rials of overdue payments.'],
    ['e1', 'Return tickets fell from 29 to five a week.'],
    ['e1', 'Dealers now answer a booking in 1.2 hours.'],
    ['e1', 'Raised vehicle checks to 100% and restored service on 20,000 monthly rides.'],
    ['e2', 'Booked appointments for 3 doctors.']
  ].map(([employerId, text], i) => ({ id: `C-0${i + 1}`, employerId, text, status: 'VERIFIED' }))
};
test('growth worked out from two percentages is the user\'s own figure', () => {
  const dossier = { candidate: {}, employers: [{ id: 'e', name: 'Blue Cars', title: 'Manager' }], claims: [{ id: 'C-01', employerId: 'e', status: 'VERIFIED', text: 'Increased CSAT from 55% to 71% in the first month.' }, { id: 'C-02', employerId: 'e', status: 'VERIFIED', text: 'Cut tickets to 29 a week.' }] };
  assert.deepEqual(checkFacts({ dossier, draft: 'Raised CSAT by 29% in the first month.' }).blocks, []);
});

const words = draft => checkFacts({ dossier: OMAR, draft }).blocks.map(b => `${b.kind}: ${b.words}`);

test('a figure rounded down, or told as a share or an order of size, passes', () => {
  for (const s of [
    'Works with 100+ dealer partners on 15,000+ listed vehicles and 1,000+ monthly bookings.',
    'Runs a rental fleet of 100+ cars.',
    'Runs a rental fleet of more than 100 cars.',
    'Works with over 100 dealer partners.',
    'Cut the time to recover a car by about 40%.',
    'Cut weekly return tickets by more than 80%.',
    'Dealers now answer a booking in under two hours.',
    'New audits cut inventory leakage by a six-figure sum a month.',
    'Recovered a seven-figure sum of overdue payments.',
    'Recovered multi-million rials of overdue payments.',
    'إدارة أسطول تأجير يضم أكثر من 100 سيارة.',
    'إدارة أسطول تأجير يضم +100 سيارة.'
  ]) assert.deepEqual(words(s), [], s);
});

test('a figure rounded up, or borrowed from something else, is still refused', () => {
  for (const s of [
    'Works with 200+ dealer partners.',
    'Works on 18,000+ listed vehicles.',
    'Runs a rental fleet of 130+ cars.',
    'Runs a rental fleet of more than 500 cars.',
    'Managed 100+ nurses.',
    'Cut the time to recover a car by about 60%.',
    'Cut weekly return tickets by more than 90%.',
    'Dealers now answer a booking in under one hour and 30+ dealers joined.',
    'New audits cut inventory leakage by a seven-figure sum a month.',
    'Recovered an eight-figure sum of overdue payments.',
    'New audits cut multi-million inventory leakage.'
  ]) assert.ok(words(s).some(w => w.startsWith('number')), s);
});

// ---------------------------------------------------------------------------
// The look for a long career
// ---------------------------------------------------------------------------

const bulletsFor = (n, j) => Array.from({ length: n }, (_, i) => `Kept branch ${'ABCDEFGH'[j]} open on public holidays and wrote rota number ${'one two three four five'.split(' ')[i]} for the front desk staff.`);
const LONG_CV = normalizeTailoredCvDocument({
  schemaVersion: '1.0', language: 'en', template: 'auto', skillsFirst: true,
  candidate: { name: 'Omar "Sam" Nassar', headline: 'Operations Leader' },
  summary: { text: 'Operations leader for rental fleets.' },
  sections: [{ heading: 'Selected results', before: 'experience', items: [{ lead: 'Process efficiency', text: 'Halved idle cost.' }, 'Opened a second yard.'] }],
  experience: Array.from({ length: 5 }, (_, j) => ({
    employer: `Firm ${'ABCDEFGH'[j]}`, title: 'Operations Manager', location: 'Muscat', startDate: `${2020 - j * 2}-03`, endDate: `${2022 - j * 2}-02`,
    intro: `Rental firm ${'ABCDEFGH'[j]}. Led the yard team.`, bullets: bulletsFor(5, j)
  })),
  skillGroups: [{ category: 'Operations', items: ['Scheduling', 'Audits'] }],
  education: ['BSc Business, 2009']
}, {});
const entry = (buf, name) => {
  for (let at = 0; buf.readUInt32LE(at) === 0x04034b50;) {
    const [size, nameLen, extra] = [buf.readUInt32LE(at + 18), buf.readUInt16LE(at + 26), buf.readUInt16LE(at + 28)];
    const start = at + 30 + nameLen + extra;
    if (buf.toString('utf8', at + 30, at + 30 + nameLen) === name) return (buf.readUInt16LE(at + 8) === 8 ? zlib.inflateRawSync(buf.subarray(start, start + size)) : buf.subarray(start, start + size)).toString('utf8');
    at = start + size;
  }
  throw new Error(`${name} is not in the file`);
};

test('a long career picks the compact look by itself, a short one does not', () => {
  assert.equal(recommendTemplate({ dossier: LONG_CV }).template, 'long-career');
  assert.equal(recommendTemplate({ dossier: { ...LONG_CV, experience: LONG_CV.experience.slice(0, 3) } }).template, 'executive-modern');
  assert.equal(recommendTemplate({ dossier: LONG_CV, language: 'ar' }).template, 'arabic-rtl');
});

test('both files carry the line about the job, bold labels, results before skills and the page number', () => {
  const html = DocGenerator.generateCvHtml(LONG_CV, { template: 'auto' });
  assert.match(html, /<strong class="lead">Process efficiency:<\/strong> Halved idle cost\./);
  assert.match(html, /<p class="intro">Rental firm A\. Led the yard team\.<\/p>/);
  assert.match(html, /<strong class="lead">Operations Manager<\/strong> <span class="beside">Firm A/);
  assert.match(html, /<p class="meta">Mar 2020 – Feb 2022 <span class="beside">Muscat<\/span><\/p>/);
  assert.doesNotMatch(html, /@bottom-right/, 'in a PDF a page line lands in the middle of a job');
  assert.match(DocGenerator.generateCvHtml(LONG_CV, { template: 'auto', pages: 3 }), /@bottom-right\{content:"Omar \\22 Sam\\22  Nassar" " \| " counter\(page\)/);
  assert.ok(html.indexOf('Selected results') < html.indexOf('Scheduling'));
  const docx = DocGenerator.generateCvDocx(LONG_CV, { template: 'auto' });
  const text = extractDocxOoxmlText(docx);
  for (const s of ['Process efficiency: Halved idle cost.', 'Rental firm A. Led the yard team.', 'Operations Manager | Firm A', 'Mar 2020 – Feb 2022 | Muscat']) assert.ok(text.includes(s), s);
  assert.match(entry(docx, 'word/document.xml'), /<w:footerReference w:type="default" r:id="rIdFooter"\/>/);
  assert.match(entry(docx, 'word/footer1.xml'), /Omar &quot;Sam&quot; Nassar \| <\/w:t>.*PAGE/s);
});

test('the other looks keep their shape and show the line about the job too', () => {
  const docx = DocGenerator.generateCvDocx(LONG_CV, { template: 'executive-modern' });
  assert.ok(extractDocxOoxmlText(docx).includes('Rental firm A. Led the yard team.'));
  assert.ok(!entry(docx, 'word/document.xml').includes('footerReference'));
  assert.match(DocGenerator.generateCvHtml(LONG_CV, { template: 'executive-modern' }), /role-date">Mar 2020 – Feb 2022</);
});

test('the line about the job is checked, and only its wrong sentence is taken out', () => {
  const draft = normalizeTailoredCvDocument({
    schemaVersion: '1.0', language: 'en', summary: { text: '' },
    experience: [{ employer: 'Falaj Rentals', title: 'Operations Manager', startDate: '2021-03', isCurrent: true, intro: 'Runs a rental fleet of 100+ cars. Led 40 drivers.', bullets: ['Works with 100+ dealer partners.'] }]
  }, OMAR, { preserveUnconfirmed: true });
  const { blocks } = checkFacts({ dossier: OMAR, draft });
  assert.ok(blocks.some(b => b.words === '40'));
  assert.ok(blocks.every(b => b.where === 'experience[0].intro' && b.part === 1));
  const fixed = repairDocument(draft, blocks, OMAR);
  assert.equal(fixed.experience[0].intro, 'Runs a rental fleet of 100+ cars.');
  assert.equal(fixed.experience[0].bullets.length, 1);
});

test('the same long CV takes no more pages in the compact look', { skip: DocGenerator.findBrowserExecutable() ? false : 'needs Chrome or Edge' }, () => {
  const compact = DocGenerator.fitCv(LONG_CV, { template: 'long-career' });
  const roomy = DocGenerator.fitCv(LONG_CV, { template: 'executive-modern' });
  assert.ok(compact.pages <= roomy.pages, `${compact.pages} against ${roomy.pages}`);
});
