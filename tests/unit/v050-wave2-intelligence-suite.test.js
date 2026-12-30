'use strict';

/**
 * JobHunt Crew — v0.5.0 Wave 2 Intelligence & Safety Verification Suite
 *
 * Covers:
 * 1. Safe ATS LaTeX `.tex` (6th format): injection neutralization, URL allowlist,
 *    XeLaTeX Arabic RTL preamble, CONFIRM quarantine, exportDocumentsWithCache integration.
 * 2. Truthfulness-gated ATS check (`auditCvAtsReadability`) with real artifact
 *    `inspectAtsTextLayer` round-trip check, EN + AR, zero credit for CONFIRM terms.
 * 3. Zero-token Career Intelligence (`career-intelligence.js`): Wave 0 outcome events,
 *    `n < 5` abstention, advisory-only calibration, velocity, FX salary gap, upskill gaps.
 * 4. Global Offer Advisor (`offer-advisor.js`): total comp vesting/cliff/FX, multi-offer
 *    side-by-side + KSA hook, honest negotiation scripts, EN + AR contract red flags.
 * 5. Draft-only Email & Proactive Pitch (`email-and-pitch.js`): zero network,
 *    CONFIRM quarantine, ClaimVerifier + VoiceHumanizer pass & fail-closed block.
 * 6. Full Interview Suite (`interview-suite.js`): verified-story prep plan, atomic locked
 *    debrief persistence + corrupt-file preservation + sparse abstention (`n < 2`),
 *    EN/AR employer red flags, strict RFC 5545 `.ics` (CRLF, UTF-8 Arabic 75-octet fold,
 *    CR/LF injection stripped, https-only URL, zero ATTACH/VALARM/ATTENDEE).
 * 7. Command Center `/api/analytics`, `/api/linkedin-import`, `/api/warm-connections`
 *    CSRF blocking & zero raw-contact leak in offline HTML export.
 * 8. 10th skill `career-advisor` compiled into bundle & MCP tool registration.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

const { escapeLatex, escapeLatexUrl, renderLatexCv } = require('../../lib/honest-cv/latex-renderer');
const {
  RENDERER_VERSION,
  DocGenerator,
  auditCvAtsReadability,
  exportDocumentsWithCache
} = require('../../lib/honest-cv/doc-generator');
const {
  MIN_COHORT_N,
  analyzePatterns,
  calibrateScores,
  analyzeFunnelVelocity,
  analyzeSalaryGap,
  analyzeUpskillGaps,
  generateCareerInsights
} = require('../../lib/operational/career-intelligence');
const {
  LEGAL_DISCLAIMER,
  normalizeTotalComp,
  compareOffers,
  generateNegotiationScripts,
  scanContractRedFlags
} = require('../../lib/crew/offer-advisor');
const { draftApplicationEmail, draftProactivePitch } = require('../../lib/crew/email-and-pitch');
const {
  buildPrepPlan,
  loadDebriefs,
  recordDebrief,
  analyzeEmployerRedFlags,
  foldIcsLine,
  exportInterviewIcs
} = require('../../lib/crew/interview-suite');
const { ClaudePluginCompiler } = require('../../lib/compiler/claude-plugin');
const { McpServer } = require('../../lib/mcp/server');
const { CommandCenterServer } = require('../../lib/command-center/server');
const { exportDashboard } = require('../../lib/command-center/exporter');
const { reduceEvents } = require('../../lib/ledger/reducer');

function sampleDossier(extra = {}) {
  return {
    candidate: {
      name: 'Nadia Al-Mansoor',
      currentTitle: 'Principal Platform Engineer',
      email: 'nadia@example.invalid',
      phone: '+1-555-0100',
      location: 'Riyadh, Saudi Arabia',
      linkedin: 'https://linkedin.com/in/nadia-example',
      summary: 'Built reliable distributed payment services reducing incident recovery time by 40%.'
    },
    employers: [
      {
        id: 'emp_1',
        name: 'FictionalCloud Systems',
        title: 'Principal Platform Engineer',
        location: 'Riyadh',
        startYear: 2021,
        isCurrent: true,
        status: 'VERIFIED'
      },
      {
        id: 'emp_unconf',
        name: 'SecretUnconfirmedCorp',
        title: 'Ghost VP',
        startYear: 2019,
        endYear: 2020,
        status: 'CONFIRM'
      }
    ],
    claims: [
      {
        id: 'C-01',
        employerId: 'emp_1',
        text: 'Reduced deployment latency by 45% across 12 microservices using Kubernetes.',
        metrics: ['45%', '12'],
        status: 'VERIFIED'
      },
      {
        id: 'C-02',
        employerId: 'emp_1',
        text: 'Cut cloud infrastructure spend by 30% across 3 regions.',
        metrics: ['30%', '3'],
        status: 'VERIFIED'
      },
      {
        id: 'C-99',
        employerId: 'emp_1',
        text: 'Invented quantum blockchain boosting revenue by 999% [CONFIRM].',
        metrics: ['999%'],
        status: 'CONFIRM'
      }
    ],
    degrees: [
      { degree: 'B.Sc. Computer Science', institution: 'Example University', year: 2016, status: 'VERIFIED' },
      { degree: 'Ph.D. Unconfirmed Astrophysics', institution: 'Fake U', year: 2020, status: 'CONFIRM' }
    ],
    certifications: [
      { name: 'CKA', issuer: 'CNCF', year: 2022, status: 'VERIFIED' },
      { name: 'UnconfirmedSpaceCert', issuer: 'Nowhere', year: 2024, status: 'CONFIRM' }
    ],
    skills: [
      { name: 'Kubernetes', status: 'VERIFIED' },
      { name: 'Node.js', status: 'VERIFIED' },
      { name: 'PostgreSQL', status: 'VERIFIED' },
      { name: 'SecretRustSkill', status: 'CONFIRM' }
    ],
    storyBank: [
      {
        id: 'S-01',
        claimId: 'C-01',
        title: 'Latency Turnaround',
        situation: 'Deployments took 40 minutes across 12 microservices.',
        task: 'Cut pipeline duration safely.',
        action: 'Migrated build workers onto autoscaled Kubernetes pools.',
        result: 'Reduced deployment latency by 45%.',
        reflection: 'Standardize metrics before optimizing bottlenecks.',
        confirmed: true,
        status: 'CONFIRMED'
      },
      {
        id: 'S-99',
        claimId: 'C-99',
        title: 'Unconfirmed Quantum Story',
        situation: 'Unverified draft.',
        task: 'None.',
        action: 'None.',
        result: 'Boosted revenue by 999%.',
        reflection: 'Wait for confirmation.',
        confirmed: false,
        status: 'DRAFT_PENDING_CONFIRMATION'
      }
    ],
    preferences: {
      currency: 'USD',
      salaryFloor: 140000,
      salaryTarget: 170000
    },
    ...extra
  };
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ============================================================================
// 1. Safe ATS LaTeX `.tex` (6th Format)
// ============================================================================

test('LaTeX renderer escapes injections, drops unsafe URLs, enforces CONFIRM quarantine, and emits Arabic XeLaTeX', () => {
  const payload = '\\write18{id} \\input{/etc/passwd} \\openout1 ^^5c $100 50% #1 & _foo {bar} ~ ^ < > | \u202E\u0000';
  const escaped = escapeLatex(payload);
  assert.ok(!escaped.includes('\\write18'));
  assert.ok(!escaped.includes('\\input'));
  assert.ok(!escaped.includes('\\openout'));
  assert.ok(!escaped.includes('^^'));
  assert.ok(!escaped.includes('\u0000'));
  assert.ok(!escaped.includes('\u202E'));
  assert.ok(escaped.includes('\\$100'));
  assert.ok(escaped.includes('50\\%'));
  assert.ok(escaped.includes('\\#1'));
  assert.ok(escaped.includes('\\&'));
  assert.ok(escaped.includes('\\_foo'));
  assert.ok(escaped.includes('\\{bar\\}'));
  assert.ok(escaped.includes('\\textasciitilde{}'));
  assert.ok(escaped.includes('\\textless{}'));
  assert.ok(escaped.includes('\\textgreater{}'));
  assert.ok(escaped.includes('\\textbar{}'));

  assert.equal(escapeLatexUrl('javascript:alert(1)'), '');
  assert.equal(escapeLatexUrl('file:///etc/passwd'), '');
  assert.ok(escapeLatexUrl('https://example.com/cv?a=1&b=2#top').includes('\\&'));
  assert.ok(escapeLatexUrl('mailto:test@example.invalid').startsWith('mailto:'));

  const dossier = sampleDossier();
  dossier.candidate.linkedin = 'javascript:alert(1)';
  const tex = renderLatexCv(dossier, { language: 'en' });
  assert.ok(tex.includes('-no-shell-escape'));
  assert.ok(tex.includes('Kubernetes'));
  assert.ok(!tex.includes('javascript:alert'));
  assert.ok(!tex.includes('SecretUnconfirmedCorp'));
  assert.ok(!tex.includes('quantum blockchain'));
  assert.ok(!tex.includes('SecretRustSkill'));
  assert.ok(!tex.includes('Ph.D. Unconfirmed'));
  assert.ok(!tex.includes('UnconfirmedSpaceCert'));

  // Arabic RTL XeLaTeX preamble
  const arDossier = {
    candidate: { name: 'سارة علي', currentTitle: 'مهندسة نظم', summary: 'بناء أنظمة موزعة بنسبة 40%.' },
    claims: [{ id: 'C-01', text: 'تحسين الأداء بنسبة 40%.', status: 'VERIFIED' }],
    skills: [{ name: 'Kubernetes', status: 'VERIFIED' }]
  };
  const arTex = renderLatexCv(arDossier, { language: 'ar', template: 'arabic-rtl' });
  assert.ok(arTex.includes('xelatex -no-shell-escape'));
  assert.ok(arTex.includes('\\usepackage{polyglossia}'));
  assert.ok(arTex.includes('\\usepackage{polyglossia}'));
  assert.ok(!arTex.includes('\\usepackage{bidi}'), 'polyglossia loads bidi automatically; redundant \\usepackage{bidi} must be omitted');
  assert.ok(arTex.includes('\\setmainlanguage{arabic}'));
});

test('exportDocumentsWithCache supports 6th format tex with RENDERER_VERSION jhc-renderer-v5', () => {
  assert.equal(RENDERER_VERSION, 'jhc-renderer-v5');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v050-tex-'));
  try {
    const res = exportDocumentsWithCache({
      dossier: sampleDossier(),
      outDir: tmpDir,
      baseName: 'Nadia-CV',
      formats: ['html', 'txt', 'tex']
    });
    assert.ok(res.artifacts.tex);
    assert.ok(fs.existsSync(res.artifacts.tex.path));
    const tex = fs.readFileSync(res.artifacts.tex.path, 'utf8');
    assert.ok(tex.includes('\\documentclass'));
    assert.ok(!tex.includes('quantum blockchain'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Truthfulness-Gated ATS Check
// ============================================================================

test('auditCvAtsReadability gives 0 credit to CONFIRM terms and verifies artifact text layer', () => {
  const dossier = sampleDossier();
  const txtBuf = Buffer.from(DocGenerator.generatePlainTextAts(dossier), 'utf8');
  const report = auditCvAtsReadability(dossier, {
    keywords: ['Kubernetes', 'Node.js', 'SecretRustSkill', 'quantum'],
    jdText: 'Looking for Kubernetes, Node.js, SecretRustSkill, and quantum experience.',
    artifactBuffer: txtBuf,
    artifactFormat: 'txt'
  });

  assert.ok(report.score >= 0 && report.score <= 100);
  assert.ok(report.keywordCoverage.matched.includes('Kubernetes'));
  assert.ok(report.keywordCoverage.matched.includes('Node.js'));
  assert.ok(!report.keywordCoverage.matched.includes('SecretRustSkill'));
  assert.ok(!report.keywordCoverage.matched.includes('quantum'));
  assert.ok(report.keywordCoverage.unverifiedIgnored.includes('SecretRustSkill'));
  assert.ok(report.warnings.some(w => w.includes('CONFIRM')));
  assert.equal(report.artifactAudit.readable, true);

  // Arabic RTL audit
  const arReport = auditCvAtsReadability({
    candidate: { name: 'سارة علي', contact: 'sara@example.invalid', summary: 'مهندسة برمجيات بخبرة 8 سنوات.' },
    claims: [{ id: 'C-01', text: 'تقليل زمن الاستجابة بنسبة 35%.', status: 'VERIFIED' }],
    skills: [{ name: 'Node.js', status: 'VERIFIED' }],
    degrees: [{ degree: 'بكالوريوس علوم الحاسب', institution: 'جامعة المثال', year: 2018, status: 'VERIFIED' }]
  }, { language: 'ar', template: 'arabic-rtl' });
  assert.equal(arReport.language, 'ar');
  assert.equal(arReport.rtlCheck.ok, true);
});

// ============================================================================
// 3. Zero-Token Career Intelligence
// ============================================================================

test('career-intelligence consumes Wave 0 events, abstains when n < 5, and keeps calibration advisory', () => {
  assert.equal(MIN_COHORT_N, 5);
  const sparseEvents = [
    { id: 1, type: 'JOB_DISCOVERED', timestamp: '2026-10-01T00:00:00Z', payload: { id: 'j1', company: 'A', title: 'Eng', channel: 'greenhouse', description: 'Need Terraform and Kafka experience.' } },
    { id: 2, type: 'JOB_TRIAGED', timestamp: '2026-10-01T01:00:00Z', payload: { id: 'j1', score: 4.5, status: 'shortlisted' } },
    { id: 3, type: 'APPLICATION_SUBMITTED', timestamp: '2026-10-02T00:00:00Z', payload: { jobId: 'j1' } },
    { id: 4, type: 'APPLICATION_REJECTED', timestamp: '2026-10-09T00:00:00Z', payload: { jobId: 'j1', reasonCode: 'missing_terraform', stage: 'screen' } }
  ];
  const snapSparse = reduceEvents(sparseEvents);
  const pSparse = analyzePatterns(sparseEvents, snapSparse);
  assert.equal(pSparse.insufficientData, true);
  assert.equal(pSparse.byChannel.greenhouse.insufficientData, true);
  assert.equal(pSparse.byChannel.greenhouse.interviewRate, null);

  const calSparse = calibrateScores(sparseEvents, snapSparse);
  assert.equal(calSparse.advisoryOnly, true);
  assert.equal(calSparse.weightsMutated, false);
  assert.equal(calSparse.buckets['4.5-5.0'].insufficientData, true);

  // Full cohort of 5 records produces non-null rates
  const richEvents = [];
  for (let i = 1; i <= 5; i++) {
    richEvents.push(
      { id: i * 10 + 1, type: 'JOB_DISCOVERED', timestamp: '2026-10-01T00:00:00Z', payload: { id: `r${i}`, company: `Co${i}`, title: 'Platform Engineer', channel: 'greenhouse', compensation: { amount: 150000 + i * 5000, currency: 'USD' }, description: 'Requires Terraform and Kafka.' } },
      { id: i * 10 + 2, type: 'JOB_TRIAGED', timestamp: '2026-10-01T01:00:00Z', payload: { id: `r${i}`, score: 4.6, status: 'shortlisted' } },
      { id: i * 10 + 3, type: 'APPLICATION_SUBMITTED', timestamp: '2026-10-02T00:00:00Z', payload: { jobId: `r${i}` } },
      { id: i * 10 + 4, type: 'RECRUITER_REPLIED', timestamp: '2026-10-04T00:00:00Z', payload: { jobId: `r${i}`, classification: 'invite' } }
    );
    if (i <= 2) {
      richEvents.push({ id: i * 10 + 5, type: 'INTERVIEW_SCHEDULED', timestamp: '2026-10-06T00:00:00Z', payload: { jobId: `r${i}`, round: 1 } });
    }
    if (i === 1) {
      richEvents.push({ id: i * 10 + 6, type: 'OFFER_RECEIVED', timestamp: '2026-10-12T00:00:00Z', payload: { jobId: `r${i}`, currency: 'USD', base: 180000, bonus: 15000, equity: 20000 } });
    } else {
      richEvents.push({ id: i * 10 + 6, type: 'APPLICATION_REJECTED', timestamp: '2026-10-10T00:00:00Z', payload: { jobId: `r${i}`, reasonCode: 'experience_gap', stage: 'screen' } });
    }
  }
  const snapRich = reduceEvents(richEvents);
  const insights = generateCareerInsights(sampleDossier(), richEvents, snapRich);
  assert.equal(insights.patterns.insufficientData, false);
  assert.equal(insights.patterns.byChannel.greenhouse.interviewRate, 40);
  assert.equal(insights.calibration.buckets['4.5-5.0'].offerRate, 20);
  assert.equal(insights.velocity.transitions.submittedToReply.insufficientData, false);
  assert.equal(insights.velocity.transitions.submittedToReply.medianDays, 2);
  assert.ok(insights.salaryGap.offered.count === 1);
  assert.equal(insights.upskillGaps.autoMutatesDossier, false);
  assert.ok(insights.upskillGaps.gaps.some(g => g.skill === 'terraform'));
  assert.ok(!insights.upskillGaps.gaps.some(g => g.skill === 'kubernetes')); // verified in dossier
});

// ============================================================================
// 4. Global Offer Advisor & EN/AR Contract Red Flags
// ============================================================================

test('offer-advisor normalizes comp, compares offers with KSA hook, and detects EN + AR red flags', () => {
  const norm = normalizeTotalComp({
    company: 'GlobalCo',
    role: 'Staff Eng',
    currency: 'USD',
    base: 160000,
    bonusPercent: 10,
    equityTotal: 160000,
    vestingYears: 4,
    cliffMonths: 12,
    signOn: 20000
  }, 'USD');
  assert.equal(norm.year1Total, 236000); // 160k + 16k + 40k + 20k
  assert.equal(norm.steadyStateAnnual, 216000);
  assert.equal(norm.downsideAnnual, 160000);

  const cmp = compareOffers([
    { company: 'GlobalCo', role: 'Staff Eng', currency: 'USD', base: 160000, bonus: 10000 },
    { company: 'RiyadhTech', role: 'Principal', country: 'SA', currency: 'SAR', period: 'monthly', base: 45000, isSaudiNational: false, tenureYears: 4 }
  ], { targetCurrency: 'USD', salaryFloor: 130000 });
  assert.equal(cmp.offers.length, 2);
  const ksaOffer = cmp.offers.find(o => o.company === 'RiyadhTech');
  assert.ok(ksaOffer.ksaDetails && ksaOffer.ksaDetails.gosi && ksaOffer.ksaDetails.eosb);

  const scripts = generateNegotiationScripts({
    offer: { company: 'GlobalCo', role: 'Staff Eng', currency: 'USD', base: 150000 },
    desiredFloor: 170000
  });
  assert.ok(scripts.geoDiscountPushback.includes('170,000'));
  assert.ok(scripts.competingOfferFraming.includes('omitted intentionally'));
  assert.equal(scripts.disclaimer, LEGAL_DISCLAIMER);

  const rf = scanContractRedFlags(
    'This agreement includes a 3 years non-compete clause, full intellectual property assignment, and the employer may retain your original passport. ' +
    'كما يحق لصاحب العمل حجز الجواز وتعديل الراتب بإرادة منفردة أو تخفيض الراتب وعدم المنافسة.'
  );
  assert.equal(rf.disclaimer, LEGAL_DISCLAIMER);
  assert.ok(rf.criticalCount >= 2);
  const ids = rf.flags.map(f => f.id);
  assert.ok(ids.includes('RF-PASSPORT-RETENTION'));
  assert.ok(ids.includes('RF-UNILATERAL-PAY-CUT'));
  assert.ok(ids.includes('RF-NON-COMPETE-BROAD'));
  assert.ok(ids.includes('RF-IP-OVERREACH'));
});

// ============================================================================
// 5. Draft-Only Email & Proactive Pitch
// ============================================================================

test('email-and-pitch are draft-only, quarantine CONFIRM items, and block unverified claims', () => {
  const dossier = sampleDossier();
  const email = draftApplicationEmail({
    dossier,
    job: { company: 'FictionalCloud Systems', title: 'Principal Platform Engineer', description: 'Kubernetes latency optimization' },
    channel: 'recruiter'
  });
  assert.equal(email.draftOnly, true);
  assert.equal(email.networkSent, false);
  assert.equal(email.blocked, false);
  assert.ok(email.claimsCited.includes('C-01'));
  assert.ok(email.body && !/\[C-\d+\]/.test(email.body), 'Internal [C-xx] markers must be stripped from outgoing customer-facing body');
  assert.ok(!email.body.includes('quantum blockchain'));
  assert.ok(!email.body.includes('C-99'));

  // Fail-closed block when unverified metric/claim appears
  const blocked = draftProactivePitch({
    dossier,
    company: 'AcmeCo',
    targetRole: 'VP Eng',
    overrideBody: 'I boosted revenue by 999% at SecretUnconfirmedCorp [CONFIRM].'
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.body, null);
  assert.equal(blocked.networkSent, false);
});

// ============================================================================
// 6. Full Interview Suite & Strict RFC 5545 .ics
// ============================================================================

test('interview-suite binds only verified stories, preserves corrupt debriefs, abstains when n<2, and emits safe RFC 5545 .ics', () => {
  const dossier = sampleDossier();
  const plan = buildPrepPlan({
    job: { company: 'Acme', title: 'Principal Engineer' },
    dossier,
    interviewDate: '2026-12-31T10:00:00Z',
    now: '2026-12-27T10:00:00Z'
  });
  assert.equal(plan.daysRemaining, 4);
  assert.equal(plan.verifiedStoriesBound.length, 1);
  assert.equal(plan.verifiedStoriesBound[0].claimId, 'C-01');
  assert.ok(!JSON.stringify(plan).includes('Quantum'));

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v050-int-'));
  try {
    const rec1 = recordDebrief(ws, { company: 'Acme', role: 'Staff', summary: 'Strong system design', unansweredQuestions: ['Multi-region failover?'] });
    assert.equal(rec1.ok, true);
    assert.equal(rec1.summary.prediction.abstained, true); // n === 1 < 2

    const rec2 = recordDebrief(ws, { company: 'Acme', role: 'Staff', summary: 'Good culture chat', unansweredQuestions: ['On-call cadence?'] });
    assert.equal(rec2.ok, true);
    assert.equal(rec2.summary.prediction.abstained, false); // n === 2

    // Corrupt-file preservation
    const wsCorrupt = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v050-corrupt-'));
    try {
      const df = path.join(wsCorrupt, '.crew', 'interview-debriefs.json');
      fs.mkdirSync(path.dirname(df), { recursive: true });
      fs.writeFileSync(df, '{NOT VALID JSON', 'utf8');
      const loaded = loadDebriefs(wsCorrupt);
      assert.equal(loaded.corrupt, true);
      const refused = recordDebrief(wsCorrupt, { company: 'X', summary: 'test' });
      assert.equal(refused.ok, false);
      assert.equal(refused.preserved, true);
      assert.equal(fs.readFileSync(df, 'utf8'), '{NOT VALID JSON');
    } finally {
      fs.rmSync(wsCorrupt, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  const erf = analyzeEmployerRedFlags({
    jdText: 'We need a 24/7 rockstar with unpaid test project and راتب مجزي.',
    postingSignals: { isLikelyRepost: true, repostCount: 3 }
  });
  assert.ok(erf.flags.some(f => f.id === 'ERF-UNPAID-SPEC'));
  assert.ok(erf.flags.some(f => f.id === 'ERF-BURNOUT'));
  assert.ok(erf.flags.some(f => f.id === 'ERF-REPEATED-REPOST'));

  // RFC 5545 .ics UTF-8 Arabic folding + CRLF injection stripping + URL allowlist
  const arLine = 'SUMMARY:' + 'مقابلة عمل هندسة برمجيات متقدمة مع فريق البنية التحتية السحابية'.repeat(3);
  const folded = foldIcsLine(arLine);
  const unfolded = folded.replace(/\r\n /g, '');
  assert.equal(unfolded, arLine);
  for (const part of folded.split('\r\n')) {
    assert.ok(Buffer.byteLength(part, 'utf8') <= 75, `Line exceeded 75 octets: ${Buffer.byteLength(part, 'utf8')}`);
    assert.ok(!part.includes('\uFFFD'), 'Multibyte UTF-8 character was corrupted during fold');
  }

  const ics = exportInterviewIcs({
    company: 'Acme\r\nBEGIN:VALARM\r\nACTION:DISPLAY',
    role: 'Principal Engineer',
    startIso: '2026-12-31T14:00:00Z',
    durationMinutes: 45,
    location: 'Remote; Zoom, Room 1\r\nATTACH:https://evil.example/a',
    notes: 'Discuss Kubernetes, latency; bring questions.\nRound 2.',
    url: 'javascript:alert(1)'
  });
  assert.ok(ics.includes('\r\n'));
  assert.ok(!ics.includes('\r\nBEGIN:VALARM'));
  assert.ok(!ics.includes('\r\nATTACH:'));
  assert.ok(!ics.includes('\r\nATTENDEE'));
  assert.ok(!ics.includes('javascript:alert'));
  assert.ok(ics.includes('DISCUSSION') === false);
  assert.ok(ics.includes('\\;'));
  assert.ok(ics.includes('\\,'));
  assert.throws(() => exportInterviewIcs({ company: 'X', role: 'Y', startIso: 'not-a-date' }));
});

// ============================================================================
// 7. Command Center Insights Endpoints, CSRF & Offline Export Privacy
// ============================================================================

test('Command Center exposes /api/analytics, /api/linkedin-import, /api/warm-connections with CSRF checks and zero contact leak in export', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v050-cc-'));
  const token = 'v050-secret-token-123456';
  const srv = new CommandCenterServer({ workspaceDir: ws, port: 0, token });
  await srv.start();
  const base = srv.getBaseUrl();
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    await srv.ledger.appendEvent({
      event: 'JOB_DISCOVERED',
      actor: 'agent:recon',
      payload: { id: 'j1', title: 'Platform Lead', company: 'FictionalCloud Systems', channel: 'lever' }
    });

    const analyticsRes = await httpRequest(`${base}/api/analytics`, {
      headers: { 'X-Session-Token': token }
    });
    assert.equal(analyticsRes.statusCode, 200);
    const analytics = JSON.parse(analyticsRes.body);
    assert.equal(analytics.minCohortN, 5);
    assert.equal(analytics.calibration.advisoryOnly, true);

    // Cross-origin CSRF blocked on POST
    const csrfBlocked = await httpRequest(`${base}/api/warm-connections`, {
      method: 'POST',
      headers: { 'X-Session-Token': token, 'Content-Type': 'application/json', Origin: 'http://evil.example:9999' },
      body: JSON.stringify({ csv: 'First Name,Last Name,URL,Email Address,Company,Position,Connected On\nA,B,,a@b.c,FictionalCloud Systems,Eng,01 Jan 2026' })
    });
    assert.equal(csrfBlocked.statusCode, 403);

    // Valid warm connections request runs in-memory only
    const secretEmail = 'private-connection-never-export@example.invalid';
    const wcRes = await httpRequest(`${base}/api/warm-connections`, {
      method: 'POST',
      headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        csv: `First Name,Last Name,URL,Email Address,Company,Position,Connected On\nAlex,Rivera,https://linkedin.com/in/ar,${secretEmail},FictionalCloud Systems,Engineer,01 Jan 2026`
      })
    });
    assert.equal(wcRes.statusCode, 200);
    const wcData = JSON.parse(wcRes.body);
    assert.equal(wcData.inMemoryOnly, true);
    assert.equal(wcData.matchedCompanies.length, 1);
    assert.ok(!wcRes.body.includes(secretEmail));

    // Offline export contains analytics summary and ZERO raw contact emails
    const exported = await exportDashboard({ workspace: ws });
    assert.ok(exported.html.includes('id="tab-insights"'));
    assert.ok(exported.dashboard && exported.dashboard.analytics);
    assert.ok(!exported.html.includes(secretEmail));
  } finally {
    await srv.stop();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. 10th Skill `career-advisor` & MCP Registration
// ============================================================================

test('10th skill career-advisor compiles cleanly and MCP exposes all Wave 2 tools', async () => {
  const skillPath = path.join(repoRoot, 'skills', 'career-advisor', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v050-comp-'));
  try {
    const compiler = new ClaudePluginCompiler({ outDir: path.join(tmpDir, 'bundle') });
    const built = await compiler.build();
    assert.equal(built.skillsCount, 10);
    assert.ok(fs.existsSync(path.join(tmpDir, 'bundle', 'skills', 'career-advisor', 'SKILL.md')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v050-mcp-'));
  try {
    const mcp = new McpServer({ workspace: ws });
    for (const toolName of ['crew_ats_check', 'crew_career_analytics', 'crew_offer_advisor', 'crew_draft_email', 'crew_interview_suite']) {
      assert.ok(mcp.tools.has(toolName), `Missing MCP tool ${toolName}`);
    }
    const init = await mcp.dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.version, require('../../package.json').version);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
