'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROADS, run } = require('../../lib/discovery/roads');
const { buildPlan } = require('../../lib/discovery/search-plan');
const { normalizeJobUrl } = require('../../lib/guardrails/dedup');

const repo = path.resolve(__dirname, '../..');
const USER = {
  candidate: { name: 'Sami Example' },
  preferences: { titles: ['Operations Manager'], countries: ['Saudi Arabia'], cities: ['Riyadh'], workModes: ['onsite'] }
};
function inWorkspace(fn) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-roads-'));
  fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(USER));
  const done = () => fs.rmSync(ws, { recursive: true, force: true });
  return Promise.resolve(fn(ws)).finally(done);
}
const plan = () => buildPlan({ titles: ['Operations Manager'], countries: ['Saudi Arabia'], cities: ['Riyadh'] });
const posting = (n, company) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: 'Operations Manager', url: `https://www.bayt.com/en/saudi-arabia/jobs/operations-manager-${n}/`, hiringOrganization: { name: company }, jobLocation: { address: { addressLocality: 'Riyadh', addressCountry: 'SA' } }, description: `Lead daily operations at ${company}. `.repeat(20) })}</script>`;
const crew = (ws, ...args) => execFileSync(process.execPath, [path.join(repo, 'bin', 'crew.js'), ...args, '--workspace', ws], { encoding: 'utf8' });

test('a page from the browser ends in the saved jobs, and a second reading adds nothing', () => inWorkspace(async ws => {
  const page = { url: 'https://www.bayt.com/en/saudi-arabia/jobs/operations-manager-7000001/', html: `<title>Operations Manager</title>${posting(7000001, 'Blue Rides')}` };
  const first = await run(ws, 'read_page', { page: [page], save: true }, plan());
  assert.equal(first.added.length, 1, JSON.stringify(first));
  assert.equal(first.pages.length, 1);
  const again = await run(ws, 'read_page', { page, save: true }, plan());
  assert.equal(again.added.length, 0);
  assert.equal(again.duplicates, 1);
}));

test('one job from a mail does not make its board count as searched', () => inWorkspace(async ws => {
  const html = '<table><tr><td><a href="https://www.linkedin.com/comm/jobs/view/4000000001/?trk=x">Operations Manager</a></td></tr><tr><td>Blue Rides &middot; Riyadh, Saudi Arabia</td></tr></table>';
  const out = await run(ws, 'read_alerts', { mails: [{ from: 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', subject: 'Operations Manager: 1 new job', html }], save: true }, plan());
  assert.equal(out.added.length, 1, JSON.stringify(out));
  const { readCoverage } = require('../../lib/discovery/search');
  const report = readCoverage(ws, plan());
  assert.ok(!(report.searched || []).some(s => s.id === 'linkedin'));
}));

test('the results of another tool are saved from the command line, and the same commands exist for the tool server', () => inWorkspace(ws => {
  const file = path.join(ws, 'jobs.csv');
  fs.writeFileSync(file, 'site,job_url,title,company,location,description\nindeed,https://sa.indeed.com/viewjob?jk=abc1,Operations Manager,Blue Rides,"Riyadh, Saudi Arabia",Lead daily operations\n');
  const out = JSON.parse(crew(ws, 'discover', 'read-results', '--file', file, '--tool', 'JobSpy', '--save', '--json'));
  assert.equal(out.added.length, 1, JSON.stringify(out));
  const links = JSON.parse(crew(ws, 'discover', 'boards', '--json'));
  for (const id of ['google', 'bayt', 'gulftalent', 'naukrigulf', 'linkedin', 'indeed']) assert.ok(links.boards.some(b => b.board === id && b.links.length > 0), id);
  assert.match(crew(ws, 'discover', 'page-script', '--board', 'bayt'), /cards/);
  const { McpServer } = require('../../lib/mcp/server');
  const tools = new McpServer({ workspaceDir: ws }).tools;
  const actions = tools.get('crew_discover_sweep').inputSchema.properties.action.enum;
  for (const road of ROADS) assert.ok(actions.includes(road), road);
}));

test('a text handed to the tool server is never taken for a file on the disk', () => inWorkspace(async ws => {
  const outside = path.join(os.tmpdir(), `crew-outside-${process.pid}.json`);
  fs.writeFileSync(outside, JSON.stringify([{ title: 'Secret', company: 'X', url: 'https://x.example/1' }]));
  try {
    const { McpServer } = require('../../lib/mcp/server');
    const out = await new McpServer({ workspaceDir: ws }).discoverByAction({ action: 'read_results', results: outside }).catch(e => ({ error: e.message, jobs: [] }));
    assert.equal(out.jobs.length, 0);
  } finally { fs.rmSync(outside, { force: true }); }
}));

test('a counting link keeps the address it carries', () => {
  assert.equal(normalizeJobUrl('https://click.mail.example/?sid=AbC123&u=9'), 'https://click.mail.example/?sid=AbC123&u=9');
  assert.equal(normalizeJobUrl('https://jobs.example.com/1?sid=AbC123'), 'https://jobs.example.com/1');
});

test('every page the job search points to stands beside it, in the sources and in the plugin', () => {
  for (const root of ['skills', 'plugins/jobhunt-crew/skills']) {
    const folder = path.join(repo, root, 'find-jobs');
    const text = fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8');
    for (const page of ['boards.md', 'alerts.md', 'services.md']) {
      assert.ok(text.includes(`\`${page}\``), `SKILL.md points to ${page}`);
      assert.ok(fs.existsSync(path.join(folder, page)), `${root}/${page}`);
    }
  }
});
