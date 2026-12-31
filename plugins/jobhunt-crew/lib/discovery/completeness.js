'use strict';

/**
 * JobHunt Crew — Completeness check
 *
 * Compares open jobs collected by an independent route (another board, a search engine, the
 * user's own list) with what the search saved, and names every one that was missed.
 *
 * @module lib/discovery/completeness
 */

const fs = require('fs');
const path = require('path');
const { JobSet, judgeFit, searchDir } = require('./search');
const { fold } = require('./places');
const { tokensOf } = require('./titles');

function looseMatch(row, jobs) {
  const company = fold(row.company);
  if (company.length < 3) return null;
  const title = new Set(tokensOf(row.title));
  return jobs.find(j => {
    const other = fold(j.company);
    if (!other || !(other === company || ` ${other} `.includes(` ${company} `) || ` ${company} `.includes(` ${other} `))) return false;
    const words = new Set(tokensOf(j.title));
    const shared = [...title].filter(t => words.has(t)).length;
    return shared > 0 && shared / Math.min(title.size, words.size) >= 0.75;
  }) || null;
}

/**
 * @param {string} workspace
 * @param {object[]} rows - {title, company, location, url}
 * @param {object} plan
 */
function measureCompleteness(workspace, rows, plan) {
  const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; } };
  const saved = Object.values(read(path.join(workspace, '.crew', 'snapshot.json'), { jobs: {} }).jobs || {});
  const aside = read(path.join(searchDir(workspace), 'state.json'), { aside: [] }).aside;
  const [savedSet, asideSet] = [new JobSet(), new JobSet()];
  saved.forEach(j => savedSet.add(j));
  aside.forEach(j => asideSet.add({ ...j }));

  const out = { checked: 0, found: 0, setAside: [], missed: [], notAMatch: [] };
  for (const row of rows) {
    const verdict = judgeFit({ company: '', location: '', ...row }, plan);
    if (verdict.fit === 'no') { out.notAMatch.push({ title: row.title, company: row.company, why: verdict.why }); continue; }
    out.checked++;
    if (savedSet.find(row) || looseMatch(row, saved)) { out.found++; continue; }
    const put = asideSet.find(row) || looseMatch(row, aside);
    if (put) out.setAside.push({ title: row.title, company: row.company, why: put.why });
    else out.missed.push({ title: row.title, company: row.company, location: row.location, url: row.url });
  }
  out.share = out.checked > 0 ? Math.round((out.found / out.checked) * 100) : null;
  return out;
}

module.exports = { measureCompleteness };
