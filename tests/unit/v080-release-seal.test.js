'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const {
  stripClaimTagsForRender,
  verifyTailoredCvDocument,
  normalizeTailoredCvDocument
} = require('../../lib/honest-cv/cv-document');
const { computeDraftHash, getEffectiveDraftHash } = require('../../lib/guardrails/readiness');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { CandidateScrubber, BlindReviewContextBuilder, validateBlindReviewResponse } = require('../../lib/honest-cv/review-panel');
const { resolvePageLengthPolicy } = require('../../lib/honest-cv/page-length-policy');
const { evaluateLayoutMetrics, detectPdfLayoutDefects } = require('../../lib/honest-cv/layout-qa');
const { DocGenerator, inspectAtsTextLayer } = require('../../lib/honest-cv/doc-generator');
const { runAtsRoundTrip } = require('../../lib/honest-cv/ats-audit');
const { McpServer } = require('../../lib/mcp/server');
const { resolveCompactFacade } = require('../../lib/mcp/compact-profile');
const { SuccessFactorsAdapter } = require('../../lib/discovery/ats/successfactors');
const { IcimsAdapter } = require('../../lib/discovery/ats/icims');
const { TaleoAdapter } = require('../../lib/discovery/ats/taleo');
const { GreenhouseAdapter } = require('../../lib/discovery/ats/greenhouse');
const { detectAtsProvider } = require('../../lib/discovery/portal-discovery');
const { runBm25Funnel } = require('../../lib/discovery/bm25-funnel');
const { extractCompactJd, TokenBudgetTracker } = require('../../lib/discovery/eval-cache');
const { assertZeroCandidatePii, runConnectorQuery } = require('../../lib/discovery/connectors');
const { verifyShardIntegrity, loadCompanyIndexWithFallback } = require('../../lib/discovery/company-index');
const { installTurbo } = require('../../lib/turbo/loader');

const BASE_DOSSIER = {
  candidate: {
    name: 'Jordan Patel',
    email: 'jordan@example.org',
    phone: '+966 50 555 0199',
    location: 'Riyadh, SA',
    linkedin: 'https://linkedin.com/in/jordan-patel',
    website: 'https://jordanpatel.dev',
    currentTitle: 'Senior Backend Engineer',
    salaryFloor: { currency: 'SAR', minimumBase: 32000 }
  },
  employers: [
    { id: 'e1', name: 'Apex Cloud', title: 'Senior Backend Engineer', startYear: 2022, isCurrent: true, status: 'VERIFIED' },
    { id: 'e2', name: 'Desert Labs', title: 'Software Engineer', startYear: 2019, endYear: 2022, status: 'VERIFIED' }
  ],
  claims: [
    { id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reduced payment API latency by 20% across Kubernetes clusters.' },
    { id: 'C-02', employerId: 'e2', status: 'VERIFIED', text: 'Built PostgreSQL reporting pipelines.' }
  ],
  degrees: [{ degree: 'BSc Computer Science', institution: 'Example University', year: 2018, status: 'VERIFIED' }],
  certifications: [{ name: 'CKA', issuer: 'CNCF', year: 2023, status: 'VERIFIED' }],
  skills: ['Kubernetes', 'PostgreSQL', 'Node.js']
};

test('Seal 01: [CONFIRM] never stripped; AST verifier rejects title/date/employer/unit/credential/skill fabrication', () => {
  // [CONFIRM] survives stripClaimTagsForRender
  const docWithConfirm = normalizeTailoredCvDocument({
    candidate: { name: 'Jordan Patel', headline: 'Senior Backend Engineer' },
    summary: { text: 'Built platforms [CONFIRM].', claimIds: [] },
    experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', endDate: 'Present', bullets: [{ text: 'Reduced latency [C-01] [CONFIRM].', claimIds: ['C-01'] }] }]
  }, BASE_DOSSIER);
  const stripped = stripClaimTagsForRender(docWithConfirm);
  assert.match(stripped.summary.text, /\[CONFIRM\]/);
  assert.match(stripped.experience[0].bullets[0].text, /\[CONFIRM\]/);
  assert.equal(stripped.experience[0].bullets[0].text.includes('[C-01]'), false);

  // Valid grounded AST passes
  const goodAst = normalizeTailoredCvDocument({
    candidate: { name: 'Jordan Patel', headline: 'Senior Backend Engineer' },
    summary: { text: 'Reduced payment API latency by 20% across Kubernetes clusters [C-01].', claimIds: ['C-01'] },
    experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', isCurrent: true, bullets: [{ text: 'Reduced payment API latency by 20% across Kubernetes clusters [C-01].', claimIds: ['C-01'] }] }],
    skillGroups: [{ category: 'Platform', items: ['Kubernetes', 'PostgreSQL'] }],
    education: ['BSc Computer Science, Example University, 2018'],
    certifications: ['CKA']
  }, BASE_DOSSIER);
  assert.equal(verifyTailoredCvDocument(goodAst, BASE_DOSSIER).passed, true);

  // Wrong title, wrong dates, misattributed claim, unit swap (20% -> 20 days), unlisted skill/edu/cert all fail
  const badAst = normalizeTailoredCvDocument({
    candidate: { name: 'Jordan Patel', headline: 'Chief Technology Officer' },
    summary: { text: 'Reduced payment API latency by 20 days across Kubernetes clusters [C-01].', claimIds: ['C-01'] },
    experience: [{ employer: 'Desert Labs', title: 'CTO', startDate: '2015', endDate: 'Present', bullets: [{ text: 'Reduced payment API latency by 20% across Kubernetes clusters [C-01].', claimIds: ['C-01'] }] }],
    skillGroups: [{ category: 'Magic', items: ['Quantum Computing'] }],
    education: ['PhD, MIT, 2014'],
    certifications: ['CISSP']
  }, BASE_DOSSIER);
  const badRes = verifyTailoredCvDocument(badAst, BASE_DOSSIER);
  assert.equal(badRes.passed, false);
  const codes = new Set(badRes.violations.map(v => v.code));
  for (const expected of ['UNVERIFIED_HEADLINE', 'UNVERIFIED_TITLE', 'UNVERIFIED_DATES', 'MISATTRIBUTED_CLAIM', 'UNIT_MISMATCH', 'UNVERIFIED_SKILL', 'UNVERIFIED_EDUCATION', 'UNVERIFIED_CERTIFICATION']) {
    assert.ok(codes.has(expected), `Expected violation ${expected}, got: ${[...codes].join(', ')}`);
  }

  // AST-only readiness hash works
  const astHash = getEffectiveDraftHash({ draft: { tailoredCv: goodAst } });
  assert.equal(typeof astHash, 'string');
  assert.equal(astHash, computeDraftHash(undefined, undefined, goodAst));
});

test('Seal 02: crew_apply_pack verifies overrides, blocks stale/mismatched drafts, removes stale files & enforces hard page limit', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3-pack-'));
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(BASE_DOSSIER), 'utf8');
    const mcp = new McpServer({ workspace: ws });
    await mcp.callTool('crew_record_event', {
      type: 'JOB_DISCOVERED',
      payload: { id: 'j1', title: 'Staff Engineer', company: 'Orbit', url: 'https://boards.greenhouse.io/orbit/1' }
    });
    // Override with fabricated CV text must throw GUARDRAIL_VIOLATION
    await assert.rejects(() => mcp.callTool('crew_apply_pack', {
      job_id: 'j1',
      cv_text: 'Experience\nCTO | NASA\n- Raised $4B for Mars rockets [C-99].'
    }), /GUARDRAIL_VIOLATION/);

    // Explicit empty claims_used: [] blocks readiness (no CV artifact generated)
    const emptyPack = await mcp.callTool('crew_apply_pack', {
      job_id: 'j1',
      claims_used: []
    });
    assert.equal(emptyPack.status, 'blocked');
    assert.ok(emptyPack.blockers.some(b => /No verified CV artifact/i.test(b)));

    // Hard 2-page limit blocks 3-page pack
    const overLimit = ApplyPackGenerator.writeApplyPack(ws, 'FedAgency', 'Engineer', {
      dossier: BASE_DOSSIER,
      claimsUsed: ['C-01'],
      statedPageLimit: 2,
      renderedPages: 3,
      blockers: []
    });
    assert.ok(overLimit.blockers.some(b => /PAGE_LIMIT_EXCEEDED/.test(b)));

    // Stale CV file cleanup when includeTxt disabled on rebuild
    const p1 = ApplyPackGenerator.writeApplyPack(ws, 'Orbit', 'Engineer', {
      jobId: 'j_clean',
      dossier: BASE_DOSSIER,
      claimsUsed: ['C-01'],
      includeTxt: true,
      blockers: []
    });
    const txtPath = path.join(p1.dir, p1.artifacts.cvTxt);
    assert.ok(fs.existsSync(txtPath));
    ApplyPackGenerator.writeApplyPack(ws, 'Orbit', 'Engineer', {
      jobId: 'j_clean',
      dossier: BASE_DOSSIER,
      claimsUsed: ['C-01'],
      includeTxt: false,
      blockers: []
    });
    assert.equal(fs.existsSync(txtPath), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Seal 03: New ATS adapters fetchBoard() work over HTTP, preserve description/deadlineAt, and detect sapsf.com', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes('JobRequisition')) {
      res.end(JSON.stringify({ d: { results: [{ jobReqId: '1', jobTitle: 'SF Cloud', city: 'Riyadh', country: 'SA', externalJobDescription: 'Kubernetes AWS', closeDate: '2027-01-15' }] } }));
    } else if (req.url.includes('in_iframe')) {
      res.end(JSON.stringify({ jobs: [{ data: { req_id: '2', title: 'iCIMS SRE', city: 'Berlin', country: 'DE', description: 'Kafka Terraform', closing_date: '2027-02-01' } }] }));
    } else {
      res.end(JSON.stringify({ requisitionList: [{ contestNo: '3', title: 'Taleo Director', location: 'Jeddah, SA', description: 'PMO Governance', unpostingDate: '2027-03-01' }] }));
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const sf = await new SuccessFactorsAdapter({ baseUrl }).fetchBoard('acme');
    const ic = await new IcimsAdapter({ baseUrl }).fetchBoard('beta');
    const ta = await new TaleoAdapter({ baseUrl }).fetchBoard('gamma');
    assert.equal(sf[0].description, 'Kubernetes AWS');
    assert.ok(sf[0].deadlineAt);
    assert.equal(ic[0].description, 'Kafka Terraform');
    assert.ok(ic[0].deadlineAt);
    assert.equal(ta[0].description, 'PMO Governance');
    assert.ok(ta[0].deadlineAt);
    assert.equal(detectAtsProvider('https://acme.sapsf.com/career').provider, 'successfactors');
    const gh = GreenhouseAdapter.parseJobs({ jobs: [{ id: 9, title: 'Eng', content: '<p>Go</p>' }] }, 'acme');
    assert.equal(gh[0].description, '<p>Go</p>');
  } finally {
    server.close();
  }
});

test('Seal 04: Privacy guards, compact crew_comms routing, page-policy precedence, BM25/compact-JD & signed index', async () => {
  // Connector privacy: phone, LinkedIn, denylist, concurrent double-spend, HTTP 429
  assert.throws(() => assertZeroCandidatePii({ query: 'call +966500000001' }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'https://linkedin.com/in/someone' }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'secretword engineer' }, null, { denylist: ['secretword'] }), /CONNECTOR_PRIVACY_VIOLATION/);
  const tracker = new TokenBudgetTracker({ maxUsd: 0.001 });
  const results = await Promise.allSettled([
    runConnectorQuery('serper', { query: 'SRE' }, { enabled: true, apiKey: 'k', budgetTracker: tracker, fetchImpl: async () => new Promise(r => setTimeout(() => r({ ok: true, json: async () => ({ organic: [] }) }), 15)) }),
    runConnectorQuery('serper', { query: 'PM' }, { enabled: true, apiKey: 'k', budgetTracker: tracker, fetchImpl: async () => new Promise(r => setTimeout(() => r({ ok: true, json: async () => ({ organic: [] }) }), 15)) })
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  const err429 = await runConnectorQuery('serper', { query: 'SRE' }, { enabled: true, apiKey: 'k', budgetTracker: new TokenBudgetTracker({ maxUsd: 1 }), fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) }) });
  assert.equal(err429.ok, false);
  assert.equal(err429.statusCode, 429);

  // Blind review unconditional scrubbing & invalid quote blocks APPROVE
  const scrubbed = CandidateScrubber.scrubAll('Call (555) 123-4567 at https://linkedin.com/in/jordan-patel salary 32,000 in Riyadh, SA', BASE_DOSSIER);
  assert.equal(scrubbed.includes('555'), false);
  assert.equal(scrubbed.includes('linkedin.com/in/'), false);
  assert.equal(scrubbed.includes('32,000'), false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ content: 'Call (555) 123-4567' }, null).isolated, false);
  const badReview = validateBlindReviewResponse({ recruiter: { score: 5, findings: [{ quote: 'NOT IN DRAFT' }] }, hiringManager: { score: 5, findings: [] } }, 'Real draft text');
  assert.equal(badReview.valid, false);
  assert.notEqual(badReview.verdict, 'APPROVE');

  // Compact facade crew_comms routes cleanly & blocks prototype keys
  assert.equal(resolveCompactFacade('crew_comms', { action: 'cadence' }).targetTool, 'crew_cadence');
  assert.throws(() => resolveCompactFacade('crew_comms', { action: 'constructor' }), /unknown action/);

  // Page policy precedence: posting > destination > user; Data Scientist not academic
  const ds = resolvePageLengthPolicy({ market: 'us', yearsExperience: 3, title: 'Data Scientist' });
  assert.equal(ds.uncapped, false);
  const prec = resolvePageLengthPolicy({ destination: 'us-federal', statedPageLimit: 4 });
  assert.equal(prec.hardLimit, 4);
  assert.equal(prec.hardLimitSource, 'employer-stated');

  // BM25 does not substring-expand "supply chain" / "retail" to "ai"
  const bm = await runBm25Funnel([
    { id: 'r1', title: 'Supply Chain Manager', description: 'Inventory and warehouse logistics.' },
    { id: 'r2', title: 'Retail Store Manager', description: 'Cashier scheduling and store display.' },
    { id: 'ml', title: 'Machine Learning Engineer', description: 'Deep learning and PyTorch models.' }
  ], { titles: ['AI Engineer'], skills: ['machine learning'] }, { minScore: 0.001 });
  assert.deepEqual(bm.selected.map(s => s.job.id), ['ml']);

  // Compact JD strictly caps pathological 10,000-char salary <= 450 tokens
  const bounded = extractCompactJd({ title: 'Staff Eng', company: 'Co', salary: 'X'.repeat(10000), description: 'Requirements\n- AWS required' });
  assert.ok(bounded.estimatedTokens <= 450, `Got ${bounded.estimatedTokens}`);

  // Signed default company index verifies signed=true and rejects ../ shard traversal
  const idx = verifyShardIntegrity();
  assert.equal(idx.ok, true);
  assert.equal(idx.signed, true);
  const tmpBad = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-idx-trav-'));
  try {
    fs.writeFileSync(path.join(tmpBad, 'manifest.json'), JSON.stringify({ shards: [{ file: '../secret.json', sha256: 'abc' }] }), 'utf8');
    assert.equal(verifyShardIntegrity(tmpBad).ok, false);
    const wsIdx = path.join(tmpBad, 'ws');
    const loaded1 = loadCompanyIndexWithFallback({ workspaceDir: wsIdx });
    assert.equal(loaded1.fromFallback, false);
    const loaded2 = loadCompanyIndexWithFallback({ shardDir: tmpBad, workspaceDir: wsIdx });
    assert.equal(loaded2.fromFallback, true);
  } finally {
    fs.rmSync(tmpBad, { recursive: true, force: true });
  }

  // Visual QA requires font + PDF geometry; role-split detection works
  const qaFail = evaluateLayoutMetrics({ loadedFonts: [], expectedFonts: ['IBM Plex Sans Arabic'], requirePdfGeometry: true, pdfExtraction: 'unavailable' });
  assert.equal(qaFail.passed, false);
  assert.ok(qaFail.issues.some(i => i.code === 'FONT_NOT_LOADED'));
  assert.ok(qaFail.issues.some(i => i.code === 'PDF_GEOMETRY_UNAVAILABLE'));
  const roleSplit = detectPdfLayoutDefects([
    { pageNumber: 1, width: 595, height: 842, lines: [{ text: 'VP of Engineering | Apex Systems' }] },
    { pageNumber: 2, width: 595, height: 842, lines: [{ text: 'Scaled systems.' }] }
  ], [], ['VP of Engineering']);
  assert.ok(roleSplit.some(i => i.code === 'ROLE_HEADER_SPLIT'));

  // Reversed Arabic no longer passes inspectAtsTextLayer by default
  const rev = inspectAtsTextLayer(Buffer.from('ةبرجت', 'utf8'), ['تجربة'], { format: 'txt' });
  assert.equal(rev.ok, false);

  // Command Center UI has clean UTF-8 (zero mojibake)
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'command-center', 'public', 'index.html'), 'utf8');
  assert.equal(html.includes('â€”'), false);
  assert.equal(html.includes('âœ•'), false);
  assert.equal(html.includes('âœ“'), false);

  // Round-trip refuses empty expectations false pass
  const emptyRt = await runAtsRoundTrip(Buffer.from('', 'utf8'), {}, { format: 'txt' });
  assert.equal(emptyRt.allCriticalRecalled, false);

  // Turbo failed first-install rollback leaves no partial lockfile or node_modules
  const tmpTurbo = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-turbo-rb-'));
  try {
    assert.throws(() => installTurbo({
      profile: 'render',
      dir: tmpTurbo,
      runner: ({ dir }) => {
        fs.mkdirSync(path.join(dir, 'node_modules', 'partial'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"bad":true}', 'utf8');
        throw new Error('boom');
      }
    }), /TURBO_INSTALL_FAILED/);
    assert.equal(fs.existsSync(path.join(tmpTurbo, 'package-lock.json')), false);
    assert.equal(fs.existsSync(path.join(tmpTurbo, 'node_modules')), false);
  } finally {
    fs.rmSync(tmpTurbo, { recursive: true, force: true });
  }
});

test('Seal 05: unconditional auditIsolation (no JD false-positives), sitemap no-ReferenceError, cross-job cache, strict AST/DOCX/Turbo/denylist', async () => {
  const { BlindReviewPanel, buildBlindLlmReviewBrief } = require('../../lib/honest-cv/review-panel');
  const { runDiscover } = require('../../lib/cli/commands/discover');
  const { computeEvalCacheKey } = require('../../lib/discovery/eval-cache');

  // 1. Scheme-less LinkedIn without dossier is scrubbed and audited unconditionally
  const briefNoDossier = buildBlindLlmReviewBrief(
    { title: 'Engineer', requirementsText: 'Kubernetes' },
    { type: 'cv', content: 'Profile www.linkedin.com/in/jane-doe led migrations.' }
  );
  assert.equal(briefNoDossier.draft.content.includes('linkedin.com/in/'), false);

  // 2. Ordinary JD containing HR email, HR phone, and candidate city does NOT crash blind review
  const okEval = BlindReviewPanel.evaluate(
    { title: 'Backend Engineer', company: 'Acme', requirementsText: 'Riyadh, SA role. Send questions to jobs@acme.com or +966 11 555 0100.' },
    { type: 'cv', content: 'Built distributed PostgreSQL APIs and reduced latency by 20%.' },
    { dossier: BASE_DOSSIER }
  );
  assert.ok(okEval && typeof okEval.overallScore === 'number');

  // 3. crew discover sitemap without URL returns 1 cleanly (no ReferenceError: positional is not defined)
  const wsSitemap = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3b-sm-'));
  try {
    const rcSitemap = await runDiscover('sitemap', ['--workspace', wsSitemap]);
    assert.equal(rcSitemap, 1);
  } finally {
    fs.rmSync(wsSitemap, { recursive: true, force: true });
  }

  // 4. EvalCache key separates distinct jobs with identical JD text; mixed reserve() token sum
  const kA = computeEvalCacheKey({ jdText: 'Same JD', jobIdentity: { title: 'Platform Eng', company: 'Alpha', location: 'Riyadh', url: 'https://a/1' }, profileDigest: 'p1', prefsDigest: 'pr1' });
  const kB = computeEvalCacheKey({ jdText: 'Same JD', jobIdentity: { title: 'Head Chef', company: 'Beta', location: 'Jeddah', url: 'https://b/2' }, profileDigest: 'p1', prefsDigest: 'pr1' });
  assert.notEqual(kA.key, kB.key);
  const bTracker = new TokenBudgetTracker({ maxTokens: 2 });
  assert.throws(() => bTracker.reserve({ tokens: 1, inputTokens: 1, outputTokens: 1 }), /BUDGET_EXCEEDED/);

  // 5. Raw AST verification normalizes aliases, rejects blank employer, skill substring, compound edu, cert issuer, headline escalation
  const rawBad = verifyTailoredCvDocument({
    candidate: { name: 'Jordan Patel', headline: 'Chief Backend Officer' },
    summary: 'Built APIs.',
    experience: [{ company: '', role: 'CTO at NASA', startDate: '2001', endDate: '2010', bullets: ['Led 500 engineers.'] }],
    skills: ['Java'],
    education: ['BSc Computer Science, Example University and PhD Physics, Harvard'],
    certifications: ['CKA, FakeIssuer 2024']
  }, BASE_DOSSIER);
  assert.equal(rawBad.passed, false);
  const badCodes = new Set(rawBad.violations.map(v => v.code));
  for (const c of ['UNVERIFIED_HEADLINE', 'UNVERIFIED_EMPLOYER', 'UNVERIFIED_SKILL', 'UNVERIFIED_EDUCATION', 'UNVERIFIED_CERTIFICATION']) {
    assert.ok(badCodes.has(c), `Expected ${c}, got ${[...badCodes].join(', ')}`);
  }

  // 6. Empty claimsUsed: [] removes pre-existing CV files and blocks readiness
  const wsStale = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3b-stale-'));
  try {
    const p1 = ApplyPackGenerator.writeApplyPack(wsStale, 'Acme', 'Engineer', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    const oldDocx = path.join(p1.dir, p1.artifacts.cvDocx);
    assert.ok(fs.existsSync(oldDocx));
    const p2 = ApplyPackGenerator.writeApplyPack(wsStale, 'Acme', 'Engineer', { dossier: BASE_DOSSIER, claimsUsed: [], blockers: [] });
    assert.equal(fs.existsSync(oldDocx), false);
    assert.ok(p2.blockers.some(b => /No verified CV artifact/i.test(b)));
  } finally {
    fs.rmSync(wsStale, { recursive: true, force: true });
  }

  // 7. Swapped employer/title DOCX fails readingOrderOk
  const swappedCv = {
    schemaVersion: '1.0',
    candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org', phone: '+966 50 555 0199', location: 'Riyadh, SA' } },
    summary: { text: 'Engineer.' },
    experience: [
      { employer: 'Apex Cloud', title: 'Software Engineer', startDate: '2022', endDate: 'Present', bullets: [{ text: 'Reduced latency.' }] },
      { employer: 'Desert Labs', title: 'Senior Backend Engineer', startDate: '2019', endDate: '2022', bullets: [{ text: 'Built SQL.' }] }
    ]
  };
  const expectedCv = {
    ...swappedCv,
    experience: [
      { ...swappedCv.experience[0], title: 'Senior Backend Engineer' },
      { ...swappedCv.experience[1], title: 'Software Engineer' }
    ]
  };
  const swappedDocx = DocGenerator.generateCvDocx(swappedCv);
  const swapRt = await runAtsRoundTrip(swappedDocx, expectedCv, { format: 'docx' });
  assert.equal(swapRt.readingOrderOk, false);
  assert.equal(swapRt.allCriticalRecalled, false);

  // 8. Denylist regex rule blocks matching query & name-part boundary does not block "specialist"
  assert.throws(() => assertZeroCandidatePii({ query: 'secret-proj-42 engineer' }, null, { denylist: ['/secret-proj-\\d+/i'] }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.equal(assertZeroCandidatePii({ query: 'Cloud specialist' }, { candidate: { name: 'Ali Khan' } }), true);
});

test('Seal 06: [CONFIRM] skills, ISO/Arabic dates, isCurrent, headline rank, name, KFUPM education, blind review, cache, MCP CL-only, page limit, ATS bullets/order, denylist, Turbo, discover', async () => {
  const { BlindReviewPanel, buildBlindLlmReviewBrief } = require('../../lib/honest-cv/review-panel');
  const { computeEvalCacheKey, computeEvalProfileDigest } = require('../../lib/discovery/eval-cache');
  const { extractDiscoveryPrefs } = require('../../lib/cli/commands/discover');

  // 1a. [CONFIRM] skills & all-[CONFIRM] skill groups MUST fail verifyTailoredCvDocument and writeApplyPack(includeJson: true)
  const confirmSkillRes = verifyTailoredCvDocument({
    schemaVersion: '1.0',
    candidate: { name: 'Jordan Patel', headline: 'Senior Backend Engineer' },
    skillGroups: [
      { category: 'Platform', items: ['Kubernetes', 'Quantum [CONFIRM]'] },
      { category: 'Secret [CONFIRM]', items: ['Magic [CONFIRM]'] }
    ]
  }, BASE_DOSSIER);
  assert.equal(confirmSkillRes.passed, false);
  assert.ok(confirmSkillRes.violations.some(v => v.code === 'UNCONFIRMED_PLACEHOLDER'));

  const wsJson = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3c-json-'));
  try {
    assert.throws(() => ApplyPackGenerator.writeApplyPack(wsJson, 'Acme', 'Eng', {
      dossier: BASE_DOSSIER,
      cvText: 'Jordan Patel\nSenior Backend Engineer\n\nExperience\nSenior Backend Engineer | Apex Cloud | 2022 - Present\n- Reduced payment API latency by 20% across Kubernetes clusters [C-01].\n\nSkills\nPlatform: Kubernetes, InventedSkill [CONFIRM]',
      includeJson: true,
      blockers: []
    }), /GUARDRAIL_VIOLATION/);
  } finally {
    fs.rmSync(wsJson, { recursive: true, force: true });
  }

  // 1b. Quarantined currentTitle (titleStatus: 'CONFIRM') is NEVER injected into headline-free AST
  const qDossier = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'Chief Architect', titleStatus: 'CONFIRM' } };
  const normQ = normalizeTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: '' } }, qDossier);
  assert.equal(normQ.candidate.headline, '');

  // 1c. ISO YYYY-MM month mismatch, Arabic-Indic year, 2-digit year, isCurrent:false w/o endYear, empty employers/title all fail
  const isoDossier = {
    ...BASE_DOSSIER,
    employers: [
      { id: 'e1', name: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022-03-01', isCurrent: true, status: 'VERIFIED' },
      { id: 'e2', name: 'Desert Labs', title: 'Software Engineer', startYear: 2019, isCurrent: false, status: 'VERIFIED' },
      { id: 'e3', name: 'Blank Role Co', title: '', status: 'VERIFIED' }
    ]
  };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022-09', isCurrent: true }] }, isoDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Desert Labs', title: 'Software Engineer', startDate: '٢٠١٠', endDate: '2022' }] }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Desert Labs', title: 'Software Engineer', startDate: "Jan '10", endDate: '2022' }] }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Desert Labs', title: 'Software Engineer', startDate: '2019', endDate: 'Present' }] }, isoDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Desert Labs', title: 'Software Engineer', startDate: '2019', endDate: '2025' }] }, isoDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Blank Role Co', title: 'Chief Technology Officer' }] }, isoDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'NASA', title: 'CTO' }] }, { candidate: { name: 'Jordan Patel' }, employers: [], claims: [] }).passed, false);

  // 1d. Candidate name & headline rank escalation & ungrounded tokens
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Dr. Jordan Patel, PhD, PMP' } }, BASE_DOSSIER).passed, false);
  const rankDossier = {
    ...BASE_DOSSIER,
    candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'Data Director' },
    employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Data Director', status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Presented backend engineering roadmap to the CTO.' }]
  };
  for (const badHead of ['Chief Data Officer', 'CTO', 'VP Backend Engineering', 'SVP Backend Engineer', 'Founder & Backend Engineer', 'Backend Manager', 'Google Backend Engineer']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: badHead } }, rankDossier).passed, false, `Expected headline "${badHead}" to fail`);
  }

  // 1e. KFUPM education PASSES while appended/fabricated degrees & honors FAIL; CKAD / dual-year cert FAIL
  const kfupmDossier = {
    ...BASE_DOSSIER,
    degrees: [
      { degree: 'BSc Electrical and Computer Engineering', institution: 'King Fahd University of Petroleum and Minerals', year: 2018, status: 'VERIFIED' }
    ]
  };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['BSc Electrical and Computer Engineering, King Fahd University of Petroleum and Minerals, 2018'] }, kfupmDossier).passed, true);
  for (const badEdu of [
    'BSc Electrical and Computer Engineering, King Fahd University of Petroleum and Minerals, 2018, MBA, Harvard',
    'BSc Electrical and Computer Engineering, King Fahd University of Petroleum and Minerals, 2018 | PhD Physics',
    'BSc Electrical and Computer Engineering, King Fahd University of Petroleum and Minerals, 2018 &PhD MIT',
    'BSc Electrical and Computer Engineering, King Fahd University of Petroleum and Minerals, 2018, First Class Honours, GPA 4.0'
  ]) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: [badEdu] }, kfupmDossier).passed, false, `Expected edu "${badEdu}" to fail`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['CKAD'] }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['CKA 2023 / 2024'] }, BASE_DOSSIER).passed, false);

  // 2. Blind review: +tag email & Arabic-Indic phone scrubbed; JD salary & single-word name "Ali" vs "quality" do not false-positive
  const bBrief = buildBlindLlmReviewBrief(
    { title: 'Eng', requirementsText: 'Salary SAR 32,000 monthly. Budget 132000 users. Focus on quality.' },
    { type: 'cv', content: 'Email jordanpatel+jobs@example.org or phone +٩٦٦٥٥٥١٢٣٤٥٦.' },
    { dossier: { candidate: { name: 'Ali', salaryFloor: { minimumBase: 32000 } } } }
  );
  assert.equal(bBrief.draft.content.includes('jordanpatel'), false);
  assert.equal(bBrief.draft.content.includes('٩٦٦'), false);
  const bEval = BlindReviewPanel.evaluate(
    { title: 'Eng', requirementsText: 'Salary SAR 32,000 monthly. Budget 132000 users. Focus on quality.' },
    { type: 'cv', content: 'Delivered distributed APIs with high quality.' },
    { dossier: { candidate: { name: 'Ali', salaryFloor: { minimumBase: 32000 } } } }
  );
  assert.ok(typeof bEval.overallScore === 'number');

  // 3. Eval cache: URL path case sensitivity + workAuthorization in profile digest
  const kCase1 = computeEvalCacheKey({ jdText: 'Same', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://Example.com/jobs/Ab' }, profileDigest: 'p', prefsDigest: 'r' });
  const kCase2 = computeEvalCacheKey({ jdText: 'Same', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://example.com/jobs/aB' }, profileDigest: 'p', prefsDigest: 'r' });
  assert.notEqual(kCase1.key, kCase2.key);
  const dNoAuth = computeEvalProfileDigest({ candidate: { workAuthorization: { requiresSponsorship: false } }, claims: [] });
  const dAuth = computeEvalProfileDigest({ candidate: { workAuthorization: { requiresSponsorship: true } }, claims: [] });
  assert.notEqual(dNoAuth, dAuth);

  // 4. MCP CL-only verify when invalid tailoredCv is registered does NOT stamp combined AST+CL hash
  const wsMcp = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3c-mcp-'));
  try {
    fs.writeFileSync(path.join(wsMcp, 'dossier.json'), JSON.stringify(BASE_DOSSIER), 'utf8');
    const mcp = new McpServer({ workspace: wsMcp });
    await mcp.callTool('crew_record_event', { type: 'JOB_DISCOVERED', payload: { id: 'j1', title: 'Eng', company: 'Acme', url: 'https://example.com/j1' } });
    const badAst = { schemaVersion: '1.0', candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'NASA', title: 'CTO', startDate: '2001', endDate: '2010', bullets: [] }] };
    const goodCl = 'Dear hiring team, I reduced payment API latency by 20% [C-01].';
    await mcp.callTool('crew_record_event', { type: 'DRAFT_GENERATED', payload: { jobId: 'j1', tailoredCv: badAst, clText: goodCl } });
    const clRes = await mcp.callTool('crew_verify_draft', { job_id: 'j1', draft_path: goodCl });
    assert.notEqual(clRes.draftHash, computeDraftHash('', goodCl, badAst));
  } finally {
    fs.rmSync(wsMcp, { recursive: true, force: true });
  }

  // 5. Apply pack: rebuilding unchanged compliant PDF w/ userPageLimit:1 passes; hand-edited CV preserved on claimsUsed:[]
  const wsPack = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3c-pack-'));
  try {
    const p1 = ApplyPackGenerator.writeApplyPack(wsPack, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], userPageLimit: 1, blockers: [] });
    assert.equal(p1.blockers.some(b => /PAGE_LIMIT/.test(b)), false);
    const p2 = ApplyPackGenerator.writeApplyPack(wsPack, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], userPageLimit: 1, blockers: [] });
    assert.equal(p2.blockers.some(b => /PAGE_LIMIT/.test(b)), false);
    const docxPath = path.join(p1.dir, p1.artifacts.cvDocx);
    fs.writeFileSync(docxPath, 'MANUAL_EDIT_SENTINEL');
    const p3 = ApplyPackGenerator.writeApplyPack(wsPack, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: [], blockers: [] });
    assert.equal(fs.readFileSync(docxPath, 'utf8'), 'MANUAL_EDIT_SENTINEL');
    assert.ok(p3.blockers.some(b => /No verified CV artifact/i.test(b)));
  } finally {
    fs.rmSync(wsPack, { recursive: true, force: true });
  }

  // 6. ATS audit: swapped header titles mentioned in bullets FAIL; reversed dates FAIL; valid DOCX passes
  const goodDoc = {
    schemaVersion: '1.0',
    candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org', phone: '+966 50 555 0199', location: 'Riyadh, SA' } },
    summary: { text: 'Engineer.' },
    experience: [
      { employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', endDate: 'Present', bullets: [{ text: 'Previously Software Engineer mentor.' }] },
      { employer: 'Desert Labs', title: 'Software Engineer', startDate: '2019', endDate: '2022', bullets: [{ text: 'Reported to Senior Backend Engineer.' }] }
    ]
  };
  assert.equal((await runAtsRoundTrip(DocGenerator.generateCvDocx(goodDoc), goodDoc, { format: 'docx' })).readingOrderOk, true);
  const bulletSneak = {
    ...goodDoc,
    experience: [
      { ...goodDoc.experience[0], title: 'Software Engineer' },
      { ...goodDoc.experience[1], title: 'Senior Backend Engineer' }
    ]
  };
  const sneakRt = await runAtsRoundTrip(DocGenerator.generateCvDocx(bulletSneak), goodDoc, { format: 'docx' });
  assert.equal(sneakRt.readingOrderOk, false);
  const revDocx = DocGenerator.generateCvDocx({
    ...goodDoc,
    experience: [{ ...goodDoc.experience[0], startDate: '2022', endDate: '2019' }]
  });
  const revExpected = { ...goodDoc, experience: [{ ...goodDoc.experience[0], startDate: '2019', endDate: '2022' }] };
  const revRt = await runAtsRoundTrip(revDocx, revExpected, { format: 'docx' });
  assert.equal(revRt.readingOrderOk, false);

  // 7. Connectors: anchored regex blocks leaf value; single-word name "Ali" allows "Cloud specialist" & blocks "Ali engineer"
  assert.throws(() => assertZeroCandidatePii({ query: 'ProjectX' }, null, { denylist: ['/^ProjectX$/i'] }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.equal(assertZeroCandidatePii({ query: 'Cloud specialist' }, { candidate: { name: 'Ali' } }), true);
  assert.throws(() => assertZeroCandidatePii({ query: 'Ali engineer' }, { candidate: { name: 'Ali' } }), /CONNECTOR_PRIVACY_VIOLATION/);

  // 8. discover.js extracts canonical grouped skills & knockouts.excludedCompanies
  const dPrefs = extractDiscoveryPrefs({
    skills: { languages: ['Kotlin'], unconfirmed: [{ name: 'Rust', status: 'CONFIRM' }] },
    preferences: { knockouts: { excludedCompanies: ['NoGo Corp'] } }
  });
  assert.deepEqual(dPrefs.skills, ['Kotlin']);
  assert.deepEqual(dPrefs.excludedCompanies, ['NoGo Corp']);
});

test('Seal 07: empty dossier verify, strict dates, headline/contact/loc/category, no cred substring fallback, Arabic salary, storyBank/comp/multiline cache, combined AST+CL verify, hand-edit 3-step, HTML visible text/bdi/entities, connectors, Turbo cleanup', async () => {
  const { parseDraftTextToCvDocument } = require('../../lib/honest-cv/cv-document');
  const { BlindReviewPanel, buildBlindLlmReviewBrief } = require('../../lib/honest-cv/review-panel');
  const { computeEvalCacheKey, computeEvalProfileDigest } = require('../../lib/discovery/eval-cache');

  // 1. Empty dossier still rejects fabricated AST & [CONFIRM] skills (never skips or swallows GUARDRAIL_VIOLATION)
  const wsEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3d-empty-'));
  try {
    assert.throws(() => ApplyPackGenerator.writeApplyPack(wsEmpty, 'Acme', 'Eng', {
      dossier: { candidate: { name: 'Jordan Patel' }, employers: [], claims: [] },
      tailoredCv: {
        schemaVersion: '1.0',
        candidate: { name: 'Dr. Fake, PhD' },
        experience: [{ employer: 'NASA', title: 'CTO' }],
        skillGroups: [{ category: 'S', items: ['Magic [CONFIRM]'] }]
      },
      includeJson: true,
      blockers: []
    }), /GUARDRAIL_VIOLATION/);
  } finally {
    fs.rmSync(wsEmpty, { recursive: true, force: true });
  }
  assert.equal(normalizeTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: '' } }, { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'VP Eng', currentTitleStatus: 'CONFIRM' } }).candidate.headline, '');
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022-03 [CONFIRM]', isCurrent: true }] }, BASE_DOSSIER).passed, false);

  // 2. Strict date parser rejects unparseable/invalid/ambiguous text; parseDraftTextToCvDocument handles ISO & Arabic ranges
  const endedDossier = { ...BASE_DOSSIER, employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Engineer', startDate: '2022-03', endDate: '2024-06', isCurrent: false, status: 'VERIFIED' }] };
  for (const badStart of ['2022-13', '03/15', 'Mar Sep 2022', '01-2022', '01.2022', 'Spring 15', '２０１０', '15 yrs, promoted to VP']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Engineer', startDate: badStart, endDate: '2024-06' }] }, endedDossier).passed, false, `badStart=${badStart}`);
  }
  for (const badEnd of ['Ongoing', 'To date', 'Till date', 'Today', 'الآن', 'مستمر', 'حالياً', 'حتى الان', '12/30']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Engineer', startDate: '2022-03', endDate: badEnd }] }, endedDossier).passed, false, `badEnd=${badEnd}`);
  }
  const isoParsed = parseDraftTextToCvDocument('Jordan Patel\nExperience\nEngineer | Apex Cloud | 2019-09 - 2024-11\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(isoParsed.experience[0].startDate, '2019-09');
  assert.equal(isoParsed.experience[0].endDate, '2024-11');
  const arParsed = parseDraftTextToCvDocument('Jordan Patel\nExperience\nEngineer | Apex Cloud | ٢٠١٠ - ٢٠١٤\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(arParsed.experience[0].location, '');
  assert.match(arParsed.experience[0].startDate, /٢٠١٠/);

  // 3. Empty dossier name, compound C-suite, hyphenated VP, President, C.E.O., 1-char 'Z', contact/location/category
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Dr. Test User' } }, { candidate: {}, claims: [], employers: [] }).passed, false);
  const chiefAcc = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'Chief Accountant' }, employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Chief Accountant', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reported to the Technology Officer and Vice President and Chief Executive Officer.' }] };
  for (const h of ['Chief Technology Officer', 'Vice-President', 'President', 'C.E.O.', 'Z']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, chiefAcc).passed, false, `headline=${h}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', contact: { location: 'Riyadh | PhD (MIT)' } } }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', location: 'Palo Alto' }] }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'AWS Certified Solutions Architect Professional, PhD Stanford', items: ['Kubernetes'] }] }, BASE_DOSSIER).passed, false);

  // 4. Education/cert substring fallbacks REMOVED (no approval from negated/mentored/substring claims)
  const negDossier = { ...BASE_DOSSIER, degrees: [], certifications: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Did not earn PhD, mentored MBA students, coached CKAD holders, improved performance and systems.' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['PhD'] }, negDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['MBA'] }, negDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['MS'] }, negDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['CKA'] }, negDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['CKAD'] }, negDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['PE'] }, negDossier).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['PhD, MIT, 2015'] }, { candidate: { name: 'Jordan Patel' }, claims: [], employers: [] }).passed, false);

  // 5. Blind review scrubs & audits Arabic thousands separator ٬, space, dot, and ref_CLM-42
  for (const sal of ['SAR ٣٢٬٠٠٠', 'SAR 32 000', 'SAR 32.000']) {
    const br = buildBlindLlmReviewBrief({ title: 'Eng', requirementsText: 'Kubernetes' }, { type: 'cv', content: `Expecting ${sal} base. ref_CLM-42` }, { dossier: { candidate: { name: 'Jordan Patel', salaryFloor: { minimumBase: 32000 } }, claims: [{ id: 'CLM-42' }] } });
    assert.equal(br.draft.content.includes(sal), false, `Expected scrubbed: ${sal}`);
    assert.equal(br.draft.content.includes('CLM-42'), false);
  }
  assert.ok(BlindReviewPanel.evaluate({ title: 'Eng', requirementsText: 'Kubernetes' }, { type: 'cv', content: 'Delivered scalable APIs.' }, { dossier: { candidate: { salaryFloor: { minimumBase: 32000 } } } }));

  // 6. Eval cache: storyBank change, compensation change, multi-line vs single-line JD all distinct
  const sb1 = computeEvalProfileDigest({ ...BASE_DOSSIER, storyBank: [{ id: 's1', status: 'VERIFIED', title: 'A' }] });
  const sb2 = computeEvalProfileDigest({ ...BASE_DOSSIER, storyBank: [{ id: 's1', status: 'CONFIRM', title: 'A' }] });
  assert.notEqual(sb1, sb2);
  const kc1 = computeEvalCacheKey({ jdText: 'Requirements\n- Kubernetes', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1', salaryMax: 12000 }, profileDigest: 'p', prefsDigest: 'r' });
  const kc2 = computeEvalCacheKey({ jdText: 'Requirements\n- Kubernetes', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1', salaryMax: 50000 }, profileDigest: 'p', prefsDigest: 'r' });
  const kc3 = computeEvalCacheKey({ jdText: 'Requirements - Kubernetes', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1', salaryMax: 12000 }, profileDigest: 'p', prefsDigest: 'r' });
  assert.notEqual(kc1.key, kc2.key);
  assert.notEqual(kc1.key, kc3.key);

  // 7. MCP combined AST+CL verify stamps combined hash; mutated-dossier snapDraft.clText blocks apply-pack
  const wsComb = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3d-comb-'));
  try {
    fs.writeFileSync(path.join(wsComb, 'dossier.json'), JSON.stringify(BASE_DOSSIER), 'utf8');
    const mcp = new McpServer({ workspace: wsComb });
    const okAst = { schemaVersion: '1.0', candidate: { name: 'Jordan Patel', headline: 'Senior Backend Engineer' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', isCurrent: true, bullets: [{ text: 'Reduced payment API latency by 20% across Kubernetes clusters [C-01].', claimIds: ['C-01'] }] }] };
    const okCl = 'Dear team, I reduced payment API latency by 20% [C-01].';
    await mcp.callTool('crew_record_event', { type: 'JOB_DISCOVERED', payload: { id: 'jc', title: 'Eng', company: 'Acme', url: 'https://example.com/jc' } });
    await mcp.callTool('crew_record_event', { type: 'DRAFT_GENERATED', payload: { jobId: 'jc', tailoredCv: okAst, clText: okCl } });
    const onlyAst = await mcp.callTool('crew_verify_draft', { job_id: 'jc', draft_path: JSON.stringify(okAst) });
    assert.notEqual(onlyAst.draftHash, computeDraftHash('', okCl, okAst));
    const both = await mcp.callTool('crew_verify_draft', { job_id: 'jc', draft_path: JSON.stringify(okAst), cover_letter_text: okCl });
    assert.equal(both.passed, true);
    assert.equal(both.draftHash, computeDraftHash('', okCl, okAst));
    // Mutate dossier so snapDraft.clText fails re-verification -> apply-pack must block
    const mutDossier = { ...BASE_DOSSIER, claims: BASE_DOSSIER.claims.map(c => c.id === 'C-01' ? { ...c, status: 'CONFIRM' } : c) };
    fs.writeFileSync(path.join(wsComb, 'dossier.json'), JSON.stringify(mutDossier), 'utf8');
    await assert.rejects(() => mcp.callTool('crew_apply_pack', { job_id: 'jc' }), /GUARDRAIL_VIOLATION|failed/i);
  } finally {
    fs.rmSync(wsComb, { recursive: true, force: true });
  }

  // 8. Hand-edited CV survives 3-step rebuild (build -> edit -> rebuild same -> rebuild claimsUsed: [])
  const wsHand = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3d-hand-'));
  try {
    const p1 = ApplyPackGenerator.writeApplyPack(wsHand, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    const docxFile = path.join(p1.dir, p1.artifacts.cvDocx);
    fs.writeFileSync(docxFile, 'USER_HAND_EDIT_3STEP');
    ApplyPackGenerator.writeApplyPack(wsHand, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    const p3 = ApplyPackGenerator.writeApplyPack(wsHand, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: [], blockers: [] });
    assert.equal(fs.readFileSync(docxFile, 'utf8'), 'USER_HAND_EDIT_3STEP');
    assert.ok(p3.blockers.some(b => /No verified CV artifact/i.test(b)));
  } finally {
    fs.rmSync(wsHand, { recursive: true, force: true });
  }

  // 9. ATS HTML round-trip: Arabic <bdi> & "McKinsey & Company" PASS; empty HTML, <li> bullet-only, single-line reversed dates FAIL
  const arHtmlDoc = {
    language: 'ar',
    candidate: { name: 'خالد المنصور', email: 'k@example.org', phone: '+966 50 555 0199', location: 'الرياض، السعودية' },
    employers: [{ name: 'سحابة القمة', title: 'مدير الهندسة', startYear: 2022, endYear: 2024 }],
    claims: [{ id: 'C-01', text: 'قيادة الفرق.' }]
  };
  const arHtmlRt = await runAtsRoundTrip(Buffer.from(DocGenerator.generateCvHtml(arHtmlDoc, { template: 'arabic-rtl', language: 'ar' }), 'utf8'), arHtmlDoc, { format: 'html' });
  assert.equal(arHtmlRt.allCriticalRecalled, true);
  const ampDoc = {
    candidate: { name: 'Jordan Patel', email: 'jordan@example.org', phone: '+966 50 555 0199', location: 'Riyadh, SA' },
    employers: [{ name: 'McKinsey & Company', title: 'VP, R&D', startYear: 2020, endYear: 2024 }],
    claims: [{ id: 'C-01', text: 'Led teams.' }]
  };
  const ampRt = await runAtsRoundTrip(Buffer.from(DocGenerator.generateCvHtml(ampDoc), 'utf8'), ampDoc, { format: 'html' });
  assert.equal(ampRt.allCriticalRecalled, true);
  const emptyHtmlRt = await runAtsRoundTrip(Buffer.from('<!DOCTYPE html><html><head><title>Jordan Patel</title></head><body><!-- Jordan Patel --></body></html>', 'utf8'), ampDoc, { format: 'html' });
  assert.equal(emptyHtmlRt.readable, false);
  const liOnlyHtml = '<p>Jordan Patel</p><p>jordan@example.org +966 50 555 0199 Riyadh, SA</p><p>First Co | Alpha Role | 2010 - 2015</p><ul><li>Desert Labs | Software Engineer | 2019 - 2022</li></ul>';
  const liExp = { candidate: ampDoc.candidate, experience: [{ employer: 'First Co', title: 'Alpha Role', startDate: '2010', endDate: '2015' }, { employer: 'Desert Labs', title: 'Software Engineer', startDate: '2019', endDate: '2022' }] };
  assert.equal((await runAtsRoundTrip(Buffer.from(liOnlyHtml, 'utf8'), liExp, { format: 'html' })).readingOrderOk, false);
  const oneLineRev = 'Jordan Patel jordan@example.org Apex Cloud Senior Backend Engineer 2022 - 2019';
  assert.equal((await runAtsRoundTrip(Buffer.from(oneLineRev, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false);

  // 10. Connectors block Arabic-Indic phone, 2-char names 'Li'/'مي' (allow 'Linux'), and sticky /y regex
  assert.throws(() => assertZeroCandidatePii({ query: 'call +٩٦٦٥٥٥١٢٣٤٥٦' }, { candidate: { phone: '+966 55 512 3456' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Li engineer' }, { candidate: { name: 'Li' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'مهندس مي' }, { candidate: { name: 'مي' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.equal(assertZeroCandidatePii({ query: 'Linux engineer' }, { candidate: { name: 'Li' } }), true);
  assert.throws(() => assertZeroCandidatePii({ query: 'alpha secret beta' }, null, { denylist: ['/secret/y'] }), /CONNECTOR_PRIVACY_VIOLATION/);
});

test('Seal 08: hand-edited CV blocks readiness, currentTitleStatus quarantine, calendar dates/endDate, phone/loc/chief/cred/skills, C/A+ plus-preservation, decimal/full-width salary, closingDate/comparisons cache, 3-field MCP guard, hidden HTML/li<p>/single-line borrow, NFC/newline connectors', async () => {
  const { parseDraftTextToCvDocument } = require('../../lib/honest-cv/cv-document');
  const { extractDocxOoxmlText } = require('../../lib/honest-cv/ats-audit');
  const { buildBlindLlmReviewBrief } = require('../../lib/honest-cv/review-panel');
  const { computeEvalCacheKey } = require('../../lib/discovery/eval-cache');

  // 1. Hand-edited CV kept on rebuild BLOCKS readiness while preserving file; currentTitleStatus quarantined in screening & DOCX
  const wsKeep = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3e-keep-'));
  try {
    const p1 = ApplyPackGenerator.writeApplyPack(wsKeep, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    const docxFile = path.join(p1.dir, p1.artifacts.cvDocx);
    fs.writeFileSync(docxFile, 'MANUAL_UNVERIFIED_CV');
    const p2 = ApplyPackGenerator.writeApplyPack(wsKeep, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    assert.equal(fs.readFileSync(docxFile, 'utf8'), 'MANUAL_UNVERIFIED_CV');
    assert.ok(p2.blockers.some(b => /unverified manual\/external edits/i.test(b)));
    const qD = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'VP Engineering', currentTitleStatus: 'CONFIRM' } };
    const ans = ApplyPackGenerator.generateScreeningAnswers(qD, { title: 'Eng', company: 'Acme' });
    assert.ok(typeof ans.customMotivation === 'string' && ans.customMotivation.length > 0);
    assert.equal(ans.customMotivation.includes('VP Engineering'), false);
    const subsetDocx = extractDocxOoxmlText(DocGenerator.generateCvDocx({ ...qD, claims: [BASE_DOSSIER.claims[0]] }));
    assert.equal(subsetDocx.includes('VP Engineering'), false);
  } finally {
    fs.rmSync(wsKeep, { recursive: true, force: true });
  }

  // 2. Calendar dates, non-erased [CONFIRM] endDate when isCurrent:true, pipe/en-dash header, trailing [CONFIRM], حالياً, النعيرية
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022-02-31', isCurrent: true }] }, { ...BASE_DOSSIER, employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022-02', isCurrent: true, status: 'VERIFIED' }] }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022-03', endDate: '2024-06 [CONFIRM]', isCurrent: true }] }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', endDate: 'حالياً', isCurrent: true }] }, BASE_DOSSIER).passed, true);
  const enDash = parseDraftTextToCvDocument('Jordan Patel\nExperience\nSenior Backend Engineer | Apex Cloud | 2022-03 – 2024-06\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(enDash.experience[0].startDate, '2022-03');
  assert.equal(enDash.experience[0].endDate, '2024-06');
  const trailConfirm = parseDraftTextToCvDocument('Jordan Patel\nExperience\nSenior Backend Engineer | Apex Cloud | 2022-03 - 2024-06 - [CONFIRM]\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.match(trailConfirm.experience[0].endDate, /\[CONFIRM\]/);
  const cityParsed = parseDraftTextToCvDocument('Jordan Patel\nExperience\nSenior Backend Engineer | Apex Cloud | النعيرية | 2022 - Present\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(cityParsed.experience[0].location, 'النعيرية');

  // 3. Phone injection, employer-less location, generic Chief...Officer, CISO!=CIO, Managing Partner, headline/skill/category credentials
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', contact: { phone: '+966 50 555 0199 | PhD, MIT' } } }, BASE_DOSSIER).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ location: 'Harvard MBA, PMP' }] }, BASE_DOSSIER).passed, false);
  const cisoD = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'Chief Information Security Officer' }, employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Chief Information Security Officer', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reported to Chief Marketing Officer and Managing Partner; mentored PhD and MBA interns.' }] };
  for (const h of ['Chief Information Officer', 'Chief Marketing Officer', 'Managing Partner', 'Chief Information Security Officer, PhD']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, cisoD).passed, false, `headline=${h}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Core', items: ['PhD'] }] }, cisoD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Core', items: ['Rust'] }] }, { candidate: { name: 'Jordan Patel' } }).passed, false);
  for (const cat of ['CKAD', 'C.E.O.', 'M.B.A.', '٥٠٪', '٢٠ سنة', 'CPA Licensed', 'Top Secret Clearance', 'دكتوراه']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: cat, items: ['Kubernetes'] }] }, BASE_DOSSIER).passed, false, `category=${cat}`);
  }

  // 4. Preserved +/# in education & certifications
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['CompTIA A++'] }, { ...BASE_DOSSIER, certifications: [{ name: 'CompTIA A+', year: 2023, status: 'VERIFIED' }] }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['Programming in C++, Example U, 2018'] }, { ...BASE_DOSSIER, degrees: [{ degree: 'Programming in C', institution: 'Example U', year: 2018, status: 'VERIFIED' }] }).passed, false);

  // 5. Blind review: decimal/full-width/apostrophe salary & bracketed [CLM-42] vs ref_CLM-42
  for (const [minB, txt] of [[32000.5, 'SAR 32,000.50'], [32000, 'SAR ３２０００'], [32000, 'SAR 32’000']]) {
    const b = buildBlindLlmReviewBrief({ title: 'Eng', requirementsText: 'Kubernetes' }, { type: 'cv', content: `Seeking ${txt}. ref_CLM-42` }, { dossier: { candidate: { name: 'Jordan Patel', salaryFloor: { minimumBase: minB } }, claims: [{ id: '[CLM-42]' }] } });
    assert.equal(b.draft.content.includes(txt), false, `salary=${txt}`);
    assert.equal(b.draft.content.includes('CLM-42'), false);
  }

  // 6. Eval cache: closingDate invalidation & comparison operator preservation
  const cmp1 = computeEvalCacheKey({ jdText: 'Requirements\n- Latency < 30ms\n- Java required\n- Throughput > 200', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1', closingDate: '2027-01-14' }, profileDigest: 'p', prefsDigest: 'r' });
  const cmp2 = computeEvalCacheKey({ jdText: 'Requirements\n- Latency < 30ms\n- Python required\n- Throughput > 200', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1', closingDate: '2027-01-14' }, profileDigest: 'p', prefsDigest: 'r' });
  const cmp3 = computeEvalCacheKey({ jdText: 'Requirements\n- Latency < 30ms\n- Java required\n- Throughput > 200', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1', closingDate: '2027-01-02' }, profileDigest: 'p', prefsDigest: 'r' });
  assert.notEqual(cmp1.key, cmp2.key);
  assert.notEqual(cmp1.key, cmp3.key);

  // 7. MCP 3-field draft (tailoredCv + clText + unchecked cvText) refuses stamping combined 3-field hash
  const ws3 = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3e-3f-'));
  try {
    fs.writeFileSync(path.join(ws3, 'dossier.json'), JSON.stringify(BASE_DOSSIER), 'utf8');
    const mcp = new McpServer({ workspace: ws3 });
    const okAst = { schemaVersion: '1.0', candidate: { name: 'Jordan Patel', headline: 'Senior Backend Engineer' }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', isCurrent: true, bullets: [{ text: 'Reduced payment API latency by 20% across Kubernetes clusters [C-01].', claimIds: ['C-01'] }] }] };
    const okCl = 'Dear team, I reduced payment API latency by 20% [C-01].';
    await mcp.callTool('crew_record_event', { type: 'JOB_DISCOVERED', payload: { id: 'j3', title: 'Eng', company: 'Acme', url: 'https://example.com/j3' } });
    await mcp.callTool('crew_record_event', { type: 'DRAFT_GENERATED', payload: { jobId: 'j3', tailoredCv: okAst, clText: okCl, cvText: 'Unchecked [CONFIRM]' } });
    const ver = await mcp.callTool('crew_verify_draft', { job_id: 'j3', draft_path: JSON.stringify(okAst), cover_letter_text: okCl });
    assert.notEqual(ver.draftHash, computeDraftHash('Unchecked [CONFIRM]', okCl, okAst));
  } finally {
    fs.rmSync(ws3, { recursive: true, force: true });
  }

  // 8. ATS HTML hidden/display:none strip, <li><p>, single <li> bullet-only, single-line borrow, single-pass entity decode
  const hiddenHtml = '<div hidden>Jordan Patel</div><span style="display:none">jordan@example.org</span><div style="visibility:hidden">Apex Cloud</div>';
  assert.equal((await runAtsRoundTrip(Buffer.from(hiddenHtml, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Apex Cloud', title: 'Eng' }] }, { format: 'html' })).readable, false);
  const liPHtml = '<p>Jordan Patel</p><p>jordan@example.org</p><ul><li><p>Apex Cloud Senior Backend Engineer 2022 - 2024</p></li></ul>';
  assert.equal((await runAtsRoundTrip(Buffer.from(liPHtml, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Apex Cloud', title: 'Senior Backend Engineer', startDate: '2022', endDate: '2024' }] }, { format: 'html' })).readingOrderOk, false);
  const singleLi = '<ul><li>Jordan Patel jordan@example.org Apex Cloud Engineer 2022 - 2024</li></ul>';
  assert.equal((await runAtsRoundTrip(Buffer.from(singleLi, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Apex Cloud', title: 'Engineer', startDate: '2022', endDate: '2024' }] }, { format: 'html' })).readingOrderOk, false);
  const borrowTxt = 'Jordan Patel jordan@example.org FirstCo Analyst 2010 - 2019 Acme Engineer 2022 - 2019';
  assert.equal((await runAtsRoundTrip(Buffer.from(borrowTxt, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'FirstCo', title: 'Analyst', startDate: '2010', endDate: '2019' }, { employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false);
  assert.equal((await runAtsRoundTrip(Buffer.from('<p>&amp;lt;</p>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).extractedText, '&lt;');

  // 9. Connectors NFC decomposed name & newline-delimited leaf values
  assert.throws(() => assertZeroCandidatePii({ query: 'Engineer Li\u0301' }, { candidate: { name: 'Lí' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'jobs\nJordan\nPatel' }, { candidate: { name: 'Jordan Patel' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Engineer\nLi' }, { candidate: { name: 'Li' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'مهندس\nمي' }, { candidate: { name: 'مي' } }), /CONNECTOR_PRIVACY_VIOLATION/);
});

test('Seal 09: depth-aware hidden HTML, non-borrowing single-line ATS, dotted/spelled-out credentials, Chief...Officer, Managing Partner, 2-line/em-dash/CONFIRM headers, full-width/Arabic salary & phone, non-string draft guard, explicit artifacts block, currentTitleStatus quarantine, HTML allowlist & intraday deadline bucket, Unicode/Turkish connector scrubbing, unified closed-job filter', async () => {
  const { parseDraftTextToCvDocument } = require('../../lib/honest-cv/cv-document');
  const { CandidateScrubber, BlindReviewContextBuilder } = require('../../lib/honest-cv/review-panel');
  const { computeDeadlineBucket, computeEvalCacheKey } = require('../../lib/discovery/eval-cache');
  const { runBm25Funnel } = require('../../lib/discovery/bm25-funnel');
  const { draftApplicationEmail } = require('../../lib/crew/email-and-pitch');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { publicDossierView } = require('../../lib/command-center/exporter');
  const { getEffectiveDraftHash } = require('../../lib/guardrails/readiness');
  const { reduceEvents } = require('../../lib/ledger/reducer');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');

  // 1. Depth-aware hidden HTML + non-borrowing single-line fallback + valid single-line pass
  const nestedHidden = '<div hidden><div>x</div>Jordan Patel</div><p>Visible Engineer</p><div style=display:none>jordan@example.org</div>';
  const nestedRes = await runAtsRoundTrip(Buffer.from(nestedHidden, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } } }, { format: 'html' });
  assert.equal(nestedRes.extractedText.includes('Jordan Patel'), false);
  assert.equal(nestedRes.extractedText.includes('jordan@example.org'), false);
  assert.equal(nestedRes.extractedText.includes('Visible Engineer'), true);

  const safeHiddenClasses = '<div class="overflow-hidden" style="overflow:hidden" aria-hidden="false" data-hidden="1" title="no hidden fees"><p>Jordan Patel</p><p>jordan@example.org</p></div>';
  const safeRes = await runAtsRoundTrip(Buffer.from(safeHiddenClasses, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } } }, { format: 'html' });
  assert.equal(safeRes.extractedText.includes('Jordan Patel'), true);
  assert.equal(safeRes.extractedText.includes('jordan@example.org'), true);

  const singleLineBorrow = 'Jordan Patel jordan@example.org FirstCo Analyst 2010 - 2019 Acme 2019 - 2022';
  assert.equal((await runAtsRoundTrip(Buffer.from(singleLineBorrow, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'FirstCo', title: 'Analyst', startDate: '2010', endDate: '2019' }, { employer: 'Acme', title: 'Analyst', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false);
  const singleLineValid = 'Jordan Patel jordan@example.org Analyst FirstCo 2010 - 2019 Engineer Acme 2019 - 2022';
  assert.equal((await runAtsRoundTrip(Buffer.from(singleLineValid, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'FirstCo', title: 'Analyst', startDate: '2010', endDate: '2019' }, { employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, true);

  // 2. Dotted/spelled-out degrees, multi-word creds, skills:['PMP'] blocked, Arabic exec rank, Chief...Officer, Managing Partner
  const credD = {
    ...BASE_DOSSIER,
    skills: ['Kubernetes', 'PMP', 'LLM'],
    degrees: [],
    certifications: [],
    employers: [{ id: 'e1', name: 'Apex Cloud', title: 'HR Business Partner', startDate: '2022-03', isCurrent: true, status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Managing client accounts and revenue growth, information security risk, and AWS certified teams.' }]
  };
  for (const h of [
    'Ph.D. Engineer',
    'D.Phil. Engineer',
    'LL.M. Counsel',
    'Bachelor of Science Engineer',
    'Master of Business Administration',
    'Yale Graduate',
    'Top Secret Engineer',
    'Chartered Accountant',
    'AWS Certified Engineer',
    'Solutions Architect',
    'Managing Partner',
    'Chief Revenue & Growth Officer',
    'Chief Marketing/Technology Officer',
    'Chief Global Information Security Risk Officer',
    'Chief Développement Officer',
    'Chief Revenue_Officer',
    'مدير تنفيذي'
  ]) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, credD).passed, false, `headline=${h}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Core', items: ['PMP'] }] }, credD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Core', items: ['Ph.D.'] }] }, credD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'PMP', items: ['Kubernetes'] }] }, credD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'AI', items: ['LLM'] }] }, credD).passed, true);
  // Verified Solutions Architect title holder keeps headline access
  const saD = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'Solutions Architect' }, employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Solutions Architect', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Solutions Architect' } }, saD).passed, true);

  // 2b. Experience header parsing: trailing | [CONFIRM], 2-line header over prefilled employer dates, em-dash preserving en-dash
  const pTrail = parseDraftTextToCvDocument('Jordan Patel\nExperience\nSenior Backend Engineer | Apex Cloud | Riyadh | 2022-03 – 2024-06 | [CONFIRM]\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.match(pTrail.experience[0].endDate, /\[CONFIRM\]/);
  const pTwoLine = parseDraftTextToCvDocument('Jordan Patel\nExperience\nSenior Backend Engineer | Apex Cloud\nRiyadh, SA | 2021 - 2023\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(pTwoLine.experience[0].startDate, '2021');
  assert.equal(pTwoLine.experience[0].endDate, '2023');
  assert.equal(pTwoLine.experience[0].location, 'Riyadh, SA');
  const pEmDash = parseDraftTextToCvDocument('Jordan Patel\nExperience\nSenior Backend Engineer — Apex Cloud — 2022-03 – 2024-06\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(pEmDash.experience[0].startDate, '2022-03');
  assert.equal(pEmDash.experience[0].endDate, '2024-06');

  // 3. Review panel: full-width & Arabic decimal salary + string .50/.00 + full-width phone
  for (const [minB, txt] of [['32000.50', '32,000.5'], ['32000.00', '32,000'], ['٣٢٠٠٠٫٥', '32,000.50'], [32000.5, '３２，０００．５０']]) {
    const scrub = CandidateScrubber.scrubAll(`Target ${txt} call ＋９６６ ５０ ５５５ ０１９９`, { candidate: { name: 'Jordan Patel', salaryFloor: { minimumBase: minB } } });
    assert.equal(scrub.includes(txt), false, `salary=${minB}/${txt}`);
    assert.equal(scrub.includes('５５５'), false, 'full-width phone must be scrubbed');
    const payload = BlindReviewContextBuilder.buildReviewPayload({ title: 'Eng', company: 'Acme', requirementsText: 'Kubernetes' }, { type: 'cv', content: `Target ${txt}` }, { dossier: { candidate: { name: 'Jordan Patel', salaryFloor: { minimumBase: minB } } } });
    assert.equal(BlindReviewContextBuilder.auditIsolation(payload, { candidate: { name: 'Jordan Patel', salaryFloor: { minimumBase: minB } } }).isolated, true);
  }

  // 4. Non-string cvText/clText rejected via MCP and handled safely in reducer/readiness/toolVerifyDraft
  const wsNs = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3f-ns-'));
  try {
    fs.writeFileSync(path.join(wsNs, 'dossier.json'), JSON.stringify(BASE_DOSSIER), 'utf8');
    const mcp = new McpServer({ workspace: wsNs });
    await mcp.callTool('crew_record_event', { type: 'JOB_DISCOVERED', payload: { id: 'jns', title: 'Eng', company: 'Acme', url: 'https://example.com/jns' } });
    await assert.rejects(
      () => mcp.callTool('crew_record_event', { type: 'DRAFT_GENERATED', payload: { jobId: 'jns', cvText: ['[CONFIRM]'] } }),
      /GUARDRAIL_VIOLATION/
    );
    const reduced = reduceEvents([{ event: 'DRAFT_GENERATED', timestamp: '2026-01-01T00:00:00Z', payload: { jobId: 'jns', cvText: ['[CONFIRM]'] } }], { jobs: {}, applications: {} });
    assert.equal(typeof reduced.applications.jns.draft.cvText, 'string');
    assert.ok(getEffectiveDraftHash(reduced.applications.jns));
  } finally {
    fs.rmSync(wsNs, { recursive: true, force: true });
  }

  // 5. Explicit packData.artifacts with unverified CV bytes blocks readiness (cover letter stays untouched)
  const wsArt = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3f-art-'));
  try {
    const appDir = path.join(wsArt, 'applications', 'Acme_Eng');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'CV_Acme_Eng.docx'), 'TAMPERED_CV');
    const pArt = ApplyPackGenerator.writeApplyPack(wsArt, 'Acme', 'Eng', {
      dossier: BASE_DOSSIER,
      claimsUsed: ['C-01'],
      artifacts: { cvDocx: 'CV_Acme_Eng.docx' },
      blockers: []
    });
    assert.ok(pArt.blockers.some(b => /explicit artifacts/i.test(b)));
  } finally {
    fs.rmSync(wsArt, { recursive: true, force: true });
  }

  // 6. currentTitleStatus quarantine across email-and-pitch, outreach, verify-claims, exporter
  const { computeDashboardExtras } = require('../../lib/command-center/exporter');
  const qTitle = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'CTO', currentTitleStatus: 'CONFIRM' } };
  const emailRes = draftApplicationEmail({ dossier: qTitle, job: { title: 'Eng', company: 'Acme' } });
  assert.equal(String(emailRes.body || '').includes('CTO'), false);
  const outreachRes = OutreachGenerator.generateOutreach({ persona: 'HIRING_MANAGER', jobRecord: { title: 'Eng', company: 'Acme' }, dossier: qTitle });
  assert.ok(typeof outreachRes.message === 'string' && outreachRes.message.length > 0);
  assert.equal(outreachRes.message.includes('CTO'), false);
  const vcRes = ClaimVerifier.verifyDraft(qTitle, 'As CTO, I reduced payment API latency by 20% [C-01].', { claimIds: ['C-01'] });
  assert.equal(vcRes.passed, false);
  assert.equal(publicDossierView(qTitle).candidate.currentTitle, '');
  assert.equal(computeDashboardExtras({ jobs: {}, applications: {} }, qTitle).profileSync.candidateTitle, '');

  // 7. Eval cache HTML allowlist preserves prose comparisons + intraday deadline bucket
  const cmpA = computeEvalCacheKey({ jdText: 'Latency <budget and > 50k throughput', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1' }, profileDigest: 'p', prefsDigest: 'r' });
  const cmpB = computeEvalCacheKey({ jdText: 'Latency throughput', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1' }, profileDigest: 'p', prefsDigest: 'r' });
  assert.notEqual(cmpA.key, cmpB.key);
  const d1 = computeDeadlineBucket('2027-01-02T12:00:00Z', Date.parse('2027-01-02T11:00:00Z'));
  const d2 = computeDeadlineBucket('2027-01-02T12:00:00Z', Date.parse('2027-01-02T13:00:00Z'));
  assert.notEqual(d1, d2);
  assert.equal(d2, 'expired');

  // 8. Connectors Unicode normalization: full-width, zero-width, decomposed, Turkish dotted İ
  assert.throws(() => assertZeroCandidatePii({ query: 'Ｊｏｒｄａｎ Ｐａｔｅｌ' }, { candidate: { name: 'Jordan Patel' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Jor\u200bdan Patel' }, { candidate: { name: 'Jordan Patel' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'ipek ince' }, { candidate: { name: 'İpek İnce' } }), /CONNECTOR_PRIVACY_VIOLATION/);

  // 9. BM25 funnel & discover fallback unified closed-job filter
  const bmRes = await runBm25Funnel([
    { id: 'closed-status', title: 'Backend Engineer', company: 'Acme', url: 'https://x/1', status: 'closed' },
    { id: 'explicit-closed', title: 'Backend Engineer', company: 'Acme', url: 'https://x/2', explicitlyClosed: true },
    { id: 'open-old', title: 'Backend Engineer', company: 'Acme', url: 'https://x/3', postedAgeDays: 400 }
  ], { titles: ['Backend Engineer'] });
  assert.deepEqual(bmRes.selected.map(s => s.job.id), ['open-old']);
  const discoverSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'cli', 'commands', 'discover.js'), 'utf8');
  assert.match(discoverSrc, /c\.explicitlyClosed\s*!==\s*true/);
  assert.match(discoverSrc, /c\.isOpen\s*!==\s*false/);
  assert.match(discoverSrc, /toLowerCase\(\)\s*!==\s*'closed'/);
});

test('Seal 10: HTML entity/quote/void/bullet-prose ATS, Arabic exec ranks, Chief ReDoS & punctuation, degree field & AWS SA gates, verified LL.M./MBA, 2-line CONFIRM & all-en-dash, Unicode phone, legacy non-string readiness & safe coercion, missing/stale explicit artifacts, json-resume/dossier/outreach/Director quarantine, strict HTML allowlist & deadline precedence, U+034F/split-ZW/dotless-i/CJK connectors, BM25 closed-before-dedup & unconditional sweep filter', async () => {
  const { parseDraftTextToCvDocument } = require('../../lib/honest-cv/cv-document');
  const { CandidateScrubber, buildBlindLlmReviewBrief } = require('../../lib/honest-cv/review-panel');
  const { evaluateApplicationReadiness, computeCvTextHash } = require('../../lib/guardrails/readiness');
  const { reduceEvents } = require('../../lib/ledger/reducer');
  const { exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { computeEvalCacheKey, resolveEffectiveDeadline } = require('../../lib/discovery/eval-cache');
  const { runBm25Funnel } = require('../../lib/discovery/bm25-funnel');

  // 1. ATS HTML entity-encoded style, CSS comment, quote '>', HTML5 non-void <div/>, stray '<', bullet-prose title borrow
  const atsCases = [
    ['<p style="display&#58;none">Jordan Patel</p><p>Public</p>', 'Jordan Patel', false],
    ['<p style="/**/display:none">Jordan Patel</p><p>Public</p>', 'Jordan Patel', false],
    ['<div title="x > Jordan Patel">Visible</div>', 'Jordan Patel', false],
    ['<div hidden data-url=https://example.org/>Jordan Patel</div>', 'Jordan Patel', false],
    ['<div hidden><div/>x</div>Jordan Patel</div>', 'Jordan Patel', false],
    ['<p>5 < 6 it\'s</p><div hidden>Jordan Patel</div>', 'Jordan Patel', false]
  ];
  for (const [html, needle, expected] of atsCases) {
    const r = await runAtsRoundTrip(Buffer.from(html, 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' });
    assert.equal(r.extractedText.includes(needle), expected, `html=${html}`);
  }
  const bulletBorrow = 'Jordan Patel jordan@example.org FirstCo 2010 - 2019 • Built a dashboard for Analyst teams Acme Engineer 2019 - 2022';
  assert.equal((await runAtsRoundTrip(Buffer.from(bulletBorrow, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'FirstCo', title: 'Analyst', startDate: '2010', endDate: '2019' }, { employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false);

  // 2. Arabic exec ranks pass when verified; Chief ReDoS < 100ms; Chief punctuation/parens & Managing_Partner; degree field & AWS SA; verified LL.M./MBA; 2-line CONFIRM & all-en-dash
  for (const arTitle of ['الرئيس التنفيذي', 'مدير تنفيذي', 'رئيس التقنية', 'نائب الرئيس', 'مدير عام', 'مدير إدارة']) {
    const arD = { candidate: { name: 'خالد المنصور', currentTitle: arTitle }, employers: [{ id: 'e1', name: 'شركة مثال', title: arTitle, status: 'VERIFIED' }], claims: [] };
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'خالد المنصور', headline: arTitle } }, arD).passed, true, `arTitle=${arTitle}`);
  }
  const ctoLongD = { candidate: { name: 'Jordan Patel', currentTitle: 'Chief Technology Officer' }, skills: ['Cloud', 'Infrastructure', 'Kubernetes', 'Platform', 'AWS', 'Customer', 'Growth', 'Revenue'], employers: [{ id: 'e1', name: 'Apex', title: 'Chief Technology Officer', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Led revenue and officer strategy.' }] };
  const t0 = Date.now();
  const ctoLongRes = verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Chief Technology Officer, Cloud Infrastructure and Kubernetes Platform' } }, ctoLongD);
  assert.ok(Date.now() - t0 < 200, 'chiefOfficerRe must be linear (no ReDoS)');
  assert.equal(ctoLongRes.passed, true);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Chief. Revenue. Officer' } }, ctoLongD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Chief Customer (Growth) Officer' } }, ctoLongD).passed, false);
  const hrD = { candidate: { name: 'Jordan Patel', currentTitle: 'HR Business Partner' }, skills: ['managing'], employers: [{ id: 'e1', name: 'Apex', title: 'HR Business Partner', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Managing_Partner' } }, hrD).passed, false);
  const baD = { candidate: { name: 'Jordan Patel' }, degrees: [{ degree: 'Bachelor of Arts', status: 'VERIFIED' }], certifications: [{ name: 'AWS Certified Cloud Practitioner', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Edu', items: ['Bachelor of Science'] }] }, baD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Cloud', items: ['AWS Certified Solutions Architect'] }] }, baD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Cloud', items: ['AWS Certified Cloud Practitioner'] }] }, baD).passed, true);
  const llmD = { candidate: { name: 'Jordan Patel' }, degrees: [{ degree: 'LL.M.', status: 'VERIFIED' }, { degree: 'Master of Business Administration', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'LL.M.' } }, llmD).passed, true);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Master of Business Administration' } }, llmD).passed, true);
  const twoLineConfirm = parseDraftTextToCvDocument('Jordan Patel\nExperience\nEngineer | Apex Cloud | [CONFIRM]\nRemote | 2022 - 2024\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.match(`${twoLineConfirm.experience[0].location} ${twoLineConfirm.experience[0].endDate}`, /\[CONFIRM\]/);
  const allEnDash = parseDraftTextToCvDocument('Jordan Patel\nExperience\nEngineer – Apex Cloud – 2022 – 2024\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.equal(allEnDash.experience[0].startDate, '2022');
  assert.equal(allEnDash.experience[0].endDate, '2024');

  // 3. Full-width & Unicode minus phone scrubbing
  for (const ph of ['＋９６６－５０－５５５－０１９９', '+966\u221250\u2212555\u22120199']) {
    const scrubbed = CandidateScrubber.scrubAll(`Call ${ph} today`, { candidate: { name: 'Jordan Patel' } });
    assert.equal(scrubbed.includes('555') || scrubbed.includes('５５５'), false, `phone=${ph}`);
    const brief = buildBlindLlmReviewBrief({ title: 'Eng', requirementsText: 'Node' }, { type: 'cv', content: `Call ${ph} today` }, { dossier: { candidate: { name: 'Jordan Patel' } } });
    assert.equal(brief.draft.content.includes('555') || brief.draft.content.includes('５５５'), false);
  }

  // 4. Legacy non-string clText readiness rejection & non-throwing reducer coercion
  const legacySnap = {
    jobs: {},
    applications: {
      jleg: {
        jobId: 'jleg',
        draft: { cvText: 'verified cv', clText: ['[CONFIRM]'] },
        verification: { passed: true, violationsCount: 0, violations: [], draftHash: computeCvTextHash('verified cv') },
        review: { verdict: 'APPROVE', draftHash: computeCvTextHash('verified cv') }
      }
    }
  };
  assert.equal(evaluateApplicationReadiness(legacySnap, 'jleg').ok, false);
  const badToStr = reduceEvents([{ event: 'DRAFT_GENERATED', timestamp: '2026-01-01T00:00:00Z', payload: { jobId: 'jb', clText: { toString: 'x' } } }], { jobs: {}, applications: {} });
  assert.equal(typeof badToStr.applications.jb.draft.clText, 'string');

  // 5. Explicit packData.artifacts: missing, empty, and stale revision all block readiness
  const wsStale = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3g-art-'));
  try {
    const pMissing = ApplyPackGenerator.writeApplyPack(wsStale, 'Acme', 'Eng', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], artifacts: { cvDocx: 'Missing.docx' }, blockers: [] });
    assert.ok(pMissing.blockers.length > 0);
    const pEmpty = ApplyPackGenerator.writeApplyPack(wsStale, 'Acme', 'Eng2', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], artifacts: {}, blockers: [] });
    assert.ok(pEmpty.blockers.length > 0);
    const pBase = ApplyPackGenerator.writeApplyPack(wsStale, 'Acme', 'Stale', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    assert.equal(pBase.blockers.length, 0);
    const pStale = ApplyPackGenerator.writeApplyPack(wsStale, 'Acme', 'Stale', { dossier: { ...BASE_DOSSIER, claims: [{ id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Shipped new service in 2023.' }] }, claimsUsed: ['C-02'], artifacts: { cvDocx: pBase.artifacts.cvDocx }, blockers: [] });
    assert.ok(pStale.blockers.some(b => /older revision|stale/i.test(b)));
  } finally {
    fs.rmSync(wsStale, { recursive: true, force: true });
  }

  // 6. json-resume currentTitleStatus, dossier labelStatus, outreach blank status, Director != CTO
  assert.equal(exportVerifiedJsonResume({ candidate: { name: 'Jordan Patel', currentTitle: 'CTO', currentTitleStatus: 'CONFIRM' }, employers: [], claims: [] }, {}).resume.basics.label, '');
  assert.equal(CareerDossier.fromJson({ candidate: { name: 'Jordan Patel', currentTitle: 'CTO', labelStatus: 'CONFIRM' }, employers: [], claims: [] }).exportForBlindReview().candidate.currentTitle, '');
  const blankOutreach = OutreachGenerator.generateOutreach({ persona: 'HIRING_MANAGER', jobRecord: { title: 'Eng', company: 'Acme' }, dossier: { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'CTO', currentTitleStatus: '   ' } } });
  assert.equal(blankOutreach.message.includes('CTO'), false);
  const dirD = { ...BASE_DOSSIER, candidate: { ...BASE_DOSSIER.candidate, currentTitle: 'Director' }, employers: [{ id: 'e1', name: 'Apex Cloud', title: 'Director', status: 'VERIFIED' }] };
  assert.equal(ClaimVerifier.verifyDraft(dirD, 'As CTO, I reduced payment API latency by 20% [C-01].', { claimIds: ['C-01'] }).passed, false);

  // 7. Eval cache strict HTML attribute syntax & unified deadline precedence
  assert.notEqual(
    computeEvalCacheKey({ jdText: 'Response time <a few seconds and > 50 req/s', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1' }, profileDigest: 'p', prefsDigest: 'r' }).key,
    computeEvalCacheKey({ jdText: 'Response time 50 req/s', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1' }, profileDigest: 'p', prefsDigest: 'r' }).key
  );
  assert.notEqual(
    computeEvalCacheKey({ jdText: 'Latency <time budget with Java and throughput > 50k', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1' }, profileDigest: 'p', prefsDigest: 'r' }).key,
    computeEvalCacheKey({ jdText: 'Latency <time budget with Python and throughput > 50k', jobIdentity: { title: 'E', company: 'C', location: 'L', url: 'https://x/1' }, profileDigest: 'p', prefsDigest: 'r' }).key
  );
  assert.equal(resolveEffectiveDeadline({ deadline: '2027-01-02T12:00:00Z', applicationDeadline: '2027-02-01' }), '2027-01-02T12:00:00Z');

  // 8. Connectors: U+034F, split zero-width token, Turkish dotless ı, 1-char CJK name
  assert.throws(() => assertZeroCandidatePii({ query: 'Jor\u034Fdan Pa\u034Ftel' }, { candidate: { name: 'Jordan Patel' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Jordan\u200bPatel' }, { candidate: { name: 'Jordan Patel' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'IŞIK' }, { candidate: { name: 'Işık' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: '工程师 李' }, { candidate: { name: '李' } }), /CONNECTOR_PRIVACY_VIOLATION/);

  // 9. BM25 closed-after-unknown dedup override
  const dedupClosed = await runBm25Funnel([
    { id: 'dup-open', title: 'Backend Engineer', company: 'Acme', url: 'https://x/dup' },
    { id: 'dup-closed', title: 'Backend Engineer', company: 'Acme', url: 'https://x/dup', status: 'closed' },
    { id: 'alive-old', title: 'Backend Engineer', company: 'Acme', url: 'https://x/alive', postedAgeDays: 500 }
  ], { titles: ['Backend Engineer'] });
  assert.deepEqual(dedupClosed.selected.map(s => s.job.id), ['alive-old']);
});

test('Seal 11: <?xml?>/display&colon;/a=="x>y"/raw script-style/bullet-only ATS, true O(n) Chief delimiter scan, employer [CONFIRM], single-record cred grounding, BiDi phone scrub, matchesRegisteredDraft non-string fail-closed, apply-pack alternating-loop/empty/claimsUsed:[], dossier blank-status & imported-skills quarantine, extractCompactJd & stripTagsLinear prose, filterClosedCandidates pre-limit, CJK/multi-ZW/Unicode-phone connectors', async () => {
  const { parseDraftTextToCvDocument } = require('../../lib/honest-cv/cv-document');
  const { CandidateScrubber, BlindReviewContextBuilder } = require('../../lib/honest-cv/review-panel');
  const { matchesRegisteredDraft } = require('../../lib/guardrails/readiness');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { importJsonResumeWithConfirm, exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { extractCompactJd, resolveEffectiveDeadline } = require('../../lib/discovery/eval-cache');
  const { stripTagsLinear } = require('../../lib/discovery/ats/public-feeds');
  const { filterClosedCandidates } = require('../../lib/discovery/bm25-funnel');

  // 1. ATS: <?xml?>, <?xml-stylesheet?>, display&colon;none, a=="x>y" termination, raw <script>/<style>, bullet-only employer
  assert.equal((await runAtsRoundTrip(Buffer.from('<?xml version="1.0"?><p>Jordan Patel</p>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).extractedText.includes('<?xml'), false);
  assert.equal((await runAtsRoundTrip(Buffer.from('<?xml-stylesheet type="text/xsl" href="Jordan Patel"?><html><body></body></html>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).readable, false);
  assert.equal((await runAtsRoundTrip(Buffer.from('<p style="display&colon;none">Jordan Patel</p><p>Public</p>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).extractedText.includes('Jordan Patel'), false);
  assert.equal((await runAtsRoundTrip(Buffer.from('<div a=="x>y">Hello</div>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).extractedText, 'Hello');
  assert.equal((await runAtsRoundTrip(Buffer.from('<script>for(let i=0;i<n;i++){}</script><p>Jordan Patel</p>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).extractedText, 'Jordan Patel');
  assert.equal((await runAtsRoundTrip(Buffer.from('<div hidden><script>var s="</div>";</script>Jordan Patel</div>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).readable, false);
  assert.equal((await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org • Worked with Acme Engineer teams in 2019 and 2022', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false);

  // 2. cv-document: true O(n) Chief scan, delimiter bypass, Chief Revenue bigram, employer [CONFIRM], single-record cred grounding
  const ctoD = { candidate: { name: 'Jordan Patel', currentTitle: 'Chief Technology Officer' }, skills: ['Revenue', 'Security', 'Nursing'], employers: [{ id: 'e1', name: 'Apex', title: 'Chief Technology Officer', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Led revenue, engineering, security, and nursing initiatives.' }] };
  for (const h of ['Chief Revenue | Officer', 'Chief Revenue\nOfficer', 'Chief Revenue; Officer', 'Chief Revenue • Officer', 'Chief Revenue · Officer', 'Chief Revenue']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, ctoD).passed, false, `headline=${JSON.stringify(h)}`);
  }
  const t0 = Date.now();
  verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'chief '.repeat(16000) } }, ctoD);
  assert.ok(Date.now() - t0 < 200, 'chief token scan must be O(n)');
  const empConfirm = parseDraftTextToCvDocument('Jordan Patel\nExperience\nEngineer | Apex Cloud [CONFIRM] | 2022 - 2024\n- Built APIs [C-01].', BASE_DOSSIER);
  assert.match(`${empConfirm.experience[0].title} ${empConfirm.experience[0].employer} ${empConfirm.experience[0].endDate}`, /\[CONFIRM\]/);
  const degD = { candidate: { name: 'Jordan Patel', currentTitle: 'Solutions Architect' }, employers: [{ id: 'e1', name: 'Apex', title: 'Solutions Architect', status: 'VERIFIED' }], degrees: [{ degree: 'Bachelor of Environmental Science', status: 'VERIFIED' }, { degree: 'Bachelor of Science in Biology', status: 'VERIFIED' }], certifications: [{ name: 'AWS Certified Cloud Practitioner', status: 'VERIFIED' }, { name: 'Azure Solutions Architect', status: 'VERIFIED' }], skills: ['Security', 'Engineering', 'Nursing'], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Worked on engineering and nursing.' }] };
  for (const badCred of ['Bachelor of Environmental Engineering', 'Bachelor of Science in Quantum Physics', 'Bachelor of Science in Nursing', 'AWS Certified Security Specialty', 'AWS Certified Security', 'AWS Certified Solutions Architect']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: badCred } }, degD).passed, false, `h=${badCred}`);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: badCred, items: ['Security'] }] }, degD).passed, false, `cat=${badCred}`);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Certs', items: [badCred] }] }, degD).passed, false, `item=${badCred}`);
  }

  // 3. BiDi marks inside phone numbers scrubbed & isolated without dossier
  for (const ph of ['+966\u200F-50\u200F-555\u200F-0199', '+966\u200E\u221250\u200E\u2212555\u200E\u22120199']) {
    const s = CandidateScrubber.scrubAll(`Call ${ph}`, { candidate: { name: 'Jordan Patel' } });
    assert.equal(s.includes('555'), false, `phone=${JSON.stringify(ph)}`);
    assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: `Call ${ph}` } }, null).isolated, false);
  }

  // 4. matchesRegisteredDraft rejects non-strings without throwing
  assert.equal(matchesRegisteredDraft('cv', 'cv', { toString: 'x' }), false);
  assert.equal(matchesRegisteredDraft('cv\n---\n[object Object]', 'cv', { body: 'CTO [CONFIRM]' }), false);
  assert.equal(matchesRegisteredDraft('cv', 'cv', []), false);

  // 5. apply-pack: alternating DOCX/PDF loop resolves after deleting edited file; empty cvPdf & claimsUsed:[] explicit block
  const wsLoop = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3h-loop-'));
  try {
    const p1 = ApplyPackGenerator.writeApplyPack(wsLoop, 'Acme', 'Loop', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], blockers: [] });
    const docxPath = path.join(p1.dir, p1.artifacts.cvDocx);
    fs.writeFileSync(docxPath, 'EDITED');
    const p2 = ApplyPackGenerator.writeApplyPack(wsLoop, 'Acme', 'Loop', { dossier: { ...BASE_DOSSIER, claims: [{ id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Shipped v2.' }] }, claimsUsed: ['C-02'], blockers: [] });
    assert.ok(p2.blockers.length > 0);
    fs.unlinkSync(docxPath);
    const p3 = ApplyPackGenerator.writeApplyPack(wsLoop, 'Acme', 'Loop', { dossier: { ...BASE_DOSSIER, claims: [{ id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Shipped v2.' }] }, claimsUsed: ['C-02'], blockers: [] });
    assert.equal(p3.blockers.length, 0);
    const pEmptyFn = ApplyPackGenerator.writeApplyPack(wsLoop, 'Acme', 'LoopEmpty', { dossier: BASE_DOSSIER, claimsUsed: ['C-01'], artifacts: { cvDocx: p3.artifacts.cvDocx, cvPdf: '' }, blockers: [] });
    assert.ok(pEmptyFn.blockers.some(b => /empty filename/i.test(b)));
    const pNoSrc = ApplyPackGenerator.writeApplyPack(wsLoop, 'Acme', 'LoopNoSrc', { dossier: BASE_DOSSIER, claimsUsed: [], artifacts: { cvDocx: 'Missing.docx' }, blockers: [] });
    assert.ok(pNoSrc.blockers.some(b => /does not exist|no verified CV/i.test(b)));
  } finally {
    fs.rmSync(wsLoop, { recursive: true, force: true });
  }

  // 6. CareerDossier blank status preservation & imported skills quarantine + json-resume skillsStatus
  const dBlank = CareerDossier.fromJson({ candidate: { name: 'Jordan Patel', currentTitle: 'CTO', currentTitleStatus: '', summary: 'Bio', summaryStatus: '' }, employers: [], claims: [] });
  assert.equal(dBlank.exportForBlindReview().candidate.currentTitle, '');
  assert.equal(dBlank.exportForBlindReview().candidate.summary, '');
  const dPendingSum = CareerDossier.fromJson({ candidate: { name: 'Jordan Patel', summary: 'Secret bio', pendingConfirmation: true }, employers: [], claims: [] });
  assert.equal(dPendingSum.exportForBlindReview().candidate.summary, '');
  const imp = importJsonResumeWithConfirm({ basics: { name: 'Jordan' }, skills: [{ name: 'Languages', keywords: ['UnverifiedRust'] }] });
  assert.deepEqual(CareerDossier.fromJson(imp.dossierData).exportForBlindReview().skills.languages, []);
  assert.deepEqual(exportVerifiedJsonResume({ candidate: { name: 'Jordan' }, skills: { languages: ['Rust'] }, skillsStatus: 'PENDING' }, {}).resume.skills, []);

  // 7. extractCompactJd & stripTagsLinear preserve comparison prose + resolveEffectiveDeadline
  assert.match(extractCompactJd({ description: 'Requirements:\n<time budget with Java and throughput > 50k' }).card.mustHave.join(' '), /Java/i);
  assert.match(stripTagsLinear('Latency <time budget with Java and throughput > 50k'), /Java/i);
  assert.equal(resolveEffectiveDeadline({ deadline: '2027-01-02', applicationDeadline: '2027-02-01' }), '2027-01-02');

  // 8. Connectors: unspaced CJK, multi-split zero-width, dossier-less Unicode-minus phone
  assert.throws(() => assertZeroCandidatePii({ query: '李先生' }, { candidate: { name: '李' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: '李的简历' }, { candidate: { name: '李' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Jor\u200bdan\u200bPa\u200btel' }, { candidate: { name: 'Jordan Patel' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'call +966\u221250\u2212555\u22120199' }, null), /CONNECTOR_PRIVACY_VIOLATION/);

  // 9. filterClosedCandidates drops [openDup, closedDup] before --limit while keeping 500-day open role
  const filt = filterClosedCandidates([
    { id: 'dup-open', title: 'Eng', company: 'Acme', url: 'https://x/d' },
    { id: 'dup-closed', title: 'Eng', company: 'Acme', url: 'https://x/d', status: 'closed' },
    { id: 'open-old', title: 'Eng', company: 'Acme', url: 'https://x/old', postedAgeDays: 500 }
  ]);
  assert.deepEqual(filt.map(j => j.id), ['open-old']);
});

test('Seal 12: Chief bigram clobber, PhD/BSc/MSc/MIT/delimiter/isSolArch creds, skills quarantine & status:null parity, per-artifact revisionHash, ATS later/ASCII bullets & Tab/textarea, soft-hyphen & ZW blind review, Hangul/JoLi connectors, dedupKey reqId/path case, MCP sweep closed filter, public-feeds attrs, Java required, deadline {}', async () => {
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { CandidateScrubber, BlindReviewContextBuilder } = require('../../lib/honest-cv/review-panel');
  const { dedupKey, filterClosedCandidates } = require('../../lib/discovery/bm25-funnel');
  const { stripTagsLinear } = require('../../lib/discovery/ats/public-feeds');
  const { extractCompactJd, resolveEffectiveDeadline } = require('../../lib/discovery/eval-cache');

  // 1. Chief bigram clobber & trailing Chief/Officer
  const ctoD = { candidate: { name: 'Jordan Patel', currentTitle: 'Chief Technology Officer' }, skills: ['Revenue', 'Marketing'], employers: [{ id: 'e1', name: 'Apex', title: 'Chief Technology Officer', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Grew revenue by 20%.' }] };
  for (const h of ['Chief Revenue | Chief Technology Officer', 'Chief Marketing, Chief Technology Officer', 'Chief Revenue and Chief Technology Officer', 'Chief Technology Officer and Revenue Officer', 'Revenue Chief']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, ctoD).passed, false, `h=${h}`);
  }

  // 2. PhD/BSc/MSc qualifiers, MIT institution separation, delimiter splits, isSolArch vendor grounding, category qualifiers
  const degD = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Machine Learning Engineer' },
    employers: [{ id: 'e1', name: 'Apex', title: 'Solutions Architect', status: 'VERIFIED' }],
    degrees: [
      { degree: 'PhD Literature', status: 'VERIFIED' },
      { degree: 'BSc Biology', status: 'VERIFIED' },
      { degree: 'Bachelor of Science in Biology', institution: 'Massachusetts Institute of Technology', status: 'VERIFIED' }
    ],
    certifications: [
      { name: 'AWS Certified Cloud Practitioner', status: 'VERIFIED' },
      { name: 'Azure Solutions Architect', status: 'VERIFIED' }
    ],
    skills: ['Nursing'],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Worked on nursing.' }]
  };
  for (const badH of ['PhD in Machine Learning', 'BSc in Machine Learning', 'Bachelor of Science in Technology', 'Bachelor of Science, Nursing', 'Bachelor of Science in\nNursing', 'AWS Certified — Solutions Architect']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: badH } }, degD).passed, false, `badH=${badH}`);
  }
  const awsSaD = { ...degD, certifications: [{ name: 'AWS Certified Solutions Architect', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Certs', items: ['Azure Solutions Architect Expert'] }] }, awsSaD).passed, false);
  for (const badCat of ['Chartered Engineer', "Master's Nursing", 'BS in Nursing', 'Registered Nurse', 'Medical Doctor', 'TS/SCI Cleared']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: badCat, items: ['Nursing'] }] }, degD).passed, false, `badCat=${badCat}`);
  }

  // 3. Skills quarantine parity across toJson(), cv-document.js, json-resume.js & explicit status:null
  const dBlank = CareerDossier.fromJson({ candidate: { name: 'Jordan' }, skills: { languages: ['Rust'] }, skillsStatus: '', skillsPendingConfirmation: ['Rust'] });
  const reloaded = CareerDossier.fromJson(dBlank.toJson());
  assert.deepEqual(reloaded.exportForBlindReview().skills.languages, []);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan' }, skillGroups: [{ category: 'Languages', items: ['Rust'] }] }, { candidate: { name: 'Jordan', skillsStatus: 'CONFIRM' }, skills: { languages: ['Rust'] } }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan' }, skillGroups: [{ category: 'Languages', items: ['Rust'] }] }, { candidate: { name: 'Jordan' }, skills: { languages: ['Rust'] }, skillsStatus: '' }).passed, false);
  assert.deepEqual(exportVerifiedJsonResume({ candidate: { name: 'Jordan', skillsPendingConfirmation: true }, skills: { languages: ['Rust'] } }, {}).resume.skills, []);
  assert.equal(CareerDossier.fromJson({ candidate: { name: 'Jordan' }, employers: [{ id: 'e1', name: 'Apex', status: 'VERIFIED' }], claims: [{ id: 'C-1', employerId: 'e1', status: null, text: 'Secret.' }] }).claims[0].status, 'CONFIRM');
  assert.equal(exportVerifiedJsonResume({ candidate: { name: 'Jordan' }, certifications: [{ name: 'CISSP', status: null }] }, {}).resume.certificates.length, 0);

  // 4. Per-artifact revisionHash prevents mixed-revision A->edit->B->del->A pack
  const wsRev = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3i-rev-'));
  try {
    const dA = { ...BASE_DOSSIER, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Alpha A.' }] };
    const dB = { ...BASE_DOSSIER, claims: [{ id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Beta B.' }] };
    const pA1 = ApplyPackGenerator.writeApplyPack(wsRev, 'Acme', 'Rev', { dossier: dA, claimsUsed: ['C-01'], blockers: [] });
    const docxP = path.join(pA1.dir, pA1.artifacts.cvDocx);
    const pdfP = path.join(pA1.dir, pA1.artifacts.cvPdf);
    fs.writeFileSync(docxP, 'EDITED');
    const pB = ApplyPackGenerator.writeApplyPack(wsRev, 'Acme', 'Rev', { dossier: dB, claimsUsed: ['C-02'], blockers: [] });
    assert.ok(pB.blockers.length > 0);
    const pdfBSha = require('crypto').createHash('sha256').update(fs.readFileSync(pdfP)).digest('hex');
    fs.unlinkSync(docxP);
    const pA2 = ApplyPackGenerator.writeApplyPack(wsRev, 'Acme', 'Rev', { dossier: dA, claimsUsed: ['C-01'], blockers: [] });
    assert.equal(pA2.blockers.length, 0);
    const pdfASha = require('crypto').createHash('sha256').update(fs.readFileSync(pdfP)).digest('hex');
    assert.notEqual(pdfASha, pdfBSha, 'PDF must be regenerated to revision A (not kept from revision B)');
  } finally {
    fs.rmSync(wsRev, { recursive: true, force: true });
  }

  // 5. ATS later bullet prose, ASCII bullet prose, display&colon;&Tab;none, <textarea>
  for (const txt of [
    'Jordan Patel jordan@example.org Acme Engineer 2019-2022 • Worked with Beta Analyst teams from 2016 to 2018',
    'Jordan Patel jordan@example.org - Worked with Acme Engineer teams in 2019 and 2022'
  ]) {
    const exp = txt.includes('Beta')
      ? [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }, { employer: 'Beta', title: 'Analyst', startDate: '2016', endDate: '2018' }]
      : [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }];
    assert.equal((await runAtsRoundTrip(Buffer.from(txt, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: exp }, { format: 'txt' })).readingOrderOk, false);
  }
  assert.equal((await runAtsRoundTrip(Buffer.from('<p style="display&colon;&Tab;none">Jordan Patel</p>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).readable, false);
  assert.equal((await runAtsRoundTrip(Buffer.from('<div hidden><textarea></div></textarea>Jordan Patel</div>', 'utf8'), { candidate: { name: 'Jordan Patel' } }, { format: 'html' })).readable, false);

  // 6. Soft-hyphen phone & ZW name scrubbing
  const shPhone = '+966\u00AD-50\u00AD-555\u00AD-0199';
  assert.equal(CandidateScrubber.scrubAll(`Call ${shPhone}`, null).includes('555'), false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: `Call ${shPhone}` } }, null).isolated, false);
  assert.equal(CandidateScrubber.scrubAll('Jor\u200bdan Pa\u200btel', { candidate: { name: 'Jordan Patel' } }).includes('Jordan'), false);

  // 7. Connectors: Hangul, short compact Jo Li, soft-hyphen phone
  assert.throws(() => assertZeroCandidatePii({ query: '김민수의 이력서' }, { candidate: { name: '김민수' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'J\u200bo\u200bL\u200bi' }, { candidate: { name: 'Jo Li' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: `call ${shPhone}` }, null), /CONNECTOR_PRIVACY_VIOLATION/);

  // 8. dedupKey reqId & path case, public-feeds attrs, eval-cache bare header & deadline {}
  assert.notEqual(dedupKey({ company: 'A', title: 'E', location: 'L', requisitionId: 'R1' }), dedupKey({ company: 'A', title: 'E', location: 'L', requisitionId: 'R2' }));
  assert.notEqual(dedupKey({ url: 'https://example.com/job/Az9' }), dedupKey({ url: 'https://example.com/job/az9' }));
  assert.equal(filterClosedCandidates([{ company: 'A', title: 'E', location: 'L', requisitionId: 'R1', status: 'closed' }, { company: 'A', title: 'E', location: 'L', requisitionId: 'R2' }]).length, 1);
  assert.match(stripTagsLinear('<time budget = 4ms and throughput > 50k'), /throughput/);
  assert.equal(stripTagsLinear('<select disabled multiple>ok'), 'ok');
  assert.match(extractCompactJd({ description: 'Java required\nPython preferred' }).card.mustHave.join(' '), /Java required/);
  assert.equal(resolveEffectiveDeadline({ deadline: {} }), null);
});

test('Seal 13: unified resolveSkillQuarantine across all 7 consumers, apply-pack mixed-rev edit+restore, cv-document Chief/curly/bareDeg/title-exempt/Roman/negation, ATS ASCII bullet cutoff, blind-review/connector privacy, Greenhouse embed/Lever/path-case dedup, MCP limit:1 closure oversampling, public-feeds self-closing/bool attrs, eval-cache explicit line labels', async () => {
  const crypto = require('crypto');
  const { CareerDossier, resolveSkillQuarantine } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, generateCvDocx, auditCvAtsReadability, cvTemplateData } = require('../../lib/honest-cv/doc-generator');
  const { exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CandidateScrubber, BlindReviewContextBuilder } = require('../../lib/honest-cv/review-panel');
  const { dedupKey, filterClosedCandidates } = require('../../lib/discovery/bm25-funnel');
  const { BaseAtsAdapter } = require('../../lib/discovery/ats/base-adapter');
  const { SuccessFactorsAdapter } = require('../../lib/discovery/ats/successfactors');
  const { TheMuseAdapter } = require('../../lib/discovery/ats/themuse');
  const { DiscoveryEngine } = require('../../lib/discovery');
  const { McpServer } = require('../../lib/mcp/server');
  const { stripTagsLinear } = require('../../lib/discovery/ats/public-feeds');
  const { extractCompactJd, computeEvalProfileDigest } = require('../../lib/discovery/eval-cache');
  const { extractDocxOoxmlText } = require('../../lib/honest-cv/ats-audit');

  // 1. Unified resolveSkillQuarantine across DocGenerator, CareerDossier, JSON Resume, CV verifier, verify-claims, discover, eval-cache
  const qTopArr = { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go', 'Rust'] }, skillsPendingConfirmation: ['Rust'] };
  const qCandArr = { candidate: { name: 'Jordan Patel', skillsPendingConfirmation: ['Rust'] }, skills: { languages: ['Go', 'Rust'] } };
  const qDualMap = { candidate: { name: 'Jordan Patel', skillsStatus: { Rust: 'CONFIRM' } }, skills: { languages: ['Go', 'Rust'] }, skillsStatus: { Go: 'VERIFIED' } };
  const qNullMap = { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go', 'Rust'] }, skillsStatus: { Go: 'VERIFIED', Rust: null } };
  const qCaseMap = { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go', 'Rust'] }, skillsStatus: { rust: 'CONFIRM' } };

  for (const [label, qd] of [['topArr', qTopArr], ['candArr', qCandArr], ['dualMap', qDualMap], ['nullMap', qNullMap], ['caseMap', qCaseMap]]) {
    assert.equal(DocGenerator.generateCvHtml(qd, { template: 'auto' }).includes('Rust'), false, `html:${label}`);
    assert.equal(DocGenerator.generatePlainTextAts(qd, {}).includes('Rust'), false, `txt:${label}`);
    const docxText = extractDocxOoxmlText(generateCvDocx(qd, {}));
    assert.equal(docxText.includes('Rust'), false, `docx:${label}`);
    assert.equal(docxText.includes('Go'), true, `docx-go:${label}`);

    const loaded = CareerDossier.fromJson(qd);
    const round = CareerDossier.fromJson(loaded.toJson());
    assert.deepEqual(round.exportForBlindReview().skills.languages, ['Go'], `blind:${label}`);

    assert.equal(
      verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Languages', items: ['Rust'] }] }, round).passed,
      false,
      `verify:${label}`
    );
    assert.deepEqual(exportVerifiedJsonResume(round, {}).resume.skills, [{ name: 'Languages', keywords: ['Go'] }], `cliJsonResume:${label}`);
    assert.deepEqual(dossierToJsonResume(round).skills, [{ name: 'Languages', keywords: ['Go'] }], `libJsonResume:${label}`);
    assert.equal(resolveSkillQuarantine(round).isSkillNameAllowed('Rust'), false, `helper:${label}`);
    assert.ok(auditCvAtsReadability(round, {}).warnings.some(w => /skill/i.test(w)), `atsWarn:${label}`);
  }

  // Object skill items in JSON Resume
  const objSkillD = {
    candidate: { name: 'Jordan Patel' },
    skills: {
      languages: [
        { name: 'Go', status: 'VERIFIED' },
        { name: 'Rust', status: 'VERIFIED', pendingConfirmation: true },
        { name: 'Zig', status: 'VERIFIED' }
      ]
    },
    skillsStatus: { Zig: 'CONFIRM' }
  };
  assert.deepEqual(exportVerifiedJsonResume(objSkillD, {}).resume.skills, [{ name: 'Languages', keywords: ['Go'] }]);

  // DocGenerator status:null AST bullets & cvTemplateData claims
  const nullBulletHtml = DocGenerator.generateCvHtml({
    schemaVersion: '1.0',
    candidate: { name: 'Jordan Patel' },
    summary: { text: 'Summary' },
    experience: [{ employer: 'Acme', title: 'Eng', startDate: '2022', endDate: 'Present', bullets: [{ text: 'SECRET_NULL_BULLET', status: null }] }]
  }, {});
  assert.equal(nullBulletHtml.includes('SECRET_NULL_BULLET'), false);
  const tplData = cvTemplateData({
    candidate: { name: 'Jordan Patel' },
    employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }],
    claims: [{ id: 'C-1', employerId: 'e1', status: null, text: 'SECRET_NULL_CLAIM' }]
  });
  assert.equal(tplData.claims.length, 0);

  // eval-cache digest tracks candidate.skillsStatus / skillsPendingConfirmation
  const dig1 = computeEvalProfileDigest({ candidate: { skillsStatus: { Rust: 'VERIFIED' } } });
  const dig2 = computeEvalProfileDigest({ candidate: { skillsStatus: { Rust: 'CONFIRM' } } });
  assert.notEqual(dig1, dig2);

  // verify-claims respects array & candidate-level skills quarantine
  const vcDossier = {
    candidate: { name: 'Jordan Patel', skillsPendingConfirmation: ['Rust'] },
    employers: [{ id: 'e1', name: 'Acme', startYear: 2020, isCurrent: true, title: 'Engineer' }],
    skills: { languages: ['Go', 'Rust'] },
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built backend services.' }]
  };
  assert.equal(ClaimVerifier.verifyDraft(vcDossier, 'Built services with Rust [C-01].').passed, false);

  // Negated claim mention never authorizes skill; quarantined skill never rescued by claim text
  const negD = {
    candidate: { name: 'Jordan Patel' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }],
    skills: { languages: ['Go', 'Rust'] },
    skillsPendingConfirmation: ['Rust'],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Evaluated options without Rust. Shipped Rust services.' }]
  };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Languages', items: ['Rust'] }] }, negD).passed, false);
  const onlyNegD = {
    candidate: { name: 'Jordan Patel' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }],
    skills: { languages: ['Go'] },
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Evaluated options without Rust.' }]
  };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Languages', items: ['Rust'] }] }, onlyNegD).passed, false);

  // 2. apply-pack.js mixed-revision edit+restore sequence cannot certify B PDF under Rev A
  const wsMix = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3j-mix-'));
  try {
    const dA = { ...BASE_DOSSIER, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Alpha A.' }] };
    const dB = { ...BASE_DOSSIER, claims: [{ id: 'C-02', employerId: 'e1', status: 'VERIFIED', text: 'Beta B.' }] };
    const pA1 = ApplyPackGenerator.writeApplyPack(wsMix, 'Acme', 'Mix', { dossier: dA, claimsUsed: ['C-01'], blockers: [] });
    const docxP = path.join(pA1.dir, pA1.artifacts.cvDocx);
    const pdfP = path.join(pA1.dir, pA1.artifacts.cvPdf);
    fs.writeFileSync(docxP, 'EDITED-DOCX');
    ApplyPackGenerator.writeApplyPack(wsMix, 'Acme', 'Mix', { dossier: dB, claimsUsed: ['C-02'], blockers: [] });
    const savedBPdf = fs.readFileSync(pdfP);
    const pdfBSha = crypto.createHash('sha256').update(savedBPdf).digest('hex');
    fs.writeFileSync(pdfP, 'EDITED-PDF');
    ApplyPackGenerator.writeApplyPack(wsMix, 'Acme', 'Mix', { dossier: dB, claimsUsed: ['C-02'], blockers: [] });
    fs.writeFileSync(pdfP, savedBPdf);
    fs.unlinkSync(docxP);
    const pA2 = ApplyPackGenerator.writeApplyPack(wsMix, 'Acme', 'Mix', { dossier: dA, claimsUsed: ['C-01'], blockers: [] });
    const pdfAfter = crypto.createHash('sha256').update(fs.readFileSync(pdfP)).digest('hex');
    assert.ok(pA2.blockers.length > 0 || pdfAfter !== pdfBSha, 'Restored B PDF must NEVER certify under Rev A with zero blockers');
  } finally {
    fs.rmSync(wsMix, { recursive: true, force: true });
  }

  // 3. cv-document.js: Chief cross-title / Chief of <X> / delimiter, curly apostrophe, bare degrees, MS/BS, multi-segment merge, Roman numerals, verified job titles
  const splitChiefD = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Section Chief' },
    employers: [{ id: 'e1', name: 'A', title: 'Section Chief', status: 'VERIFIED' }, { id: 'e2', name: 'B', title: 'Revenue Officer', status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Led operations.' }]
  };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Chief Revenue Officer' } }, splitChiefD).passed, false);

  const cosD = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Chief of Staff' },
    employers: [{ id: 'e1', name: 'A', title: 'Chief of Staff', status: 'VERIFIED' }],
    skills: ['Engineering', 'Revenue'],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Partnered with engineering and revenue teams.' }]
  };
  for (const h of ['Chief of Engineering', 'Chief of Revenue']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, cosD).passed, false, `cos:${h}`);
  }

  const ctoDelimD = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Chief Technology Officer' },
    employers: [{ id: 'e1', name: 'A', title: 'Chief Technology Officer', status: 'VERIFIED' }],
    skills: ['Revenue'],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Supported revenue growth.' }]
  };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Revenue Chief, Technology' } }, ctoDelimD).passed, false);

  const credR3j = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Nursing' },
    employers: [{ id: 'e1', name: 'Apex', title: 'Solutions Architect II', status: 'VERIFIED' }],
    degrees: [
      { degree: 'MS Computer Science', status: 'VERIFIED' },
      { degree: 'BS Biology', status: 'VERIFIED' },
      { degree: 'Bachelor of Science', status: 'VERIFIED' },
      { degree: 'Bachelor of Applied Science in Biology', status: 'VERIFIED' },
      { degree: 'Doctor of Philosophy in Literature', status: 'VERIFIED' }
    ],
    certifications: [{ name: 'Google Cloud Certified Cloud Engineer', status: 'VERIFIED' }],
    skills: ['Nursing', 'Security'],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Worked on nursing and security.' }]
  };
  for (const badH of [
    'Master\u2019s Nursing', 'MS Nursing', 'M.S. Nursing', 'BS Nursing', 'MS, Nursing',
    "Master's, Nursing", 'Doctor Nursing', 'Master Nursing', 'Bachelor Nursing',
    'Nursing Doctor', 'Doctor, Nursing', 'Bachelor of Science\nin\nNursing',
    'Bachelor of Applied Science, Nursing', 'Google Cloud Certified — Security',
    'Bachelor of Science, Nursing'
  ]) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: badH } }, credR3j).passed, false, `badH:${badH}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Master\u2019s in Nursing', items: ['Nursing'] }] }, credR3j).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Doctor Nursing', items: ['Nursing'] }] }, credR3j).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Arch', items: ['Solutions Architect I'] }] }, credR3j).passed, false);

  for (const title of ['Registered Nurse', 'Chartered Accountant', 'Certified Nursing Assistant', 'Licensed Electrician']) {
    const td = { candidate: { name: 'Jordan Patel', currentTitle: title }, employers: [{ id: 'e1', name: 'Clinic', title, status: 'VERIFIED' }], claims: [] };
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' } }, td).passed, true, `verifiedTitle:${title}`);
  }

  // 4. ATS single-line ASCII bullet cutoff
  for (const badLine of [
    'Jordan Patel jordan@example.org Acme * Worked with Engineer teams from 2019 to 2022',
    'Jordan Patel jordan@example.org Acme 1. Worked with Engineer teams from 2019 to 2022',
    'Jordan Patel jordan@example.org Acme - Worked with Engineer teams from 2019 to 2022',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Worked with Engineer teams',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Built dashboards for Engineer teams'
  ]) {
    assert.equal((await runAtsRoundTrip(Buffer.from(badLine, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false, `ats:${badLine}`);
  }
  assert.equal((await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme - Senior Engineer 2019 - 2022', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Acme', title: 'Senior Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, true);

  // 5. Blind review & connector privacy
  assert.equal(CandidateScrubber.scrubAll('김민수는 서비스를 구축했다', { candidate: { name: '김민수' } }).includes('김민수'), false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: '김민수는 서비스를 구축했다' } }, { candidate: { name: '김민수' } }).isolated, false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: '王伟负责平台' } }, { candidate: { name: '王伟' } }).isolated, false);
  assert.equal(CandidateScrubber.scrubAll('Jo\u200bLi built it', { candidate: { name: 'Jo Li' } }).includes('JoLi'), false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: 'Ｊｏｒｄａｎ Ｐａｔｅｌ' } }, { candidate: { name: 'Jordan Patel' } }).isolated, false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: 'Avery Sample' } }, { candidate: { name: 'A\u200bvery Sample' } }).isolated, false);
  const fullPiiD = { candidate: { name: 'Jordan Patel', email: 'jordan@example.org', linkedin: 'linkedin.com/in/jordan-patel', website: 'jordanpatel.dev', location: 'Riyadh, SA', salaryFloor: { minimumBase: 32000 } }, claims: [{ id: 'CLM-42', employerId: 'e1', text: 'x' }] };
  for (const snippet of ['jordan\u200b@\u200bexample.org', 'linkedin.com/in\u200b/jordan-patel', 'jordan\u00ADpatel.dev', 'Riy\u200badh, SA', 'CLM\u200b-42', 'SAR 32\u00AD,000']) {
    assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: snippet } }, fullPiiD).isolated, false, `zwAudit:${snippet}`);
  }
  assert.throws(() => assertZeroCandidatePii({ query: 'AnLi' }, { candidate: { name: 'An Li' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Lo\u00ADckedTerm' }, null, { denylist: ['/LockedTerm/i'] }), /CONNECTOR_PRIVACY_VIOLATION/);

  // 6. Discovery dedup, ATS status forwarding, MCP limit:1 oversampling, public-feeds attrs, eval-cache explicit line labels
  assert.notEqual(
    dedupKey({ url: 'https://boards.greenhouse.io/embed/job_app?for=alpha&token=111' }),
    dedupKey({ url: 'https://boards.greenhouse.io/embed/job_app?for=beta&token=222' })
  );
  assert.equal(
    dedupKey({ url: 'https://jobs.lever.co/acme/1234/apply' }),
    dedupKey({ url: 'https://jobs.lever.co/acme/1234' })
  );
  const ba = new BaseAtsAdapter('custom');
  assert.notEqual(ba.normalizeJob({ title: 'E', company: 'A', url: 'https://example.com/job/Az9', id: '1' }).url, ba.normalizeJob({ title: 'E', company: 'A', url: 'https://example.com/job/az9', id: '2' }).url);
  assert.equal(SuccessFactorsAdapter.parseJobs({ d: { results: [{ jobReqId: '1', jobTitle: 'E', status: 'closed' }] } }, 'corp')[0].status, 'closed');
  assert.equal(TheMuseAdapter.parseJobs({ results: [{ id: '1', name: 'E', status: 'closed' }] })[0].status, 'closed');

  const origSweep = DiscoveryEngine.prototype.sweepAts;
  DiscoveryEngine.prototype.sweepAts = async (_prov, _target, opts) => {
    const rows = [
      { id: 'closed-1', title: 'Closed Role', company: 'Acme', url: 'https://example.com/job/1', status: 'closed' },
      { id: 'open-2', title: 'Open Role', company: 'Acme', url: 'https://example.com/job/2', status: 'open' }
    ];
    return typeof opts.limit === 'number' ? rows.slice(0, opts.limit) : rows;
  };
  try {
    const mcpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3j-mcp-'));
    try {
      const srv = new McpServer({ workspace: mcpWs });
      const res = await srv.toolDiscoverSweep({ provider: 'successfactors', target: 'acme', limit: 1 });
      assert.equal(res.jobs.length, 1);
      assert.equal(res.jobs[0].id, 'open-2');
    } finally {
      fs.rmSync(mcpWs, { recursive: true, force: true });
    }
  } finally {
    DiscoveryEngine.prototype.sweepAts = origSweep;
  }

  assert.match(stripTagsLinear('<time budget = 4ms and throughput /> 50k'), /budget = 4ms/);
  assert.equal(stripTagsLinear('<a href="x" download>click</a>'), 'click');
  assert.equal(stripTagsLinear('<div itemscope>inside</div>'), 'inside');
  const jdCard = extractCompactJd({ description: 'Requirements:\nJava required\nPython preferred' }).card;
  assert.ok(jdCard.mustHave.some(x => /Java required/.test(x)));
  assert.ok(jdCard.preferred.some(x => /Python preferred/.test(x)));
  assert.equal(jdCard.mustHave.some(x => /Python preferred/.test(x)), false);
});

test('Seal 14: MS Excel/Office/BA Tools skill exemption, cvTemplateData & AST skill quarantine, object skill round-trip, bad pending types, category TECH_CATALOG/quarantine gating, status:null/pending AST & ClaimVerifier, K8s alias quarantine, negation lists/verbs, Chief newline/comma merge, reverse Nursing,MS merge, digit/Roman SolArch, hyphenated ATS prose, newline/fullwidth-at/extended-invisible privacy, 6th preferred overflow', async () => {
  const { CareerDossier, resolveSkillQuarantine } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, cvTemplateData } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { evaluateRole } = require('../../lib/discovery/role-evaluator');
  const { CandidateScrubber, BlindReviewContextBuilder } = require('../../lib/honest-cv/review-panel');
  const { extractCompactJd } = require('../../lib/discovery/eval-cache');

  // 1. MS Excel / MS Office / MS SQL Server / BA Tools pass when verified; MS Nursing & quarantined MS Excel fail
  const msD = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Analyst' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Analyst', status: 'VERIFIED' }],
    skills: ['MS Excel', 'MS Office', 'MS SQL Server', 'BA Tools'],
    claims: []
  };
  for (const sk of ['MS Excel', 'MS Office', 'MS SQL Server', 'BA Tools']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Tools', items: [sk] }] }, msD).passed, true, `msSkill:${sk}`);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: sk, items: [sk] }] }, msD).passed, true, `msCat:${sk}`);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: sk } }, msD).passed, true, `msHead:${sk}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Tools', items: ['MS Nursing'] }] }, msD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Tools', items: ['MS Excel'] }] }, { ...msD, skillsPendingConfirmation: ['MS Excel'] }).passed, false);

  // 2. cvTemplateData & AST skillGroups quarantine; CareerDossier object skill round-trip; bad string pendingConfirmation
  const tplD = cvTemplateData({ candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go', 'Rust'] }, skillsPendingConfirmation: ['Rust'] });
  assert.deepEqual(tplD.skills.languages, ['Go']);
  const astQuarHtml = DocGenerator.generateCvHtml({
    schemaVersion: '1.0',
    candidate: { name: 'Jordan Patel', skillsPendingConfirmation: ['Rust'] },
    summary: { text: '' },
    experience: [],
    skillGroups: [{ category: 'Languages', items: ['Go', 'Rust'] }]
  }, {});
  assert.equal(astQuarHtml.includes('Rust'), false);
  assert.equal(astQuarHtml.includes('Go'), true);

  const objD = CareerDossier.fromJson({ candidate: { name: 'Jordan Patel' }, skills: { languages: [{ name: 'Rust', status: 'CONFIRM' }, { name: 'Go', status: 'VERIFIED' }] } });
  const objRound = CareerDossier.fromJson(objD.toJson());
  assert.deepEqual(objRound.skills.languages, ['Rust', 'Go']);
  assert.equal(objRound.exportForBlindReview().skills.languages.includes('Rust'), false);
  assert.equal(objRound.exportForBlindReview().skills.languages.includes('Go'), true);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: 'true', skills: ['Go'] }).allBlocked, true);

  const evWithQuar = evaluateRole({ job: { id: 'j1', title: 'Rust Engineer', description: 'Must know Rust strongly' }, dossier: { candidate: { name: 'Jordan' }, skills: ['Go', 'Rust'], skillsPendingConfirmation: ['Rust'], claims: [] } });
  const evNoRust = evaluateRole({ job: { id: 'j1', title: 'Rust Engineer', description: 'Must know Rust strongly' }, dossier: { candidate: { name: 'Jordan' }, skills: ['Go'], claims: [] } });
  assert.equal(evWithQuar.overallScore, evNoRust.overallScore);

  // 3. Ungated category channel, AST status:null / pendingConfirmation, item-level pendingConfirmation, negation lists/verbs
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Rust', items: ['Go'] }] }, { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go', 'Rust'] }, skillsPendingConfirmation: ['Rust'] }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Kubernetes, Terraform, AWS', items: ['Go'] }] }, { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go'] } }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Cloud & DevOps', items: ['Go'] }] }, { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go'] } }).passed, true);

  const nullClaimD = { candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: null, text: 'Built services with Rust.' }] };
  assert.equal(ClaimVerifier.verifyDraft(nullClaimD, 'Built services with Rust [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft({ candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }], skills: ['K8s', 'Kubernetes'], skillsStatus: { Kubernetes: 'CONFIRM' }, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built services.' }] }, 'Built services with Kubernetes [C-01].').passed, false);

  const baseE1 = { candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built APIs.' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Acme', title: 'Eng', bullets: [{ text: 'Built APIs [C-01].', claimIds: ['C-01'], status: null }] }] }, baseE1).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Acme', title: 'Eng', bullets: [{ text: 'Built APIs [C-01].', claimIds: ['C-01'], pendingConfirmation: true }] }] }, baseE1).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, { candidate: { name: 'Jordan Patel' }, skills: [{ name: 'Rust', pendingConfirmation: true }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built services with Rust.' }], employers: baseE1.employers }).passed, false);

  for (const negTxt of [
    'Never used Rust.',
    'Evaluated options without Go or Rust.',
    'Chose Go instead of Rust.',
    'Rust was not used.',
    'No experience with Rust.'
  ]) {
    const nd = { candidate: { name: 'Jordan Patel' }, employers: baseE1.employers, skills: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: negTxt }] };
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, nd).passed, false, `neg:${negTxt}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, { candidate: { name: 'Jordan Patel' }, employers: baseE1.employers, skills: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reduced latency without downtime using Rust.' }] }).passed, true);

  // 4. Chief newline/comma merge, reverse Nursing,MS merge, digit/Roman SolArch
  const cosD = { candidate: { name: 'Jordan Patel', currentTitle: 'Chief of Staff' }, employers: [{ id: 'e1', name: 'A', title: 'Chief of Staff', status: 'VERIFIED' }], skills: ['Engineering', 'Revenue'], claims: [] };
  for (const h of ['Chief of\nEngineering', 'Chief, Engineering', 'Chief, Revenue']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, cosD).passed, false, `chief:${h}`);
  }
  const secD = { candidate: { name: 'Jordan Patel', currentTitle: 'Section Chief' }, employers: [{ id: 'e1', name: 'A', title: 'Section Chief', status: 'VERIFIED' }, { id: 'e2', name: 'B', title: 'Revenue Officer', status: 'VERIFIED' }], claims: [] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Chief, Revenue Officer' } }, secD).passed, false);

  const revDegD = { candidate: { name: 'Jordan Patel', currentTitle: 'Nursing' }, employers: [{ id: 'e1', name: 'H', title: 'Nursing', status: 'VERIFIED' }], degrees: [{ degree: 'MS Computer Science', status: 'VERIFIED' }, { degree: 'Bachelor of Science', status: 'VERIFIED' }], skills: ['Nursing'], claims: [] };
  for (const h of ['Nursing, MS', 'Nursing | MS', 'Nursing, Bachelor of Science']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: h } }, revDegD).passed, false, `revDeg:${h}`);
  }
  const okDegD = { candidate: { name: 'Jordan Patel', currentTitle: 'Senior Software Engineer' }, employers: [{ id: 'e1', name: 'A', title: 'Senior Software Engineer', status: 'VERIFIED' }], degrees: [{ degree: 'Bachelor of Science', status: 'VERIFIED' }], claims: [] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Senior Software Engineer | Bachelor of Science' } }, okDegD).passed, true);

  const saD = { candidate: { name: 'Jordan Patel' }, certifications: [{ name: 'Certified Solutions Architect II', status: 'VERIFIED' }], claims: [] };
  for (const badSa of ['Certified Solutions Architect I', 'Solutions Architect 1', 'Solutions Architect 3', 'Solutions Architect Ⅲ']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Certs', items: [badSa] }] }, saD).passed, false, `sa:${badSa}`);
  }

  // 5. ATS hyphenated bullet prose
  assert.equal((await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme 2019 - 2022 - Co-led Engineer teams', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, false);
  assert.equal((await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme - Senior Engineer 2019 - 2022', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Acme', title: 'Senior Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, true);

  // 6. Blind review & connector privacy (newline, spaced CJK, extended invisibles, fullwidth @)
  assert.equal(CandidateScrubber.scrubAll('Jo\nLi built it', { candidate: { name: 'Jo Li' } }).includes('Jo'), false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: 'An\nLi\nEngineer' } }, { candidate: { name: 'An Li' } }).isolated, false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: '王 伟 负责平台' } }, { candidate: { name: '王伟' } }).isolated, false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: 'Jor\uFE00dan Pa\u3164t\u{E0041}el' } }, { candidate: { name: 'Jordan Patel' } }).isolated, false);
  assert.throws(() => assertZeroCandidatePii({ query: 'Engineer\nAnLi' }, { candidate: { name: 'An Li' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'person\uFF20example.org' }, null), /CONNECTOR_PRIVACY_VIOLATION/);

  // 7. eval-cache: 6th explicit preferred line NEVER spills into mustHave
  const jd6 = extractCompactJd({ description: 'Requirements:\n' + 'Go preferred\n'.repeat(5) + 'Python preferred\nJava required' }).card;
  assert.equal(jd6.mustHave.some(x => /Python preferred/i.test(x)), false);
  assert.equal(jd6.preferred.length, 5);
  assert.equal(jd6.mustHave.some(x => /Java required/i.test(x)), true);
});

test('Seal 15: malformed skillsPendingConfirmation round-trip & flat object skills, AST summary/exp/split-NFKC category quarantine, apply-pack AST quarantine, Oxford-comma & contraction negations, headline/bare-MS/tech-reverse-merge, passive negation & fallback/alias quarantine & verifySkillProof, ATS Unicode dashes & symbol/quote bullets, variation selector & multiline phone privacy, eval-cache negated-must/long-preferred, status:null in outreach/interview-suite', async () => {
  const { CareerDossier, resolveSkillQuarantine } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, buildCvModel, cvTemplateData, auditCvAtsReadability } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CandidateScrubber, BlindReviewContextBuilder } = require('../../lib/honest-cv/review-panel');
  const { extractCompactJd } = require('../../lib/discovery/eval-cache');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { buildPrepPlan } = require('../../lib/crew/interview-suite');
  const { extractDocxOoxmlText } = require('../../lib/honest-cv/ats-audit');

  // 1. Malformed skillsPendingConfirmation round-trips as true (top-level & nested) + explicit null + flat object skills
  for (const badVal of ['true', 1, 'Rust', { Rust: true }, null]) {
    const dTop = CareerDossier.fromJson({ candidate: { name: 'Jordan' }, skills: { languages: ['Go', 'Rust'] }, skillsPendingConfirmation: badVal });
    const dTopReload = CareerDossier.fromJson(dTop.toJson());
    assert.equal(resolveSkillQuarantine(dTopReload).allBlocked, true, `topAllBlocked:${String(badVal)}`);
    assert.deepEqual(dTopReload.exportForBlindReview().skills.languages, [], `topBlind:${String(badVal)}`);

    const dCand = CareerDossier.fromJson({ candidate: { name: 'Jordan', skillsPendingConfirmation: badVal }, skills: { languages: ['Go', 'Rust'] } });
    const dCandReload = CareerDossier.fromJson(dCand.toJson());
    assert.equal(resolveSkillQuarantine(dCandReload).allBlocked, true, `candAllBlocked:${String(badVal)}`);
    assert.deepEqual(dCandReload.exportForBlindReview().skills.languages, [], `candBlind:${String(badVal)}`);
  }
  const flatReload = CareerDossier.fromJson({ candidate: { name: 'Jordan' }, employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }], skills: [{ name: 'Rust', status: null }], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Used Rust.' }] });
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, flatReload).passed, false);

  // 2. DocGenerator AST unconfirmed summary, experience & split/NFKC quarantined categories
  const unconfAst = {
    schemaVersion: '1.0',
    candidate: { name: 'Jordan', contact: { email: 'j@e.org' } },
    summary: { text: 'SECRET_SUM', status: null, pendingConfirmation: true },
    experience: [{ employer: 'Acme', title: 'Eng', status: 'CONFIRM', pendingConfirmation: true, bullets: [{ text: 'SECRET_EXP' }] }],
    skillsPendingConfirmation: ['Rust'],
    skillGroups: [
      { category: 'Languages | Rust', items: ['Go'] },
      { category: 'Go & Rust', items: ['Go'] },
      { category: '\uFF32\uFF55\uFF53\uFF54', items: ['Go'] }
    ]
  };
  const mUnconf = buildCvModel(unconfAst);
  assert.equal(mUnconf.summary, '');
  assert.equal(mUnconf.experience.length, 0);
  assert.equal(mUnconf.skillGroups.length, 0);
  assert.equal(DocGenerator.generateCvHtml(unconfAst).includes('SECRET_SUM'), false);
  assert.equal(DocGenerator.generatePlainTextAts(unconfAst).includes('Rust'), false);
  assert.equal(cvTemplateData(unconfAst).skillGroups.length, 0);
  assert.equal(auditCvAtsReadability(unconfAst, { keywords: ['SECRET_SUM'] }).keywordCoverage.matched.includes('SECRET_SUM'), false);

  // 3. Apply-pack normalize-and-render AST quarantine + cv-document unconfirmed experience, bare MS, headline negation, Oxford/contraction negations, tech reverse-merge
  const wsAst = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-r3l-ast-'));
  try {
    const astD = {
      candidate: { name: 'Jordan Patel', currentTitle: 'Eng' },
      employers: [{ id: 'e1', name: 'Acme', title: 'Eng', startYear: 2020, isCurrent: true, status: 'VERIFIED' }],
      skills: { languages: ['Go', 'Rust'] },
      claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built Go services.' }]
    };
    const astInput = {
      schemaVersion: '1.0',
      candidate: { name: 'Jordan Patel', headline: 'Eng', skillsPendingConfirmation: ['Rust'] },
      summary: { text: 'Built Go services [C-01].', claimIds: ['C-01'] },
      experience: [{ employer: 'Acme', title: 'Eng', startDate: '2020', endDate: 'Present', isCurrent: true, bullets: [{ text: 'Built Go services [C-01].', claimIds: ['C-01'] }] }],
      skillGroups: [{ category: 'Languages', items: ['Go', 'Rust'] }]
    };
    assert.throws(() => ApplyPackGenerator.writeApplyPack(wsAst, 'Acme', 'Eng', { dossier: astD, tailoredCv: astInput, blockers: [] }), /GUARDRAIL_VIOLATION/);
    const { normalizeTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
    const normRendered = normalizeTailoredCvDocument(astInput, astD);
    assert.deepEqual(normRendered.skillGroups, [{ category: 'Languages', items: ['Go'] }]);
  } finally {
    fs.rmSync(wsAst, { recursive: true, force: true });
  }

  const baseD = { candidate: { name: 'Jordan Patel', currentTitle: 'Eng' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }], skills: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built APIs.' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Acme', title: 'Eng', status: 'CONFIRM', pendingConfirmation: true, bullets: [] }] }, baseD).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: '\uFF32\uFF55\uFF53\uFF54', items: ['Go'] }] }, { ...baseD, skills: ['Go', 'Rust'], skillsPendingConfirmation: ['Rust'] }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Skills', items: ['MS'] }] }, { ...baseD, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reviewed MS curricula.' }] }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Rust' } }, { ...baseD, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Never used Rust.' }] }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, summary: { text: 'Used Rust [C-01].', claimIds: ['C-01'] } }, { ...baseD, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Rust was not used.' }] }).passed, false);

  for (const negTxt of [
    'Evaluated options without Go, Python, or Rust.',
    'No experience with Go, Java, or Rust.',
    "Didn't use Rust.",
    'Didn\u2019t use Rust.',
    "Don't use Rust.",
    "Haven't used Rust.",
    'Cannot use Rust.',
    'Did not ever use Rust.',
    'Never wrote Rust.',
    'Rust not used.'
  ]) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, { ...baseD, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: negTxt }] }).passed, false, `neg3l:${negTxt}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, { ...baseD, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reduced latency without downtime using Rust.' }] }).passed, true);

  // Reverse degree merge must not over-block verified tech skill between role & degree
  const techDegD = { candidate: { name: 'Jordan Patel', currentTitle: 'Senior Software Engineer' }, employers: [{ id: 'e1', name: 'Acme', title: 'Senior Software Engineer', status: 'VERIFIED' }], degrees: [{ degree: 'Bachelor of Science', status: 'VERIFIED' }], skills: ['Python'], claims: [] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Senior Software Engineer | Python | Bachelor of Science' } }, techDegD).passed, true);

  // 4. ClaimVerifier fallback/alias quarantine & verifySkillProof
  assert.equal(ClaimVerifier.verifyDraft({ candidate: { name: 'J' }, employers: [{ id: 'e1', name: 'A', status: 'VERIFIED' }], skills: ['Rust programming'], skillsPendingConfirmation: ['Rust'], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built services.' }] }, 'Built services with Rust [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft({ candidate: { name: 'J' }, employers: [{ id: 'e1', name: 'A', status: 'VERIFIED' }], skills: ['Go', 'Golang'], skillsStatus: { Golang: 'CONFIRM' }, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built services.' }] }, 'Built services with Golang [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifySkillProof({ skills: { languages: ['Rust'] }, skillsPendingConfirmation: ['Rust'], claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Used Rust.' }] }).passed, false);
  assert.equal(ClaimVerifier.verifySkillProof({ skills: { languages: [{ name: 'Go', status: 'VERIFIED' }] }, claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Built Go.' }] }).passed, true);
  assert.equal(ClaimVerifier.verifySkillProof({ skills: ['FakeSkill'], claims: [] }).totalSkills, 1);

  // 5. ATS Unicode dashes & symbol/quote-led bullets
  const expAcme = [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }];
  for (const badLine of [
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Co\u2011led Engineer teams',
    'Jordan Patel jordan@example.org Acme 2019 \u2013 2022 \u2013 Led Engineer teams',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Engineer-led teams',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Co-led, Engineer teams',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Managed $2M Engineer budget',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Cut ~30% Engineer toil',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - Led (3) Engineer teams',
    'Jordan Patel jordan@example.org Acme 2019 - 2022 - "Co-led" Engineer teams'
  ]) {
    assert.equal((await runAtsRoundTrip(Buffer.from(badLine, 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: expAcme }, { format: 'txt' })).readingOrderOk, false, `ats3l:${badLine}`);
  }
  assert.equal((await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme - Senior Engineer 2019 - 2022', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: [{ employer: 'Acme', title: 'Senior Engineer', startDate: '2019', endDate: '2022' }] }, { format: 'txt' })).readingOrderOk, true);

  // 6. Variation selectors supplement & multiline phone
  assert.equal(CandidateScrubber.scrubAll('王\u{E0100}\n伟 built it', { candidate: { name: '王伟' } }).includes('伟'), false);
  assert.equal(BlindReviewContextBuilder.auditIsolation({ draft: { content: '王\u{E0100}\n伟 built it' } }, { candidate: { name: '王伟' } }).isolated, false);
  assert.throws(() => assertZeroCandidatePii({ query: '王\u{E0100}\n伟 built it' }, { candidate: { name: '王伟' } }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: '+1 202\n555 0100' }, null), /CONNECTOR_PRIVACY_VIOLATION/);

  // 7. eval-cache: negated-must dropped, requirements-preferred & >140-char preferred stay out of mustHave
  const longPref = 'A'.repeat(145) + ' preferred';
  const jd3l = extractCompactJd({ description: 'Requirements:\n' + 'Go preferred\n'.repeat(5) + `${longPref}\nExperience gathering requirements preferred\nPython not required\nJava not required\nDocker is not required\nRust required` }).card;
  assert.equal(jd3l.mustHave.some(x => /not required/i.test(x)), false);
  assert.equal(jd3l.mustHave.some(x => /preferred/i.test(x)), false);
  assert.equal(jd3l.mustHave.some(x => /Rust required/i.test(x)), true);

  // 8. outreach & interview-suite reject status:null claims and stories
  const outRes = OutreachGenerator.generateOutreach({ persona: 'HIRING_MANAGER', jobRecord: { title: 'Eng', company: 'Acme' }, dossier: { candidate: { name: 'J' }, claims: [{ id: 'C-1', status: null, text: 'SECRET_NULL' }] } });
  assert.equal(outRes.claimVerified, false);
  assert.equal(outRes.message.includes('SECRET_NULL'), false);
  const prepRes = buildPrepPlan({ job: { title: 'Eng' }, dossier: { claims: [{ id: 'C-1', status: null, text: 'X' }], stories: [{ id: 'S-1', claimId: 'C-1', status: null, title: 'NULL_STORY' }] } });
  assert.equal(JSON.stringify(prepRes).includes('NULL_STORY'), false);
});

test('Seal 16: flat & custom skill bucket round-trip, NFKC/NBSP & compound quarantine, custom template AST sanitization, headline & doc-scoped quarantine, expanded negations, [CONFIRM] claim rejection, ATS post-date bullet cut, eval-cache preferred header precedence, sibling status:null & role-playbooks bullet extraction', async () => {
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, buildCvModel } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { extractCompactJd } = require('../../lib/discovery/eval-cache');
  const { StarRStoryBank } = require('../../lib/crew/interview-story-bank');
  const { MultiVacancyStrategist } = require('../../lib/honest-cv/multi-vacancy');
  const { extractRequirementItems, buildJdEvidenceMatrix } = require('../../lib/honest-cv/role-playbooks');
  const { evaluateRole } = require('../../lib/discovery/role-evaluator');

  // 1. Flat skill array & custom bucket round-trip preserve entries AND quarantine
  const flatRound = CareerDossier.fromJson(CareerDossier.fromJson({
    employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }],
    skills: [{ name: 'Rust', status: null }, { name: 'Go', status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built services with Go and Rust.' }]
  }).toJson());
  const flatProof = ClaimVerifier.verifySkillProof(flatRound);
  assert.equal(flatProof.passed, false);
  assert.equal(flatProof.totalSkills, 2);
  assert.deepEqual(flatProof.proven.map(p => p.skill), ['Go']);
  assert.deepEqual(flatProof.unproven.map(p => p.skill), ['Rust']);

  const customBucketRound = CareerDossier.fromJson(CareerDossier.fromJson({
    employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }],
    skills: { tools: [{ name: 'Rust', status: 'CONFIRM' }, { name: 'Go', status: 'VERIFIED' }] },
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built services with Go and Rust.' }]
  }).toJson());
  assert.equal(ClaimVerifier.verifySkillProof(customBucketRound).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, customBucketRound).passed, false);

  // 2. NFKC/NBSP & compound quarantine across buildCvModel, verifyTailoredCvDocument, ClaimVerifier
  const nameOnlyCand = { name: 'Jordan Patel' };
  const candidate = { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } };
  const claimRust = { id: 'C-01', status: 'VERIFIED', text: 'Used Go and Rust.' };
  const dossierGR = { candidate: nameOnlyCand, skills: ['Go', 'Rust'], claims: [claimRust] };
  const fullwidthRust = '\uFF32\uFF55\uFF53\uFF54';
  const astFwCat = { schemaVersion: '1.0', candidate: nameOnlyCand, summary: { text: '' }, experience: [], skillsPendingConfirmation: [fullwidthRust], skillGroups: [{ category: fullwidthRust, items: ['Go'] }] };
  assert.equal(buildCvModel(astFwCat).skillGroups.length, 0);
  const fwCatRes = verifyTailoredCvDocument(astFwCat, dossierGR);
  assert.equal(fwCatRes.passed, false);
  assert.ok(fwCatRes.violations.some(v => v.code === 'UNVERIFIED_CATEGORY'), JSON.stringify(fwCatRes.violations));

  const dNbsp = CareerDossier.fromJson({
    candidate: { name: 'Jordan' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }],
    skills: { languages: [{ name: 'Power\u00A0BI', status: 'CONFIRM' }] },
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built Power BI reports.' }]
  });
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan' }, skillGroups: [{ category: 'BI', items: ['Power BI'] }] }, dNbsp).passed, false);

  const astCompound = { schemaVersion: '1.0', candidate, summary: { text: '' }, experience: [], skillsPendingConfirmation: ['Rust'], skillGroups: [{ category: 'L', items: [fullwidthRust, 'Go & Rust', 'Go'] }] };
  assert.deepEqual(buildCvModel(astCompound).skills, ['Go']);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Go and Rust'] }] }, { ...dossierGR, skillsPendingConfirmation: ['Rust'] }).passed, false);
  assert.equal(ClaimVerifier.verifyDraft({ ...dossierGR, skillsPendingConfirmation: ['Rust'] }, `Built services with ${fullwidthRust} [C-01].`).passed, false);

  // 3. Custom HTML template AST sanitization blocks unconfirmed summary, experience & bullets
  const { cvTemplateData } = require('../../lib/honest-cv/doc-generator');
  const astTpl = { schemaVersion: '1.0', summary: { text: 'SECRET', status: null }, experience: [{ employer: 'PENDING', pendingConfirmation: true }, { employer: 'ACME', status: 'VERIFIED', bullets: [{ text: 'HIDDEN_B', status: 'CONFIRM' }, { text: 'GOOD_B', status: 'VERIFIED' }] }] };
  const customHtml = DocGenerator.generateCvHtml(astTpl, { template: '<p>{{summary.text}} {{#each experience}}{{employer}}{{/each}}</p>' });
  assert.equal(customHtml.includes('SECRET'), false);
  assert.equal(customHtml.includes('PENDING'), false);
  assert.equal(customHtml.includes('ACME'), true);
  const tplData = cvTemplateData(astTpl);
  assert.equal(tplData.summary.text, '');
  assert.deepEqual(tplData.experience.map(e => e.employer), ['ACME']);
  assert.deepEqual(tplData.experience[0].bullets.map(b => b.text), ['GOOD_B']);

  // 4. Headline quarantine & doc-scoped skillsPendingConfirmation in checkEntryText
  const dUsedRust = { candidate: { ...nameOnlyCand, currentTitle: 'Engineer' }, employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }], skills: ['Go', 'Rust'], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Used Rust.' }] };
  const hlRes1 = verifyTailoredCvDocument({ candidate: { ...nameOnlyCand, headline: 'Rust' } }, { ...dUsedRust, skillsPendingConfirmation: ['Rust'] });
  assert.equal(hlRes1.passed, false);
  assert.ok(hlRes1.violations.some(v => v.code === 'UNVERIFIED_HEADLINE'), JSON.stringify(hlRes1.violations));
  const hlRes2 = verifyTailoredCvDocument({ candidate: { ...nameOnlyCand, headline: 'Engineer | Rust' } }, { ...dUsedRust, skillsPendingConfirmation: ['Rust'] });
  assert.equal(hlRes2.passed, false);
  assert.ok(hlRes2.violations.some(v => v.code === 'UNVERIFIED_HEADLINE'), JSON.stringify(hlRes2.violations));
  const docScRes = verifyTailoredCvDocument({ candidate: nameOnlyCand, skillsPendingConfirmation: ['Rust'], summary: { text: 'Used Rust [C-01].' } }, dUsedRust);
  assert.equal(docScRes.passed, false);
  assert.ok(docScRes.violations.some(v => v.code === 'UNSUPPORTED_TOOL'), JSON.stringify(docScRes.violations));

  // 5. Expanded negations & [CONFIRM] claim rejection in verifyTailoredCvDocument, verifySkillProof, verifyDraft
  const negD = (text) => ({ candidate: { name: 'Jordan Patel', currentTitle: 'Eng' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }], skills: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text }] });
  for (const negText of [
    'Rust was not used.',
    'Never used Rust.',
    'Unfamiliar with Rust.',
    'Not familiar with Rust.',
    'Zero Rust experience.',
    'Has yet to use Rust.',
    'Has not yet used Rust.',
    'Did not learn Rust.',
    'Never used the Rust language.'
  ]) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, negD(negText)).passed, false, `cvNeg:${negText}`);
    assert.equal(ClaimVerifier.verifySkillProof(negD(negText), ['Rust']).passed, false, `proofNeg:${negText}`);
  }
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, negD('Reduced latency without downtime using Rust.')).passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(negD('Reduced latency without downtime using Rust.'), ['Rust']).passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(negD('Used Rust [CONFIRM].'), ['Rust']).passed, false);
  assert.equal(ClaimVerifier.verifyDraft(negD('Used Rust [CONFIRM].'), 'Used Rust [C-01].').passed, false);

  // 6. ATS post-date bullet cut
  const badAts = await runAtsRoundTrip(
    Buffer.from('Jordan Patel jordan@example.org Acme 2019 - 2022 - Engineer mentoring improved retention', 'utf8'),
    { candidate, experience: [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }] },
    { format: 'txt' }
  );
  assert.equal(badAts.readingOrderOk, false);
  assert.equal(badAts.allCriticalRecalled, false);
  const goodAts = await runAtsRoundTrip(
    Buffer.from('Jordan Patel jordan@example.org Acme - Senior Engineer 2019 - 2022', 'utf8'),
    { candidate, experience: [{ employer: 'Acme', title: 'Senior Engineer', startDate: '2019', endDate: '2022' }] },
    { format: 'txt' }
  );
  assert.equal(goodAts.readingOrderOk, true);

  // 7. eval-cache: "Preferred requirements:" routes items to preferred, not mustHave
  const jdPref = extractCompactJd({ description: 'Preferred requirements:\nExperience with Rust' }).card;
  assert.deepEqual(jdPref.mustHave, []);
  assert.deepEqual(jdPref.preferred, ['Experience with Rust']);

  // 8. Sibling status:null / [CONFIRM] / role-playbooks bullet extraction / role-evaluator story gating
  const storyDs = {
    employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }],
    claims: [{ id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'Reduced latency by 20%.' }],
    stories: [{ id: 'S-1', claimId: 'C-1', status: null, pendingConfirmation: true, confirmed: false, title: 'NULL_STORY', situation: 'Reduced latency by 20%.', task: 'Cut latency.', action: 'Tuned cache.', result: 'Reduced latency by 20%.', reflection: 'Lesson.' }]
  };
  assert.equal(StarRStoryBank.verifyStoryProvenance(storyDs, storyDs.stories[0]).passed, false);
  assert.equal(new StarRStoryBank(storyDs).generateInterviewPack({}).markdown.includes('NULL_STORY'), false);
  assert.equal(new StarRStoryBank(storyDs).generateInterviewPack({}, ['S-1']).markdown.includes('NULL_STORY'), false);

  const mv = MultiVacancyStrategist.evaluateCompanyVacancies(
    'Acme',
    [{ id: 'j1', title: 'Lead A' }, { id: 'j2', title: 'Lead B' }],
    { dossier: { candidate: { currentTitle: 'CTO [CONFIRM]', titleStatus: 'CONFIRM' }, claims: [{ id: 'C-NULL', status: null, text: 'X' }] } }
  ).convergentCv;
  assert.equal(mv.convergentHeadline.includes('CTO'), false);
  assert.deepEqual(mv.coreClaimIds, []);

  const reqs = extractRequirementItems('Requirements:\n- 5+ years Kubernetes required\n- Go preferred');
  assert.equal(reqs.length, 2);
  assert.equal(reqs[0].priority, 'must');
  assert.equal(reqs[1].priority, 'preferred');

  const matrix = buildJdEvidenceMatrix(
    'Requirements:\n- Experience operating Kubernetes clusters across multi-region cloud environments',
    {
      claims: [
        { id: 'C-HID', status: 'VERIFIED', visibility: 'hidden', text: 'Managed Kubernetes clusters.' },
        { id: 'C-NULL', status: null, text: 'Managed Kubernetes clusters.' },
        { id: 'C-CONF', status: 'VERIFIED', text: 'Managed Kubernetes clusters [CONFIRM].' }
      ]
    }
  ).matrix;
  assert.deepEqual(matrix[0].claimIds, []);

  const ev = evaluateRole({
    job: { title: 'Backend Engineer', company: 'Acme', description: 'Requirements:\n- Reduced latency experience' },
    dossier: {
      candidate: { name: 'Jordan' },
      claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Reduced latency by 20%.' }],
      stories: [
        { id: 'S-NULL', claimId: 'C-1', status: null, title: 'NULL_EV_STORY', situation: 'Reduced latency.' },
        { id: 'S-OK', claimId: 'C-1', status: 'VERIFIED', title: 'OK_EV_STORY', situation: 'Reduced latency.' }
      ]
    }
  });
  assert.equal(JSON.stringify(ev).includes('NULL_EV_STORY'), false);
  assert.equal(JSON.stringify(ev).includes('OK_EV_STORY'), true);
});

test('Seal 17: C vs C++ & [C-xx] tags, bulk quarantine precision, scoped zero negation, non-AST compound skill leaks, cvTemplateData AST edge fields, claim.statement [CONFIRM], duplicate UNVERIFIED_CLAIM, doc-scoped whitespace, ATS 1-word & trailing-location bullets, sibling gates', async () => {
  const { CareerDossier, resolveSkillQuarantine } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, cvTemplateData } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { StarRStoryBank } = require('../../lib/crew/interview-story-bank');
  const { MultiVacancyStrategist } = require('../../lib/honest-cv/multi-vacancy');
  const { extractRequirementItems, buildJdEvidenceMatrix } = require('../../lib/honest-cv/role-playbooks');
  const { evaluateRole } = require('../../lib/discovery/role-evaluator');

  // 1. C vs C++ & [C-01] citation tags when 'C' is quarantined
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['C'] }).containsQuarantinedSkill('C++'), false);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['C'] }).containsQuarantinedSkill('Objective-C'), false);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['C'] }).containsQuarantinedSkill('Go + Rust'), false);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['Rust'] }).containsQuarantinedSkill('Go + Rust'), true);
  const dCpp = {
    candidate: { name: 'Jordan Patel' },
    employers: [{ id: 'e1', name: 'Apex', title: 'Engineer', status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built C++ router and Python API.' }],
    skills: ['Python', 'C++', 'C'],
    skillsPendingConfirmation: ['C']
  };
  assert.equal(ClaimVerifier.verifyDraft(dCpp, 'Built Python API [C-01].').passed, true);
  assert.equal(ClaimVerifier.verifyDraft({ ...dCpp, claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built Objective-C app.' }] }, 'Built Objective-C app [C-01].').passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(dCpp, ['C++']).passed, true);
  assert.equal(ClaimVerifier.verifySkillProof({ claims: [{ id: 'C-01', status: 'VERIFIED', text: 'Used C++.' }] }, ['C']).passed, false);
  assert.deepEqual(normalizeTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['C++'] }] }, dCpp).skillGroups.flatMap(g => g.items), ['C++']);

  // 2. Bulk skill quarantine does NOT poison verified headline / unrelated claim tool; doc-scoped bulk quarantine blocks cited skill
  const dBulk = {
    candidate: { name: 'Jordan Patel', currentTitle: 'Senior Backend Engineer' },
    employers: [{ id: 'e1', name: 'Apex', title: 'Senior Backend Engineer', startYear: 2022, isCurrent: true, status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Reduced latency by 20% across Kubernetes clusters.' }],
    skills: { languages: ['Rust'] },
    skillsPendingConfirmation: true
  };
  const bulkDoc = normalizeTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, experience: [{ employer: 'Apex', title: 'Senior Backend Engineer', startDate: '2022', isCurrent: true, bullets: [] }] }, dBulk);
  assert.equal(verifyTailoredCvDocument(bulkDoc, dBulk).passed, true);
  assert.equal(ClaimVerifier.verifyDraft(dBulk, 'Reduced latency by 20% across Kubernetes clusters [C-01].').passed, true);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillsPendingConfirmation: true, summary: { text: 'Used Go [C-01].' } }, { candidate: { name: 'Jordan Patel' }, skills: ['Go'], claims: [{ id: 'C-01', status: 'VERIFIED', text: 'Used Go.' }] }).passed, false);

  // 3. Scoped zero negation (zero false-positives on true CV phrasings; catches zero/lacks/coordinated passive negation)
  const mkD = (text) => ({ candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }], skills: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text }] });
  assert.equal(ClaimVerifier.verifyDraft(mkD('Migrated services with zero customer impact using Rust.'), 'Migrated services with zero customer impact using Rust [C-01].').passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(mkD('Migrated services with zero customer impact using Rust.'), ['Rust']).passed, true);
  assert.equal(ClaimVerifier.verifyDraft(mkD('Cut toil to zero using Terraform.'), 'Cut toil to zero using Terraform [C-01].').passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(mkD('Cut toil to zero using Terraform.'), ['Terraform']).passed, true);
  for (const neg of ['Zero experience with Rust.', 'Zero production experience with Rust.', 'Zero Rust experience.', 'Lacks experience with Rust.', 'Lacks Rust experience.', 'Rust and Go were not used.']) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: ['Rust'] }] }, mkD(neg)).passed, false, `cv3n:${neg}`);
    assert.equal(ClaimVerifier.verifySkillProof(mkD(neg), ['Rust']).passed, false, `proof3n:${neg}`);
    assert.equal(ClaimVerifier.verifyDraft(mkD(neg), 'Used Rust [C-01].').passed, false, `draft3n:${neg}`);
  }

  // 4. Non-AST compound quarantined skills stripped across TXT, {{{cv.html}}}, blind review, and JSON Resume
  const dComp = { candidate: { name: 'Jordan Patel' }, skills: { languages: ['Go & Rust', 'Go'] }, skillsPendingConfirmation: ['Rust'] };
  assert.equal(DocGenerator.generatePlainTextAts(dComp).includes('Rust'), false);
  assert.equal(DocGenerator.generateCvHtml(dComp, { template: '<div>{{{cv.html}}}</div>' }).includes('Rust'), false);
  assert.deepEqual(CareerDossier.fromJson(dComp).exportForBlindReview().skills.languages, ['Go']);
  assert.equal(JSON.stringify(dossierToJsonResume(dComp)).includes('Rust'), false);

  // 5. cvTemplateData + {{{cv.html}}} sanitize AST headlineStatus:null, education, experience[].location, candidate.name/contact
  const shellHtml = DocGenerator.generateCvHtml(
    { schemaVersion: '1.0', summary: { text: '' }, experience: [], candidate: { name: 'J [CONFIRM]', headline: 'CTO', headlineStatus: null, contact: { email: 'a@b.c [CONFIRM]' } }, education: ['PhD [CONFIRM]'] },
    { template: '<p>{{candidate.name}}|{{candidate.contact.email}}|{{#each education}}{{this}}{{/each}}|{{{cv.html}}}</p>' }
  );
  assert.equal(shellHtml.includes('CTO'), false);
  assert.equal(shellHtml.includes('[CONFIRM]'), false);
  const tdLoc = cvTemplateData({ schemaVersion: '1.0', summary: { text: '' }, experience: [{ employer: 'ACME', location: 'Berlin [CONFIRM]', status: 'VERIFIED' }] });
  assert.equal(tdLoc.experience[0].location, '');

  // 6. Mixed text + statement containing [CONFIRM] rejected across verifier & siblings
  const dMixed = { candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }], skills: ['Rust'], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Used Rust.', statement: 'Used Rust [CONFIRM].' }], stories: [{ id: 'S-1', claimId: 'C-01', status: 'VERIFIED', title: 'MIXED_STORY', situation: 'Used Rust.', task: 'T', action: 'A', result: 'Used Rust.', reflection: 'R' }] };
  assert.equal(ClaimVerifier.verifyDraft(dMixed, 'Used Rust [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(dMixed, ['Rust']).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, summary: { text: 'Used Rust [C-01].' } }, dMixed).passed, false);
  assert.equal(new StarRStoryBank(dMixed).generateInterviewPack({}).markdown.includes('MIXED_STORY'), false);
  assert.deepEqual(MultiVacancyStrategist.evaluateCompanyVacancies('Acme', [{ id: '1', title: 'A' }, { id: '2', title: 'B' }], { dossier: dMixed }).convergentCv.coreClaimIds, []);
  assert.deepEqual(buildJdEvidenceMatrix('Requirements:\n- Used Rust in production systems', dMixed).matrix[0].claimIds, []);
  assert.equal(JSON.stringify(evaluateRole({ job: { title: 'Eng', description: 'Used Rust' }, dossier: dMixed })).includes('MIXED_STORY'), false);

  // 7. No duplicate UNVERIFIED_CLAIM when cited via both claimIds & inline [C-01] (with Rust in skills)
  const dupRes = ClaimVerifier.verifyDraft(
    { candidate: { name: 'Jordan Patel' }, skills: ['Rust'], claims: [{ id: 'C-01', status: 'VERIFIED', text: 'Used Rust [CONFIRM].' }] },
    'Used Rust [C-01].',
    { claimIds: ['C-01'] }
  );
  assert.equal(dupRes.passed, false);
  assert.equal(dupRes.violations.filter(v => v.code === 'UNVERIFIED_CLAIM').length, 1);

  // 8. Doc-scoped whitespace collapse blocks 'Used Data  Modeling [C-01].'
  const dDM = { candidate: { name: 'Jordan Patel' }, claims: [{ id: 'C-01', status: 'VERIFIED', text: 'Used Data Modeling.' }] };
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillsStatus: { 'Data Modeling': null }, summary: { text: 'Used Data  Modeling [C-01].' } }, dDM).passed, false);

  // 9. ATS post-date 1-word & trailing-location bullets cut
  const expAcme = [{ employer: 'Acme', title: 'Engineer', startDate: '2019', endDate: '2022' }];
  const oneWordAts = await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme 2019 - 2022 - Engineer', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: expAcme }, { format: 'txt' });
  assert.equal(oneWordAts.readingOrderOk, false);
  assert.equal(oneWordAts.allCriticalRecalled, false);
  const locAts = await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme 2019 - 2022 London - Engineer mentoring improved retention', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: expAcme }, { format: 'txt' });
  assert.equal(locAts.readingOrderOk, false);
  assert.equal(locAts.allCriticalRecalled, false);

  // 10. MultiVacancyStrategist profile title status:null & role-playbooks explicit required under preferred header
  const mvNull = MultiVacancyStrategist.evaluateCompanyVacancies('Acme', [{ id: '1', title: 'Lead A' }, { id: '2', title: 'Lead B' }], { currentTitle: 'CTO', currentTitleStatus: null }).convergentCv;
  assert.equal(mvNull.convergentHeadline.includes('CTO'), false);
  const prefMust = extractRequirementItems('Preferred requirements:\n- 5+ years Kubernetes required');
  assert.equal(prefMust[0].priority, 'must');
});

test('Seal 18: unspaced + compounds, C/Go precision, unified negation engine (zero false positives/negatives), compound bucket labels, bulk+explicit merge, AST/non-AST candidate & cred confirmation, claim.statement survival & sibling exports, YYYY-MM ATS cutoff, negated requirements dropped', async () => {
  const { CareerDossier, resolveSkillQuarantine } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, buildCvModel, cvTemplateData } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { buildPrepPlan } = require('../../lib/crew/interview-suite');
  const { extractRequirementItems, buildJdEvidenceMatrix } = require('../../lib/honest-cv/role-playbooks');

  const mkD = (text, extra = {}, claimExtra = {}) => ({
    candidate: { name: 'Jordan Patel' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }],
    skills: [],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text, ...claimExtra }],
    ...extra
  });
  const mkS = (item) => ({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Lang', items: [item] }] });

  // 1. Unspaced + compound splitting (Go+Rust/Rust+Go blocked; C++/C++17 preserved)
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['Rust'] }).isSkillNameAllowed('Go+Rust'), false);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['Rust'] }).isSkillNameAllowed('Rust+Go'), false);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['C'] }).containsQuarantinedSkill('C++'), false);
  assert.equal(resolveSkillQuarantine({ skillsPendingConfirmation: ['C'] }).containsQuarantinedSkill('C++17'), false);
  const dPlus = mkD('Used Go.', { skills: { languages: ['Go+Rust', 'Rust+Go', 'Go'] }, skillsPendingConfirmation: ['Rust'] });
  assert.equal(DocGenerator.generatePlainTextAts(dPlus).includes('Rust'), false);
  assert.equal(DocGenerator.generateCvHtml(dPlus, { template: '<div>{{{cv.html}}}</div>' }).includes('Rust'), false);
  assert.deepEqual(CareerDossier.fromJson(dPlus).exportForBlindReview().skills.languages, ['Go']);
  assert.equal(JSON.stringify(dossierToJsonResume(dPlus)).includes('Rust'), false);
  assert.equal(verifyTailoredCvDocument(mkS('Go+Rust'), dPlus).passed, false);

  // 2. C & Go standalone precision + Objective-C / C++ intact when C quarantined
  assert.equal(ClaimVerifier.verifyDraft(mkD('Used Python tools.', { skills: ['Python', 'C'], skillsPendingConfirmation: ['C'] }), 'Used C and Python [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(mkD('Used C.', { skills: ['C'], skillsPendingConfirmation: ['C'] }), 'Used C [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(mkD('Built C and Python tools.', { skills: ['C', 'Python'], skillsPendingConfirmation: ['C'] }), 'Built C and Python tools [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifyDraft(mkD('Used C++.', { skills: ['C++'], skillsPendingConfirmation: ['C'] }), 'Used C [C-01].').passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'C++', items: ['C++'] }] }, mkD('Used C++.', { skills: ['C++', 'C'], skillsPendingConfirmation: ['C'] })).passed, true);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Objective-C' } }, mkD('Built Objective-C app.', { skills: ['Objective-C', 'C'], skillsPendingConfirmation: ['C'] })).passed, true);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'C Engineer' }, skillGroups: [{ category: 'L', items: ['C'] }] }, mkD('Built Objective-C app for C-suite.')).passed, false);
  assert.equal(verifyTailoredCvDocument(mkS('C'), mkD('Briefed C-suite leaders.')).passed, false);
  assert.equal(verifyTailoredCvDocument(mkS('C'), mkD('Used Objective-C.')).passed, false);
  assert.equal(ClaimVerifier.verifyDraft(mkD('Led go-live of the ERP rollout.', { skills: ['Go'], skillsPendingConfirmation: ['Go'] }), 'Led go-live of the ERP rollout [C-01].').passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(mkD('Rust and Go were not used.', {}, { tools: ['Rust'] }), ['Rust']).passed, false);

  // 3. Unified negation engine (zero false positives AND zero false negatives)
  assert.equal(ClaimVerifier.verifyDraft(mkD('Migrated billing to Rust and customers were not affected.'), 'Migrated billing to Rust and customers were not affected [C-01].').passed, true);
  assert.equal(ClaimVerifier.verifySkillProof(mkD('Migrated billing to Rust and customers were not affected.'), ['Rust']).passed, true);
  for (const neg of [
    'Zero commercial Rust experience.',
    'Zero real-world Rust experience.',
    'Zero direct production Rust experience.',
    'Zero hands-on production Rust experience.',
    'Zero Rust and Go experience.',
    'No commercial experience with Rust.',
    'Lacks commercial experience with Rust.',
    'Lacks experience using Rust.',
    'Lacks prior Rust experience.',
    'Neither Rust nor Go was used.',
    'Rust, Go, Python, Terraform, Docker, and Kubernetes were not used.'
  ]) {
    assert.equal(verifyTailoredCvDocument(mkS('Rust'), mkD(neg)).passed, false, `cv3o:${neg}`);
    assert.equal(ClaimVerifier.verifySkillProof(mkD(neg), ['Rust']).passed, false, `proof3o:${neg}`);
    assert.equal(ClaimVerifier.verifyDraft(mkD(neg), 'Used Rust [C-01].').passed, false, `draft3o:${neg}`);
  }
  assert.equal(ClaimVerifier.verifyDraft(mkD('Rust and Go were not used.'), 'Used Go [C-01].').passed, false);

  // 4. Compound category bucket label stripped across all renders/exports
  const dBucket = { candidate: { name: 'Jordan Patel' }, skills: { 'Go & Rust': ['Go'], Core: ['Python'] }, skillsPendingConfirmation: ['Rust'] };
  assert.equal(DocGenerator.generatePlainTextAts(dBucket).includes('Go & Rust'), false);
  assert.equal(DocGenerator.generateCvHtml(dBucket, { template: '<div>{{{cv.html}}}</div>' }).includes('Go &amp; Rust'), false);
  assert.equal(Object.keys(CareerDossier.fromJson(dBucket).exportForBlindReview().skills).includes('Go & Rust'), false);
  assert.equal(JSON.stringify(dossierToJsonResume(dBucket)).includes('Rust'), false);

  // 5. Bulk + explicit doc-scoped quarantine merge & doc-scoped bulk headline block
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, summary: { text: 'Used Rust [C-01].' }, skillsPendingConfirmation: ['Rust'] }, { ...mkD('Used Rust.'), skills: ['Go'], skillsPendingConfirmation: true }).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'Engineer | Go' }, skillsPendingConfirmation: true }, { candidate: { name: 'Jordan Patel', currentTitle: 'Engineer' }, employers: [{ id: 'e1', name: 'Acme', title: 'Engineer', status: 'VERIFIED' }], skills: ['Go'], claims: [] }).passed, false);

  // 6. AST & non-AST candidate/cred confirmation flags & zero [object Object]
  const astBad = { schemaVersion: '1.0', candidate: { name: 'Jordan Patel', headline: 'Engineer', headlineStatus: null, pendingConfirmation: true }, summary: { text: 'SECRET', status: null }, experience: [{ employer: 'PEND', pendingConfirmation: true }], education: [{ degree: 'MBA', status: null }, { degree: 'MSc', institution: 'MIT', year: '2020 [CONFIRM]', status: 'VERIFIED' }], certifications: [{ name: 'CKA', issuer: 'CNCF', year: '2023', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument(astBad, mkD('Built APIs.', { candidate: { name: 'Jordan Patel', currentTitle: 'Engineer' } })).passed, false);
  const astNorm = normalizeTailoredCvDocument(astBad, { candidate: { name: 'Jordan Patel', currentTitle: 'Engineer' } });
  assert.equal(DocGenerator.generateCvHtml(astNorm).includes('SECRET'), false);
  assert.equal(DocGenerator.generateCvHtml(astNorm).includes('PEND'), false);
  assert.equal(DocGenerator.generateCvHtml(astNorm).includes('Engineer'), false);
  const astModelHtml = DocGenerator.generateCvHtml(astBad, { template: '<p>{{#each education}}{{year}}{{/each}}|{{{cv.html}}}</p>' });
  assert.equal(astModelHtml.includes('[object Object]'), false);
  assert.equal(astModelHtml.includes('[CONFIRM]'), false);
  assert.equal(astModelHtml.includes('CKA'), true);
  assert.equal(DocGenerator.generatePlainTextAts({ candidate: { name: 'Jo [CONFIRM]' }, employers: [{ id: 'e1', name: 'Globex [CONFIRM]', title: 'CTO', location: 'Berlin [CONFIRM]' }], degrees: [{ degree: 'MSc', institution: 'MIT', year: '2020 [CONFIRM]', status: 'VERIFIED' }] }).includes('[CONFIRM]'), false);
  assert.equal(DocGenerator.generateCvHtml({ candidate: { name: 'GUARDED_NAME', nameStatus: null } }, { template: '<div>{{{cv.html}}}</div>' }).includes('GUARDED_NAME'), false);

  // 7. CareerDossier statement survival & outbound sibling exports (json-resume, outreach, interview-suite, blind review)
  const dMixedStmt = mkD('Used Rust.', {}, { statement: 'Used Rust [CONFIRM].' });
  const reloadedStmt = JSON.parse(CareerDossier.fromJson(dMixedStmt).toJson());
  assert.equal(reloadedStmt.claims[0].status, 'CONFIRM');
  assert.equal(ClaimVerifier.verifyDraft(reloadedStmt, 'Used Rust [C-01].').passed, false);
  const jrExport = exportVerifiedJsonResume({
    candidate: { name: 'J [CONFIRM]', email: 'a@b.c', emailStatus: null },
    employers: [{ id: 'e1', name: 'A [CONFIRM]', status: 'VERIFIED' }],
    claims: [{ id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'Leak [CONFIRM]' }],
    skills: ['Kubernetes']
  }).resume;
  assert.equal(JSON.stringify(jrExport).includes('[CONFIRM]'), false);
  assert.equal(jrExport.basics.email, '');
  assert.deepEqual(jrExport.skills.flatMap(s => s.keywords), ['Kubernetes']);
  assert.equal(OutreachGenerator.generateOutreach({ persona: 'HIRING_MANAGER', jobRecord: { title: 'Eng', company: 'A' }, dossier: { claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Used Rust [CONFIRM].' }] } }).claimVerified, false);
  assert.equal(JSON.stringify(buildPrepPlan({ job: { title: 'Eng' }, dossier: { claims: [{ id: 'C-1', status: 'VERIFIED', text: 'OK', statement: 'Bad [CONFIRM]' }], stories: [{ id: 'S-1', claimId: 'C-1', status: 'VERIFIED', title: 'LEAK_STORY' }] } })).includes('LEAK_STORY'), false);
  assert.equal(CareerDossier.fromJson({ employers: [{ id: 'e1', name: 'Acme', status: 'VERIFIED' }], claims: [{ id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'OK', statement: 'Bad [CONFIRM]' }] }).exportForBlindReview().claims.length, 0);

  // 8. ATS YYYY-MM post-date bullets
  const expYM = [{ employer: 'Acme', title: 'Engineer', startDate: '2019-01', endDate: '2022-01' }];
  const ym1 = await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme 2019-01 - 2022-01 - Engineer', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: expYM }, { format: 'txt' });
  assert.equal(ym1.readingOrderOk, false);
  assert.equal(ym1.allCriticalRecalled, false);
  const ym2 = await runAtsRoundTrip(Buffer.from('Jordan Patel jordan@example.org Acme 2019-01 - 2022-01 London - Engineer', 'utf8'), { candidate: { name: 'Jordan Patel', contact: { email: 'jordan@example.org' } }, experience: expYM }, { format: 'txt' });
  assert.equal(ym2.readingOrderOk, false);
  assert.equal(ym2.allCriticalRecalled, false);

  // 9. role-playbooks drops negated "not required" bullets
  assert.deepEqual(extractRequirementItems('Requirements:\n- Rust not required'), []);
  assert.equal(buildJdEvidenceMatrix('Requirements:\n- Go not required', { claims: [] }).summary.mustTotal, 0);
});

test('Seal 19: CareerDossier *Status & year/date/summary/metrics [CONFIRM] survival, blind review employer/metrics/tools gating, C/Go negated & go-live proof, adverb passive negation, AST skillGroups status & cert date [CONFIRM], dossier cred/emp [CONFIRM], non-AST emp years & contact aliases, JSON Resume marked dates, outreach metrics [CONFIRM], interview-suite summary round-trip, mixed requirement bullets', () => {
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, buildCvModel } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { buildPrepPlan } = require('../../lib/crew/interview-suite');
  const { extractRequirementItems, buildJdEvidenceMatrix } = require('../../lib/honest-cv/role-playbooks');

  // 1. CareerDossier preserves *Status flags, blocks parseInt laundering, gates exportForBlindReview & dossierToJsonResume
  const cd = CareerDossier.fromJson({
    candidate: { name: 'Jane', nameStatus: 'CONFIRM', email: 'a@b.c', emailStatus: null, location: 'Riyadh', locationStatus: 'CONFIRM' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Eng', location: 'Berlin [CONFIRM]', status: 'VERIFIED' }, { id: 'e2', name: 'BadCo', title: 'Lead', status: 'VERIFIED', startYear: '2019 [CONFIRM]' }],
    claims: [
      { id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'Scaled APIs.', metrics: ['40% [CONFIRM]', '20%'], tools: ['Go', 'Rust'] },
      { id: 'C-2', employerId: 'e2', status: 'VERIFIED', text: 'From unconfirmed employer.' }
    ],
    degrees: [{ degree: 'MSc', institution: 'MIT', year: '2020 [CONFIRM]', status: 'VERIFIED' }],
    certifications: [{ name: 'CKA', issuer: 'CNCF', year: '2023 [CONFIRM]', status: 'VERIFIED' }],
    skills: { languages: ['Go', 'Rust'] },
    skillsPendingConfirmation: ['Rust']
  });
  const blind = cd.exportForBlindReview();
  assert.equal(blind.candidate.location, '');
  assert.equal(blind.employers.length, 0);
  assert.equal(blind.degrees.length, 0);
  assert.equal(blind.certifications.length, 0);
  assert.equal(blind.claims.length, 0);
  const jrCd = dossierToJsonResume(cd).basics;
  assert.equal(jrCd.name, '');
  assert.equal(jrCd.email, '');
  assert.equal(jrCd.location.address, '');
  assert.equal(new CareerDossier({ candidate: { name: 'Jordan', location: 'Riyadh', locationStatus: null } }).exportForBlindReview().candidate.location, '');

  // Blind review strips [CONFIRM] metrics and quarantined tools from otherwise valid claims
  const cdTools = CareerDossier.fromJson({
    candidate: { name: 'Jane' },
    employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }],
    claims: [{ id: 'C-1', employerId: 'e1', status: 'VERIFIED', text: 'Scaled APIs.', metrics: ['20%'], tools: ['Go', 'Rust'] }],
    skills: { languages: ['Go', 'Rust'] },
    skillsPendingConfirmation: ['Rust']
  });
  assert.deepEqual(cdTools.exportForBlindReview().claims[0].tools, ['Go']);

  // 2. C negated + tools, Rust passive adverb, Go go-live false proof
  const claimOnly = (text, tools = []) => ({ candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' }], skills: [], claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text, tools }] });
  assert.equal(ClaimVerifier.verifySkillProof(claimOnly('C was not used.', ['C']), ['C']).passed, false);
  assert.equal(ClaimVerifier.verifyDraft(claimOnly('C was not used.', ['C']), 'Used C [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(claimOnly('No C experience.', ['C']), ['C']).passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(claimOnly('Rust was not actually used.'), ['Rust']).passed, false);
  assert.equal(ClaimVerifier.verifyDraft(claimOnly('Rust was not actually used.'), 'Used Rust [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(claimOnly('Led go-live of the ERP rollout.'), ['Go']).passed, false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skills: ['Go'] }, claimOnly('Led go-live of the ERP rollout.')).passed, false);

  // 3. Pending AST skillGroups rejected & dropped
  const pendingGrp = { candidate: { name: 'Jordan Patel' }, skillGroups: [{ category: 'Languages', items: ['Go'], status: null }] };
  assert.equal(verifyTailoredCvDocument(pendingGrp, { candidate: { name: 'Jordan Patel' }, skills: ['Go'] }).passed, false);
  assert.equal(normalizeTailoredCvDocument(pendingGrp).skillGroups.length, 0);
  assert.equal(DocGenerator.generatePlainTextAts({ schemaVersion: '1.0', summary: { text: '' }, experience: [], skillGroups: [{ category: 'Languages', items: ['Go'], status: null }] }).includes('Languages'), false);

  // 4. Credential date [CONFIRM] & dossier employer/cert [CONFIRM]
  const goodCertD = { candidate: { name: 'Jordan Patel' }, certifications: [{ name: 'CKA', year: 2023, status: 'VERIFIED' }] };
  const badCertAst = { schemaVersion: '1.0', candidate: { name: 'Jordan Patel' }, summary: { text: '' }, experience: [], certifications: [{ name: 'CKA', year: 2023, date: '2023-01 [CONFIRM]', status: 'VERIFIED' }] };
  assert.equal(verifyTailoredCvDocument(badCertAst, goodCertD).passed, false);
  assert.equal(DocGenerator.generatePlainTextAts(badCertAst).includes('CKA'), false);
  assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'CTO' }, certifications: [{ name: 'CKA', issuer: 'CNCF', date: '2023 [CONFIRM]', status: 'VERIFIED' }] }, { candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', title: 'CTO [CONFIRM]', status: 'VERIFIED' }], certifications: [{ name: 'CKA', issuer: 'CNCF [CONFIRM]', year: '2023 [CONFIRM]', status: 'VERIFIED' }] }).passed, false);

  // 5. Non-AST employer years & cvTemplateData employers.location / linkedIn / portfolio
  assert.equal(DocGenerator.generatePlainTextAts({ candidate: { name: 'Jordan Patel' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED', startYear: '2019 [CONFIRM]', endYear: '2022 [CONFIRM]' }], claims: [] }).includes('[CONFIRM]'), false);
  assert.equal(buildCvModel({ employers: [{ id: 'e1', name: 'Acme', title: 'Eng', startYear: '2019 [CONFIRM]', status: 'VERIFIED' }] }).experience[0].dateRange.includes('[CONFIRM]'), false);
  const tplAlias = DocGenerator.generateCvHtml(
    { candidate: { name: 'Jordan', linkedIn: 'LI [CONFIRM]', portfolio: 'P [CONFIRM]' }, employers: [{ id: 'e1', name: 'Acme', title: 'Eng', location: 'Berlin [CONFIRM]', status: 'VERIFIED' }] },
    { template: '<p>{{#each employers}}{{location}}{{/each}}|{{candidate.linkedIn}}|{{candidate.portfolio}}</p>' }
  );
  assert.equal(tplAlias.includes('[CONFIRM]'), false);

  // 6. JSON Resume omits marked ISO dates
  const dMarkedDate = { candidate: { name: 'Jordan' }, employers: [{ id: 'e1', name: 'Acme', location: 'Austin [CONFIRM]', startDate: '2020-06-01 [CONFIRM]', status: 'VERIFIED' }] };
  assert.equal(dossierToJsonResume(dMarkedDate).work[0].startDate, undefined);
  assert.equal(dossierToJsonResume(dMarkedDate).work[0].location, '');
  assert.equal(exportVerifiedJsonResume(dMarkedDate).resume.work[0].startDate, undefined);

  // 7. Outreach rejects [CONFIRM] in claim.metrics
  const outMet = OutreachGenerator.generateOutreach({
    persona: 'HIRING_MANAGER', maxChars: 180,
    jobRecord: { title: 'Principal Distributed Systems Engineer', company: 'Global Enterprise Organization Inc' },
    dossier: { candidate: { currentTitle: 'Staff Infrastructure Engineer' }, claims: [{ id: 'C-1', status: 'VERIFIED', text: 'Scaled systems.', metrics: ['40% [CONFIRM]'] }] }
  });
  assert.equal(outMet.claimVerified, false);
  assert.equal(outMet.message.includes('[CONFIRM]'), false);

  // 8. Interview suite rejects claim.summary [CONFIRM] even after CareerDossier round-trip
  const cdSum = CareerDossier.fromJson({
    employers: [{ id: 'e', name: 'Acme', status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e', status: 'VERIFIED', text: 'Claim', summary: 'Bad [CONFIRM]' }],
    stories: [{ id: 'S-1', claimId: 'C-01', status: 'VERIFIED', title: 'SUM_LEAK_STORY' }]
  });
  const prepAfterRt = buildPrepPlan({ job: { title: 'Eng' }, dossier: JSON.parse(cdSum.toJson()), stories: [{ id: 'S-1', claimId: 'C-01', status: 'VERIFIED', title: 'SUM_LEAK_STORY' }] });
  assert.equal(JSON.stringify(prepAfterRt).includes('SUM_LEAK_STORY'), false);

  // 9. role-playbooks preserves genuine requirements in mixed negated bullets
  assert.equal(extractRequirementItems('Requirements:\n- Python required, Rust not required')[0].priority, 'must');
  assert.equal(buildJdEvidenceMatrix('Requirements:\n- Python required, Rust not required', {}).summary.mustTotal, 1);
  assert.equal(extractRequirementItems('Requirements:\n- Rust required; degree not required').length, 1);
  assert.equal(extractRequirementItems('Requirements:\n- 5+ years Kubernetes (degree not required)').length, 1);
  assert.deepEqual(extractRequirementItems('Requirements:\n- Rust not required'), []);
});

test('Seal 20: one [CONFIRM] marker anywhere in a raw or normalized record blocks it on every surface; C/Go polarity, date-bound fallback, headlineStatus gating and mixed requirement bullets', () => {
  const { CareerDossier, claimHasConfirmMarker } = require('../../lib/honest-cv/dossier');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { buildCvModel, auditCvAtsReadability } = require('../../lib/honest-cv/doc-generator');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { exportVerifiedJsonResume } = require('../../lib/cli/commands/json-resume');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { buildPrepPlan } = require('../../lib/crew/interview-suite');
  const { extractRequirementItems, buildJdEvidenceMatrix } = require('../../lib/honest-cv/role-playbooks');

  const employer = { id: 'e1', name: 'Acme', title: 'Eng', status: 'VERIFIED' };
  const rawDossier = (claim, extra = {}) => JSON.parse(JSON.stringify({
    candidate: { name: 'Jordan Patel' },
    employers: [employer],
    skills: [],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', ...claim }],
    ...extra
  }));
  // Every dossier is probed twice: as plain parsed JSON and after CareerDossier normalization.
  const bothShapes = (raw) => [raw, JSON.parse(CareerDossier.fromJson(raw).toJson())];

  // 1. A marker in metrics, a structured metric, summary or role blocks the whole claim
  const markedClaims = [
    { text: 'Cut latency.', metrics: ['40% [CONFIRM]'] },
    { text: 'Cut latency.', metrics: ['40%'], summary: 'Bad [CONFIRM]' },
    { text: 'Cut latency.', metrics: [{ type: 'latency [CONFIRM]', value: 40, unit: '%' }] },
    { text: 'Cut latency.', metrics: ['40%'], role: 'Lead [confirm]' }
  ];
  const story = { id: 'S-1', claimId: 'C-01', status: 'VERIFIED', title: 'LEAK_STORY' };
  for (const marked of markedClaims) {
    assert.equal(claimHasConfirmMarker(marked), true);
    for (const d of bothShapes(rawDossier(marked))) {
      const label = JSON.stringify(marked);
      assert.equal(ClaimVerifier.verifyDraft(d, 'Cut latency 40% [C-01].').passed, false, label);
      assert.equal(verifyTailoredCvDocument({
        candidate: { name: 'Jordan Patel' },
        experience: [{ employer: 'Acme', title: 'Eng', bullets: [{ text: 'Cut latency 40%.', claimIds: ['C-01'] }] }]
      }, d).passed, false, label);
      assert.deepEqual(dossierToJsonResume(d).work.flatMap(w => w.highlights), [], label);
      assert.deepEqual(exportVerifiedJsonResume(d).resume.work.flatMap(w => w.highlights), [], label);
      assert.deepEqual(buildCvModel(d).experience.flatMap(e => e.bullets), [], label);
      assert.equal(JSON.stringify(buildPrepPlan({ job: { title: 'Eng' }, dossier: d, stories: [{ ...story }] })).includes('LEAK_STORY'), false, label);
      assert.equal(OutreachGenerator.generateOutreach({ persona: 'RECRUITER', jobRecord: { title: 'Eng', company: 'Acme' }, dossier: d }).claimVerified, false, label);
      assert.equal(DocGenerator.generateCvHtml(d, { template: '<p>{{#each claims}}LEAK{{text}}{{metrics}}{{summary}}{{/each}}</p>' }).includes('LEAK'), false, label);
      assert.equal(new CareerDossier(d).exportForBlindReview().claims.length, 0, label);
      assert.equal(auditCvAtsReadability(d).warnings.some(w => /unconfirmed \[CONFIRM\] claim/.test(w)), true, label);
    }
  }
  for (const d of bothShapes(rawDossier({ text: 'Used Rust.', summary: 'Bad [CONFIRM]' }))) {
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skills: ['Rust'] }, d).passed, false);
    assert.equal(ClaimVerifier.verifySkillProof(d, ['Rust']).passed, false);
  }
  // A marked tool tag never backs a tool, while the clean claim around it still counts
  const markedTool = rawDossier({ text: 'Scaled the billing service.', tools: ['Rust [CONFIRM]', 'Kafka'] });
  assert.equal(ClaimVerifier.verifyDraft(markedTool, 'Used Rust [C-01].').passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(markedTool, ['Kafka']).passed, true);
  // Structured metrics without a marker still ground a draft on raw dossiers
  const cleanMetric = rawDossier({ text: 'Cut checkout latency.', metrics: [{ type: 'latency', value: 40, unit: '%' }] });
  assert.equal(ClaimVerifier.verifyDraft(cleanMetric, 'Cut checkout latency by 40% [C-01].').passed, true);

  // 2. Any credential date bound blocks the record
  for (const field of ['year', 'date', 'startYear', 'endYear', 'startDate', 'endDate']) {
    const degree = { degree: 'MSc', institution: 'Example University', [field]: '2020 [CONFIRM]' };
    const cert = { name: 'CKA', issuer: 'CNCF', [field]: '2020 [CONFIRM]' };
    const d = { candidate: { name: 'Jordan Patel' }, degrees: [degree], certifications: [cert] };
    const blind = new CareerDossier(d).exportForBlindReview();
    assert.equal(blind.degrees.length + blind.certifications.length, 0, field);
    for (const shape of bothShapes(d)) {
      assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, education: ['MSc'] }, shape).passed, false, field);
      assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, certifications: ['CKA'] }, shape).passed, false, field);
      assert.equal(ClaimVerifier.verifySkillProof(shape, ['CKA']).passed, false, field);
      for (const resume of [dossierToJsonResume(shape), exportVerifiedJsonResume(shape).resume]) {
        assert.equal(resume.education.length + resume.certificates.length, 0, field);
      }
      const model = buildCvModel(shape);
      assert.equal(model.education.length + model.certifications.length, 0, field);
    }
    const ast = { schemaVersion: '1.0', candidate: { name: 'Jordan Patel' }, summary: { text: '' }, experience: [], education: [degree], certifications: [cert] };
    assert.equal(verifyTailoredCvDocument(ast, { candidate: { name: 'Jordan Patel' }, degrees: [{ degree: 'MSc', institution: 'Example University' }], certifications: [{ name: 'CKA', issuer: 'CNCF' }] }).passed, false, field);
    assert.equal(/MSc|CKA/.test(DocGenerator.generatePlainTextAts(ast)), false, field);
  }

  // 3. C and Go: a denial never proves the skill, even when the claim is tagged with it
  const denials = [
    ['Go was not used.', 'Go'], ['No Go experience.', 'Go'], ['no go experience.', 'Go'], ['Go and Docker were not used.', 'Go'], ['Built APIs without Go.', 'Go'],
    ['C and Docker were not actually used.', 'C'], ['C and C++ were not actually used.', 'C'], ['C and Kafka were not used.', 'C'], ['Built APIs without C.', 'C'], ['Used C++, not C.', 'C'],
    ['Rust & Docker were not used.', 'Rust'], ['C/Docker were not used.', 'C'], ['Go (not used).', 'Go'], ['Go was considered but not used.', 'Go'], ['Rust was rejected.', 'Rust']
  ];
  for (const [text, skill] of denials) {
    for (const d of bothShapes(rawDossier({ text, tools: [skill] }))) {
      assert.equal(ClaimVerifier.verifySkillProof(d, [skill]).passed, false, text);
      assert.equal(ClaimVerifier.verifyDraft(d, `Used ${skill} [C-01].`).passed, false, text);
      assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skills: [skill] }, d).passed, false, text);
    }
  }
  assert.equal(ClaimVerifier.verifySkillProof(rawDossier({ text: 'Go was not used.', tools: ['Golang'] }), ['Golang']).passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(rawDossier({ text: 'Kubernetes was not used.', tools: ['K8s'] }), ['K8s']).passed, false);
  assert.equal(ClaimVerifier.verifySkillProof(rawDossier({ text: 'Built not only Go but also Rust services.' }), ['Go', 'Rust']).passed, true);
  for (const text of ['Helped with go live of the ERP rollout.', 'Helped with Go Live of the ERP rollout.', 'Owned the go-to-market plan.', 'Ran the Go/No-Go review.', 'Joined the Go Ahead programme.']) {
    const d = rawDossier({ text });
    assert.equal(ClaimVerifier.verifySkillProof(d, ['Go']).passed, false, text);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skills: ['Go'] }, d).passed, false, text);
  }
  for (const text of ['Shipped Go APIs.', 'Built distributed Go systems.', 'Built Go-based services.', 'Rewrote the gateway in Go.', 'Migrated the backend from Python to Go to cut latency.']) {
    const d = rawDossier({ text });
    assert.equal(ClaimVerifier.verifySkillProof(d, ['Go']).passed, true, text);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel' }, skills: ['Go'] }, d).passed, true, text);
  }
  for (const text of ['Wrote firmware in C.', 'Used C and C++ daily.']) {
    assert.equal(ClaimVerifier.verifySkillProof(rawDossier({ text }), ['C']).passed, true, text);
  }
  assert.equal(ClaimVerifier.verifyDraft(rawDossier({ text: 'Built billing.' }), 'Shipped Go APIs [C-01].').passed, false);

  // 4. JSON Resume: the bare year never stands in for a marked date (and vice versa)
  const markedDates = { candidate: { name: 'Jordan' }, employers: [{ ...employer, startDate: '2020-06-01 [CONFIRM]', startYear: 2020, endDate: '2022-06-01 [CONFIRM]', endYear: 2022 }] };
  const markedYears = { candidate: { name: 'Jordan' }, employers: [{ ...employer, startDate: '2020-06-01', startYear: '2020 [CONFIRM]', endDate: '2022-06-01', endYear: '2022 [CONFIRM]' }] };
  for (const d of [markedDates, markedYears]) {
    for (const resume of [dossierToJsonResume(d), exportVerifiedJsonResume(d).resume]) {
      assert.equal(resume.work.length, 1);
      assert.equal(resume.work[0].startDate, undefined);
      assert.equal(resume.work[0].endDate, undefined);
    }
    assert.equal(/20(?:20|22)/.test(buildCvModel(d).experience[0].dateRange), false);
  }

  // 5. headlineStatus gates the current title everywhere
  const heldTitle = { candidate: { name: 'Jordan Patel', currentTitle: 'CTO', headlineStatus: 'CONFIRM' }, employers: [], claims: [] };
  for (const d of bothShapes(heldTitle)) {
    assert.equal(dossierToJsonResume(d).basics.label, '');
    assert.equal(exportVerifiedJsonResume(d).resume.basics.label, '');
    assert.equal(new CareerDossier(d).exportForBlindReview().candidate.currentTitle, '');
    assert.equal(buildCvModel(d).title, '');
    assert.equal(DocGenerator.generateCvHtml(d, { template: '<p>{{candidate.currentTitle}}</p>' }).includes('CTO'), false);
    assert.equal(verifyTailoredCvDocument({ candidate: { name: 'Jordan Patel', headline: 'CTO' } }, d).passed, false);
    assert.equal(ClaimVerifier.verifyDraft(d, 'I am the CTO.').passed, false);
    assert.equal(OutreachGenerator.generateOutreach({ persona: 'RECRUITER', jobRecord: { title: 'Eng', company: 'Acme' }, dossier: d }).message.includes('CTO'), false);
  }

  // 6. Custom templates never receive a marked string from any field
  const tpl = DocGenerator.generateCvHtml({
    candidate: { name: 'Jordan', motto: 'M [CONFIRM]' },
    employers: [{ ...employer, note: 'N [CONFIRM]' }],
    degrees: [{ degree: 'BSc', thesis: 'T [CONFIRM]' }],
    claims: [{ id: 'C-01', employerId: 'e1', status: 'VERIFIED', text: 'Built billing.', clarificationPrompt: 'P [CONFIRM]' }],
    pendingFacts: { label: 'PENDING_LABEL' }
  }, { template: '<p>{{candidate.motto}}{{pendingFacts.label}}{{#each employers}}{{note}}{{/each}}{{#each degrees}}{{thesis}}{{/each}}{{#each claims}}{{text}}{{clarificationPrompt}}{{/each}}</p>' });
  assert.equal(tpl.includes('[CONFIRM]') || tpl.includes('PENDING_LABEL'), false);
  assert.equal(tpl.includes('Built billing.'), true);

  // 7. Mixed bullets keep the genuine requirement and drop only the waived one
  const mixed = [
    ['Python is required but Rust is not required', 'Python is required'],
    ['Rust is not required but Python is required', 'Python is required'],
    ['AWS required and Azure not required', 'AWS required'],
    ['Kubernetes experience required. Degree not required.', 'Kubernetes experience required'],
    ['5 years Python - degree not required', '5 years Python'],
    ['Python is required while Rust is not required', 'Python is required'],
    ['Python required, Rust not required', 'Python required'],
    ['Rust required; degree not required', 'Rust required'],
    ['5+ years Kubernetes (degree not required)', '5+ years Kubernetes'],
    ['Python required, but Rust, Go, and Scala are not required', 'Python required'],
    ['Must have Python and SQL, PhD not required', 'Must have Python and SQL'],
    ['5+ years of Kubernetes and Terraform, CKA not required', '5+ years of Kubernetes and Terraform'],
    ['Must have Python, SQL, and AWS, PhD not required', 'Must have Python, SQL, and AWS'],
    ['Must have Python, Rust and Scala not required', 'Must have Python'],
    ['Kubernetes required / Rust not required', 'Kubernetes required'],
    ['AWS and Azure experience required; degree not required', 'AWS and Azure experience required']
  ];
  for (const [bullet, expected] of mixed) {
    const items = extractRequirementItems(`Requirements:\n- ${bullet}`);
    assert.deepEqual(items.map(i => [i.requirement, i.priority]), [[expected, 'must']], bullet);
    assert.equal(buildJdEvidenceMatrix(`Requirements:\n- ${bullet}`, {}).summary.mustTotal, 1, bullet);
  }
  for (const bullet of ['Rust not required', 'Kubernetes and Terraform not required', 'Kubernetes, Terraform and Ansible not required', 'Kubernetes (not required)', 'Kubernetes experience, not required']) {
    assert.deepEqual(extractRequirementItems(`Requirements:\n- ${bullet}`), [], bullet);
  }
});

test('Seal 21: marked skill buckets and unconfirmed form facts stay out; tool denials bind to the right noun', () => {
  const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator, buildCvModel, renderLatexCv } = require('../../lib/honest-cv/doc-generator');
  const { verifyTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
  const bothShapes = (raw) => [raw, JSON.parse(CareerDossier.fromJson(raw).toJson())];
  const candidate = { name: 'Jordan Patel' };

  const skills = { 'Cloud [CONFIRM]': ['Terraform', 'Python'], Core: ['Python'] };
  for (const d of bothShapes({ candidate, employers: [], claims: [], skills })) {
    assert.deepEqual(buildCvModel(d).skills, ['Python']);
    for (const out of [DocGenerator.generatePlainTextAts(d), DocGenerator.generateCvHtml(d, {}), renderLatexCv(d)]) {
      assert.equal(out.includes('Terraform'), false);
      assert.equal(out.includes('Python'), true);
    }
    assert.equal(verifyTailoredCvDocument({ candidate, skills: ['Terraform'] }, d).passed, false);
    assert.equal(verifyTailoredCvDocument({ candidate, skills: ['Python'] }, d).passed, true);
  }

  const job = { id: 'j1', company: 'Globex', title: 'Engineer', url: 'https://boards.greenhouse.io/globex/jobs/1' };
  const facts = { name: 'Jordan Patel', email: 'jordan@example.com', phone: '+966500000001', workAuthorization: 'Transferable', noticePeriodDays: 60 };
  const fieldsOf = (d) => ApplyPackGenerator.buildPreFillPlan(job, d).fieldMappings.map(f => f.field);
  for (const d of bothShapes({ candidate: facts, employers: [], claims: [] })) {
    assert.deepEqual(fieldsOf(d), ['firstName', 'lastName', 'email', 'phone', 'workAuthorization', 'noticePeriod']);
  }
  const unconfirmed = { ...facts, emailStatus: 'CONFIRM', phone: '+966500000001 [CONFIRM]', workAuthorizationStatus: 'CONFIRM' };
  for (const d of bothShapes({ candidate: unconfirmed, employers: [], claims: [] })) {
    assert.deepEqual(fieldsOf(d), ['firstName', 'lastName', 'noticePeriod']);
    assert.equal(ApplyPackGenerator.generateScreeningAnswers(d, job).workAuthorization, '');
  }
  const { noticePeriodDays, ...noNotice } = facts;
  for (const d of bothShapes({ candidate: noNotice, employers: [], claims: [] })) {
    assert.equal(fieldsOf(d).includes('noticePeriod'), false, 'a notice period nobody stated is never pre-filled');
  }

  const proves = (text, skill, tools) => ClaimVerifier.verifySkillProof(
    { candidate, employers: [], claims: [{ id: 'C-01', text, status: 'VERIFIED', ...(tools ? { tools } : {}) }] }, [skill]).passed;
  for (const [text, skill] of [
    ['Go experience: none.', 'Go'], ['Stopped short of using Go.', 'Go'], ['Declined to use C.', 'C'],
    ['Go was dropped.', 'Go'], ['Go was planned but never shipped.', 'Go'], ['Shipped without using Kafka.', 'Kafka']
  ]) assert.equal(proves(text, skill, [skill]), false, text);
  for (const [text, skill] of [
    ['Migrated 40 services with no outages using Kubernetes.', 'Kubernetes'],
    ['Never missed an SLA while running Kafka.', 'Kafka'],
    ['Delivered the platform without additional headcount using Terraform.', 'Terraform']
  ]) assert.equal(proves(text, skill, [skill]), true, text);
  for (const [text, skill] of [
    ['Go was used for the API layer.', 'Go'], ['Built CLI tools (Go).', 'Go'], ['Go (3 years), Rust (1 year).', 'Go'], ['Worked with C# and C.', 'C']
  ]) assert.equal(proves(text, skill), true, text);
});

test('Seal 22: imports never upgrade or invent facts; dotted tools, current-job dates and refusal words verify honestly', async () => {
  const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier, parseClaimStatusCell } = require('../../lib/honest-cv/dossier');
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const { verifyTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
  const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
  const { migrateLegacy } = require('../../lib/operational/migrate-legacy');
  const job = { id: 'j1', company: 'Globex', title: 'Engineer', url: 'https://boards.greenhouse.io/globex/jobs/1' };
  const fieldsOf = (d) => ApplyPackGenerator.buildPreFillPlan(job, d).fieldMappings.map(f => f.field);
  const candidate = { name: 'Jordan Patel' };

  // Status cells: only an explicit VERIFIED is verified
  for (const cell of ['UNVERIFIED', 'NOT VERIFIED', 'PENDING', 'VERIFIED?', 'VERIFIED (pending)', '⏳ CONFIRM', '']) assert.equal(parseClaimStatusCell(cell), 'CONFIRM', cell);
  for (const cell of ['VERIFIED', '✅ VERIFIED', 'Verified']) assert.equal(parseClaimStatusCell(cell), 'VERIFIED', cell);

  // Legacy migration: nothing seeded, nothing upgraded, markers beside trimmed years kept
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal22-'));
  try {
    const from = path.join(dir, 'old');
    const to = path.join(dir, 'new');
    fs.mkdirSync(from);
    fs.writeFileSync(path.join(from, 'Master-Career-Profile.md'), [
      '# Jordan Patel — Master Career Profile', '## Contact', '- **E-mail:** jordan@example.com',
      '## Experience', '### Acme — Engineer', '*2019 – 2021 · Riyadh*',
      '## Education', '- MSc Computing, 2015 [CONFIRM]', '- BSc Computing, 2012',
      '## Claim Verification Appendix', '| Claim ID | Category | Claim | Source | Status | Notes |', '|---|---|---|---|---|---|',
      '| [C-01] | experience | Built billing. | Acme | VERIFIED | ok |', '| [C-02] | experience | Led 40 engineers. | Acme | UNVERIFIED | ask |', ''
    ].join('\n'));
    await migrateLegacy({ fromDir: from, workspaceDir: to });
    const d = JSON.parse(fs.readFileSync(path.join(to, '.crew', 'dossier.json'), 'utf8'));
    assert.deepEqual(d.claims.map(c => [c.id, c.status]), [['C-01', 'VERIFIED'], ['C-02', 'CONFIRM']]);
    assert.equal(d.candidate.email, 'jordan@example.com');
    assert.equal(d.candidate.phone, '');
    assert.deepEqual(fieldsOf(d), ['firstName', 'lastName', 'email']);
    const text = DocGenerator.generatePlainTextAts(d);
    assert.equal(text.includes('MSc'), false);
    assert.equal(text.includes('BSc Computing'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // CV intake: a marker beside a value holds that value
  const cv = 'Jordan Patel\njordan@example.com [CONFIRM]\n+966 50 000 0001 [ CONFIRM ]\n\nEXPERIENCE\nEngineer — Acme (2019–2021)\n- Built Kafka pipelines.\n\nEDUCATION\n- MSc, KFUPM, 2015 [CONFIRM: year]\n- BSc, KSU, 2012\n\nSKILLS\nCloud [CONFIRM]: Terraform\nLanguages: Python\n';
  const read = (text) => JSON.parse(new CareerDossier(parseCvText(text)).toJson());
  const held = read(cv);
  assert.deepEqual(fieldsOf(held), ['firstName', 'lastName']);
  const heldText = DocGenerator.generatePlainTextAts(held);
  assert.deepEqual(['MSc', 'BSc', 'Terraform', 'Python'].filter(w => heldText.includes(w)), ['BSc', 'Python']);
  assert.deepEqual(fieldsOf(read(cv.replace(/ \[[^\]]*\]/g, ''))), ['firstName', 'lastName', 'email', 'phone']);

  // Status flags survive a Markdown round trip
  const flagged = new CareerDossier({ candidate: { ...candidate, currentTitle: 'CTO', titleStatus: 'CONFIRM' }, employers: [], claims: [], degrees: [{ degree: 'MBA', institution: 'KSU', year: 2020, status: 'CONFIRM' }] });
  const reread = DocGenerator.generatePlainTextAts(JSON.parse(CareerDossier.fromMarkdown(flagged.toMarkdown()).toJson()));
  assert.equal(/CTO|MBA|No summary provided/.test(reread), false);

  // Dotted tool names prove the skill they name, and only that one
  const h = {
    candidate, employers: [{ id: 'e', name: 'Acme', title: 'Engineer', startYear: 2019, isCurrent: true, status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e', status: 'VERIFIED', text: 'Built Node.js, .NET and Kafka services. Never used Vue.js.' }]
  };
  for (const [skill, ok] of [['Node.js', true], ['.NET', true], ['Kafka', true], ['Vue.js', false]]) {
    assert.equal(verifyTailoredCvDocument({ candidate, skills: [skill] }, h).passed, ok, skill);
  }

  // A current job reads as a date range in any dash style; a wrong start year is still caught
  for (const range of ['2019 – Present', '2019 - Present', '2019 to Present', '2019 - Now']) assert.equal(ClaimVerifier.verifyDraft(h, `Engineer | Acme | ${range}`).passed, true, range);
  for (const range of ['2011 - Present', '2011 – Present', '2019 - Present, led 90 engineers']) assert.equal(ClaimVerifier.verifyDraft(h, `Engineer | Acme | ${range}`).passed, false, range);

  // Refusal words deny a tool only when they govern it
  const proves = (text, skill) => ClaimVerifier.verifySkillProof({ candidate, employers: [], claims: [{ id: 'C-01', text, status: 'VERIFIED', tools: [skill] }] }, [skill]).passed;
  for (const [text, skill] of [
    ['Revived a declining product line with a Python pricing model.', 'Python'],
    ['Refused to compromise on reliability while scaling Kubernetes.', 'Kubernetes'],
    ['Planning to learn from every incident, built Grafana dashboards.', 'Grafana']
  ]) assert.equal(proves(text, skill), true, text);
  for (const [text, skill] of [['Refused to adopt Kafka and Docker.', 'Docker'], ['Wants to learn Go.', 'Go']]) assert.equal(proves(text, skill), false, text);
});

test('Seal 23: importers keep every marker, ended jobs are never "Present", and denials bind to the tool they name', () => {
  const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
  const { parseLegacyProfile } = require('../../lib/operational/migrate-legacy');
  const read = (raw) => JSON.parse(new CareerDossier(raw).toJson());
  const shown = (d, words) => { const text = DocGenerator.generatePlainTextAts(d); return words.filter(w => text.includes(w)); };

  // A marker is never read as a claim id
  const md = CareerDossier.fromMarkdown('# Career Dossier — J P\n## 3. Verified Work Experience\n### Acme (2019 – 2021)\n**Engineer** · Riyadh\n- [CONFIRM] Led 40 engineers.\n- [C-02] Built billing.\n');
  assert.deepEqual(md.claims.map(c => c.id), ['C-02']);

  // A title taken from a held line is held too
  const titled = read(parseCvText('Jordan Patel\n\nEXPERIENCE\nChief Data Officer — Acme (2019–2021) [CONFIRM]\n- Built Kafka pipelines.\n'));
  assert.equal(dossierToJsonResume(titled).basics.label, '');
  assert.deepEqual(shown(titled, ['Chief Data Officer']), []);

  // Skill lines and whole sections
  for (const line of ['Cloud [CONFIRM: which]: Terraform, Ansible', '[CONFIRM] Terraform, Ansible']) {
    assert.deepEqual(shown(read(parseCvText(`Jordan Patel\n\nSKILLS\n- ${line}\n- Languages: Python\n`)), ['Terraform', 'Ansible', 'Python']), ['Python'], line);
  }
  assert.deepEqual(shown(read(parseCvText('# Jordan Patel\n\n## Education [CONFIRM]\n- MSc, KFUPM, 2015\n\n## Skills\n- Python\n')), ['MSc', 'Python']), ['Python']);

  // Legacy profile labels, and a notice period read with its own unit
  const legacy = read(parseLegacyProfile('# J P — Master Career Profile\n## Contact\n- **Mobile [CONFIRM]:** +966 50 111 2222\n## Tools\nCloud [CONFIRM]: Terraform, Ansible\nCI: Jenkins\n## Work authorization\n- **Status [CONFIRM]:** Saudi national\n- **Notice period:** 60 days (2 months)\n'));
  const plan = ApplyPackGenerator.buildPreFillPlan({ company: 'Globex', title: 'Engineer', url: 'https://boards.greenhouse.io/globex/jobs/1' }, legacy);
  assert.deepEqual(plan.fieldMappings.map(f => [f.field, f.value]), [['firstName', 'J'], ['lastName', 'P'], ['noticePeriod', '60 Days']]);
  assert.deepEqual(shown(legacy, ['Terraform', 'Ansible', 'Jenkins']), ['Jenkins']);

  // Current and ended jobs
  const h = {
    candidate: { name: 'J P' }, claims: [], degrees: [{ degree: 'BSc', institution: 'KSU', year: 2015 }],
    employers: [{ id: 'a', name: 'Acme', title: 'Engineer', startYear: 2019, isCurrent: true }, { id: 'b', name: 'Beta', title: 'Engineer', startYear: 2016, endYear: 2018 }]
  };
  for (const s of ['Acme | 01/2019 – Present', 'Acme | 2019 - To date', 'Beta | 03/2016 – 12/2018']) assert.equal(ClaimVerifier.verifyDraft(h, `Engineer | ${s}`).passed, true, s);
  for (const s of ['Beta | 2016 - Present', 'Beta | 2016 – Present', 'Acme | 01/2017 – Present', 'Acme | 2015 - Present', 'Beta | 03/2016 – 12/2020']) assert.equal(ClaimVerifier.verifyDraft(h, `Engineer | ${s}`).passed, false, s);

  // Denials bind to the tool they name
  const check = (text, tool, skill = tool) => {
    const d = { candidate: { name: 'J P' }, employers: [h.employers[0]], claims: [{ id: 'C-01', employerId: 'a', status: 'VERIFIED', text, tools: [tool] }] };
    return [ClaimVerifier.verifySkillProof(d, [skill]).passed, ClaimVerifier.verifyDraft(d, `- ${text} [C-01]`).passed];
  };
  for (const [text, tool] of [
    ['Migrated 40 services, avoiding downtime with Kubernetes.', 'Kubernetes'], ['نقلت الخدمات بدون توقف باستخدام Kubernetes.', 'Kubernetes'],
    ['Chose Kafka instead of RabbitMQ.', 'Kafka'], ['Handled all incidents except billing in Docker.', 'Docker'],
    ['Resolved issues other teams could not, using Python.', 'Python'], ['Hit targets with no extra budget by automating in Go.', 'Go']
  ]) assert.deepEqual(check(text, tool), [true, true], text);
  for (const [text, tool, skill] of [
    ['Chose Kafka instead of RabbitMQ.', 'Kafka', 'RabbitMQ'], ['Avoided using Kubernetes.', 'Kubernetes'], ['بدون خبرة باستخدام Kafka.', 'Kafka'],
    ['Never built a service using Kafka.', 'Kafka'], ['Never designed, deployed or operated Kafka.', 'Kafka'], ['Used every tool except Docker.', 'Docker']
  ]) assert.equal(check(text, tool, skill)[0], false, text);
});

test('Seal 24: unclear denials never prove a tool, cited open dates stand, and a held skills section holds every skill', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
  const { parseLegacyProfile } = require('../../lib/operational/migrate-legacy');
  const read = (raw) => JSON.parse(new CareerDossier(raw).toJson());
  const base = (text, tools = []) => ({
    candidate: { name: 'J P' }, skills: {},
    employers: [{ id: 'a', name: 'Acme', title: 'Engineer', startYear: 2019, isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'a', status: 'VERIFIED', visibility: 'public', metrics: [], text, tools }]
  });
  const passes = (d, draft) => ClaimVerifier.verifyDraft(d, draft).passed;

  // The claim's own words may be repeated; experience with the tool may not be claimed from them
  for (const text of [
    'Avoided introducing Kafka by batching writes.', 'Avoided moving to Kafka.', 'Cut costs by avoiding a Kafka rollout.',
    'Never worked in production, using Kafka only in training.', 'No production experience: completed a Kafka course.',
    'With no professional projects using Kafka.', 'Delivered events without changing to Kafka.', 'Never used Kafka.', 'بدون تدريب باستخدام Kafka.',
    'No experience handling incidents on Kafka.', 'No customer support using Kafka.', 'Avoided vendor lock-in with Kafka by staying on Postgres.',
    'Avoided the complexity introduced by Kafka.', 'Avoided downtime with Kafka by staying on Redis.', 'Avoided outages by dropping Kafka.',
    'Used Redis rather than running our own Kafka.', 'Without errors or Kafka.', 'Cut latency without rewriting the service in Kafka.'
  ]) {
    for (const tools of [[], ['Kafka']]) {
      for (const d of [base(text, tools), read(base(text, tools))]) {
        assert.equal(ClaimVerifier.verifySkillProof(d, ['Kafka']).passed, false, text);
        assert.equal(passes(d, 'Ran Kafka in production [C-01].'), false, text);
        assert.equal(passes(d, `- ${text} [C-01]`), true, text);
      }
    }
  }

  // A verified claim that dates a duty inside a job may be repeated; an uncited header may not borrow its date
  const duty = 'Led the data team from 2021 to present.';
  for (const d of [base(duty), read(base(duty))]) {
    for (const draft of [`- ${duty} [C-01]`, '- Led the data team from 2021 to present [C-01].', '- [C-01] Led the data team from 2021 to present.']) {
      assert.equal(passes(d, draft), true, draft);
    }
    for (const draft of ['Engineer | Acme | 2021 - Present', 'Engineer | Acme | 2021 - Present [C-01]', 'Worked as Engineer at Acme from 2021 to present [C-01].']) {
      assert.equal(passes(d, draft), false, draft);
    }
  }

  const shown = (raw) => DocGenerator.generatePlainTextAts(read(raw)).match(/Terraform|Ansible|Python/g);
  for (const heading of ['## Skills [CONFIRM]', 'SKILLS [CONFIRM]', '### Skills [ confirm ]', '## Skills\n### Cloud [CONFIRM: which]']) {
    for (const line of ['Terraform, Ansible, Python', '- Cloud: Terraform; Ansible | Python']) {
      assert.equal(shown(parseCvText(`Jordan Patel\n\n${heading}\n${line}\n`)), null, `${heading} / ${line}`);
    }
  }
  for (const section of ['## Languages [CONFIRM]\nGerman, French', 'LANGUAGES [CONFIRM]\nGerman, French', 'TECHNOLOGIES [CONFIRM]\nGerman, French']) {
    const text = DocGenerator.generatePlainTextAts(read(parseCvText(`Jordan Patel\n\nSKILLS\nPython\n\n${section}\n`)));
    assert.deepEqual(text.match(/Python|German|French/g), ['Python'], section);
  }
  const legacy = (mark) => parseLegacyProfile(`# J P — Master Career Profile\n## Skills${mark}\n- **Core:** Python\n## Tools${mark}\nCloud: Terraform, Ansible\n`);
  assert.equal(shown(legacy(' [CONFIRM]')), null);
  assert.equal(shown(legacy('')).length, 3);
});

test('Seal 25: a denial covers every name of a tool, and a marker holds any section heading style', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { verifyTailoredCvDocument } = require('../../lib/honest-cv/cv-document');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
  const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
  const read = (raw) => JSON.parse(new CareerDossier(raw).toJson());
  const tagged = (text, tool) => ({
    candidate: { name: 'J P' }, employers: [{ id: 'e', name: 'Acme', status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'e', status: 'VERIFIED', text, tools: [tool] }]
  });
  const verdicts = (d, tool) => [
    ClaimVerifier.verifySkillProof(d, [tool]).passed,
    ClaimVerifier.verifyDraft(d, `Built production systems with ${tool} [C-01].`).passed,
    verifyTailoredCvDocument({ candidate: { name: 'J P' }, skills: [tool] }, d).passed
  ];
  for (const [text, tool] of [
    ['React was not used.', 'React'], ['TS was not used.', 'TypeScript'], ['We never used JS.', 'JavaScript'],
    ['Node.js was not used.', 'Node'], ['Never used K8s.', 'Kubernetes'], ['No outages caused by outsourcing Kafka.', 'Kafka']
  ]) {
    for (const d of [tagged(text, tool), read(tagged(text, tool))]) assert.deepEqual(verdicts(d, tool), [false, false, false], text);
  }
  for (const [text, tool] of [['Built the UI in React.', 'React'], ['Built APIs in Node.js.', 'Node'], ['No outages while running Kafka.', 'Kafka']]) {
    for (const d of [tagged(text, tool), read(tagged(text, tool))]) assert.deepEqual(verdicts(d, tool), [true, true, true], text);
  }

  for (const skills of ['# Skills [CONFIRM]', '## Skills\n[CONFIRM: all of these]', 'SKILLS\n[CONFIRM]']) {
    const d = read(parseCvText(`Jordan Patel\n\n${skills}\nTerraform, Python\n\n# Education [CONFIRM]\n- MSc Computing, Example University, 2011\n`));
    assert.equal(/Terraform|Python|MSc/.test(DocGenerator.generatePlainTextAts(d)), false, skills);
    assert.deepEqual([dossierToJsonResume(d).skills, dossierToJsonResume(d).education], [[], []], skills);
  }
  // A marker on the candidate's name holds the name, not the rest of the page
  assert.match(DocGenerator.generatePlainTextAts(read(parseCvText('# Jordan Patel [CONFIRM]\n\n# Skills\nPython\n'))), /Python/);
});

test('Seal 26: a marker holds until a heading of the same level, denied names stay denied, and a dated claim keeps its own words', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
  const both = (raw) => [raw, JSON.parse(new CareerDossier(JSON.parse(JSON.stringify(raw))).toJson())];
  const shown = (body) => both(parseCvText(`Jordan Patel\n\n${body}\n`))
    .map(d => (DocGenerator.generatePlainTextAts(d).match(/Rust|Python|BSc|MSc/g) || []).sort().join('+'));

  for (const [body, want] of [
    ['## Skills [CONFIRM]\n### Languages\n- Go, Rust\n\n## Education\n- BSc, KSU, 2010', 'BSc'],
    ['## Skills [CONFIRM]\n### Cloud\n- Go, Rust', ''],
    ['## Skills\n### Python\n### Rust', 'Python+Rust'],
    ['## Skills\n### Python\n### Rust [CONFIRM]', 'Python'],
    ['SKILLS [CONFIRM]\nLANGUAGES\nGo, Rust\nEDUCATION\n- BSc, KSU, 2010', 'BSc'],
    ['## Skills\n### Languages [CONFIRM]\n- Rust\n### Databases\n- Python', 'Python'],
    ['SKILLS\nPython\nSOFT SKILLS [CONFIRM]\nRust', 'Python'],
    ['SKILLS\nPython\n**Soft Skills [CONFIRM]**\nRust', 'Python'],
    ['SKILLS\nTERRAFORM [CONFIRM]\nCustomer Service [CONFIRM]\nPython\nRust', 'Python+Rust'],
    ['LANGUAGES [CONFIRM]\nRust\nSKILLS\nPython', 'Python'],
    ['SKILLS\nPython\nHOBBIES [CONFIRM]\nRust', 'Python'],
    ['SKILLS\nSQL [CONFIRM]\nPython, Rust', 'Python+Rust'],
    ['## Skills\n- Python\n## Publications [CONFIRM]\n- Rust in Practice, Tech Press, 2019', 'Python'],
    ['EDUCATION\n- BSc, KSU, 2010\nTRAINING [CONFIRM]\n- MSc, KFUPM, 2012', 'BSc']
  ]) assert.deepEqual(shown(body), [want, want], body);

  const base = (text, tools = []) => ({
    candidate: { name: 'J P', location: 'Riyadh' }, skills: {},
    employers: [{ id: 'a', name: 'Acme', title: 'Engineer', startYear: 2019, isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'a', status: 'VERIFIED', visibility: 'public', metrics: [], text, tools }]
  });
  const passes = (d, draft) => ClaimVerifier.verifyDraft(d, draft).passed;
  for (const tool of ['SQL', 'Linux', 'Git', 'Jira', 'React']) {
    for (const text of [`${tool} was not used.`, `Did not use ${tool}.`, `No ${tool} experience.`, `No experience with ${tool}.`, `Not familiar with ${tool}.`,
      `Do not have experience with ${tool}.`, `Had no exposure to ${tool}.`, `Lacked ${tool} skills.`, `Have yet to use ${tool}.`, `Avoided ${tool}.`, `Zero ${tool}.`]) {
      for (const d of [...both(base(text)), ...both(base(text, [tool])), ...both(base(`Built the service without ${tool}.`, [tool]))]) {
        assert.equal(passes(d, `Built production systems with ${tool} [C-01].`), false, text);
        assert.equal(passes(d, `Strong ${tool} skills.`), false, text);
        assert.equal(passes(d, `- ${d.claims[0].text} [C-01]`), true, text);
      }
    }
  }
  // "No SLA breaches" denies the breaches, not the SLA
  for (const [text, draft] of [
    ['Handled 300 tickets a week with no SLA breaches.', 'Handled 300 tickets a week within SLA [C-01].'],
    ['Passed the audit with no ISO findings.', 'Passed the ISO audit [C-01].'],
    ['Set up the desk without IT support.', 'Handled IT setup for the desk [C-01].'],
    ['Shipped releases with no QA team.', 'Built the QA process for releases [C-01].'],
    ['Served callers who spoke no English.', 'Served callers in English [C-01].'],
    ['Not just familiar with SQL but trained others.', 'Strong SQL skills [C-01].'],
    ['The team lacked SQL skills, so I taught SQL.', 'Taught SQL [C-01].'],
    ['Trained 30 users unfamiliar with Jira.', 'Trained 30 users in Jira [C-01].'],
    ['Mentored analysts with no SQL knowledge.', 'Mentored analysts in SQL [C-01].'],
    ['Avoided GDPR fines by training the desk.', 'Trained the desk on GDPR [C-01].'],
    ['Shipped 12 releases without QA.', 'I am applying for the QA Lead role.'],
    ['Trained 12 analysts who had never used SQL.', 'Trained 12 analysts in SQL [C-01].'],
    ['No Jira workflow existed, so I designed one.', 'Designed the Jira workflow [C-01].'],
    ['Lacking a design system, built one in Figma.', 'Built a design system in Figma [C-01].']
  ]) for (const d of both(base(text))) assert.equal(passes(d, draft), true, draft);
  // A held section holds the entries under it
  for (const heading of ['## Projects [CONFIRM]\n###', '## Volunteering [CONFIRM]\n###', '### Volunteering [CONFIRM]\n####', 'VOLUNTEERING [CONFIRM]\n', 'VOLUNTEER EXPERIENCE [CONFIRM]\n', 'Earlier Roles [CONFIRM]\n']) {
    const raw = parseCvText(`Jordan Patel\n\n## Experience\n### Engineer — Acme (2019 – 2021)\n- Built billing APIs.\n\n${heading} Mentor — Red Crescent (2015 – 2018)\n- Ran events.\n`);
    for (const d of both(raw)) {
      assert.doesNotMatch(DocGenerator.generatePlainTextAts(d), /Red Crescent|Ran events/, heading);
      assert.match(DocGenerator.generatePlainTextAts(d), /Acme/, heading);
    }
  }
  // Titles on their own line, an intro line, bold headings
  for (const held of ['VOLUNTEER EXPERIENCE [CONFIRM]\nMentor\nRed Crescent (2015 – 2018)', 'OTHER EXPERIENCE [CONFIRM]\nUnpaid, alongside work.\nMentor — Red Crescent (2015 – 2018)',
    '**Volunteer Experience** [CONFIRM]\nMentor — Red Crescent (2015 – 2018)', 'EXPERIENCE BEFORE 2015 [CONFIRM]\nMentor — Red Crescent (2010 – 2014)', 'SKILLS\nPython\nVolunteer Experience [CONFIRM]\nMentor — Red Crescent (2015 – 2018)']) {
    const raw = parseCvText(`Jordan Patel\n\nEXPERIENCE\nEngineer — Acme (2019 – 2021)\n- Built billing APIs.\n\n${held}\n- Ran events.\n`);
    for (const d of both(raw)) assert.doesNotMatch(DocGenerator.generatePlainTextAts(d), /Red Crescent/, held);
  }
  // Any other marked line holds itself, or the one job written under it
  for (const job of ['Engineer — Acme (2019 – 2021)\nBuilt billing APIs in Go [CONFIRM]', 'Engineer — Acme (2019 – 2021)\nRiyadh, Saudi Arabia [CONFIRM]', 'Acme Holdings [CONFIRM]\nEngineer, 2019 – 2021\n- Built billing APIs.']) {
    const raw = parseCvText(`Jordan Patel\n\nEXPERIENCE\n${job}\n\nAnalyst — Beta (2015 – 2018)\nRan monthly reports for finance.\n`);
    for (const d of both(raw)) assert.match(DocGenerator.generatePlainTextAts(d), /Beta/, job);
  }
  // A label over one employer's bullets does not hold the next employer
  const labelled = parseCvText('Jordan Patel\n\nEXPERIENCE\nEngineer — Acme (2019 – 2021)\nKey Achievements [CONFIRM]\n- Built billing APIs.\nLead — Beta (2021 – 2023)\n- Ran the team.\n');
  for (const d of both(labelled)) assert.match(DocGenerator.generatePlainTextAts(d), /Beta/);
  // Names on record are not tools, and an outcome does not deny the client beside it
  for (const d of both(base('Never missed an SLA for Aramco.'))) assert.equal(passes(d, 'Supported Aramco to the SLA [C-01].'), true);
  for (const d of both(base('Never worked outside Acme.'))) assert.equal(passes(d, 'Engineer at Acme [C-01].'), true);

  for (const text of ['Led QA from 2021 to present.', 'Managed P&L from 2021 to present.', 'Ran HR for Acme from 2021 to present.']) {
    for (const d of both(base(text))) assert.equal(passes(d, `- ${text} [C-01]`), true, text);
  }
});

test('Seal 27: a draft may state only skills and credentials that are on record, cited or not', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { draftApplicationEmail } = require('../../lib/crew/email-and-pitch');
  const raw = {
    candidate: { name: 'Jordan Patel', email: 'user@example.org', location: 'Riyadh' }, skills: { languages: ['Python'] },
    employers: [{ id: 'a', name: 'Acme', title: 'Support Lead', startYear: 2019, isCurrent: true, status: 'VERIFIED' }],
    claims: [
      { id: 'C-01', employerId: 'a', status: 'VERIFIED', text: 'Built billing dashboards in Excel and ran SQL reports.', metrics: [], tools: [] },
      { id: 'C-02', employerId: 'a', status: 'CONFIRM', text: 'Ran Linux servers.', metrics: [], tools: [] }
    ],
    certifications: [{ name: 'ITIL Foundation', status: 'VERIFIED' }, { name: 'PRINCE2', status: 'CONFIRM' }]
  };
  for (const d of [raw, JSON.parse(new CareerDossier(JSON.parse(JSON.stringify(raw))).toJson())]) {
    for (const draft of ['Expert in Linux.', 'Certified Scrum Master with strong SQL skills.', 'Proficient in SQL and Figma.', 'I have MATLAB experience.',
      'I am a Selenium specialist.', 'PRINCE2 certified project lead.', 'I meet your needs and I am proficient in Jira.']) {
      assert.equal(ClaimVerifier.verifyDraft(d, draft).passed, false, draft);
    }
    for (const draft of ['Expert in Excel.', 'Strong SQL skills.', 'Proficient in Python and SQL.', 'ITIL certified.', 'Your team needs strong Jira skills.',
      'I am eager to build Linux experience.', 'I have no experience with Jira.', 'Strong communication skills.']) {
      assert.equal(ClaimVerifier.verifyDraft(d, draft).passed, true, draft);
    }
    const email = draftApplicationEmail({
      dossier: d, job: { title: 'Engineer', company: 'Globex' },
      overrideBody: 'Dear Globex Hiring Team,\n\nI am an expert in Linux with strong Jira skills.\n\nBest regards,\nJordan Patel'
    });
    assert.equal(email.blocked, true);
  }
});

test('Seal 28: a marked line holds its section, its one job or only itself, whatever its wording', () => {
  const { parseCvText } = require('../../lib/honest-cv/intake-wizard');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const check = (body, hidden, shown) => {
    const parsed = parseCvText('Jordan Patel\n\n' + body + '\n');
    for (const d of [parsed, JSON.parse(CareerDossier.fromJson(JSON.parse(JSON.stringify(parsed))).toJson())]) {
      const out = DocGenerator.generatePlainTextAts(d);
      for (const w of hidden) assert.equal(out.includes(w), false, w + ' must be held in: ' + body);
      for (const w of shown) assert.equal(out.includes(w), true, w + ' must be printed in: ' + body);
    }
  };
  const job = 'EXPERIENCE\nEngineer — Acme (2019 – 2021)\n- Built billing APIs.\n\n';
  const spellings = h => [h, h.toUpperCase(), h[0] + h.slice(1).toLowerCase()];
  for (const heading of ['Volunteer Experience', 'Other Experience', 'Previous Jobs', 'Early Career', 'Military Service', 'Secondments', 'Volunteer Experience (unpaid)', 'Voluntary Work', 'Positions of Responsibility', 'Gap Year', 'Giving Back']) {
    for (const h of spellings(heading)) {
      check(job + h + ' [CONFIRM]\nMentor\nRed Crescent (2015 – 2018)\n- Ran events.\n\nCoach — Blue Shield (2012 – 2014)', ['Red Crescent', 'Blue Shield'], ['Acme']);
    }
  }
  for (const heading of ['Certificates', 'Qualifications', 'Workshops', 'Diplomas', 'Training & Development', 'Training and Certifications', 'Diploma']) {
    for (const h of spellings(heading)) check('EDUCATION\nMSc, KFUPM, 2015\n\n' + h + ' [CONFIRM]\nCKA, CNCF, 2020', ['CKA'], []);
  }
  const later = '\n- Built the desk.\n\nAnalyst\nBeta (2015 – 2018)\n- Ran reports.\n\nClerk — Gamma (2012 – 2014)\n- Filed.';
  for (const title of ['Head of Customer Experience', 'Head of Training', 'Director of Projects']) {
    for (const t of spellings(title)) check('EXPERIENCE\n' + t + ' [CONFIRM]\nAcme (2019 – 2021)' + later, ['Acme'], ['Beta', 'Gamma']);
  }
  for (const company of ['Acme Consulting', 'Acme Training', 'Acme Postal Service']) {
    for (const c of spellings(company)) check('EXPERIENCE\n' + c + ' [CONFIRM]\nLead, 2019 – 2021' + later, ['Built the desk'], ['Beta', 'Gamma']);
  }
  for (const bullet of ['-', '•', '●', '▪', '–']) {
    check(`EXPERIENCE\nLead — Acme (2019 – 2021)\n${bullet} Built it.\n\nVolunteer [CONFIRM]\nMentor — Crescent (2015 – 2018)\n${bullet} Ran events.\nHelper — Oxfam (2012 – 2014)`, ['Crescent', 'Oxfam'], ['Acme']);
  }
  // A Word file reaches the parser with no blank lines at all
  for (const title of ['Analyst', 'Customer service agent', 'Registered Nurse']) {
    for (const city of ['Taif', 'New York', 'Riyadh']) {
      const job = (name, company, dates) => `${name}\n${company}, ${city}, ${dates}\n- Did the work.\n`;
      check('EXPERIENCE\n' + job('Accountant', 'Beta', '2019 – 2021') + job(`${title} [CONFIRM]`, 'Acme', '2015 – 2018') + job('Clerk', 'Gamma', '2012 – 2014'), ['Acme'], ['Beta', 'Gamma']);
      check('EXPERIENCE\n' + job('Accountant', 'Beta', '2019 – 2021') + job(`${title} [CONFIRM]`, 'Acme', '2015 – 2018'), ['Acme'], ['Beta']);
    }
  }
  // A date range inside a bullet is not a job, and a section after the last job is not one of its lines
  for (const city of ['Taif', 'Riyadh']) {
    const names = ['Alpha', 'Beta', 'Gamma'];
    const cv = (marked, after = '') => 'EXPERIENCE\n' + names.map((name, i) => `${['Accountant', 'Analyst', 'Clerk'][i]}${i === marked ? ' [CONFIRM]' : ''}\n${name}, ${city}, ${['2019 – 2021', '2015 – 2018', '2012 – 2014'][i]}\n- Ran the desk.\n- Grew sales 12% (2016 – 2017).\n`).join('') + after;
    for (const marked of [0, 1, 2]) check(cv(marked), [names[marked]], names.filter((_, i) => i !== marked));
    for (const heading of ['PROJECTS', 'Volunteer Work']) check(cv(2, `${heading}\nLedger rebuild\nHooli, ${city}, 2011 – 2012`), ['Gamma'], ['Alpha', 'Beta']);
  }
  // A title with a number or many words, plain or as a Markdown heading
  for (const title of ['B2B Sales Manager', 'Support Engineer Level 2', 'Senior Vice President of Sales and Business Development', 'Analyst']) {
    for (const mark of ['', '### ']) {
      for (const gap of ['', '\n']) {
        check(`EXPERIENCE\n${mark}Accountant\nBeta, Riyadh, 2019 – 2021\n- Ran the desk.\n${gap}${mark}${title} [CONFIRM]\nAcme, Riyadh, 2015 – 2018\n- Filed orders.\n${gap}${mark}Clerk\nGamma, Riyadh, 2012 – 2014`, ['Acme'], ['Beta', 'Gamma']);
      }
    }
  }
  check('EXPERIENCE\nLead — Acme (2019 – 2021)\n- Built it.\n\nTeam of 12 [CONFIRM]\nAnalyst — Beta (2015 – 2018)\n\nClerk — Gamma (2012 – 2014)', [], ['Acme', 'Beta', 'Gamma']);
  // No blank line between the jobs
  for (const city of ['Taif', 'Riyadh']) {
    const job = (title, company, dates) => `${title}\n${company}, ${city}, ${dates}\n`;
    check('EXPERIENCE\n' + job('Accountant [CONFIRM]', 'Acme', '2019 – 2021') + job('Analyst', 'Beta', '2015 – 2018') + job('Clerk', 'Gamma', '2012 – 2014'), ['Acme'], ['Beta', 'Gamma']);
    check('EXPERIENCE\n' + job('Analyst', 'Beta', '2019 – 2021') + job('Accountant [CONFIRM]', 'Acme', '2015 – 2018') + job('Clerk', 'Gamma', '2012 – 2014'), ['Acme'], ['Beta', 'Gamma']);
    check('EXPERIENCE\n' + job('Analyst', 'Beta', '2019 – 2021') + job('Accountant [CONFIRM]', 'Acme', '2015 – 2018'), ['Acme'], ['Beta']);
  }
  for (const [next, company] of [['Registered Nurse', 'Beta'], ['Chartered Accountant', 'Beta Co. Ltd.'], ['Clerk', 'Beta W.L.L.']]) {
    check(`EXPERIENCE\nStaff Nurse [CONFIRM]\nAcme Ltd., Taif, 2019 – 2021\n- Ran the desk.\n\n${next}\n${company}, Taif, 2015 – 2018\n- Ran reports.`, ['Acme'], ['Beta']);
  }
  for (const title of ['Accountant', 'Nurse', 'Sales associate']) {
    for (const city of ['Taif', 'New York', 'Riyadh']) {
      check('EXPERIENCE\n' + title + ' [CONFIRM]\nAcme, ' + city + ', 2019 – 2021\n- Ran the desk.\n\nAnalyst\nBeta, ' + city + ', 2015 – 2018\n- Ran reports.\n\nClerk\nGamma, ' + city + ', 2012 – 2014', ['Acme'], ['Beta', 'Gamma']);
    }
  }
  check('EXPERIENCE\nLead — Acme (2019 – 2021)\n- Built it.\nRemote [CONFIRM]\n\nAnalyst — Saudi Aramco (2015 – 2018)', [], ['Acme', 'Aramco']);
  for (const note of ['Riyadh, Saudi Arabia', 'Remote', 'Reporting to the CEO']) check('EXPERIENCE\nLead — Acme (2019 – 2021)\n- Built it.\n' + note + ' [CONFIRM]\n\nAnalyst — Beta (2015 – 2018)', [], ['Acme', 'Beta']);
  check('EXPERIENCE\nLead — Acme (2019 – 2021)\nImproved Customer Experience [CONFIRM]' + later, [], ['Acme', 'Beta', 'Gamma']);
});

test('Seal 29: a recorded credential or skill may be written in full, as initials or before a job title', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const raw = {
    candidate: { name: 'Jordan Patel', email: 'user@example.org', currentTitle: 'Project Manager' }, skills: { languages: ['Python'] },
    languages: ['Arabic', 'English'],
    employers: [{ id: 'a', name: 'Acme', title: 'Project Manager', startYear: 2019, isCurrent: true, status: 'VERIFIED' }],
    claims: [{ id: 'C-01', employerId: 'a', status: 'VERIFIED', text: 'Ran QA scoring for the desk.', metrics: [], tools: [] }],
    certifications: ['PMP', 'CPA', 'CSM', 'ITIL Foundation'].map(name => ({ name, status: 'VERIFIED' }))
  };
  for (const d of [raw, JSON.parse(new CareerDossier(JSON.parse(JSON.stringify(raw))).toJson())]) {
    for (const draft of ['PMP-Certified Project Manager.', 'PMP certified Project Manager.', 'ITIL-certified Project Manager.', 'Certified Public Accountant (CPA).',
      'Certified Scrum Master.', 'Certified Project Management Professional (PMP).', 'Strong Quality Assurance skills.', 'Strong Arabic and English skills.',
      'Globex has strong Retail experience.', 'Globex is an ISO 27001 certified company.', 'Hired and trained a Linux specialist.']) {
      assert.equal(ClaimVerifier.verifyDraft(d, draft).passed, true, draft);
    }
    for (const draft of ['PRINCE2-Certified Project Manager.', 'PRINCE2 Certified Project Manager.', 'Scrum certified Project Manager.', 'Certified Financial Planner (CFP).',
      'Jordan Patel is an expert in Linux.', 'She is an expert in Linux.']) {
      assert.equal(ClaimVerifier.verifyDraft(d, draft).passed, false, draft);
    }
  }
});

test('Seal 30: a credential on record under its short or full name backs the other, and no other credential', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const passes = (record, draft) => {
    const raw = {
      candidate: { name: 'Jordan Patel', email: 'user@example.org', currentTitle: 'Network Engineer' },
      employers: [{ id: 'a', name: 'Acme', title: 'Network Engineer', startYear: 2019, isCurrent: true, status: 'VERIFIED' }],
      claims: [{ id: 'C-01', employerId: 'a', status: 'VERIFIED', text: 'Ran the desk.', metrics: [], tools: [] }],
      certifications: [{ ...(typeof record === 'string' ? { name: record } : record), status: 'VERIFIED' }]
    };
    const results = [raw, JSON.parse(new CareerDossier(JSON.parse(JSON.stringify(raw))).toJson())].map(d => ClaimVerifier.verifyDraft(d, draft).passed);
    assert.equal(results[0], results[1]);
    return results[0];
  };
  const names = [['CCNA', 'Cisco Certified Network Associate'], ['RHCE', 'Red Hat Certified Engineer'], ['OCP', 'Oracle Certified Professional'],
    ['CAPM', 'Certified Associate in Project Management'], ['CPHQ', 'Certified Professional in Healthcare Quality'],
    ['CRISC', 'Certified in Risk and Information Systems Control'], ['ACCA', 'Chartered Certified Accountant'], ['CPA', 'Certified Public Accountant']];
  for (const [short, full] of names) {
    for (const record of [short, full]) {
      for (const draft of [full + '.', full + ' (' + short + ').', short + '-Certified Network Engineer.']) assert.equal(passes(record, draft), true, record + ' | ' + draft);
      for (const [otherShort, other] of names) if (other !== full) assert.equal(passes(record, other + ' (' + otherShort + ').'), false, record + ' | ' + other);
    }
  }
  for (const headline of ['ITIL Foundation', 'CompTIA Security+']) assert.equal(passes(headline, headline + ' Certified Network Engineer.'), true, headline);
  assert.equal(passes('PMP', 'PMP and Certified Scrum Master.'), false);
  // The issuer backs its own name, not its other credentials
  const associate = { name: 'Cisco Certified Network Associate', issuer: 'Cisco' };
  for (const draft of ['I am a Cisco Certified Network Associate.', 'CCNA-certified Network Engineer.', 'Cisco certified Network Engineer.']) assert.equal(passes(associate, draft), true, draft);
  for (const draft of ['I am a Cisco Certified Network Professional.', 'Cisco Certified Internetwork Expert.', 'Juniper Certified Network Associate.', 'Cisco certified Network Professional.']) assert.equal(passes(associate, draft), false, draft);
  assert.equal(passes('CSM', 'Certified ScrumMaster (CSM).'), true);
  // A word that only describes the person changes nothing; one that names a higher credential does
  for (const opening of ['A', 'Dedicated', 'Highly Skilled', 'US', 'Results-Driven']) {
    assert.equal(passes('Certified Public Accountant (CPA)', `${opening} Certified Public Accountant who ran the close.`), true, opening);
    assert.equal(passes('Chartered Accountant', `${opening} Chartered Accountant who ran the close.`), true, opening);
    assert.equal(passes('CPA', `${opening} Certified Fraud Examiner who ran the close.`), false, opening);
  }
  for (const draft of ['Advanced Certified ScrumMaster.', 'CFE CSM certified.']) assert.equal(passes('CSM', draft), false, draft);
  assert.equal(passes('SHRM-CP', 'SHRM Certified Professional (SHRM-CP).'), true);
  assert.equal(passes('SHRM-CP', 'SHRM Senior Certified Professional (SHRM-SCP).'), false);
  // A lower certificate, a membership or a first level does not back the higher title of the same body
  for (const [name, issuer, draft] of [
    ['SHRM-CP', 'SHRM', 'SHRM-SCP certified.'],
    ['IET Membership', 'IET', 'IET Chartered Engineer.'],
    ['CIMA Certificate in Business Accounting', 'CIMA', 'CIMA Chartered Management Accountant.'],
    ['ACCA Diploma in Accounting and Business', 'ACCA', 'Chartered Certified Accountant.'],
    ['CFA Level I', 'CFA Institute', 'Chartered Financial Analyst.'],
    ['Lean Six Sigma Green Belt', 'ASQ', 'Black Belt certified.'],
    ['PRINCE2 Foundation', '', 'PRINCE2-certified Practitioner.'],
    ['CA Foundation', 'ICAI', 'Chartered Accountant.'],
    ['CPA in progress', '', 'Certified Public Accountant.']
  ]) assert.equal(passes({ name, issuer }, draft), false, `${name} | ${draft}`);
  // A record that says it is not held yet proves nothing more than that
  for (const name of ['PMP (in progress)', 'PMP Exam Prep', 'PMP Certification Training', 'PMP candidate']) {
    for (const draft of ['PMP certified.', 'PMP-certified Network Engineer.', 'Certified Project Management Professional.']) assert.equal(passes(name, draft), false, `${name} | ${draft}`);
  }
  assert.equal(passes('PMP (in progress)', 'PMP certification in progress.'), true);
  assert.equal(passes('CISSP Bootcamp', 'CISSP certified.'), false);
  assert.equal(passes('Scrum Master Training', 'Certified Scrum Master.'), false);
  assert.equal(passes({ name: 'CompTIA A+', issuer: 'CompTIA' }, 'CompTIA Network+ certified.'), false);
  assert.equal(passes('PMP Certification', 'PMP certified.'), true);
  // Here the course is the certificate
  assert.equal(passes('First Aid Training', 'First Aid certified.'), true);
  assert.equal(passes('First Aid Training (in progress)', 'First Aid certified.'), false);
  for (const name of ['CA', 'ACA', 'FCA', 'CA (Chartered Accountant)']) assert.equal(passes(name, 'Dedicated Chartered Accountant.'), true, name);
  assert.equal(passes('CA', 'Chartered Financial Analyst.'), false);
  for (const opening of ['', 'A ', 'Dedicated ', 'Senior ']) {
    assert.equal(passes({ name: 'NEBOSH International General Certificate', issuer: 'NEBOSH' }, `${opening}NEBOSH-certified Safety Officer.`), true, opening);
    assert.equal(passes({ name: 'HubSpot Inbound Marketing', issuer: 'HubSpot' }, `${opening}HubSpot-certified Network Engineer.`), true, opening);
    assert.equal(passes({ name: 'HubSpot Inbound Marketing', issuer: 'HubSpot' }, `${opening}Salesforce-certified Network Engineer.`), false, opening);
  }
});
