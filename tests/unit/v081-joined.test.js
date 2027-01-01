'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ClaudePluginCompiler } = require('../../lib/compiler/claude-plugin');

const crew = path.join(__dirname, '..', '..', 'bin', 'crew.js');

test('what the user said about nationality, rights and refusals reaches saved jobs', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v081-'));
  try {
    const run = (...args) => execFileSync(process.execPath, [crew, ...args, '--workspace', ws], { encoding: 'utf8' });
    run('init');
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify({
      schemaVersion: '1.0.0',
      candidate: { name: 'Lina Haddad', nationality: 'Jordanian' },
      employers: [{ id: 'e1', name: 'Blue Desk', title: 'Customer Care Specialist', startDate: '2019-03', endDate: '2025-06' }],
      claims: [],
      preferences: { titles: ['Customer Care Specialist'], countries: ['SA'], cities: ['Riyadh'], refuses: ['night shifts'], languages: [{ name: 'Arabic', level: 'native' }] }
    }));
    const job = (n, description) => ({ title: 'Customer Care Specialist', company: `Shop ${n}`, location: 'Riyadh, Saudi Arabia', country: 'SA', url: `https://example.com/jobs/${n}`, source: 'web', description, descriptionStatus: 'full', workMode: 'onsite' });
    const file = path.join(ws, 'found.json');
    fs.writeFileSync(file, JSON.stringify([
      job(1, 'Answer customers by phone and chat in Arabic.\nRequirements:\n- Two years in customer care\n- Arabic speaker'),
      job(2, 'Answer customers by phone and chat in Arabic.\nRequirements:\n- Must be a Saudi national\n- Arabic speaker')
    ]));
    run('job', 'add', '--file', file, '--json');
    run('job', 'triage', '--all');
    const jobs = Object.values(JSON.parse(fs.readFileSync(path.join(ws, '.crew', 'snapshot.json'), 'utf8')).jobs);
    const open = jobs.find(j => j.company === 'Shop 1');
    assert.deepEqual([open.country, open.workMode, open.descriptionStatus], ['SA', 'onsite', 'full']);
    assert.equal(open.status, 'shortlisted');
    const closed = jobs.find(j => j.company === 'Shop 2');
    assert.ok(!closed || closed.status === 'parked', 'a job for nationals only is not recommended');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('a skill the bundle cannot read stops the build', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v081-skills-'));
  try {
    fs.mkdirSync(path.join(dir, 'skills', 'broken'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'broken', 'SKILL.md'), 'no frontmatter');
    assert.throws(() => new ClaudePluginCompiler({ workspaceDir: dir }).compileSkills(), /skills\/broken/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
