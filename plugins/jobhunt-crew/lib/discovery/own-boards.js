'use strict';

/**
 * JobHunt Crew — The search learns from every find
 *
 * A job found by hand, by the user or by the assistant, usually stands on its employer's own job
 * board. That board is remembered for this user, so the next search reads all of it. The same
 * knowledge answers "why did you miss this one?": the title, the place, or a source nobody knew.
 *
 * @module lib/discovery/own-boards
 */

const fs = require('fs');
const path = require('path');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const LIMIT = 300;
const fileOf = workspace => path.join(workspace, '.crew', 'search', 'my-boards.json');

// Host and path of an advert -> the board it belongs to. Names that are a system's own pages are no employer.
const NOT_AN_EMPLOYER = /^(?:www|app|api|jobs|careers?|boards?|embed|help|support|status|blog|docs|static|assets|cdn|hire|apply|view|search)$/i;
const SYSTEMS = [
  [/^(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io$/, 'greenhouse', p => p[0]],
  [/^jobs\.lever\.co$/, 'lever', p => p[0]],
  [/^jobs\.ashbyhq\.com$/, 'ashby', p => p[0]],
  [/^apply\.workable\.com$/, 'workable', p => p[0]],
  [/^ats\.rippling\.com$/, 'rippling', p => (/^[a-z]{2}-[A-Z]{2}$/.test(p[0] || '') ? p[1] : p[0])],
  [/^(?:www\.)?careers-page\.com$/, 'manatal', p => p[0]],
  [/^([a-z0-9-]+)\.recruitee\.com$/, 'recruitee'],
  [/^([a-z0-9-]+(?:\.(?:na|eu))?)\.teamtailor\.com$/, 'teamtailor'],
  [/^([a-z0-9-]+)\.jobs\.personio\.(?:de|com)$/, 'personio'],
  [/^([a-z0-9-]+)\.bamboohr\.com$/, 'bamboohr'],
  [/^([a-z0-9-]+)\.pinpointhq\.com$/, 'pinpoint'],
  [/^([a-z0-9-]+)\.breezy\.hr$/, 'breezy'],
  [/^([a-z0-9-]+)\.applytojob\.com$/, 'jazzhr'],
  [/^([a-z0-9-]+)\.hire\.trakstar\.com$/, 'trakstar'],
  [/^(?:www\.)?recruiterflow\.com$/, 'recruiterflow', p => (p[1] === 'jobs' ? p[0] : '')],
  [/^(?:jobs|careers)\.smartrecruiters\.com$/, 'smartrecruiters', p => p[0]],
  [/^([a-z0-9-]+\.eightfold\.ai)$/, 'eightfold']
];

/** @returns {{ats: string, slug: string}|null} */
function boardFromUrl(link) {
  let url;
  try { url = new URL(link); } catch (_) { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch (_) { return p; } });
  for (const [re, ats, pick] of SYSTEMS) {
    const m = host.match(re);
    if (!m) continue;
    const slug = pick ? pick(parts) : m[1];
    return slug && /^[\w.-]{2,80}$/.test(slug) && !NOT_AN_EMPLOYER.test(slug) ? { ats, slug } : null;
  }
  const workday = host.match(/^([a-z0-9_-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (workday) {
    const site = parts.find(p => !/^[a-z]{2}(?:-[a-z]{2})?$/i.test(p));
    return site && site !== 'wday' ? { ats: 'workday', slug: `${workday[1]}.${workday[2]}/${site}` } : null;
  }
  if (/^[a-z0-9-]+\.zohorecruit\.(?:com|in|eu|sa|com\.au)$/.test(host) && parts[0] === 'jobs' && parts[1]) return { ats: 'zoho', slug: `${host}/${parts[1]}` };
  if (/^[a-z0-9-]+\.taleo\.net$/.test(host) && parts[0] === 'careersection' && parts[1] && parts[1] !== 'rest') return { ats: 'taleo', slug: `${host}/${parts[1]}` };
  const advert = parts.findIndex(p => /^(?:Job|Folder|Project|Pipeline)Detail$/.test(p));
  if (advert > 0) return { ats: 'avature', slug: [host, ...parts.slice(0, advert)].join('/') };
  const at = parts.indexOf('sites');
  if (/^[a-z0-9.-]+\.oraclecloud\.com$/.test(host) && at > 0 && parts[at + 1]) return { ats: 'oracle', slug: `${host}/${parts[at + 1]}` };
  return null;
}

function myBoards(workspace) {
  try {
    const rows = JSON.parse(fs.readFileSync(fileOf(workspace), 'utf8'));
    return Array.isArray(rows) ? rows.filter(b => b && b.ats && b.slug) : [];
  } catch (_) { return []; }
}

/** One board, one key, also when it is written as a host and a site. */
function keyOf({ ats, slug, target }) {
  const t = target && target.site ? `${target.host ? target.host.replace(/\.myworkdayjobs\.com$/, '') : `${target.tenant}.${target.dc}`}/${target.site}` : slug;
  return `${ats}:${t}`.toLowerCase();
}

/** Remembers the boards behind these jobs. @returns {object[]} the new ones */
function learnBoards(workspace, jobs, known = []) {
  const rows = myBoards(workspace);
  const seen = new Set([...rows, ...known].map(keyOf));
  const fresh = [];
  for (const job of jobs) {
    const board = boardFromUrl(job.url || '');
    if (!board || seen.has(`${board.ats}:${board.slug}`.toLowerCase())) continue;
    seen.add(`${board.ats}:${board.slug}`.toLowerCase());
    // An agency advertises for others, so its board is named after itself.
    fresh.push({ ...board, company: board.ats === 'manatal' ? board.slug.replace(/[-_]+/g, ' ') : String(job.company || '').slice(0, 120), since: new Date().toISOString().slice(0, 10) });
  }
  if (fresh.length > 0) {
    fs.mkdirSync(path.dirname(fileOf(workspace)), { recursive: true });
    writeFileAtomicWithRetry(fileOf(workspace), JSON.stringify([...rows, ...fresh].slice(-LIMIT), null, 1) + '\n', 'utf8');
  }
  return fresh;
}

/**
 * Why a job the user shows was not in the list, and what was done about it.
 * @param {string} workspace
 * @param {object} plan - from buildPlan()
 * @param {object} job - { title, company, location, country, url, description }
 * @returns {Promise<{reason: 'found'|'aside'|'title'|'place'|'refused'|'source'|'not reached', why: string, fix: string, board?: object, savedAs?: string}>}
 */
async function explainJob(workspace, plan, job) {
  const search = require('./search');
  const sources = require('./sources');
  if (!job || !String(job.title || '').trim()) throw new Error('The job title is needed. A link alone does not say what the job is.');
  if (job.url && !/^[a-z]+:/i.test(job.url)) job = { ...job, url: `https://${job.url}` };
  const made = sources.makeJob('user', job);
  made.country = String(job.country || '').length === 2 ? job.country.toUpperCase() : '';
  const saved = search.findSaved(workspace, made);
  if (saved) return { reason: 'found', why: `It was already saved on ${String(saved.discoveredAt || '').slice(0, 10) || 'an earlier day'}.`, fix: 'Nothing to change. Show it to the user with where it stood in the list.', savedAs: saved.id };
  const verdict = search.judgeFit(made, plan);
  if (verdict.fit === 'no') {
    const reason = /^you (?:refuse|excluded)/.test(verdict.why) ? 'refused' : /^in |^remote|^not remote/.test(verdict.why) ? 'place' : 'title';
    return {
      reason, why: verdict.why,
      fix: { title: 'Search again with this title in "also", so that jobs named like this one are found.', place: 'Ask whether this place should be searched too, then add it to the preferences.', refused: 'The user ruled this out earlier. Ask whether that still holds.' }[reason]
    };
  }
  const board = boardFromUrl(made.url);
  const key = board && `${board.ats}:${board.slug}`.toLowerCase();
  const listed = key && plan.internal.employers.some(e => keyOf(e) === key);
  const result = await search.importJobs(workspace, [{ ...job, keep: true }], plan, []);
  const savedAs = result.added[0] && result.added[0].id;
  if (!savedAs) return { reason: 'source', why: 'The job stands on a source the automatic search did not read.', fix: `It could not be saved: ${(result.rejected[0] || { why: 'it is already there' }).why}. Ask for the missing piece and try again.`, ...(board ? { board } : {}) };
  if (listed) return { reason: 'not reached', why: 'This employer is on the list, but the search had not read it yet, or the job is newer than the last search.', fix: 'The job is saved now. Run the search again to read the rest.', board, savedAs };
  return {
    reason: 'source', why: board ? 'This employer\'s own job board was not known.' : 'The job stands on a site the automatic search does not read.',
    fix: board ? 'The job is saved and the whole board is read from the next search on.' : 'The job is saved. Look through that site for more, and search the web for this employer\'s own careers page.',
    ...(board ? { board } : {}), savedAs
  };
}

module.exports = { boardFromUrl, myBoards, learnBoards, explainJob };
