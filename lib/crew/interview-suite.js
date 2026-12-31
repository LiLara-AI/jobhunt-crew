'use strict';

/**
 * JobHunt Crew — Full Interview Suite
 *
 * Clean-room, zero-dependency module providing:
 * 1. `buildPrepPlan` — day-by-day prep plan binding ONLY verified STAR+R stories.
 * 2. `recordDebrief` / `loadDebriefs` — atomic locked storage at `.crew/interview-debriefs.json`
 *    with corrupt-file preservation and sparse-evidence abstention (`n < 2`).
 * 3. `analyzeEmployerRedFlags` — deterministic EN + AR interview/JD red-flag scanner.
 * 4. `exportInterviewIcs` — strict RFC 5545 `.ics` generator with UTF-8-safe
 *    75-octet folding, CR/LF injection stripping, strict ISO timestamps,
 *    `https://`-only URLs, and NO `ATTACH` / `VALARM` / `ATTENDEE`.
 *
 * @module lib/crew/interview-suite
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseStrictPostingTimestamp } = require('../guardrails/engine');
const { writeFileAtomicWithRetry, withSyncFileLock } = require('../utils/workspace-settings');

const DEBRIEFS_FILENAME = 'interview-debriefs.json';
const DEBRIEFS_LOCK_FILENAME = 'interview-debriefs.lock';
const DAY_MS = 24 * 60 * 60 * 1000;

function getVerifiedClaimIds(dossier = {}, options = {}) {
  const { filterVisibleClaims, claimHasConfirmMarker } = require('../honest-cv/dossier');
  const verified = new Set();
  const claims = filterVisibleClaims(dossier || {}, { allowAsk: options.allowAsk }).visible;
  for (const c of claims) {
    if (!c || typeof c !== 'object') continue;
    if (c.pendingConfirmation === true) continue;
    if (c.status !== undefined && String(c.status === null ? '' : c.status).trim().toUpperCase() !== 'VERIFIED') continue;
    if (claimHasConfirmMarker(c)) continue;
    const id = c.id || c.claimId || c.tag;
    if (id) verified.add(String(id));
  }
  return verified;
}

function filterVerifiedStories(stories = [], dossier = {}, options = {}) {
  const verifiedIds = getVerifiedClaimIds(dossier, options);
  return (Array.isArray(stories) ? stories : []).filter(story => {
    if (!story || typeof story !== 'object') return false;
    if (story.confirmed === false) return false;
    if (story.pendingConfirmation === true) return false;
    if (story.status !== undefined) {
      const st = String(story.status === null ? '' : story.status).trim().toUpperCase();
      if (st !== 'VERIFIED' && st !== 'CONFIRMED') return false;
    }
    const combinedText = `${story.title || ''} ${story.situation || ''} ${story.task || ''} ${story.action || ''} ${story.result || ''} ${story.reflection || ''}`;
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(combinedText)) return false;
    // Always require a valid verified claim binding — never treat unbound stories as verified!
    if (!story.claimId || !verifiedIds.has(String(story.claimId))) return false;
    return true;
  });
}

/**
 * Generates a time-blocked day-by-day interview prep schedule binding ONLY verified STAR+R stories.
 */
function buildPrepPlan({ job = {}, dossier = {}, interviewDate = null, rounds = [], stories = null, now = null, workspaceDir = null, allowAsk = false } = {}) {
  const nowMs = now ? (Date.parse(now) || Date.now()) : Date.now();
  const targetMs = interviewDate ? parseStrictPostingTimestamp(interviewDate) : null;
  const rawDays = targetMs !== null ? Math.ceil((targetMs - nowMs) / DAY_MS) : 3;
  const daysRemaining = Math.max(1, Math.min(14, rawDays));

  let sourceStories = stories !== null
    ? stories
    : [
        ...(Array.isArray(dossier && dossier.storyBank) ? dossier.storyBank : []),
        ...(Array.isArray(dossier && dossier.stories) ? dossier.stories : [])
      ];
  if (stories === null && workspaceDir) {
    try {
      const storiesPath = path.join(path.resolve(workspaceDir), '.crew', 'stories.json');
      if (fs.existsSync(storiesPath)) {
        const parsed = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
        if (Array.isArray(parsed)) sourceStories = [...sourceStories, ...parsed];
      }
    } catch (_) {}
  }
  const verifiedStories = filterVerifiedStories(sourceStories, dossier, { allowAsk });

  const normalizedRounds = Array.isArray(rounds) && rounds.length > 0
    ? rounds.map(r => String(r))
    : ['Recruiter Screen', 'Hiring Manager / Technical', 'Final Panel'];

  const themes = [
    `Deep-dive on ${job.company || 'employer'} product, priorities, and role scope (${job.title || 'target role'})`,
    'STAR+R story rehearsal anchored exclusively in verified dossier claims',
    'Technical / domain trade-offs, system architecture, and role-specific questions',
    'Clarifying questions on team goals, success metrics, and work model',
    'Logistics, calm walkthrough, and concise closing summary'
  ];

  const schedule = [];
  for (let day = 1; day <= daysRemaining; day++) {
    const story = verifiedStories.length > 0 ? verifiedStories[(day - 1) % verifiedStories.length] : null;
    const roundFocus = normalizedRounds[(day - 1) % normalizedRounds.length];
    const theme = themes[(day - 1) % themes.length];
    schedule.push({
      day,
      label: (daysRemaining === 1 || day === daysRemaining) ? `Day ${day} (Final Review)` : `Day ${day}`,
      roundFocus,
      blocks: [
        { durationMinutes: 30, task: theme },
        {
          durationMinutes: 30,
          task: story
            ? `Rehearse verified story [${story.claimId || 'verified'}]: ${String(story.title || story.situation || '').slice(0, 80)}`
            : 'Draft and verify at least one STAR+R story bound to a VERIFIED dossier claim.'
        },
        { durationMinutes: 15, task: 'Write 2 sharp questions to ask the interviewer.' }
      ]
    });
  }

  return {
    company: job.company || 'Unknown',
    role: job.title || 'Target Role',
    interviewDate: interviewDate || null,
    daysRemaining,
    rounds: normalizedRounds,
    verifiedStoriesBound: verifiedStories.map(s => ({
      id: s.id || s.claimId || null,
      claimId: s.claimId || null,
      title: s.title || String(s.situation || '').slice(0, 60)
    })),
    schedule
  };
}

function getDebriefsPath(workspaceDir) {
  return path.join(path.resolve(workspaceDir), '.crew', DEBRIEFS_FILENAME);
}

function matchesDebriefScope(d, scope) {
  if (!d || typeof d !== 'object' || !scope) return false;
  if (scope.jobId) {
    return Boolean(d.jobId) && String(d.jobId) === String(scope.jobId);
  }
  if (scope.company) {
    return !d.jobId && Boolean(d.company) && String(d.company).trim().toLowerCase() === String(scope.company).trim().toLowerCase();
  }
  return false;
}

function summarizeDebriefs(debriefs = [], scope = null) {
  const list = Array.isArray(debriefs) ? debriefs : [];
  const scoped = (scope && (scope.jobId || scope.company))
    ? list.filter(d => matchesDebriefScope(d, scope))
    : list;

  // Build per-job prediction map strictly from scoped debriefs so filtered calls never leak other jobs
  const byJob = {};
  const buckets = new Map();
  for (const d of scoped) {
    if (!d || typeof d !== 'object') continue;
    const key = d.jobId ? `job:${String(d.jobId)}` : `company:${String(d.company || 'unknown').trim().toLowerCase()}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(d);
  }
  for (const [key, items] of buckets.entries()) {
    const uq = [];
    for (const d of items) {
      if (Array.isArray(d.unansweredQuestions)) {
        for (const q of d.unansweredQuestions) {
          const s = String(q || '').trim();
          if (s && !uq.includes(s)) uq.push(s);
        }
      }
    }
    const cnt = items.length;
    byJob[key] = {
      count: cnt,
      unansweredQuestions: uq,
      prediction: cnt < 2
        ? {
            abstained: true,
            confidence: 'none',
            reason: `Insufficient debrief evidence for this opportunity (n=${cnt} < 2); abstaining from next-round prediction.`
          }
        : {
            abstained: false,
            confidence: cnt >= 4 ? 'moderate' : 'low',
            signal: 'Based on recorded rounds for this opportunity, prioritize closing listed unanswered questions before the next interview.'
          }
    };
  }

  const unanswered = [];
  for (const d of scoped) {
    if (d && Array.isArray(d.unansweredQuestions)) {
      for (const q of d.unansweredQuestions) {
        const s = String(q || '').trim();
        if (s && !unanswered.includes(s)) unanswered.push(s);
      }
    }
  }
  const count = scoped.length;
  const multipleScopesUnfiltered = !(scope && (scope.jobId || scope.company)) && buckets.size > 1;
  const prediction = multipleScopesUnfiltered
    ? {
        abstained: true,
        confidence: 'none',
        reason: `Multiple opportunities present (${buckets.size}); inspect summary.byJob for per-job predictions.`
      }
    : (count < 2
      ? {
          abstained: true,
          confidence: 'none',
          reason: `Insufficient debrief evidence for this opportunity (n=${count} < 2); abstaining from next-round prediction.`
        }
      : {
          abstained: false,
          confidence: count >= 4 ? 'moderate' : 'low',
          signal: 'Based on recorded rounds for this opportunity, prioritize closing listed unanswered questions before the next interview.'
        });

  return {
    count,
    unansweredQuestions: unanswered,
    prediction,
    byJob
  };
}

/**
 * Loads interview debriefs safely without overwriting corrupt files.
 */
function loadDebriefs(workspaceDir, scope = null) {
  if (!workspaceDir || typeof workspaceDir !== 'string') {
    throw new Error('workspaceDir is required');
  }
  const filePath = getDebriefsPath(workspaceDir);
  if (!fs.existsSync(filePath)) {
    return { ok: true, missing: true, corrupt: false, error: null, filePath, debriefs: [], summary: summarizeDebriefs([], scope) };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        missing: false,
        corrupt: true,
        error: `Debriefs file "${filePath}" must contain a JSON array.`,
        filePath,
        debriefs: [],
        summary: summarizeDebriefs([], scope)
      };
    }
    const filtered = (scope && (scope.jobId || scope.company))
      ? parsed.filter(d => matchesDebriefScope(d, scope))
      : parsed;
    return { ok: true, missing: false, corrupt: false, error: null, filePath, debriefs: filtered, summary: summarizeDebriefs(parsed, scope) };
  } catch (err) {
    return {
      ok: false,
      missing: false,
      corrupt: true,
      error: `Failed to parse corrupt debriefs file "${filePath}": ${err.message}`,
      filePath,
      debriefs: [],
      summary: summarizeDebriefs([], scope)
    };
  }
}

/**
 * Atomically records a debrief entry under a sync file lock.
 * Refuses to overwrite a corrupt existing file so evidence is preserved.
 */
function recordDebrief(workspaceDir, debrief = {}) {
  if (!workspaceDir || typeof workspaceDir !== 'string') {
    throw new Error('workspaceDir is required');
  }
  if (!debrief || typeof debrief !== 'object') {
    throw new Error('debrief must be an object');
  }
  const crewDir = path.join(path.resolve(workspaceDir), '.crew');
  const filePath = path.join(crewDir, DEBRIEFS_FILENAME);
  const lockPath = path.join(crewDir, DEBRIEFS_LOCK_FILENAME);

  return withSyncFileLock(lockPath, () => {
    const existing = loadDebriefs(workspaceDir);
    if (existing.corrupt) {
      return {
        ok: false,
        corrupt: true,
        preserved: true,
        error: existing.error,
        filePath
      };
    }
    const scope = { jobId: debrief.jobId || null, company: String(debrief.company || '').trim() };
    const scopedExisting = existing.debriefs.filter(d => matchesDebriefScope(d, scope));
    const entry = {
      id: debrief.id || `deb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      jobId: scope.jobId,
      company: scope.company,
      role: String(debrief.role || '').trim(),
      round: debrief.round !== undefined ? debrief.round : scopedExisting.length + 1,
      recordedAt: debrief.recordedAt || new Date().toISOString(),
      summary: String(debrief.summary || '').trim(),
      unansweredQuestions: Array.isArray(debrief.unansweredQuestions)
        ? debrief.unansweredQuestions.map(q => String(q).trim()).filter(Boolean)
        : [],
      notes: String(debrief.notes || '').trim()
    };
    const next = [...existing.debriefs, entry];
    writeFileAtomicWithRetry(filePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return {
      ok: true,
      corrupt: false,
      filePath,
      entry,
      summary: summarizeDebriefs(next, scope.jobId || scope.company ? scope : null)
    };
  });
}

const EMPLOYER_RED_FLAG_RULES = Object.freeze([
  {
    id: 'ERF-UNPAID-SPEC',
    severity: 'high',
    regex: /(?:unpaid|free)\s+(?:take[-\s]?home|test\s+project|spec\s+work|trial\s+week|production\s+feature)|(?:عمل|مشروع|اختبار)\s+تجريبي\s+(?:غير\s+مدفوع|مجاني)/i,
    label: 'Unpaid spec work or free production assignment'
  },
  {
    id: 'ERF-BURNOUT',
    severity: 'high',
    regex: /(?:24\/7|work\s+(?:hard|weekends)|hustle\s+culture|rockstar|ninja|like\s+a\s+family|always\s+on|ساعات\s+عمل\s+طويلة|العمل\s+تحت\s+ضغط\s+شديد|نحن\s+عائلة)/i,
    label: 'Burnout / extreme-hours culture phrasing'
  },
  {
    id: 'ERF-OPAQUE-COMP',
    severity: 'low',
    regex: /(?:competitive\s+salary|salary\s+commensurate|compensation\s+tbd|راتب\s+مجزي|راتب\s+تنافسي)/i,
    label: 'Opaque compensation wording (no numeric range)'
  },
  {
    id: 'ERF-VAGUE-SCOPE',
    severity: 'medium',
    regex: /(?:wear\s+many\s+hats|other\s+duties\s+as\s+assigned|fast[-\s]?paced\s+ambiguity|role\s+will\s+evolve\s+daily|مهام\s+أخرى\s+حسب\s+الحاجة)/i,
    label: 'Vague or shifting role scope'
  },
  {
    id: 'ERF-PROCESS-CHAOS',
    severity: 'medium',
    regex: /(?:rescheduled\s+multiple\s+times|unprepared|conflicting\s+feedback|no\s+agenda|ghosted|تأجيل\s+متكرر|غير\s+منظم)/i,
    label: 'Interview process chaos signals'
  }
]);

/**
 * Deterministic EN + AR employer red-flag scanner over JD text, notes, and repost signals.
 */
function analyzeEmployerRedFlags({ jdText = '', interviewNotes = '', postingSignals = null } = {}) {
  const combined = `${String(jdText || '')}\n${String(interviewNotes || '')}`;
  const flags = [];
  for (const rule of EMPLOYER_RED_FLAG_RULES) {
    const m = combined.match(rule.regex);
    if (m) {
      flags.push({
        id: rule.id,
        severity: rule.severity,
        label: rule.label,
        matchedSnippet: m[0].slice(0, 120),
        informationalOnly: true
      });
    }
  }
  if (postingSignals && (postingSignals.isLikelyRepost || (Number(postingSignals.repostCount) >= 2))) {
    flags.push({
      id: 'ERF-REPEATED-REPOST',
      severity: 'info',
      label: `Repeated posting sightings detected (count=${postingSignals.repostCount || 2}) — informational only, does not disqualify role.`,
      matchedSnippet: 'postingSignals.repostCount',
      informationalOnly: true
    });
  }
  return {
    flaggedCount: flags.length,
    flags
  };
}

function stripIcsControlChars(value) {
  // Strip CR, LF, NUL, U+0085 (NEL), U+2028 (LS), U+2029 (PS), and ASCII control chars
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\r\n\u0085\u2028\u2029\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .trim();
}

function escapeIcsText(value) {
  // Escape BEFORE folding, and strip CR/LF/U+0085/U+2028/U+2029 first so injected properties cannot appear.
  const raw = String(value === null || value === undefined ? '' : value)
    .replace(/[\u0085\u2028\u2029\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n');
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function formatIcsUtc(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    d.getUTCFullYear() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    'T' +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    'Z'
  );
}

/**
 * UTF-8-safe RFC 5545 75-octet line folder.
 * Iterates Unicode codepoints so multibyte characters (e.g. Arabic) are NEVER split.
 */
function foldIcsLine(line) {
  const str = String(line || '');
  if (Buffer.byteLength(str, 'utf8') <= 75) return str;
  const parts = [];
  let current = '';
  let maxBytes = 75;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (Buffer.byteLength(current, 'utf8') + chBytes > maxBytes) {
      parts.push(current);
      current = ch;
      maxBytes = 74; // Leading single space consumes 1 octet on continuation lines.
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts.join('\r\n ');
}

function sanitizeHttpsOnlyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const cleaned = stripIcsControlChars(rawUrl);
  if (!cleaned) return '';
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch (_) {
    return '';
  }
  if (parsed.protocol !== 'https:') return '';
  // Strip any embedded userinfo (username/password) from meeting URLs
  parsed.username = '';
  parsed.password = '';
  return parsed.toString();
}

/**
 * Generates a strict RFC 5545 `.ics` calendar file for a scheduled interview.
 * Enforces CRLF endings, UTF-8-safe 75-octet folding, CR/LF injection prevention,
 * strict ISO timestamps, `https://`-only URLs, and emits NO `ATTACH`/`VALARM`/`ATTENDEE`.
 */
function exportInterviewIcs({
  company = '',
  role = '',
  startIso = '',
  durationMinutes = 60,
  location = '',
  notes = '',
  uid = '',
  url = '',
  now = null
} = {}) {
  const isoStr = String(startIso || '').trim();
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(isoStr)) {
    throw new Error(`INVALID_ICS_TIMESTAMP: "${startIso}" must include an explicit UTC "Z" or timezone offset (e.g. +03:00).`);
  }
  const startMs = parseStrictPostingTimestamp(isoStr);
  if (startMs === null) {
    throw new Error(`INVALID_ICS_TIMESTAMP: "${startIso}" is not a valid strict ISO-8601 timestamp.`);
  }
  const durMin = Number(durationMinutes);
  const safeDurMin = Number.isFinite(durMin) && durMin >= 5 && durMin <= 480 ? durMin : 60;
  const endMs = startMs + safeDurMin * 60 * 1000;
  const dtStampMs = now ? (parseStrictPostingTimestamp(now) || Date.now()) : Date.now();

  const safeCompany = stripIcsControlChars(company);
  const safeRole = stripIcsControlChars(role);
  const summaryRaw = [safeRole || 'Interview', safeCompany].filter(Boolean).join(' — ');
  const safeUid = stripIcsControlChars(uid).replace(/[^A-Za-z0-9._@-]/g, '') ||
    `interview-${crypto.createHash('sha256').update(`${summaryRaw}|${startMs}`).digest('hex').slice(0, 16)}@jobhunt-crew.local`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//JobHunt Crew//Interview Suite//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${safeUid}`,
    `DTSTAMP:${formatIcsUtc(dtStampMs)}`,
    `DTSTART:${formatIcsUtc(startMs)}`,
    `DTEND:${formatIcsUtc(endMs)}`,
    `SUMMARY:${escapeIcsText(summaryRaw)}`
  ];

  if (location && stripIcsControlChars(location)) {
    lines.push(`LOCATION:${escapeIcsText(stripIcsControlChars(location))}`);
  }
  if (notes && String(notes).trim()) {
    lines.push(`DESCRIPTION:${escapeIcsText(notes)}`);
  }
  const safeUrl = sanitizeHttpsOnlyUrl(url);
  if (safeUrl) {
    lines.push(`URL:${safeUrl}`);
  }

  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

module.exports = {
  DEBRIEFS_FILENAME,
  buildPrepPlan,
  loadDebriefs,
  recordDebrief,
  analyzeEmployerRedFlags,
  foldIcsLine,
  escapeIcsText,
  exportInterviewIcs
};
