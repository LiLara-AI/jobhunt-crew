'use strict';

/**
 * v0.8.1 CV writing: the files always arrive, only invented facts are taken
 * out, true sentences pass, months and breaks are kept, and pages are balanced.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { checkFacts, repairText } = require('../../lib/honest-cv/fact-check');
const { normalizeTailoredCvDocument, documentFromDossier } = require('../../lib/honest-cv/cv-document');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
const { CareerDossier } = require('../../lib/honest-cv/dossier');
const { extractDocxOoxmlText } = require('../../lib/honest-cv/ats-audit');
const { McpServer } = require('../../lib/mcp/server');

const LINA = {
  candidate: { name: 'Lina Barakat', currentTitle: 'Front Desk Agent', location: 'Muscat', phone: '+968 9000 1122', email: 'lina@example.org' },
  employers: [
    { id: 'e1', name: 'Palm Bay Hotel', title: 'Front Desk Agent', location: 'Muscat', startDate: '2021-03', isCurrent: true },
    { id: 'e2', name: 'Noor Clinics', title: 'Receptionist', location: 'Muscat', startDate: '2018-06', endDate: '2020-01' },
    { id: 'e3', name: 'Noor Clinics', title: 'Archive Clerk', location: 'Muscat', startDate: '2016-06', endDate: '2018-05' }
  ],
  claims: [
    ['e1', 'Check in about 90 guests a shift at the Muscat property.'],
    ['e1', 'I helped the team cut average waiting time from 9 minutes to 4 minutes in 2024 by testing macros.'],
    ['e1', 'Trained 6 new agents on Dynamics 365.'],
    ['e1', 'Guest satisfaction rose to 92% in 2023.'],
    ['e2', 'Booked appointments for 3 doctors.'],
    ['e2', 'Moved the paper diary to Excel; no experience with SAP.'],
    ['e3', 'Scanned 11,000 patient files.']
  ].map(([employerId, text], i) => ({ id: `C-0${i + 1}`, employerId, text, status: 'VERIFIED' })),
  degrees: [{ degree: 'BA English Literature', institution: 'Sultan Qaboos University', year: 2016 }],
  certifications: [
    { name: 'Lean Six Sigma Yellow Belt', issuer: 'IASSC', year: 2022 },
    { name: 'IELTS 6.5', year: 2023 },
    { name: 'PMP', note: 'studying for it, exam planned for 2027' },
    { name: 'CPIM Part 1', issuer: 'ASCM', year: 2024, note: 'part 2 not taken yet' }
  ],
  skills: ['Excel', 'Power BI', 'IFRS 9/15/16'],
  gaps: [{ from: '2020-02', to: '2021-02', note: 'caring for a parent' }],
  preferences: { languages: [{ name: 'Arabic', level: 'native' }, { name: 'English', level: 'B2' }, { name: 'French', level: 'basic' }], noticePeriod: '2 months' }
};
const JOB = { company: 'Majd Bank', title: 'Senior Guest Relations Officer', location: 'Riyadh', description: 'We need 5 years of experience, Salesforce, and a PMP. Our 40 branches are busy.' };
const check = draft => checkFacts({ dossier: LINA, draft, job: JOB });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v081-cv-'));

test('true sentences pass, however they are worded', () => {
  for (const s of [
    'Helped the team cut average waiting time from 9 to 4 minutes in 2024 by testing macros.',
    'Helped cut average waiting time by 56% in 2024.',
    'Available after a notice period of 2 months.',
    'Notice period: 60 days.',
    'IELTS 6.5 and Lean Six Sigma Yellow Belt.',
    'Working knowledge of IFRS 9, IFRS 15 and IFRS 16.',
    'Trained six new agents on Microsoft Dynamics 365.',
    'Checks in around 90 guests a shift.',
    'CPIM Part 1, ASCM, 2024',
    'Currently studying for the PMP, with the exam planned for 2027.',
    'Took a career break from February 2020 to February 2021 to care for a parent.',
    'I have not used Salesforce, but I learned Dynamics 365 on the job.',
    'BA in English Literature, Sultan Qaboos University, 2016.',
    'The role at Majd Bank brings the two together.',
    'I am applying for the Senior Guest Relations Officer role at Majd Bank.',
    'Your 40 branches need people who stay calm.',
    'More than five years on a hotel front desk.',
    'Speaks Arabic (native) and English (B2).',
    'درّبت 6 موظفين جدد على Dynamics 365.',
    'خمس سنوات في الاستقبال الفندقي.'
  ]) {
    const { blocks } = check(s);
    assert.deepEqual(blocks.map(b => `${b.kind}: ${b.words}`), [], s);
  }
});

test('an invented employer, title, date, number, tool, licence or certificate is named and explained', () => {
  for (const [kind, words, s] of [
    ['number', /3 minutes/, 'Cut average waiting time from 9 to 3 minutes.'],
    ['number', /16/, 'Trained 16 new agents.'],
    ['number', /98%/, 'Guest satisfaction rose to 98%.'],
    ['date', /2019/, 'Joined Palm Bay Hotel in March 2019.'],
    ['number', /nine|9/, 'I spent nine years at Palm Bay Hotel.'],
    ['tool', /salesforce/i, 'Trained 6 new agents on Salesforce.'],
    ['tool', /sap/i, 'Used SAP daily.'],
    ['title', /manager/i, 'As Front Desk Manager, checked in 90 guests a shift.'],
    ['title', /director/i, 'Front desk director with five years of experience.'],
    ['title', /مديرة/, 'مديرة استقبال بخبرة خمس سنوات.'],
    ['certificate', /pmp/i, 'PMP certified professional.'],
    ['certificate', /CPIM/i, 'Holds the full CPIM certification.'],
    ['certificate', /green belt/i, 'Lean Six Sigma Green Belt.'],
    ['certificate', /certified/i, 'Certified in Dynamics 365.'],
    ['certificate', /master/i, 'Holds a Master\'s degree in linguistics.'],
    ['employer', /Air/, 'Previously worked at Gulf Air.'],
    ['employer', /Mercury/, 'Ran events for clients including Mercury Events.']
  ]) {
    const { blocks } = check(s);
    const hit = blocks.find(b => b.kind === kind && words.test(b.words));
    assert.ok(hit, `${s} -> ${JSON.stringify(blocks.map(b => [b.kind, b.words]))}`);
    assert.ok(hit.fix.length > 10, 'every block says how to correct it');
  }
  assert.match(check('Trained 16 new agents.').blocks[0].yours, /Trained 6 new agents/);
});

test('how the user words their own career is never questioned', () => {
  for (const s of [
    'Operations leader with five years on a hotel front desk.',
    'Senior front desk professional with five years of experience.',
    'Front office leader, hospitality and healthcare.',
    'Led the drive that cut waiting time from 9 to 4 minutes.',
    'Cut waiting time from 9 to 4 minutes by testing macros.',
    'Built and led the training of 6 new agents across the hotel.',
    'Turned guest satisfaction into a team habit and lifted it to 92%.'
  ]) {
    const { blocks, warnings } = check(s);
    assert.deepEqual([...blocks, ...warnings].map(b => `${b.kind}: ${b.words}`), [], s);
  }
});

test('a raised language level and a result told the wrong way round are small notes', () => {
  for (const [kind, s] of [
    ['direction', 'Increased average waiting time from 9 minutes to 4 minutes in 2024.'],
    ['language', 'Fluent in French.']
  ]) {
    const { blocks, warnings } = check(s);
    assert.deepEqual(blocks, [], s);
    assert.ok(warnings.some(w => w.kind === kind), `${s} -> ${JSON.stringify(warnings.map(w => [w.kind, w.words]))}`);
  }
});

test('two jobs at one employer do not contradict each other, and a figure stays with its employer', () => {
  const doc = {
    schemaVersion: '1.0', candidate: { headline: 'Front Desk Agent' }, summary: { text: '' },
    experience: [
      { employer: 'Noor Clinics', title: 'Receptionist', startDate: '2018-06', endDate: '2020-01', bullets: ['Booked appointments for 3 doctors.', 'Checked in about 90 guests a shift.'] },
      { employer: 'Noor Clinics', title: 'Archive Clerk', startDate: '2016-06', endDate: '2018-05', bullets: ['Scanned 11,000 patient files.'] }
    ]
  };
  const { blocks } = check(normalizeTailoredCvDocument(doc, LINA, { preserveUnconfirmed: true }));
  assert.equal(blocks.length, 1, JSON.stringify(blocks));
  assert.match(blocks[0].fix, /belongs to Palm Bay Hotel/);
});

test('facts from the chat count, and polite letter lines claim nothing', () => {
  const s = 'I also ran the night desk alone for 14 weekends.';
  assert.equal(checkFacts({ dossier: LINA, draft: s, job: JOB }).ok, false);
  assert.equal(checkFacts({ dossier: LINA, draft: s, job: JOB, facts: ['I ran the night desk alone for 14 weekends'] }).ok, true);
  assert.deepEqual(check('I would welcome the chance to meet you and talk about the desk.').warnings, []);
});

test('repairText removes only the sentence that was never said', () => {
  const text = 'Dear hiring team,\n\nI trained 6 new agents. I hold a PMP. I live in Muscat.';
  const { blocks } = check(text);
  assert.equal(repairText(text, blocks), 'Dear hiring team,\n\nI trained 6 new agents. I live in Muscat.');
});

test('the pack always delivers its files as drafted, without open questions, and says what would make them stronger', async () => {
  const ws = tmp();
  try {
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(LINA), 'utf8');
    const server = new McpServer({ workspace: ws });
    const pack = await server.callTool('crew_apply_pack', {
      details: true, company: 'Majd Bank', role_title: 'Guest Relations', job_description: JOB.description,
      tailored_cv: {
        schemaVersion: '1.0', candidate: { headline: 'Front Desk Manager' }, summary: { text: 'Front desk agent in a Muscat hotel [C-01].' },
        experience: [
          { employer: 'Palm Bay Hotel', title: 'Front Desk Agent', startDate: '2021-03', isCurrent: true, bullets: ['Trained 6 new agents on Dynamics 365 [C-03].', 'Raised revenue by 40%.'] },
          { employer: 'Gulf Air', title: 'Agent', startDate: '2015', bullets: ['Sold tickets.'] },
          { employer: 'Noor Clinics', title: 'Receptionist', startDate: '2018-06', endDate: '2020-01', bullets: ['Booked appointments for 3 doctors.'] }
        ],
        skillGroups: [{ category: 'Tools', items: ['Excel', 'Salesforce'] }]
      },
      cover_letter_text: 'Dear hiring team,\n\nI trained 6 new agents.\n\nI hold a PMP.\n\nI know SAP [CONFIRM].\n\nLina Barakat',
      notes: { emphasis: ['Training'], gaps: ['Salesforce'], questions: ['Why a bank?'] }
    });
    assert.deepEqual(Object.keys(pack.files).sort(), ['CV.docx', 'CV.pdf', 'Letter.docx', 'Letter.pdf', 'notes.md']);
    assert.equal(path.basename(pack.dir), 'Majd-Bank-Guest-Relations');
    assert.equal(pack.status, 'ready-with-fixes');
    const cv = extractDocxOoxmlText(fs.readFileSync(pack.files['CV.docx']));
    assert.match(cv, /Gulf Air/);
    assert.match(cv, /Salesforce/);
    assert.doesNotMatch(cv, /\[C-/);
    for (const words of [/Gulf Air/, /40%/, /salesforce/i, /PMP/i]) assert.ok(pack.notSaid.some(n => words.test(n.words)), String(words));
    assert.ok(pack.improve.length > 0 && pack.improve.length <= 6 && pack.improve.every(i => i.where && i.words && i.tip));
    assert.match(cv, /Career break: caring for a parent/);
    assert.ok(cv.indexOf('Palm Bay') < cv.indexOf('Career break') && cv.indexOf('Career break') < cv.indexOf('Noor Clinics'), 'the break stands in its place in time');
    const letter = extractDocxOoxmlText(fs.readFileSync(pack.files['Letter.docx']));
    assert.match(letter, /trained 6 new agents/);
    assert.doesNotMatch(letter, /SAP|CONFIRM/, 'an open question is never printed');
    assert.match(fs.readFileSync(pack.files['notes.md'], 'utf8'), /Honest gaps\n- Salesforce[\s\S]*Why a bank\?/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('months, breaks and the shared preferences survive saving, and [] hides a break', () => {
  const saved = JSON.parse(CareerDossier.fromJson(LINA).toJson());
  assert.equal(saved.employers[0].startDate, '2021-03');
  assert.equal(saved.employers[0].startYear, 2021);
  assert.deepEqual(saved.gaps, LINA.gaps);
  assert.equal(saved.preferences.noticePeriod, '2 months');
  assert.equal(saved.preferences.languages.length, 3);
  assert.match(CareerDossier.fromJson(LINA).toMarkdown(), /2018-06 – 2020-01/);
  assert.equal(ApplyPackGenerator.generateScreeningAnswers(LINA, JOB).noticePeriod, '2 months');

  const text = DocGenerator.generatePlainTextAts(documentFromDossier(LINA));
  assert.match(text, /Jun 2018 – Jan 2020/);
  assert.match(text, /Career break: caring for a parent \| Feb 2020 – Feb 2021/);
  const named = normalizeTailoredCvDocument({ ...documentFromDossier(LINA), gaps: [{ ...LINA.gaps[0], label: 'Family care' }] }, LINA);
  assert.match(DocGenerator.generatePlainTextAts(named), /Family care: caring for a parent/);
  const hidden = normalizeTailoredCvDocument({ ...documentFromDossier(LINA), gaps: [] }, LINA);
  assert.doesNotMatch(DocGenerator.generatePlainTextAts(hidden), /Career break/);
});

test('an extra section can stand before the experience, and Arabic keeps its own labels', () => {
  const doc = normalizeTailoredCvDocument({ ...documentFromDossier(LINA), sections: [{ heading: 'Hotel projects', before: 'experience', items: ['Trained 6 new agents.'] }] }, LINA);
  const text = DocGenerator.generatePlainTextAts(doc);
  assert.ok(text.indexOf('HOTEL PROJECTS') < text.indexOf('EXPERIENCE'));
  const html = DocGenerator.generateCvHtml(documentFromDossier({ candidate: { name: 'سارة' }, employers: [{ id: 'e', name: 'دار النخيل', title: 'أمينة مكتبة', startDate: '2022-04', isCurrent: true }], claims: [], skills: ['الفهرسة', 'الأرشفة'] }, { language: 'ar' }), { language: 'ar' });
  assert.match(html, /الفهرسة، الأرشفة/);
  assert.doesNotMatch(html, /Core Skills/);
  assert.match(html, /أبريل <bdi dir="ltr">2022<\/bdi> – حتى الآن/, 'the open end of a period stays outside the left-to-right run');
});

test('pages are balanced: a short CV is one page and nothing trails onto a nearly empty one', { skip: DocGenerator.findBrowserExecutable() ? false : 'needs Chrome or Edge' }, () => {
  const doc = documentFromDossier(LINA);
  const short = DocGenerator.fitCv(doc, { template: 'executive-modern' });
  assert.equal(short.pages, 1);
  // Natural height a little over one page is drawn in instead of leaving a stub on page two.
  const long = { ...doc, experience: doc.experience.map((e, i) => ({ ...e, bullets: Array.from({ length: i === 0 ? 24 : 5 }, () => ({ text: 'Checked in about 90 guests a shift at the Muscat property.', claimIds: [] })) })) };
  const fitted = DocGenerator.fitCv(long, { template: 'executive-modern' });
  assert.ok(fitted.pages === 1 || fitted.lastPageFill > 0.3, JSON.stringify([fitted.pages, fitted.lastPageFill]));
});
