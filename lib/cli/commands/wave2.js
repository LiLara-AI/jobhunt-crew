'use strict';

/**
 * JobHunt Crew — Wave 2 CLI Command Handlers
 *
 * Implements:
 * - crew cv ats-check [--dossier <p>] [--jd <p|text>] [--artifact <p>] [--lang en|ar] [--template <id>] [--json]
 * - crew cv latex [--dossier <p>] [--lang en|ar] [--template <id>] [--out <p>]
 * - crew analytics <patterns|calibrate|upskill|salary-gap|velocity|summary> [--json] [--out <p>] [--currency <c>]
 * - crew interview <plan|debrief|redflags|ics> [...]
 * - crew offer-review [--redflags --file <p> | --text <t>] [--compare --file <p>] [--currency <c>] [--json]
 * - crew pitch --company <c> --role <r> [--need <n>] [--dossier <p>] [--json]
 *
 * All outputs written to disk enforce workspace containment (`ensureContainedPath`)
 * and exclusive creation (`wx`).
 *
 * @module lib/cli/commands/wave2
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace, isTruthyFlag } = require('../shared');
const { ensureContainedPath } = require('./json-resume');
const { EventLedger } = require('../../ledger/ledger');
const { auditCvAtsReadability, renderLatexCv } = require('../../honest-cv/doc-generator');
const {
  analyzePatterns,
  calibrateScores,
  analyzeFunnelVelocity,
  analyzeSalaryGap,
  analyzeUpskillGaps,
  generateCareerInsights
} = require('../../operational/career-intelligence');
const {
  compareOffers,
  generateNegotiationScripts,
  scanContractRedFlags
} = require('../../crew/offer-advisor');
const { draftProactivePitch } = require('../../crew/email-and-pitch');
const {
  buildPrepPlan,
  loadDebriefs,
  recordDebrief,
  analyzeEmployerRedFlags,
  exportInterviewIcs
} = require('../../crew/interview-suite');

function loadDossierSafe(workspaceDir, dossierArg) {
  if (dossierArg) {
    const resolved = ensureContainedPath(workspaceDir, String(dossierArg), { allowCrewDir: true, forWrite: false });
    if (!fs.existsSync(resolved)) {
      throw new Error(`Dossier file not found: ${resolved}`);
    }
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  }
  const candidates = [
    path.join(workspaceDir, '.crew', 'dossier.json'),
    path.join(workspaceDir, 'dossier.json')
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return JSON.parse(fs.readFileSync(cand, 'utf8'));
    }
  }
  return {};
}

function loadSnapshotSafe(workspaceDir) {
  const snapPath = path.join(workspaceDir, '.crew', 'snapshot.json');
  if (!fs.existsSync(snapPath)) {
    return { version: 1, lastEventId: 0, jobs: {}, applications: {}, decisions: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  } catch (_) {
    return { version: 1, lastEventId: 0, jobs: {}, applications: {}, decisions: [] };
  }
}

function readTextOrFile(workspaceDir, val) {
  if (!val || typeof val !== 'string') return '';
  if (!/[\r\n]/.test(val) && val.length < 260) {
    try {
      const candidate = ensureContainedPath(workspaceDir, val, { allowCrewDir: true, forWrite: false });
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch (_) {
      // Treat as literal inline text if not a valid workspace file path
    }
  }
  return val;
}

function writeContainedExclusive(workspaceDir, outArg, content, allowedExtensions) {
  const outPath = ensureContainedPath(workspaceDir, String(outArg), {
    allowCrewDir: false,
    forWrite: true,
    allowedExtensions
  });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, content, { encoding: 'utf8', flag: 'wx' });
  return outPath;
}

async function runCv(subcommand, restArgs = []) {
  const { flags } = parseArgs(restArgs);
  const workspaceDir = resolveWorkspace(flags);
  const asJson = isTruthyFlag(flags.json);
  const dossier = loadDossierSafe(workspaceDir, flags.dossier);
  if (['layout-qa', 'roundtrip', 'page-policy', 'ats-profiles'].includes(String(subcommand || '').toLowerCase())) {
    const { runCvV080 } = require('./v080');
    await runCvV080(String(subcommand).toLowerCase(), flags, workspaceDir);
    return 0;
  }

  if (subcommand === 'ats-check') {
    const jdText = readTextOrFile(workspaceDir, flags.jd || '');
    let artifactPath = null;
    if (flags.artifact) {
      artifactPath = ensureContainedPath(workspaceDir, String(flags.artifact), { allowCrewDir: true, forWrite: false });
      if (!fs.existsSync(artifactPath)) {
        console.error(`[ERROR] Artifact file not found: ${artifactPath}`);
        return 1;
      }
    }
    const keywords = typeof flags.keywords === 'string'
      ? flags.keywords.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    if (artifactPath) {
      const { checkCvFile } = require('../../honest-cv/ats-audit');
      console.log(JSON.stringify(await checkCvFile(artifactPath, { dossier, job: { description: jdText } }), null, 2));
      return 0;
    }
    const report = auditCvAtsReadability(dossier, {
      jdText,
      keywords,
      artifactPath,
      language: flags.lang || flags.language,
      template: flags.template || 'auto'
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`ATS Readability Score: ${report.score}/100 (${report.passed ? 'PASS' : 'NEEDS WORK'})`);
      console.log(`Language: ${report.language} | Template: ${report.template} | Words: ${report.wordCount}`);
      for (const d of report.deductions) console.log(`  [-${d.points}] ${d.code}: ${d.message}`);
      for (const w of report.warnings) console.log(`  [WARN] ${w}`);
    }
    return 0;
  }

  if (subcommand === 'latex') {
    const tex = renderLatexCv(dossier, {
      language: flags.lang || flags.language,
      template: flags.template || 'auto',
      pageSize: flags.pageSize || flags['page-size']
    });
    if (flags.out) {
      const saved = writeContainedExclusive(workspaceDir, flags.out, tex, ['.tex']);
      if (asJson) console.log(JSON.stringify({ outPath: saved, bytes: Buffer.byteLength(tex, 'utf8') }, null, 2));
      else console.log(`Wrote safe LaTeX CV to ${saved}`);
      return 0;
    }
    process.stdout.write(tex);
    return 0;
  }

  console.error(`[ERROR] Unknown cv subcommand: ${subcommand} (expected ats-check|latex)`);
  return 1;
}

async function runAnalytics(subcommand, restArgs = []) {
  const { flags } = parseArgs(restArgs);
  const workspaceDir = resolveWorkspace(flags);
  const asJson = isTruthyFlag(flags.json);
  const dossier = loadDossierSafe(workspaceDir, flags.dossier);
  const snapshot = loadSnapshotSafe(workspaceDir);
  const ledger = new EventLedger({ workspaceDir });
  const events = ledger.readEvents();
  const opts = flags.currency ? { targetCurrency: String(flags.currency) } : {};

  let result;
  switch (String(subcommand || 'summary').toLowerCase()) {
    case 'patterns': result = analyzePatterns(events, snapshot); break;
    case 'calibrate': result = calibrateScores(events, snapshot); break;
    case 'velocity': result = analyzeFunnelVelocity(events, snapshot, opts); break;
    case 'salary-gap': result = analyzeSalaryGap(dossier, snapshot, events, opts); break;
    case 'upskill': result = analyzeUpskillGaps(dossier, snapshot, events); break;
    case 'summary': result = generateCareerInsights(dossier, events, snapshot, opts); break;
    default:
      console.error(`[ERROR] Unknown analytics subcommand: ${subcommand} (expected patterns|calibrate|upskill|salary-gap|velocity|summary)`);
      return 1;
  }

  if (flags.out) {
    const saved = writeContainedExclusive(workspaceDir, flags.out, JSON.stringify(result, null, 2) + '\n', ['.json']);
    if (asJson) console.log(JSON.stringify({ outPath: saved, subcommand, result }, null, 2));
    else console.log(`Wrote analytics report (${subcommand}) to ${saved}`);
    return 0;
  }

  console.log(JSON.stringify(result, null, 2));
  return 0;
}

async function runInterview(subcommand, restArgs = []) {
  const { flags } = parseArgs(restArgs);
  const workspaceDir = resolveWorkspace(flags);
  const asJson = isTruthyFlag(flags.json);

  switch (String(subcommand || '').toLowerCase()) {
    case 'plan': {
      const dossier = loadDossierSafe(workspaceDir, flags.dossier);
      const rounds = typeof flags.rounds === 'string' ? flags.rounds.split(',').map(s => s.trim()).filter(Boolean) : [];
      const plan = buildPrepPlan({
        job: { company: flags.company || '', title: flags.role || flags.title || '' },
        dossier,
        interviewDate: flags.date || flags.interviewDate || null,
        rounds
      });
      if (asJson) console.log(JSON.stringify(plan, null, 2));
      else {
        console.log(`Interview Prep Plan — ${plan.role} at ${plan.company} (${plan.daysRemaining} day(s))`);
        console.log(`Verified stories bound: ${plan.verifiedStoriesBound.length}`);
        for (const day of plan.schedule) console.log(`  Day ${day.day} (${day.roundFocus}): ${day.blocks[0].task}`);
      }
      return 0;
    }

    case 'debrief': {
      if (isTruthyFlag(flags.list) || (!flags.summary && !flags.notes && !flags.company && !flags.role)) {
        const loaded = loadDebriefs(workspaceDir);
        console.log(JSON.stringify(loaded, null, 2));
        return loaded.corrupt ? 1 : 0;
      }
      const unanswered = typeof flags.unanswered === 'string'
        ? flags.unanswered.split('|').map(s => s.trim()).filter(Boolean)
        : [];
      const recorded = recordDebrief(workspaceDir, {
        jobId: flags.jobId || flags['job-id'] || null,
        company: flags.company || '',
        role: flags.role || flags.title || '',
        round: flags.round !== undefined ? Number(flags.round) : undefined,
        summary: flags.summary || '',
        notes: flags.notes || '',
        unansweredQuestions: unanswered
      });
      console.log(JSON.stringify(recorded, null, 2));
      return recorded.ok ? 0 : 1;
    }

    case 'redflags': {
      const jdText = readTextOrFile(workspaceDir, flags.jd || '');
      const interviewNotes = readTextOrFile(workspaceDir, flags.notes || '');
      const report = analyzeEmployerRedFlags({ jdText, interviewNotes });
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }

    case 'ics': {
      const ics = exportInterviewIcs({
        company: flags.company || '',
        role: flags.role || flags.title || '',
        startIso: flags.start || flags.startIso || '',
        durationMinutes: flags.duration !== undefined ? Number(flags.duration) : 60,
        location: flags.location || '',
        notes: flags.notes || '',
        url: flags.url || ''
      });
      if (flags.out) {
        const saved = writeContainedExclusive(workspaceDir, flags.out, ics, ['.ics']);
        if (asJson) console.log(JSON.stringify({ outPath: saved, bytes: Buffer.byteLength(ics, 'utf8') }, null, 2));
        else console.log(`Wrote interview calendar invite to ${saved}`);
        return 0;
      }
      process.stdout.write(ics);
      return 0;
    }

    default:
      console.error(`[ERROR] Unknown interview subcommand: ${subcommand} (expected plan|debrief|redflags|ics)`);
      return 1;
  }
}

async function runOfferReview(restArgs = []) {
  const { flags } = parseArgs(restArgs);
  const workspaceDir = resolveWorkspace(flags);

  if (isTruthyFlag(flags.redflags) || flags.contract) {
    const text = readTextOrFile(workspaceDir, flags.contract || flags.file || flags.text || '');
    console.log(JSON.stringify(scanContractRedFlags(text), null, 2));
    return 0;
  }

  if (flags.file) {
    const filePath = ensureContainedPath(workspaceDir, String(flags.file), { allowCrewDir: true, forWrite: false });
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const offers = Array.isArray(data) ? data : (Array.isArray(data.offers) ? data.offers : [data]);
    if (isTruthyFlag(flags.scripts)) {
      console.log(JSON.stringify(generateNegotiationScripts({
        offer: offers[0] || {},
        desiredFloor: flags.floor !== undefined ? Number(flags.floor) : null,
        competingOffer: offers[1] || null,
        targetCurrency: flags.currency || null
      }), null, 2));
      return 0;
    }
    console.log(JSON.stringify(compareOffers(offers, {
      targetCurrency: flags.currency || 'USD',
      salaryFloor: flags.floor !== undefined ? Number(flags.floor) : null
    }), null, 2));
    return 0;
  }

  console.error('[ERROR] Usage: crew offer-review (--redflags --file <p> | --contract <text> | --file <offers.json> [--currency <c>] [--floor <n>] [--scripts])');
  return 1;
}

async function runPitch(restArgs = []) {
  const { flags } = parseArgs(restArgs);
  const workspaceDir = resolveWorkspace(flags);
  const dossier = loadDossierSafe(workspaceDir, flags.dossier);
  const result = draftProactivePitch({
    dossier,
    company: flags.company || '',
    targetRole: flags.role || flags.title || '',
    evidencedNeed: flags.need || '',
    recipientName: flags.recipient || ''
  });
  if (isTruthyFlag(flags.json)) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.blocked) {
    console.error(`[BLOCKED] ${result.reason}`);
    return 1;
  } else {
    console.log(`Subject: ${result.subject}\n\n${result.body}`);
  }
  return result.blocked ? 1 : 0;
}

module.exports = {
  runCv,
  runAnalytics,
  runInterview,
  runOfferReview,
  runPitch
};
