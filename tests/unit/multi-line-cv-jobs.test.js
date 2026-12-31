'use strict';

// Jobs written over several lines: the lines above the dates belong to that job, never to the one before it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
const { CareerDossier } = require('../../lib/honest-cv/dossier');
const { DocGenerator } = require('../../lib/honest-cv/doc-generator');

// Pasted text has a blank line between jobs, a Word file has none, and some copies have one after every line
const spacings = jobs => [jobs.join('\n'), jobs.join('\n\n'), jobs.join('\n').replace(/\n/g, '\n\n')];
const parse = body => parseCvText(`Jordan Patel\n\nEXPERIENCE\n\n${body}\n`);
const jobsOf = raw => raw.employers.map(e => [e.title, e.name, e.location, e.startYear]);
const reads = (jobs, want) => {
  for (const body of spacings(jobs)) assert.deepEqual(jobsOf(parse(body)), want, body);
};

test('a title above "Company, City, dates" is the title, and the city is not the employer', () => {
  reads(['Ward Nurse\nUmbrella, Taif, 2015 – 2018'], [['Ward Nurse', 'Umbrella', 'Taif', 2015]]);
  for (const bullets of ['', '\n- Kept the ward records.']) {
    reads([`Staff Nurse\nAcme, Riyadh, 2019 – 2021${bullets}`, `Ward Nurse\nUmbrella, Taif, Saudi Arabia, 2015 – 2018${bullets}`, `Clerk\nGamma | Taif | 2012 – 2014${bullets}`],
      [['Staff Nurse', 'Acme', 'Riyadh', 2019], ['Ward Nurse', 'Umbrella', 'Taif, Saudi Arabia', 2015], ['Clerk', 'Gamma', 'Taif', 2012]]);
  }
  assert.equal(parse('Ward Nurse\nUmbrella, Taif, 2015 – 2018').candidate.currentTitle, 'Ward Nurse');
});

test('a title, a company and a place above dates alone belong to those dates', () => {
  for (const bullets of ['', '\n- Kept the ward records.', '\nKept the ward records.']) {
    for (const [first, second] of [['', ''], ['Taif, Saudi Arabia', 'Lyon, France'], ['Riyadh', 'Remote'], ['Taif', 'Abha'], ['Taif, Saudi Arabia', '']]) {
      const job = (title, name, place, dates) => `${title}\n${name}\n${place ? place + '\n' : ''}${dates}${bullets}`;
      reads([job('Staff Nurse', 'Acme', first, '2019 – 2021'), job('Ward Nurse', 'Umbrella', second, '2015 – 2018')],
        [['Staff Nurse', 'Acme', first, 2019], ['Ward Nurse', 'Umbrella', second, 2015]]);
    }
  }
  // Company names that also read as a place, a past-tense verb or a sentence end
  for (const name of ['NEOM', 'Allied Medical', 'Beta Co. Ltd.']) {
    for (const place of ['', 'Taif', 'Riyadh', 'Taif, Saudi Arabia']) reads([`Ward Nurse\n${name}\n${place ? place + '\n' : ''}2015 – 2018`], [['Ward Nurse', name, place, 2015]]);
  }
  const raw = parse('Staff Nurse\nAcme\n2019 – 2021\n- Ran the night ward.\nWard Nurse\nUmbrella\n2015 – 2018\n- Kept the ward records.');
  assert.deepEqual(raw.claims.map(c => [c.employerId, c.text, c.role]), [['emp_01', 'Ran the night ward.', 'Staff Nurse'], ['emp_02', 'Kept the ward records.', 'Ward Nurse']]);
});

test('the company may come first, share a line with the title, or be missing', () => {
  const want = [['Staff Nurse', 'Acme', '', 2019], ['Ward Nurse', 'Umbrella', '', 2015]];
  reads(['Acme\nStaff Nurse\n2019 – 2021', 'Umbrella\nWard Nurse\n2015 – 2018'], want);
  reads(['Acme\nStaff Nurse, 2019 – 2021', 'Umbrella\nWard Nurse (2015 – 2018)'], want);
  reads(['Staff Nurse — Acme\n2019 – 2021', 'Ward Nurse — Umbrella\n2015 – 2018'], want);
  reads(['Staff Nurse\nAcme\nJan 2019 – Present', 'Ward Nurse\nUmbrella\n2015 – 2018'], want);
  reads(['PROJECT MANAGER\nAcme, Taif, 2019 – 2021', 'LICENSED PRACTICAL NURSE\nUmbrella\n2015 – 2018'], [['PROJECT MANAGER', 'Acme', 'Taif', 2019], ['LICENSED PRACTICAL NURSE', 'Umbrella', '', 2015]]);
  // An employer the text does not name is never filled with the place
  reads(['Staff Nurse\nRiyadh\n2019 – 2021'], [['Staff Nurse', 'Employer', 'Riyadh', 2019]]);
});

test('one-line, Markdown and title-below jobs read as before', () => {
  const acme = ['Engineer', 'Acme', '', 2019];
  const beta = ['Analyst', 'Beta', '', 2015];
  reads(['Engineer — Acme (2019 – 2021)\n- Built billing APIs.\nRiyadh, Saudi Arabia', 'Analyst — Beta (2015 – 2018)\nReporting to the CFO', 'Clerk, Gamma, 2012 – 2014'], [acme, beta, ['Clerk', 'Gamma', '', 2012]]);
  reads(['### Engineer — Acme (2019 – 2021)\n- Built billing APIs.', '### Beta (2015 – 2018)\nAnalyst\n- Ran reports.', '### Gamma Corp'], [acme, beta, ['', 'Gamma Corp', '', null]]);
  for (const bullets of ['', '\n- Built billing APIs.']) reads([`Acme | 2019 – 2021\nEngineer${bullets}`, `Beta | 2015 – 2018\nAnalyst${bullets}`], [acme, beta]);
  reads(['Acme\n2019 – 2021\nEngineer', 'Beta\n2015 – 2018\nAnalyst'], [acme, beta]);
  // Neither a bullet nor a section name is the title of the job below it
  assert.deepEqual(jobsOf(parse('- Open to relocation\nBeta (2015 – 2018)')), [['', 'Beta', '', 2015]]);
  reads(['Engineer — Acme (2019 – 2021)\n- Built billing APIs.', 'Volunteer Experience\nAnalyst — Beta (2015 – 2018)'], [acme, beta]);
});

test('a [CONFIRM] mark on any line of a job holds that job and no other', () => {
  const lines = [['Staff Nurse', 'Acme', '2019 – 2021'], ['Ward Nurse', 'Umbrella', '2015 – 2018'], ['Clerk', 'Gamma', '2012 – 2014']];
  const layouts = [([t, c, d]) => [t, c, d], ([t, c, d]) => [t, c, 'Taif, Saudi Arabia', d], ([t, c, d]) => [t, c, 'Taif', d], ([t, c, d]) => [t, `${c}, Taif, ${d}`]];
  for (const layout of layouts) {
    for (const bullets of [[], ['- Ran the desk.']]) {
      for (const marked of [0, 1, 2]) {
        for (let at = 0; at < layout(lines[0]).length; at++) {
          const jobs = lines.map((job, i) => layout(job).map((l, n) => (i === marked && n === at ? `${l} [CONFIRM]` : l)).concat(bullets).join('\n'));
          for (const body of spacings(jobs).slice(0, 2)) {
            const raw = parse(body);
            for (const d of [raw, JSON.parse(new CareerDossier(JSON.parse(JSON.stringify(raw))).toJson())]) {
              const out = DocGenerator.generatePlainTextAts(d);
              lines.forEach(([, company], i) => assert.equal(out.includes(company), i !== marked, `${company} in:\n${body}`));
            }
          }
        }
      }
    }
  }
});
