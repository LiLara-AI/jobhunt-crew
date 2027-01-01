'use strict';

/**
 * JobHunt Crew — Record of what was sent
 *
 * One file per application (Application.md, beside the CV) and one list for the whole search
 * (.crew/applied.json), so the follow-up date and earlier applications to the same employer are
 * never a matter of memory. It notes what a person has already sent; it sends nothing.
 *
 * @module lib/crew/applied
 */

const fs = require('fs');
const path = require('path');
const { packFolder } = require('../honest-cv/apply-pack');

const FRIDAY_WEEKEND = new Set(['SA', 'KW', 'QA', 'BH', 'OM', 'EG', 'JO', 'IQ', 'YE', 'SD', 'DZ', 'LY', 'SY', 'PS']);
const day = date => date.toISOString().slice(0, 10);
const same = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\b(?:llc|ltd|inc|co|company|group|gmbh|est)\b/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
const fileOf = workspace => path.join(workspace, '.crew', 'applied.json');

function readApplied(workspace) {
  try {
    const rows = JSON.parse(fs.readFileSync(fileOf(workspace), 'utf8'));
    if (!Array.isArray(rows)) throw new Error('not a list');
    return rows;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`.crew/applied.json could not be read (${err.message})`);
  }
}

/** A week later, moved on to the next working day of that country. */
function followUpDay(appliedOn, country) {
  const weekend = FRIDAY_WEEKEND.has(String(country || '').toUpperCase()) ? [5, 6] : [6, 0];
  const date = new Date(`${appliedOn}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 7);
  while (weekend.includes(date.getUTCDay())) date.setUTCDate(date.getUTCDate() + 1);
  return day(date);
}

/**
 * Saves an application, or updates it when the same job is given again.
 * @returns {{ file: string, followUpOn: string, earlier: Object[] }} `earlier`: other applications to this employer
 */
function recordApplied(workspace, { company, title, jobId, url, appliedOn, country, answers, letter, notes, day7Sent, day14Sent }) {
  if (!company || !title) throw new Error('The employer and the job title are needed to save an application.');
  const rows = readApplied(workspace);
  const old = rows.find(r => (jobId && r.jobId === jobId) || (same(r.company) === same(company) && same(r.title) === same(title)));
  const date = appliedOn === undefined && old ? old.appliedAt : day(appliedOn === undefined ? new Date() : new Date(appliedOn));
  const row = {
    ...old, company, title, jobId: jobId || (old && old.jobId) || null, url: url || (old && old.url) || '', status: (old && old.status) || 'applied',
    appliedAt: date, followUpOn: old && old.appliedAt === date ? old.followUpOn : followUpDay(date, country),
    day7FollowUpSent: day7Sent === undefined ? Boolean(old && old.day7FollowUpSent) : day7Sent === true,
    day14FollowUpSent: day14Sent === undefined ? Boolean(old && old.day14FollowUpSent) : day14Sent === true
  };
  const dir = packFolder(workspace, company, title, jobId);
  const file = path.join(dir, 'Application.md');
  row.file = path.relative(workspace, file);

  const oneLine = v => String(v === undefined || v === null ? '' : v).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
  const lines = [`# ${title}, ${company}`, '', `- Sent: ${row.appliedAt}`, `- Follow up on: ${row.followUpOn}${row.day7FollowUpSent ? ' (done)' : ''}`, ...(row.url ? [`- Link: ${row.url}`] : [])];
  const given = answers && typeof answers === 'object' ? Object.entries(answers) : [];
  if (given.length) lines.push('', '## Answers in the form', '', '| Question | Answer |', '|---|---|', ...given.map(([q, a]) => `| ${oneLine(q)} | ${oneLine(a)} |`));
  if (letter) lines.push('', '## Letter', '', String(letter).trim());
  if (notes) lines.push('', '## Notes', '', String(notes).trim());
  // An update that only ticks a follow-up must not wipe the answers saved on the first day.
  if (given.length || letter || notes || !fs.existsSync(file)) {
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(dir, 'Application (before).md'));
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  }
  fs.mkdirSync(path.dirname(fileOf(workspace)), { recursive: true });
  const temp = `${fileOf(workspace)}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify([...rows.filter(r => r !== old), row], null, 2)}\n`, 'utf8');
  fs.renameSync(temp, fileOf(workspace));
  const earlier = rows.filter(r => r !== old && same(r.company) === same(company)).map(r => ({ title: r.title, appliedAt: r.appliedAt }));
  return { file, followUpOn: row.followUpOn, earlier };
}

module.exports = { recordApplied, readApplied, followUpDay, sameEmployer: (a, b) => Boolean(same(a)) && same(a) === same(b) };
