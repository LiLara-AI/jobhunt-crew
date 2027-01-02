'use strict';

/**
 * JobHunt Crew — Job search
 *
 * Runs a search plan: reads the sources in parallel under a time limit, checks title and
 * place, sets the rest aside with a reason, merges duplicates, reads full descriptions,
 * records the jobs, and reports what was and was not searched. An interrupted or timed-out
 * search picks up where it stopped.
 *
 * @module lib/discovery/search
 */

const fs = require('fs');
const path = require('path');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');
const { normalizeJobUrl, generateRequisitionKey } = require('../guardrails/dedup');
const { fold, countryName, resolvePlace, distanceKm, kmToNuts, neighboursOf } = require('./places');
const { matchTitle, tokensOf } = require('./titles');
const sources = require('./sources');
const { refusedByName, refusedByBusiness } = require('./job-judge');
const { bestFirst } = require('./best-first');
const { writeJobPage } = require('./job-page');
const { learnBoards } = require('./own-boards');

const NEAR_KM = 50;
const COMMUTE_KM = 100;
const SAVE_EVERY_MS = 4000;

/** @returns {{fit: 'yes'|'check'|'no', why: string}} */
function matchPlace(job, plan) {
  const place = resolvePlace([job.location, job.country && countryName(job.country)].filter(Boolean).join(', '));
  const wanted = plan.countries.map(c => c.code);
  const remote = place.remote || job.workMode === 'remote';
  const where = place.cities[0] || (place.countries.length > 0 ? place.countries.slice(0, 2).map(c => countryName(c)).join(', ') : job.location);
  const inCountry = place.countries.some(c => wanted.includes(c));

  // A vague place ("Memorial Care Center") is read together with where this employer's other posts are.
  const elsewhere = place.countries.length === 0 && (job.hiresIn || []).length > 0 && !job.hiresIn.some(c => wanted.includes(c));
  const hires = elsewhere ? job.hiresIn.slice(0, 2).map(c => countryName(c)).join(', ') : '';

  if (remote) {
    // An employer that hires next door may hire here too; further away is a no.
    if (elsewhere && !job.hiresIn.some(c => neighboursOf(wanted).has(c)) && !/anywhere|world|global|international/i.test(job.location)) return { fit: 'no', why: `remote, and the employer hires in ${hires}` };
    if (place.countries.length > 0 && wanted.length > 0 && !inCountry) return { fit: 'no', why: `remote, but only for ${where}` };
    if (!plan.remote && plan.cities.length > 0 && !inCountry) return { fit: 'check', why: 'remote post, the country is not stated' };
    return place.countries.length === 0 ? { fit: 'check', why: 'remote, check which countries they hire from' } : { fit: 'yes', why: '' };
  }
  if (plan.remoteOnly && place.countries.length > 0) return { fit: 'no', why: `not remote (${where})` };
  if (elsewhere) return { fit: 'no', why: `in ${hires}, like the employer's other posts` };
  if (place.countries.length === 0) return { fit: 'check', why: job.location ? `place not clear (${job.location.slice(0, 60)})` : 'the place is not stated' };
  if (!inCountry) return { fit: 'no', why: `in ${where}` };
  if (plan.cities.length === 0) return { fit: 'yes', why: '' };
  if (job.regions && job.regions.length > 0) {
    // European services name the district by code: the city's own, one next to it, or elsewhere.
    if (job.regions.some(r => plan.cities.some(c => (c.regions || []).includes(r)))) return { fit: 'yes', why: '' };
    const away = job.regions.flatMap(r => plan.cities.map(c => {
      const km = kmToNuts(c, r);
      if (km !== null) return km;
      // No position for this district: the same part of the country may be near, and without a district of the user's city nothing is ruled out.
      return (c.regions || []).length === 0 || c.regions.some(n => n.slice(0, 3) === r.slice(0, 3)) ? COMMUTE_KM : Infinity;
    }));
    return Math.min(...away) <= COMMUTE_KM ? { fit: 'check', why: `in a district nearby (${job.location}), check the town` } : { fit: 'no', why: `in ${job.location}` };
  }
  if (place.spots.length === 0) {
    const named = String(job.location || '').split(/[,/()]/).map(s => s.trim()).filter(s => s && resolvePlace(s).countries.length === 0 && !/^[A-Z]{2,3}$/.test(s) && s.split(' ').length < 4);
    return { fit: 'check', why: named.length > 0 ? `check the distance to ${named[0]}` : `the city is not stated (${where})` };
  }
  let nearest = Infinity;
  for (const spot of place.spots) for (const c of plan.cities) if (spot.cc === c.country) nearest = Math.min(nearest, distanceKm(spot, { lat: c.lat, lon: c.lon }));
  if (nearest <= NEAR_KM) return { fit: 'yes', why: '' };
  if (nearest <= COMMUTE_KM) return { fit: 'check', why: `${place.cities[0]}, about ${nearest} km away` };
  return { fit: 'no', why: `in ${place.cities[0]}, not ${plan.cities.map(c => c.name).join(' or ')}` };
}

const COMPANY_FORM = /\b(?:gmbh|co kg|kg|ag|se|ug|mbh|e v|ev|inc|llc|ltd|limited|plc|corp|corporation|company|co|sa|sas|sarl|srl|spa|bv|nv|ab|as|oy|oyj|aps|a s|sp z o o|pte|pty|pvt|group|holding|wll|fzco|fz llc|llp|lp)\b/g;
const companyKey = name => fold(name).replace(COMPANY_FORM, ' ').replace(/\s+/g, ' ').trim() || fold(name);

/** Company, exact title and place words agree: the same post advertised in two places. */
function sameJobKey(job) {
  const place = resolvePlace([job.location, job.country && countryName(job.country)].filter(Boolean).join(', '));
  const company = companyKey(job.company);
  if (!company) return null;
  return `${company}|${[...new Set(tokensOf(job.title))].sort().join(' ')}|${place.cities.slice().sort()[0] || place.countries[0] || (place.remote ? 'remote' : fold(job.location))}`;
}

/** The employer's own page beats a job board, and a national service beats a remote aggregator. */
const SOURCE_RANK = { eures: 2, jobtech: 2, nav: 2, jobroom: 2, mycareersfuture: 2, nhs: 2, jobbank: 2, wuzzuf: 2, uncareers: 1, assistant: 2, web: 2, arbeitnow: 3, getonbrd: 3, himalayas: 3, remotive: 3, remoteok: 3, jobicy: 3, weworkremotely: 3, workingnomads: 3,
  jadarat: 2, bayt: 2, gulftalent: 2, naukrigulf: 2, sabbar: 2, linkedin: 2, indeed: 2, glassdoor: 2, akhtaboot: 2, naukri: 2, stepstone: 2, reed: 2, ziprecruiter: 2, forasna: 2,
  jsearch: 2, serpapi: 2, searchapi: 2, theirstack: 2, jobdatalake: 2, adzuna: 3, mansbk: 3, jobrapido: 3, jooble: 3, tanqeeb: 3, google: 4 };
const rankOf = job => SOURCE_RANK[job.source] || 1;

/** "Confidential" and "Private Company" are many employers. */
const NO_NAME = /confidential|private company|undisclosed|not disclosed|سري/i;
const sameCity = (a, b) => { const y = resolvePlace(b || '').cities; return y.length > 0 && resolvePlace(a || '').cities.some(c => y.includes(c)); };

/** Holds each job once, whatever number of sources carry it. */
class JobSet {
  constructor() {
    this.byUrl = new Map();
    this.byKey = new Map();
    this.byTitle = new Map();
  }

  find(job) {
    const url = normalizeJobUrl(job.url || '');
    const key = sameJobKey(job);
    return (url && this.byUrl.get(url)) || (key && this.byKey.get(key)) || this.sameElsewhere(job);
  }

  /** The same words in the same city on another site, where the employer goes by a longer or a second name. */
  sameElsewhere(job) {
    const list = this.byTitle.get(fold(job.title)) || [];
    if (list.length === 0 || !job.company || NO_NAME.test(job.company)) return null;
    return list.find(j => j.source !== job.source && j.company && !NO_NAME.test(j.company) && sameEmployerName(j.company, job.company) && sameCity(j.location, job.location)) || null;
  }

  index(job, entry) {
    const url = normalizeJobUrl(job.url || '');
    if (url) this.byUrl.set(url, entry);
    const key = sameJobKey(job);
    if (key) this.byKey.set(key, entry);
    const title = fold(job.title);
    if (!this.byTitle.has(title)) this.byTitle.set(title, []);
    if (!this.byTitle.get(title).includes(entry)) this.byTitle.get(title).push(entry);
  }

  /** @returns {{entry: object, isNew: boolean}} the kept job, merged when it was already known */
  add(job) {
    const known = this.find(job);
    if (!known) {
      this.index(job, job);
      return { entry: job, isNew: true };
    }
    if (known !== job) {
      const links = new Set([known.url, job.url, ...(known.alsoOn || [])].filter(Boolean));
      if (rankOf(job) < rankOf(known)) {
        // Keep the better link together with the facts read from it.
        const better = { url: job.url, source: job.source, requisitionId: job.requisitionId, ...(job.more ? { more: job.more } : {}) };
        if (job.company) better.company = job.company;
        Object.assign(known, better);
      }
      if ((job.description || '').length > (known.description || '').length) {
        // A short text from a board may name the one condition that a longer, cut text lacks.
        const short = known.description && known.description.length < 700 && !job.description.includes(known.description.slice(0, 60)) ? `\n${known.description}` : '';
        known.description = job.description + short;
        known.descriptionStatus = job.descriptionStatus;
      }
      for (const k of ['postedAt', 'location', 'workMode', 'compensation', 'deadlineAt']) if (!known[k] && job[k]) known[k] = job[k];
      links.delete(known.url);
      if (links.size > 0) known.alsoOn = [...links];
      this.index(job, known);
    }
    return { entry: known, isNew: false };
  }
}

/** Title, place and the user's refusals together. The first clear "no" decides. */
function judgeFit(job, plan) {
  const company = companyKey(job.company);
  if (company && plan.excludedCompanies.some(c => companyKey(c) === company)) return { fit: 'no', why: `you excluded ${job.company}` };
  const refused = refusedByName(job, plan.refuses);
  if (refused) return { fit: 'no', why: `you refuse ${refused}` };
  const place = matchPlace(job, plan);
  const title = matchTitle(job.title, plan.internal.widened, plan.level);
  if (title.fit === 'no') return title;
  if (place.fit === 'no') return place;
  const doubts = [title, place].filter(r => r.fit === 'check').map(r => r.why);
  return doubts.length > 0 ? { fit: 'check', why: doubts.join('; ') } : { fit: 'yes', why: '' };
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

const searchDir = workspace => path.join(workspace, '.crew', 'search');
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; } };

function save(workspace, name, value) {
  fs.mkdirSync(searchDir(workspace), { recursive: true });
  writeFileAtomicWithRetry(path.join(searchDir(workspace), name), JSON.stringify(value, null, 1) + '\n', 'utf8');
}

function jobId(job) {
  return `job_${generateRequisitionKey(job.company, job.title, normalizeJobUrl(job.url || ''), { location: job.location }).slice(0, 12)}`;
}

let QuickLedger = null;
/** The ledger re-reads its whole file before each entry. For hundreds in a row, remember the tail while nobody else wrote. */
function quickLedger(options) {
  if (!QuickLedger) {
    const { EventLedger } = require('../ledger/ledger');
    QuickLedger = class extends EventLedger {
      unchanged() { return Boolean(this.tail) && fs.existsSync(this.ledgerPath) && fs.statSync(this.ledgerPath).size === this.tail.size; }
      _repairTornTail() { if (!this.unchanged()) super._repairTornTail(); }
      _getLastEvent() { return this.unchanged() ? this.tail : super._getLastEvent(); }
      async appendEvent(data) {
        const event = await super.appendEvent(data);
        const line = JSON.stringify(event);
        const size = fs.statSync(this.ledgerPath).size;
        const expected = this.tail ? this.tail.size + Buffer.byteLength(line) + 1 : size;
        this.tail = size === expected ? { event, line, size } : null;
        return event;
      }
    };
  }
  return new QuickLedger(options);
}

/** Writes jobs to the ledger in one go and refreshes the snapshot once. */
async function recordJobs(workspace, jobs, actor = 'agent:recon') {
  if (jobs.length === 0) return;
  const { replayLedger } = require('../ledger/reducer');
  const crewDir = path.join(workspace, '.crew');
  const ledgerPath = path.join(crewDir, 'ledger.jsonl');
  const ledger = quickLedger({ workspaceDir: workspace, ledgerPath, lockPath: path.join(crewDir, 'ledger.lock') });
  for (const j of jobs) {
    await ledger.appendEvent({
      event: 'JOB_DISCOVERED', actor,
      payload: {
        id: j.id, title: j.title, company: j.company, location: j.location, country: j.country, countryCode: j.country || undefined, url: j.url, source: j.source, channel: j.source,
        requisitionId: j.requisitionId || '', postedAt: j.postedAt || undefined, deadlineAt: j.deadlineAt, compensation: j.compensation, workMode: j.workMode, remoteStatus: j.workMode || undefined,
        description: j.description, descriptionStatus: j.descriptionStatus, fit: j.fit, fitNote: j.why || undefined, alsoOn: j.alsoOn, sourceDetails: j.sourceDetails,
        postedAgeDays: j.postedAt ? Math.max(0, Math.floor((Date.now() - new Date(j.postedAt).getTime()) / 86400000)) : 0
      }
    });
  }
  await replayLedger({ workspaceDir: workspace, ledgerPath, snapshotPath: path.join(crewDir, 'snapshot.json'), rebuild: false });
}

function knownJobs(workspace) {
  const snapshot = readJson(path.join(workspace, '.crew', 'snapshot.json'), { jobs: {} });
  return Object.values(snapshot.jobs || {});
}

/** Runs tasks with a fixed number of workers; stops handing out work once `stop()` is true. */
async function pool(queue, workers, stop, run) {
  await Promise.all(Array.from({ length: workers }, async () => {
    while (queue.length > 0 && !stop()) await run(queue.shift());
  }));
}

const REMEDY = {
  429: 'The site asked for a pause. Run the search again later; it continues with this source.',
  403: 'The site refused automatic reading. Open it in the browser instead.',
  404: 'The employer closed or moved this board.',
  301: 'The employer moved to another system. Look at its careers page.',
  302: 'The employer moved to another system. Look at its careers page.'
};

/**
 * @param {string} workspace
 * @param {object} plan - from buildPlan()
 * @param {object} [options]
 * @param {number} [options.seconds=45] - stop starting new requests after this long
 * @param {boolean} [options.restart] - forget an unfinished search and begin again
 * @param {string[]} [options.only] - source ids to read (all by default)
 * @param {(event: object) => void} [options.onProgress]
 * @param {object} [options.readers] - replaces the live sources in tests
 */
async function runSearch(workspace, plan, options = {}) {
  const started = Date.now();
  const deadline = started + (options.seconds || 45) * 1000;
  const stop = () => Date.now() > deadline;
  if (sources.setFinishBy && !options.readers) sources.setFinishBy(deadline + 8000);
  const tell = options.onProgress || (() => {});
  const readers = options.readers || sources;
  const { ctx, employers, careerSites } = plan.internal;

  let state = readJson(path.join(searchDir(workspace), 'state.json'), null);
  const resumable = state && state.key === plan.key && !state.finished && !options.restart && Date.now() - Date.parse(state.startedAt) < 24 * 3600 * 1000;
  // Searching again within three days goes on with the same list: coverage still names what was found before.
  const sameSearch = state && state.key === plan.key && !options.restart && Date.now() - Date.parse(state.startedAt) < 3 * 86400000;
  if (!resumable) state = { key: plan.key, startedAt: new Date().toISOString(), rounds: 0, done: {}, reports: {}, aside: [], shown: [], unread: {}, ...(state && state.rounds === 0 && state.imported ? { imported: state.imported } : {}), ...(sameSearch ? { shown: state.shown, carried: (state.shown || []).length, imported: state.imported } : {}) }; // sites read before the first round still count
  state.unread = state.unread || {};
  state.rounds++;

  // Units of work, best first within each lane. Lanes run side by side.
  const lanes = [];
  state.further = state.further || [];
  const searchUnit = (id, q) => { const reader = readers.SEARCHES[id]; return { key: `${id}:${JSON.stringify(q)}`, source: id, name: reader.name, run: () => reader.read(q) }; };
  for (const { id } of plan.api) {
    if (id === 'employers' || (options.only && !options.only.includes(id))) continue;
    const reader = readers.SEARCHES[id];
    lanes.push({ workers: reader.workers || 1, units: [...reader.queries(ctx), ...state.further.filter(f => f.id === id).map(f => f.q)].map(q => searchUnit(id, q)) });
  }
  if (!options.only || options.only.includes('employers')) {
    const byAts = {};
    for (const e of employers) (byAts[e.ats] = byAts[e.ats] || []).push({ key: `${e.ats}:${e.slug}`, source: 'employers', name: 'Employer job boards', employer: e.company || e.slug, tier: e.tier, run: async () => ({ jobs: (await readers.readEmployer({ ...e, terms: ctx.terms, countries: ctx.countries, cities: (plan.cities.length > 0 ? plan.cities : plan.countries).map(c => c.name) })).map(j => ({ ...j, hiresIn: e.hiresIn })) }) });
    for (const units of Object.values(byAts)) lanes.push({ workers: 5, units });
    lanes.push({ workers: 4, units: careerSites.map(s => ({ key: `site:${s.host}`, source: 'employers', name: 'Employer job boards', employer: s.company, tier: 1, run: async () => ({ jobs: await readers.readCareerSite(s) }) })) });
  }
  const unitsNow = () => lanes.flatMap(l => l.units);

  const set = new JobSet();
  const before = knownJobs(workspace);
  const earlier = new Set();
  for (const j of before) { set.add(j); earlier.add(j.id); }
  const byId = new Map(before.map(j => [j.id, j]));
  const asideKeys = new Set(state.aside.map(a => a.key));
  const found = [];           // jobs kept in this round
  // Kept, still without a full description. The last round's leftovers come first.
  const toRead = Object.entries(state.unread).filter(([id]) => byId.has(id)).map(([id, more]) => ({ ...byId.get(id), more, source: byId.get(id).source || byId.get(id).channel, description: byId.get(id).description || '', descriptionStatus: 'none', leftover: true }));
  state.unread = {};
  const toRecord = [];
  const open = new Set();     // kept, not yet in the ledger

  const setAside = (job, why) => {
    const key = normalizeJobUrl(job.url || '') || sameJobKey(job);
    if (asideKeys.has(key)) return;
    asideKeys.add(key);
    state.aside.push({ key, title: job.title, company: job.company, location: job.location, url: job.url, source: job.source, why });
  };
  const keep = (job, verdict) => {
    const known = set.find(job);
    const knownText = known ? (known.description || '').length : 0;
    const { entry, isNew } = set.add(job);
    if (!isNew) {
      // Saved earlier without its text, and this copy has it: complete the saved job.
      if (earlier.has(entry.id) && knownText < 400 && entry.description && entry.description.length >= 400) toRecord.push(entry);
      return false;
    }
    Object.assign(job, { id: jobId(job), fit: verdict.fit, why: verdict.why });
    job.country = job.country || resolvePlace(job.location).countries[0] || '';
    found.push(job);
    open.add(job);
    tell({ type: 'job', job });
    if (job.descriptionStatus === 'full' || !job.more) toRecord.push(job); else if (job.fit === 'yes') toRead.unshift(job); else toRead.push(job);
    return true;
  };

  let flushing = Promise.resolve();
  const flush = () => {
    const batch = toRecord.splice(0);
    flushing = flushing.then(() => recordJobs(workspace, batch)).then(() => batch.forEach(j => open.delete(j)));
    return flushing;
  };
  // The host may cut a call short: what is read so far, and jobs not yet in the ledger, must survive that.
  let savedAt = Date.now();
  const saveProgress = () => {
    if (Date.now() - savedAt < SAVE_EVERY_MS) return;
    savedAt = Date.now();
    save(workspace, 'state.json', { ...state, shown: [...state.shown, ...found.map(j => j.id)], pending: [...open] });
  };
  for (const job of state.pending || []) keep(job, { fit: job.fit, why: job.why });
  delete state.pending;

  const readOne = async unit => {
    const report = state.reports[unit.source] || (state.reports[unit.source] = { name: unit.name, read: 0, found: 0, kept: 0, more: 0, failures: [] });
    try {
      const { jobs, total, next } = await unit.run();
      let kept = 0;
      for (const job of jobs) {
        if (!job.title || job.explicitlyClosed) continue;
        // A list that only gave a web address is judged again once its page is read.
        const verdict = judgeFit(job, plan);
        if (verdict.fit === 'no') setAside(job, verdict.why);
        else if (keep(job, verdict)) kept++;
      }
      report.read++;
      report.found += jobs.length;
      report.kept += kept;
      const further = [next].flat().filter(Boolean);
      if (further.length > 0 && kept > 0) {
        // This search still brings fitting jobs: go on where it stopped.
        for (const q of further) {
          state.further.push({ id: unit.source, q });
          const more = Object.assign(searchUnit(unit.source, q), { lane: unit.lane });
          unit.lane.units.push(more);
          unit.lane.queue.push(more);
        }
      } else if (total > jobs.length) report.more += total - jobs.length;
      state.done[unit.key] = 1;
    } catch (err) {
      if (err.timeUp) return;
      const status = err.statusCode || 0;
      report.failures.push({ what: unit.employer || unit.key.split(':').slice(1).join(':'), why: err.message.slice(0, 140), status, unit: unit.key });
      // A closed board stays closed; anything else is tried again in the next round.
      if ([301, 302, 404, 410].includes(status)) state.done[unit.key] = 1;
      else if (status === 429) unit.lane.blocked = true;
    }
    if (toRecord.length >= 25) flush();
    saveProgress();
  };

  const readDescriptions = async finished => {
    while (true) {
      const job = toRead.shift();
      if (!job) { if (finished()) return; await new Promise(r => setTimeout(r, 100)); continue; }
      if (Date.now() < deadline + 6000) {
        const rough = Boolean(job.more && job.more.rough);
        await readers.fillDescription(job);
        if (job.leftover) {
          if (job.more && !job.descriptionError) { state.unread[job.id] = job.more; continue; }
          // Saved in an earlier round from a list without a place: now the advert has told where it is.
          const now = rough && !job.descriptionError ? judgeFit(job, plan) : null;
          if (now && now.fit === 'no') { Object.assign(job, { fit: 'no', why: now.why }); setAside(job, now.why); } else if (now) Object.assign(job, { fit: now.fit, why: now.why });
          if (job.description) toRecord.push(job);
          continue;
        }
        const refused = refusedByBusiness(job.description, plan.refuses);
        if (job.explicitlyClosed || refused) { found.splice(found.indexOf(job), 1); open.delete(job); setAside(job, refused ? `you refuse ${refused}` : 'the advert is closed'); continue; }
        if (rough && !job.descriptionError) {
          const verdict = judgeFit(job, plan);
          const twin = set.find(job);
          if (verdict.fit === 'no' || (twin && twin !== job)) {
            found.splice(found.indexOf(job), 1);
            open.delete(job);
            if (verdict.fit === 'no') setAside(job, verdict.why); else set.add(job);
            continue;
          }
          Object.assign(job, { fit: verdict.fit, why: verdict.why, id: jobId(job) });
          set.index(job, job);
        }
      }
      if (job.more && !job.descriptionError) state.unread[job.id] = job.more;
      if (!job.leftover) toRecord.push(job);
    }
  };

  let reading = true;
  const describers = Array.from({ length: 8 }, () => readDescriptions(() => !reading));
  await Promise.all(lanes.map(lane => {
    const todo = lane.units.filter(u => !state.done[u.key]);
    todo.forEach(u => { u.lane = lane; });
    lane.queue = todo;
    // Old failures of units about to be retried would otherwise be reported twice.
    for (const u of todo) if (state.reports[u.source]) state.reports[u.source].failures = state.reports[u.source].failures.filter(f => f.unit !== u.key);
    return pool(todo, lane.workers, () => stop() || lane.blocked, readOne);
  }));
  reading = false;
  await Promise.all(describers);
  await flush();
  await flushing;
  if (sources.setFinishBy) sources.setFinishBy(Infinity);

  const allUnits = unitsNow();
  const left = allUnits.filter(u => !state.done[u.key]);
  // A round that only met refusals ends the search instead of asking the user to go on for ever.
  const stuck = left.length > 0 && left.every(u => u.lane && u.lane.blocked || (state.reports[u.source] || { failures: [] }).failures.some(f => f.unit === u.key));
  const unread = Object.keys(state.unread).length;
  state.finished = (left.length === 0 || stuck) && unread === 0;
  state.shown.push(...found.map(j => j.id));
  // Slow sites can keep a large market busy for a quarter of an hour. Once a round adds next to nothing, the rest is not worth the wait.
  // Employers known to hire in this country and field are always read to the end.
  const goOn = !state.finished && (unread > 0 || state.rounds < 3 || left.some(u => u.tier === 1 && !u.lane.blocked) || found.length >= 0.005 * state.shown.length);
  const seconds = Math.round((Date.now() - started) / 1000);
  state.seconds = (state.seconds || 0) + seconds;
  // What the user waits for is the end of the first round that brought something, not the first hit inside it.
  if (state.firstResultSeconds === undefined && found.length > 0) state.firstResultSeconds = state.seconds;
  save(workspace, 'state.json', state);

  const coverage = coverageReport(plan, state, allUnits, require('./roads').pagesRead(workspace, plan));
  save(workspace, 'coverage.json', coverage);
  const ranked = rankFound(workspace, found, plan);
  save(workspace, 'new-jobs.json', ranked);
  const listed = writeJobList(workspace, plan);
  const { notSearched, ...readSoFar } = coverage;
  const next = goOn
    ? 'Tell the user the best few so far, then run the same command again.'
    : `${listed.strong} saved jobs are strong, ${listed.look} are worth a look and ${listed.blocked} have a condition the user may not meet. Before you answer: search the ${notSearched.assistantCanSearch.length} web sites of the plan that are left and save what they have${notSearched.readInBrowser.length > 0 ? `, read ${notSearched.readInBrowser.map(b => b.name).join(', ')} in a browser as boards.md says (most adverts stand only there)` : ''}, then run coverage and name every job in "strong".`;
  return {
    next, listed, finished: state.finished, goOn, progress: { done: allUnits.length - left.length, total: allUnits.length, adsToRead: unread }, seconds, totalSeconds: state.seconds, firstResultSeconds: state.firstResultSeconds,
    newInThisRound: ranked.length, newJobs: ranked.slice(0, options.show || 60), allNewJobsFile: '.crew/search/new-jobs.json', newInThisSearch: state.shown.length - (state.carried || 0), knownBefore: before.length, setAside: summariseAside(state.aside), coverage: goOn ? readSoFar : coverage
  };
}

/** Every open job saved so far, best first, as a page the user can open: a long list must not depend on what fits in a chat message. */
function writeJobList(workspace, plan = null) {
  const groups = bestFirst(workspace, knownJobs(workspace).filter(j => j.status !== 'closed'), plan);
  const count = Object.fromEntries(Object.entries(groups).map(([g, jobs]) => [g, jobs.length]));
  return { ...count, file: writeJobPage(workspace, groups, { arabic: groups.arabic }) };
}

/** The jobs of this round in the order a good adviser would show them. */
function rankFound(workspace, jobs, plan) {
  const groups = bestFirst(workspace, jobs.map(j => ({ ...j, fitNote: j.why })), plan);
  return Object.entries(groups).flatMap(([group, list]) => list.map(j => ({
    group, id: j.id, title: j.title, company: j.company, location: j.location, country: j.country, workMode: j.workMode, url: j.url, source: j.source, postedAt: j.postedAt, fit: j.fit, check: j.fitNote || undefined,
    doubt: j.doubt || undefined, quote: j.quote || undefined, applied: j.applied, appliedThere: j.appliedThere, sameAs: j.sameAs, workedThere: j.workedThere, descriptionStatus: j.descriptionStatus, descriptionError: j.descriptionError
  })));
}

function summariseAside(aside) {
  const groups = {};
  for (const { why } of aside) {
    const kind = /^another kind|does not say/.test(why) ? 'another kind of work' : /^in |^remote, |^not remote/.test(why) ? 'another place' : /your level/.test(why) ? 'another level' : /^you (?:refuse|excluded)/.test(why) ? 'your own exclusions' : 'closed or other';
    groups[kind] = (groups[kind] || 0) + 1;
  }
  return { total: aside.length, reasons: groups };
}

function coverageReport(plan, state, units, pages = []) {
  const searched = [];
  const failed = [];
  for (const { id, name } of plan.api) {
    const mine = units.filter(u => u.source === id);
    if (mine.length === 0) continue;
    const r = state.reports[id] || { read: 0, found: 0, kept: 0, more: 0, failures: [] };
    const waiting = mine.filter(u => !state.done[u.key]).length;
    if (r.read > 0) searched.push({ source: name, id, read: r.read, of: mine.length, waiting, found: r.found, fitting: r.kept, ...(r.more > 0 ? { notRead: r.more } : {}) });
    const byStatus = {};
    for (const f of r.failures) (byStatus[f.status] = byStatus[f.status] || []).push(f);
    for (const [status, list] of Object.entries(byStatus)) {
      failed.push({ source: name, count: list.length, why: list[0].why, examples: list.slice(0, 5).map(f => f.what), whatToDo: REMEDY[status] || 'Run the search again; it retries what failed.' });
    }
    if (r.read === 0 && r.failures.length === 0) failed.push({ source: name, count: waiting, why: 'not reached yet', examples: [], whatToDo: 'Run the search again to continue.' });
  }
  const imported = state.imported || {};
  const open = s => ({ source: s.name, id: s.id, open: s.open[0], search: s.search[0] });
  const listed = new Map([...plan.web, ...plan.browser].map(s => [s.id, s.name]));
  for (const [id, t] of Object.entries(imported)) if (listed.has(id) || (t.found > 0 && !['assistant', 'web', 'user'].includes(id))) searched.push({ source: listed.get(id) || id, id, by: 'assistant', found: t.found, fitting: t.kept });
  return {
    at: new Date().toISOString(), finished: Boolean(state.finished), searched, failed,
    ...(plan.internal.leftOut > 0 ? { employersLeftOut: plan.internal.leftOut } : {}),
    notSearched: {
      // Most adverts of the Gulf and Egypt stand only on these. They open in any browser without an account.
      readInBrowser: plan.countries.length > 0 && !plan.remoteOnly ? require('./board-pages').boardsToRead(plan, pages) : [],
      assistantCanSearch: plan.web.filter(s => !imported[s.id]).map(open),
      userCanSearch: plan.browser.filter(s => !imported[s.id]).map(s => ({ ...open(s), why: s.why })),
      careerPagesByHand: plan.careerPagesByHand
    },
    limits: 'No search can promise every job: posts that are never advertised online, or only on sites listed as not searched, are missing here.'
  };
}

/** The last search's coverage, together with what the assistant went through since. */
function readCoverage(workspace, plan) {
  const state = readJson(path.join(searchDir(workspace), 'state.json'), { done: {}, reports: {} });
  const fresh = coverageReport(plan, state, [], require('./roads').pagesRead(workspace, plan));
  const report = readJson(path.join(searchDir(workspace), 'coverage.json'), fresh);
  // Every job of this search, best first, so that none is forgotten in the answer.
  const mine = new Set(state.shown || []);
  const kept = knownJobs(workspace).filter(j => mine.has(j.id));
  const groups = bestFirst(workspace, kept, plan);
  const row = j => ({ id: j.id, title: j.title, company: j.company, location: j.location, url: j.url, postedAt: j.postedAt, ...(j.doubt ? { doubt: j.doubt } : {}), ...(j.quote ? { quote: j.quote } : {}), ...(j.applied ? { applied: j.applied } : {}), ...(j.appliedThere ? { appliedThere: j.appliedThere } : {}), ...(j.sameAs ? { sameAs: j.sameAs } : {}), ...(j.workedThere ? { workedThere: true } : {}) });
  // Close by title and place, but known only from a list: reading these decides the most.
  const readNext = groups.look.filter(j => j.fit === 'yes' && j.descriptionStatus !== 'full').slice(0, 20).map(({ title, company, url }) => ({ title, company, url }));
  return {
    listed: writeJobList(workspace, plan), strong: groups.strong.map(row), readNext, look: groups.look.map(row), blocked: groups.blocked.map(row), unlikely: groups.unlikely.length,
    ...report, searched: [...report.searched.filter(s => s.by !== 'assistant'), ...fresh.searched], notSearched: fresh.notSearched
  };
}

// ---------------------------------------------------------------------------
// Jobs the assistant or the user found elsewhere
// ---------------------------------------------------------------------------

/**
 * Saves a batch of found jobs. Rows need a title and a link or an employer; everything else may be missing.
 * @param {string} workspace
 * @param {object[]} rows
 * @param {object|null} plan - judges the fit when there is one
 * @param {string[]} [searchedSources] - sources the assistant went through, also those that gave nothing
 */
/** With `onlySearched`, a job alone does not make its board count as searched: it may come from a mail or another site. */
async function importJobs(workspace, rows, plan = null, searchedSources = [], { onlySearched = false } = {}) {
  const set = new JobSet();
  for (const j of knownJobs(workspace)) set.add(j);
  const out = { added: [], updated: [], duplicates: 0, setAside: [], rejected: [] };
  const state = readJson(path.join(searchDir(workspace), 'state.json'), null) || { key: plan ? plan.key : '', startedAt: new Date().toISOString(), finished: true, rounds: 0, done: {}, reports: {}, aside: [], shown: [] };
  state.imported = state.imported || {};
  for (const id of searchedSources) state.imported[id] = state.imported[id] || { found: 0, kept: 0 };
  const record = [];
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || !String(row.title || '').trim() || !(row.url || row.company)) {
      out.rejected.push({ row: index + 1, why: 'needs a title and a link or an employer' });
      return;
    }
    if (row.url && !/^https?:\/\//i.test(row.url)) {
      out.rejected.push({ row: index + 1, why: 'the link must start with http' });
      return;
    }
    const job = sources.makeJob(String(row.source || 'assistant'), { ...row, id: row.requisitionId });
    job.country = String(row.country || '').length === 2 ? row.country.toUpperCase() : resolvePlace(`${row.location || ''}, ${row.country || ''}`).countries[0] || '';
    if (['full', 'partial'].includes(row.descriptionStatus) && job.description) job.descriptionStatus = row.descriptionStatus;
    // Lists cut the text at a round length, in the middle of a word. Such a text is a part, whatever it is called.
    if (job.descriptionStatus === 'full' && (/(?:…|\.\.\.)\s*$/.test(job.description) || ([500, 1000, 1500, 2000].some(n => Math.abs(job.description.length - n) < 12) && !/[.!?؟)\]]\s*$/.test(job.description)))) job.descriptionStatus = 'partial';
    if (row.salary && !job.compensation) job.compensation = row.salary;
    if (Array.isArray(row.alsoOn) && row.alsoOn.length > 0) job.alsoOn = row.alsoOn;
    if (row.sourceDetails) job.sourceDetails = String(row.sourceDetails);
    const tally = state.imported[job.source] || { found: 0, kept: 0 };
    if (!onlySearched) state.imported[job.source] = tally;
    tally.found++;
    // A job sent back with keep was chosen by a person's own judgement, so it counts as fitting from then on.
    const verdict = row.keep === true ? { fit: 'yes' } : plan ? judgeFit(job, plan) : { fit: 'check', why: 'no search preferences saved yet' };
    if (verdict.fit === 'no') {
      out.setAside.push({ title: job.title, company: job.company, url: job.url, why: verdict.why });
      state.aside.push({ key: job.url || sameJobKey(job), title: job.title, company: job.company, location: job.location, url: job.url, source: job.source, why: verdict.why });
      return;
    }
    const known = set.find(job);
    const hadBetter = known && (known.description || '').length >= job.description.length;
    const { entry, isNew } = set.add(job);
    if (isNew) {
      Object.assign(job, { id: jobId(job), fit: verdict.fit, why: verdict.why });
      record.push(job);
      out.added.push({ id: job.id, title: job.title, company: job.company, fit: job.fit, check: job.why || undefined, descriptionStatus: job.descriptionStatus });
      state.shown.push(job.id);
      tally.kept++;
    } else {
      out.duplicates++;
      if (!hadBetter && !record.includes(entry)) { record.push(entry); out.updated.push({ id: entry.id, title: entry.title, company: entry.company }); }
    }
  });
  await recordJobs(workspace, record);
  save(workspace, 'state.json', state);
  // The next search reads the whole board each of these jobs came from.
  const boards = learnBoards(workspace, record, plan ? plan.internal.employers : []);
  if (boards.length > 0) out.newBoards = boards.map(b => b.company || b.slug);
  return { ...out, listed: writeJobList(workspace, plan) };
}

/** The saved job this one is, or null. */
function findSaved(workspace, job) {
  const set = new JobSet();
  const known = knownJobs(workspace);
  for (const j of known) set.add(j);
  // "Boston Consulting Group (BCG)" and "BCG", "AtkinsRéalis" and "Atkins Realis Group" are one employer.
  return set.find(job) || (job.title && job.company && known.find(j => fold(j.title) === fold(job.title) && sameEmployerName(j.company, job.company) && samePlaceName(j.location, job.location))) || null;
}

/** Two cities are two posts; a place that one of them leaves out is no difference. */
function samePlaceName(a, b) {
  const [x, y] = [resolvePlace(a || '').cities, resolvePlace(b || '').cities];
  return x.length === 0 || y.length === 0 || x.some(c => y.includes(c));
}

/** One name inside the other, or the short form of it. */
function sameEmployerName(a, b) {
  // "Example | مثال": two names of one employer.
  const names = s => String(s || '').split(/\s*[|｜]\s*/).filter(Boolean);
  if (names(a).length > 1 || names(b).length > 1) return names(a).some(x => names(b).some(y => sameEmployerName(x, y)));
  const plain = s => fold(s).replace(/ (?:group|company|co|ltd|llc|inc|corp|corporation|limited|plc|uc)(?= |$)/g, '').replace(/ /g, '');
  const [x, y] = [plain(a), plain(b)].sort((p, q) => p.length - q.length);
  const initials = s => fold(s).split(' ').map(w => w[0]).join('');
  return x.length > 3 ? y.includes(x) : x.length > 1 && (x === initials(a) || x === initials(b) || y.endsWith(x));
}

/** Jobs set aside in the current search, newest reason first, filtered by a word when given. */
function listAside(workspace, word = '') {
  const state = readJson(path.join(searchDir(workspace), 'state.json'), { aside: [] });
  const w = fold(word);
  return state.aside.filter(a => !w || fold(`${a.title} ${a.company} ${a.why} ${a.location}`).includes(w)).map(({ key, ...a }) => a);
}

module.exports = { sameEmployerName, matchPlace, judgeFit, sameJobKey, JobSet, runSearch, importJobs, findSaved, listAside, coverageReport, readCoverage, searchDir };
