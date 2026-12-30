'use strict';

/**
 * JobHunt Crew — v0.6.0 CLI Commands (F3–F7)
 *
 * Exposes unified CLI entrypoints for:
 *   - crew reply        (fixed InboxSignalParser + ScamSentinel, proposal-only)
 *   - crew liveness     (standalone posting liveness check)
 *   - crew multi-vacancy (MultiVacancyStrategist)
 *   - crew linkedin     (zero-login LinkedIn alert/CSV importer)
 *   - crew answers      (verified screening answer bank)
 *   - crew health       (persistent portal health & recovery status)
 *   - crew jd-diff      (immutable JD snapshots & offline diff)
 *   - crew privacy      (best-effort outbound PII scrubber)
 *
 * @module lib/cli/commands/v060
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace } = require('../shared');
const { runLedger } = require('./ledger');

function loadSnapshot(workspaceDir) {
  const snapPath = path.join(workspaceDir, '.crew', 'snapshot.json');
  if (!fs.existsSync(snapPath)) return { jobs: {}, applications: {} };
  try { return JSON.parse(fs.readFileSync(snapPath, 'utf8')); } catch (_) { return { jobs: {}, applications: {} }; }
}

function loadDossier(workspaceDir, explicitPath) {
  const candidates = explicitPath
    ? [path.resolve(workspaceDir, String(explicitPath))]
    : [path.join(workspaceDir, '.crew', 'dossier.json'), path.join(workspaceDir, 'dossier.json')];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try { return JSON.parse(fs.readFileSync(c, 'utf8')); } catch (_) { return null; }
    }
  }
  return null;
}

async function runReply(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const text = flags.file
    ? fs.readFileSync(path.resolve(workspaceDir, String(flags.file)), 'utf8')
    : String(flags.text || '');
  if (!text.trim()) {
    console.error('[ERROR] Usage: crew reply (--text <msg> | --file <path>) [--subject <s>] [--from <sender>] [--apply] [--json]');
    return 1;
  }
  const { InboxSignalParser, ScamSentinel } = require('../../crew/cadence');
  const signal = InboxSignalParser.parseSignal({ subject: flags.subject || '', sender: flags.from || '', body: text });
  const scam = ScamSentinel.triage({ subject: flags.subject || '', sender: flags.from || '', body: text });
  const snap = loadSnapshot(workspaceDir);
  const match = InboxSignalParser.correlateWithApplications(signal, snap.jobs || {});
  const stageMap = {
    INTERVIEW_INVITATION: 'interview',
    OFFER: 'offer',
    REJECTION: 'rejected',
    POSITIVE_ENGAGEMENT: 'screen',
    APPLICATION_ACKNOWLEDGED: 'acknowledged'
  };
  const proposedStage = stageMap[signal.category] || null;
  const matchedJob = match && match.matchedJob ? match.matchedJob : null;
  const result = {
    category: signal.category,
    confidence: signal.confidence,
    isInterview: signal.isInterview,
    scamRisk: scam,
    matchedJob: matchedJob ? { id: matchedJob.id, title: matchedJob.title, company: matchedJob.company, correlationMethod: match.correlationMethod } : null,
    proposedStage,
    applied: false,
    nextAction: signal.isInterview
      ? 'Run `crew interview plan` to prepare verified STAR+R stories and optional .ics invite.'
      : 'Review proposed stage change before applying.'
  };
  const scamBlocked = Boolean(scam && (scam.isScam || ['HIGH', 'CRITICAL'].includes(String(scam.riskLevel || '').toUpperCase())));
  const highConfidence = typeof signal.confidence === 'number' ? signal.confidence >= 0.7 : true;
  if (flags.apply === true && matchedJob && matchedJob.id && proposedStage && !scamBlocked && highConfidence) {
    await runLedger('append', [
      '--event', 'RECRUITER_REPLIED',
      '--payload', JSON.stringify({ jobId: matchedJob.id, classification: signal.category, stage: proposedStage, summary: signal.rawSnippet }),
      '--actor', 'agent:liaison',
      '--workspace', workspaceDir
    ]);
    result.applied = true;
  }
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

async function runLiveness(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const { verifyPostingLiveness } = require('../../discovery/posting-signals');
  const snap = loadSnapshot(workspaceDir);
  const targets = [];
  if (flags.url) targets.push({ id: null, url: String(flags.url) });
  else if (flags.jobId || flags['job-id'] || flags.id) {
    const id = String(flags.jobId || flags['job-id'] || flags.id);
    const job = (snap.jobs || {})[id];
    if (!job) {
      console.error(`[ERROR] Job not found: ${id}`);
      return 1;
    }
    targets.push({ id, url: job.canonicalUrl || job.url });
  } else if (flags.all === true) {
    for (const [id, job] of Object.entries(snap.jobs || {})) {
      if (job && job.url && job.status !== 'closed' && job.status !== 'submitted') {
        targets.push({ id, url: job.canonicalUrl || job.url });
      }
    }
  } else {
    console.error('[ERROR] Usage: crew liveness (--url <u> | --job-id <id> | --all) [--json]');
    return 1;
  }
  const results = [];
  for (const t of targets) {
    const res = await verifyPostingLiveness(t.url);
    results.push({ id: t.id, url: t.url, ...res });
  }
  console.log(JSON.stringify({ checked: results.length, results }, null, 2));
  return 0;
}

async function runMultiVacancy(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const company = String(flags.company || '').trim();
  if (!company) {
    console.error('[ERROR] Usage: crew multi-vacancy --company <name> [--dossier <path>] [--json]');
    return 1;
  }
  const { MultiVacancyStrategist } = require('../../honest-cv/multi-vacancy');
  const snap = loadSnapshot(workspaceDir);
  const dossier = loadDossier(workspaceDir, flags.dossier) || { candidate: {}, claims: [] };
  const roles = Object.values(snap.jobs || {}).filter(j => j && String(j.company || '').toLowerCase().includes(company.toLowerCase()));
  const report = MultiVacancyStrategist.evaluateCompanyVacancies(company, roles, { dossier });
  console.log(JSON.stringify({ company, matchingRoles: roles.length, ...report }, null, 2));
  return 0;
}

async function runLinkedIn(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const { parseLinkedInAlertEmail, parseConnectionsCsv } = require('../../discovery/linkedin-importer');
  if (flags.alert) {
    const text = fs.readFileSync(path.resolve(workspaceDir, String(flags.alert)), 'utf8');
    console.log(JSON.stringify(parseLinkedInAlertEmail(text), null, 2));
    return 0;
  }
  if (flags.connections) {
    const csv = fs.readFileSync(path.resolve(workspaceDir, String(flags.connections)), 'utf8');
    console.log(JSON.stringify(parseConnectionsCsv(csv), null, 2));
    return 0;
  }
  console.error('[ERROR] Usage: crew linkedin (--alert <email.txt> | --connections <connections.csv>) [--json]');
  return 1;
}

async function runAnswers(subcommand, rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const dossier = loadDossier(workspaceDir, flags.dossier);
  const bank = require('../../honest-cv/answer-bank');
  if (subcommand === 'list') {
    console.log(JSON.stringify({ entries: bank.listAnswers(workspaceDir, dossier) }, null, 2));
    return 0;
  }
  if (subcommand === 'add') {
    const ids = flags.claims ? String(flags.claims).split(',').map(s => s.trim()).filter(Boolean) : [];
    const rec = bank.addVerifiedAnswer(workspaceDir, {
      question: flags.question || flags.q,
      answer: flags.answer || flags.a,
      topic: flags.topic || 'general',
      claimIds: ids,
      dossier
    });
    console.log(JSON.stringify({ saved: true, entry: rec }, null, 2));
    return 0;
  }
  if (subcommand === 'remove') {
    console.log(JSON.stringify(bank.removeAnswer(workspaceDir, flags.id || flags.question || flags.q), null, 2));
    return 0;
  }
  if (subcommand === 'match') {
    console.log(JSON.stringify(bank.matchAnswer(workspaceDir, flags.question || flags.q, dossier), null, 2));
    return 0;
  }
  if (subcommand === 'unanswered') {
    const qs = flags.questions ? String(flags.questions).split('|').map(s => s.trim()).filter(Boolean) : [];
    console.log(JSON.stringify({ unansweredQuestions: bank.rollupUnansweredQuestions(workspaceDir, qs, dossier) }, null, 2));
    return 0;
  }
  console.error('[ERROR] Usage: crew answers <list|add|remove|match|unanswered> [options]');
  return 1;
}

async function runHealth(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const { summarizePortalHealth } = require('../../discovery/portal-health');
  console.log(JSON.stringify(summarizePortalHealth(workspaceDir), null, 2));
  return 0;
}

async function runJdDiff(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const { recordJdSnapshot, getJdSnapshotHistory } = require('../../discovery/jd-snapshot');
  const snap = loadSnapshot(workspaceDir);
  const jobId = String(flags.jobId || flags['job-id'] || flags.id || '').trim();
  if (!jobId) {
    console.error('[ERROR] Usage: crew jd-diff --id <jobId> [--text <t> | --file <f>] [--history]');
    return 1;
  }
  const job = (snap.jobs || {})[jobId];
  if (!job) {
    console.error(`[ERROR] Job not found: ${jobId}`);
    return 1;
  }
  if (flags.history === true) {
    console.log(JSON.stringify(getJdSnapshotHistory(workspaceDir, job) || { revisions: [] }, null, 2));
    return 0;
  }
  const rawText = flags.file
    ? fs.readFileSync(path.resolve(workspaceDir, String(flags.file)), 'utf8')
    : (flags.text !== undefined ? String(flags.text) : (job.jdText || job.description || ''));
  const res = recordJdSnapshot(workspaceDir, job, rawText);
  console.log(JSON.stringify(res, null, 2));
  return 0;
}

async function runPrivacy(subcommand, rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const { getPrivacyStatus, scrubOutboundText } = require('../../operational/privacy-guard');
  if (subcommand === 'status') {
    console.log(JSON.stringify(getPrivacyStatus(workspaceDir), null, 2));
    return 0;
  }
  if (subcommand === 'scrub') {
    const rawText = flags.file
      ? fs.readFileSync(path.resolve(workspaceDir, String(flags.file)), 'utf8')
      : String(flags.text || '');
    if (!rawText) {
      console.error('[ERROR] Usage: crew privacy scrub (--file <path> | --text <str>) [--out <path>]');
      return 1;
    }
    const res = scrubOutboundText(rawText, { workspaceDir });
    if (flags.out) {
      const outPath = path.resolve(workspaceDir, String(flags.out));
      fs.writeFileSync(outPath, res.text, 'utf8');
      console.log(JSON.stringify({ outFile: outPath, scrubbedCount: res.scrubbedCount, categories: res.categories, bestEffortNotice: res.bestEffortNotice }, null, 2));
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
    return 0;
  }
  console.error('[ERROR] Usage: crew privacy <status|scrub> [options]');
  return 1;
}

module.exports = {
  runReply,
  runLiveness,
  runMultiVacancy,
  runLinkedIn,
  runAnswers,
  runHealth,
  runJdDiff,
  runPrivacy
};
