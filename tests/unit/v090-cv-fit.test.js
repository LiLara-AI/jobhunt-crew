'use strict';

// A CV that answers the advert: the answer table, names for the same thing, the file read back, and nothing saved lost.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readTerms, findTerms, saysLacking } = require('../../lib/honest-cv/same-terms');
const { answerTable, advertTerms, openNeeds } = require('../../lib/honest-cv/answer-table');
const { checkFacts } = require('../../lib/honest-cv/fact-check');
const { findWeakSpots } = require('../../lib/honest-cv/cv-strength');
const { chooseFormat } = require('../../lib/honest-cv/cv-format');
const { addSaved } = require('../../lib/honest-cv/saved-details');
const { rightAnswer, noticeAnswer, moveAnswer } = require('../../lib/honest-cv/form-answers');
const { letterBlocks } = require('../../lib/honest-cv/letter-format');
const { normalizeTailoredCvDocument, documentFromDossier } = require('../../lib/honest-cv/cv-document');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
const { CareerDossier } = require('../../lib/honest-cv/dossier');
const { extractDocxOoxmlText, checkCvFile } = require('../../lib/honest-cv/ats-audit');
const { McpServer } = require('../../lib/mcp/server');

const YEAR = new Date().getFullYear();
const hasBrowser = Boolean(DocGenerator.findBrowserExecutable()) && process.env.CREW_NO_BROWSER_PDF !== '1';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fit-'));

const ADVERT = `Front Desk Agent
Company Description
We celebrate Paris, champagne and the spirit of discovery.
Responsibilities
- Manage guest accounts and process payments
- Follow up with guests after a complaint
Requirements
- Experience with a Property Management System (PMS)
- Excellent English; Kotlin or Java is not needed here
- Minimum 2 years in a hotel in the United Arab Emirates
- Salsa certificate from NEBOSH
- Reliable, responsible and committed
Nice to have
- Knowledge of Zendesk
Benefits
- Free Porsche and Honeycomb cereal
We are an equal opportunity employer regardless of religion.
How to apply
Send your Rolex.`;
const MAYA = {
  candidate: { name: 'Maya Example', email: 'maya@example.org', phone: '+971 50 000 0199', location: 'Dubai, UAE', github: 'github.com/maya-example', links: [{ label: 'site', url: 'https://maya.example.org' }] },
  employers: [{ id: 'e1', name: 'Creek Lodge', title: 'Receptionist', location: 'Dubai, UAE', startDate: `${YEAR - 3}-01`, isCurrent: true }],
  claims: [
    { id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Checks in 20 guests a shift in Opera' },
    { id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Calls guests back after a complaint' },
    { id: 'C-03', employerId: 'e1', status: 'VERIFIED', text: 'Answers tickets in Zendesk' }
  ],
  projects: [{ name: 'Tea map', text: 'A map of 40 tea houses.', link: 'maya.example.org/tea' }],
  degrees: [{ degree: 'BCom Accounting', institution: 'Example University', startYear: 2014, year: 2018, thesis: 'Hotel prices' }],
  preferences: { noticePeriod: 'one month to the end of a month', relocation: 'Ready to move to Abu Dhabi', languages: [{ name: 'English', level: 'C1' }, { name: 'Arabic', level: 'Native' }] }
};
const CV = {
  schemaVersion: '1.0', language: 'en', candidate: { headline: 'Front desk agent' }, summary: { text: 'Front desk agent in a Dubai hotel.' },
  experience: [{ employer: 'Creek Lodge', title: 'Receptionist', location: 'Dubai, UAE', startDate: `${YEAR - 3}-01`, isCurrent: true, bullets: ['Check in 20 guests a shift in Opera.', 'Take cash and card payments.'] }],
  skillGroups: [{ category: 'Front desk', items: ['Opera', 'Check-in'] }, { category: 'Languages', items: ['English (C1)', 'Arabic (native)'] }]
};
const job = { title: 'Front Desk Agent', company: 'Example Hotel', location: 'Dubai, UAE', description: ADVERT };

test('the table has a row for each need, also those named once, and none for benefits or the company story', () => {
  const { rows, character } = answerTable({ job, doc: normalizeTailoredCvDocument(CV, MAYA), dossier: MAYA });
  const row = re => rows.find(r => re.test(r.line));
  assert.deepEqual([...new Set(rows.map(r => r.ask))], ['must', 'duty', 'plus'], 'required lines come first');
  assert.doesNotMatch(JSON.stringify(rows), /Porsche|Honeycomb|champagne|Rolex|religion/i);
  assert.equal(character, 1, 'a line about personality is counted, not listed');

  const pms = row(/Property Management/);
  assert.deepEqual([pms.answer, pms.where], ['shown', 'Creek Lodge'], 'Opera is a PMS');
  assert.match(pms.sayAlso.join(), /PMS \(the CV says Opera\)/);
  assert.equal(row(/2 years/).years, `asks 2, dates show ${row(/2 years/).years.match(/show ([\d.]+)/)[1]} in United Arab Emirates`);
  assert.deepEqual(row(/NEBOSH/).nowhere.includes('NEBOSH'), true);
  const call = row(/Follow up/);
  assert.match(call.known[0].fact, /Calls guests back/);
  assert.equal(row(/Zendesk/).answer, 'known, not used');
  assert.deepEqual(row(/guest accounts/).nowhere, ['guest accounts']);
  assert.ok(openNeeds({ job, dossier: MAYA }).includes('NEBOSH'));
});

test('the table works across two languages, and says what it cannot compare', () => {
  const english = { title: 'Accountant', description: 'Requirements\n- Month-end close, VAT returns and Zakat\n- SAP or Oracle\n- Curtain embroidery skills' };
  const arabic = { experience: [{ employer: 'شركة أ', title: 'محاسب', bullets: ['الإقفال الشهري وإقرارات ضريبة القيمة المضافة على نظام SAP.', 'إعداد ملف الزكاة.'] }] };
  const { rows } = answerTable({ job: english, doc: arabic });
  assert.deepEqual(rows.map(r => r.answer), ['shown', 'shown', 'compare yourself']);
  const ad = { title: 'موظف خدمة عملاء', description: 'المتطلبات\n- خبرة في خدمة العملاء\n- استخدام زنديسك وإكسل\nالمهام\n- حل الشكاوى\nالمزايا\n- تأمين طبي وسيارة بورش' };
  const back = answerTable({ job: ad, doc: { experience: [{ employer: 'A', title: 'Customer support agent', bullets: ['Settled 40 complaints a week in Zendesk.'] }] }, dossier: { claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Made the weekly report in Excel' }] } }).rows;
  assert.deepEqual(back.map(r => r.answer), ['shown', 'partly', 'shown']);
  assert.match(back[1].known[0].fact, /Excel/);
});

test('one name stands for another, in one direction where it must', () => {
  const shows = (text, term) => Boolean(readTerms(text).shows(term));
  for (const [text, term] of [['ArgoCD', 'Argo CD'], ['Node.js', 'NodeJS'], ['e-commerce', 'ecommerce'], ['Opera', 'PMS'], ['SAP and Excel', 'ERP'], ['MongoDB', 'NoSQL'], ['Zendesk', 'CRM'], ['Zendesk', 'helpdesk'], ['Backend Developer', 'backend engineer'], ['Receptionist', 'front desk agent'], ['ضريبة القيمة المضافة', 'VAT'], ['FATOORA', 'ZATCA'], ['Leads three accountants', 'people management'], ['Check guests in and out', 'check-out'], ['Checked 20 guests in', 'check-in']]) assert.ok(shows(text, term), `${text} shows ${term}`);
  for (const [text, term] of [['PMS', 'Opera'], ['ERP', 'SAP'], ['we opera tickets, go live and excel at it', 'Excel'], ['Helped with the Go Live of a shop', 'Golang'], ['Java', 'JavaScript'], ['Never used SAP', 'ERP'], ['Kotlin and Java would be new to me', 'Java'], ['لم أستخدم SAP', 'SAP']]) assert.ok(!shows(text, term), `${text} does not show ${term}`);
  assert.ok(shows('Never used SAP, only Odoo', 'Odoo'));
  assert.ok(saysLacking('Kotlin is the one I want to learn first.', 'Kotlin'));
  const started = Date.now();
  findTerms('never used the system and '.repeat(8000));
  answerTable({ job: { description: 'Requirements\n' + 'a'.repeat(50000) + '\n- ' + 'Kafka, '.repeat(5000) }, doc: CV });
  assert.ok(Date.now() - started < 6000, 'long input stays quick');
});

test('the fact check knows the same things, and still catches what nobody said', () => {
  const draft = text => checkFacts({ dossier: MAYA, draft: text, job });
  assert.deepEqual(draft('I am a front desk agent and work in a PMS every day.').blocks, []);
  assert.deepEqual(draft('Kotlin and Java would be new to me.').blocks, []);
  assert.ok(draft('I use Salesforce every day.').blocks.some(b => /salesforce/i.test(b.words)));
  const cv = more => checkFacts({ dossier: MAYA, job, draft: { ...CV, ...more } });
  assert.deepEqual(cv({ education: ['Bachelor of Commerce in Accounting, Example University, 2018'] }).blocks, []);
  const invented = cv({ experience: [{ ...CV.experience[0], bullets: ['Check in 20 guests a shift in Opera, so that no invoice is ever lost at year end.'] }] });
  assert.ok(invented.warnings.some(w => w.kind === 'result' && /invoice/.test(w.words)));

  const close = { candidate: { name: 'A' }, employers: [{ id: 'e1', name: 'Trade Co', title: 'Accountant' }, { id: 'e2', name: 'Box Co', title: 'Accountant' }], claims: [{ id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'Cut the close from 12 working days to 5' }, { id: 'C-2', employerId: 'e2', status: 'VERIFIED', text: 'Reconciled 7 bank accounts' }] };
  const bullets = list => checkFacts({ dossier: close, draft: { experience: [{ employer: 'Trade Co', title: 'Accountant', bullets: list }] } }).blocks;
  assert.deepEqual(bullets(['Shortened the close by 7 working days.', 'اختصار الإقفال من 12 يوم عمل إلى 5 أيام.']), []);
  assert.ok(bullets(['Shortened the close by 9 working days.']).length);
});

test('a figure in words counts as a result, and advice names real subjects', () => {
  const doc = normalizeTailoredCvDocument({ ...CV, summary: { text: 'Cut a delay from six hours to under two minutes.' } }, {});
  assert.ok(!findWeakSpots(doc, { job }).some(s => s.where === 'summary'));
  const words = advertTerms('Requirements\n- Small tools and general issues\n- Kafka').map(t => t.term);
  assert.deepEqual(words, ['Kafka']);
});

test('a course is no licence, years in another trade are not years here, and a leader of people is one', () => {
  const at = (title, employer, from, to, bullets = ['Did it.']) => ({ title, employer, startDate: `${from}-01`, ...(to ? { endDate: `${to}-12` } : { isCurrent: true }), bullets });
  const desk = { experience: [at('Receptionist', 'A', YEAR - 1, null), at('Shop assistant', 'Family shop', YEAR - 9, YEAR - 5)] };
  const course = chooseFormat({ ...desk, certifications: ['Hotel reception course, 3 months'] }, { title: 'Receptionist' });
  assert.ok(course.order.indexOf('certifications') > course.order.indexOf('experience'));
  assert.ok(course.years < 2.5, String(course.years));
  const licensed = chooseFormat({ experience: [at('Driver', 'A', YEAR - 4, null)], certifications: ['Driving licence, class C'] }, { title: 'Driver' });
  assert.ok(licensed.order.indexOf('certifications') < licensed.order.indexOf('experience'));
  const senior = { experience: [at('Senior Accountant', 'A', YEAR - 5, null, ['Leads three accountants.']), at('Accountant', 'B', YEAR - 9, YEAR - 6), at('Accountant', 'C', YEAR - 12, YEAR - 10)] };
  const lead = chooseFormat(senior, { title: 'Finance Manager' });
  assert.deepEqual([lead.level, lead.look], ['manager', 'harvard-classic']);
  assert.ok(lead.jobs.slice(1).every(j => j.bullets <= 3) && lead.jobs[2].bullets <= 2);
  assert.equal(chooseFormat(senior, { title: 'Accountant' }).level, 'specialist');
});

test('languages, links, projects and degree details are printed or named', () => {
  const bare = normalizeTailoredCvDocument({ ...CV, skillGroups: [CV.skillGroups[0]] }, MAYA);
  const { doc, notPrinted } = addSaved(bare, MAYA);
  assert.deepEqual(doc.skillGroups[1], { category: 'Languages', items: ['English (C1)', 'Arabic (native)'] });
  for (const part of [/one month to the end/, /Abu Dhabi/, /Tea map/, /BCom Accounting/]) assert.match(notPrinted, part);
  assert.doesNotMatch(notPrinted, /English|github/);
  assert.match(DocGenerator.generateCvHtml(doc, {}), /github\.com\/maya-example<\/a> \| <a href="https:\/\/maya\.example\.org">maya\.example\.org/);
  assert.equal(addSaved(bare, MAYA, []).doc.skillGroups.length, 1, '[] hides the languages');
  assert.deepEqual(addSaved(normalizeTailoredCvDocument({ ...CV, language: 'de', skillGroups: [] }, MAYA), MAYA).doc.skillGroups[0], { category: 'Sprachen', items: ['Englisch (C1)', 'Arabisch (Muttersprache)'] });

  const plain = documentFromDossier(MAYA);
  assert.deepEqual([plain.sections[0].heading, plain.experience.length], ['Projects', 1], 'a project needs no employer');
  assert.match(plain.education[0], /2014 – 2018, Thesis: Hotel prices/);
  const again = JSON.parse(CareerDossier.fromJson({ ...MAYA, facts: ['Can work nights'] }).toJson());
  assert.deepEqual([again.projects.length, again.facts, again.candidate.links.length, again.candidate.github], [1, ['Can work nights'], 1, 'github.com/maya-example']);
});

test('a letter gets what its country expects, and keeps what the writer wrote', () => {
  const kinds = (text, about) => letterBlocks(text, { name: 'Maya Example', contact: { email: 'maya@example.org', location: 'Leipzig, Germany' } }, { title: 'Chemist', now: new Date(Date.UTC(2027, 0, 2, 12)), ...about }).slice(2).map(b => b.text);
  assert.deepEqual(kinds('Sehr geehrte Damen und Herren,\n\nich mag Chemie.\n\nMaya Example', { language: 'de', country: 'DE' }), ['Leipzig, 2. Januar 2027', 'Bewerbung als Chemist', 'Sehr geehrte Damen und Herren,', 'ich mag Chemie.', 'Mit freundlichen Grüßen', 'Maya Example']);
  assert.deepEqual(kinds('Dear team,\n\nI like it.\n\nKind regards,\nMaya Example', { country: 'GB' }), ['2 January 2027', 'Dear team,', 'I like it.', 'Kind regards,', 'Maya Example'], 'no subject line in Britain');
  const own = kinds('الموضوع: وظيفة كيميائي\n\nالسادة شركة أ المحترمون\n\nنص الخطاب.\n\nوتفضلوا بقبول الاحترام\nمايا', { language: 'ar', country: 'SA' });
  assert.equal(own.filter(t => /الموضوع/.test(t)).length, 1);
  assert.equal(own.filter(t => /وتفضلوا/.test(t)).length, 1);
});

test('form answers are clean sentences, in the language of the CV, and never say more than the user did', () => {
  const right = (said, lang = 'en', country = 'AE') => rightAnswer(said, country, lang);
  assert.equal(right('work visa from my hotel now'), 'Work visa for the United Arab Emirates through my present employer.');
  assert.equal(right('Iqama, transferable', 'ar', 'SA'), 'إقامة قابلة للنقل في المملكة العربية السعودية.');
  assert.equal(right('EU citizen, no permit needed', 'ar', 'DE'), 'لا حاجة إلى تصريح عمل في ألمانيا.', 'no permit needed is not "I need a permit"');
  assert.equal(right('EU citizen, no permit needed'), 'EU citizen, no permit needed', 'words fit for a form stay');
  assert.equal(right('my husband works here'), '', 'an open question');
  for (const limited of ['I have a work visa but it cannot be transferred', 'Visit visa, looking for a work permit', 'Residence permit for job search', 'Work permit application pending', 'Student visa with work permit until June']) assert.equal(right(limited[0].toLowerCase() + limited.slice(1)).toLowerCase(), limited.toLowerCase(), 'no template says more than they did');
  assert.equal(right('iqama', 'en', 'SA'), 'Residence permit in Saudi Arabia.');
  for (const more of ['family iqama, transferable', 'I would require sponsorship after 2028', 'does not need sponsorship', 'residence permit that lets me work']) assert.equal(right(more, 'en', 'SA').toLowerCase(), more.toLowerCase());
  assert.equal(right('Hungarian citizen', 'ar', 'DE'), 'Hungarian citizen');
  assert.deepEqual([noticeAnswer('must give 30 days', 30, 'en'), noticeAnswer('two months to the end of a month', 60, 'en'), noticeAnswer('2 months', null, 'ar')], ['30 days', 'two months to the end of a month', 'شهران']);
  assert.equal(moveAnswer('Jeddah best, Riyadh ok, can move to Al Khobar', 'Jeddah, Saudi Arabia', 'Al Khobar, Saudi Arabia', 'en'), 'Yes, ready to move to Al Khobar.');
  assert.equal(moveAnswer('Jeddah best, Riyadh ok', 'Jeddah, Saudi Arabia', 'Dammam, Saudi Arabia', 'en'), '', 'an open question');
  const answers = ApplyPackGenerator.generateScreeningAnswers({ candidate: { name: 'A', location: 'Dubai, UAE', workAuthorization: 'work visa from my hotel now' } }, { location: 'Berlin, Germany' });
  assert.doesNotMatch(answers.workAuthorization, /Germany/, 'a permit for one country is not one for another');
});

test('moving is answered for the same town in the same country, and only from what was said about moving', () => {
  assert.equal(moveAnswer('', 'New York, USA', 'York, UK', 'en'), '');
  assert.equal(moveAnswer('', 'London, Ontario', 'London, UK', 'en'), '');
  assert.equal(moveAnswer('', 'York, UK', 'York, United Kingdom', 'en'), 'I already live in York.');
  assert.equal(moveAnswer('remote only', 'Cairo, Egypt', 'Remote', 'en'), '');
  const move = (facts, location = 'Riyadh, Saudi Arabia') => ApplyPackGenerator.generateScreeningAnswers({ candidate: { name: 'A', location: 'Cairo, Egypt' }, facts }, { location }).relocation;
  for (const fact of ['Relocated the office of 40 people in 2022', 'Able to move 30 kg boxes alone', 'Cannot relocate']) assert.equal(move([fact]), '', fact);
  assert.equal(move(['Would move to Riyadh']), 'Yes, ready to move to Riyadh.');
  assert.equal(move(['Open to relocation']), 'Open to relocation');
  assert.ok(!ApplyPackGenerator.generateScreeningAnswers({ candidate: {} }, { location: 'Remote' }).confirmRequired.some(c => c.field === 'relocation'));
});

test('a demand met only at the top, a language below the level asked, and years in a country are each told apart', () => {
  const ad = 'Requirements\n- Monthly VAT returns\n- Excellent English\n- Minimum 4 years inside the Kingdom of Saudi Arabia, a hard, non-negotiable requirement';
  const cv = { summary: { text: 'Senior accountant who files VAT returns.' }, experience: [{ employer: 'Trade Co', title: 'Senior Accountant', location: 'Jeddah, Saudi Arabia', startDate: `${YEAR - 5}-01`, isCurrent: true, bullets: ['Reconciles the bank every day.'] }], sections: [{ heading: 'Selected results', before: 'experience', items: ['VAT returns filed on time.'] }], skillGroups: [{ category: 'Languages', items: ['English (used daily)'] }] };
  const dossier = { preferences: { languages: [{ name: 'English', level: 'fair' }] } };
  const rows = answerTable({ job: { title: 'Accountant', description: ad }, doc: cv, dossier }).rows;
  assert.deepEqual(rows.map(r => r.answer), ['top only', 'partly', 'shown']);
  assert.ok(rows[0].topOnly.length);
  assert.equal(rows[1].level, 'asks excellent English; on record: fair');
  cv.experience[0].bullets.push('Files the monthly VAT returns.');
  assert.equal(answerTable({ job: { description: ad }, doc: cv, dossier: { preferences: { languages: [{ name: 'English', level: 'C1' }] } } }).rows.every(r => r.answer === 'shown'), true);
});

test('advice follows what a recruiter trips over', () => {
  const doc = normalizeTailoredCvDocument({ candidate: { headline: 'Finance leader: close, IFRS, compliance' }, summary: { text: 'Files VAT returns; cut the close from 12 days to 5.' }, experience: [{ employer: 'Trade Co', title: 'Senior Accountant', startDate: `${YEAR - 5}-01`, isCurrent: true, bullets: ['Leads three accountants.', 'Connected invoicing to ZATCA in 2023.', 'Counts inventory twice a year.'] }], sections: [{ heading: 'Results', before: 'experience', items: ['Close in 5 days (Trade Co).', 'Two clean audits (Trade Co).', 'Overdue debt down 60% (Trade Co).'] }], skillGroups: [{ category: 'Languages', items: ['English (emails)'] }] }, {});
  const spots = findWeakSpots(doc, { job: { title: 'Finance Manager', description: 'Requirements\n- VAT returns' }, dossier: { preferences: { languages: [{ name: 'English', level: 'good' }] } } });
  const at = (where, re) => spots.some(s => s.where === where && re.test(s.words));
  assert.ok(at('experience', /VAT/) && at('headline', /leader/) && at('bullet', /ZATCA in 2023/) && at('Trade Co', /Counts inventory/) && at('results', /Trade Co/) && spots.length <= 6, JSON.stringify(spots));
  const calm = { ...doc, candidate: { headline: 'Senior accountant, deputy to the finance manager' } };
  assert.ok(!findWeakSpots(calm, { job: { title: 'Finance Manager' } }).some(s => s.where === 'headline'));
});

test('places, hours and language levels nobody named are reported, and true ones are quiet', () => {
  const karim = { candidate: { name: 'K', location: 'Dubai, UAE' }, employers: [{ id: 'e1', name: 'Creek Lodge', title: 'Receptionist', location: 'Dubai' }], claims: [{ id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'Speaks French with guests from Algeria and other African countries. When a guest is angry, speaks slowly' }, { id: 'C-2', employerId: 'e1', status: 'VERIFIED', text: 'Guests ask about places in the city. Can work nights' }], preferences: { languages: [{ name: 'French', level: 'good' }] } };
  const check = (bullets, items = []) => { const r = checkFacts({ dossier: karim, draft: { experience: [{ employer: 'Creek Lodge', title: 'Receptionist', bullets }], skillGroups: [{ category: 'Skills', items }] } }); return [...r.blocks, ...r.warnings].map(x => `${x.kind}: ${x.words}`); };
  assert.deepEqual(check(['First contact for French-speaking guests from North Africa.', 'Covers nights.'], ['Complaints and conflict resolution', 'Local recommendations', 'French (good)']), []);
  assert.deepEqual(check(['Looks after guests from West Africa.', 'Available for early mornings.'], ['French (fluent)']), ['place: West Africa', 'availability: early mornings', 'language: French (fluent)']);
  const two = { candidate: { name: 'T' }, employers: [{ id: 'e1', name: 'Box Co', title: 'Ledger Accountant', startDate: '2019-04', endDate: '2020-07' }, { id: 'e2', name: 'Box Co', title: 'Accountant', startDate: '2018-01', endDate: '2019-04' }], claims: [] };
  const joined = (title, startDate) => checkFacts({ dossier: two, draft: { experience: [{ employer: 'Box Co', title, startDate, endDate: '2020-07', bullets: [] }] } }).blocks.map(b => b.kind);
  assert.deepEqual(joined('Ledger Accountant (promoted from Accountant in 2019)', '2018-01'), [], 'two roles told as one job');
  assert.deepEqual(joined('Ledger Accountant, promoted from Accountant in 2019', '2018-01'), []);
  assert.deepEqual(joined('Finance Manager', '2016-01'), ['title', 'date']);
  const took = { candidate: { name: 'T' }, claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Close went from 12 working days to 5' }], preferences: { noticePeriod: '60 days' } };
  assert.deepEqual(checkFacts({ dossier: took, draft: 'It took 12 when I arrived.' }).blocks, []);
});

test('every tool plans the same lines for a job, and never more than facts are known', () => {
  const fact = (id, n) => Array.from({ length: n }, (_, i) => ({ id: `C-${id}${i}`, employerId: id, status: 'VERIFIED', text: `Fact ${i}` }));
  const dossier = { candidate: { name: 'A', currentTitle: 'Receptionist' }, employers: [{ id: 'e1', name: 'Inn', title: 'Receptionist', startDate: `${YEAR - 1}-01`, isCurrent: true }, { id: 'e2', name: 'Uncle', title: 'Shop assistant', startDate: `${YEAR - 4}-01`, endDate: `${YEAR - 2}-01` }], claims: [...fact('e1', 12), ...fact('e2', 1)] };
  assert.deepEqual(chooseFormat(dossier, { title: 'Front Desk Agent' }).jobs.map(j => j.bullets), [6, 1]);
  assert.deepEqual(chooseFormat(dossier, { title: 'Front Desk Agent', description: 'Shop assistant receptionist fact fact' }).jobs.map(j => j.bullets), [6, 1]);
});

test('a letter that is already signed off or dated gets no second closing and no second date', () => {
  const texts = (text, about = {}) => letterBlocks(text, { name: 'Sam Lee', contact: { email: 's@example.org' } }, { title: 'Nurse', country: 'US', now: new Date(Date.UTC(2027, 0, 2, 12)), ...about }).slice(2).map(b => b.text);
  const body = 'I ran a ward of 20 beds.\n\nI would like to talk.';
  for (const [closing, language] of [['Best,'], ['Thanks,'], ['All the best'], ['With kind regards,'], ['Warmly,'], ['Cheers,'], ['Yours in haste'], ['Herzliche Grüße', 'de'], ['Hochachtungsvoll', 'de'], ['Bien cordialement,', 'fr'], ['Vriendelijke groet,', 'nl'], ['Pozdrawiam', 'pl'], ['Cumprimentos,', 'pt'], ['Vänliga hälsningar', 'sv'], ['مع التحية،', 'ar'], ['تحياتي', 'ar']]) {
    assert.deepEqual(texts(`Dear team,\n\n${body}\n\n${closing}\nSam Lee`, { language }).slice(-3), ['I would like to talk.', closing, 'Sam Lee'], closing);
  }
  assert.deepEqual(texts(`Dear team,\n\n${body}\n\nBest,\nSam`).slice(-2), ['Best,', 'Sam'], 'a first name is a signature');
  assert.deepEqual(texts(`Dear team,\n\n${body}\n\nSam Lee`).slice(-2), ['Kind regards,', 'Sam Lee'], 'a missing one is added');
  const dated = texts(`2 January 2027\n\nTo the hiring team,\n\n${body}\n\nKind regards,\nSam Lee`);
  assert.equal(dated.filter(t => /2027/.test(t)).length, 1);
  assert.equal(texts(`5 March 2026\n\nFolks,\n\n${body}\n\nBest,\nSam Lee`).filter(t => /20\d\d/.test(t)).length, 1, 'whatever the greeting');
});

test('an English letter beside an Arabic CV is an English letter, and an earlier one stays', () => {
  const ws = tmp();
  try {
    const save = (tailoredCv, coverLetterText) => ApplyPackGenerator.writeApplyPack(ws, 'Acme', 'Nurse', { dossier: MAYA, tailoredCv, coverLetterText, jobLocation: 'Dubai, UAE' });
    save(CV, 'Dear team,\n\nThe first letter.\n\nBest,\nMaya Example');
    const second = save({ schemaVersion: '1.0', language: 'ar', candidate: { name: 'مايا مثال', headline: 'موظفة استقبال' }, summary: { text: 'موظفة استقبال في دبي.' }, experience: [] }, 'Dear team,\n\nThe second letter.\n\nBest,\nMaya Example');
    const read = name => extractDocxOoxmlText(fs.readFileSync(path.join(second.dir, name)));
    assert.match(read('Letter (earlier 1).docx'), /The first letter/);
    assert.match(second.messages.join(' '), /already a letter/);
    const letter = read('Letter.docx');
    assert.match(letter, /^Maya Example/);
    assert.match(letter, /Application for the position of Nurse/);
    assert.doesNotMatch(letter, /[\u0600-\u06FF]/);
    assert.ok(!save(CV, 'Dear team,\n\nThe second letter.\n\nBest,\nMaya Example').messages.some(m => /already a letter/.test(m)), 'the same text is no other letter');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('in German a capital alone names nothing, and an age or the company history is no experience', () => {
  const ad = 'Ihr Profil\n- Abgeschlossene kaufmännische Ausbildung\n- Sehr gute Deutschkenntnisse in Wort und Schrift\n- Sicherer Umgang mit DATEV und MS Office\nWir bieten\n- 30 Tage Urlaub';
  assert.deepEqual(openNeeds({ job: { title: 'Buchhalter', description: ad }, dossier: { preferences: { languages: [{ name: 'Deutsch', level: 'Muttersprache' }] } } }), ['DATEV', 'MS Office']);
  const jobs = { employers: [{ id: 'e1', name: 'A', title: 'Clerk', startDate: `${YEAR - 3}-01`, isCurrent: true }] };
  for (const line of ['You must be at least 18 years old', 'Company with 50 years of history', 'Mindestens 18 Jahre alt', 'Avoir 18 ans révolus', 'Mayor de 18 años de edad', 'العمر لا يقل عن 25 سنة', '30 Jahre Firmengeschichte']) assert.doesNotMatch(JSON.stringify(answerTable({ job: { description: `Requirements\n- ${line}` }, dossier: jobs }).rows), /asks/, line);
  for (const line of ['At least 2 years of experience', 'Mindestens 2 Jahre Berufserfahrung', 'خبرة لا تقل عن 2 سنوات']) assert.match(JSON.stringify(answerTable({ job: { description: `Requirements\n- ${line}` }, dossier: jobs }).rows), /asks 2/, line);
});

test('a lack the user named is no fact to use, and the title of a colleague is no demand', () => {
  const ad = 'Requirements\n- SOCPA membership and SAP\nDuties\n- Coach the Finance Operations Specialist';
  const { rows } = answerTable({ job: { title: 'Accountant', description: ad }, doc: { experience: [{ employer: 'A', title: 'Accountant', bullets: ['Runs payroll.'] }] }, dossier: { claims: [{ id: 'C-1', status: 'VERIFIED', text: 'No SOCPA membership' }, { id: 'C-2', status: 'VERIFIED', text: 'Ran SAP with no payroll errors' }] } });
  assert.deepEqual([rows[0].saidNo, rows[0].known.map(k => k.term)], [['SOCPA membership'], ['SAP']]);
  assert.doesNotMatch(JSON.stringify(rows), /Specialist"/);
  assert.ok(readTerms('Ran it with no payroll errors').shows('payroll'));
});

test('our own PDF is read back whole in every alphabet, and a profile of projects gets its CV', { skip: hasBrowser ? false : 'needs Chrome or Edge' }, async () => {
  const ws = tmp();
  try {
    for (const [language, title, bullet] of [['nl', 'Magazijnmedewerker', 'Werkvoorraad wekelijks gecontroleerd'], ['pl', 'Kierownik zmiany', 'Łączna sprzedaż wzrosła'], ['cs', 'Vedoucí směny', 'Řízení směny a příjem zboží'], ['ro', 'Șef de tură', 'Gestionarea stocurilor și a echipei'], ['hu', 'Műszakvezető', 'Felelős a műszak működéséért'], ['el', 'Υπεύθυνος βάρδιας', 'Διαχείριση ομάδας']]) {
      const pack = ApplyPackGenerator.writeApplyPack(ws, 'Amazon', title, { dossier: { candidate: { name: 'Anna Nowak', email: 'a@example.org', phone: '+48 501 234 567' } }, language, tailoredCv: { language, summary: { text: `${bullet}.` }, experience: [{ employer: 'Amazon', title, startDate: '2019-03', isCurrent: true, bullets: [bullet] }], education: ['BSc, Uni, 2014'] } });
      const cv = JSON.parse(fs.readFileSync(path.join(pack.dir, '.pack.json'), 'utf8')).cv.main;
      const read = await checkCvFile(pack.files['CV.pdf'], { expected: cv });
      assert.deepEqual([read.problems, read.inOrder], [[], true], language);
      assert.ok(DocGenerator.inspectAtsTextLayer(pack.files['CV.pdf']).normalizedText.includes(bullet), language);
    }
    const arabic = ApplyPackGenerator.writeApplyPack(ws, 'Amazon', 'مشرف', { dossier: { candidate: { name: 'Anna Nowak', email: 'a@example.org', phone: '+48 501 234 567' } }, language: 'ar', tailoredCv: { language: 'ar', summary: { text: 'إدارة الوردية.' }, experience: [{ employer: 'Amazon', title: 'مشرف وردية', startDate: '2019-03', isCurrent: true, bullets: ['إدارة الوردية'] }] } });
    const read = await checkCvFile(arabic.files['CV.pdf'], { expected: { language: 'ar', candidate: { name: 'Anna Nowak' }, experience: [] } });
    assert.deepEqual([read.canBeRead, read.problems.length], [false, 1]);
    assert.match(read.advice, /Word file/);
    const maker = ApplyPackGenerator.writeApplyPack(ws, 'Studio', 'Maker', { dossier: { candidate: { name: 'Mo Maker' }, projects: [{ name: 'Tea map', text: 'A map of 40 tea houses.' }] } });
    assert.ok(maker.files['CV.docx']);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('Word files carry title, author, language and real headings', () => {
  const files = DocGenerator.generateCvDocx(normalizeTailoredCvDocument({ ...CV, language: 'fr' }, MAYA), { language: 'fr' });
  const { inflateRawSync } = require('zlib');
  const part = name => { for (let at = 0; files.readUInt32LE(at) === 0x04034b50;) { const size = files.readUInt32LE(at + 18); const n = files.readUInt16LE(at + 26); const start = at + 30 + n + files.readUInt16LE(at + 28); if (files.toString('utf8', at + 30, at + 30 + n) === name) { const body = files.subarray(start, start + size); return (files.readUInt16LE(at + 8) === 8 ? inflateRawSync(body) : body).toString('utf8'); } at = start + size; } return ''; };
  assert.match(part('docProps/core.xml'), /<dc:title>Maya Example – Front desk agent<\/dc:title><dc:creator>Maya Example<\/dc:creator><dc:language>fr/);
  assert.match(part('word/document.xml'), /<w:pStyle w:val="Heading2"\/>/);
  assert.match(part('word/styles.xml'), /w:styleId="Heading2"[\s\S]*<\/w:styles>/);
  assert.match(part('word/styles.xml'), /<w:lang w:val="fr-FR"/);
  assert.match(part('[Content_Types].xml'), /docProps\/core\.xml/);
});

test('a list of one has no bullet, and "Freelance" is not said twice', () => {
  const doc = normalizeTailoredCvDocument({ ...CV, experience: [{ employer: 'Freelance', title: 'Freelance Web Developer', location: 'Remote', startDate: '2021-01', endDate: '2022-01', bullets: ['Built six sites.', 'Ran them.'] }], sections: [{ heading: 'Projects', items: [{ lead: 'Tea map', text: 'Forty houses.' }] }] }, MAYA);
  const html = DocGenerator.generateCvHtml(doc, {});
  assert.match(html, /<p class="meta">Remote <span class="beside role-date">/);
  assert.match(html, /<p class="body"><strong class="lead">Tea map:<\/strong> Forty houses\.<\/p>/);
});

test('one job in two languages keeps both, notes stay, chat facts reach the profile, and the file is read back', async () => {
  const ws = tmp();
  try {
    fs.writeFileSync(path.join(ws, 'dossier.json'), `\uFEFF${JSON.stringify(MAYA)}`); // as some Windows editors save it
    const server = new McpServer({ workspace: ws });
    const base = { company: 'Example Hotel', role_title: 'Front Desk Agent', location: 'Dubai, UAE', job_description: ADVERT };
    const first = await server.callTool('crew_apply_pack', { ...base, tailored_cv: CV, cover_letter_text: 'Dear team,\n\nI look after guests as a front desk agent.\n\nMaya Example', facts: ['Can work nights', 'Would move to Abu Dhabi'], notes: { gaps: ['No NEBOSH yet'] } });
    assert.ok(JSON.stringify(first).length < 6500, 'the answer stays short');
    assert.equal(first.preFillPlan, undefined);
    assert.equal(first.table.rows[0].ask, 'must');
    assert.equal(first.form.noticePeriod, 'one month to the end of a month');
    assert.equal(first.form.relocation, 'I already live in Dubai.');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, 'dossier.json'), 'utf8')).facts, ['Can work nights', 'Would move to Abu Dhabi']);

    const arabic = { schemaVersion: '1.0', language: 'ar', candidate: { name: 'مايا مثال', headline: 'موظفة استقبال' }, summary: { text: 'موظفة استقبال في فندق بدبي.' }, experience: [{ employer: 'كريك لودج', title: 'موظفة استقبال', startDate: `${YEAR - 3}-01`, isCurrent: true, bullets: ['تسجيل وصول 20 نزيلًا في الوردية على نظام Opera.'] }] };
    const second = await server.callTool('crew_apply_pack', { ...base, tailored_cv: arabic, facts: ['Can work nights'] });
    assert.ok(second.files.includes('CV-ar.docx') && second.files.includes('notes-ar.md'));
    assert.equal(second.dir, first.dir);
    assert.match(extractDocxOoxmlText(fs.readFileSync(path.join(first.dir, 'CV.docx'))), /Creek Lodge/, 'the English CV is still there');
    assert.match(fs.readFileSync(path.join(first.dir, 'notes-ar.md'), 'utf8'), /فجوات حقيقية\n- .*NEBOSH/, 'Arabic headings, and the gaps of the table');
    assert.equal(JSON.parse(fs.readFileSync(path.join(ws, 'dossier.json'), 'utf8')).facts.length, 2, 'a fact is saved once');

    await server.callTool('crew_apply_pack', { ...base, tailored_cv: CV });
    assert.match(fs.readFileSync(path.join(first.dir, 'notes.md'), 'utf8'), /No NEBOSH yet/, 'notes written before survive a save without notes');

    const rel = name => path.relative(ws, path.join(first.dir, name));
    for (const name of ['CV.docx', ...(hasBrowser ? ['CV.pdf'] : []), 'CV-ar.docx']) {
      const read = await server.callTool('crew_ats_check', { artifact_path: rel(name) });
      assert.deepEqual([read.canBeRead, read.name, read.email, read.inOrder, read.score], [true, true, true, true, undefined], `${name}: ${read.problems.join(' ')}`);
      assert.ok(read.headings.includes('experience'));
    }
    const read = await server.callTool('crew_ats_check', { artifact_path: rel('CV.docx') });
    assert.match(read.terms.inFile.join(), /Property Management System \(as Opera\)/);
    assert.ok(read.terms.notInFile.includes('NEBOSH'));
    assert.match(read.length, /United Arab Emirates/);

    const review = await server.callTool('crew_blind_review', { draft_path: rel('CV.docx'), job_title: 'Front Desk Agent', requirements_text: `${ADVERT}\nhttps://page.example.org/job` });
    assert.match(review.recruiter.strengths.join(' '), /Covers [1-9]\d* of/);
    assert.doesNotMatch(JSON.stringify(review), /https|page\.example/);

    const judged = await server.callTool('crew_evaluate_role', { title: 'Front Desk Agent', company: 'Example Hotel', location: 'Dubai, UAE', jd_text: ADVERT });
    assert.equal(Object.keys(judged)[0], 'judge');
    assert.equal(judged.sections, undefined);
    assert.ok(judged.notInProfile.includes('NEBOSH'));
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('a file without text is called unreadable, and a strange CV is still read', async () => {
  const ws = tmp();
  try {
    const empty = path.join(ws, 'scan.pdf');
    fs.writeFileSync(empty, '%PDF-1.4\n1 0 obj\n<< /Length 4 >>\nstream\nq Q\nendstream\nendobj\n%%EOF');
    const none = await checkCvFile(empty, {});
    assert.equal(none.canBeRead, false);
    assert.match(none.problems[0], /picture/);
    const own = path.join(ws, 'mine.txt');
    fs.writeFileSync(own, 'page 1\nMaya Example\nWork history\nReceptionist, Creek Lodge, 2021 - present\nChecked in guests in Opera for three years and more, every day.');
    const read = await checkCvFile(own, { dossier: MAYA });
    assert.match(read.problems.join(' '), /not the first thing[\s\S]*no email|not the first thing[\s\S]*email address cannot/i);
    assert.equal(read.jobs, '1 dated lines');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('a short PDF has no page line for a reader to trip over, and a long one has it after the name', { skip: hasBrowser ? false : 'needs Chrome or Edge' }, () => {
  const ws = tmp();
  try {
    const long = { ...CV, pages: 3, experience: Array.from({ length: 6 }, (_, i) => ({ ...CV.experience[0], employer: `Lodge ${i}`, startDate: `${YEAR - 20 + i * 3}-01`, endDate: `${YEAR - 18 + i * 3}-01`, isCurrent: false, bullets: Array.from({ length: 6 }, (__, n) => `Checked in many guests in Opera on busy shifts, day and night, with great care for every one of them, number ${n}.`) })) };
    const pack = ApplyPackGenerator.writeApplyPack(ws, 'A', 'Front Desk Agent', { dossier: MAYA, tailoredCv: long });
    assert.ok(pack.pages > 1);
    const { text } = DocGenerator.inspectAtsTextLayer(pack.files['CV.pdf']);
    assert.match(text.trim(), /^Maya Example(?! \|)/);
    assert.ok(pack.pages > 2 || !/Maya Example \|/.test(text), 'two pages need no numbers');
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('a PDF is read whatever byte its packed text ends with, and each font by its own table', () => {
  const zlib = require('node:zlib');
  const table = map => `/CIDInit begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange ${map.length} beginbfchar ${map.map(([a, b]) => `<${a}> <${b}>`).join(' ')} endbfchar endcmap`;
  const build = pad => {
    const packed = text => { const z = zlib.deflateSync(Buffer.from(text, 'latin1')); return Buffer.concat([Buffer.from(`<</Filter /FlateDecode /Length ${z.length}>> stream\n`), z, Buffer.from('\nendstream')]); };
    const page = `BT /F1 12 Tf 1 0 0 1 0 700 Tm <00010002> Tj ET BT /F2 12 Tf 1 0 0 1 0 680 Tm <00010002> Tj ET ${' '.repeat(pad)}`;
    return Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<</Font <</F1 3 0 R /F2 4 0 R>>>>\nendobj\n3 0 obj\n<</Type /Font /ToUnicode 5 0 R>>\nendobj\n4 0 obj\n<</Type /Font /ToUnicode 6 0 R>>\nendobj\n2 0 obj\n'), packed(page), Buffer.from('\nendobj\n5 0 obj\n'), packed(table([['0001', '0048'], ['0002', '0069']])), Buffer.from('\nendobj\n6 0 obj\n'), packed(table([['0001', '004E'], ['0002', '006F']])), Buffer.from('\nendobj\n%%EOF')]);
  };
  for (let pad = 0; pad < 700; pad++) assert.match(DocGenerator.inspectAtsTextLayer(build(pad)).text, /Hi\s+No/, `pad ${pad}`);
});

test('an Arabic page keeps its letters apart for the programs that read it', () => {
  const html = DocGenerator.generateCvHtml({ language: 'ar', candidate: { name: 'ريم مثال' }, experience: [{ employer: 'مستشفى المثال', title: 'أخصائية تمريض', startDate: '2021-01', isCurrent: true, bullets: ['رعاية المرضى.'] }] }, { language: 'ar' });
  // With kerning, "ر" and "ي" overlap, and readers tear "ريم" into "يم ر".
  assert.match(html, /\[dir="rtl"\]\{[^}]*font-kerning:none/);
});
