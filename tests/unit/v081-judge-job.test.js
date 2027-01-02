'use strict';

/**
 * v0.8.1 job judge: blockers, must-haves, kinds of work, ranking and `crew evaluate`.
 * Every person and posting here is invented.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { judgeJob, readPerson, readLines, kindOfWork, placesIn } = require('../../lib/discovery/job-judge');
const { evaluateRole, extractRequirements } = require('../../lib/discovery/role-evaluator');
const { JobScorer } = require('../../lib/discovery/job-scorer');

const CLI = path.join(__dirname, '../../bin/crew.js');

const careLead = {
  candidate: { nationality: 'Egyptian', currentTitle: 'Customer Care Team Leader', location: 'Jeddah, Saudi Arabia', workAuthorization: 'Transferable Iqama' },
  employers: [{ name: 'Example Telecom', title: 'Customer Care Team Leader', startDate: '2018-01', endDate: '2025-12' }],
  skills: ['Zendesk', 'Complaint handling'],
  claims: [{ id: 'C-01', text: 'Leads a customer care team of 12 agents', status: 'VERIFIED' }],
  preferences: { titles: ['Customer Care Supervisor'], countries: ['Saudi Arabia'], refuses: ['night shift'], languages: [{ name: 'Arabic', level: 'native' }, { name: 'English', level: 'C1' }] }
};
const developer = {
  candidate: { nationality: 'Czech', currentTitle: 'Backend Developer', location: 'Brno, Czechia' },
  employers: [{ name: 'Example Soft', title: 'Backend Developer', startDate: '2019-03', endDate: '2025-12' }],
  skills: ['Java', 'Spring', 'PostgreSQL'],
  preferences: { titles: ['Backend Developer', 'Software Engineer'], countries: ['Germany', 'Czechia'], languages: [{ name: 'Czech', level: 'native' }, { name: 'English', level: 'C1' }] }
};
const nurse = {
  candidate: { nationality: 'Ghanaian', currentTitle: 'Staff Nurse', location: 'Accra, Ghana' },
  employers: [{ name: 'Example Clinic', title: 'Staff Nurse', startYear: 2019, endYear: 2025 }],
  certifications: [{ name: 'Nurses and Midwives Council of Ghana licence' }, { name: 'BLS' }],
  preferences: { titles: ['Staff Nurse'], countries: ['United Kingdom', 'Oman'], workRights: [{ country: 'Ghana', status: 'citizen' }], languages: [{ name: 'English', level: 'C2' }] }
};

const judge = (dossier, title, location, description, extra = {}) => judgeJob({ title, location, description, ...extra }, readPerson({ dossier }));
const types = r => r.blockers.map(b => b.type);
const pad = '\nYou will join a friendly group of colleagues and look after our customers every day. We work from a modern building near the centre, and you will report to the operations lead. Tasks change from week to week.';

describe('blockers', () => {
  test('a nationality demand counts with or without "must", in English and Arabic', () => {
    for (const line of ['- Be a Saudi national', 'This role is only open for Saudi nationals.', 'Saudis only', 'Nationality: Saudi', '- سعودي الجنسية', 'الوظيفة للسعوديين فقط']) {
      const r = judge(careLead, 'Customer Care Supervisor', 'Riyadh, Saudi Arabia', `Lead the care team.\n${line}\n${pad}`);
      assert.equal(r.verdict, 'skip', line);
      assert.deepEqual(types(r), ['nationality'], line);
      assert.ok(line.includes(r.blockers[0].quote), `the quote is the posting's own words: ${r.blockers[0].quote}`);
    }
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor (Saudi National)', 'Riyadh', pad)), ['nationality']);
  });

  test('a nationality wish, a matching nationality and equal-opportunity text do not block', () => {
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `Saudi nationals preferred.${pad}`)), []);
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `الجنسية: مصري أو أردني${pad}`)), []);
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `We hire without regard to race, citizenship or national origin.${pad}`)), []);
  });

  test('an unknown nationality is a question, never a guess', () => {
    const r = judge({ candidate: { currentTitle: 'Customer Care Supervisor' } }, 'Customer Care Supervisor', 'Riyadh', `Saudi nationals only.${pad}`);
    assert.deepEqual(types(r), []);
    assert.ok(r.gaps.some(g => /nationality is not on record/.test(g)));
    assert.equal(r.needsReading, true);
  });

  test('languages: demanded, wished for, either-or, and a posting written in another language', () => {
    const at = d => judge(developer, 'Backend Developer', 'Munich, Germany', `Requirements:\n- Java and Spring\n${d}${pad}`);
    assert.deepEqual(types(at('- Fluent German required')), ['language']);
    assert.deepEqual(types(at('- Deutsch C1')), ['language']);
    assert.deepEqual(types(at('- German is a plus')), []);
    assert.deepEqual(types(at('- Bilingual (English/German) is a strong asset')), []);
    assert.deepEqual(types(at('- Fluent German or English')), []);
    assert.deepEqual(types(at("- You don't need to speak German, but you will meet German clients")), []);
    assert.deepEqual(types(judge(careLead, 'مشرف خدمة العملاء', 'الرياض', `المتطلبات:\n- إجادة اللغة الفرنسية\n- خبرة 3 سنوات في خدمة العملاء`)), ['language']);
    const german = 'Wir suchen für unser Team in München eine Person, die mit uns die Plattform entwickelt. Du arbeitest mit Java und Spring und bist für die Qualität der Dienste verantwortlich. Wir bieten dir eine gute Einarbeitung und ein nettes Team, das dir bei Fragen hilft und sich auf dich freut.';
    assert.deepEqual(types(judge(developer, 'Backend Developer', 'Munich, Germany', german)), ['language']);
  });

  test('the location line alone can rule a job out, and a city list does not', () => {
    const us = judge(developer, 'Backend Developer', 'Remote (US or Canada)', `Java and Spring.${pad}`);
    assert.equal(us.verdict, 'skip');
    assert.deepEqual(us.blockers.map(b => [b.type, b.quote]), [['place', 'Remote (US or Canada)']]);
    assert.deepEqual(types(judge(developer, 'Backend Developer', 'Remote - Europe', `Java and Spring.${pad}`)), []);
    assert.deepEqual(types(judge(developer, 'Backend Developer', 'Remote, worldwide', `Java and Spring.${pad}`)), []);
    assert.deepEqual(types(judge(developer, 'Backend Developer', 'Berlin, Germany', `Candidates must be based in Berlin.${pad}`)), ['place']);
    // Being allowed to move there does not meet "currently resident".
    assert.deepEqual(types(judge(developer, 'Backend Developer', 'Berlin, Germany', `Must be eligible to work in Germany and currently resident in Germany.${pad}`)), ['place']);
    // "United States only" is about the place, not the passport.
    assert.deepEqual(types(judge(developer, 'Backend Developer', 'Remote, United States only', pad)), ['place']);
  });

  test('right to work: refused sponsorship blocks, offered permits do not', () => {
    assert.ok(types(judge(nurse, 'Staff Nurse', 'Leeds, United Kingdom', `We are unable to offer sponsorship for this role.${pad}`)).includes('right_to_work'));
    const offered = judge(nurse, 'Staff Nurse', 'Leeds, United Kingdom', `Visa sponsorship is provided and you will work under our work permit.${pad}`);
    assert.deepEqual(types(offered), []);
    const silent = judge(nurse, 'Staff Nurse', 'Leeds, United Kingdom', pad);
    assert.equal(silent.verdict, 'maybe');
    assert.ok(silent.gaps.some(g => /visa for United Kingdom/.test(g)));
  });

  test('a licence to practise blocks; "eligible for" it is a question', () => {
    assert.deepEqual(types(judge(nurse, 'Staff Nurse', 'Leeds, United Kingdom', `Essential:\n- Current registration with NMC${pad}`)), ['licence']);
    const eligible = judge(nurse, 'Staff Nurse', 'Leeds, United Kingdom', `Essential:\n- Eligible for NMC registration${pad}`);
    assert.deepEqual(types(eligible), []);
    assert.equal(eligible.verdict, 'maybe');
  });

  test('years: far out of reach blocks, one year short is a gap, company history is ignored', () => {
    const at = d => judge(careLead, 'Customer Care Supervisor', 'Riyadh', `Requirements:\n${d}${pad}`);
    assert.deepEqual(types(at('- Minimum 15 years of customer care experience')), ['years']);
    const near = at('- 8-10+ years of customer care experience');
    assert.deepEqual(types(near), []);
    const short = at('- 9 years of customer care experience');
    assert.equal(short.verdict, 'maybe');
    assert.deepEqual(types(at('- Join a company with over 40 years of history')), []);
    assert.deepEqual(types(judge(careLead, 'مشرف خدمة العملاء', 'الرياض', 'المتطلبات:\n- خبرة لا تقل عن ١٥ سنة في خدمة العملاء')), ['years']);
  });

  test('the user\'s own refusals', () => {
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor - Night Shift', 'Riyadh', pad)), ['refusal']);
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `You may rarely cover a night shift if needed.${pad}`)), []);
    assert.deepEqual(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `Benefits:\n- 24/7 access to our gym${pad}`).gaps.filter(g => /refuse/.test(g)), []);
  });

  test('a requirement far down a long posting is still read', () => {
    const many = Array.from({ length: 60 }, (_, i) => `- Handle request type ${i + 1}`).join('\n');
    assert.deepEqual(types(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `Requirements:\n${many}\n- Be a Saudi national`)), ['nationality']);
    assert.equal(extractRequirements(`Requirements:\n${many}`).length, 60);
  });
});

describe('the answer', () => {
  test('a job that fits is apply, with no blocker', () => {
    const r = judge(careLead, 'Customer Care Supervisor', 'Riyadh, Saudi Arabia', `Requirements:\n- 5 years in customer care\n- Fluent Arabic and English\n- Zendesk${pad}`);
    assert.equal(r.verdict, 'apply', JSON.stringify(r));
    assert.ok(r.score >= 3.5);
    assert.equal(r.confidence, 'high');
    assert.equal(r.needsReading, false);
  });

  test('an unmet must-have or a missing core tool is never apply', () => {
    assert.equal(judge(careLead, 'Customer Care Supervisor', 'Riyadh', `Banking is a must.${pad}`).verdict, 'maybe');
    assert.equal(judge(developer, 'Software Engineer', 'Munich, Germany', `Requirements:\n- 5+ years of C++${pad}`).verdict, 'maybe');
    assert.equal(judge(developer, 'C++ Developer', 'Munich, Germany', `Requirements:\n- Strong C++${pad}`).verdict, 'skip');
  });

  test('another kind of work and trainee posts are skip', () => {
    assert.equal(judge(careLead, 'Senior Accountant', 'Riyadh', pad).verdict, 'skip');
    assert.equal(judge(developer, 'Software Engineering Intern', 'Munich, Germany', pad).verdict, 'skip');
  });

  test('without a description the answer is never apply and asks for a reading', () => {
    const r = judge(careLead, 'Customer Care Supervisor', 'Riyadh', '');
    assert.equal(r.verdict, 'maybe');
    assert.equal(r.needsReading, true);
    assert.equal(r.confidence, 'low');
  });

  test('evaluateRole returns the same answer and turns a blocker into NO_GO', () => {
    const job = { title: 'Customer Care Supervisor', company: 'Example Bank', location: 'Riyadh', description: `Be a Saudi national.${pad}` };
    const report = evaluateRole({ job, dossier: careLead });
    assert.equal(report.judge.verdict, 'skip');
    assert.equal(report.sections.H.recommendation, 'NO_GO');
    assert.match(report.sections.H.rationale, /Be a Saudi national/);
    // An excluded employer is a refusal even when the posting is perfect.
    const excluded = evaluateRole({ job: { ...job, description: pad }, dossier: careLead, preferences: { ...careLead.preferences, excludedCompanies: ['Example Bank'] } });
    assert.deepEqual([excluded.judge.verdict, excluded.judge.blockers[0].type], ['skip', 'refusal']);
  });
});

test('kinds of work cover any field, and an unknown title gets no label', () => {
  const expected = {
    'Customer Care Representative': 'customer_service', 'ICU Staff Nurse': 'nursing', 'Senior Road Engineer': 'civil_and_construction', 'معلم رياضيات': 'teaching',
    'Night Auditor': 'hotel_reception', 'Software Sales Manager': 'sales', 'Elektriker (m/w/d)': 'electrical_engineering', 'محاسب عام': 'finance_and_accounting',
    'Site Engineer, Electrical': 'electrical_engineering', 'Site Engineer': 'civil_and_construction', 'Pastry Chef': 'food_and_kitchen', 'Truck Driver': 'driving_and_delivery', 'Workforce Happiness Partner': null, 'Estidama Engineer': null
  };
  for (const [title, kind] of Object.entries(expected)) assert.equal(kindOfWork(title), kind, title);
});

test('places are read in several languages and forms', () => {
  const codes = t => [...placesIn(t).codes].join();
  for (const [text, code] of [['Austin, TX', 'US'], ['Toronto, ON', 'CA'], ['München', 'DE'], ['الرياض، السعودية', 'SA'], ['Atlanta, Georgia, United States', 'US'], ['Juba, South Sudan', 'SS'], ['Please join us today', '']]) assert.equal(codes(text), code, text);
});

test('duties and offers are not read as requirements', () => {
  const lines = readLines("What you'll be doing:\n- Speak with French-speaking clients as needed\nWhat you'll bring:\n- Patience\nNice to have:\n- Spanish");
  assert.deepEqual(lines.filter(l => l.hard).map(l => l.text), ['Patience']);
  assert.equal(lines.find(l => l.text === 'Spanish').soft, true);
});

describe('job-scorer', () => {
  const prefs = { titles: ['Backend Developer'], countries: ['Germany'], workRights: [{ country: 'Czechia', status: 'citizen' }], languages: [{ name: 'English', level: 'C1' }] };
  const base = { title: 'Backend Developer', company: 'Example GmbH', location: 'Berlin, Germany' };

  test('reads the shared preference names and puts the kind of work first', () => {
    const right = JobScorer.scoreVacancy(base, prefs, ['Java']);
    const wrong = JobScorer.scoreVacancy({ ...base, title: 'Sales Manager', description: 'Java Java Java' }, prefs, ['Java']);
    assert.ok(right.score > wrong.score);
    assert.equal(wrong.shortlisted, false);
  });

  test('a missing description lowers confidence and asks for a reading, not the score', () => {
    const none = JobScorer.scoreVacancy(base, prefs, []);
    const full = JobScorer.scoreVacancy({ ...base, description: `Java.${pad}` }, prefs, []);
    assert.equal(none.score, full.score);
    assert.deepEqual([none.needsReading, none.confidence], [true, 'low']);
    assert.notEqual(none.judgeVerdict, 'apply');
  });

  test('a blocker parks the job and is reported with its quote', () => {
    const r = JobScorer.scoreVacancy({ ...base, description: `Fluent German required.${pad}` }, prefs, []);
    assert.deepEqual([r.shortlisted, r.verdict, r.blockers[0].type], [false, 'FAIL', 'language']);
  });

  test('an employer that trades cryptocurrency is not a scam; asking for a fee is', () => {
    const at = description => JobScorer.scoreVacancy({ ...base, description: description + pad }, prefs, []).knockout;
    assert.equal(at('We offer investing, cryptocurrency and savings accounts to four million clients.'), undefined);
    assert.equal(at('Pay the visa processing fee by Western Union before you start.'), 'COMPLIANCE_INELIGIBLE');
  });

  test('a profession reserved in Saudi Arabia is not reserved elsewhere', () => {
    const p = { titles: ['Receptionist'], countries: ['Portugal'] };
    assert.equal(JobScorer.scoreVacancy({ title: 'Receptionist', company: 'Example Hotel', location: 'Lisbon, Portugal' }, p).knockout, undefined);
    assert.equal(JobScorer.scoreVacancy({ title: 'Receptionist', company: 'Example Hotel', location: 'Riyadh' }, { ...p, countries: ['Saudi Arabia'] }).knockout, 'SAUDIZATION_RESTRICTED');
  });
});

describe('crew evaluate', () => {
  const run = (...args) => spawnSync(process.execPath, [CLI, 'evaluate', ...args], { encoding: 'utf8' });

  test('reads a posting outside the job-hunt folder, its location line, and a list of jobs', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-judge-ws-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-judge-out-'));
    try {
      fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(developer));
      const posting = path.join(elsewhere, 'posting.txt');
      fs.writeFileSync(posting, `Title: Backend Developer\nCompany: Example Inc\nLocation: Remote (US or Canada)\n\nJava and Spring.${pad}`);
      const one = run('--file', posting, '--workspace', ws, '--json', '--full');
      assert.equal(one.status, 0, one.stderr);
      const report = JSON.parse(one.stdout);
      assert.deepEqual([report.judge.verdict, report.judge.blockers[0].type], ['skip', 'place']);
      assert.equal(report.sections.A.company, 'Example Inc');
      const brief = JSON.parse(run('--file', posting, '--workspace', ws, '--json').stdout);
      assert.deepEqual(Object.keys(brief), ['job', 'judge', 'notInProfile'], 'the answer alone, without --full');

      const jobs = path.join(elsewhere, 'jobs.json');
      fs.writeFileSync(jobs, JSON.stringify([
        { title: 'Accountant', company: 'A', location: 'Berlin, Germany', description: pad },
        { title: 'Backend Developer', company: 'B', location: 'Berlin, Germany', description: `Java and Spring.${pad}` }
      ]));
      const many = run('--file', jobs, '--workspace', ws, '--json');
      assert.equal(many.status, 0, many.stderr);
      assert.deepEqual(JSON.parse(many.stdout).map(r => [r.job.company, r.judge.verdict]), [['B', 'apply'], ['A', 'skip']]);

      // Writing is still kept inside the job-hunt folder.
      assert.notEqual(run('--file', posting, '--workspace', ws, '--out', path.join(elsewhere, 'report.md')).status, 0);
      assert.equal(fs.existsSync(path.join(elsewhere, 'report.md')), false);
      assert.match(run('--file', path.join(elsewhere, 'missing.txt'), '--workspace', ws).stderr, /not found/);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
