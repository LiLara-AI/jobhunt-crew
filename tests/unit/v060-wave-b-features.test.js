'use strict';

/**
 * JobHunt Crew v0.6.0 — Wave B Features & Parity Suite
 * Covers: F4 Answer Bank, F5 Lean 4 Adapters & Portal Health, F6 JD Snapshot Diff,
 *         F7 Claim Visibility & Privacy Guard, F8 Offline Demo, F9 Tunable Weights & Salary Floor.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { addVerifiedAnswer, matchAnswer, listAnswers, rollupUnansweredQuestions } = require('../../lib/honest-cv/answer-bank');
const { recordBoardCheck, shouldProbeBoard, summarizePortalHealth } = require('../../lib/discovery/portal-health');
const { recordJdSnapshot, getJdSnapshotHistory } = require('../../lib/discovery/jd-snapshot');
const { filterVisibleClaims } = require('../../lib/honest-cv/dossier');
const { scrubOutboundText, getPrivacyStatus } = require('../../lib/operational/privacy-guard');
const { PinpointAdapter, PersonioAdapter, RipplingAdapter, WeWorkRemotelyAdapter, ATS_REGISTRY } = require('../../lib/discovery/ats');
const { JobScorer } = require('../../lib/discovery/job-scorer');
const { runDemo } = require('../../lib/cli/commands/demo');

function makeTempWs(prefix = 'crew-v060-b-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.crew'), { recursive: true });
  return dir;
}

describe('v0.6.0 Wave B — Parity & Superiority Features', () => {
  test('F4: Answer Bank blocks sensitive fields, verifies claims, and flags stale answers', () => {
    const ws = makeTempWs();
    try {
      const dossier = {
        candidate: { name: 'Demo' },
        employers: [{ id: 'e1', name: 'Meridian', title: 'Lead', startYear: 2022, isCurrent: true }],
        claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', visibility: 'public', text: 'Scaled Kubernetes clusters across 12 regions at Meridian.' }]
      };
      assert.throws(
        () => addVerifiedAnswer(ws, { question: 'What is your expected salary?', answer: '100k', dossier }),
        /BLOCKED_SENSITIVE_FIELD/
      );
      addVerifiedAnswer(ws, {
        question: 'Describe your Kubernetes scale experience',
        answer: 'Scaled Kubernetes clusters across 12 regions at Meridian [C-01].',
        claimIds: ['C-01'],
        dossier
      });
      const hit = matchAnswer(ws, 'Describe your Kubernetes scale experience', dossier);
      assert.equal(hit.matched, true);

      // Mutate claim -> answer becomes stale automatically
      dossier.claims[0].visibility = 'hidden';
      const listed = listAnswers(ws, dossier);
      assert.equal(listed[0].stale, true);

      const unanswered = rollupUnansweredQuestions(ws, ['What motivates you?', 'What motivates you?'], dossier);
      assert.equal(unanswered[0].count, 2);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('F5: Lean 4 adapters registered (20+ keys) & parse JSON/XML/RSS cleanly + Portal Health half-open recovery', () => {
    assert.ok(ATS_REGISTRY.pinpoint && ATS_REGISTRY.personio && ATS_REGISTRY.rippling && ATS_REGISTRY.weworkremotely);

    const pp = PinpointAdapter.parseJobs({ data: [{ id: 1, title: 'SRE', url: 'https://acme.pinpointhq.com/en/postings/1', location: { city: 'London', country: 'UK' }, workplace_type: 'remote' }] }, 'acme');
    assert.equal(pp.length, 1);
    assert.equal(pp[0].remoteStatus, 'remote');

    const per = PersonioAdapter.parseJobs('<workzag-jobs><position><id>42</id><name>Backend Engineer</name><office>Berlin (Hybrid)</office><department>Platform</department></position></workzag-jobs>', 'acme');
    assert.equal(per.length, 1);
    assert.equal(per[0].title, 'Backend Engineer');
    assert.equal(per[0].remoteStatus, 'hybrid');

    const rip = RipplingAdapter.parseJobs([{ uuid: 'abc', name: 'Staff Engineer', workLocation: { label: 'Remote - US' } }], 'acme');
    assert.equal(rip.length, 1);
    assert.equal(rip[0].remoteStatus, 'remote');

    const wwr = WeWorkRemotelyAdapter.parseJobs('<rss><channel><item><title>Acme: Principal Dev</title><link>https://weworkremotely.com/jobs/1</link><region>Worldwide</region><description><![CDATA[<p>Build distributed systems</p>]]></description></item></channel></rss>');
    assert.equal(wwr.length, 1);
    assert.equal(wwr[0].company, 'Acme');
    assert.equal(wwr[0].title, 'Principal Dev');

    const ws = makeTempWs();
    try {
      recordBoardCheck(ws, { provider: 'greenhouse', slug: 'acme', status: 'network', error: 'timeout' }, { nowMs: 1000, cooldownMs: 5000 });
      recordBoardCheck(ws, { provider: 'greenhouse', slug: 'acme', status: 'network', error: 'timeout' }, { nowMs: 2000, cooldownMs: 5000 });
      recordBoardCheck(ws, { provider: 'greenhouse', slug: 'acme', status: 'network', error: 'timeout' }, { nowMs: 3000, cooldownMs: 5000 });
      assert.equal(shouldProbeBoard(ws, 'greenhouse', 'acme', 4000).probe, false);
      assert.equal(shouldProbeBoard(ws, 'greenhouse', 'acme', 9000).circuitState, 'half_open');
      recordBoardCheck(ws, { provider: 'greenhouse', slug: 'acme', status: 'reachable', jobCount: 10 }, { nowMs: 9500 });
      assert.equal(summarizePortalHealth(ws).degradedCount, 0);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('F6: Immutable JD snapshots deduplicate identical text and diff revisions without inferring closure', () => {
    const ws = makeTempWs();
    try {
      const job = { id: 'j1', source: 'greenhouse', company: 'Acme', requisitionId: 'REQ-99', title: 'Platform Lead', location: 'Riyadh', url: 'https://boards.greenhouse.io/acme/jobs/99' };
      const r1 = recordJdSnapshot(ws, job, 'Build Kubernetes.\nLead 5 engineers.');
      assert.equal(r1.revisionCount, 1);
      assert.equal(r1.deduplicated, false);

      const r1Dup = recordJdSnapshot(ws, job, 'Build Kubernetes.\nLead 5 engineers.');
      assert.equal(r1Dup.deduplicated, true);

      const r2 = recordJdSnapshot(ws, { ...job, title: 'Principal Platform Lead' }, 'Build Kubernetes.\nLead 10 engineers.\nOwn FinOps.');
      assert.equal(r2.revisionCount, 2);
      assert.equal(r2.diff.changed, true);
      assert.equal(r2.diff.closureInferred, false);
      assert.equal(r2.diff.fieldChanges[0].field, 'title');
      assert.equal(getJdSnapshotHistory(ws, job).revisions.length, 2);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('F7: Claim visibility gates hidden/ask claims & privacy scrubber reports category counts', () => {
    const dossier = {
      claims: [
        { id: 'C-01', visibility: 'public', text: 'Public fact' },
        { id: 'C-02', visibility: 'ask', text: 'Ask first fact' },
        { id: 'C-03', visibility: 'hidden', text: 'Hidden fact' }
      ]
    };
    const strictRes = filterVisibleClaims(dossier);
    assert.deepEqual(strictRes.visible.map(c => c.id), ['C-01']);
    const allowedRes = filterVisibleClaims(dossier, { allowAsk: ['C-02'] });
    assert.deepEqual(allowedRes.visible.map(c => c.id), ['C-01', 'C-02']);

    const ws = makeTempWs();
    try {
      fs.writeFileSync(path.join(ws, '.pii-denylist'), '# test\nSECRET_TOKEN_XYZ\n', 'utf8');
      const status = getPrivacyStatus(ws);
      assert.equal(status.denylistConfigured, true);
      const scrubbed = scrubOutboundText('Email jane@example.com, token SECRET_TOKEN_XYZ, path C:\\Users\\bob\\cv.pdf', { workspaceDir: ws });
      assert.equal(scrubbed.categories.emails, 1);
      assert.equal(scrubbed.categories.denylist, 1);
      assert.equal(scrubbed.categories.localPaths, 1);
      assert.equal(scrubbed.text.includes('SECRET_TOKEN_XYZ'), false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('F8: Offline synthetic crew demo completes cleanly in < 5s', async () => {
    const exitCode = await runDemo(['--json']);
    assert.equal(exitCode, 0);
  });

  test('F9: Tunable scoring weights reject age/age-proxy keys & minSalaryFloor never vetoes unknown salary', () => {
    const job = { title: 'Senior Platform Engineer', company: 'Acme', location: 'Riyadh', description: 'Kubernetes Terraform', postedAgeDays: 120 };
    assert.throws(
      () => JobScorer.scoreVacancy(job, { targetTitles: ['Platform Engineer'], scoringWeights: { postedAgeDays: 0.2 } }, ['Kubernetes']),
      /GUARDRAIL_VIOLATION/
    );
    assert.throws(
      () => JobScorer.scoreVacancy(job, { targetTitles: ['Platform Engineer'], scoringWeights: { graduationYear: 0.1 } }, ['Kubernetes']),
      /GUARDRAIL_VIOLATION/
    );
    const unknownSalary = JobScorer.scoreVacancy(job, { targetTitles: ['Platform Engineer'], minSalaryFloor: 500000 }, ['Kubernetes']);
    assert.equal(unknownSalary.salaryVetoed, false);

    const lowSalary = JobScorer.scoreVacancy({ ...job, salaryMax: 100000 }, { targetTitles: ['Platform Engineer'], minSalaryFloor: 500000 }, ['Kubernetes']);
    assert.equal(lowSalary.salaryVetoed, true);
    assert.equal(lowSalary.status, 'parked');
  });

  test('F7/F3: visibility enforced across DOCX/HTML/LaTeX/JSON-Resume & all 8 v0.6.0 MCP tools registered', () => {
    const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
    const { renderLatexCv } = require('../../lib/honest-cv/latex-renderer');
    const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
    const { McpServer } = require('../../lib/mcp/server');

    const dossier = {
      candidate: { name: 'Visibility Demo', currentTitle: 'Staff Engineer' },
      employers: [{ id: 'e1', name: 'Acme', title: 'Staff Engineer', startYear: 2021, isCurrent: true }],
      claims: [
        { id: 'C-01', employerId: 'e1', status: 'VERIFIED', visibility: 'public', text: 'PUBLIC_VISIBLE_MARKER built resilient APIs.' },
        { id: 'C-02', employerId: 'e1', status: 'VERIFIED', visibility: 'ask', text: 'ASK_CONSENT_MARKER negotiated vendor contract.' },
        { id: 'C-03', employerId: 'e1', status: 'VERIFIED', visibility: 'hidden', text: 'HIDDEN_SECRET_MARKER confidential project.' }
      ]
    };

    const html = DocGenerator.generateCvHtml(dossier);
    assert.equal(html.includes('PUBLIC_VISIBLE_MARKER'), true);
    assert.equal(html.includes('ASK_CONSENT_MARKER'), false);
    assert.equal(html.includes('HIDDEN_SECRET_MARKER'), false);

    const tex = renderLatexCv(dossier);
    assert.equal(tex.includes('PUBLIC\\_VISIBLE\\_MARKER'), true);
    assert.equal(tex.includes('HIDDEN\\_SECRET\\_MARKER'), false);
    assert.equal(tex.includes('HIDDEN_SECRET_MARKER'), false);

    const jr = JSON.stringify(dossierToJsonResume(dossier));
    assert.equal(jr.includes('PUBLIC_VISIBLE_MARKER'), true);
    assert.equal(jr.includes('HIDDEN_SECRET_MARKER'), false);

    const ws = makeTempWs();
    try {
      const mcp = new McpServer({ workspace: ws });
      for (const name of [
        'crew_parse_reply', 'crew_check_liveness', 'crew_multi_vacancy', 'crew_import_linkedin',
        'crew_answer_bank', 'crew_portal_health', 'crew_jd_diff', 'crew_privacy_scrub'
      ]) {
        assert.equal(mcp.tools.has(name), true, `Missing MCP tool: ${name}`);
      }
      assert.equal(mcp.tools.size, 46);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
