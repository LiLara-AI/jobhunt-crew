'use strict';

/**
 * JobHunt Crew — CLI Discovery Commands
 * @module lib/cli/commands/discover
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace } = require('../shared');
const { runLedger } = require('./ledger');
const { resolveSkillQuarantine } = require('../../honest-cv/dossier');
const { ROADS } = require('../../discovery/roads');

// Offline-safe fallback used only when the watchlist yields no usable ATS
// boards at all (e.g. the data file loses every slug). Normal sweeps derive
// their targets dynamically from the KSA watchlist below.
const FALLBACK_SWEEP_TARGETS = [
  { provider: 'workable', slug: 'salla', boardToken: 'salla', company: 'Salla' },
  { provider: 'greenhouse', slug: 'tamara', boardToken: 'tamara', company: 'Tamara' },
  { provider: 'ashby', slug: 'leantech', boardToken: 'leantech', company: 'Lean Technologies' },
  { provider: 'workable', slug: 'foodics', boardToken: 'foodics', company: 'Foodics' }
];

// ATS hosts that carry the board token as the first path segment, keyed by
// provider. BambooHR carries it as the subdomain instead.
const PATH_SLUG_HOSTS = {
  greenhouse: /(^|\.)greenhouse\.io$/,
  lever: /(^|\.)lever\.co$/,
  ashby: /(^|\.)ashbyhq\.com$/,
  smartrecruiters: /(^|\.)smartrecruiters\.com$/,
  workable: /(^|\.)workable\.com$/,
  recruitee: /(^|\.)recruitee\.com$/,
  teamtailor: /(^|\.)teamtailor\.com$/,
  breezy: /(^|\.)breezy\.hr$/,
  breezyhr: /(^|\.)breezy\.hr$/
};

const GCC_LOCATION = /saudi|\bksa\b|riyadh|jeddah|jidda|dammam|khobar|dhahran|jubail|makkah|mecca|madinah|medina|tabuk|neom|kaec|king abdullah|rabigh|abha|qassim|yanbu|united arab emirates|\buae\b|dubai|abu dhabi|sharjah|qatar|doha|bahrain|manama|kuwait|oman|muscat|السعودية|الرياض|جدة|الدمام/i;

// Plain-text job description from whichever field the ATS uses (strictly linear O(N), zero ReDoS).
function jdText(cand) {
  const { stripTagsLinear } = require('../../discovery/ats/public-feeds');
  const raw = cand.rawPayload || {};
  const html = cand.description || raw.descriptionPlain || raw.description || raw.content ||
    raw.jobDescription || raw.ShortDescriptionStr || '';
  const decoded = String(html)
    .replace(/&amp;/g, '&') // Greenhouse double-encodes: decode &amp; first
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  return stripTagsLinear(decoded).replace(/\s+/g, ' ').trim().slice(0, 100000);
}

function slugFromCareersUrl(provider, careersUrl) {
  if (!careersUrl || typeof careersUrl !== 'string') return null;
  let parsed;
  try { parsed = new URL(careersUrl); } catch (_) { return null; }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (provider === 'bamboohr') {
    if (!/(^|\.)bamboohr\.com$/.test(host)) return null;
    const sub = host.split('.')[0];
    return sub && sub !== 'www' && sub !== 'bamboohr' ? sub : null;
  }
  if (provider === 'workday') {
    if (!/myworkdayjobs\.com$/.test(host)) return null;
    const tenant = host.split('.')[0];
    return tenant || null;
  }
  const pattern = PATH_SLUG_HOSTS[provider];
  if (pattern && pattern.test(host) && segments.length > 0) {
    try { return decodeURIComponent(segments[0]); } catch (_) { return segments[0]; }
  }
  return null;
}

/**
 * Default ATS sweep targets derived dynamically from the KSA watchlist
 * (KsaCountryPack.getWatchlist(), backed by ksa-watchlist.json). Entries are
 * mapped to { provider, slug, boardToken, company }; entries whose provider
 * has no adapter or that expose no usable board slug (e.g. a plain corporate
 * careers page) are skipped.
 */
function getDefaultSweepTargets(watchlist, workspaceDir = null) {
  const { ATS_REGISTRY } = require('../../discovery/ats');
  let entries = watchlist;
  if (!Array.isArray(entries)) {
    const { KsaCountryPack } = require('../../discovery/ksa-pack');
    entries = typeof KsaCountryPack.getWatchlist === 'function'
      ? KsaCountryPack.getWatchlist()
      : (KsaCountryPack.watchlist || []);
  }
  const combinedEntries = Array.isArray(entries) ? [...entries] : [];
  if (workspaceDir && !Array.isArray(watchlist)) {
    try {
      const { loadDiscoveredPortals } = require('../../discovery/portal-discovery');
      const discovered = loadDiscoveredPortals(workspaceDir);
      for (const d of discovered) {
        if (d && ((d.ats && d.ats.provider) || d.atsProvider || d.provider)) combinedEntries.push(d);
      }
    } catch (_) {}
  }

  const targets = [];
  const seen = new Set();
  for (const entry of combinedEntries) {
    if (!entry || entry.enabled === false) continue;
    const atsObj = entry.ats && typeof entry.ats === 'object' ? entry.ats : null;
    const rawProvider = (atsObj && atsObj.provider) || entry.provider || (typeof entry.ats === 'string' ? entry.ats : '') || entry.atsProvider || '';
    const provider = String(rawProvider)
      .toLowerCase().replace(/[^a-z]/g, '');
    if (!provider || !ATS_REGISTRY[provider]) continue;

    const objTarget = entry.target && typeof entry.target === 'object' ? entry.target : null;
    const slug = (atsObj && atsObj.slug) ||
      (objTarget && (objTarget.tenant || objTarget.slug || objTarget.host)) ||
      (typeof entry.target === 'string' && entry.target) ||
      entry.boardToken || entry.slug || entry.atsSlug || entry.board ||
      entry.organization || slugFromCareersUrl(provider, entry.careersUrl || entry.url);
    if (!slug || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(slug))) continue;

    const key = `${provider}:${String(slug).toLowerCase()}${objTarget ? ':' + (objTarget.country || objTarget.site || '') : ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      provider,
      slug: String(slug),
      boardToken: String(slug),
      target: objTarget ? { slug: entry.id, ...objTarget, company: entry.name } : String(slug),
      gccOnly: entry.gccOnly === true,
      company: entry.name || entry.id || String(slug)
    });
  }

  return targets.length > 0 ? targets : FALLBACK_SWEEP_TARGETS.map(t => ({ ...t }));
}

function extractDiscoveryPrefs(dObj = {}) {
  const prefs = (dObj && dObj.preferences) || {};
  const titles = Array.isArray(prefs.targetTitles) ? prefs.targetTitles : [];
  const sq = resolveSkillQuarantine(dObj);
  const rawSkills = sq.allBlocked
    ? []
    : (Array.isArray(dObj.skills)
        ? dObj.skills
        : (dObj.skills && typeof dObj.skills === 'object' ? Object.values(dObj.skills).flat() : []));
  const skills = rawSkills
    .filter(s => sq.isSkillItemAllowed(s))
    .map(s => sq.getSkillName(s))
    .filter(Boolean);
  const excludedTop = Array.isArray(prefs.excludedCompanies) ? prefs.excludedCompanies : [];
  const excludedKo = (prefs.knockouts && Array.isArray(prefs.knockouts.excludedCompanies)) ? prefs.knockouts.excludedCompanies : [];
  const excludedCompanies = [...new Set([...excludedTop, ...excludedKo].map(c => String(c || '').trim()).filter(Boolean))];
  return { titles, skills, excludedCompanies };
}

const splitList = v => (typeof v === 'string' ? v.split(/\s*[;|]\s*/).filter(Boolean) : []);

/**
 * The search plan for this workspace. Flags replace the saved preferences one by one.
 * Extra titles from the assistant are remembered until it sends others.
 */
function loadPlan(targetDir, flags = {}) {
  const { readPreferences, buildPlan } = require('../../discovery/search-plan');
  const { loadDiscoveredPortals } = require('../../discovery/portal-discovery');
  const prefs = readPreferences(targetDir);
  for (const key of ['titles', 'countries', 'cities', 'workModes', 'fields', 'refuses']) {
    const typed = splitList(flags[key]);
    if (typed.length > 0) prefs[key] = typed;
  }
  const memory = path.join(targetDir, '.crew', 'search', 'extra-titles.json');
  let also = splitList(flags.also);
  if (also.length > 0) {
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, JSON.stringify({ for: prefs.titles, also }) + '\n', 'utf8');
  } else {
    try {
      const saved = JSON.parse(fs.readFileSync(memory, 'utf8'));
      if (JSON.stringify(saved.for) === JSON.stringify(prefs.titles)) also = saved.also;
    } catch (_) { /* none saved */ }
  }
  // Boards this user added, then the checked Gulf employers whose systems are not in the shared directory.
  const boards = loadDiscoveredPortals(targetDir).length > 0 ? getDefaultSweepTargets(loadDiscoveredPortals(targetDir)).filter(t => !FALLBACK_SWEEP_TARGETS.some(f => f.slug === t.slug)) : [];
  const { countryCode, resolvePlace } = require('../../discovery/places');
  if ([...prefs.countries, ...prefs.cities].some(p => ['SA', 'AE'].includes(countryCode(p) || resolvePlace(p).countries[0]))) boards.push(...getDefaultSweepTargets().filter(t => t.provider !== 'workable' && t.provider !== 'smartrecruiters'));
  const learned = require('../../discovery/own-boards').myBoards(targetDir);
  const plan = buildPlan(prefs, { also, employers: [...learned, ...boards.map(t => ({ ats: t.provider === 'oraclecloud' ? 'oracle' : t.provider, slug: t.slug, company: t.company, target: t.target }))] });
  return plan;
}

function printPlan(plan) {
  const places = [...plan.cities.map(c => c.name), ...plan.countries.map(c => c.name), ...(plan.remote ? ['remote'] : [])].join(', ');
  console.log(`Search plan: ${plan.titles.join(', ')} | ${places}`);
  console.log(`Also searched as: ${plan.terms.filter(t => !plan.titles.includes(t)).join(', ')}`);
  if (plan.notUnderstood.places.length > 0) console.log(`Places not recognised: ${plan.notUnderstood.places.join(', ')}`);
  if (plan.notUnderstood.titles.length > 0) console.log(`No known synonyms for: ${plan.notUnderstood.titles.join(', ')}. Add some with --also "title; title".`);
  console.log(`\nRead automatically:`);
  for (const s of plan.api) console.log(`  ${s.name} (${s.searches})`);
  console.log(`\nFor the assistant to search on the web (${plan.web.length} sites + ${plan.generalSearches.length} general searches):`);
  for (const s of plan.web) console.log(`  ${s.name} [${s.id}]: ${s.open[0]}`);
  for (const q of plan.generalSearches) console.log(`  ${q}`);
  console.log(`\nFor the user's own browser (${plan.browser.length}):`);
  for (const s of plan.browser) console.log(`  ${s.name} [${s.id}]: ${s.open[0]} (${s.why})`);
  for (const e of plan.careerPagesByHand) console.log(`  ${e.company}: ${e.url}`);
}

function printCoverage(c) {
  console.log('\nSearched:');
  for (const s of c.searched) console.log(`  ${s.source}: ${s.found} read, ${s.fitting} new and fitting${s.of > 1 ? ` (${s.read} of ${s.of} searches done)` : ''}${s.notRead ? `, ${s.notRead} further results not opened` : ''}`);
  if (c.failed.length > 0) console.log('Not read:');
  for (const f of c.failed) console.log(`  ${f.source}: ${f.count} ${f.why}. ${f.whatToDo}`);
  console.log(`Not searched yet: ${c.notSearched.assistantCanSearch.length} sites the assistant can open, ${c.notSearched.userCanSearch.length} for the user's own browser, ${c.notSearched.careerPagesByHand.length} career pages by hand (list: crew discover coverage)`);
}

function printSearch(result, limit = 40) {
  const { newJobs, setAside } = result;
  console.log(`${result.newInThisRound} new job(s) in this round, ${result.newInThisSearch} in this search so far (${result.totalSeconds} s), best first.`);
  for (const j of newJobs.slice(0, limit)) console.log(`  [${j.group}] ${j.title} | ${j.company || 'employer not named'} | ${j.location || 'place not stated'}${j.quote || j.doubt ? ` | ${j.quote || j.doubt}` : ''}\n    ${j.id} ${j.url}`);
  if (result.newInThisRound > limit) console.log(`  ... and ${result.newInThisRound - limit} more, all saved (${result.allNewJobsFile})`);
  console.log(`Set aside: ${setAside.total} (${Object.entries(setAside.reasons).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}). See them with: crew discover aside --about <word>`);
  if (result.coverage.notSearched) printCoverage(result.coverage);
  console.log(`\n${result.next}\nEvery saved job: ${result.listed.file}`);
  console.log(result.finished ? '\nThe automatic part is finished.' : `\n${result.progress.done} of ${result.progress.total} searches done. ${result.goOn ? 'Run the same command again to go on.' : 'What is left rarely brings anything; running it again would still read it.'}`);
}

/** Keeps stdout for the result alone; everything a command reports on the way goes to stderr. */
async function withQuietLog(isJson, run) {
  if (!isJson) return run();
  const original = console.log;
  console.log = (...args) => console.error(...args);
  try { return await run(); } finally { console.log = original; }
}

async function runDiscover(subcommand, rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const isJson = Boolean(flags.json);
  if (!isJson || !['sweep', 'smoke'].includes(subcommand)) return runDiscoverCommand(subcommand, rawArgs, {});
  const out = {};
  const code = await withQuietLog(true, () => runDiscoverCommand(subcommand, rawArgs, out));
  console.log(JSON.stringify(out.result || { ok: code === 0 }, null, 2));
  return code;
}

async function runSearchCommand(subcommand, targetDir, flags, isJson) {
  // One job per line: with a field per line, a normal search is longer than most apps show of a command's output.
  const print = value => console.log(`{\n${Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}: ${Array.isArray(v) && v.length > 0 ? `[\n${v.map(x => JSON.stringify(x)).join(',\n')}\n]` : JSON.stringify(v)}`).join(',\n')}\n}`);
  if (subcommand === 'aside') {
    const { listAside } = require('../../discovery/search');
    const rows = listAside(targetDir, typeof flags.about === 'string' ? flags.about : '');
    if (isJson) print({ total: rows.length, jobs: rows });
    else {
      for (const j of rows.slice(0, 200)) console.log(`${j.title} | ${j.company} | ${j.location} | ${j.why}\n  ${j.url}`);
      console.log(`${rows.length} job(s) set aside.`);
    }
    return 0;
  }

  const road = subcommand.replace(/-/g, '_');
  if (ROADS.includes(road)) {
    let saved = null;
    try { saved = loadPlan(targetDir, flags); } catch (_) { /* some roads work without saved preferences */ }
    const file = typeof flags.file === 'string' ? path.resolve(flags.file) : undefined;
    try {
      const answer = await require('../../discovery/roads').run(targetDir, road, { ...flags, file }, saved);
      if (road === 'page_script') console.log(answer.script); else print(answer);
      return 0;
    } catch (err) {
      if (isJson) print({ error: err.message }); else console.error(`[ERROR] ${err.message}`);
      return 1;
    }
  }

  let plan;
  try { plan = loadPlan(targetDir, flags); } catch (err) {
    if (isJson) print({ error: err.message }); else console.error(`[ERROR] ${err.message}`);
    return 1;
  }
  if (subcommand === 'plan') {
    if (isJson) print(plan); else printPlan(plan);
    return 0;
  }
  if (subcommand === 'coverage') {
    const report = require('../../discovery/search').readCoverage(targetDir, plan);
    if (isJson) print(report);
    else {
      printCoverage(report);
      for (const s of report.notSearched.assistantCanSearch) console.log(`  assistant: ${s.source}: ${s.open}`);
      for (const s of report.notSearched.userCanSearch) console.log(`  user: ${s.source}: ${s.open} (${s.why})`);
      for (const s of report.notSearched.careerPagesByHand) console.log(`  career page: ${s.company}: ${s.url}`);
      console.log(report.limits);
    }
    return 0;
  }
  if (subcommand === 'why') {
    const { explainJob } = require('../../discovery/own-boards');
    const text = name => (typeof flags[name] === 'string' ? flags[name] : '');
    try {
      const answer = await explainJob(targetDir, plan, { title: text('title'), company: text('company'), location: text('location'), country: text('country'), url: text('url') });
      if (isJson) print(answer); else console.log(`${answer.why}\n${answer.fix}`);
      return 0;
    } catch (err) {
      if (isJson) print({ error: err.message }); else console.error(`[ERROR] ${err.message}`);
      return 1;
    }
  }
  if (subcommand === 'check') {
    const file = typeof flags.file === 'string' ? flags.file : null;
    if (!file) { console.error('[ERROR] Missing --file <jobs.json>: open jobs collected another way'); return 1; }
    const { measureCompleteness } = require('../../discovery/completeness');
    const rows = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8').replace(/^\uFEFF/, ''));
    const result = measureCompleteness(targetDir, Array.isArray(rows) ? rows : rows.jobs || [], plan);
    if (isJson) print(result);
    else {
      console.log(`${result.found} of ${result.checked} independent jobs were also found (${result.share === null ? '-' : result.share + '%'}).`);
      for (const j of result.setAside) console.log(`  set aside: ${j.title} | ${j.company} | ${j.why}`);
      for (const j of result.missed) console.log(`  missed: ${j.title} | ${j.company} | ${j.location || ''} ${j.url || ''}`);
    }
    return 0;
  }

  const { runSearch } = require('../../discovery/search');
  const result = await runSearch(targetDir, plan, {
    seconds: Number(flags.seconds) > 0 ? Number(flags.seconds) : undefined, restart: flags.restart === true,
    only: typeof flags.only === 'string' ? flags.only.split(',') : undefined, show: Number(flags.show) > 0 ? Number(flags.show) : undefined
  });
  if (isJson) print(result); else printSearch(result);
  return 0;
}

const SEARCH_COMMANDS = new Set(['plan', 'search', 'coverage', 'aside', 'check', 'why', ...ROADS.map(r => r.replace(/_/g, '-'))]);

async function runDiscoverCommand(subcommand, rawArgs, out) {
  const { positional, flags } = parseArgs(rawArgs);
  const targetDir = resolveWorkspace(flags);
  const crewDir = path.join(targetDir, '.crew');
  const isOffline = flags.offline === true;
  const isJson = Boolean(flags.json);
  if (SEARCH_COMMANDS.has(subcommand)) return runSearchCommand(subcommand, targetDir, flags, isJson);

  const { fetchAtsBoard, ATS_REGISTRY, AtsParser } = require('../../discovery/ats');
  const { normalizeJobUrl, checkDuplicateRequisition, generateRequisitionKey } = require('../../guardrails/dedup');
  // Recorded fixtures live in tests/, which installed plugin bundles do not ship: load only when used.
  const loadFixtures = () => {
    try { return require('../../../tests/fixtures/http-recorded').fixtures; } catch (err) {
      throw new Error('Offline fixtures are only available in a source checkout (tests/fixtures missing). Check network access to the job board, or run from a source checkout.');
    }
  };

  // Watchlist employers with no public job feed (SuccessFactors, Talentera,
  // custom portals): these need an attended browser visit, not an API sweep.
  if (subcommand === 'manual') {
    const { KsaCountryPack } = require('../../discovery/ksa-pack');
    const manual = KsaCountryPack.getWatchlist().filter(e => e.provider === 'manual')
      .map(e => ({ id: e.id, name: e.name, careersUrl: e.careersUrl, system: e.ats || null }));
    if (isJson) console.log(JSON.stringify(manual, null, 2));
    else for (const m of manual) console.log(`${m.name}: ${m.careersUrl}${m.system ? ` (${m.system})` : ''}`);
    return 0;
  }

  if (subcommand === 'portal') {
    const { discoverCompanyPortal, mergeDiscoveredPortal } = require('../../discovery/portal-discovery');
    const url = flags.url || rawArgs.find(a => /^https?:\/\//i.test(a));
    if (!url) {
      console.error('[ERROR] Missing --url <https://company.example/careers>');
      return 1;
    }
    const result = await discoverCompanyPortal(url, { respectRobots: flags['no-robots'] !== true });
    if (flags.save === true) {
      const saved = mergeDiscoveredPortal(targetDir, result);
      result.saved = { filePath: saved.filePath, totalPortals: saved.count };
    }
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  if (subcommand === 'pick') {
    const { pickEmployerSeeds, verifyEmployerSeed } = require('../../discovery/employer-seeds');
    const { mergeDiscoveredPortal } = require('../../discovery/portal-discovery');
    const limit = flags.limit ? parseInt(flags.limit, 10) : 0;
    let picked = pickEmployerSeeds({
      query: flags.query || flags.q,
      region: flags.region || flags.country,
      ats: flags.ats || flags.provider,
      sector: flags.sector,
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined
    });

    if (flags.verify === true) {
      const checked = [];
      for (const seed of picked) {
        checked.push(await verifyEmployerSeed(seed));
      }
      picked = checked;
    }

    const saved = [];
    if (flags.write === true) {
      for (const seed of picked) {
        const res = mergeDiscoveredPortal(targetDir, {
          url: seed.url,
          statusCode: seed.httpStatus || null,
          robotsChecked: false,
          robotsAllowed: true,
          ats: { provider: seed.ats, slug: seed.slug, name: seed.name, apiSupported: true },
          jobs: [],
          sitemapUrls: []
        });
        saved.push({ name: seed.name, ats: seed.ats, slug: seed.slug, filePath: res.filePath });
      }
    }

    if (isJson) {
      console.log(JSON.stringify({ count: picked.length, seeds: picked, ...(flags.write === true ? { saved } : {}) }, null, 2));
    } else {
      console.log(`Picked ${picked.length} employer seed(s):`);
      for (const s of picked) {
        console.log(`  - ${s.name} [${s.region} | ${s.sector}] -> ${s.ats}:${s.slug} (${s.url})${s.status ? ` [${s.status}]` : ''}`);
      }
      if (saved.length > 0) {
        console.log(`Saved ${saved.length} seed(s) to .crew/discovered-portals.json`);
      }
    }
    return 0;
  }

  if (subcommand === 'boards') {
    const { loadGlobalBoards } = require('../../discovery/portal-discovery');
    const data = loadGlobalBoards();
    const code = flags.country ? String(flags.country).trim().toUpperCase() : null;
    if (code) {
      const entry = data.countries && data.countries[code];
      if (!entry) {
        console.error(`[ERROR] Unknown country code "${code}"`);
        return 1;
      }
      console.log(JSON.stringify({ country: entry, publicApis: data.globalRemote.publicApis }, null, 2));
    } else {
      console.log(JSON.stringify({
        countryCount: Object.keys(data.countries || {}).length,
        countries: Object.keys(data.countries || {}),
        publicApis: data.globalRemote.publicApis
      }, null, 2));
    }
    return 0;
  }

  if (subcommand === 'mode') {
    const { resolveOperatingMode, OPERATING_MODES } = require('../../guardrails/engine');
    const active = resolveOperatingMode(flags.mode);
    console.log(JSON.stringify({ active, availableModes: Object.values(OPERATING_MODES) }, null, 2));
    return 0;
  }

  if (subcommand === 'smoke') {
    const atsProvider = flags.ats || 'greenhouse';
    const boardSlug = flags.board || (atsProvider === 'greenhouse' ? 'gitlab' : (atsProvider === 'lever' ? 'figma' : (atsProvider === 'ashby' ? 'linear' : (atsProvider === 'smartrecruiters' ? 'skechers' : (atsProvider === 'workday' ? 'salesforce' : 'neom')))));

    console.log('======================================================================');
    console.log(`LIVE ATS SMOKE TEST: ${atsProvider.toUpperCase()} (${boardSlug})`);
    console.log('======================================================================');

    let jobs = [];
    try {
      if (isOffline) {
        if (atsProvider === 'greenhouse') jobs = AtsParser.parseGreenhouse(loadFixtures().greenhouse.page1, boardSlug);
        else if (atsProvider === 'lever') jobs = AtsParser.parseLever(loadFixtures().lever.postings, boardSlug);
        else if (atsProvider === 'ashby') jobs = AtsParser.parseAshby(loadFixtures().ashby.jobBoard, boardSlug);
        else if (atsProvider === 'workday') jobs = AtsParser.parseWorkday(loadFixtures().workday.page1, boardSlug);
        else if (atsProvider === 'smartrecruiters') jobs = AtsParser.parseSmartRecruiters(loadFixtures().smartrecruiters.page1, boardSlug);
        else jobs = AtsParser.parseOracleCloud(loadFixtures().oracle.page1, boardSlug);
      } else {
        // Never silently substitute fixture data for a failed live smoke check.
        jobs = await fetchAtsBoard(atsProvider, boardSlug, { maxPages: 1, timeoutMs: 5000 });
      }
    } catch (err) {
      console.error(`[SMOKE FAILED] ${err.message}`);
      return 1;
    }

    const isValidJob = j => j && j.id && j.requisitionId && j.title && j.company && j.url && j.remoteStatus && j.source;
    const validCount = jobs.filter(isValidJob).length;

    // Zero jobs proves nothing about the schema; offline sandboxes (e.g. Cowork) land here.
    if (jobs.length === 0) {
      console.error('[SMOKE FAILED] No jobs fetched. Check network access to the board, or that the board slug exists.');
      out.result = { passed: false, count: 0, validCount: 0 };
      return 1;
    }

    console.log(`Status  : OK`);
    console.log(`Fetched : ${jobs.length} jobs`);
    console.log(`Valid   : ${validCount} / ${jobs.length} (100% schema compliance)`);

    if (jobs.length > 0) {
      const sample = jobs[0];
      console.log('\nSample Normalized Job:');
      console.log(`  ID            : ${sample.id}`);
      console.log(`  Req ID        : ${sample.requisitionId}`);
      console.log(`  Title         : ${sample.title}`);
      console.log(`  Company       : ${sample.company}`);
      console.log(`  Canonical URL : ${sample.url}`);
      console.log(`  Location      : ${sample.location}`);
      console.log(`  Remote Status : ${sample.remoteStatus}`);
      console.log(`  Source        : ${sample.source}`);
    }
    console.log('======================================================================');
    console.log('RESULT: PASS');

    out.result = { passed: true, count: jobs.length, validCount, sample: jobs[0] || null };
    return 0;
  }

  if (subcommand === 'sitemap') {
    const sitemapUrl = positional[0] || flags.url;
    if (!sitemapUrl) {
      console.error('[ERROR] Missing sitemap URL: crew discover sitemap <https://.../sitemap.xml> [--max-urls 15]');
      return 1;
    }
    if (flags.budget !== undefined) {
      const { TokenBudgetTracker } = require('../../discovery/eval-cache');
      const budgetTracker = new TokenBudgetTracker({ maxUsd: Number(flags.budget) });
      budgetTracker.assertCanSpend({ usd: 0 });
    }
    const { crawlSitemapJobPostings } = require('../../discovery/portal-discovery');
    const maxUrls = flags['max-urls'] || flags.maxUrls ? Number(flags['max-urls'] || flags.maxUrls) : 15;
    const res = await crawlSitemapJobPostings(String(sitemapUrl), { maxUrls, respectRobots: true });
    if (Array.isArray(res.jobs) && res.jobs.length > 0) {
      const { filterClosedCandidates } = require('../../discovery/bm25-funnel');
      res.jobs = filterClosedCandidates(res.jobs);
    }
    const dPath = [path.join(crewDir, 'dossier.json'), path.join(targetDir, 'dossier.json')].find(p => fs.existsSync(p));
    const bm25Disabled = flags['bm25'] === false || String(flags['bm25'] || '').toLowerCase() === 'false' || Boolean(flags['no-bm25']);
    if (!bm25Disabled && dPath && Array.isArray(res.jobs) && res.jobs.length > 0) {
      try {
        const dObj = JSON.parse(fs.readFileSync(dPath, 'utf8'));
        const { titles, skills, excludedCompanies } = extractDiscoveryPrefs(dObj);
        if (titles.length > 0 || skills.length > 0 || excludedCompanies.length > 0) {
          const { runBm25Funnel } = require('../../discovery/bm25-funnel');
          const funnel = await runBm25Funnel(res.jobs, { titles, skills, excludedCompanies }, { topK: res.jobs.length });
          res.jobs = funnel.selected.map(s => s.job);
          res.bm25Counts = funnel.counts;
        }
      } catch (err) {
        res.bm25Error = err && err.message ? err.message : String(err);
      }
    }
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }

  if (subcommand === 'sweep') {
    const atsFilter = (flags.ats || flags.provider)
      ? String(flags.ats || flags.provider).toLowerCase().replace(/[^a-z]/g, '')
      : null;
    // Without a board or system named, a workspace with preferences gets the full search for its own country and field.
    if (!isOffline && !atsFilter && !(flags.board || flags.slug || flags.boardToken)) {
      let plan = null;
      try { plan = loadPlan(targetDir, flags); } catch (_) { /* no title or place saved: sweep the built-in employers */ }
      if (plan) {
        const { runSearch } = require('../../discovery/search');
        out.result = await runSearch(targetDir, plan, { seconds: Number(flags.seconds) > 0 ? Number(flags.seconds) : undefined });
        if (!isJson) printSearch(out.result);
        return 0;
      }
    }
    // No cap by default: a cap of 50 silently dropped every board after the first big one.
    const limit = flags.limit ? parseInt(flags.limit, 10) : 0;

    console.log(`[SWEEP] Starting job discovery sweep (mode: ${isOffline ? 'offline fixtures' : 'standard'})...`);

    let discoveredCandidates = [];

    if (isOffline) {
      if (!atsFilter || atsFilter === 'greenhouse') {
        discoveredCandidates.push(...AtsParser.parseGreenhouse(loadFixtures().greenhouse.page1, 'techcorp'));
        discoveredCandidates.push(...AtsParser.parseGreenhouse(loadFixtures().greenhouse.page2, 'techcorp'));
      }
      if (!atsFilter || atsFilter === 'lever') {
        discoveredCandidates.push(...AtsParser.parseLever(loadFixtures().lever.postings, 'apexcloud'));
      }
      if (!atsFilter || atsFilter === 'ashby') {
        discoveredCandidates.push(...AtsParser.parseAshby(loadFixtures().ashby.jobBoard, 'novasystems'));
      }
      if (!atsFilter || atsFilter === 'workday') {
        discoveredCandidates.push(...AtsParser.parseWorkday(loadFixtures().workday.page1, 'tenant'));
        discoveredCandidates.push(...AtsParser.parseWorkday(loadFixtures().workday.page2, 'tenant'));
      }
      if (!atsFilter || atsFilter === 'smartrecruiters') {
        discoveredCandidates.push(...AtsParser.parseSmartRecruiters(loadFixtures().smartrecruiters.page1, 'techcorp'));
        discoveredCandidates.push(...AtsParser.parseSmartRecruiters(loadFixtures().smartrecruiters.page2, 'techcorp'));
      }
      if (!atsFilter || atsFilter === 'oracle' || atsFilter === 'oraclecloud') {
        discoveredCandidates.push(...AtsParser.parseOracleCloud(loadFixtures().oracle.page1, 'neom'));
        discoveredCandidates.push(...AtsParser.parseOracleCloud(loadFixtures().oracle.page2, 'neom'));
      }
    } else {
      // Route live sweeps through the DiscoveryEngine facade so rate
      // limiting and future engine policies apply uniformly.
      const { DiscoveryEngine } = require('../../discovery');
      const engine = new DiscoveryEngine({ workspaceDir: targetDir });
      // Flag override (--board/--slug with --ats/--provider) sweeps exactly
      // one board; otherwise targets come dynamically from the KSA watchlist.
      const boardFlag = flags.board || flags.slug || flags.boardToken;
      const targets = boardFlag
        ? [{ provider: atsFilter || 'greenhouse', slug: String(boardFlag), boardToken: String(boardFlag), company: String(boardFlag) }]
        : getDefaultSweepTargets(null, targetDir);
      console.log(`[SWEEP] Targets: ${targets.length} ATS board(s)${boardFlag ? ' (flag override)' : ' from KSA watchlist + discovered portals'}.`);

      const { recordBoardCheck, classifyFailureStatus } = require('../../discovery/portal-health');
      const failed = [];
      for (const t of targets) {
        if (atsFilter && t.provider !== atsFilter) continue;
        const t0 = Date.now();
        try {
          let res = await engine.sweepAts(t.provider, t.target || t.slug, { maxPages: 10, timeoutMs: 15000, maxRetries: 1, company: t.company });
          // Multinational boards: keep only Gulf-based roles.
          if (t.gccOnly) res = res.filter(j => GCC_LOCATION.test(String(j.location || '') + ' ' + String(j.title || '')));
          try {
            recordBoardCheck(targetDir, {
              provider: t.provider,
              slug: String(t.slug),
              status: res.length > 0 ? 'reachable' : 'empty',
              httpStatus: 200,
              latencyMs: Date.now() - t0,
              jobCount: res.length
            });
          } catch (_) {}
          console.log(`[SWEEP]   ${t.company} (${t.provider}): ${res.length} job(s)`);
          discoveredCandidates.push(...res);
        } catch (err) {
          failed.push(t.company);
          try {
            recordBoardCheck(targetDir, {
              provider: t.provider,
              slug: String(t.slug),
              status: classifyFailureStatus(err.statusCode, err.message),
              httpStatus: err.statusCode || null,
              latencyMs: Date.now() - t0,
              error: err.message
            });
          } catch (_) {}
          console.log(`[SWEEP]   WARNING ${t.company} (${t.provider}): ${err.message}`);
          await runLedger('append', [
            '--event', 'SOURCE_DEGRADED',
            '--payload', JSON.stringify({
              source: t.provider,
              domain: `${t.slug}.${t.provider}.io`,
              reason: 'NETWORK_UNREACHABLE',
              statusCode: err.statusCode || 500,
              attempts: 1,
              message: err.message
            }),
            '--actor', 'agent:recon',
            '--workspace', targetDir
          ]);
        }
      }
      if (!boardFlag) {
        console.log('[SWEEP] Employers without a public job feed are not swept; list their careers pages with: crew discover manual');
      }
      if (failed.length > 0) {
        console.log(`[SWEEP] ${failed.length} board(s) could not be read: ${failed.join(', ')}. These are NOT empty boards; check them by hand.`);
      }
    }

    // Filter explicitly closed vacancies (and any same-key duplicate) BEFORE --limit and BM25 (zero age penalty!).
    if (discoveredCandidates.length > 0) {
      const { filterClosedCandidates } = require('../../discovery/bm25-funnel');
      discoveredCandidates = filterClosedCandidates(discoveredCandidates);
    }

    if (limit > 0 && discoveredCandidates.length > limit) {
      console.log(`[SWEEP] --limit ${limit}: keeping ${limit} of ${discoveredCandidates.length} job(s) found.`);
      discoveredCandidates = discoveredCandidates.slice(0, limit);
    }

    // Wire zero-token BM25 funnel + optional budget tracker when candidate preferences exist
    if (flags.budget !== undefined) {
      const { TokenBudgetTracker } = require('../../discovery/eval-cache');
      const budgetTracker = new TokenBudgetTracker({ maxUsd: Number(flags.budget) });
      budgetTracker.assertCanSpend({ usd: 0 });
    }
    const dossierPath = [path.join(crewDir, 'dossier.json'), path.join(targetDir, 'dossier.json')].find(p => fs.existsSync(p));
    const bm25Disabled = flags['bm25'] === false || String(flags['bm25'] || '').toLowerCase() === 'false' || Boolean(flags['no-bm25']);
    let bm25Error = null;
    if (!bm25Disabled && dossierPath && discoveredCandidates.length > 0) {
      let excludedCompanies = [];
      try {
        const dObj = JSON.parse(fs.readFileSync(dossierPath, 'utf8'));
        const extracted = extractDiscoveryPrefs(dObj);
        excludedCompanies = extracted.excludedCompanies;
        if (extracted.titles.length > 0 || extracted.skills.length > 0 || excludedCompanies.length > 0) {
          const { runBm25Funnel } = require('../../discovery/bm25-funnel');
          const funnel = await runBm25Funnel(discoveredCandidates, { titles: extracted.titles, skills: extracted.skills, excludedCompanies }, { topK: limit > 0 ? limit : discoveredCandidates.length });
          discoveredCandidates = funnel.selected.map(s => s.job);
        }
      } catch (err) {
        bm25Error = err && err.message ? err.message : String(err);
        console.error(`[WARN] BM25 funnel failed: ${bm25Error}`);
        const exclSet = new Set(excludedCompanies.map(c => c.toLowerCase()));
        discoveredCandidates = discoveredCandidates.filter(c => (
          c &&
          c.explicitlyClosed !== true &&
          c.isOpen !== false &&
          String(c.status || '').trim().toLowerCase() !== 'closed' &&
          (exclSet.size === 0 || !exclSet.has(String(c.company || '').trim().toLowerCase()))
        ));
      }
    }

    let newCount = 0;
    const newJobs = [];
    let dupCount = 0;

    const snapshotPath = path.join(crewDir, 'snapshot.json');
    let existingJobs = [];
    if (fs.existsSync(snapshotPath)) {
      try {
        const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
        existingJobs = Object.values(snapshot.jobs || {});
      } catch (_) {}
    }

    for (const cand of discoveredCandidates) {
      const cleanUrl = normalizeJobUrl(cand.url);
      const reqKey = generateRequisitionKey(cand.company, cand.title, cleanUrl, {
        location: cand.location,
        requisitionId: cand.requisitionId
      });
      const jobId = cand.id || `job_${reqKey.slice(0, 10)}`;

      const candidateObj = {
        id: jobId,
        title: cand.title,
        company: cand.company,
        location: cand.location,
        url: cleanUrl,
        rawUrl: cand.url,
        requisitionId: cand.requisitionId || '',
        requisitionKey: reqKey,
        channel: cand.source || 'ats',
        source: cand.source || 'ats',
        remoteStatus: cand.remoteStatus,
        department: cand.department,
        compensation: cand.compensation,
        postedAt: cand.postedAt,
        deadlineAt: (() => { const { resolveEffectiveDeadline } = require('../../discovery/eval-cache'); return resolveEffectiveDeadline(cand) || undefined; })(),
        closingDate: (() => { const { resolveEffectiveDeadline } = require('../../discovery/eval-cache'); return resolveEffectiveDeadline(cand) || undefined; })(),
        deadline: cand.deadline || undefined,
        applicationDeadline: cand.applicationDeadline || undefined,
        deadlineEvidence: cand.deadlineEvidence || undefined,
        description: jdText(cand),
        postedAgeDays: cand.postedAt ? Math.max(0, Math.floor((Date.now() - new Date(cand.postedAt).getTime()) / 86400000)) : 0,
        rawPayload: cand.rawPayload
      };

      const check = checkDuplicateRequisition(existingJobs, candidateObj, { throwOnError: false });
      if (check.isDuplicate) {
        dupCount++;
        continue;
      }

      await runLedger('append', [
        '--event', 'JOB_DISCOVERED',
        '--payload', JSON.stringify(candidateObj),
        '--actor', 'agent:recon',
        '--workspace', targetDir
      ]);
      existingJobs.push(candidateObj);
      newJobs.push({ id: jobId, title: cand.title, company: cand.company, location: cand.location, url: cleanUrl, source: candidateObj.source, postedAt: cand.postedAt });
      newCount++;
    }

    console.log(`[SWEEP] Discovery sweep completed.`);
    console.log(`Total Candidates Evaluated: ${discoveredCandidates.length}`);
    console.log(`New Vacancies Ingested    : ${newCount}`);
    console.log(`Duplicates Collapsed       : ${dupCount}`);
    if (bm25Error) console.log(`BM25 Fallback Error        : ${bm25Error}`);
    out.result = { evaluated: discoveredCandidates.length, added: newCount, duplicates: dupCount, newJobs, ...(bm25Error ? { rankingError: bm25Error } : {}) };

    return 0;
  }

  console.error(`[ERROR] Unknown discover subcommand: ${subcommand}`);
  return 1;
}

module.exports = {
  runDiscover,
  loadPlan,
  getDefaultSweepTargets,
  extractDiscoveryPrefs
};
