'use strict';

/** Plain-language front door: skill names, links, setup length and the words a user may see. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudePluginCompiler } = require('../../lib/compiler/claude-plugin');
const { CareerDossier } = require('../../lib/honest-cv/dossier');
const { McpServer } = require('../../lib/mcp/server');

const root = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const FLOW_SKILLS = ['jobhunt', 'setup', 'update', 'career-advisor', 'contacto', 'interview-prep', 'offer-review'];
const FLOW_AGENTS = ['dispatcher', 'liaison', 'gemini-desktop-companion'];
const ALL_SKILLS = [...FLOW_SKILLS, 'find-jobs', 'judge-job', 'honest-cv', 'humanize-cv', 'resume-enhancer', 'apply-multi-vacancy'];
const skill = name => read(`skills/${name}/SKILL.md`);

// Words that belong to the inside of the plugin.
const INSIDE = /\b(?:dossiers?|ledger|claims?(?:[ _-]?ids?)?|gates?|snapshot|workspace|sweeps?|triage[ds]?|pipeline|verification|verified|unverified|artifacts?|apply[- ]packs?|MCP|JSON|CLI|AST|hash|blocked|crew_\w+|(?:find-jobs|judge-job|honest-cv|contacto|interview-prep|offer-review|career-advisor))\b|\[?\bC-\d+\b|\bCONFIRM\b|\.crew\b/i;
const spoken = text => text.split(/\r?\n/).filter(l => /^> ?/.test(l)).map(l => l.replace(/^> ?/, ''));

test('front door names every skill, and every skill it names is real', () => {
  const text = skill('jobhunt');
  for (const name of ALL_SKILLS.filter(n => n !== 'jobhunt')) assert.ok(text.includes(`\`${name}\``), `jobhunt must route to ${name}`);
  for (const dir of fs.readdirSync(path.join(root, 'skills'))) assert.ok(ALL_SKILLS.includes(dir), `skills/${dir} is missing from the front door`);
  const routed = text.slice(text.indexOf('| They say or send'), text.indexOf('- **Vague**'));
  for (const [, name] of routed.matchAll(/`([a-z]+(?:-[a-z]+)*)`/g)) assert.ok(ALL_SKILLS.includes(name), `unknown skill in the table: ${name}`);
});

test('skill descriptions survive the bundle and fit the host limits', () => {
  const compiler = new ClaudePluginCompiler();
  for (const name of FLOW_SKILLS) {
    const parsed = compiler._readDiskSkill(name);
    assert.ok(parsed, `${name}: frontmatter must parse`);
    assert.equal(parsed.name, name);
    assert.ok(parsed.description.length >= 100 && parsed.description.length <= 1024, `${name}: ${parsed.description.length} characters`);
    assert.doesNotMatch(parsed.description, /[<>"]/);
    assert.match(parsed.description, /[\u0600-\u06FF]/, `${name}: needs Arabic wording too`);
    assert.doesNotMatch(parsed.description, INSIDE, `${name}: inside word in the description`);
  }
});

test('skills and agents only call tools that exist', () => {
  const { tools } = new McpServer({ workspace: os.tmpdir() });
  const files = [...FLOW_SKILLS.map(n => `skills/${n}/SKILL.md`), ...FLOW_AGENTS.map(n => `agents/${n}.md`), 'rules/AGENTS.md'];
  for (const file of files) {
    for (const [name] of read(file).matchAll(/\bcrew_[a-z_]+[a-z]\b/g)) {
      if (name !== 'crew_tool_name') assert.ok(tools.has(name), `${file}: unknown tool ${name}`);
    }
  }
});

test('nothing from the inside appears in what the user is shown', () => {
  let lines = 0;
  for (const file of [...FLOW_SKILLS.map(n => `skills/${n}/SKILL.md`), ...FLOW_AGENTS.map(n => `agents/${n}.md`)]) {
    for (const line of spoken(read(file))) {
      lines++;
      assert.doesNotMatch(line, INSIDE, `${file}: ${line}`);
    }
  }
  assert.ok(lines >= 15, 'the example messages must be found');
  for (const [file, from, to] of [['README.md', '## Just say it', '## Install'], ['README.ar.md', '## قول', '## التثبيت']]) {
    const text = read(file);
    assert.ok(text.indexOf(from) > 0 && text.indexOf(to) > text.indexOf(from), `${file}: starts with what to say`);
    assert.doesNotMatch(text.slice(text.indexOf(from), text.indexOf(to)), INSIDE, file);
  }
});

test('setup asks five things at most, in one message', () => {
  const text = skill('setup');
  const step = text.slice(text.indexOf('## 2.'), text.indexOf('## 3.'));
  const own = step.split('\n').filter(l => /^\d+\. /.test(l));
  const shown = spoken(step).filter(l => /^\d+\. /.test(l));
  assert.equal(own.length, 5);
  assert.ok(shown.length > 0 && shown.length <= 5);
  assert.match(step, /One friendly message/);
});

test('the profile shape in setup matches the shared one and loads in the engine', () => {
  const json = skill('setup').match(/```json\n([\s\S]*?)\n```/)[1];
  const shape = JSON.parse(json);
  assert.deepEqual(Object.keys(shape.preferences).sort(), ['cities', 'countries', 'fields', 'languages', 'noticePeriod', 'refuses', 'relocation', 'salaryFloors', 'titles', 'workModes', 'workRights']);
  assert.deepEqual(Object.keys(shape.gaps[0]), ['from', 'to', 'note']);
  assert.deepEqual(Object.keys(shape.preferences.salaryFloors[0]), ['amount', 'currency', 'period', 'place']);
  assert.equal(shape.claims[0].status, 'VERIFIED');
  // A sample value in the shape ends up in a real person's profile.
  assert.doesNotMatch(json.replace(/"(?:schemaVersion|id|employerId|status|category)": "[^"]*"/g, ''), /: \d|\d{4}/);

  shape.employers[0].startDate = '2021-03';
  shape.employers[0].endDate = '2023-11';
  const loaded = new CareerDossier(shape);
  assert.equal(loaded.employers[0].startDate, '2021-03');
  assert.equal(loaded.claims[0].status, 'VERIFIED');
});

test('the rules are short, keep the hard limits and drop the rituals', () => {
  const rules = read('rules/AGENTS.md');
  assert.ok(rules.split('\n').length <= 110);
  for (const must of [/A person presses Submit/, /one-time codes, Nafath, CAPTCHA/, /never marked down, hidden or closed for its age/, /404 or 410/, /\.pii-denylist/, /The user is believed/]) assert.match(rules, must);
  assert.doesNotMatch(rules, /\bTier\b|\[C-xx\]|blocks the pack/);
});

test('the READMEs make no claim to beat others or to find everything', () => {
  for (const file of ['README.md', 'README.ar.md']) {
    assert.doesNotMatch(read(file), /better than|the best (?:tool|plugin|job)|#1|(?:every|all) (?:open )?jobs? (?:in|on)|finds? (?:every|all) |never miss|أحسن من|أفضل من|كل الوظايف|كل الوظائف/i, file);
  }
});
