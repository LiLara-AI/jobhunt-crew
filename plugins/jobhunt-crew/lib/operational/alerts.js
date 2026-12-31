'use strict';

/**
 * JobHunt Crew — Closing-Soon Urgency Alerts Scanner
 *
 * Scans materialized snapshot for open vacancies whose application deadlines
 * expire within a configurable window (default: 48h).
 *
 * @module lib/operational/alerts
 */

const { parseStrictPostingTimestamp } = require('../guardrails/engine');

/**
 * Parses an explicit employer-stated deadline timestamp.
 * Date-only YYYY-MM-DD strings are interpreted as end-of-day UTC (23:59:59.999Z)
 * so closing-day roles remain actionable throughout their deadline date.
 */
function parseExplicitDeadlineMs(raw) {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return NaN;
  if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    const strict = parseStrictPostingTimestamp(`${raw.trim()}T23:59:59.999Z`);
    return strict === null ? NaN : strict;
  }
  const strict = parseStrictPostingTimestamp(raw);
  return strict === null ? NaN : strict;
}

/**
 * Scans snapshot for open, unsubmitted, non-excluded vacancies whose explicit
 * employer deadlines expire within windowHours. Never infers deadlines from posting age.
 * @param {Object} snapshot - Materialized state snapshot (.crew/snapshot.json)
 * @param {number} [windowHours=48] - Alert window in hours
 * @param {Date|number} [referenceTime] - Optional reference timestamp for deterministic testing
 * @returns {Array<Object>} Prioritized alert records sorted by ascending remaining time
 */
function scanClosingSoonAlerts(snapshot, windowHours = 48, referenceTime = Date.now()) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const jobs = Object.values(snapshot.jobs || {});
  const apps = snapshot.applications || {};
  const now = typeof referenceTime === 'number' ? referenceTime : new Date(referenceTime).getTime();
  const maxMs = windowHours * 3600000;
  const alerts = [];

  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    const st = String(job.status || '').toLowerCase();
    if (st === 'closed' || st === 'rejected' || st === 'submitted' || st === 'excluded' || job.isOpen === false) continue;
    const app = job.id && apps[job.id];
    if (app && (app.status === 'submitted' || app.confirmedByHuman === true)) continue;

    const { resolveEffectiveDeadline } = require('../discovery/eval-cache');
    const deadline = resolveEffectiveDeadline(job);
    if (!deadline) continue;

    const deadlineMs = parseExplicitDeadlineMs(deadline);
    if (isNaN(deadlineMs)) continue;

    const remainingMs = deadlineMs - now;
    if (remainingMs > 0 && remainingMs <= maxMs) {
      const remainingHours = Number((remainingMs / 3600000).toFixed(1));
      let urgency = 'MEDIUM';
      if (remainingHours <= 24) {
        urgency = 'CRITICAL';
      } else if (remainingHours <= 48) {
        urgency = 'HIGH';
      }

      alerts.push({
        id: job.id,
        title: job.title,
        company: job.company,
        deadline: new Date(deadlineMs).toISOString(),
        deadlineEvidence: job.deadlineEvidence || 'employer_stated_date',
        remainingHours,
        remainingMs,
        urgency,
        url: job.canonicalUrl || job.url || ''
      });
    }
  }

  return alerts.sort((a, b) => a.remainingHours - b.remainingHours);
}

module.exports = {
  scanClosingSoonAlerts,
  parseExplicitDeadlineMs
};
