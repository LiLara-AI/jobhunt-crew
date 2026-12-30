'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CareerDossier, filterVisibleClaims } = require('../../lib/honest-cv/dossier');
const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { OutreachGenerator } = require('../../lib/crew/outreach');
const { MultiVacancyStrategist } = require('../../lib/honest-cv/multi-vacancy');
const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
const { exportDashboard, publicDossierView, computeDashboardExtras } = require('../../lib/command-center/exporter');
const { reduceEvents } = require('../../lib/ledger/reducer');
const { EventLedger } = require('../../lib/ledger/ledger');
const { evaluateAutomationPolicy } = require('../../lib/guardrails/engine');
const { McpServer } = require('../../lib/mcp/server');
const { createBackup, restoreBackup } = require('../../lib/operational/backup');
const { isSensitiveQuestion, addVerifiedAnswer, loadAnswerBank, evaluateEntryStaleness } = require('../../lib/honest-cv/answer-bank');
const { scrubOutboundText } = require('../../lib/operational/privacy-guard');
const { isSafePublicIp } = require('../../lib/discovery/portal-discovery');
const { PinpointAdapter } = require('../../lib/discovery/ats/pinpoint');
const { PersonioAdapter } = require('../../lib/discovery/ats/personio');
const { RipplingAdapter } = require('../../lib/discovery/ats/rippling');
const { getDefaultSweepTargets } = require('../../lib/cli/commands/discover');
const { classifyFailureStatus } = require('../../lib/discovery/portal-health');
const { JobScorer } = require('../../lib/discovery/job-scorer');
const { runDemo } = require('../../lib/cli/commands/demo');

function makeTempDir(prefix = 'crew-r3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeVisibilityDossier() {
  return {
    schemaVersion: '1.0.0',
    candidate: { name: 'Ada Test', currentTitle: 'Staff Engineer', location: 'Riyadh', summary: 'Systems builder.' },
    employers: [
      { id: 'emp_1', name: 'Acme Corp', title: 'Staff Engineer', status: 'VERIFIED' },
      { id: 'emp_2', name: 'Secret Unconfirmed', title: 'Advisor', status: 'CONFIRM' }
    ],
    claims: [
      { id: 'C-01', employerId: 'emp_1', text: 'Reduced latency by 35% on payments API.', metrics: ['35%'], status: 'VERIFIED', visibility: 'public' },
      { id: 'C-02', employerId: 'emp_1', text: 'Led confidential M&A diligence worth $90M.', metrics: ['$90M'], status: 'VERIFIED', visibility: 'hidden' },
      { id: 'C-03', employerId: 'emp_1', text: 'Presented architecture roadmap to board of 12 directors.', metrics: ['12'], status: 'VERIFIED', visibility: 'ask' },
      { id: 'C-04', employerId: 'emp_1', text: 'Unconfirmed claim text should never export.', status: 'CONFIRM', visibility: 'public' }
    ],
    degrees: [{ degree: 'BSc', institution: 'KSU', year: 2016, status: 'VERIFIED' }],
    certifications: [],
    skills: { languages: ['Node.js'] }
  };
}

test('R3: CareerDossier preserves visibility and exportForBlindReview filters hidden/ask/CONFIRM', () => {
  const raw = makeVisibilityDossier();
  const d = new CareerDossier(raw);
  assert.equal(d.claims.find(c => c.id === 'C-01').visibility, 'public');
  assert.equal(d.claims.find(c => c.id === 'C-02').visibility, 'hidden');
  assert.equal(d.claims.find(c => c.id === 'C-03').visibility, 'ask');
  const blind = d.exportForBlindReview();
  assert.equal(blind.claims.length, 1);
  assert.ok(blind.claims[0].text.includes('35%'));
  // Unknown visibility fails closed
  const vis = filterVisibleClaims({ claims: [{ id: 'C-X', text: 'mystery', visibility: 'private' }] });
  assert.equal(vis.visible.length, 0);
  assert.equal(vis.blocked[0].reason, 'visibility_unknown_blocked');
});

test('R3: ClaimVerifier and outbound generators block hidden/ask/CONFIRM claims', () => {
  const dossier = makeVisibilityDossier();
  const badDraft = 'Led confidential M&A diligence worth $90M [C-02].';
  const vRes = ClaimVerifier.verifyDraft(dossier, badDraft, { claimIds: ['C-02'] });
  assert.equal(vRes.passed, false);

  const onlyHidden = { ...dossier, claims: [dossier.claims[1]] };
  const answers = ApplyPackGenerator.generateScreeningAnswers(onlyHidden, { title: 'SRE', company: 'Beta' });
  assert.ok(!JSON.stringify(answers).includes('$90M'));

  const outreach = OutreachGenerator.generateOutreach({ dossier: onlyHidden, jobRecord: { title: 'SRE', company: 'Beta' } });
  assert.ok(!String(outreach.text || '').includes('$90M'));

  const mv = MultiVacancyStrategist.evaluateCompanyVacancies('Beta', [{ id: 'j1', title: 'Staff Engineer', description: 'Node.js' }], { dossier });
  assert.ok(mv.convergentCv.coreClaimIds.includes('C-01'));
  assert.ok(!mv.convergentCv.coreClaimIds.includes('C-02'));
  assert.ok(!mv.convergentCv.coreClaimIds.includes('C-03'));

  const jr = dossierToJsonResume(dossier);
  const allHighlights = jr.work.flatMap(w => w.highlights).join(' ');
  assert.ok(allHighlights.includes('35%'));
  assert.ok(!allHighlights.includes('$90M'));
  assert.ok(!allHighlights.includes('Unconfirmed claim'));
});

test('R3: Exporter scrubs revisions[], outreach, CONFIRM claims (even includeDrafts), honors /regex/ denylist, dedups funnel', async () => {
  const ws = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.pii-denylist'), '/SECRET-TOKEN-\\d+/\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(makeVisibilityDossier()), 'utf8');
    const snapshot = {
      version: 1,
      lastEventId: 5,
      jobs: { j1: { id: 'j1', title: 'Engineer', company: 'Acme SECRET-TOKEN-99', status: 'submitted' } },
      applications: {
        j1: {
          jobId: 'j1',
          status: 'submitted',
          confirmedByHuman: true,
          draft: { cvText: 'PRIVATE-CV-BODY', clText: 'PRIVATE-CL-BODY' },
          revisions: [{ cvText: 'REVISION-CV-SECRET', clText: 'REVISION-CL-SECRET' }]
        }
      },
      outreach: { j1: { jobId: 'j1', persona: 'RECRUITER', text: 'OUTREACH-SECRET-BODY', approved: false } },
      decisions: []
    };
    const extras = computeDashboardExtras(snapshot, makeVisibilityDossier());
    assert.equal(extras.funnel.stages.find(s => s.id === 'submitted').count, 1);

    const viewWithDrafts = publicDossierView(makeVisibilityDossier(), { includeDrafts: true });
    assert.equal(viewWithDrafts.claims.length, 1);
    assert.equal(viewWithDrafts.employers.length, 1);

    const exported = await exportDashboard({ workspace: ws, snapshot, includeDrafts: false });
    assert.ok(!exported.html.includes('PRIVATE-CV-BODY'));
    assert.ok(!exported.html.includes('REVISION-CV-SECRET'));
    assert.ok(!exported.html.includes('OUTREACH-SECRET-BODY'));
    assert.ok(!exported.html.includes('SECRET-TOKEN-99'));
    assert.ok(!exported.html.includes('$90M'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R3: Reducer closes violationsCount:null, post-submit regression, EXCLUSION_RESTORED, OUTREACH_APPROVED', () => {
  const events = [
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'SRE', company: 'Acme', url: 'https://example.com/j1' } },
    { id: 2, event: 'DRAFT_GENERATED', payload: { jobId: 'j1', cvText: 'cv', clText: 'cl' } },
    { id: 3, event: 'CLAIMS_VERIFIED', payload: { jobId: 'j1', passed: true, violationsCount: null, violations: [{ code: 'BAD' }] } },
    { id: 4, event: 'OUTREACH_DRAFTED', payload: { jobId: 'j1', persona: 'HM', text: 'hi' } },
    { id: 5, event: 'OUTREACH_APPROVED', payload: { jobId: 'j1' } }
  ];
  let state = reduceEvents(events);
  assert.equal(state.applications.j1.verification.passed, false);
  assert.equal(state.outreach.j1.approved, true);

  // Post-submit regression blocked
  state = reduceEvents([
    ...events,
    { id: 6, event: 'APPLICATION_SUBMITTED', timestamp: '2026-01-01T00:00:00Z', actor: 'human:a', payload: { jobId: 'j1', token: 'tok' } },
    { id: 7, event: 'APPLICATION_SUBMITTED', timestamp: '2026-01-02T00:00:00Z', actor: 'human:a', payload: { jobId: 'j1', token: 'tok' } },
    { id: 8, event: 'PACKAGE_MARKED_READY', payload: { jobId: 'j1' } },
    { id: 9, event: 'JOB_SELECTED', payload: { jobId: 'j1' } }
  ]);
  assert.equal(state.jobs.j1.status, 'submitted');
  assert.equal(state.applications.j1.status, 'submitted');
  assert.equal(state.jobs.j1.submittedAt, '2026-01-01T00:00:00Z');

  // Evidence-closed job cannot be reopened by EXCLUSION_RESTORED
  const closedState = reduceEvents([
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j2', title: 'Eng', company: 'Acme', url: 'https://example.com/j2' } },
    { id: 2, event: 'JOB_CLOSED', payload: { id: 'j2', reason: '404', evidence: { type: 'http_404', proof: '404' } } },
    { id: 3, event: 'EXCLUSION_RESTORED', payload: { id: 'j2' } }
  ]);
  assert.equal(closedState.jobs.j2.status, 'closed');
  assert.ok(closedState.jobs.j2.closureEvidence);
});

test('R3: Zero-age-penalty blocks JOB_EXCLUDED/JOB_PARKED and defaults policy age filter to off', async () => {
  const pol = evaluateAutomationPolicy({ id: 'j1', title: 'Eng', postedAgeDays: 180 }, {});
  assert.equal(pol.hidden, false);
  assert.equal(pol.flagged, false);

  const ws = makeTempDir();
  try {
    const ledger = new EventLedger({ workspaceDir: ws });
    await assert.rejects(
      () => ledger.appendEvent({ event: 'JOB_EXCLUDED', actor: 'agent:recon', payload: { id: 'j1', reason: 'posting_age' } }),
      /GUARDRAIL_VIOLATION/
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R3: MCP closes forged events, !app readiness, backup ledger overwrite, export .html, binary verify', async () => {
  const ws = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(makeVisibilityDossier()), 'utf8');
    const server = new McpServer({ workspace: ws });
    await server.callTool('crew_record_event', { type: 'JOB_DISCOVERED', actor: 'agent:recon', payload: { id: 'j1', title: 'Eng', company: 'Acme', url: 'https://example.com/j1' } });
    await assert.rejects(
      () => server.callTool('crew_record_event', { type: 'CLAIMS_VERIFIED', actor: 'agent:x', payload: { jobId: 'j1', passed: true } }),
      /cannot be recorded directly/
    );
    await assert.rejects(
      () => server.callTool('crew_record_event', { type: 'PACKAGE_MARKED_READY', actor: 'agent:x', payload: { jobId: 'j1', claimVerification: { passed: true }, reviewPanel: { verdict: 'APPROVE' } } }),
      /No application draft or passed claim verification/
    );
    await assert.rejects(
      () => server.callTool('crew_backup', { out_file: '.crew/ledger.jsonl' }),
      /Backup file path/
    );
    await assert.rejects(
      () => server.callTool('crew_backup', { out_file: 'dossier.json' }),
      /reserved workspace path/
    );
    const exp = await server.callTool('crew_export', { out_file: 'out-dashboard.html' });
    assert.ok(fs.existsSync(exp.outFile));

    const binPath = path.join(ws, 'fake.docx');
    fs.writeFileSync(binPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
    await assert.rejects(
      () => server.callTool('crew_verify_draft', { draft_path: 'fake.docx' }),
      /Binary draft file/
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R3: Answer Bank blocks salary expectations/work auth, requires dossier, preserves corrupt file', () => {
  assert.equal(isSensitiveQuestion('What are your salary expectations?'), true);
  assert.equal(isSensitiveQuestion('Are you legally authorized to work in the UK?'), true);
  const ws = makeTempDir();
  try {
    assert.throws(
      () => addVerifiedAnswer(ws, { question: 'Why Acme?', answer: 'Strong fit.' }),
      /DOSSIER_REQUIRED/
    );
    assert.throws(
      () => addVerifiedAnswer(ws, { question: 'Tell me more', answer: 'Stanford MBA 2022', dossier: makeVisibilityDossier() }),
      /CLAIM_VERIFICATION_FAILED/
    );
    const stale = evaluateEntryStaleness({ claimIds: ['C-03'] }, makeVisibilityDossier());
    assert.equal(stale.stale, true);
    assert.match(stale.reason, /ask_consent/);

    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.crew', 'answer-bank.json'), '{broken-json', 'utf8');
    assert.throws(() => loadAnswerBank(ws), /CORRUPT_ANSWER_BANK/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R3: Backup skips .tmp.<pid>.<ts>, rejects .lock and ledgerless archives', async () => {
  const ws = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.crew', 'ledger.jsonl'), '', 'utf8');
    fs.writeFileSync(path.join(ws, '.crew', 'snapshot.json.tmp.123.456'), '{}', 'utf8');
    const bkp = createBackup({ workspaceDir: ws, outFile: path.join(ws, 'bkp.json') });
    assert.ok(!Object.keys(bkp.checksums).some(k => k.includes('.tmp.')));

    const parsed = JSON.parse(fs.readFileSync(path.join(ws, 'bkp.json'), 'utf8'));
    delete parsed.files['ledger.jsonl'];
    const crypto = require('crypto');
    parsed.files['snapshot.json'] = '{}';
    parsed._metadata.checksums['snapshot.json'] = crypto.createHash('sha256').update('{}', 'utf8').digest('hex');
    const badPath = path.join(ws, 'bad-no-ledger.json');
    fs.writeFileSync(badPath, JSON.stringify(parsed), 'utf8');
    await assert.rejects(() => restoreBackup({ file: badPath, workspaceDir: ws }), /without canonical ledger\.jsonl/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R3: Pinpoint/Personio/Rippling fetchBoard read rawText/data; discover unwraps ats.{provider,slug}', async () => {
  const pp = new PinpointAdapter({ maxRetries: 0 });
  pp.request = async () => ({ statusCode: 200, rawText: JSON.stringify({ data: [{ id: '1', title: 'Platform Eng', url: 'https://acme.pinpointhq.com/postings/1' }] }) });
  assert.equal((await pp.fetchBoard('acme')).length, 1);

  const pe = new PersonioAdapter({ maxRetries: 0 });
  pe.request = async () => ({ statusCode: 200, rawText: '<workzag-jobs><position><id>9</id><name>DevOps</name><office>Berlin</office></position></workzag-jobs>' });
  assert.equal((await pe.fetchBoard('acme')).length, 1);

  const rp = new RipplingAdapter({ maxRetries: 0 });
  rp.request = async () => ({ statusCode: 200, rawText: JSON.stringify([{ uuid: 'u1', name: 'SRE', workLocation: { label: 'Remote' }, url: 'https://ats.rippling.com/acme/jobs/u1' }]) });
  assert.equal((await rp.fetchBoard('acme')).length, 1);

  const ws = makeTempDir();
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.crew', 'discovered-portals.json'), JSON.stringify([{ name: 'Discovered Co', ats: { provider: 'greenhouse', slug: 'discoveredco' } }]), 'utf8');
    const targets = getDefaultSweepTargets(null, ws);
    assert.ok(targets.some(t => t.provider === 'greenhouse' && t.slug === 'discoveredco'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
  assert.equal(classifyFailureStatus(429, 'rate'), 'rate_limit');
});

test('R3: IPv6 special ranges, compact phone scrub, salaryVetoed, and demo recommendation', async () => {
  assert.equal(isSafePublicIp('3fff::1'), false);
  assert.equal(isSafePublicIp('2001:2::1'), false);
  assert.equal(isSafePublicIp('2001:20::1'), false);

  const scrubbed = scrubOutboundText('Call +966501234567 today.');
  assert.ok(!scrubbed.text.includes('+966501234567'));

  const scored = JobScorer.scoreVacancy(
    { title: 'Staff Engineer', company: 'Acme', location: 'Riyadh', description: 'Node.js', salaryMax: 10000, salaryCurrency: 'SAR' },
    { targetTitles: ['Staff Engineer'], targetCities: ['Riyadh'], minSalaryFloor: 30000, targetCurrency: 'SAR' },
    ['Node.js']
  );
  assert.equal(scored.shortlisted, false);
  assert.equal(scored.status, 'parked');

  const origLog = console.log;
  const captured = [];
  console.log = (s) => captured.push(String(s));
  try {
    await runDemo(['--json']);
  } finally {
    console.log = origLog;
  }
  const demoJson = JSON.parse(captured.join('\n'));
  assert.ok(demoJson.evaluationRecommendation !== null, 'demo evaluationRecommendation should be populated');
});
