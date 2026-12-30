'use strict';

/**
 * JobHunt Crew — CLI Ledger Commands
 * @module lib/cli/commands/ledger
 */

const fs = require('fs');
const path = require('path');
const { EventLedger } = require('../../ledger/ledger');
const { replayLedger } = require('../../ledger/reducer');
const { GuardrailEngine, canonicalizeEventName, PRIVILEGED_EVENTS, assertApplicationReadyForPack, assertApplicationReadyForSubmit } = require('../../guardrails');
const { parseArgs, resolveWorkspace } = require('../shared');

async function runLedger(subcommand, rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const targetDir = resolveWorkspace(flags);
  const crewDir = path.join(targetDir, '.crew');
  const ledgerPath = path.join(crewDir, 'ledger.jsonl');
  const snapshotPath = path.join(crewDir, 'snapshot.json');
  const lockPath = path.join(crewDir, 'ledger.lock');

  const ledger = new EventLedger({
    workspaceDir: targetDir,
    ledgerPath,
    lockPath
  });

  if (subcommand === 'append') {
    const eventType = flags.event || flags.e;
    const rawPayload = flags.payload || flags.p;
    const actor = flags.actor || flags.a || 'agent:cli';

    if (!eventType) {
      console.error('[ERROR] Missing required flag: --event <type>');
      return 1;
    }
    if (!rawPayload) {
      console.error('[ERROR] Missing required flag: --payload <json>');
      return 1;
    }

    let payload;
    try {
      if (typeof rawPayload === 'string' && fs.existsSync(rawPayload)) {
        payload = JSON.parse(fs.readFileSync(rawPayload, 'utf8'));
      } else {
        payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
      }
    } catch (err) {
      console.error(`[ERROR] Invalid JSON payload: ${err.message}`);
      return 1;
    }

    const canonicalEvent = canonicalizeEventName(eventType);
    if (!canonicalEvent) {
      console.error('[ERROR] Event name must contain alphanumeric characters');
      return 1;
    }

    // Block forged privileged events through generic CLI append
    if (PRIVILEGED_EVENTS.has(canonicalEvent)) {
      console.error(`GUARDRAIL_VIOLATION: Privileged event "${canonicalEvent}" cannot be forged via generic ledger append. Use its dedicated verified command.`);
      return 1;
    }

    const loadSnapshot = () => {
      if (fs.existsSync(snapshotPath)) {
        try { return JSON.parse(fs.readFileSync(snapshotPath, 'utf8')); } catch (_) {}
      }
      return { jobs: {}, applications: {} };
    };

    // Guardrail Check: Human Submission & Shared Fail-Closed Readiness Gate (canonicalized!)
    const statusNorm = String(payload.status || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD\u034F\u061C\u0000-\u001F\u007F]/g, '').trim().toLowerCase();
    if (canonicalEvent === 'APPLICATION_SUBMITTED' || canonicalEvent === 'JOB_SUBMITTED' || statusNorm === 'submitted') {
      const jobId = payload.jobId || payload.id;
      try {
        GuardrailEngine.validateSubmission(actor, jobId, payload.token);
        assertApplicationReadyForSubmit(loadSnapshot(), jobId);
      } catch (err) {
        console.error(err.message);
        return 1;
      }
    }

    // Guardrail Check: Readiness Gate (derived from snapshot state, never caller-claimed pass flags)
    if (canonicalEvent === 'PACKAGE_MARKED_READY') {
      const jobId = payload.jobId || payload.id;
      try {
        assertApplicationReadyForPack(loadSnapshot(), jobId);
      } catch (err) {
        console.error(err.message);
        return 1;
      }
    }

    // Guardrail Check: Evidence-Based Closure
    if (canonicalEvent === 'JOB_CLOSED') {
      try {
        const evidence = payload.evidence || { type: payload.evidenceType, proof: payload.proof, reason: payload.reason };
        GuardrailEngine.validateClosure(evidence);
      } catch (err) {
        console.error(err.message);
        return 1;
      }
    }

    if (canonicalEvent === 'FOLLOW_UP_SENT') {
      try {
        GuardrailEngine.validateFollowUpSent(payload, loadSnapshot());
      } catch (err) {
        console.error(err.message);
        return 1;
      }
    }

    let appendedEvent;
    try {
      appendedEvent = await ledger.appendEvent({
        event: eventType,
        payload,
        actor
      });

      // Update materialized snapshot projection
      await replayLedger({
        workspaceDir: targetDir,
        ledgerPath,
        snapshotPath,
        rebuild: false
      });
    } catch (err) {
      console.error(`[ERROR] ${err.message}`);
      return 1;
    }

    console.log(JSON.stringify(appendedEvent, null, 2));
    return 0;
  }

  if (subcommand === 'replay') {
    const shouldRebuild = flags.rebuild === true || flags.r === true;
    const integrity = ledger.verifyChainIntegrity();

    if (!integrity.valid) {
      console.error(`[REPLAY] FAILED: ${integrity.reason}`);
      return 1;
    }

    try {
      const state = await replayLedger({
        workspaceDir: targetDir,
        ledgerPath,
        snapshotPath,
        rebuild: shouldRebuild
      });

      if (shouldRebuild) {
        console.log(`[REPLAY] Replayed ${integrity.count} events. Cryptographic chain OK. Materialized snapshot rebuilt.`);
      } else {
        console.log(`[REPLAY] Replayed ${integrity.count} events. Cryptographic chain OK. Snapshot in sync.`);
      }
      return 0;
    } catch (err) {
      console.error(`[REPLAY] Error during replay: ${err.message}`);
      return 1;
    }
  }

  console.error(`[ERROR] Unknown ledger subcommand: ${subcommand}`);
  return 1;
}

module.exports = {
  runLedger
};
