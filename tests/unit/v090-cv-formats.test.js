'use strict';

// The format of a CV follows the career: look, pages, order, room for each job, and suggestions that fit the level.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chooseFormat } = require('../../lib/honest-cv/cv-format');
const { DocGenerator, CV_TEMPLATES, recommendTemplate, buildDocxXml, exportDocumentsWithCache } = require('../../lib/honest-cv/doc-generator');
const { normalizeTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
const { findWeakSpots } = require('../../lib/honest-cv/cv-strength');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { runAtsRoundTrip } = require('../../lib/honest-cv/ats-audit');

const YEAR = new Date().getFullYear();
const job = (title, employer, from, to, bullets = ['Did the work well.', 'Kept the records.']) =>
  ({ title, employer, location: 'Town', startDate: `${from}-01`, ...(to ? { endDate: `${to}-12` } : { isCurrent: true }), bullets });
const cv = (language, headline, experience, more = {}) => ({ schemaVersion: '1.0', language, candidate: { name: 'Ada Example', headline }, summary: { text: 'A short summary.' }, experience, ...more });
const before = (f, a, b) => f.order.indexOf(a) < f.order.indexOf(b);

test('people at different points of a career get a look, an order and a length of their own', () => {
  const student = chooseFormat(cv('en', 'Biology student', [job('Lab assistant, part-time', 'College', YEAR - 2, YEAR - 1)], { education: [`BSc Biology, expected ${YEAR + 1}`], sections: [{ heading: 'Projects', items: ['Pond survey.'] }] }), { title: 'Junior analyst', location: 'Boston, USA' });
  assert.deepEqual([student.look, student.level, student.pages.max, student.pageSize], ['first-job', 'first-job', 1, 'Letter']);
  assert.ok(before(student, 'education', 'experience') && before(student, 'projects', 'experience'));

  const fitter = chooseFormat(cv('de', 'Mechatroniker', [job('Mechatroniker', 'Werk A', YEAR - 6, null)], { certifications: ['Staplerschein'] }), { title: 'Mechatroniker', location: 'Köln, Deutschland' });
  assert.deepEqual([fitter.look, fitter.field, fitter.pageSize], ['hands-on', 'trade', 'A4']);
  assert.ok(before(fitter, 'certifications', 'experience'));

  const coder = chooseFormat(cv('en', 'Backend developer', [job('Backend Developer', 'Pay Ltd', YEAR - 5, null)]), { title: 'Backend Developer', location: 'Leeds, United Kingdom' });
  assert.deepEqual([coder.look, coder.level], ['jake-engineering', 'specialist']);
  assert.ok(before(coder, 'skills', 'experience') && before(coder, 'experience', 'projects'));

  const lead = chooseFormat(cv('fr', 'Responsable de magasin', [job('Responsable de magasin', 'Maison B', YEAR - 9, null), job('Vendeuse', 'Maison C', YEAR - 16, YEAR - 10)]), { title: 'Responsable de magasin', location: 'Lyon, France' });
  assert.deepEqual([lead.look, lead.level, lead.pages.min, lead.pages.max], ['executive-modern', 'manager', 2, 2]);

  const chief = chooseFormat(cv('en', 'Chief Financial Officer', [job('Chief Financial Officer', 'Group D', YEAR - 9, null), job('Finance Director', 'Group E', YEAR - 22, YEAR - 10)]), { title: 'CFO', location: 'Dubai, UAE' });
  assert.deepEqual([chief.look, chief.level, chief.pages.max], ['board-brief', 'executive', 3]);

  const researcher = chooseFormat(cv('en', 'Postdoctoral researcher', [job('Research Fellow', 'University F', YEAR - 5, null)], { sections: [{ heading: 'Publications', items: ['Example A. A paper.'] }] }), { title: 'Lecturer', location: 'Oxford, United Kingdom' });
  assert.deepEqual([researcher.look, researcher.pages.max], ['academic-medical', null]);

  const changer = chooseFormat(cv('en', 'Primary teacher, moving into event production', [job('Primary Teacher', 'School G', YEAR - 8, null)]), { title: 'Event producer', location: 'Dublin, Ireland' });
  assert.ok(before(changer, 'skills', 'experience'));
  assert.match(changer.reason, /moving from teaching/);

  const promoted = chooseFormat(cv('en', 'Waiter', [job('Waiter', 'Cafe H', YEAR - 3, null)]), { title: 'Restaurant supervisor' });
  assert.equal(promoted.look, 'hands-on', 'a step up is no change of field');
  assert.notEqual(chooseFormat(cv('fr', 'Chef de projet', [job('Chef de projet', 'Agence', YEAR - 5, null)]), { title: 'Chef de projet' }).field, 'trade');

  const freelancer = chooseFormat(cv('en', 'Photographer', [job('Freelance photographer', 'Own studio', YEAR - 7, null)]), { title: 'Photographer', location: 'Madrid, Spain' });
  assert.ok(before(freelancer, 'projects', 'experience'));
});

test('Arabic keeps its own layout and takes the order of the career', () => {
  const nurse = chooseFormat(cv('ar', 'أخصائية تمريض', [job('ممرضة', 'مستشفى أ', YEAR - 6, null)], { certifications: ['ترخيص مزاولة المهنة'] }), { title: 'ممرضة عناية مركزة', location: 'الرياض، السعودية' });
  assert.deepEqual([nurse.template, nurse.look, nurse.field], ['arabic-rtl', 'hands-on', 'health']);
  assert.ok(before(nurse, 'certifications', 'experience'));
  assert.equal(nurse.headings.certifications, 'التراخيص والشهادات');
  const manager = chooseFormat(cv('ar', 'مدير عمليات', [job('مدير العمليات', 'شركة ب', YEAR - 16, null)]), { title: 'مدير عمليات' });
  assert.deepEqual([manager.template, manager.look, manager.level], ['arabic-rtl', 'executive-modern', 'manager']);
});

test('a title alone does not make a leader, and real teams do', () => {
  const f = (title, bullets) => chooseFormat(cv('en', title, [job(title, 'Firm', YEAR - 6, null, bullets)]), { title }).level;
  assert.equal(f('Product Manager'), 'specialist');
  assert.equal(f('Product Manager', ['Led 14 people in two countries.']), 'manager');
  assert.equal(f('Lead generation specialist'), 'specialist');
  assert.equal(f('Managing Director'), 'executive');
  assert.equal(f('Executive Assistant'), 'specialist');
});

test('overlapping jobs count once, and jobs beside study do not count as years', () => {
  const two = chooseFormat(cv('en', 'Cook', [job('Cook', 'A', YEAR - 4, YEAR - 1), job('Cook', 'B', YEAR - 4, YEAR - 1)]), {});
  assert.equal(two.years, 4);
  const side = chooseFormat(cv('en', 'Graduate', [job('Barista, part-time', 'C', YEAR - 5, YEAR - 2)], { education: ['BA History, 2024'] }), {});
  assert.deepEqual([side.years, side.level], [0, 'first-job']);
});

test('new and fitting jobs get the room, old ones one line', () => {
  const f = chooseFormat(cv('en', 'Operations manager', [job('Operations Manager', 'A', YEAR - 4, null), job('Area Manager', 'B', YEAR - 9, YEAR - 5), job('Clerk', 'C', YEAR - 14, YEAR - 10), job('Receptionist', 'D', YEAR - 22, YEAR - 18)]), { title: 'Operations manager', description: 'Operations of ten branches.' });
  const room = f.jobs.map(j => j.bullets);
  assert.ok(room[0] >= 4 && room[1] < room[0] && room[2] < room[1], room.join());
  assert.equal(room[3], 0);
});

test('the wish of the user wins, and the strictest page limit holds', () => {
  const doc = cv('en', 'Nurse', [job('Nurse', 'A', YEAR - 12, null)]);
  const f = chooseFormat(doc, { title: 'Nurse' }, { template: 'harvard-classic', pageSize: 'Letter', order: ['summary', 'experience'], pages: 1, level: 'manager' });
  assert.deepEqual([f.template, f.pageSize, f.order, f.pages.max, f.level], ['harvard-classic', 'Letter', ['summary', 'experience'], 1, 'manager']);
  assert.match(f.reason, /^One page, as you asked, in the order you asked for/);
  assert.equal(chooseFormat(doc, {}, { statedPageLimit: 1, pages: 3 }).pages.max, 1);
});

test('nothing known still gives a sound format, and odd input does not throw', () => {
  for (const p of [undefined, null, {}, { experience: [null] }, { employers: [{ name: 'X' }], candidate: null }]) assert.ok(CV_TEMPLATES[chooseFormat(p, null).template]);
  assert.equal(recommendTemplate({}).template, 'executive-modern');
  const started = Date.now();
  chooseFormat(cv('en', 'manager '.repeat(5000), [job('chief '.repeat(5000), 'A', YEAR - 3, null, ['led '.repeat(20000)])]), { title: 'x'.repeat(50000), description: 'team of '.repeat(20000) });
  assert.ok(Date.now() - started < 3000, 'long input stays quick');
});

const LEADER = {
  ...cv('fr', 'Responsable', [{ ...job('Responsable', 'Maison B', YEAR - 5, null), intro: 'Magasin de 20 personnes.' }, job('Vendeur', 'Maison C', YEAR - 12, YEAR - 6, []), job('Caissier', 'Maison D', YEAR - 15, YEAR - 13, [])]),
  sections: [{ heading: 'Projets', items: ['Ouverture en onze semaines.'] }, { heading: 'Résultats', before: 'experience', items: [{ lead: 'Équipe', text: 'Turnover divisé par deux.' }] }],
  skillGroups: [{ category: 'Gestion', items: ['Plannings'] }], order: ['summary', 'skills', 'results', 'experience', 'projects']
};

test('the order reaches every file, early jobs stand in one line, and French keeps its space before a colon', () => {
  const doc = normalizeTailoredCvDocument(LEADER, {});
  const html = DocGenerator.generateCvHtml(doc, { template: 'executive-modern' });
  const places = ['Compétences', 'Résultats', 'Expérience professionnelle', 'Projets'].map(h => html.indexOf(`<h2>${h}`));
  assert.ok(places.every((p, i) => p > 0 && (i === 0 || p > places[i - 1])), places.join());
  assert.match(html, /<p class="jobline"><strong class="lead">Vendeur<\/strong>, Maison C, Town <span class="beside role-date">janv\. \d{4} – déc\. \d{4}<\/span><\/p>/);
  assert.match(html, /<strong class="lead">Équipe\u00a0:<\/strong> Turnover/);
  assert.match(html, /<strong>Gestion\u00a0:<\/strong> Plannings/);
  const text = DocGenerator.generatePlainTextAts(doc, {});
  assert.ok(text.indexOf('COMPÉTENCES') < text.indexOf('RÉSULTATS') && text.indexOf('EXPÉRIENCE') < text.indexOf('PROJETS'));
});

test('English phrases, phone numbers and the full stop keep their place in an Arabic CV', () => {
  const doc = normalizeTailoredCvDocument({ ...cv('ar', 'محلل', [job('محلل', 'شركة ج', YEAR - 3, null, ['إعداد التقارير في Power BI.'])]), certifications: ['Lean Six Sigma Green Belt، 2018'] }, { candidate: { name: 'سمير', phone: '+966 55 555 0100' } });
  const html = DocGenerator.generateCvHtml(doc, { language: 'ar' });
  assert.match(html, /<bdi dir="ltr">Lean Six Sigma Green Belt<\/bdi>، <bdi dir="ltr">2018<\/bdi>/);
  assert.match(html, /<bdi dir="ltr">Power BI<\/bdi>\./);
  assert.match(html, /<bdi dir="ltr">\+966 55 555 0100<\/bdi>/);
  assert.match(buildDocxXml('شهادة Lean Six Sigma', true), /<w:rtl w:val="0"\/>[^>]*>[^>]*><w:t>Lean Six Sigma<\/w:t>|Lean Six Sigma<\/w:t>/);
});

test('links in the contact line work and show no technical prefix', () => {
  const doc = normalizeTailoredCvDocument(cv('en', 'Designer', []), { candidate: { name: 'Ada', email: 'ada@example.org', website: 'https://www.ada.example.org/' } });
  const html = DocGenerator.generateCvHtml(doc, {});
  assert.match(html, /<a href="mailto:ada@example\.org">ada@example\.org<\/a> \| <a href="https:\/\/www\.ada\.example\.org\/">ada\.example\.org<\/a>/);
});

test('an applicant system reads name, jobs and dates in order from every look', async () => {
  const doc = normalizeTailoredCvDocument(cv('en', 'Operations manager', [job('Operations Manager', 'Alpha Rentals', YEAR - 5, null), job('Area Manager', 'Beta Transport', YEAR - 10, YEAR - 6)]), { candidate: { name: 'Ada Example', email: 'ada@example.org' } });
  for (const template of Object.keys(CV_TEMPLATES).filter(id => id !== 'arabic-rtl')) {
    for (const [format, file] of [['html', Buffer.from(DocGenerator.generateCvHtml(doc, { template }))], ['docx', DocGenerator.generateCvDocx(doc, { template })]]) {
      const read = await runAtsRoundTrip(file, doc, { format });
      assert.equal(read.allCriticalRecalled, true, `${template} ${format}`);
    }
  }
});

test('suggestions fit the level', () => {
  const tips = (doc, more) => findWeakSpots(normalizeTailoredCvDocument(doc, {}), more).map(t => t.tip).join('\n');
  const thin = ['Helped at events.', 'Wrote posts.', 'Sorted files.', 'Took calls.'];
  const student = tips(cv('en', 'Student', [job('Volunteer', 'Club', YEAR - 1, null, thin)], { education: [`BA, expected ${YEAR + 1}`] }));
  assert.match(student, /study, projects, clubs/);
  assert.doesNotMatch(student, /people and sites|budget|team size|revenue/);
  const boss = tips(cv('en', 'Managing Director', [job('Managing Director', 'Group', YEAR - 12, null, thin)]));
  assert.match(boss, /revenue or budget/);
  assert.doesNotMatch(tips(cv('en', 'Head Chef', [job('Head Chef', 'Hotel', YEAR - 8, null, ['Led 14 cooks across three kitchens.'])])), /how big this job is/);
  assert.match(tips(cv('en', 'Registered nurse', [job('Nurse', 'Ward', YEAR - 5, null)])), /licence and certificates first/);
  assert.match(tips(cv('en', 'Operations manager', [job('Operations Manager', 'A', YEAR - 3, null), job('Clerk', 'B', YEAR - 24, YEAR - 20, ['One.', 'Two.', 'Three.'])])), /One short line each/);
  assert.match(tips(cv('en', 'Cook', [job('Cook', 'A', YEAR - 13, null)]), { pages: 2, lastPageFill: 0.1 }), /only a few lines/);
});

test('the pack prints the chosen format, explains it, and keeps a wish', { skip: DocGenerator.findBrowserExecutable() ? false : 'needs Chrome or Edge' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-format-'));
  try {
    const dossier = { candidate: { name: 'Ada Example', email: 'ada@example.org', location: 'Boston, USA' }, claims: [] };
    const draft = cv('en', 'Operations manager', [job('Operations Manager', 'Alpha Rentals', YEAR - 5, null)]);
    const pack = ApplyPackGenerator.writeApplyPack(dir, 'Alpha', 'Operations manager', { dossier, tailoredCv: draft });
    assert.deepEqual([pack.format.template, pack.format.pageSize, pack.format.level, pack.pages], ['executive-modern', 'Letter', 'manager', 1]);
    assert.match(pack.format.reason, /^One page with .+ because .+\.$/);
    assert.match(fs.readFileSync(pack.files['CV.pdf']).toString('latin1'), /MediaBox\s*\[\s*0 0 612(?:\.\d+)? 792/);
    const wished = ApplyPackGenerator.writeApplyPack(dir, 'Beta', 'Operations manager', { dossier: { ...dossier, preferredCvTemplate: 'harvard-classic' }, tailoredCv: { ...draft, pages: 1 } });
    assert.equal(wished.format.template, 'harvard-classic');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the plain export of a profile follows the career too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-export-'));
  try {
    const dossier = { candidate: { name: 'Ada Example', location: 'Toronto, Canada' }, employers: [{ id: 'e1', name: 'Ward One', title: 'Nurse', startYear: YEAR - 6, isCurrent: true }], claims: [{ id: 'C-01', employerId: 'e1', text: 'Cared for 12 patients a shift.', status: 'VERIFIED' }], certifications: [{ name: 'Nursing licence', year: 2024 }] };
    const out = exportDocumentsWithCache({ dossier, outDir: dir, formats: ['html'] });
    const html = fs.readFileSync(out.artifacts.html.path, 'utf8');
    assert.equal(out.template, 'hands-on');
    assert.match(html, /size:Letter/);
    assert.ok(html.indexOf('Licences and Certifications') < html.indexOf('<h2>Experience'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
