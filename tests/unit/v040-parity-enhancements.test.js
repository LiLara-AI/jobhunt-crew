'use strict';

/**
 * JobHunt Crew — v0.4.0 Parity Enhancements Verification Suite
 *
 * Covers all 9 clean-room enhancements:
 * 1. 9th skill: skills/resume-enhancer/SKILL.md & Claude plugin bundle compilation
 * 2. Reversible automation filter policy (off | flag | hide, age: 'off' default, unknown age never hidden)
 * 3. JSON Resume v1.0.0 CLI & MCP interchange (verified-only export, no draft/watermark, [CONFIRM] import tags, null dates)
 * 4. 5 public remote API adapters in ATS_REGISTRY (16 direct providers) + atomic discovered-portals.json persistence
 * 5. Hardened ApplyPackGenerator (10 PREFILL_RECIPES incl. oracle & linkedin_easy_apply, ClaimVerifier+VoiceHumanizer screening Q&A, Arabic/homoglyph/zero-width/requestSubmit blocker)
 * 6. Bilingual AR<->EN multiword semantic concepts (32+ entries, linear normalization, polarity/negation strictness preserved)
 * 7. Operating mode gating in scheduled tasks (7 sidecar keys/crons/grants preserved)
 * 8. Content-hashed export cache, immutable -v2 allocation, per-artifact SHA-256 & preferredCvTemplate
 * 9. Command Center Setup & Policy panel, reversible Hidden by My Rules Unhide flow & 512x512 .claude-plugin/icon.png
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');

const {
  DEFAULT_AUTOMATION_POLICY,
  evaluateAutomationPolicy,
  normalizeAutomationPolicy
} = require('../../lib/guardrails/engine');
const { JobScorer } = require('../../lib/discovery/job-scorer');
const {
  ATS_REGISTRY,
  ArbeitnowAdapter,
  RemotiveAdapter,
  RemoteOkAdapter,
  JobicyAdapter,
  HimalayasAdapter,
  fetchAtsBoard,
  AtsParser
} = require('../../lib/discovery/ats');
const { stripTagsLinear, coerceEpochOrIso } = require('../../lib/discovery/ats/public-feeds');
const { skillMatchesText } = require('../../lib/discovery/job-scorer');
const { reduceEvents } = require('../../lib/ledger/reducer');
const {
  portalDedupKey,
  loadDiscoveredPortals,
  saveDiscoveredPortals,
  mergeDiscoveredPortal
} = require('../../lib/discovery/portal-discovery');
const {
  exportVerifiedJsonResume,
  importJsonResumeWithConfirm,
  ensureContainedPath,
  runJsonResume
} = require('../../lib/cli/commands/json-resume');
const { dossierToJsonResume } = require('../../lib/honest-cv/json-resume');
const {
  ApplyPackGenerator,
  PREFILL_RECIPES,
  matchPrefillRecipe,
  isBlockedFieldOrLabel,
  normalizeGuardText
} = require('../../lib/honest-cv/apply-pack');
const {
  BILINGUAL_CONCEPTS,
  normalizeConceptText,
  extractConceptIds,
  matchesBilingualTerm,
  sharedBilingualConceptIds
} = require('../../lib/honest-cv/bilingual-concepts');
const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
const { generateSidecarConfigs } = require('../../lib/setup-antigravity-tasks');
const {
  RENDERER_VERSION,
  allocateImmutablePath,
  computeFileSha256,
  computeExportDigest,
  resolvePreferredCvTemplate,
  exportDocumentsWithCache
} = require('../../lib/honest-cv/doc-generator');
const { ClaudePluginCompiler } = require('../../lib/compiler/claude-plugin');
const { McpServer } = require('../../lib/mcp/server');
const { CommandCenterServer } = require('../../lib/command-center/server');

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
      res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ============================================================================
// 1. 9th Skill (resume-enhancer) & Plugin Icon PNG
// ============================================================================

test('v0.4.0 includes 9th skill resume-enhancer and valid 512x512 PNG icon', async () => {
  const skillPath = path.join(repoRoot, 'skills', 'resume-enhancer', 'SKILL.md');
  assert.ok(fs.existsSync(skillPath));
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.ok(skillText.includes('name: resume-enhancer'));
  assert.ok(skillText.includes('[CONFIRM]'));

  const iconPath = path.join(repoRoot, '.claude-plugin', 'icon.png');
  assert.ok(fs.existsSync(iconPath));
  const png = fs.readFileSync(iconPath);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  assert.ok(png.length < 2 * 1024 * 1024);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-compiler-'));
  try {
    const compiler = new ClaudePluginCompiler({ outDir: path.join(tmpDir, 'bundle') });
    const built = await compiler.build();
    assert.ok(built.skillsCount >= 9);
    const manifest = JSON.parse(fs.readFileSync(built.manifestPath, 'utf8'));
    assert.ok(/^0\.(?:4|5|6|7|8)\.0$/.test(manifest.version));
    assert.equal(manifest.icon, '.claude-plugin/icon.png');
    assert.ok(fs.existsSync(path.join(tmpDir, 'bundle', '.claude-plugin', 'icon.png')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Reversible Automation Filter Policy & Zero Age Penalty
// ============================================================================

test('automation policy defaults age to off and never hides unknown/invalid/future ages', () => {
  assert.equal(DEFAULT_AUTOMATION_POLICY.age, 'off');
  assert.equal(DEFAULT_AUTOMATION_POLICY.maxPostingAgeDays, null);

  // Default policy never hides old open posting
  const oldVacancy = { id: 'j1', title: 'Engineer', company: 'Acme', postedAgeDays: 420 };
  const defRes = evaluateAutomationPolicy(oldVacancy, {});
  assert.equal(defRes.hidden, false);
  assert.equal(defRes.flagged, false);

  // Even with age=hide, unknown/invalid/future dates never hide
  const strictAge = { age: 'hide', maxPostingAgeDays: 30 };
  const now = Date.parse('2026-06-01T00:00:00Z');
  for (const vac of [
    { id: 'u1', title: 'No date' },
    { id: 'u2', title: 'Bad date', postedAt: 'not-a-date' },
    { id: 'u3', title: 'NaN age', postedAgeDays: Number.NaN },
    { id: 'u4', title: 'Negative age', postedAgeDays: -5 },
    { id: 'u5', title: 'Future date', postedAt: '2026-08-01T00:00:00Z' }
  ]) {
    const r = evaluateAutomationPolicy(vac, strictAge, { nowMs: now });
    assert.equal(r.hidden, false, `Must never hide ${vac.id}`);
  }

  // Known old posting is NEVER hidden by age (v0.7.0 Zero Age Penalty invariant: legacy age=hide downgrades to informational flag)
  const flaggedRes = evaluateAutomationPolicy(oldVacancy, strictAge);
  assert.equal(flaggedRes.hidden, false);
  assert.equal(flaggedRes.flagged, true);
  assert.equal(flaggedRes.reversible, true);
  assert.ok(flaggedRes.reasons.length > 0);
  // Non-age user rule (e.g. excluded company) still supports reversible hide + unhide override
  const companyRule = { excludedCompanies: ['Acme'], excludedCompaniesAction: 'hide' };
  const hiddenRes = evaluateAutomationPolicy(oldVacancy, companyRule);
  assert.equal(hiddenRes.hidden, true);
  assert.equal(hiddenRes.reversible, true);
  const unhiddenRes = evaluateAutomationPolicy(oldVacancy, companyRule, { unhiddenIds: ['j1'] });
  assert.equal(unhiddenRes.hidden, false);
  assert.equal(unhiddenRes.overriddenByUser, true);

  // JobScorer attaches policy metadata without penalizing numeric score or hiding by age
  const s0 = JobScorer.scoreVacancy({ title: 'AI Lead', company: 'NEOM', location: 'NEOM', postedAgeDays: 0 }, { automationPolicy: strictAge });
  const s90 = JobScorer.scoreVacancy({ title: 'AI Lead', company: 'NEOM', location: 'NEOM', postedAgeDays: 90 }, { automationPolicy: strictAge });
  assert.equal(s0.score, s90.score);
  assert.equal(s90.policyStatus, 'flagged');
  assert.equal(normalizeAutomationPolicy({ age: 'INVALID' }).age, 'off');
});

// ============================================================================
// 3. JSON Resume v1.0.0 CLI & MCP Interchange
// ============================================================================

test('JSON Resume export excludes unconfirmed claims, rejects drafts, and import flags [CONFIRM]', async () => {
  const sampleDossier = {
    candidate: { name: 'Lina Test', currentTitle: 'Platform Lead', email: 'lina@example.org' },
    employers: [{ id: 'e1', name: 'CloudCo', title: 'Platform Lead', startYear: null, endYear: null, isCurrent: true }],
    claims: [
      { id: 'C-01', employerId: 'e1', text: 'Reduced deployment time by 45%', status: 'VERIFIED' },
      { id: 'C-02', employerId: 'e1', text: 'Saved 2M annually', status: 'CONFIRM' }
    ],
    degrees: [{ degree: 'BSc Computer Science', institution: 'Test University', year: null }],
    skills: { languages: ['JavaScript'] }
  };

  assert.throws(() => exportVerifiedJsonResume(sampleDossier, { draft: true }), /GUARDRAIL_VIOLATION/);
  assert.throws(() => exportVerifiedJsonResume(sampleDossier, { watermark: true }), /GUARDRAIL_VIOLATION/);

  const exp = exportVerifiedJsonResume(sampleDossier);
  assert.equal(exp.verifiedClaimsExported, 1);
  assert.equal(exp.excludedUnconfirmedClaims, 1);
  assert.equal(exp.resume.work[0].highlights.length, 1);
  assert.equal('startDate' in exp.resume.work[0], false);
  assert.equal('startDate' in exp.resume.education[0], false);

  const imported = importJsonResumeWithConfirm({
    basics: { name: 'Omar Example', label: 'Backend Engineer' },
    work: [{ name: 'BetaCorp', position: 'Engineer', highlights: ['Built ingestion pipeline'] }]
  });
  assert.equal(imported.importedClaimsCount, 1);
  assert.equal(imported.allFlaggedConfirm, true);
  assert.equal(imported.dossierData.claims[0].status, 'CONFIRM');
  assert.equal(imported.dossierData.employers[0].startYear, null);

  // CLI smoke + MCP crew_json_resume tool
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-jr-'));
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(sampleDossier), 'utf8');
    const outResume = path.join(ws, 'out-resume.json');
    const rc = await runJsonResume('export', ['--workspace', ws, '--out', 'out-resume.json']);
    assert.equal(rc, 0);
    assert.ok(fs.existsSync(outResume));

    const mcp = new McpServer({ workspace: ws });
    assert.ok(mcp.tools.has('crew_json_resume'));
    const mcpExp = mcp.tools.get('crew_json_resume').handler({ action: 'export' });
    assert.equal(mcpExp.excludedUnconfirmedClaims, 1);
    assert.throws(() => mcp.tools.get('crew_json_resume').handler({ action: 'export', draft: true }), /GUARDRAIL_VIOLATION/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. 16 Direct ATS/Feed Providers & Atomic discovered-portals.json
// ============================================================================

test('all 5 public remote API adapters register in ATS_REGISTRY (16 direct providers) and persist portals atomically', () => {
  const uniqueAdapters = new Set(Object.values(ATS_REGISTRY));
  assert.ok(uniqueAdapters.size >= 20, `Expected >= 20 unique direct providers in ATS_REGISTRY, got ${uniqueAdapters.size}`);

  for (const [key, cls] of [
    ['arbeitnow', ArbeitnowAdapter],
    ['remotive', RemotiveAdapter],
    ['remoteok', RemoteOkAdapter],
    ['jobicy', JobicyAdapter],
    ['himalayas', HimalayasAdapter]
  ]) {
    assert.equal(ATS_REGISTRY[key], cls);
  }

  assert.equal(AtsParser.parseArbeitnow({ data: [{ slug: 'a1', title: 'SWE', company_name: 'Co', remote: true, url: 'https://example.org/a1', created_at: 1700000000 }] })[0].source, 'arbeitnow');
  assert.equal(AtsParser.parseRemotive({ jobs: [{ id: 10, title: 'PM', company_name: 'Co', url: 'https://example.org/r1' }] })[0].source, 'remotive');
  assert.equal(AtsParser.parseRemoteOk([{ legal: 'meta' }, { id: 20, position: 'SRE', company: 'Co', url: 'https://example.org/rk1', salary_min: 100000, salary_max: 140000 }])[0].source, 'remoteok');
  assert.equal(AtsParser.parseJobicy({ jobs: [{ id: 30, jobTitle: 'Data Eng', companyName: 'Co', url: 'https://example.org/j1', annualSalaryMin: 90000, salaryCurrency: 'USD' }] })[0].source, 'jobicy');
  assert.equal(AtsParser.parseHimalayas({ jobs: [{ guid: 'h1', title: 'Design Lead', companyName: 'Co', applicationLink: 'https://example.org/h1' }] })[0].source, 'himalayas');

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-portals-'));
  try {
    assert.deepEqual(loadDiscoveredPortals(ws), []);
    const p1 = { url: 'https://boards.greenhouse.io/acme/', ats: { provider: 'greenhouse', slug: 'acme' }, jobs: [{ title: 'X' }] };
    const p1Dup = { url: 'https://boards.greenhouse.io/acme', ats: { provider: 'greenhouse', slug: 'ACME' }, jobs: [{ title: 'X' }, { title: 'Y' }] };
    assert.equal(portalDedupKey(p1), portalDedupKey(p1Dup));
    mergeDiscoveredPortal(ws, p1);
    const saved = saveDiscoveredPortals(ws, [p1, p1Dup]);
    assert.equal(saved.count, 1);
    const loaded = loadDiscoveredPortals(ws);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].jobsCount, 2);

    // Corrupt JSON is preserved loudly instead of silently returning []
    const portalsFile = path.join(ws, '.crew', 'discovered-portals.json');
    fs.writeFileSync(portalsFile, '{broken json', 'utf8');
    assert.throws(() => loadDiscoveredPortals(ws), /CORRUPT_PORTALS_FILE/);
    assert.equal(fs.readFileSync(portalsFile, 'utf8'), '{broken json');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Hardened ApplyPackGenerator (10 Recipes, Q&A Audit, Homoglyph/Arabic Guard)
// ============================================================================

test('ApplyPackGenerator has 10 recipes, runs ClaimVerifier+VoiceHumanizer on Q&A, and blocks Arabic/homoglyph submits', () => {
  assert.equal(Object.keys(PREFILL_RECIPES).length, 10);
  assert.equal(matchPrefillRecipe('https://fa-xyz.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/1').recipe.id, 'oracle');
  assert.equal(matchPrefillRecipe('https://www.linkedin.com/jobs/view/12345').recipe.id, 'linkedin_easy_apply');

  // Homoglyph, zero-width, Arabic, requestSubmit, and hidden: 'true' guards
  assert.ok(normalizeGuardText('s\u200bubmit').toLowerCase().includes('submit'));
  for (const dangerous of [
    'button.Ѕubmit',
    'button[aria-label="s\u200bubmit application"]',
    'form.requestSubmit()',
    'el.submit()',
    'button[aria-label="إرسال الطلب"]',
    'button[aria-label="ارسال"]',
    'button[aria-label="تقديم"]',
    'input[name="نفاذ"]',
    'input[name="رمز التحقق"]',
    'input[name="كلمة المرور"]',
    { selector: 'input#safe', type: 'text', hidden: 'true' },
    { selector: 'input#safe', type: 'hidden' }
  ]) {
    assert.equal(isBlockedFieldOrLabel(dangerous), true, `Expected blocked: ${JSON.stringify(dangerous)}`);
  }

  // Screening Q&A emits [CONFIRM] flags for missing fields and attaches verification + voiceAudit
  const qa = ApplyPackGenerator.generateScreeningAnswers(
    { candidate: { name: 'Sara', currentTitle: 'Product Manager', summary: 'Led digital products leveraging cutting-edge solutions.' }, claims: [] },
    { title: 'PM', company: 'TechCo' }
  );
  assert.ok(Array.isArray(qa.confirmRequired));
  assert.ok(qa.confirmRequired.some(c => c.field === 'workAuthorization' && c.tag === '[CONFIRM]'));
  assert.ok(qa.confirmRequired.some(c => c.field === 'noticePeriod' && c.tag === '[CONFIRM]'));
  assert.ok(qa.confirmRequired.some(c => c.field === 'salaryExpectations' && c.tag === '[CONFIRM]'));
  assert.ok(qa.confirmRequired.some(c => c.field === 'relocation' && c.tag === '[CONFIRM]'));
  assert.ok(qa.verification && typeof qa.verification.passed === 'boolean');
  assert.ok(qa.voiceAudit && typeof qa.voiceAudit.issueCount === 'number');
});

// ============================================================================
// 6. Bilingual AR<->EN Semantic Concepts
// ============================================================================

test('bilingual concepts support 32+ AR<->EN entries without loosening verifier polarity/negation', () => {
  assert.ok(BILINGUAL_CONCEPTS.length >= 32, `Expected >= 32 concepts, got ${BILINGUAL_CONCEPTS.length}`);
  assert.equal(normalizeConceptText('الذّكــاء الإصطناعيّ'), 'الذكاء الاصطناعي');
  assert.equal(matchesBilingualTerm('We need الذكاء الاصطناعي experience', 'Artificial Intelligence'), true);
  assert.equal(matchesBilingualTerm('Senior Cybersecurity Architect', 'الأمن السيبراني'), true);
  assert.equal(matchesBilingualTerm('إدارة المشاريع الرقمية', 'Project Management'), true);
  // Short acronym boundary safety ("ai" must not match inside "email")
  assert.equal(extractConceptIds('Send email daily').has('ai'), false);
  assert.ok(sharedBilingualConceptIds('Cloud Computing & Data Analytics', 'الحوسبة السحابية وتحليل البيانات').includes('cloud_computing'));

  // Polarity/negation strictness remains intact
  const dossier = {
    candidate: { name: 'Tariq' },
    employers: [{ id: 'e1', name: 'Corp', title: 'Engineer', startYear: 2020, isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', text: 'Increased system latency by 20% in testing.', status: 'VERIFIED' }]
  };
  const flipped = ClaimVerifier.verifyDraft(dossier, 'Decreased system latency by 20% in testing. [C-01]');
  assert.equal(flipped.passed, false);
});

// ============================================================================
// 7. Operating Mode Gating in Scheduled Tasks
// ============================================================================

test('generateSidecarConfigs gates prompts by operatingMode while preserving all 7 keys and grants', () => {
  const defaultCfg = generateSidecarConfigs({ hour: 8, timezone: 'Asia/Riyadh' });
  const pickCfg = generateSidecarConfigs({ hour: 8, timezone: 'Asia/Riyadh', operatingMode: 'discover-then-pick' });
  const autoCfg = generateSidecarConfigs({ hour: 8, timezone: 'Asia/Riyadh', operatingMode: 'autopilot-to-gate' });

  assert.equal(Object.keys(defaultCfg).length, 7);
  assert.deepEqual(Object.keys(pickCfg), Object.keys(defaultCfg));
  assert.deepEqual(Object.keys(autoCfg), Object.keys(defaultCfg));
  assert.equal(pickCfg['jobhunt-crew-dispatcher'].cron, defaultCfg['jobhunt-crew-dispatcher'].cron);
  assert.ok(pickCfg['jobhunt-crew-scribe'].command[3].includes('[mode:discover-then-pick]'));
  assert.ok(pickCfg['jobhunt-crew-scribe'].command[3].includes('Wait for explicit candidate selection'));
  assert.ok(autoCfg['jobhunt-crew-navigator'].command[3].includes('[mode:autopilot-to-gate]'));
  assert.ok(autoCfg['jobhunt-crew-navigator'].command[3].includes('STOP strictly before final Submit'));
  assert.throws(() => generateSidecarConfigs({ operatingMode: 'yolo-auto-submit' }), /GUARDRAIL_VIOLATION/);
});

// ============================================================================
// 8. Content-Hashed Export Cache, Immutable -v2 & preferredCvTemplate
// ============================================================================

test('exportDocumentsWithCache uses jhc-renderer-v6, immutable -v2 paths, SHA-256 hashes, and preferredCvTemplate', () => {
  assert.match(RENDERER_VERSION, /^jhc-renderer-v[456]$/);
  const dossier = {
    preferredCvTemplate: 'harvard-classic',
    candidate: { name: 'Maya Chen', currentTitle: 'Director of Engineering', email: 'maya@example.org' },
    employers: [{ id: 'e1', name: 'VertexCo', title: 'Director', startYear: 2021, isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', text: 'Scaled platform to 50M requests/day', status: 'VERIFIED' }]
  };

  assert.equal(resolvePreferredCvTemplate(dossier, 'auto').id, 'harvard-classic');
  assert.equal(resolvePreferredCvTemplate(dossier, 'minimal-clean').id, 'minimal-clean');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-cache-'));
  try {
    const first = exportDocumentsWithCache({ dossier, outDir: tmpDir, baseName: 'CV', formats: ['html', 'txt'] });
    assert.equal(first.cacheHit, false);
    assert.equal(first.template, 'harvard-classic');
    assert.equal(first.artifacts.html.sha256, computeFileSha256(first.artifacts.html.path));

    const second = exportDocumentsWithCache({ dossier, outDir: tmpDir, baseName: 'CV', formats: ['html', 'txt'] });
    assert.equal(second.cacheHit, true);
    assert.equal(second.artifacts.html.path, first.artifacts.html.path);
    assert.equal(second.digest, first.digest);

    // Changing content writes immutable -v2 file without overwriting original
    const modified = { ...dossier, candidate: { ...dossier.candidate, currentTitle: 'VP Engineering' } };
    const third = exportDocumentsWithCache({ dossier: modified, outDir: tmpDir, baseName: 'CV', formats: ['html', 'txt'] });
    assert.equal(third.cacheHit, false);
    assert.ok(third.artifacts.html.fileName.endsWith('-v2.html'));
    assert.ok(fs.existsSync(first.artifacts.html.path));
    assert.ok(fs.existsSync(third.artifacts.html.path));
    assert.notEqual(computeExportDigest({ dossier }), computeExportDigest({ dossier: modified }));

    // allocateImmutablePath increments exact -vN suffix
    const nextPath = allocateImmutablePath(third.artifacts.html.path);
    assert.ok(nextPath.endsWith('-v3.html'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. Command Center Setup & Policy + Reversible Unhide Flow
// ============================================================================

test('Command Center v0.4.0 persists Setup & Policy settings and supports reversible Unhide flow', async () => {
  const html = fs.readFileSync(path.join(repoRoot, 'lib', 'command-center', 'public', 'index.html'), 'utf8');
  assert.match(html, /v0\.(?:4|5|6|7|8)\.0<\/span>/);
  assert.ok(html.includes('id="tab-setup-policy"'));
  assert.ok(html.includes('id="hidden-by-rules-section"'));
  assert.ok(html.includes('id="setup-policy-container"'));

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-cc-'));
  const token = 'v040-cc-token-abcdef';
  const srv = new CommandCenterServer({ workspaceDir: ws, port: 0, token });
  await srv.start();
  const base = srv.getBaseUrl();
  const headers = { 'X-Session-Token': token, 'Content-Type': 'application/json' };
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    await srv.ledger.appendEvent({
      event: 'JOB_DISCOVERED',
      actor: 'agent:recon',
      payload: { id: 'old-role-1', title: 'Staff Engineer', company: 'SlowHire', postedAgeDays: 120, status: 'shortlisted' }
    });
    const snap = {
      version: 1,
      lastEventId: 1,
      updatedAt: new Date().toISOString(),
      jobs: {
        'old-role-1': { id: 'old-role-1', title: 'Staff Engineer', company: 'SlowHire', postedAgeDays: 120, status: 'shortlisted', score: 4.1 }
      },
      applications: {},
      decisions: []
    };
    fs.writeFileSync(path.join(ws, '.crew', 'snapshot.json'), JSON.stringify(snap), 'utf8');

    // Enable reversible non-age exclusion rule (v0.7.0 Zero Age Penalty retires age=hide; company hide stays reversible)
    const upd = await httpRequest(`${base}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        preferredCvTemplate: 'board-brief',
        targetCountries: ['SA', 'AE'],
        workModes: ['remote', 'hybrid'],
        automationPolicy: { excludedCompanies: ['SlowHire'], excludedCompaniesAction: 'hide' }
      })
    });
    assert.equal(upd.statusCode, 200);
    const updJson = JSON.parse(upd.body);
    assert.equal(updJson.preferredCvTemplate, 'board-brief');
    assert.deepEqual(updJson.targetCountries, ['SA', 'AE']);

    // Decisions should list old-role-1 under hiddenByRules
    const dec1 = JSON.parse((await httpRequest(`${base}/api/decisions`, { headers })).body);
    assert.equal(dec1.decisions.hiddenByRules.length, 1);
    assert.equal(dec1.decisions.hiddenByRules[0].jobId, 'old-role-1');

    // Unhide old-role-1 reversibly
    const unh = await httpRequest(`${base}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ unhideJobId: 'old-role-1' })
    });
    assert.equal(unh.statusCode, 200);

    const dec2 = JSON.parse((await httpRequest(`${base}/api/decisions`, { headers })).body);
    assert.equal(dec2.decisions.hiddenByRules.length, 0);
    assert.equal(dec2.decisions.shortlistedRoles.length, 1);
  } finally {
    await srv.stop();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. Seal Audit Regression Suite (All P0 & P1 Repros)
// ============================================================================

test('P0 regression: SSRF fetchAtsBoard allowlist, error envelopes, URL hygiene, bare < HTML, stable IDs & Remotive query', async () => {
  // Per-call target cannot smuggle endpoint/allowLocal/baseUrl into fetchAtsBoard
  let hitCount = 0;
  const localSrv = http.createServer((req, res) => {
    hitCount++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes('error=1')) {
      res.end(JSON.stringify({ error: 'rate limited' }));
    } else {
      res.end(JSON.stringify({ jobs: [{ id: 1, title: 'QueryMatch', company_name: 'Co', url: 'https://example.org/q1', description: 'Budget < 10M &amp; needs Python' }] }));
    }
  });
  await new Promise(resolve => localSrv.listen(0, '127.0.0.1', resolve));
  const port = localSrv.address().port;
  try {
    // Even if live Arbeitnow/Remotive respond 200 or fail offline, target.endpoint/allowLocal
    // MUST be ignored so our local 127.0.0.1 trap server is NEVER contacted!
    await fetchAtsBoard('arbeitnow', { endpoint: `http://127.0.0.1:${port}/trap`, allowLocal: true }, { maxRetries: 0, timeoutMs: 3000 }).catch(() => {});
    assert.equal(hitCount, 0, 'SSRF trap server on 127.0.0.1 must NEVER be hit via target.endpoint / target.allowLocal');

    // Per-call options.endpoint / options.allowLocal on public adapter must be ignored
    const pub = new RemotiveAdapter({ timeoutMs: 3000 });
    await pub.fetchBoard('node', { endpoint: `http://127.0.0.1:${port}/trap`, allowLocal: true, timeoutMs: 3000 }).catch(() => {});
    assert.equal(hitCount, 0, 'Per-call fetchBoard options.allowLocal must NOT hit 127.0.0.1');

    // Constructor-only allowLocal works for local unit tests AND honors options.query via URL.searchParams
    let seenUrl = '';
    const spySrv = http.createServer((req, res) => {
      seenUrl = req.url;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobs: [{ id: 9, title: 'Dev', company_name: 'Co', url: 'https://example.org/9', description: 'Budget < 10M and needs Python &amp; Go' }] }));
    });
    await new Promise(resolve => spySrv.listen(0, '127.0.0.1', resolve));
    const spyPort = spySrv.address().port;
    try {
      const localRemotive = new RemotiveAdapter({ baseUrl: `http://127.0.0.1:${spyPort}/api`, allowLocal: true });
      const rows = await localRemotive.fetchBoard('remotive', { query: 'node & python' });
      assert.equal(seenUrl, '/api?search=node+%26+python');
      assert.equal(rows[0].description, 'Budget < 10M and needs Python & Go');

      // HTTP 200 error envelope throws instead of silently returning []
      const errAdapter = new RemotiveAdapter({ baseUrl: `http://127.0.0.1:${port}/?error=1`, allowLocal: true });
      await assert.rejects(() => errAdapter.fetchBoard(''), /error envelope/i);
    } finally {
      await new Promise(resolve => spySrv.close(resolve));
    }

    // Unsafe URL schemes rejected; empty rows dropped; stable hash fallback IDs
    const parsed = ArbeitnowAdapter.parseJobs({
      data: [
        { title: 'Bad JS', company_name: 'Co', url: 'javascript:alert(1)' },
        { title: 'Bad File', company_name: 'Co', url: 'file:///etc/passwd' },
        { title: '', company_name: 'Empty', url: '' },
        { title: 'Stable Role', company_name: 'Acme', url: 'https://example.org/stable' }
      ]
    });
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].url, '');
    assert.equal(parsed[1].url, '');
    assert.match(parsed[2].id, /^arbeitnow-[a-f0-9]{12}$/);
    const parsedAgain = ArbeitnowAdapter.parseJobs({ data: [{ title: 'Stable Role', company_name: 'Acme', url: 'https://example.org/stable' }] });
    assert.equal(parsed[0] !== undefined && parsed[2].id, parsedAgain[0].id);

    // Stringified numeric epoch in RemoteOkAdapter + bare < HTML stripping
    assert.ok(coerceEpochOrIso('1700000000').startsWith('2023-11-14'));
    assert.equal(stripTagsLinear('<b>Budget</b> < 10M &amp; needs &lt;Python&gt;&nbsp;now'), 'Budget < 10M & needs <Python> now');
    const rk = RemoteOkAdapter.parseJobs([{ id: 'rk1', position: 'SRE', company: 'Co', url: 'https://example.org/rk1', epoch: '1700000000' }]);
    assert.ok(rk[0].postedAt && rk[0].postedAt.startsWith('2023-11-14'));
  } finally {
    await new Promise(resolve => localSrv.close(resolve));
  }
});

test('P0 regression: ClaimVerifier catches negation drop & authorship inflation without false blocking honest drafts', () => {
  const negDossier = {
    candidate: { name: 'Nadia' },
    employers: [{ id: 'e1', name: 'FinCo', title: 'Analyst', startYear: 2021, isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', text: 'Did not lead the billing migration.', status: 'VERIFIED' }]
  };
  const negRes = ClaimVerifier.verifyDraft(negDossier, 'Led the billing migration with strategy and innovation. [C-01]');
  assert.equal(negRes.passed, false);
  assert.ok(negRes.violations.some(v => v.code === 'NEGATION_FLIP'));

  const authDossier = {
    candidate: { name: 'Sami' },
    employers: [{ id: 'e1', name: 'AppCo', title: 'Engineer', startYear: 2020, isCurrent: true }],
    claims: [
      { id: 'C-01', employerId: 'e1', text: 'Helped deliver backend platform services.', status: 'VERIFIED' },
      { id: 'C-02', employerId: 'e1', text: 'Led frontend dashboard modernization.', status: 'VERIFIED' }
    ]
  };
  const authRes = ClaimVerifier.verifyDraft(authDossier, 'Led backend platform services. [C-01]');
  assert.equal(authRes.passed, false);
  assert.ok(authRes.violations.some(v => v.code === 'AUTHORSHIP_INFLATION'));

  const honestDossier = {
    candidate: { name: 'Huda' },
    employers: [{ id: 'e1', name: 'SysCo', title: 'Staff Engineer', startYear: 2020, isCurrent: true }],
    claims: [
      { id: 'C-01', employerId: 'e1', text: 'Reduced backend latency by 30%.', status: 'VERIFIED' },
      { id: 'C-02', employerId: 'e1', text: 'Increased frontend throughput by 20%.', status: 'VERIFIED' }
    ]
  };
  const honestRes = ClaimVerifier.verifyDraft(honestDossier, 'Reduced backend latency by 30% and increased frontend throughput by 20% [C-01] [C-02].');
  assert.equal(honestRes.passed, true, `Honest draft should pass, got: ${JSON.stringify(honestRes.violations)}`);
});

test('P0 regression: bilingual concepts avoid false positives, handle Arabic proclitics/punctuation, and keep excludedIndustries literal', () => {
  assert.equal(skillMatchesText('Please send your résumé', 'R'), false);
  assert.equal(skillMatchesText("j'ai une question", 'AI'), false);
  assert.equal(skillMatchesText('bi-weekly standup', 'BI'), false);
  assert.equal(skillMatchesText('Mix 5 ml of reagent', 'ML'), false);
  assert.equal(skillMatchesText('Strong net revenue growth', '.NET'), false);
  assert.equal(skillMatchesText('Backend Engineer', 'Frontend'), false);
  assert.equal(matchesBilingualTerm('Backend Engineer', 'Frontend'), false);
  assert.equal(matchesBilingualTerm('Deep Learning Researcher', 'Machine Learning'), false);
  assert.equal(matchesBilingualTerm('Logistics Coordinator', 'Supply Chain'), false);

  assert.equal(skillMatchesText('الذكاء الاصطناعي، والتحليل', 'AI'), true);
  assert.equal(skillMatchesText('خبرة بالذكاء الاصطناعي والأمن السيبراني', 'Artificial Intelligence'), true);
  assert.equal(skillMatchesText('خبرة بالذكاء الاصطناعي والأمن السيبراني', 'Cybersecurity'), true);

  const backendScore = JobScorer.scoreVacancy(
    { title: 'Backend Engineer', company: 'CoreTech', location: 'Riyadh' },
    { excludedIndustries: ['frontend'] }
  );
  assert.notEqual(backendScore.knockout, 'EXCLUDED_INDUSTRY');

  const cafScore = JobScorer.scoreVacancy(
    { title: 'Architect', company: 'CAF Systems', location: 'Riyadh' },
    { excludedIndustries: ['Café'] }
  );
  assert.notEqual(cafScore.knockout, 'EXCLUDED_INDUSTRY');
});

test('P0 regression: JSON Resume containment, strict verified-only export, quarantine on import, and date precision', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-jr-sec-'));
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    assert.throws(() => ensureContainedPath(ws, '.crew/ledger.jsonl', { forWrite: true }), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => ensureContainedPath(ws, 'out.txt', { forWrite: true }), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => ensureContainedPath(ws, '../../outside.json'), /PATH_TRAVERSAL_BLOCKED/);

    const mcp = new McpServer({ workspace: ws });
    assert.throws(() => mcp.tools.get('crew_json_resume').handler({ action: 'export', watermark: true }), /GUARDRAIL_VIOLATION/);
    assert.throws(() => mcp.tools.get('crew_json_resume').handler({ action: 'export', draft: 'true' }), /GUARDRAIL_VIOLATION/);
    assert.throws(() => mcp.tools.get('crew_json_resume').handler({ action: 'export', dossier_path: '../../outside.json' }), /PATH_TRAVERSAL_BLOCKED/);

    // Import -> immediate export must leak zero unconfirmed summary/degrees/certs/skills/claims
    const imported = importJsonResumeWithConfirm({
      basics: { name: 'Eve', summary: 'Claimed VP [CONFIRM]' },
      work: [{ name: 'FakeCorp', position: 'CTO', startDate: '2021-04-15', highlights: ['Built rockets'] }],
      education: [{ institution: 'MIT', studyType: 'PhD', endDate: '2018' }],
      certificates: [{ name: 'PMP', issuer: 'PMI', date: '2022-07' }],
      skills: [{ name: 'Cloud', keywords: ['AWS', 'GCP'] }]
    });
    assert.equal(imported.dossierData.employers[0].isCurrent, false);
    assert.equal(imported.dossierData.employers[0].endDateUnknown, true);
    const reExport = exportVerifiedJsonResume(imported.dossierData);
    assert.equal(reExport.resume.basics.summary, '');
    assert.equal(reExport.resume.work.length, 0);
    assert.equal(reExport.resume.education.length, 0);
    assert.equal(reExport.resume.certificates.length, 0);
    assert.equal(reExport.resume.skills.length, 0);

    // Strict status === 'VERIFIED' + full date precision preserved + no fabricated education startDate
    const clean = {
      candidate: { name: 'Ali', summary: 'Pending [CONFIRM] bio' },
      employers: [{ id: 'e1', name: 'RealCo', title: 'Eng', startDate: '2021-04-15', startYear: 2021, isCurrent: true, status: 'VERIFIED' }],
      claims: [
        { id: 'C-01', employerId: 'e1', text: 'Shipped API', status: 'VERIFIED' },
        { id: 'C-02', employerId: 'e1', text: 'Blank status', status: '' },
        { id: 'C-03', employerId: 'e1', text: 'False status', status: false }
      ],
      degrees: [{ degree: 'BSc', institution: 'KSU', year: 2019, status: 'VERIFIED' }]
    };
    const exp = exportVerifiedJsonResume(clean);
    assert.equal(exp.verifiedClaimsExported, 1);
    assert.equal(exp.resume.basics.summary, '');
    assert.equal(exp.resume.work[0].startDate, '2021-04-15');
    assert.equal('startDate' in exp.resume.education[0], false);
    assert.equal(exp.resume.education[0].endDate, '2019');

    // Invalid calendar dates rejected
    const badDateExport = dossierToJsonResume({
      candidate: { name: 'X' },
      employers: [{ id: 'e1', name: 'A', title: 'B', startDate: '2024-02-31' }],
      claims: []
    });
    assert.equal('startDate' in badDateExport.work[0], false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('P0 regression: apply-pack screening template passes clean dossier, withholds failed motivation, and hardens guards', () => {
  const cleanDossier = {
    candidate: { name: 'Rami', currentTitle: 'Backend Engineer', summary: 'Builds reliable services.' },
    employers: [{ id: 'e1', name: 'CloudInc', title: 'Backend Engineer', startYear: 2021, isCurrent: true }],
    claims: [{ id: 'C-01', employerId: 'e1', text: 'Reduced deployment duration by 40%', status: 'VERIFIED' }]
  };
  const cleanQa = ApplyPackGenerator.generateScreeningAnswers(cleanDossier, { title: 'Senior Engineer', company: 'Beta' });
  assert.equal(cleanQa.verification.passed, true, `Clean dossier failed: ${JSON.stringify(cleanQa.verification.violations)}`);
  assert.ok(cleanQa.customMotivation.includes('[C-01]'));
  assert.ok(!/\bOne result\b/.test(cleanQa.customMotivation));

  const badDossier = {
    candidate: { name: 'Rami', currentTitle: 'Engineer', summary: 'Saved $99M across 500 engineers.' },
    employers: [],
    claims: []
  };
  const badQa = ApplyPackGenerator.generateScreeningAnswers(badDossier, { title: 'Engineer', company: 'Beta' });
  assert.equal(badQa.verification.passed, false);
  assert.equal(badQa.motivationWithheld, true);
  assert.ok(badQa.customMotivation.includes('WITHHELD'));
  const md = ApplyPackGenerator.compileApplyPackMarkdown({
    company: 'Beta', roleTitle: 'Engineer', blockers: [], screeningAnswers: badQa,
    verification: { passed: true, violations: [] }, reviewVerdict: { verdict: 'APPROVE', overallScore: 4.5 }
  });
  assert.ok(md.includes('`blocked`'));
  assert.ok(md.includes('FAILED'));
  assert.ok(md.includes('[CONFIRM]'));

  // Expanded homoglyph/zero-width/CSS/Arabic/PII guard checks
  for (const blocked of [
    's\u061Cubmit',
    's\u034Fubmit',
    's\u03C5bmit',
    'subm\u0131t',
    '\\73 ubmit',
    'أرسل',
    'قدّم',
    'حفظ',
    'كلمة السر',
    'OTP_code',
    'رقم الهوية',
    'national_id',
    'date_of_birth',
    { selector: 'input#x', type: 'text', hidden: ' true ' }
  ]) {
    assert.equal(isBlockedFieldOrLabel(blocked), true, `Expected blocked: ${JSON.stringify(blocked)}`);
  }
  assert.equal(isBlockedFieldOrLabel('input[name="search_terms"]'), false);
  assert.equal(matchPrefillRecipe('https://www.linkedin.com/settings/').status, 'unsupported_path');
  assert.equal(matchPrefillRecipe('https://www.linkedin.com/jobs/view/999').status, 'matched');
});

test('P1 regression: reducer preserves policy fields, guardrails validate strict dates/salary/modes/countries, and export cache isolates baseName/raw templates', () => {
  const state = reduceEvents([{
    type: 'JOB_DISCOVERED',
    timestamp: '2026-06-01T00:00:00Z',
    payload: {
      id: 'j10', title: 'Staff Eng', company: 'Co', url: 'https://example.org/j10',
      compensation: { min: 150000, currency: 'USD' }, remoteStatus: 'On-site', countryCode: 'Saudi Arabia', postedAt: '2026-04-01'
    }
  }]);
  assert.deepEqual(state.jobs.j10.compensation, { min: 150000, currency: 'USD' });
  assert.equal(state.jobs.j10.remoteStatus, 'On-site');
  assert.equal(state.jobs.j10.countryCode, 'Saudi Arabia');
  assert.equal(state.jobs.j10.postedAt, '2026-04-01');

  // Empty/null salary objects treated as missing
  assert.equal(evaluateAutomationPolicy({ id: 's1', compensation: {} }, { requireSalary: 'hide' }).hidden, true);
  assert.equal(evaluateAutomationPolicy({ id: 's2', compensation: { min: null, max: null } }, { requireSalary: 'hide' }).hidden, true);
  assert.equal(evaluateAutomationPolicy({ id: 's3', salary: '180k USD' }, { requireSalary: 'hide' }).hidden, false);

  // Invalid postedAt never hides
  for (const badDate of [true, '0', '2024-02-31', 12]) {
    assert.equal(evaluateAutomationPolicy({ id: 'd1', postedAt: badDate }, { age: 'hide', maxPostingAgeDays: 5 }).hidden, false);
  }
  // Work mode & country normalization
  assert.equal(evaluateAutomationPolicy({ id: 'w1', remoteStatus: 'On-site' }, { workModes: ['onsite'], workModesAction: 'hide' }).hidden, false);
  assert.equal(evaluateAutomationPolicy({ id: 'c1', country: 'Saudi Arabia', location: 'Riyadh' }, { countries: ['SA'], countriesAction: 'hide' }).hidden, false);

  // Export cache: different baseName does not collide; unsafe baseName rejected; raw inline template works
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-cache-sec-'));
  try {
    const d = { candidate: { name: 'Lama' }, employers: [], claims: [] };
    assert.throws(() => exportDocumentsWithCache({ dossier: d, outDir: ws, baseName: '../escape', formats: ['html'] }), /INVALID_BASENAME/);
    const a = exportDocumentsWithCache({ dossier: d, outDir: ws, baseName: 'CV_A', formats: ['html'] });
    const b = exportDocumentsWithCache({ dossier: d, outDir: ws, baseName: 'CV_B', formats: ['html'] });
    assert.notEqual(a.digest, b.digest);
    assert.equal(b.cacheHit, false);

    const raw1 = exportDocumentsWithCache({ dossier: d, outDir: ws, baseName: 'Inline', template: '<html><body>{{cv.name}} v1</body></html>', formats: ['html'] });
    const raw2 = exportDocumentsWithCache({ dossier: d, outDir: ws, baseName: 'Inline', template: '<html><body>{{cv.name}} v2</body></html>', formats: ['html'] });
    assert.notEqual(raw1.digest, raw2.digest);
    assert.ok(fs.readFileSync(raw1.artifacts.html.path, 'utf8').includes('v1'));
    assert.ok(fs.readFileSync(raw2.artifacts.html.path, 'utf8').includes('v2'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('P1 regression: Command Center blocks cross-port CSRF, preserves corrupt settings, and excludes terminal jobs from hiddenByRules', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-cc-sec-'));
  const token = 'csrf-test-token-123456';
  const srv = new CommandCenterServer({ workspaceDir: ws, port: 0, token });
  await srv.start();
  const base = srv.getBaseUrl();
  try {
    // Cross-port Origin rejected
    const crossOrigin = await httpRequest(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'X-Session-Token': token, Origin: 'http://127.0.0.1:9999', 'Content-Type': 'application/json' },
      body: JSON.stringify({ operatingMode: 'discover-then-pick' })
    });
    assert.equal(crossOrigin.statusCode, 403);

    // Cookie-only text/plain POST rejected
    const cookieCsrf = await httpRequest(`${base}/api/settings`, {
      method: 'POST',
      headers: { Cookie: `crew_session=${token}`, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ operatingMode: 'discover-then-pick' })
    });
    assert.equal(cookieCsrf.statusCode, 403);

    // Corrupt settings file preserved (returns 409)
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    const settingsFile = path.join(ws, '.crew', 'settings.json');
    fs.writeFileSync(settingsFile, '{corrupt', 'utf8');
    const badWrite = await httpRequest(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operatingMode: 'discover-then-pick' })
    });
    assert.equal(badWrite.statusCode, 409);
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), '{corrupt');

    // Terminal jobs excluded from hiddenByRules (using non-age rule under Zero Age Penalty)
    fs.writeFileSync(settingsFile, JSON.stringify({ automationPolicy: { excludedCompanies: ['Co'], excludedCompaniesAction: 'hide' } }), 'utf8');
    fs.writeFileSync(path.join(ws, '.crew', 'snapshot.json'), JSON.stringify({
      version: 1, lastEventId: 1, updatedAt: new Date().toISOString(),
      jobs: {
        closed1: { id: 'closed1', title: 'Old Closed', company: 'Co', status: 'closed', postedAgeDays: 100 },
        active1: { id: 'active1', title: 'Old Active', company: 'Co', status: 'shortlisted', postedAgeDays: 100 }
      },
      applications: {}, decisions: []
    }), 'utf8');
    const dec = JSON.parse((await httpRequest(`${base}/api/decisions`, { headers: { 'X-Session-Token': token } })).body);
    assert.equal(dec.decisions.hiddenByRules.length, 1);
    assert.equal(dec.decisions.hiddenByRules[0].jobId, 'active1');

    // setup-antigravity-tasks honors saved operatingMode and restores default delegation strings
    const defSidecar = generateSidecarConfigs({ workspace: ws });
    assert.ok(defSidecar['jobhunt-crew-scribe'].command[3].includes('For vacancies marked selected,'));
    assert.ok(defSidecar['jobhunt-crew-inquisitor'].command[3].includes('drafted'));
    assert.ok(defSidecar['jobhunt-crew-critic'].command[3].includes('verified'));
    fs.writeFileSync(settingsFile, JSON.stringify({ operatingMode: 'discover-then-pick' }), 'utf8');
    const savedSidecar = generateSidecarConfigs({ workspace: ws });
    assert.ok(savedSidecar['jobhunt-crew-scribe'].command[3].includes('[mode:discover-then-pick]'));
  } finally {
    await srv.stop();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Seal #2 regression: complete import quarantine across export, CV gen, ClaimVerifier, screening Q&A, and education startDate', () => {
  const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');

  const imported = importJsonResumeWithConfirm({
    basics: {
      name: 'Nadia Tester',
      label: '',
      summary: 'Led 40 engineers and cut latency by 80% using Terraform.'
    },
    work: [{
      name: 'PastCorp',
      position: 'CTO',
      startDate: '2018-01',
      endDate: '2020-06',
      highlights: ['Built global platform']
    }],
    education: [{
      institution: 'Example University',
      studyType: 'M.Sc. Computer Science',
      startDate: '2023-09'
    }],
    certificates: [{
      name: 'AWS Certified Solutions Architect Professional',
      issuer: 'AWS',
      date: '2022-04'
    }],
    skills: [{ name: 'Cloud', keywords: ['Terraform', 'Kubernetes'] }]
  });

  const d = imported.dossierData;
  assert.equal(d.candidate.summaryStatus, 'CONFIRM');
  assert.equal(d.candidate.labelStatus, 'CONFIRM');
  assert.equal(d.candidate.titleStatus, 'CONFIRM');

  // Education startDate MUST NOT populate graduation year or fabricate endDate
  assert.equal(d.degrees[0].startYear, 2023);
  assert.equal(d.degrees[0].year, null);
  assert.equal(d.degrees[0].endDate, undefined);
  const confirmedDegResume = dossierToJsonResume({ candidate: { name: 'Nadia Tester' }, degrees: [{ ...d.degrees[0], status: 'VERIFIED', pendingConfirmation: false }] });
  assert.equal(confirmedDegResume.education[0].startDate, '2023-09');
  assert.equal(confirmedDegResume.education[0].endDate, undefined);

  // Immediate export strips unconfirmed CTO label, summary, employer, degree, cert, skills
  const exported = exportVerifiedJsonResume(d);
  assert.equal(exported.resume.basics.label, '');
  assert.equal(exported.resume.basics.summary, '');
  assert.equal(exported.resume.work.length, 0);
  assert.equal(exported.resume.education.length, 0);
  assert.equal(exported.resume.certificates.length, 0);
  assert.equal(exported.resume.skills.length, 0);

  // Screening answers omit unconfirmed currentRole & summary and flag [CONFIRM]
  const qa = ApplyPackGenerator.generateScreeningAnswers(d, { company: 'TargetCo', title: 'VP Engineering' });
  assert.ok(!qa.customMotivation.includes('CTO'));
  assert.ok(!qa.customMotivation.includes('40 engineers'));
  assert.ok(qa.confirmRequired.some(item => item.field === 'currentRole' && item.tag === '[CONFIRM]'));
  assert.ok(qa.confirmRequired.some(item => item.field === 'summary' && item.tag === '[CONFIRM]'));

  // Plain-text ATS CV generation keeps imported unconfirmed facts quarantined
  const plainTxt = DocGenerator.generatePlainTextAts(d).toString('utf8');
  assert.ok(!plainTxt.includes('CTO'));
  assert.ok(!plainTxt.includes('PastCorp'));
  assert.ok(!plainTxt.includes('Example University'));
  assert.ok(!plainTxt.includes('AWS Certified'));
  assert.ok(!plainTxt.includes('Terraform'));
  assert.ok(!plainTxt.includes('40 engineers'));

  // ClaimVerifier keeps imported unconfirmed facts quarantined
  const vRes = ClaimVerifier.verifyDraft(d, 'As CTO at PastCorp, I deployed Terraform and earned AWS Certified Solutions Architect Professional.');
  assert.equal(vRes.passed, false);
  assert.ok(vRes.violations.some(v => v.code === 'UNSUPPORTED_TOOL' && v.tool === 'terraform'));
  assert.ok(vRes.violations.some(v => v.code === 'UNKNOWN_EMPLOYER' && v.employer === 'PastCorp'));
  assert.ok(vRes.violations.some(v => v.code === 'SCOPE_INFLATION'));
});

test('Seal #2 regression: NTFS ADS/colon blocking, default dossier symlink containment, and safe Windows filenames', () => {
  const { McpServer } = require('../../lib/mcp/server');
  const { exportDocumentsWithCache } = require('../../lib/honest-cv/doc-generator');

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-seal2-paths-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-seal2-outside-'));
  try {
    fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
    assert.throws(() => ensureContainedPath(ws, '.crew::$INDEX_ALLOCATION/new.json', { forWrite: true }), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => ensureContainedPath(ws, 'report.json:stream', { forWrite: true }), /PATH_TRAVERSAL_BLOCKED/);

    // Windows reserved device names & colons rejected in exportDocumentsWithCache
    const d = { candidate: { name: 'Lama' }, employers: [], claims: [] };
    for (const badName of ['CON', 'prn.pdf', 'AUX', 'nul', 'COM1', 'LPT9.html', 'bad:name']) {
      assert.throws(() => exportDocumentsWithCache({ dossier: d, outDir: ws, baseName: badName, formats: ['html'] }), /INVALID_BASENAME/);
    }

    // Default omitted dossier symlink escape rejected by MCP loadDossier
    const secretFile = path.join(outside, 'secret-dossier.json');
    fs.writeFileSync(secretFile, JSON.stringify({ candidate: { name: 'Secret' }, claims: [] }), 'utf8');
    const linkPath = path.join(ws, 'dossier.json');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(secretFile, linkPath, 'file');
      symlinkCreated = true;
    } catch (_) {
      // Unprivileged Windows environments may disallow file symlinks
    }
    if (symlinkCreated) {
      const mcp = new McpServer({ workspace: ws });
      assert.throws(() => mcp.loadDossier(undefined, { required: true }), /PATH_TRAVERSAL_BLOCKED/);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Seal #2 regression: O(N) quote-aware stripTagsLinear, strict feed/calendar dates, and salary placeholders', () => {
  const { parseStrictPostingTimestamp, hasValidSalaryDisclosure } = require('../../lib/guardrails/engine');

  // Quote-aware tag stripping preserving prose inequalities
  assert.equal(
    stripTagsLinear('<a title="Budget > 10M">Apply</a> and latency <threshold and >baseline'),
    'Apply and latency <threshold and >baseline'
  );

  // Adversarial unclosed comment input completes strictly in linear time
  const start = Date.now();
  const commentOut = stripTagsLinear('<!--'.repeat(100000));
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `Expected linear runtime, got ${elapsed}ms`);
  assert.ok(commentOut.length > 0);

  // Adversarial repeated unclosed quoted attribute completes in linear time
  const start2 = Date.now();
  stripTagsLinear('<a title="'.repeat(50000) + '>');
  const elapsed2 = Date.now() - start2;
  assert.ok(elapsed2 < 1000, `Expected linear runtime on repeated quote tag, got ${elapsed2}ms`);

  // RemotiveAdapter rejects invalid publication_date values
  const parsed = RemotiveAdapter.parseJobs({
    jobs: [
      { id: 1, title: 'T1', company_name: 'C', url: 'https://example.com/1', publication_date: true },
      { id: 2, title: 'T2', company_name: 'C', url: 'https://example.com/2', publication_date: '0' },
      { id: 3, title: 'T3', company_name: 'C', url: 'https://example.com/3', publication_date: '2024-02-31' },
      { id: 4, title: 'T4', company_name: 'C', url: 'https://example.com/4', publication_date: '2026-04-01T12:00:00Z' }
    ]
  });
  assert.equal(parsed[0].postedAt, null);
  assert.equal(parsed[1].postedAt, null);
  assert.equal(parsed[2].postedAt, null);
  assert.equal(parsed[3].postedAt, '2026-04-01T12:00:00.000Z');

  // Strict calendar date validation rejects non-zero-padded and slash dates
  assert.equal(parseStrictPostingTimestamp('2024-2-31'), null);
  assert.equal(parseStrictPostingTimestamp('02/31/2024'), null);
  assert.equal(parseStrictPostingTimestamp('2024-02-31'), null);
  assert.ok(parseStrictPostingTimestamp('2026-04-01') !== null);
  assert.ok(parseStrictPostingTimestamp('Wed, 01 Apr 2026 12:00:00 GMT') !== null);
  assert.equal(parseStrictPostingTimestamp('31 Feb 2024 12:00:00 GMT'), null);

  // Salary placeholders treated as NOT disclosed
  for (const ph of ['n/a', 'NA', 'TBD', 'tbc', 'none', 'null', 'unknown', 'unpaid', 'Not Disclosed', '-', '--', 'Competitive']) {
    assert.equal(hasValidSalaryDisclosure({ compensation: ph }), false, `Expected placeholder "${ph}" to be treated as undisclosed`);
    assert.equal(hasValidSalaryDisclosure({ compensation: { display: ph } }), false, `Expected object display "${ph}" to be treated as undisclosed`);
  }
  assert.equal(hasValidSalaryDisclosure({ compensation: 'SAR 30,000 - 40,000' }), true);
});

test('Seal #2 regression: short-acronym matching restores valid contexts and still rejects false positives', () => {
  // Restored valid matches
  assert.equal(skillMatchesText('AI-powered platform', 'AI'), true);
  assert.equal(skillMatchesText('HR-focused', 'HR'), true);
  assert.equal(skillMatchesText('QA-led', 'QA'), true);
  assert.equal(skillMatchesText('Go-based', 'Go'), true);
  assert.equal(skillMatchesText('AI’s role', 'AI'), true);
  assert.equal(skillMatchesText('team of 5 AI engineers', 'AI'), true);
  assert.equal(skillMatchesText('الذكاء الاصطناعي،', 'AI'), true);
  assert.equal(skillMatchesText('بالذكاء الاصطناعي', 'AI'), true);

  // Excluded industry 'AI' catches 'AI-Native Labs'
  const aiExcluded = JobScorer.scoreVacancy(
    { title: 'Software Engineer', company: 'AI-Native Labs', location: 'Riyadh' },
    { excludedIndustries: ['AI'] },
    []
  );
  assert.equal(aiExcluded.score, 0);
  assert.equal(aiExcluded.verdict, 'FAIL');

  // False positives still rejected
  assert.equal(skillMatchesText('résumé', 'R'), false);
  assert.equal(skillMatchesText("j'ai travaillé", 'AI'), false);
  assert.equal(skillMatchesText('bi-weekly sprints', 'BI'), false);
  assert.equal(skillMatchesText('5 ml samples', 'ML'), false);
  assert.equal(skillMatchesText('net revenue', '.NET'), false);
  assert.equal(skillMatchesText('backend engineer', 'Frontend'), false);

  const frontExcluded = JobScorer.scoreVacancy(
    { title: 'Backend Engineer', company: 'Acme', location: 'Riyadh' },
    { excludedIndustries: ['frontend'] },
    []
  );
  assert.notEqual(frontExcluded.knockout, 'EXCLUDED_INDUSTRY');

  const cafeExcluded = JobScorer.scoreVacancy(
    { title: 'Engineer', company: 'CAF Systems', location: 'Riyadh' },
    { excludedIndustries: ['Café'] },
    []
  );
  assert.notEqual(cafeExcluded.knockout, 'EXCLUDED_INDUSTRY');
});

test('Seal #2 regression: Apply Pack Section 6 blocked state, Arabic المتقدم allowed, ATS dedup query params, country names & invalid saved mode', async () => {
  // Section 6 emits blocked state and resolve-blockers guidance when blocked
  const blockedMd = ApplyPackGenerator.compileApplyPackMarkdown({
    company: 'Acme',
    roleTitle: 'Engineer',
    blockers: ['Claim verification is not recorded for this job.'],
    screeningAnswers: { salaryExpectations: 'Negotiable' },
    preFillPlan: { fieldMappings: [], skippedFields: [], safetyGate: { status: 'ready-to-submit' } }
  });
  assert.ok(blockedMd.includes('- **Automation State**: `blocked`'));
  assert.ok(blockedMd.includes('Resolve the blockers listed above and re-verify before submitting.'));
  assert.ok(!blockedMd.includes('click final Submit button'));

  // Arabic harmless label "اسم المتقدم" is allowed; submit/apply words remain blocked
  assert.equal(isBlockedFieldOrLabel('اسم المتقدم'), false);
  assert.equal(isBlockedFieldOrLabel('تقديم'), true);
  assert.equal(isBlockedFieldOrLabel('قدّم'), true);
  assert.equal(isBlockedFieldOrLabel('قدم الطلب'), true);
  assert.equal(isBlockedFieldOrLabel('ارسال'), true);
  assert.equal(isBlockedFieldOrLabel('إرسال'), true);
  assert.equal(isBlockedFieldOrLabel('أرسل'), true);
  assert.equal(isBlockedFieldOrLabel('حفظ'), true);

  // ATS portal dedup preserves meaningful query params and strips tracking params (incl. gh_src)
  const kEng = portalDedupKey({ url: 'https://boards.greenhouse.io/acme?department=engineering&utm_source=x&gh_src=abc', ats: { provider: 'greenhouse', slug: 'acme' } });
  const kSales = portalDedupKey({ url: 'https://boards.greenhouse.io/acme?department=sales', ats: { provider: 'greenhouse', slug: 'acme' } });
  const kEngTrack = portalDedupKey({ url: 'https://boards.greenhouse.io/acme?department=engineering&ref=portal', ats: { provider: 'greenhouse', slug: 'acme' } });
  assert.notEqual(kEng, kSales);
  assert.equal(kEng, kEngTrack);

  // Command Center /api/settings normalizes full country names & invalid saved operatingMode falls back in sidecar generator
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-seal2-cc-'));
  const token = 'seal2-token-123456';
  const srv = new CommandCenterServer({ workspaceDir: ws, port: 0, token });
  await srv.start();
  try {
    const res = await httpRequest(`${srv.getBaseUrl()}/api/settings`, {
      method: 'POST',
      headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetCountries: ['Saudi Arabia', 'UAE', 'GB'] })
    });
    assert.equal(res.statusCode, 200);
    const saved = JSON.parse(res.body);
    assert.deepEqual(saved.targetCountries, ['SA', 'AE', 'GB']);

    // Invalid hand-edited operatingMode falls back to default in generateSidecarConfigs; explicit invalid option still throws
    fs.writeFileSync(path.join(ws, '.crew', 'settings.json'), JSON.stringify({ operatingMode: 'nonexistent-mode' }), 'utf8');
    const sc = generateSidecarConfigs({ workspace: ws });
    assert.ok(sc['jobhunt-crew-dispatcher'].command[3].includes('[mode:tailor-then-approve]'));
    assert.throws(() => generateSidecarConfigs({ workspace: ws, operatingMode: 'nonexistent-mode' }), /operating/i);
  } finally {
    await srv.stop();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Seal #3 regression: PhD degree gate, outreach quarantine, CareerDossier quarantine preservation, J\'ai and reserved names', () => {
  const { ClaimVerifier } = require('../../lib/honest-cv/verify-claims');
  const { CareerDossier } = require('../../lib/honest-cv/dossier');
  const { OutreachGenerator } = require('../../lib/crew/outreach');
  const { skillMatchesText } = require('../../lib/discovery/job-scorer');
  const { exportDocumentsWithCache } = require('../../lib/honest-cv/doc-generator');

  const imported = importJsonResumeWithConfirm({
    basics: { name: 'Rami', label: 'CTO', summary: 'Led global expansion' },
    work: [{ name: 'Globex', position: 'CTO', startDate: '2018-01', endDate: '2020-12' }],
    education: [{ studyType: 'PhD in Computer Science', institution: 'Test University', startDate: '2023-09' }],
    certificates: [{ name: 'PMP', issuer: 'PMI' }],
    skills: [{ name: 'Languages', keywords: ['Python'] }]
  }).dossierData;

  // 1. PhD / Ph.D. / Doctorate degree gate rejects unconfirmed/missing PhD
  for (const draft of ['I earned a PhD in Computer Science.', 'I hold a Ph.D.', 'Earned a doctorate in AI.']) {
    const r = ClaimVerifier.verifyDraft(imported, draft);
    assert.equal(r.passed, false, `Expected failure for: ${draft}`);
    assert.ok(r.violations.some(v => v.code === 'FABRICATED_DEGREE'), `Expected FABRICATED_DEGREE for: ${draft}`);
  }
  // Verified PhD passes
  const verifiedPhd = {
    candidate: { name: 'Rami' },
    degrees: [{ degree: 'PhD in Computer Science', institution: 'Test University', status: 'VERIFIED' }],
    claims: []
  };
  assert.equal(ClaimVerifier.verifyDraft(verifiedPhd, 'I hold a PhD.').passed, true);
  // Non-PhD doctorates (MD, JD) must NOT authorize "I hold a PhD."
  for (const otherDoc of ['Doctor of Medicine', 'Juris Doctor']) {
    const res = ClaimVerifier.verifyDraft({ candidate: { name: 'Rami' }, degrees: [{ degree: otherDoc, status: 'VERIFIED' }], claims: [] }, 'I hold a PhD.');
    assert.equal(res.passed, false, `Expected ${otherDoc} not to authorize PhD`);
    assert.ok(res.violations.some(v => v.code === 'FABRICATED_DEGREE'));
  }

  // 2. Outreach does not state unconfirmed CTO title as fact
  for (const persona of ['RECRUITER', 'HIRING_MANAGER', 'PEER']) {
    const res = OutreachGenerator.generateOutreach({
      dossier: imported,
      jobRecord: { company: 'Acme', title: 'Director' },
      persona
    });
    assert.equal(/\bCTO\b/i.test(res.draft || res.message || ''), false, `Outreach ${persona} leaked unconfirmed CTO`);
  }

  // 3. CareerDossier preserves quarantine fields through constructor & toJson()
  const wrapped = JSON.parse(new CareerDossier(imported).toJson());
  assert.equal(wrapped.candidate.labelStatus, 'CONFIRM');
  assert.equal(wrapped.candidate.summaryStatus, 'CONFIRM');
  assert.equal(wrapped.skillsStatus, 'CONFIRM');
  assert.equal(wrapped.skillsPendingConfirmation, true);
  assert.equal(wrapped.employers[0].status, 'CONFIRM');
  assert.equal(wrapped.degrees[0].status, 'CONFIRM');
  assert.equal(wrapped.certifications[0].status, 'CONFIRM');
  const reExport = exportVerifiedJsonResume(wrapped);
  assert.equal(reExport.resume.basics.label || '', '');
  assert.equal(reExport.resume.basics.summary || '', '');
  assert.equal(reExport.resume.work.length, 0);
  assert.equal(reExport.resume.education.length, 0);
  assert.equal(reExport.resume.certificates.length, 0);
  assert.equal(reExport.resume.skills.length, 0);

  // 4. Capitalized French contraction J'ai rejected; CON .txt & COM¹ rejected
  assert.equal(skillMatchesText("J'ai travaillé", 'AI'), false);
  assert.equal(skillMatchesText("j'ai travaillé", 'AI'), false);
  assert.equal(skillMatchesText("AI's role", 'AI'), true);
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v040-seal3-'));
  try {
    for (const badName of ['CON .txt', 'COM¹', 'COM²']) {
      assert.throws(() => exportDocumentsWithCache({ dossier: { candidate: { name: 'Rami' }, claims: [] }, outDir: ws, baseName: badName, formats: ['html'] }), /INVALID_BASENAME/);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
