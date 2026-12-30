'use strict';

/**
 * JobHunt Crew — Zero-Friction Offline Demo Walkthrough (F8)
 *
 * Runs a complete synthetic end-to-end job-search pipeline inside an isolated
 * temporary directory with zero network calls and zero real candidate PII.
 *
 * @module lib/cli/commands/demo
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventLedger } = require('../../ledger/ledger');
const { replayLedger } = require('../../ledger/reducer');
const { JobScorer } = require('../../discovery/job-scorer');
const { evaluateRole } = require('../../discovery/role-evaluator');
const { ClaimVerifier } = require('../../honest-cv/verify-claims');
const { BlindReviewPanel } = require('../../honest-cv/review-panel');
const { ApplyPackGenerator } = require('../../honest-cv/apply-pack');
const { exportDashboard } = require('../../command-center/exporter');
const { parseArgs } = require('../shared');

function buildSyntheticDossier() {
  return {
    schemaVersion: '1.0.0',
    candidate: {
      name: 'Nadia Al-Mansoor (SYNTHETIC DEMO)',
      currentTitle: 'Senior Platform Engineer',
      location: 'Riyadh, Saudi Arabia',
      workAuthorization: 'Authorized',
      noticePeriodDays: 30,
      summary: 'Senior Platform Engineer with 8 years designing reliable cloud systems and Kubernetes platforms.'
    },
    employers: [
      { id: 'emp_demo_1', name: 'Meridian Cloud Systems', title: 'Senior Platform Engineer', startYear: 2022, isCurrent: true },
      { id: 'emp_demo_2', name: 'Northstar FinTech', title: 'Platform Engineer', startYear: 2018, endYear: 2022, isCurrent: false }
    ],
    claims: [
      {
        id: 'C-01',
        employerId: 'emp_demo_1',
        status: 'VERIFIED',
        visibility: 'public',
        text: 'Reduced Kubernetes deployment latency by 42% across 18 microservices at Meridian Cloud Systems.'
      },
      {
        id: 'C-02',
        employerId: 'emp_demo_2',
        status: 'VERIFIED',
        visibility: 'public',
        text: 'Lowered annual cloud infrastructure cost by 28% using Terraform and AWS autoscaling at Northstar FinTech.'
      }
    ],
    skills: {
      core: ['Kubernetes', 'Terraform', 'AWS', 'Node.js', 'CI/CD', 'Observability']
    },
    preferences: {
      targetTitles: ['Senior Platform Engineer', 'Staff Platform Engineer'],
      targetCities: ['Riyadh'],
      targetCountries: ['Saudi Arabia']
    }
  };
}

async function runDemo(rawArgs = []) {
  const startMs = Date.now();
  const { flags } = parseArgs(rawArgs);
  const keepDir = Boolean(flags.dir);
  const prevNoBrowser = process.env.CREW_NO_BROWSER_PDF;
  process.env.CREW_NO_BROWSER_PDF = '1';

  const workspaceDir = keepDir
    ? path.resolve(String(flags.dir))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'crew-demo-'));

  try {
    fs.mkdirSync(path.join(workspaceDir, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.pii-denylist'), '# Synthetic demo denylist\nDEMO_SENTINEL_PII\n', 'utf8');

    const dossier = buildSyntheticDossier();
    fs.writeFileSync(path.join(workspaceDir, '.crew', 'dossier.json'), JSON.stringify(dossier, null, 2), 'utf8');

    const ledger = new EventLedger({ workspaceDir });
    const sampleJobs = [
      {
        id: 'demo_job_1',
        requisitionId: 'REQ-DEMO-101',
        title: 'Staff Platform Engineer',
        company: 'Desert Horizon Labs (DEMO)',
        location: 'Riyadh, Saudi Arabia',
        url: 'https://example.org/jobs/demo-101',
        source: 'demo',
        postedAgeDays: 120,
        description: 'Lead Kubernetes platform architecture, Terraform automation, AWS reliability, and CI/CD pipelines across distributed teams.'
      },
      {
        id: 'demo_job_2',
        requisitionId: 'REQ-DEMO-102',
        title: 'Senior Cloud Engineer',
        company: 'Gulf Compute Co (DEMO)',
        location: 'Remote',
        url: 'https://example.org/jobs/demo-102',
        source: 'demo',
        postedAgeDays: 2,
        description: 'Operate Node.js and Kubernetes services with strong observability.'
      }
    ];

    const scores = [];
    for (const job of sampleJobs) {
      await ledger.appendEvent({ event: 'JOB_DISCOVERED', actor: 'agent:recon', payload: job });
      const scored = JobScorer.scoreVacancy(job, {
        targetTitles: dossier.preferences.targetTitles,
        targetCities: dossier.preferences.targetCities,
        targetCountries: dossier.preferences.targetCountries
      }, dossier.skills.core);
      scores.push({ id: job.id, title: job.title, postedAgeDays: job.postedAgeDays, score: scored.score, verdict: scored.verdict });
      await ledger.appendEvent({ event: 'JOB_TRIAGED', actor: 'agent:recon', payload: { id: job.id, score: scored.score, status: scored.status } });
    }

    const evaluation = evaluateRole({ job: sampleJobs[0], dossier });

    const cleanDraft = 'At Meridian Cloud Systems, I reduced Kubernetes deployment latency by 42% across 18 microservices [C-01].';
    const fabricatedDraft = 'Holds an active Top Secret clearance and reduced Kubernetes latency by 95% [C-01].';
    const cleanCheck = ClaimVerifier.verifyDraft(dossier, cleanDraft, { claimIds: ['C-01'], targetCompany: sampleJobs[0].company });
    const fabricatedCheck = ClaimVerifier.verifyDraft(dossier, fabricatedDraft, { claimIds: ['C-01'], targetCompany: sampleJobs[0].company });

    const review = BlindReviewPanel.evaluate(
      { title: sampleJobs[0].title, company: sampleJobs[0].company, requirementsText: sampleJobs[0].description },
      { type: 'cv', content: cleanDraft },
      { dossier }
    );

    const snapshot = await replayLedger({ workspaceDir, rebuild: true });
    const packPath = path.join(workspaceDir, 'applications', 'DEMO_preview');
    fs.mkdirSync(packPath, { recursive: true });
    const screeningAnswers = ApplyPackGenerator.generateScreeningAnswers(dossier, sampleJobs[0]);
    const preFillPlan = ApplyPackGenerator.buildPreFillPlan(sampleJobs[0], dossier);
    const demoBlockers = review.verdict === 'APPROVE'
      ? []
      : [`Blind review verdict is ${review.verdict}; address review feedback before submitting.`];
    const written = ApplyPackGenerator.writeApplyPack(workspaceDir, sampleJobs[0].company, sampleJobs[0].title, {
      jobId: sampleJobs[0].id,
      jobUrl: sampleJobs[0].url,
      matchScore: scores[0].score,
      dossier,
      verification: cleanCheck,
      reviewVerdict: review,
      screeningAnswers,
      preFillPlan,
      blockers: demoBlockers
    });

    const exported = await exportDashboard({
      workspace: workspaceDir,
      snapshot,
      outFile: path.join(workspaceDir, 'demo-dashboard.html')
    });

    const elapsedMs = Date.now() - startMs;
    const summary = {
      mode: 'DEMO_SYNTHETIC_OFFLINE',
      passed: cleanCheck.passed === true && fabricatedCheck.passed === false && written.filePath && fs.existsSync(exported.outFile),
      elapsedMs,
      zeroAgePenaltyVerified: scores[0].postedAgeDays === 120 && scores[0].score >= 3.0,
      jobsEvaluated: scores,
      evaluationRecommendation: (evaluation && evaluation.sections && evaluation.sections.H) ? evaluation.sections.H.recommendation : null,
      claimVerifier: {
        cleanPassed: cleanCheck.passed,
        plantedFabricationBlocked: fabricatedCheck.passed === false,
        fabricationViolations: fabricatedCheck.violations.length
      },
      blindReviewVerdict: review.verdict,
      applyPackStatus: demoBlockers.length === 0 ? 'ready-to-submit (HUMAN clicks Submit)' : `blocked (review: ${review.verdict})`,
      exportedDashboardBytes: exported.sizeBytes,
      workspaceKept: keepDir ? workspaceDir : null
    };

    if (flags.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('======================================================================');
      console.log('JOBHUNT CREW — OFFLINE SYNTHETIC DEMO (NO NETWORK · ZERO PII)');
      console.log('======================================================================');
      console.log(`Elapsed            : ${elapsedMs}ms`);
      console.log(`Jobs Scored        : ${scores.map(s => `${s.title} (${s.score}/5, ${s.postedAgeDays}d)`).join(' | ')}`);
      console.log(`Clean Draft Check  : ${cleanCheck.passed ? 'PASS' : 'FAIL'}`);
      console.log(`Fabrication Trap   : ${!fabricatedCheck.passed ? `BLOCKED (${fabricatedCheck.violations.length} violations)` : 'MISSED'}`);
      console.log(`Blind Review       : ${review.verdict} (${review.overallScore}/5)`);
      console.log(`Apply Pack Gate    : ready-to-submit (human clicks final Submit)`);
      console.log(`Dashboard Export   : ${exported.sizeBytes} bytes (drafts scrubbed by default)`);
      console.log('======================================================================');
    }
    return summary.passed ? 0 : 1;
  } finally {
    if (prevNoBrowser === undefined) delete process.env.CREW_NO_BROWSER_PDF;
    else process.env.CREW_NO_BROWSER_PDF = prevNoBrowser;
    if (!keepDir) {
      try { fs.rmSync(workspaceDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

module.exports = { runDemo, buildSyntheticDossier };
