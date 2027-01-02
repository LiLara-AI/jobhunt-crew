'use strict';

/**
 * JobHunt Crew — CLI Role Evaluation Command (Sections A–H)
 *
 * Usage:
 *   crew evaluate [--url <u> | --file <f> | --text <t>] [--company <c>] [--title <t>]
 *                 [--location <l>] [--dossier <d>] [--check-live] [--json] [--full] [--out <path>]
 *                 [--workspace <dir>]
 *
 * The answer comes first and alone; --full adds the sections A to H.
 * --file may be anywhere on this computer. A .json file may hold one found job or a list of them
 * ({title, company, location, country, workMode, url, description}); a list is judged in one go.
 *
 * @module lib/cli/commands/evaluate
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace } = require('../shared');
const { ensureContainedPath } = require('./json-resume');
const { evaluateRole, formatEvaluationMarkdown } = require('../../discovery/role-evaluator');
const { openNeeds } = require('../../honest-cv/answer-table');
const { verifyPostingLiveness } = require('../../discovery/posting-signals');
const { safeFetchPublicUrl } = require('../../discovery/portal-discovery');
const { sanitizeUntrustedText } = require('../../guardrails/untrusted-content');
const { EventLedger } = require('../../ledger/ledger');

function loadOptionalDossier(workspaceDir, explicitPath) {
  if (explicitPath) {
    const safeDossier = ensureContainedPath(workspaceDir, explicitPath, { allowCrewDir: true, forWrite: false });
    if (!fs.existsSync(safeDossier)) throw new Error(`Dossier file not found: ${safeDossier}`);
    return JSON.parse(fs.readFileSync(safeDossier, 'utf8'));
  }
  const candidates = [
    path.join(workspaceDir, '.crew', 'dossier.json'),
    path.join(workspaceDir, 'dossier.json')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const safe = ensureContainedPath(workspaceDir, c, { allowCrewDir: true, forWrite: false });
      return JSON.parse(fs.readFileSync(safe, 'utf8'));
    }
  }
  return {};
}

const MAX_INPUT_BYTES = 5 * 1024 * 1024;

/** Reads the posting the user pointed at. Reading is not limited to the job-hunt folder; writing still is. */
function readInputFile(workspaceDir, file) {
  const found = [path.resolve(workspaceDir, file), path.resolve(file)].find(p => fs.existsSync(p) && fs.statSync(p).isFile());
  if (!found) throw new Error(`Input file not found: ${file}`);
  if (fs.statSync(found).size > MAX_INPUT_BYTES) throw new Error(`Input file is larger than 5 MB: ${file}`);
  return fs.readFileSync(found, 'utf8').replace(/^\uFEFF/, '');
}

/** Title, company, location, link and work mode when the file states them in its first lines. */
function readPostingHeader(text) {
  const header = {};
  const lines = String(text).split(/\r?\n/).slice(0, 15);
  const heading = /^#\s+(.+?)\s+—\s+(.+)$/.exec(lines[0] || '');
  if (heading) Object.assign(header, { title: heading[1].trim(), company: heading[2].trim() });
  const keys = { title: 'title', 'job title': 'title', position: 'title', role: 'title', company: 'company', employer: 'company', location: 'location', url: 'url', link: 'url', 'work mode': 'workMode', workplace: 'workMode', 'المسمى الوظيفي': 'title', 'الشركة': 'company', 'الموقع': 'location' };
  for (const line of lines) {
    const m = /^[-*\s]*\**([\p{L} ]{3,16}?)\**\s*[:：]\**\s*(\S.{0,160})$/u.exec(line);
    const key = m && keys[m[1].trim().toLowerCase()];
    if (key && !header[key]) header[key] = m[2].trim();
  }
  return header;
}

function formatListMarkdown(results) {
  const cell = v => String(v || '').replace(/\|/g, '/').replace(/\s+/g, ' ');
  return ['| Answer | Score | Job | Place | Why |', '| --- | --- | --- | --- | --- |',
    ...results.map(({ job, judge }) => `| ${judge.verdict} | ${judge.score} | ${cell(job.title)} — ${cell(job.company)} | ${cell(job.location)} | ${cell(judge.blockers.length ? judge.blockers.map(b => `${b.why} "${b.quote}"`).join(' ') : judge.verdict === 'apply' ? judge.fits.slice(0, 2).join(' ') : judge.gaps.slice(0, 2).join(' '))} |`)
  ].join('\n') + '\n';
}

/** The answer for one posting on half a page. */
function formatJudgeMarkdown(job, judge, notInProfile) {
  const part = (heading, items) => (items.length ? ['', `## ${heading}`, ...items.map(i => `- ${i}`)] : []);
  return [`# ${job.title}, ${job.company}`, '', `Answer: ${judge.verdict} (${judge.score})`,
    ...part('What stands in the way', judge.blockers.map(b => `${b.why} "${b.quote}"`)), ...part('What fits', judge.fits), ...part('To check', judge.gaps),
    ...part('Required, and not in the profile', notInProfile), '', 'Use --full for the long report.', ''].join('\n');
}

/** Prints the output, or writes it to a new file inside the job-hunt folder. */
function emit(workspaceDir, flags, isJson, output, summary) {
  if (!flags.out) { process.stdout.write(output); return 0; }
  const ext = path.extname(String(flags.out)).toLowerCase() || (isJson ? '.json' : '.md');
  if (ext !== '.json' && ext !== '.md' && ext !== '.txt') {
    console.error(`[ERROR] Output extension must be .json, .md, or .txt (got "${ext}")`);
    return 1;
  }
  const safeOut = ensureContainedPath(workspaceDir, String(flags.out), { forWrite: true, allowedExtensions: ['.json', '.md', '.txt'] });
  fs.mkdirSync(path.dirname(safeOut), { recursive: true });
  // Exclusive write ('wx') so existing evaluation files are never silently clobbered.
  fs.writeFileSync(safeOut, output, { encoding: 'utf8', flag: 'wx' });
  console.log(JSON.stringify({ ok: true, outPath: safeOut, ...summary }, null, 2));
  return 0;
}

async function runEvaluate(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const isJson = Boolean(flags.json);

  let jdText = '';
  let given = {};
  let jobList = null;
  if (flags.file) {
    try {
      jdText = readInputFile(workspaceDir, String(flags.file));
      if (/\.json$/i.test(String(flags.file))) {
        const parsed = JSON.parse(jdText);
        const jobs = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.jobs) ? parsed.jobs : null;
        if (jobs) jobList = jobs.filter(j => j && typeof j === 'object');
        else given = parsed && typeof parsed === 'object' ? parsed : {};
        jdText = String(given.description || given.jdText || '');
      } else given = readPostingHeader(jdText);
    } catch (err) {
      console.error(`[ERROR] ${err.message}`);
      return 1;
    }
  } else if (flags.text) {
    jdText = String(flags.text);
    given = readPostingHeader(jdText);
  }

  let liveness = null;
  if (flags.url && !jdText) {
    try {
      const fetched = await safeFetchPublicUrl(String(flags.url));
      if (fetched && fetched.statusCode >= 200 && fetched.statusCode < 300 && fetched.body) {
        const { stripTagsLinear } = require('../../discovery/ats/public-feeds');
        const { stripRawTextElementLinear } = require('../../honest-cv/doc-generator');
        let cleanedHtml = String(fetched.body);
        if (typeof stripRawTextElementLinear === 'function') {
          cleanedHtml = stripRawTextElementLinear(stripRawTextElementLinear(cleanedHtml, 'script'), 'style');
        }
        cleanedHtml = cleanedHtml.replace(/<(?:br|\/p|\/li|\/div|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n');
        jdText = cleanedHtml
          .split('\n')
          .map(line => stripTagsLinear(sanitizeUntrustedText(line)).replace(/[ \t]+/g, ' ').trim())
          .filter(Boolean)
          .join('\n')
          .slice(0, 100000);
      }
    } catch (_) {}
  }
  if (flags.url && flags['check-live'] === true) {
    liveness = await verifyPostingLiveness(String(flags.url));
  }

  let dossier = {};
  try {
    dossier = loadOptionalDossier(workspaceDir, flags.dossier);
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    return 1;
  }

  let storiesFromDisk = null;
  try {
    const storiesPath = path.join(workspaceDir, '.crew', 'stories.json');
    if (fs.existsSync(storiesPath)) {
      const parsed = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
      if (Array.isArray(parsed)) storiesFromDisk = parsed;
    }
  } catch (_) {}
  const evalDossier = storiesFromDisk
    ? { ...dossier, stories: [...(Array.isArray(dossier.stories) ? dossier.stories : []), ...storiesFromDisk] }
    : dossier;

  let historyEvents = [];
  const ledgerPath = path.join(workspaceDir, '.crew', 'ledger.jsonl');
  if (fs.existsSync(ledgerPath)) {
    try {
      const ledger = new EventLedger({ workspaceDir, ledgerPath });
      historyEvents = ledger.readEvents({ event: 'JOB_DISCOVERED' });
    } catch (_) {}
  }

  if (jobList) {
    const results = jobList.map(j => ({
      job: { title: j.title, company: j.company, location: j.location, url: j.url },
      judge: evaluateRole({ job: j, dossier: evalDossier, preferences: dossier.preferences, historyEvents }).judge
    })).sort((x, y) => y.judge.score - x.judge.score);
    return emit(workspaceDir, flags, isJson, isJson ? JSON.stringify(results, null, 2) + '\n' : formatListMarkdown(results), { judged: results.length });
  }

  const job = {
    ...given,
    title: flags.title || given.title || (flags.file ? path.basename(String(flags.file), path.extname(String(flags.file))) : 'Target Role'),
    company: flags.company || given.company || 'Unknown',
    location: flags.location || given.location || 'Unknown',
    url: flags.url || given.url || '',
    deadlineAt: flags['deadline-at'] || flags.deadline || given.deadlineAt || undefined,
    closingDate: flags['closing-date'] || given.closingDate || undefined,
    jdText
  };

  const { EvalCache, computeEvalCacheKey, computeEvalProfileDigest, computeDeadlineBucket, extractCompactJd, resolveEffectiveDeadline, TokenBudgetTracker, RUBRIC_VERSION } = require('../../discovery/eval-cache');
  const isLiveCheck = Boolean(flags['check-live'] || liveness);
  const cache = isLiveCheck ? null : new EvalCache(workspaceDir);
  const profileDigest = computeEvalProfileDigest(evalDossier, historyEvents);
  const prefsDigest = require('crypto').createHash('sha256').update(JSON.stringify(dossier.preferences || {})).digest('hex').slice(0, 16);
  const budgetUsd = flags.budget !== undefined ? Number(flags.budget) : undefined;
  const tracker = new TokenBudgetTracker(budgetUsd !== undefined ? { maxUsd: budgetUsd } : {});
  const compact = extractCompactJd({ title: job.title, company: job.company, location: job.location, description: jdText });
  const anyDeadline = resolveEffectiveDeadline(job);
  const jobIdentity = {
    title: job.title,
    company: job.company,
    location: job.location,
    url: job.url,
    salary: job.salary ?? null,
    salaryMin: job.salaryMin ?? null,
    salaryMax: job.salaryMax ?? null,
    salaryCurrency: job.salaryCurrency ?? null,
    compensation: job.compensation ?? null,
    remoteStatus: job.remoteStatus ?? null,
    country: job.country ?? null,
    workMode: job.workMode ?? null,
    deadlineAt: job.deadlineAt ?? null,
    closingDate: job.closingDate ?? null,
    applicationDeadline: job.applicationDeadline ?? null,
    deadline: job.deadline ?? null,
    deadlineBucket: computeDeadlineBucket(anyDeadline)
  };
  const { key: cacheKey, jdHash } = computeEvalCacheKey({ jdText, jobIdentity, profileDigest, prefsDigest, rubricVersion: RUBRIC_VERSION, modelVersion: 'deterministic' });
  const skipCache = Boolean(flags['no-cache'] || isLiveCheck);
  const cached = (skipCache || !cache) ? null : cache.get(cacheKey);
  if (cached && cached.value) {
    tracker.record({ stage: 'evaluate', cacheHit: true, inputTokens: 0, outputTokens: 0, usd: 0 });
  } else {
    tracker.assertCanSpend({ tokens: compact.estimatedTokens, usd: 0 });
    tracker.record({ stage: 'evaluate', cacheHit: false, inputTokens: 0, outputTokens: 0, usd: 0 });
  }

  const report = (cached && cached.value)
    ? { ...cached.value, cacheHit: true, jdHash, compactJdTokens: compact.estimatedTokens, budget: tracker.summary() }
    : (() => {
        const computed = evaluateRole({
          job,
          dossier: evalDossier,
          preferences: dossier.preferences,
          historyEvents,
          liveness
        });
        if (!isLiveCheck && cache) {
          cache.set(cacheKey, computed);
          try { cache.save(); } catch (_) {}
        }
        return { ...computed, cacheHit: false, jdHash, compactJdTokens: compact.estimatedTokens, budget: tracker.summary() };
      })();

  const notInProfile = openNeeds({ job: { ...job, description: jdText }, dossier });
  const output = flags.full ? (isJson ? JSON.stringify({ ...report, notInProfile }, null, 2) + '\n' : formatEvaluationMarkdown(report))
    : isJson ? JSON.stringify({ job: { title: job.title, company: job.company, location: job.location, url: job.url }, judge: report.judge, notInProfile }, null, 2) + '\n'
      : formatJudgeMarkdown(job, report.judge, notInProfile);

  return emit(workspaceDir, flags, isJson, output, { recommendation: report.sections.H.recommendation, verdict: report.judge.verdict });
}

module.exports = { runEvaluate };
