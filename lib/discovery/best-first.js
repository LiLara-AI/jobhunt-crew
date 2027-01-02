'use strict';

/**
 * JobHunt Crew — Best first
 *
 * A search brings hundreds of adverts. This reads each one against the user and puts them in the
 * order a good adviser would show them: the strong ones, those worth a look, those with a
 * condition the user cannot meet (with the advert's own words), and the unlikely rest. Nothing is
 * hidden, and it is an order, not a verdict: the assistant still reads before it recommends.
 *
 * @module lib/discovery/best-first
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { judgeJob, readPerson } = require('./job-judge');
const { countryName, cityNames, languagesOf, fold } = require('./places');
const { tokensOf, levelOf } = require('./titles');
const { buildShingles, jaccardSimilarity } = require('./jd-similarity');
const { readApplied, sameEmployer } = require('../crew/applied');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

const GROUPS = ['strong', 'look', 'blocked', 'unlikely'];
// Titles that share a word with another trade: an account executive sells.
const NOT_THE_SAME = /\baccount (?:executive|manager|director)\b/i;
const SHORT_NAMES = { SA: ['ksa', 'saudi'], AE: ['uae', 'emirates'], GB: ['uk', 'britain', 'england'], US: ['usa', 'u.s.', 'united states'], DE: ['deutschland'], NL: ['holland'] };
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; } };

/** The saved profile, with what this search asked for on top ("only Dubai this time"). */
function readUser(workspace, plan = null) {
  const own = readJson(path.join(workspace, 'dossier.json'), {});
  const dossier = Object.keys(own).length > 0 ? own : readJson(path.join(workspace, '.crew', 'dossier.json'), {});
  const asked = plan ? { titles: [...plan.titles, ...(plan.also || [])], countries: plan.countries.map(c => c.name), cities: plan.cities.map(c => c.name) } : {};
  return { dossier, preferences: { ...(dossier.preferences || {}), ...asked } };
}

/** Words that place an advert in the user's countries: "Saudi Arabia", "السعودية", "KSA", "Riyadh". */
function homeWords(preferences) {
  const { buildPlan } = require('./search-plan');
  let plan;
  try { plan = buildPlan({ titles: ['x'], ...preferences, titles: preferences.titles && preferences.titles.length ? preferences.titles : ['manager'] }); } catch (_) { return null; }
  // Whoever named no city would take any town of the country, and an advert may name only the town.
  if (plan.cities.length === 0) return null;
  const names = plan.countries.flatMap(c => [...['en', 'ar', ...languagesOf(c.code)].map(l => countryName(c.code, l)), ...(SHORT_NAMES[c.code] || [])])
    .concat(plan.cities.flatMap(c => [c.name, ...cityNames(c.name, c.country)]));
  const unique = [...new Set(names.filter(n => n && n.length > 1).map(fold))];
  return unique.length > 0 ? new RegExp(`(?<![\\p{L}])(?:${unique.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}])`, 'u') : null;
}

/** One job against one user. @returns {{group: string, rank: number, why: string, doubt: string, quote: string}} */
function placeInOrder(job, person, home = null) {
  const judged = judgeJob(job, person);
  const note = job.why || job.fitNote || '';
  const text = String(job.description || '');
  // The search has settled that this place is one of the user's.
  const [barrier] = judged.blockers.filter(b => !(b.type === 'place' && job.fit === 'yes' && /did not ask for/.test(b.why)));
  // Without a title to compare with, the search's own match is all there is.
  const same = judged.workMatch === 'same' || !(person.wantedTitles.length || person.pastTitles.length);
  const belowLevel = judged.gaps.some(g => /below your level|expect a lower level/.test(g));
  const openPlace = /remote|place|distance|city is not stated|countr/.test(note);
  const silent = openPlace && !/remote/.test(note) && home && !/city is not stated|distance/.test(note) && text.length > 400 && !home.test(fold(`${job.location} ${text}`));
  // The search has settled the place; a list of tools matters only when it weighed on the answer.
  // That a visa is needed holds for the whole country, so it is no news about this job.
  const real = judged.gaps.filter(g => !/^Check: the posting gives no place|^You would need an employer visa/.test(g) && !(job.fit === 'yes' && /^It is in .* not in /.test(g)) && !(judged.verdict === 'apply' && /^Named in the requirements/.test(g)));
  const askNationality = real.find(g => /open only to nationals/.test(g));
  const demand = real.find(g => /^It asks for experience in|^It requires |^Your record does not show this kind of experience/.test(g));
  const wantsThem = judged.fits.some(f => /^Your nationality is one/.test(f));

  // Someone who named posts from manager upwards gets a supervisor's post as a second choice.
  const rung = levelOf(job.title);
  const wantedRungs = person.wantedTitles.map(levelOf).filter(l => l !== null);
  const stepDown = rung !== null && wantedRungs.length > 0 && rung < Math.min(...wantedRungs);

  let group = 'unlikely';
  // A page read as one long line says little about which words belong to a licence.
  const loose = barrier && barrier.type === 'licence' && text.split('\n').length < 5;
  if (barrier && !loose) group = 'blocked';
  else if (job.fit === 'yes') group = same && !belowLevel && !stepDown && !askNationality && !demand ? 'strong' : judged.workMatch === 'other' && (judged.levelMatch !== 'fits' || NOT_THE_SAME.test(job.title)) ? 'unlikely' : 'look';
  else if (!silent && same && judged.verdict !== 'skip' && !/of another trade/.test(note) && !(openPlace && /related job/.test(note))) group = 'look';
  // Without its text an advert is known by title and place only.
  if (group === 'strong' && text.length < 200) group = 'look';

  // One of the titles the user asked for, word for word, comes before its synonyms.
  const mine = new Set(tokensOf(job.title));
  const asked = person.wantedTitles.some(t => { const words = tokensOf(t); return words.length > 1 && words.every(w => mine.has(w)); });
  // "Team leader" before "specialist" for someone who wants to lead a team.
  const rightRung = rung !== null && person.wantedTitles.some(t => levelOf(t) === rung);
  const rank = judged.score + (rightRung ? 0.7 : 0) + (job.fit === 'yes' ? 1 : 0) + (asked ? 1 : 0) + (wantsThem ? 1 : 0) - (openPlace ? 0.5 : 0) - (belowLevel || stepDown ? 1 : 0) - (judged.confidence === 'low' ? 0.2 : 0);
  return {
    group, rank: Math.round(rank * 100) / 100,
    why: (wantsThem && 'They look for people of your nationality.') || judged.fits[0] || '',
    doubt: group === 'blocked' ? barrier.why : silent ? 'The advert never names your country or city.' : [askNationality, demand, stepDown && 'A step below the posts you named.', note && `${note[0].toUpperCase()}${note.slice(1)}.`, real[0]].filter(Boolean).slice(0, 1).join(' '),
    quote: group === 'blocked' ? String(barrier.quote || '').slice(0, 200) : ''
  };
}

/**
 * All given jobs, best first inside each group. Answers are kept beside the search, so a long list is read only once.
 * @param {string} workspace
 * @param {object[]} jobs - saved jobs
 * @param {object|null} [plan] - the search plan, when there is one
 * @returns {{strong: object[], look: object[], blocked: object[], unlikely: object[]}} each job with `why`, `doubt`, `quote`,
 *   `workedThere`, `applied` (the day the user applied), `appliedThere` (another job at that employer) and `sameAs` (the same advert elsewhere)
 */
function bestFirst(workspace, jobs, plan = null) {
  const { dossier, preferences } = readUser(workspace, plan);
  const person = readPerson({ dossier, preferences });
  const home = homeWords(preferences);
  const file = path.join(workspace, '.crew', 'search', 'order.json');
  const version = crypto.createHash('sha256').update(JSON.stringify([9, dossier, preferences])).digest('hex').slice(0, 16);
  const kept = readJson(file, {});
  const known = kept.version === version ? kept.jobs : {};
  const fresh = {};
  const out = { strong: [], look: [], blocked: [], unlikely: [] };
  Object.defineProperty(out, 'arabic', { value: Boolean(person.languages.Arabic), enumerable: false });
  for (const job of jobs) {
    const key = `${job.fit}|${job.fitNote || ''}|${(job.description || '').length}|${job.location || ''}`;
    const answer = known[job.id] && known[job.id].key === key ? known[job.id] : { key, ...placeInOrder(job, person, home) };
    fresh[job.id] = answer;
    const { key: _, ...rest } = answer;
    out[rest.group].push({ ...job, ...rest });
  }
  for (const g of GROUPS) out[g].sort((a, b) => b.rank - a.rank || String(b.postedAt || '').localeCompare(String(a.postedAt || '')) || String(a.title).localeCompare(String(b.title)));
  let sent = [];
  try { sent = readApplied(workspace); } catch (_) { /* a damaged record must not hide the jobs */ }
  // People get interviews at a former employer about twice as often as elsewhere.
  const before = (dossier.employers || []).map(e => e && e.name).filter(Boolean);
  for (const job of GROUPS.flatMap(g => out[g])) if (before.some(name => sameEmployer(name, job.company))) job.workedThere = true;
  const top = [...out.strong, ...out.look].slice(0, 150);
  for (const job of sent.length > 0 ? GROUPS.flatMap(g => out[g]) : []) {
    const there = sent.filter(a => sameEmployer(a.company, job.company));
    const same = there.find(a => a.jobId === job.id || fold(a.title) === fold(job.title));
    if (same) job.applied = same.appliedAt; else if (there.length > 0) job.appliedThere = `${there[0].title}, ${there[0].appliedAt}`;
  }
  // An agency and the employer often post the same job under two names.
  const prints = top.map(j => ((j.description || '').length > 600 ? buildShingles(j.description) : null));
  top.forEach((job, i) => {
    if (!prints[i]) return;
    const twin = top.slice(0, i).find((other, n) => prints[n] && other.company !== job.company && jaccardSimilarity(prints[i], prints[n]) >= 0.7);
    if (twin) job.sameAs = `${twin.title}, ${twin.company}`;
  });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomicWithRetry(file, JSON.stringify({ version, jobs: { ...known, ...fresh } }), 'utf8');
  } catch (_) { /* only a shortcut for the next time */ }
  return out;
}

module.exports = { bestFirst, placeInOrder, homeWords, readUser, GROUPS };
