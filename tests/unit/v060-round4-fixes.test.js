'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CareerDossier, filterVisibleClaims } = require('../../lib/honest-cv/dossier');
const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { publicDossierView } = require('../../lib/command-center/exporter');
const { reduceEvents } = require('../../lib/ledger/reducer');
const { EventLedger } = require('../../lib/ledger/ledger');
const { McpServer } = require('../../lib/mcp/server');
const { createBackup } = require('../../lib/operational/backup');
const { recordJdSnapshot } = require('../../lib/discovery/jd-snapshot');
const { scrubOutboundText } = require('../../lib/operational/privacy-guard');
const { PinpointAdapter } = require('../../lib/discovery/ats/pinpoint');
const { RipplingAdapter } = require('../../lib/discovery/ats/rippling');
const { runDemo } = require('../../lib/cli/commands/demo');

function makeTempDir(prefix = 'crew-r4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDossier() {
  return {
    schemaVersion: '1.0.0',
    candidate: { name: 'Ada Test', currentTitle: 'Unconfirmed Title', titleStatus: 'CONFIRM', location: 'Riyadh', summary: 'Builder.' },
    employers: [
      { id: 'emp_1', name: 'Acme', title: 'Staff Eng', status: 'VERIFIED' },
      { id: 'emp_2', name: 'Pending Co', title: 'Advisor', status: 'CONFIRM' }
    ],
    claims: [
      { id: 'C-01', employerId: 'emp_1', text: 'Built resilient distributed queue services.', status: 'VERIFIED', visibility: 'public' },
      { id: 'CLM-PRIV-02', employerId: 'emp_1', text: 'Negotiated confidential sovereign partnership terms.', status: 'VERIFIED', visibility: 'hidden' },
      { id: 'C-03', employerId: 'emp_1', text: 'Keynoted internal architecture summit for teams.', status: 'VERIFIED', visibility: 'ask' }
    ],
    degrees: [{ degree: 'BSc', institution: 'KSU', year: 2016, status: 'VERIFIED' }, { degree: 'MSc', institution: 'Fake', year: 2020, status: 'CONFIRM' }],
    certifications: [],
    skills: { languages: ['Node.js'] }
  };
}

test('R4: Unknown visibility stays blocked even with allowAsk; two-way ask/hidden verifier checks work', () => {
  const unknown = filterVisibleClaims({ claims: [{ id: 'C-U', text: 'x', visibility: 'private' }] }, { allowAsk: ['C-U'] });
  assert.equal(unknown.visible.length, 0);
  assert.equal(unknown.blocked[0].reason, 'visibility_unknown_blocked');
  // CareerDossier constructor must preserve unknown visibility so allowAsk cannot unlock it
  const loadedUnknown = new CareerDossier({ candidate: { name: 'A' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }], claims: [{ id: 'C-U', employerId: 'e1', text: 'secret', status: 'VERIFIED', visibility: 'private' }] });
  assert.equal(loadedUnknown.claims[0].visibility, 'private');
  assert.equal(filterVisibleClaims(loadedUnknown, { allowAsk: ['C-U'] }).visible.length, 0);
  // Short verbatim hidden claim (< 16 chars) is also blocked with or without trailing period
  const shortHiddenDossier = { candidate: { name: 'A' }, employers: [], claims: [{ id: 'C-H', text: 'Led payroll.', status: 'VERIFIED', visibility: 'hidden' }] };
  assert.equal(ClaimVerifier.verifyDraft(shortHiddenDossier, 'Led payroll.').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(shortHiddenDossier, 'Led payroll').passed, false);
  // Missing flagship tech terms now caught as unverified when absent from dossier
  const techDossier = { candidate: { name: 'A' }, employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }], claims: [{ id: 'C-1', employerId: 'e1', text: 'Reduced latency by 40% at Acme using Redis.', status: 'VERIFIED', visibility: 'public' }] };
  for (const invented of ['Kubernetes', 'Docker', 'AWS', 'Azure', 'GCP', 'React.js', 'PostgreSQL', 'SAP', 'Tableau', 'Power BI', 'Zendesk']) {
    const tRes = ClaimVerifier.verifyDraft(techDossier, `Reduced latency by 40% at Acme using ${invented} [C-1].`);
    assert.equal(tRes.passed, false, `Expected invented ${invented} to fail verification`);
  }
  // English verb "React quickly" must NOT false-positive, and declared tool variants authorize canonical TECH_CATALOG names
  assert.equal(ClaimVerifier.verifyDraft(techDossier, 'Reduced latency by 40% at Acme using Redis to react quickly to spikes [C-1].').passed, true);
  const aliasDossier = {
    candidate: { name: 'A' },
    employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }],
    claims: [{ id: 'C-1', employerId: 'e1', text: 'Migrated services at Acme.', tools: ['Postgres', 'AWS Lambda', 'PowerBI', 'SAP S/4HANA'], status: 'VERIFIED', visibility: 'public' }]
  };
  assert.equal(ClaimVerifier.verifyDraft(aliasDossier, 'Migrated services at Acme using Postgres, AWS Lambda, Power BI, and SAP [C-1].').passed, true);

  const d = makeDossier();
  // Verbatim hidden claim text without metrics fails closed
  const hiddenCopy = ClaimVerifier.verifyDraft(d, 'Negotiated confidential sovereign partnership terms.');
  assert.equal(hiddenCopy.passed, false);
  // Broadened tag regex catches CLM-PRIV-02
  const hiddenTag = ClaimVerifier.verifyDraft(d, 'Delivered strategic outcomes [clm-priv-02].');
  assert.equal(hiddenTag.passed, false);
  // Explicit [CONFIRM] marker rejected
  const confirmTag = ClaimVerifier.verifyDraft(d, 'Delivered outcomes [CONFIRM].');
  assert.equal(confirmTag.passed, false);
  // Consented ask claim passes when allowAsk is forwarded
  const askBlocked = ClaimVerifier.verifyDraft(d, 'Keynoted internal architecture summit for teams [C-03].');
  assert.equal(askBlocked.passed, false);
  const askAllowed = ClaimVerifier.verifyDraft(d, 'Keynoted internal architecture summit for teams [C-03].', { allowAsk: ['C-03'] });
  assert.equal(askAllowed.passed, true);
});

test('R4: Unconfirmed employers/titles/degrees quarantined across blind review, JSON Resume & exporter', () => {
  const d = makeDossier();
  const blind = new CareerDossier(d).exportForBlindReview();
  assert.equal(blind.employers.length, 1);
  assert.equal(blind.degrees.length, 1);

  const jr = dossierToJsonResume(d);
  assert.equal(jr.work.length, 1);
  assert.equal(jr.work[0].name, 'Acme');

  const view = publicDossierView(d);
  assert.equal(view.candidate.currentTitle, '');
});

test('R4: Hyphenated jobId avoids apply-pack fork & draftHash mismatch blocks readiness', () => {
  const ws = makeTempDir();
  try {
    const first = ApplyPackGenerator.writeApplyPack(ws, 'Acme', 'SRE', { jobId: 'greenhouse-12345' });
    const second = ApplyPackGenerator.writeApplyPack(ws, 'Acme', 'SRE', { jobId: 'greenhouse-12345' });
    assert.equal(first.slug, second.slug);

    const checks = ApplyPackGenerator.checksFromApplication({
      status: 'ready',
      draft: { draftHash: 'AAA' },
      verification: { passed: true, draftHash: 'BBB' },
      review: { verdict: 'APPROVE', draftHash: 'AAA' }
    }, { status: 'ready' });
    assert.equal(checks.ready, false);
    assert.ok(ApplyPackGenerator.submissionBlockers(checks).length > 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('R4: Reducer protects submitted evidence, fractional counts, outreach redraft, excluded park, reply stage', () => {
  const state = reduceEvents([
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Eng', company: 'Acme', url: 'https://example.com/1' } },
    { id: 2, event: 'DRAFT_GENERATED', payload: { jobId: 'j1', cvText: 'cv', clText: 'cl', draftHash: 'H1' } },
    { id: 3, event: 'CLAIMS_VERIFIED', payload: { jobId: 'j1', passed: true, violationsCount: 0.5, violations: [] } },
    { id: 4, event: 'OUTREACH_DRAFTED', payload: { jobId: 'j1', persona: 'HM', text: 'v1' } },
    { id: 5, event: 'OUTREACH_APPROVED', payload: { jobId: 'j1' } },
    { id: 6, event: 'OUTREACH_DRAFTED', payload: { jobId: 'j1', persona: 'HM', text: 'v2' } },
    { id: 7, event: 'RECRUITER_REPLIED', payload: { jobId: 'j1', classification: 'REJECTION', stage: 'rejected', summary: 'Not moving forward' } }
  ]);
  assert.equal(state.applications.j1.verification.passed, false);
  assert.equal(state.applications.j1.outreachApproved, false);
  assert.equal(state.outreach.j1.approved, false);
  assert.equal(state.applications.j1.outcomeStage, 'rejected');

  const exclState = reduceEvents([
    { id: 1, event: 'JOB_DISCOVERED', payload: { id: 'j2', title: 'Eng', company: 'Acme', url: 'https://example.com/2' } },
    { id: 2, event: 'JOB_EXCLUDED', payload: { id: 'j2', reason: 'not_interested' } },
    { id: 3, event: 'JOB_PARKED', payload: { id: 'j2', reason: 'later' } }
  ]);
  assert.equal(exclState.jobs.j2.status, 'excluded');
});

test('R4: stale_age blocked, backup refuses ledger overwrite, corrupt JD snapshot preserved, KSA phones masked', async () => {
  const ws = makeTempDir();
  try {
    const ledger = new EventLedger({ workspaceDir: ws });
    await assert.rejects(
      () => ledger.appendEvent({ event: 'JOB_PARKED', actor: 'agent:recon', payload: { id: 'j1', reason: 'stale_age' } }),
      /GUARDRAIL_VIOLATION/
    );
    await assert.rejects(
      () => ledger.appendEvent({ event: 'JOB_EXCLUDED', actor: 'agent:recon', payload: { id: 'j1', reason: 'age_limit', evidenceType: 'manual_review' } }),
      /GUARDRAIL_VIOLATION/
    );
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.crew', 'ledger.jsonl'), '', 'utf8');
    assert.throws(
      () => createBackup({ workspaceDir: ws, outFile: path.join(ws, '.crew', 'ledger.jsonl') }),
      /reserved workspace path/
    );

    const job = { id: 'j9', company: 'Acme', title: 'SRE', url: 'https://example.com/j9' };
    const snap1 = recordJdSnapshot(ws, job, 'Initial JD');
    fs.writeFileSync(snap1.filePath, '{corrupt', 'utf8');
    assert.throws(() => recordJdSnapshot(ws, job, 'Updated JD'), /CORRUPT_JD_SNAPSHOT/);
    assert.ok(fs.readdirSync(path.dirname(snap1.filePath)).some(f => f.includes('.corrupt.')));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  assert.ok(!scrubOutboundText('Mobile: 0501234567').text.includes('0501234567'));
  assert.ok(!scrubOutboundText('Alt: 00966501234567').text.includes('00966501234567'));

  const pp = new PinpointAdapter({ maxRetries: 0 });
  pp.request = async () => ({ statusCode: 200, rawText: '<html>error</html>' });
  assert.deepEqual(await pp.fetchBoard('acme'), []);
  assert.ok(pp.lastFailure && /Invalid JSON/.test(pp.lastFailure.error));

  const rp = new RipplingAdapter({ maxRetries: 0 });
  rp.request = async () => ({ statusCode: 200, rawText: '<html>error</html>' });
  assert.deepEqual(await rp.fetchBoard('acme'), []);
  assert.ok(rp.lastFailure && /Invalid JSON/.test(rp.lastFailure.error));

  // Demo applyPackStatus honestly reflects review verdict
  const origLog = console.log;
  const buf = [];
  console.log = s => buf.push(String(s));
  try { await runDemo(['--json']); } finally { console.log = origLog; }
  const demo = JSON.parse(buf.join('\n'));
  if (demo.blindReviewVerdict !== 'APPROVE') {
    assert.match(demo.applyPackStatus, /blocked/);
  }
});

test('R4: MCP crew_record_event blocks non-submit human actor spoofing', async () => {
  const ws = makeTempDir();
  try {
    const server = new McpServer({ workspace: ws });
    await server.callTool('crew_record_event', {
      type: 'JOB_DISCOVERED',
      actor: 'human:spoofed',
      payload: { id: 'j_spoof', title: 'Eng', company: 'Acme', url: 'https://example.com/s' }
    });
    const events = server.ledger.readEvents();
    assert.equal(events[0].actor, 'agent:mcp');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
