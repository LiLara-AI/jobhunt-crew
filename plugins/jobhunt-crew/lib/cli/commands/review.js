'use strict';

/**
 * JobHunt Crew — CLI Review Commands
 * @module lib/cli/commands/review
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace } = require('../shared');
const { EventLedger } = require('../../ledger/ledger');
const { replayLedger } = require('../../ledger/reducer');
const { getEffectiveDraftHash } = require('../../guardrails');

async function runReview(subcommand, rawArgs = []) {
  if (subcommand !== 'record') {
    console.error(`[ERROR] Unknown review subcommand: ${subcommand}. Usage: crew review record --job-id <id> --verdict <APPROVE|REQUEST_CHANGES> --notes <notes>`);
    return 1;
  }
  const { flags } = parseArgs(rawArgs);
  const targetDir = resolveWorkspace(flags);
  const jobId = flags.jobId || flags.job_id || flags.id || flags.i;
  const verdict = flags.verdict || flags.v;
  const notes = flags.notes || flags.n || '';
  const score = flags.score !== undefined ? parseFloat(flags.score) : 4.5;

  if (!jobId || !verdict || !notes) {
    console.error('[ERROR] Missing required flags: --job-id, --verdict, --notes');
    return 1;
  }

  const normalizedVerdict = verdict.toUpperCase();
  if (normalizedVerdict !== 'APPROVE' && normalizedVerdict !== 'REQUEST_CHANGES') {
    console.error(`[ERROR] Invalid verdict: "${verdict}". Must be "APPROVE" or "REQUEST_CHANGES".`);
    return 1;
  }

  const crewDir = path.join(targetDir, '.crew');
  const snapshotPath = path.join(crewDir, 'snapshot.json');
  let draftHash = flags.draftHash || flags['draft-hash'] || null;
  if (!draftHash && fs.existsSync(snapshotPath)) {
    try {
      const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
      const app = snap.applications && snap.applications[jobId];
      if (app) draftHash = getEffectiveDraftHash(app);
    } catch (_) {}
  }

  const payload = {
    jobId,
    verdict: normalizedVerdict,
    score: isNaN(score) ? 4.5 : score,
    notes,
    ...(draftHash ? { draftHash } : {}),
    reviewedAt: new Date().toISOString()
  };

  const ledger = new EventLedger({ workspaceDir: targetDir });
  await ledger.appendEvent({ event: 'BLIND_REVIEW_RECORDED', actor: 'agent:critic', payload });
  await replayLedger({ workspaceDir: targetDir });
  console.log(JSON.stringify({ ok: true, jobId, verdict: normalizedVerdict, draftHash }));
  return 0;
}

module.exports = {
  runReview
};
