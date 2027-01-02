'use strict';

/**
 * JobHunt Crew — Pure Reducer & Materialized Snapshot
 * Derives and updates state snapshots from the append-only event ledger.
 * Location: lib/ledger/reducer.js
 */

const fs = require('fs');
const path = require('path');
const { EventLedger, hasReservedId } = require('./ledger');
const { normalizeJobUrl } = require('../guardrails/dedup');
const { canonicalizeEventName, VALID_OUTCOME_STAGES, computeDraftHash, evaluateApplicationReadiness } = require('../guardrails');
const { safeDraftStr } = require('../guardrails/readiness');
const TERMINAL_STATUSES = new Set(['closed', 'submitted']);
const MAX_SNAPSHOT_JD_LENGTH = 100000;
const INVISIBLE_STRIP_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD\u034F\u061C\u0000-\u001F\u007F]/g;

const ALLOWED_TRIAGE_STATUSES = new Set([
  'new', 'discovered', 'triaged', 'shortlisted', 'pass', 'marginal', 'parked', 'hold', 'low_fit', 'skip', 'reviewed'
]);

// Also map legacy/triage verdicts cleanly so the queue displays PASS/marginal consistently.
function normalizeTriageStatus(raw, score) {
  const clean = String(raw || '').replace(INVISIBLE_STRIP_RE, '').trim().toLowerCase();
  if (!clean) return score >= 4.0 ? 'shortlisted' : 'parked';
  if (clean === 'pass') return 'shortlisted';
  if (clean === 'marginal') return 'parked';
  if (ALLOWED_TRIAGE_STATUSES.has(clean)) return clean;
  // Never allow JOB_TRIAGED to bypass closure evidence, submission, or readiness gates.
  return score >= 4.0 ? 'shortlisted' : 'parked';
}

function ensureApplicationSlot(state, jobId, timestamp) {
  if (!state.applications[jobId]) {
    const jobStatus = state.jobs[jobId] && state.jobs[jobId].status;
    state.applications[jobId] = {
      jobId,
      status: jobStatus || 'unknown',
      updatedAt: timestamp
    };
  }
  return state.applications[jobId];
}

function appendUniqueByKey(list, entry, dedupKey) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.some(item => item && item._key === dedupKey)) return arr;
  arr.push({ ...entry, _key: dedupKey });
  return arr;
}

/** Shared canonical URL normalization (single implementation in guardrails/dedup). */
function canonicalizeUrl(rawUrl) {
  return normalizeJobUrl(rawUrl);
}

/**
 * Pure reducer function. Folds an array of events into materialized state.
 * @param {Array<Object>} events - Array of raw or parsed ledger events
 * @param {Object} [initialState=null] - Optional base state for incremental replay
 * @returns {Object} Materialized state projection
 */
function reduceEvents(events, initialState = null) {
  const base = initialState ? JSON.parse(JSON.stringify(initialState)) : {};
  const state = {
    version: base.version || 1,
    lastEventId: base.lastEventId !== undefined ? base.lastEventId : (base.lastSequence || 0),
    updatedAt: base.updatedAt || new Date(0).toISOString(),
    jobs: base.jobs || base.vacancies || {},
    applications: base.applications || {},
    outreach: base.outreach || {},
    health: base.health || {},
    decisions: Array.isArray(base.decisions) ? base.decisions : []
  };

  for (const e of events) {
    const eventType = canonicalizeEventName(e.event || e.type || '');
    const p = e.payload || {};
    const timestamp = e.timestamp || new Date().toISOString();
    const actor = e.actor || 'system';
    const eventKey = String(e.id !== undefined ? e.id : (e.seq !== undefined ? e.seq : `${eventType}:${timestamp}`));

    // An old ledger may hold an event with a reserved id: replay it as a no-op.
    switch (hasReservedId(p) ? '' : eventType) {
      case 'JOB_DISCOVERED': {
        const jobId = p.id || p.jobId;
        const cUrl = canonicalizeUrl(p.url);
        const prior = state.jobs[jobId];
        state.jobs[jobId] = {
          id: jobId,
          title: p.title,
          company: p.company,
          location: p.location || 'Unknown',
          url: p.url,
          canonicalUrl: cUrl,
          requisitionId: p.requisitionId || null,
          requisitionKey: p.requisitionKey || null,
          channel: p.channel || p.source || 'unknown',
          postedAgeDays: p.postedAgeDays || 0,
          ...(p.postedAt !== undefined ? { postedAt: p.postedAt } : {}),
          ...(p.deadlineAt !== undefined ? { deadlineAt: p.deadlineAt } : {}),
          ...(p.closingDate !== undefined ? { closingDate: p.closingDate } : {}),
          ...(p.applicationDeadline !== undefined ? { applicationDeadline: p.applicationDeadline } : {}),
          ...(p.deadline !== undefined ? { deadline: p.deadline } : {}),
          ...(p.deadlineEvidence !== undefined ? { deadlineEvidence: p.deadlineEvidence } : {}),
          ...(p.compensation !== undefined ? { compensation: p.compensation } : {}),
          ...(p.salary !== undefined ? { salary: p.salary } : {}),
          ...(p.remoteStatus !== undefined ? { remoteStatus: p.remoteStatus } : {}),
          ...(p.countryCode !== undefined ? { countryCode: p.countryCode } : {}),
          ...Object.fromEntries(['country', 'workMode', 'descriptionStatus', 'fit', 'fitNote', 'alsoOn', 'sourceDetails'].filter(k => p[k] !== undefined).map(k => [k, p[k]])),
          // Preserve full JD text (capped generously so trailing visa/sponsorship clauses are never lost).
          ...(p.description ? { description: String(p.description).slice(0, MAX_SNAPSHOT_JD_LENGTH) } : {}),
          ...(p.jdText ? { jdText: String(p.jdText).slice(0, MAX_SNAPSHOT_JD_LENGTH) } : {}),
          status: 'discovered',
          discoveredAt: timestamp,
          updatedAt: timestamp,
          score: null,
          triageNotes: null
        };
        // Re-discovering a known job refreshes metadata but keeps its lifecycle.
        if (prior) {
          Object.assign(state.jobs[jobId], {
            status: prior.status, score: prior.score, triageNotes: prior.triageNotes, discoveredAt: prior.discoveredAt
          });
          for (const k of Object.keys(prior)) if (!(k in state.jobs[jobId])) state.jobs[jobId][k] = prior[k];
        }
        break;
      }

      case 'JOB_TRIAGED': {
        const jobId = p.id || p.jobId;
        // Terminal/excluded/ready jobs keep their state; a late triage must not reopen or demote them.
        const protectedStatuses = new Set(['closed', 'submitted', 'excluded', 'selected', 'preparing', 'ready']);
        if (state.jobs[jobId] && !protectedStatuses.has(state.jobs[jobId].status)) {
          state.jobs[jobId].score = p.score;
          state.jobs[jobId].status = normalizeTriageStatus(p.status, Number(p.score || 0));
          state.jobs[jobId].triageNotes = p.rationale || p.notes || null;
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'JOB_SELECTED': {
        const jobId = p.jobId || p.id;
        state.decisions.push({
          id: p.decisionId || `dec_${e.id || e.seq}`,
          type: p.decisionType || p.decision || 'select',
          jobId,
          actor,
          timestamp
        });
        if (state.jobs[jobId] && !TERMINAL_STATUSES.has(state.jobs[jobId].status) && state.jobs[jobId].status !== 'excluded') {
          state.jobs[jobId].status = 'selected';
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'DECISION_RECORDED': {
        const jobId = p.jobId || p.id;
        const decType = p.decisionType || p.decision;
        state.decisions.push({
          id: p.decisionId || `dec_${e.id || e.seq}`,
          type: decType,
          jobId,
          actor,
          timestamp
        });
        if (state.jobs[jobId] && !TERMINAL_STATUSES.has(state.jobs[jobId].status) && state.jobs[jobId].status !== 'excluded') {
          if (decType === 'apply') {
            state.jobs[jobId].status = 'selected';
          } else if (decType === 'shortlist_confirm') {
            state.jobs[jobId].status = 'shortlisted';
          }
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'DRAFT_GENERATED': {
        const jobId = p.jobId;
        const prevApp = state.applications[jobId];
        const wasSubmitted = prevApp && (prevApp.status === 'submitted' || prevApp.confirmedByHuman === true);
        // ALWAYS recompute draftHash from non-empty cvText/clText; NEVER accept a caller-supplied p.draftHash.
        const hasTailoredCv = Boolean(p.tailoredCv && typeof p.tailoredCv === 'object');
        const safeCvText = p.cvText === undefined || p.cvText === null ? p.cvText : safeDraftStr(p.cvText);
        const safeClText = p.clText === undefined || p.clText === null ? p.clText : safeDraftStr(p.clText);
        const hasDraftContent =
          (typeof safeCvText === 'string' && safeCvText.trim().length > 0) ||
          (typeof safeClText === 'string' && safeClText.trim().length > 0) ||
          hasTailoredCv;
        const draftHash = hasDraftContent
          ? computeDraftHash(safeCvText, safeClText, hasTailoredCv ? p.tailoredCv : null)
          : null;
        const draftRecord = {
          cvText: safeCvText,
          clText: safeClText,
          ...(p.tailoredCv && typeof p.tailoredCv === 'object' ? { tailoredCv: p.tailoredCv } : {}),
          claimsUsed: p.claimsUsed || [],
          draftHash,
          generatedAt: timestamp
        };
        if (wasSubmitted) {
          // Preserve submitted lifecycle history; store re-draft as a revision.
          if (!Array.isArray(prevApp.revisions)) prevApp.revisions = [];
          prevApp.revisions.push(draftRecord);
          prevApp.updatedAt = timestamp;
        } else {
          state.applications[jobId] = {
            ...(prevApp || {}),
            jobId,
            status: 'drafted',
            draft: draftRecord,
            // New draft invalidates prior verification/review/prefill/ready state.
            verification: null,
            review: null,
            prefill: null,
            updatedAt: timestamp
          };
          if (state.jobs[jobId] && !TERMINAL_STATUSES.has(state.jobs[jobId].status) && state.jobs[jobId].status !== 'excluded') {
            state.jobs[jobId].status = 'preparing';
            state.jobs[jobId].updatedAt = timestamp;
          }
        }
        break;
      }

      case 'CLAIMS_VERIFIED': {
        const jobId = p.jobId;
        if (!state.applications[jobId]) {
          state.applications[jobId] = { jobId, status: 'verifying', updatedAt: timestamp };
        }
        // Preserve immutable verification evidence once an application has been submitted.
        if (state.applications[jobId].status === 'submitted' || state.applications[jobId].confirmedByHuman === true) break;
        const violations = Array.isArray(p.violations) ? p.violations : [];
        const hasValidNumericCount = typeof p.violationsCount === 'number' && Number.isInteger(p.violationsCount) && p.violationsCount >= 0;
        const declaredCount = hasValidNumericCount ? p.violationsCount : violations.length;
        const countInvalid = p.violationsCount !== undefined && !hasValidNumericCount;
        const safeCount = Math.max(declaredCount, violations.length);
        const passed = p.passed === true && !countInvalid && safeCount === 0 && violations.length === 0;
        state.applications[jobId].verification = {
          passed,
          violationsCount: safeCount,
          violations: Array.isArray(p.violations) ? p.violations : [],
          draftHash: p.draftHash || null,
          verifiedAt: timestamp
        };
        // Adverse verification invalidates prior readiness (unless already submitted).
        if (!passed && state.applications[jobId].status === 'ready') {
          state.applications[jobId].status = 'drafted';
          if (state.jobs[jobId] && state.jobs[jobId].status === 'ready') {
            state.jobs[jobId].status = 'preparing';
            state.jobs[jobId].updatedAt = timestamp;
          }
        }
        state.applications[jobId].updatedAt = timestamp;
        break;
      }

      case 'BLIND_REVIEW_RECORDED': {
        const jobId = p.jobId;
        if (!state.applications[jobId]) {
          state.applications[jobId] = { jobId, status: 'reviewed', updatedAt: timestamp };
        }
        // Preserve immutable review evidence once an application has been submitted.
        if (state.applications[jobId].status === 'submitted' || state.applications[jobId].confirmedByHuman === true) break;
        const approved = p.verdict === 'APPROVE';
        state.applications[jobId].review = {
          verdict: p.verdict,
          score: p.score,
          recruiterFeedback: p.recruiterFeedback,
          hiringManagerFeedback: p.hiringManagerFeedback,
          draftHash: p.draftHash || null,
          reviewedAt: timestamp
        };
        // Adverse review invalidates prior readiness (unless already submitted).
        if (!approved && state.applications[jobId].status === 'ready') {
          state.applications[jobId].status = 'drafted';
          if (state.jobs[jobId] && state.jobs[jobId].status === 'ready') {
            state.jobs[jobId].status = 'preparing';
            state.jobs[jobId].updatedAt = timestamp;
          }
        }
        state.applications[jobId].updatedAt = timestamp;
        break;
      }

      case 'PACKAGE_MARKED_READY': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const job = state.jobs[jobId];
        const app = state.applications[jobId];
        // Never regress terminal or excluded states back to ready.
        if (job && (TERMINAL_STATUSES.has(job.status) || job.status === 'excluded')) break;
        if (app && (app.status === 'submitted' || app.confirmedByHuman === true)) break;
        // Derive readiness strictly from projected state when an application exists.
        if (app) {
          const check = evaluateApplicationReadiness(state, jobId);
          if (!check.ok) break;
          app.status = 'ready';
          app.applyPackPath = p.applyPackUrl || p.applyPackPath;
          app.updatedAt = timestamp;
        } else {
          // Do not mark a job ready without a verified, approved application record.
          break;
        }
        if (job) {
          job.status = 'ready';
          job.updatedAt = timestamp;
        }
        break;
      }

      case 'BROWSER_FORM_PREFILLED': {
        const jobId = p.jobId;
        if (state.applications[jobId]) {
          state.applications[jobId].prefill = {
            status: 'ready-to-submit',
            fieldsFilled: p.fieldsFilled || [],
            tabTitle: p.tabTitle,
            actionRemaining: p.actionRemaining,
            prefilledAt: timestamp
          };
          state.applications[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'APPLICATION_SUBMITTED':
      case 'JOB_SUBMITTED': {
        const jobId = p.jobId || p.id;
        if (state.jobs[jobId] && state.jobs[jobId].status !== 'submitted') {
          state.jobs[jobId].status = 'submitted';
          state.jobs[jobId].submittedAt = state.jobs[jobId].submittedAt || timestamp;
          state.jobs[jobId].updatedAt = timestamp;
        }
        if (state.applications[jobId] && !state.applications[jobId].confirmedByHuman) {
          state.applications[jobId].status = 'submitted';
          state.applications[jobId].submittedAt = state.applications[jobId].submittedAt || timestamp;
          state.applications[jobId].confirmedByHuman = true;
          state.applications[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'JOB_CLOSED': {
        const jobId = p.id || p.jobId;
        if (state.jobs[jobId]) {
          // Never overwrite 'submitted' application status when a posting closes post-apply.
          const isSubmitted = state.jobs[jobId].status === 'submitted' ||
            (state.applications[jobId] && (state.applications[jobId].status === 'submitted' || state.applications[jobId].confirmedByHuman === true));
          if (isSubmitted) {
            state.jobs[jobId].postingClosedAt = timestamp;
            state.jobs[jobId].postingClosedReason = p.reason;
            state.jobs[jobId].closureEvidence = p.evidence || { type: p.evidenceType, proof: p.proof };
            state.jobs[jobId].updatedAt = timestamp;
          } else {
            state.jobs[jobId].status = 'closed';
            state.jobs[jobId].closedReason = p.reason;
            state.jobs[jobId].closureEvidence = p.evidence || { type: p.evidenceType, proof: p.proof };
            state.jobs[jobId].closedAt = timestamp;
            state.jobs[jobId].updatedAt = timestamp;
          }
        }
        break;
      }

      case 'JOB_PARKED': {
        const jobId = p.id || p.jobId;
        if (state.jobs[jobId] && !TERMINAL_STATUSES.has(state.jobs[jobId].status) && state.jobs[jobId].status !== 'excluded') {
          state.jobs[jobId].status = 'parked';
          state.jobs[jobId].parkReason = p.reason || null;
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'JOB_EXCLUDED': {
        const jobId = p.id || p.jobId;
        if (state.jobs[jobId] && !TERMINAL_STATUSES.has(state.jobs[jobId].status)) {
          if (state.jobs[jobId].status !== 'excluded') {
            state.jobs[jobId].previousStatus = state.jobs[jobId].status;
          }
          state.jobs[jobId].status = 'excluded';
          state.jobs[jobId].excludedReason = p.reason || 'not_interested';
          state.jobs[jobId].excludedAt = timestamp;
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'EXCLUSION_RESTORED': {
        const jobId = p.id || p.jobId;
        const job = state.jobs[jobId];
        const isLegacyNotInterested = job && job.status === 'closed' && job.closedReason === 'not_interested' && !job.closureEvidence;
        if (job && (job.status === 'excluded' || isLegacyNotInterested)) {
          // Never restore straight to 'ready' (re-verify readiness explicitly) and never touch JOB_CLOSED evidence.
          const prev = job.previousStatus;
          job.status = (prev && prev !== 'excluded' && prev !== 'closed' && prev !== 'submitted' && prev !== 'ready') ? prev : 'shortlisted';
          delete job.previousStatus;
          delete job.excludedReason;
          delete job.excludedAt;
          if (isLegacyNotInterested) {
            delete job.closedReason;
            delete job.closedAt;
          }
          job.updatedAt = timestamp;
        }
        break;
      }

      case 'OUTREACH_APPROVED': {
        const jobId = p.id || p.jobId;
        if (state.applications[jobId]) {
          state.applications[jobId].outreachApproved = true;
          state.applications[jobId].outreachApprovedAt = timestamp;
          state.applications[jobId].updatedAt = timestamp;
        }
        if (state.jobs[jobId]) {
          state.jobs[jobId].outreachApproved = true;
          state.jobs[jobId].updatedAt = timestamp;
        }
        if (state.outreach[jobId]) {
          state.outreach[jobId].approved = true;
          state.outreach[jobId].approvedAt = timestamp;
        }
        break;
      }

      case 'FOLLOW_UP_SCHEDULED': {
        const jobId = p.jobId;
        if (state.applications[jobId]) {
          state.applications[jobId].followUp = {
            cadenceDay7: p.cadenceDay7,
            cadenceDay14: p.cadenceDay14
          };
          state.applications[jobId].updatedAt = timestamp;
        }
        break;
      }

      // The human sent the day-7 or day-14 follow-up; the cadence engine reads followUps.
      case 'FOLLOW_UP_SENT': {
        const app = state.applications[p.jobId];
        const day = Number(p.day);
        if (app && (day === 7 || day === 14)) {
          app.followUps = { ...(app.followUps || {}), [`day${day}`]: true };
          app.updatedAt = timestamp;
        }
        break;
      }

      case 'OUTREACH_DRAFTED': {
        const jobId = p.jobId;
        state.outreach[jobId] = {
          jobId,
          persona: p.persona,
          text: p.text,
          channel: p.channel || 'linkedin',
          approved: false,
          draftedAt: timestamp
        };
        // Redrafting outreach invalidates any prior human approval on the job/app.
        if (state.applications[jobId]) {
          state.applications[jobId].outreachApproved = false;
          delete state.applications[jobId].outreachApprovedAt;
        }
        if (state.jobs[jobId]) {
          state.jobs[jobId].outreachApproved = false;
        }
        break;
      }

      case 'OFFER_EVALUATED': {
        const jobId = p.jobId;
        if (state.applications[jobId]) {
          state.applications[jobId].offer = {
            baseSalarySar: p.baseSalarySar,
            housingAllowanceSar: p.housingAllowanceSar,
            transportAllowanceSar: p.transportAllowanceSar,
            grossTotalSar: p.grossTotalSar,
            eosbAccrual: p.eosbAccrual,
            evaluatedAt: timestamp
          };
          state.applications[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'SOURCE_DEGRADED': {
        const source = p.source || p.domain || 'unknown';
        if (!state.health.sources) state.health.sources = {};
        state.health.sources[source] = {
          status: 'DEGRADED',
          source,
          domain: p.domain,
          reason: p.reason,
          statusCode: p.statusCode,
          attempts: p.attempts,
          message: p.message,
          actionRequired: p.actionRequired,
          lastDegradedAt: timestamp
        };
        break;
      }

      case 'HEALTH_RECORDED': {
        const comp = p.component || 'system';
        if (comp === 'sources') {
          if (!state.health.sources) state.health.sources = {};
          state.health.sources._aggregate = {
            status: p.status,
            message: p.message,
            updatedAt: timestamp
          };
        } else {
          state.health[comp] = {
            status: p.status,
            message: p.message,
            updatedAt: timestamp
          };
        }
        break;
      }

      // --- Append-only post-submission lifecycle & outcome events ---
      // Never mark an unsubmitted application as submitted or clear confirmedByHuman.
      case 'APPLICATION_OUTCOME_RECORDED': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const stage = String(p.stage || '').trim().toLowerCase();
        if (!VALID_OUTCOME_STAGES.has(stage)) break;
        const at = p.at || timestamp;
        const app = ensureApplicationSlot(state, jobId, timestamp);
        app.outcomes = appendUniqueByKey(app.outcomes, {
          stage,
          reasonCode: p.reasonCode || null,
          notes: p.notes || '',
          at
        }, `outcome:${eventKey}:${stage}`);
        app.outcomeStage = stage;
        app.lastOutcomeAt = at;
        app.updatedAt = timestamp;
        if (state.jobs[jobId]) {
          state.jobs[jobId].outcomeStage = stage;
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'RECRUITER_REPLIED': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const at = p.at || timestamp;
        const classification = String(p.classification || 'unknown').trim();
        const proposedStage = p.stage ? String(p.stage).trim().toLowerCase() : null;
        const app = ensureApplicationSlot(state, jobId, timestamp);
        app.replies = appendUniqueByKey(app.replies, {
          classification,
          stage: proposedStage,
          at,
          notes: p.notes || p.summary || ''
        }, `reply:${eventKey}:${classification}`);
        app.lastReplyAt = at;
        app.lastReplyClassification = classification;
        if (proposedStage && VALID_OUTCOME_STAGES.has(proposedStage)) {
          app.outcomeStage = proposedStage;
          if (state.jobs[jobId]) {
            state.jobs[jobId].outcomeStage = proposedStage;
            state.jobs[jobId].updatedAt = timestamp;
          }
        } else if (!app.outcomeStage) {
          app.outcomeStage = 'replied';
        }
        app.updatedAt = timestamp;
        break;
      }

      case 'INTERVIEW_SCHEDULED': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const app = ensureApplicationSlot(state, jobId, timestamp);
        const round = p.round !== undefined ? p.round : 1;
        app.interviews = appendUniqueByKey(app.interviews, {
          round,
          scheduledAt: p.scheduledAt || null,
          interviewerRole: p.interviewerRole || null,
          recordedAt: timestamp
        }, `int_sched:${eventKey}:${round}`);
        app.outcomeStage = 'interview';
        app.updatedAt = timestamp;
        if (state.jobs[jobId]) {
          state.jobs[jobId].outcomeStage = 'interview';
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'INTERVIEW_DEBRIEFED': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const app = ensureApplicationSlot(state, jobId, timestamp);
        const round = p.round !== undefined ? p.round : 1;
        app.debriefs = appendUniqueByKey(app.debriefs, {
          round,
          summary: p.summary || '',
          unansweredQuestions: Array.isArray(p.unansweredQuestions) ? p.unansweredQuestions : [],
          recordedAt: timestamp
        }, `int_debrief:${eventKey}:${round}`);
        app.updatedAt = timestamp;
        break;
      }

      case 'OFFER_RECEIVED': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const at = p.at || timestamp;
        const offerRecord = {
          currency: p.currency ? String(p.currency).trim().toUpperCase() : null,
          base: p.base !== undefined ? p.base : null,
          bonus: p.bonus !== undefined ? p.bonus : null,
          equity: p.equity !== undefined ? p.equity : null,
          ...(p.period !== undefined ? { period: p.period } : {}),
          ...(p.signOn !== undefined ? { signOn: p.signOn } : {}),
          ...(p.vestingYears !== undefined ? { vestingYears: p.vestingYears } : {}),
          at
        };
        const app = ensureApplicationSlot(state, jobId, timestamp);
        app.offersReceived = appendUniqueByKey(app.offersReceived, offerRecord, `offer:${eventKey}`);
        app.latestOffer = offerRecord;
        app.outcomeStage = 'offer';
        app.updatedAt = timestamp;
        if (state.jobs[jobId]) {
          state.jobs[jobId].outcomeStage = 'offer';
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }

      case 'APPLICATION_REJECTED': {
        const jobId = p.jobId || p.id;
        if (!jobId) break;
        const at = p.at || timestamp;
        const stage = p.stage || 'application';
        const reasonCode = p.reasonCode || null;
        const app = ensureApplicationSlot(state, jobId, timestamp);
        app.rejectedAt = at;
        app.rejectionStage = stage;
        app.rejectionReasonCode = reasonCode;
        app.outcomes = appendUniqueByKey(app.outcomes, {
          stage: 'rejected',
          subStage: stage,
          reasonCode,
          notes: p.notes || '',
          at
        }, `rejected:${eventKey}:${stage}`);
        app.outcomeStage = 'rejected';
        app.lastOutcomeAt = at;
        app.updatedAt = timestamp;
        if (state.jobs[jobId]) {
          state.jobs[jobId].outcomeStage = 'rejected';
          state.jobs[jobId].updatedAt = timestamp;
        }
        break;
      }
    }

    state.lastEventId = e.id !== undefined ? e.id : e.seq;
    state.updatedAt = timestamp;
  }

  return state;
}

/**
 * Atomically writes the snapshot object to disk via temp-file rename.
 */
function writeSnapshotAtomically(snapshotPath, state) {
  const dir = path.dirname(snapshotPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${snapshotPath}.tmp.${process.pid}.${Date.now()}`;
  const content = JSON.stringify(state, null, 2);
  fs.writeFileSync(tempPath, content, 'utf8');

  try {
    fs.renameSync(tempPath, snapshotPath);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EBUSY')) {
      fs.copyFileSync(tempPath, snapshotPath);
      fs.unlinkSync(tempPath);
    } else {
      throw err;
    }
  }
}

/**
 * Replays ledger events and updates the materialized snapshot safely under lock.
 */
async function replayLedger(options = {}) {
  const workspaceDir = options.workspaceDir || process.cwd();
  const ledgerPath = options.ledgerPath || path.join(workspaceDir, '.crew', 'ledger.jsonl');
  const snapshotPath = options.snapshotPath || path.join(workspaceDir, '.crew', 'snapshot.json');
  const rebuild = options.rebuild !== false;

  const execute = () => {
    const ledger = new EventLedger({ ledgerPath });
    const events = ledger.readEvents();

    if (rebuild || !fs.existsSync(snapshotPath)) {
      const newState = reduceEvents(events);
      writeSnapshotAtomically(snapshotPath, newState);
      return newState;
    } else {
      let existingState;
      try {
        const existingContent = fs.readFileSync(snapshotPath, 'utf8');
        existingState = JSON.parse(existingContent);
      } catch (_) {
        const newState = reduceEvents(events);
        writeSnapshotAtomically(snapshotPath, newState);
        return newState;
      }

      const newEvents = events.filter(e => (e.id !== undefined ? e.id : e.seq) > (existingState.lastEventId || 0));
      if (newEvents.length === 0) return existingState;

      const updatedState = reduceEvents(newEvents, existingState);
      writeSnapshotAtomically(snapshotPath, updatedState);
      return updatedState;
    }
  };

  if (options.lockHeld) return execute();
  const { withLock } = require('./lock');
  const lockPath = options.lockPath || path.join(path.dirname(ledgerPath), 'ledger.lock');
  return await withLock(async () => execute(), { lockPath, leaseMs: 30000, timeoutMs: 10000 });
}

module.exports = {
  reduceEvents,
  replayLedger,
  writeSnapshotAtomically,
  canonicalizeUrl
};
