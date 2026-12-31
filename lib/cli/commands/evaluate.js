'use strict';

/**
 * JobHunt Crew — CLI Role Evaluation Command (Sections A–H)
 *
 * Usage:
 *   crew evaluate [--url <u> | --file <f> | --text <t>] [--company <c>] [--title <t>]
 *                 [--location <l>] [--dossier <d>] [--check-live] [--json] [--out <path>]
 *                 [--workspace <dir>]
 *
 * @module lib/cli/commands/evaluate
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace } = require('../shared');
const { ensureContainedPath } = require('./json-resume');
const { evaluateRole, formatEvaluationMarkdown } = require('../../discovery/role-evaluator');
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

async function runEvaluate(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const isJson = Boolean(flags.json);

  let jdText = '';
  if (flags.file) {
    const safeIn = ensureContainedPath(workspaceDir, String(flags.file), { allowCrewDir: true, forWrite: false });
    if (!fs.existsSync(safeIn)) {
      console.error(`[ERROR] Input file not found: ${safeIn}`);
      return 1;
    }
    jdText = fs.readFileSync(safeIn, 'utf8');
  } else if (flags.text) {
    jdText = String(flags.text);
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

  const job = {
    title: flags.title || (flags.file ? path.basename(String(flags.file), path.extname(String(flags.file))) : 'Target Role'),
    company: flags.company || 'Unknown',
    location: flags.location || 'Unknown',
    url: flags.url || '',
    deadlineAt: flags['deadline-at'] || flags.deadline || undefined,
    closingDate: flags['closing-date'] || undefined,
    jdText
  };

  const { EvalCache, computeEvalCacheKey, computeEvalProfileDigest, computeDeadlineBucket, extractCompactJd, resolveEffectiveDeadline, TokenBudgetTracker } = require('../../discovery/eval-cache');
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
    deadlineAt: job.deadlineAt ?? null,
    closingDate: job.closingDate ?? null,
    applicationDeadline: job.applicationDeadline ?? null,
    deadline: job.deadline ?? null,
    deadlineBucket: computeDeadlineBucket(anyDeadline)
  };
  const { key: cacheKey, jdHash } = computeEvalCacheKey({ jdText, jobIdentity, profileDigest, prefsDigest, rubricVersion: 'v0.8', modelVersion: 'deterministic' });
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

  const output = isJson ? JSON.stringify(report, null, 2) + '\n' : formatEvaluationMarkdown(report);

  if (flags.out) {
    const ext = path.extname(String(flags.out)).toLowerCase() || (isJson ? '.json' : '.md');
    if (ext !== '.json' && ext !== '.md' && ext !== '.txt') {
      console.error(`[ERROR] Output extension must be .json, .md, or .txt (got "${ext}")`);
      return 1;
    }
    const safeOut = ensureContainedPath(workspaceDir, String(flags.out), {
      forWrite: true,
      allowedExtensions: ['.json', '.md', '.txt']
    });
    fs.mkdirSync(path.dirname(safeOut), { recursive: true });
    // Exclusive write ('wx') so existing evaluation files are never silently clobbered.
    fs.writeFileSync(safeOut, output, { encoding: 'utf8', flag: 'wx' });
    console.log(JSON.stringify({ ok: true, outPath: safeOut, recommendation: report.sections.H.recommendation }, null, 2));
    return 0;
  }

  process.stdout.write(output);
  return 0;
}

module.exports = { runEvaluate };
