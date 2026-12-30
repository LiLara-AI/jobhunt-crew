'use strict';

/**
 * v0.7.0 Wave A Regression Suite (B1–B11)
 * Verifies every Round 1/2 P0/P1/P2 finding fixed in v0.7.0.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { EventLedger } = require('../../lib/ledger/ledger');
const { reduceEvents } = require('../../lib/ledger/reducer');
const { computeDraftHash, evaluateApplicationReadiness } = require('../../lib/guardrails/readiness');
const { evaluateAutomationPolicy, VALID_OUTCOME_STAGES } = require('../../lib/guardrails/engine');
const { ClaimVerifier, verifyDraftAgainstDossier, VIOLATION_CODES } = require('../../lib/honest-cv/verify-claims');
const { CareerDossier } = require('../../lib/honest-cv/dossier');
const { DualPersonaEvaluator } = require('../../lib/honest-cv/review-panel');
const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
const { StarRStoryBank } = require('../../lib/crew/interview-story-bank');
const { InboxSignalParser } = require('../../lib/crew/cadence');
const { JobScorer, evaluateSalaryAlignment } = require('../../lib/discovery/job-scorer');
const { evaluateRole } = require('../../lib/discovery/role-evaluator');
const { scanClosingSoonAlerts } = require('../../lib/operational/alerts');
const { loadDenylistEntries, scrubOutboundText } = require('../../lib/operational/privacy-guard');
const { analyzeSalaryGap } = require('../../lib/operational/career-intelligence');
const { CompanionBridge } = require('../../lib/companion/bridge');
const { CommandCenterServer } = require('../../lib/command-center/server');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { ATS_DETECTORS, detectAtsProvider } = require('../../lib/discovery/portal-discovery');
const { runLedger } = require('../../lib/cli/commands/ledger');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-v070-a-'));
}

function httpReq(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test('B1: shared readiness gate fails closed on missing/mismatched draftHash & blocks CLI alias/forgery', async () => {
  const cv = 'Built Redis cache reducing latency by 40% at Acme. [C-01]';
  const h1 = computeDraftHash(cv, '');
  const h2 = computeDraftHash(cv, 'Cover letter v2');
  assert.notEqual(h1, h2);
  assert.notEqual(computeDraftHash('ab', ''), computeDraftHash('a', 'b'));

  // Missing verification/review hash fails closed even if status === 'ready'
  const unhashedSnap = {
    jobs: { j1: { id: 'j1', status: 'ready' } },
    applications: {
      j1: {
        jobId: 'j1', status: 'ready',
        draft: { cvText: cv, clText: '', draftHash: h1 },
        verification: { passed: true, violationsCount: 0, violations: [], draftHash: null },
        review: { verdict: 'APPROVE', draftHash: h1 }
      }
    }
  };
  assert.equal(evaluateApplicationReadiness(unhashedSnap, 'j1').ok, false);
  assert.ok(ApplyPackGenerator.submissionBlockers(ApplyPackGenerator.checksFromApplication(unhashedSnap.applications.j1, unhashedSnap.jobs.j1)).length > 0);

  // Stale cover-letter-only edit invalidates readiness
  const staleSnap = {
    jobs: { j1: { id: 'j1', status: 'ready' } },
    applications: {
      j1: {
        jobId: 'j1', status: 'ready',
        draft: { cvText: cv, clText: 'Cover letter v2', draftHash: h2 },
        verification: { passed: true, violationsCount: 0, violations: [], draftHash: h1 },
        review: { verdict: 'APPROVE', draftHash: h1 }
      }
    }
  };
  assert.equal(evaluateApplicationReadiness(staleSnap, 'j1').ok, false);

  // CLI ledger append canonicalizes lowercase alias & blocks forged privileged events
  const ws = tmpDir();
  try {
    const code1 = await runLedger('append', ['--workspace', ws, '--event', 'application_submitted', '--actor', 'human:test', '--payload', JSON.stringify({ jobId: 'j1', token: 'tok' })]);
    assert.equal(code1, 1);
    const code2 = await runLedger('append', ['--workspace', ws, '--event', 'CLAIMS_VERIFIED', '--actor', 'agent:x', '--payload', JSON.stringify({ jobId: 'j1', passed: true })]);
    assert.equal(code2, 1);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('B2: companion bridge queues claim_confirmation, blocks human:* spoof, preserves CL-only revisions & JOB_EXCLUDED dedup', async () => {
  const ws = tmpDir();
  try {
    fs.mkdirSync(path.join(ws, 'inbox', 'proposals'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify({
      candidate: { name: 'Tester' },
      claims: [{ id: 'C-01', text: 'Draft fact', status: 'CONFIRM', pendingConfirmation: true }]
    }));
    const bridge = new CompanionBridge({ workspaceDir: ws });
    fs.writeFileSync(path.join(ws, 'inbox', 'proposals', 'p1.json'), JSON.stringify({
      type: 'claim_confirmation', claimId: 'C-01', actor: 'human:candidate', evidence: 'Fake'
    }));
    const r1 = await bridge.ingestAll();
    assert.equal(r1.processed[0].action, 'HOLD_FOR_HUMAN_CONFIRMATION');
    const dos = JSON.parse(fs.readFileSync(path.join(ws, 'dossier.json'), 'utf8'));
    assert.equal(dos.claims[0].status, 'CONFIRM');

    // Duplicate JOB_EXCLUDED is suppressed
    fs.writeFileSync(path.join(ws, 'inbox', 'proposals', 'ex1.json'), JSON.stringify({ type: 'triage_decision', jobId: 'j1', decision: 'exclude', notes: 'skip' }));
    fs.writeFileSync(path.join(ws, 'inbox', 'proposals', 'ex2.json'), JSON.stringify({ type: 'triage_decision', jobId: 'j1', decision: 'exclude', notes: 'skip' }));
    const r2 = await bridge.ingestAll();
    const excEvents = bridge.ledger.readEvents().filter(e => e.event === 'JOB_EXCLUDED');
    assert.equal(excEvents.length, 1);
    assert.ok(r2);

    // Cover-letter-only revision is NOT deduplicated away
    fs.writeFileSync(path.join(ws, 'inbox', 'proposals', 'd1.json'), JSON.stringify({ type: 'draft_proposal', jobId: 'j1', cvText: 'Same CV', clText: 'CL A' }));
    await bridge.ingestAll();
    fs.writeFileSync(path.join(ws, 'inbox', 'proposals', 'd2.json'), JSON.stringify({ type: 'draft_proposal', jobId: 'j1', cvText: 'Same CV', clText: 'CL B' }));
    await bridge.ingestAll();
    const draftEvents = bridge.ledger.readEvents().filter(e => e.event === 'DRAFT_GENERATED');
    assert.equal(draftEvents.length, 2);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('B3: ClaimVerifier seals unknown tags, ungrounded citations, pending corpus, React word order, suffix nums, comma titles & Temporal', () => {
  const dossier = {
    candidate: { name: 'Amina', currentTitle: 'Engineer', currentTitleStatus: 'CONFIRM' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', text: 'Reduced API latency by 40% at Acme using Redis.', metrics: ['40%'], tools: ['Redis'], status: 'VERIFIED' }],
    languages: [
      { language: 'German', fluency: 'Basic', status: 'VERIFIED' },
      { language: 'French', fluency: 'Fluent', status: 'CONFIRM' }
    ],
    clearances: [{ name: 'Top Secret clearance', status: 'CONFIRM' }],
    awards: [{ title: 'Best Engineer Award', status: 'CONFIRM' }],
    certifications: [{ name: 'AWS Certified', status: 'CONFIRM' }]
  };

  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Reduced API latency by 40% [C-99].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Won the national innovation award [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Built frontend using Redis and React at Acme.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Fluent in German.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Fluent in French.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Active Top Secret clearance.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Senior Director of Engineering, Acme (2020-2023)').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Served 50k users at Acme.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Managed MySQL and Oracle databases.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(dossier, 'Reduced latency by 40% with temporal analysis at Acme. [C-01]').passed, true);

  // Object-form draft routes through doc-level checks
  assert.equal(verifyDraftAgainstDossier(dossier, { draftText: 'Fluent in German.', claimIds: ['C-01'] }).passed, false);
  assert.ok(VIOLATION_CODES.UNVERIFIED_TAG && VIOLATION_CODES.UNGROUNDED_CITATION && VIOLATION_CODES.UNVERIFIED_AWARD);

  // exportForBlindReview omits unconfirmed title & certs
  const exported = CareerDossier.fromJson(dossier).exportForBlindReview();
  assert.equal(exported.candidate.currentTitle, '');
  assert.equal(exported.certifications.length, 0);
});

test('B4: StarRStoryBank rejects substring metric (80ms vs 180ms) and empty dossier unknown claimId', () => {
  const emptyBank = new StarRStoryBank({ claims: [] });
  assert.throws(() => emptyBank.validateStory({
    claimId: 'DOES_NOT_EXIST', situation: 's', task: 't', action: 'a', result: 'r', reflection: 'ref'
  }), /has no claims/);

  const bank = new StarRStoryBank({
    claims: [{ id: 'C-01', text: 'Reduced p99 latency to 180ms.', metrics: ['180ms'], status: 'VERIFIED' }]
  });
  assert.throws(() => bank.validateStory({
    claimId: 'C-01', situation: 'Slow API', task: 'Fix p99', action: 'Cached', result: 'Hit 80ms', reflection: 'Measure early', metrics: ['80ms']
  }), /UNBOUND_STORY_METRIC_ERROR/);
});

test('B5: reducer preserves deadlines, protects submitted on JOB_CLOSED, removes dateless urgent boost & retires age:hide', () => {
  const soonIso = new Date(Date.now() + 2 * 3600000).toISOString();
  const state = reduceEvents([
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Eng', company: 'Acme', url: 'https://example.com/j1', deadlineAt: soonIso } },
    { id: 2, event: 'JOB_DISCOVERED', payload: { id: 'j2', title: 'Eng2', company: 'Acme', url: 'https://example.com/j2', deadlineAt: soonIso } },
    { id: 3, event: 'APPLICATION_SUBMITTED', actor: 'human:me', payload: { jobId: 'j2', token: 't' } },
    { id: 4, event: 'JOB_CLOSED', payload: { jobId: 'j2', reason: 'removed', evidence: { type: 'http_404', proof: '404' } } }
  ]);
  assert.equal(state.jobs.j1.deadlineAt, soonIso);
  assert.equal(state.jobs.j2.status, 'submitted');
  assert.ok(state.jobs.j2.postingClosedAt);
  const alerts = scanClosingSoonAlerts(state, 48);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].id, 'j1');

  // Dateless urgent flag produces 0 boost; posting age 0 vs 420 produces identical score
  const s0 = JobScorer.scoreVacancy({ title: 'Engineer', company: 'Acme', postedAgeDays: 0 });
  const s420 = JobScorer.scoreVacancy({ title: 'Engineer', company: 'Acme', postedAgeDays: 420 });
  const sUrg = JobScorer.scoreVacancy({ title: 'Engineer', company: 'Acme', urgent: true });
  assert.equal(s0.score, s420.score);
  assert.equal(sUrg.score, s0.score);
  assert.equal(sUrg.closingSoon, false);

  // Legacy age:hide never hides
  const pol = evaluateAutomationPolicy({ id: 'j1', postedAgeDays: 300 }, { age: 'hide', maxPostingAgeDays: 30 });
  assert.equal(pol.hidden, false);
});

test('B6: privacy-guard parses POSIX paths literally, rejects invalid regexes & preserves epoch timestamps', () => {
  const ws = tmpDir();
  try {
    fs.writeFileSync(path.join(ws, '.pii-denylist'), '/Users/alice\n/home/bob/cv.pdf\n', 'utf8');
    const dl = loadDenylistEntries(ws);
    assert.equal(dl.errors.length, 0);
    const res = scrubOutboundText('Path /Users/alice and epoch 1735600000 vs iqama 2123456789', { workspaceDir: ws });
    assert.ok(!res.text.includes('alice'));
    assert.ok(res.text.includes('1735600000'));
    assert.ok(!res.text.includes('2123456789'));

    fs.writeFileSync(path.join(ws, '.pii-denylist'), 'regex:/[invalid/\n', 'utf8');
    assert.throws(() => scrubOutboundText('hello', { workspaceDir: ws }), /PRIVACY_DENYLIST_ERROR/);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }
});

test('B7/B8/B9/B10/B11: workAuth, Arabic BlindReviewPanel, allowAsk exports, undefined ledger hash, reply boundaries & detectors', async () => {
  // B7
  const evalRes = evaluateRole({
    job: { title: 'HR Director', company: 'STC', location: 'Riyadh', description: 'Saudi nationals only. Must lead HR transformation.' },
    dossier: { candidate: { workAuthorization: 'Saudi national' }, claims: [{ id: 'C-01', text: 'Led HR transformation.', status: 'VERIFIED' }] }
  });
  assert.notEqual(evalRes.sections.G.workAuth.blocker, true);

  // B8
  const arRev = DualPersonaEvaluator.evaluate({
    jobDescription: { title: 'مهندس برمجيات', requirementsText: 'خبرة في بناء الأنظمة الموزعة وتحسين الأداء وقيادة الفرق' },
    draft: { content: 'الخبرات\nطوّر وقاد فريق بناء الأنظمة الموزعة وحسّن الأداء لمدة 5 سنوات\nالتعليم\nبكالوريوس علوم الحاسب\nالمهارات\nالأنظمة الموزعة' }
  });
  assert.ok(arRev.recruiter.criteriaScores.ats_keyword_density > 1);
  const askDossier = {
    candidate: { name: 'Ask User' },
    claims: [{ id: 'C-01', text: 'Secret ask achievement 99%', status: 'VERIFIED', visibility: 'ask' }]
  };
  assert.ok(!DocGenerator.generateCvHtml(askDossier, { allowAsk: [] }).includes('Secret ask achievement'));
  assert.ok(DocGenerator.generateCvHtml(askDossier, { allowAsk: ['C-01'] }).includes('Secret ask achievement'));
  assert.ok(DocGenerator.generatePlainTextAts(askDossier, { allowAsk: ['C-01'] }).includes('Secret ask achievement'));

  // B9
  const ws = tmpDir();
  try {
    const ledger = new EventLedger({ workspaceDir: ws });
    await ledger.appendEvent({ event: 'JOB_DISCOVERED', actor: 'agent:recon', payload: { id: 'j1', title: 'T', company: 'C', extra: undefined, nested: { a: undefined, b: 1 } } });
    assert.equal(ledger.verifyChainIntegrity().valid, true);
  } finally { fs.rmSync(ws, { recursive: true, force: true }); }

  // B10
  assert.ok(VALID_OUTCOME_STAGES.has('acknowledged'));
  const corr1 = InboxSignalParser.correlateWithApplications({ rawSnippet: 'We are disappointed to inform you.' }, [{ id: 'sap1', company: 'SAP' }]);
  assert.equal(corr1.matchedJob, null);
  const corr2 = InboxSignalParser.correlateWithApplications({ rawSnippet: 'Update from Metadata Inc.' }, [{ id: 'm1', company: 'Meta' }]);
  assert.equal(corr2.matchedJob, null);

  // B11: salaryFloor.minimumBase + ATS_DETECTORS
  const sal = evaluateSalaryAlignment({ compensation: { min: 15000, max: 20000, currency: 'USD' } }, { salaryFloor: { minimumBase: 18000, currency: 'USD' } });
  assert.equal(sal.targetMin, 18000);
  const gap = analyzeSalaryGap({ preferences: { salaryFloor: { minimumBase: 18000, currency: 'USD' } } }, { jobs: {} }, []);
  assert.equal(gap.floor, 18000);
  assert.ok(ATS_DETECTORS.length >= 23);
  assert.equal(detectAtsProvider('https://acme.pinpointhq.com/').provider, 'pinpoint');
  assert.equal(detectAtsProvider('https://app.dover.com/apply/acme').provider, 'dover');

  // B11: Command Center rejects empty Host header
  const ws2 = tmpDir();
  const srv = new CommandCenterServer({ workspaceDir: ws2, port: 0, token: 'test-token-1234567890' });
  await srv.start();
  try {
    const port = srv.server.address().port;
    const rawResp = await new Promise((resolve, reject) => {
      const s = require('net').createConnection({ host: '127.0.0.1', port }, () => {
        s.write('GET /api/health HTTP/1.1\r\nConnection: close\r\n\r\n');
      });
      let out = '';
      s.on('data', d => { out += d.toString(); });
      s.on('end', () => resolve(out));
      s.on('error', reject);
    });
    assert.ok(rawResp.startsWith('HTTP/1.1 400'));
  } finally {
    await srv.stop();
    fs.rmSync(ws2, { recursive: true, force: true });
  }
});

test('R3 Seal: forged draftHash, CV-only verify w/ CL, crew-ops draft binding, empty-dossier [C-99], trailing tag, 40 vs 40%, -20% vs 20%, /api/digest & AR BlindReview', async () => {
  const { McpServer } = require('../../lib/mcp/server');
  const { runBlindReview } = require('../../lib/cli/commands/crew-ops');
  const { computeDraftHash: cdh } = require('../../lib/guardrails/readiness');

  // 1. Forged draftHash on DRAFT_GENERATED is ignored — always hashes actual content
  const fakeCv = 'JavaScript plus fabricated NASA CEO 99999% claim';
  const cleanCv = 'Reduced API latency by 40% at Acme using Redis. [C-01]';
  const st1 = reduceEvents([
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Eng', company: 'Acme', url: 'https://example.com/j1' } },
    { id: 2, event: 'DRAFT_GENERATED', payload: { jobId: 'j1', cvText: fakeCv, clText: '', draftHash: cdh(cleanCv, '') } },
    { id: 3, event: 'CLAIMS_VERIFIED', payload: { jobId: 'j1', passed: true, violationsCount: 0, violations: [], draftHash: cdh(cleanCv, '') } },
    { id: 4, event: 'BLIND_REVIEW_RECORDED', payload: { jobId: 'j1', verdict: 'APPROVE', score: 4.5, draftHash: cdh(cleanCv, '') } }
  ]);
  assert.equal(evaluateApplicationReadiness(st1, 'j1').ok, false);

  // 2. CV-only crew_verify_draft NEVER stamps combined CV+CL hash when clText is non-empty
  const ws = tmpDir();
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify({
      candidate: { name: 'خالد المنصور' },
      employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', isCurrent: true }],
      claims: [{ id: 'C-01', employerId: 'e1', text: 'Reduced API latency by 40% at Acme using Redis.', metrics: ['40%'], tools: ['Redis'], status: 'VERIFIED' }]
    }), 'utf8');
    const mcp = new McpServer({ workspace: ws });
    await mcp.callTool('crew_record_event', { type: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Eng', company: 'Acme', url: 'https://example.com/j1' } });
    await mcp.callTool('crew_record_event', { type: 'DRAFT_GENERATED', payload: { jobId: 'j1', cvText: cleanCv, clText: 'PhD from Stanford and 99% savings.' } });
    const cvRes = await mcp.callTool('crew_verify_draft', { job_id: 'j1', draft_path: cleanCv });
    await mcp.callTool('crew_review_record', { job_id: 'j1', verdict: 'APPROVE', overall_score: 4.5 });
    assert.notEqual(cvRes.draftHash, cdh(cleanCv, 'PhD from Stanford and 99% savings.'));
    assert.equal(evaluateApplicationReadiness(mcp.readSnapshot(), 'j1').ok, false);

    // 3. crew blind-review --record with different draft B does NOT bind to registered draft A
    const brFile = path.join(ws, 'other-draft.txt');
    fs.writeFileSync(brFile, 'Experience\nLed and built distributed systems delivering 40% latency reduction.\nEducation\nBSc\nSkills\nRedis', 'utf8');
    await runBlindReview(['--workspace', ws, '--jd', 'Distributed systems Redis latency', '--draft', brFile, '--job-id', 'j1', '--record']);
    const snapAfter = mcp.readSnapshot();
    assert.notEqual(snapAfter.applications.j1.review.draftHash, cdh(cleanCv, 'PhD from Stanford and 99% savings.'));

    // 3b. crew blind-review --record with EXACT matching CV + divider + CL DOES bind via guardrails/index.js export
    const exactFile = path.join(ws, 'exact-draft.txt');
    fs.writeFileSync(exactFile, `${cleanCv}\n\n---\n\nPhD from Stanford and 99% savings.`, 'utf8');
    await runBlindReview(['--workspace', ws, '--jd', 'Distributed systems Redis latency', '--draft', exactFile, '--job-id', 'j1', '--record']);
    assert.equal(mcp.readSnapshot().applications.j1.review.draftHash, cdh(cleanCv, 'PhD from Stanford and 99% savings.'));

    // 4. GET /api/digest returns 200 (never HTTP 500)
    const tok = 'digest-test-token-123456';
    const srv = new CommandCenterServer({ workspaceDir: ws, port: 0, token: tok });
    await srv.start();
    try {
      const digResp = await httpReq(`${srv.getBaseUrl()}/api/digest`, { headers: { 'X-Session-Token': tok } });
      assert.equal(digResp.statusCode, 200);
      assert.ok(JSON.parse(digResp.body).markdown.includes('Weekly JobHunt Crew Digest'));
    } finally {
      await srv.stop();
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // 5. apply-pack submissionBlockers never returns [] without a draft
  assert.ok(ApplyPackGenerator.submissionBlockers({
    verification: { passed: true, violationsCount: 0 },
    reviewVerdict: { verdict: 'APPROVE' },
    ready: false
  }).length > 0);

  // 6. Empty dossier rejects unknown [C-99], trailing tag-only sentence grounded
  assert.equal(ClaimVerifier.verifyDraft({ candidate: {}, claims: [] }, 'Led platform modernization. [C-99]').passed, false);
  const c01Dos = { claims: [{ id: 'C-01', text: 'Reduced Redis latency by 40%.', metrics: ['40%'], tools: ['Redis'], status: 'VERIFIED' }] };
  assert.equal(ClaimVerifier.verifyDraft(c01Dos, 'Built testing pipeline. [C-01]').passed, false);

  // 7. Story metric rejects 40 vs 40% AND -20% vs 20%
  const pctBank = new StarRStoryBank({ claims: [{ id: 'C-01', text: 'Improved yield by 20% and 40 units.', metrics: ['20%', '40'], status: 'VERIFIED' }] });
  assert.throws(() => pctBank.validateStory({ claimId: 'C-01', situation: 's', task: 't', action: 'a', result: 'r', reflection: 'ref', metrics: ['40%'] }), /UNBOUND_STORY_METRIC_ERROR/);
  assert.throws(() => pctBank.validateStory({ claimId: 'C-01', situation: 's', task: 't', action: 'a', result: 'r', reflection: 'ref', metrics: ['-20%'] }), /UNBOUND_STORY_METRIC_ERROR/);

  // 8. Arabic CandidateScrubber scrubs Arabic name properly (no ASCII \b miss)
  const { CandidateScrubber } = require('../../lib/honest-cv/review-panel');
  const scrubbedAr = CandidateScrubber.scrubAll('اسمي خالد المنصور وقمت بتطوير الأنظمة.', { candidate: { name: 'خالد المنصور' } });
  assert.ok(!scrubbedAr.includes('خالد'));

  // 9. privacy-guard does NOT eat trailing prose after a Windows path, and handles dotted dirs like v1.2
  const pRes = scrubOutboundText('My CV is at C:\\Users\\alice\\cv.pdf and I live in Riyadh.');
  assert.ok(pRes.text.includes('Riyadh'));
  assert.ok(!pRes.text.includes('alice'));
  const pRes2 = scrubOutboundText('Path: C:\\Users\\Test\\Job Hunt\\v1.2\\My CV.pdf and Riyadh.');
  assert.ok(pRes2.text.includes('Riyadh'));
  assert.ok(!pRes2.text.includes('My CV.pdf'));
  assert.ok(!pRes2.text.includes('v1.2'));
  const pRes3 = scrubOutboundText('File: C:\\Users\\Test\\Job Hunt\\v1.2\\CV.v2 Jane Doe.pdf and Riyadh.');
  assert.ok(pRes3.text.includes('Riyadh'));
  assert.ok(!pRes3.text.includes('Jane Doe.pdf'));
  assert.ok(!pRes3.text.includes('CV.v2'));
  const pRes4 = scrubOutboundText('File: C:\\Users\\Test\\Job Hunt\\v1.2\\CV.v2 Jane Doe.PDF and Riyadh.');
  assert.ok(pRes4.text.includes('Riyadh'));
  assert.ok(!pRes4.text.includes('Jane Doe.PDF'));

  // 10. Content-less DRAFT_GENERATED with forged draftHash fails closed (readiness ok:false, blockers non-empty)
  const forgedHash = cdh(cleanCv, '');
  const stEmpty = reduceEvents([
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j2', title: 'Eng', company: 'Acme', url: 'https://example.com/j2' } },
    { id: 2, event: 'DRAFT_GENERATED', payload: { jobId: 'j2', draftHash: forgedHash } },
    { id: 3, event: 'CLAIMS_VERIFIED', payload: { jobId: 'j2', passed: true, violationsCount: 0, violations: [], draftHash: forgedHash } },
    { id: 4, event: 'BLIND_REVIEW_RECORDED', payload: { jobId: 'j2', verdict: 'APPROVE', score: 4.5, draftHash: forgedHash } }
  ]);
  assert.equal(evaluateApplicationReadiness(stEmpty, 'j2').ok, false);
  const emptyChecks = ApplyPackGenerator.checksFromApplication(stEmpty.applications.j2, stEmpty.jobs.j2);
  assert.equal(emptyChecks.ready, false);
  assert.ok(ApplyPackGenerator.submissionBlockers(emptyChecks).length > 0);

  // 11. matchesRegisteredDraft rejects substring collisions & padded extra text
  const { matchesRegisteredDraft } = require('../../lib/guardrails');
  const colCv = 'Built customer data pipelines and Managed hospital pharmacy inventories. [C-01]';
  const colCl = 'Managed hospital pharmacy inventories. [C-01]';
  assert.equal(matchesRegisteredDraft(colCv, colCv, colCl), false);
  assert.equal(matchesRegisteredDraft(`${colCv}\n\n${colCl}\n\nSenior lead managed Kubernetes platform 20%.`, colCv, colCl), false);
  assert.equal(matchesRegisteredDraft(`${colCv}\n\n---\n\n${colCl}`, colCv, colCl), true);

  // 12. Next-line AND multi-line standalone tag-only lines (incl. markdown-wrapped) are grounded against preceding sentence
  assert.equal(ClaimVerifier.verifyDraft(c01Dos, 'Built testing pipeline.\n[C-01]').passed, false);
  const multiDos = { claims: [
    { id: 'C-01', text: 'Reduced Redis latency by 40%.', metrics: ['40%'], tools: ['Redis'], status: 'VERIFIED' },
    { id: 'C-02', text: 'Built automated testing pipeline.', metrics: [], tools: [], status: 'VERIFIED' }
  ] };
  assert.equal(ClaimVerifier.verifyDraft(multiDos, 'Built testing pipeline.\n[C-02]\n[C-01]').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(multiDos, 'Built testing pipeline. [C-02]\n[C-01]').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(multiDos, 'Built testing pipeline. [C-02]. [C-01]').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(c01Dos, 'Built testing pipeline.\n- [C-01]').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(c01Dos, 'Built testing pipeline.\n`[C-01]`').passed, false);

  // 13. Story metric rejects word-unit scale/duration swaps & arbitrary uncatalogued nouns, accepts Arabic ٪ & comma eq
  const wordBank = new StarRStoryBank({ claims: [
    { id: 'C-01', text: 'Saved 5 million and $5 million in 3 weeks with 40 units and 40% cost.', metrics: ['5 million', '$5 million', '3 weeks', '40', '40% cost'], status: 'VERIFIED' }
  ] });
  assert.doesNotThrow(() => wordBank.validateStory({ claimId: 'C-01', situation: 's', task: 't', action: 'a', result: 'r', reflection: 'ref', metrics: ['40٪ cost'] }));
  assert.doesNotThrow(() => wordBank.validateStory({ claimId: 'C-01', situation: 's', task: 't', action: 'a', result: 'r', reflection: 'ref', metrics: ['5,000,000'] }));
  for (const bad of ['5 billion', '$5 billion', '3 years', '40 million', '40 bananas', '40% revenue']) {
    assert.throws(
      () => wordBank.validateStory({ claimId: 'C-01', situation: 's', task: 't', action: 'a', result: 'r', reflection: 'ref', metrics: [bad] }),
      /UNBOUND_STORY_METRIC_ERROR/,
      `Expected "${bad}" to be rejected`
    );
  }
});
