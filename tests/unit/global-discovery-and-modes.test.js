'use strict';

/**
 * JobHunt Crew — Round 3 Verification Suite
 *
 * Covers:
 * - Part A P1/P2 fixes: voice-humanizer (Arabic conjunction negation, `cut`, `and`-reorder,
 *   assist count/binding, `Acting` multiset, `~20`, standalone `C`/`R` swaps),
 *   doc-generator (linear unclosed `<script>`/`<style>`, `template:'arabic-rtl'` implies RTL,
 *   DOCX `template:'auto'` uses candidate title), ksa-offer (`calculateEosb` input validation).
 * - Part B: `global-boards.json` (21 ISO-2 countries + 5 public APIs + localized queries),
 *   `fx-rates.json` + `convertSalary`, `portal-discovery.js` (SSRF + redirect recheck +
 *   linear `robots.txt` + 17 ATS detectors + JSON-LD/RSS/Atom/Sitemap + remote API parsers),
 *   `job-scorer.js` (unknown country neutral, company-tier calibration, non-penalizing
 *   freshnessSignal >= 0, explainable whyMatch/gaps/actionableTip, multi-currency salary alignment),
 *   `engine.js` (3 operating modes), `apply-pack.js` (allowlist-first prefill across 8 ATS recipes),
 *   and MCP tools (`crew_discover_portal`, `crew_list_boards`, `crew_operating_mode`).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');

const { VoiceHumanizer } = require('../../lib/honest-cv/voice-humanizer');
const { DocGenerator, inspectAtsTextLayer } = require('../../lib/honest-cv/doc-generator');
const { KsaOfferCalculator } = require('../../lib/crew/ksa-offer');
const {
  loadGlobalBoards,
  loadFxRates,
  convertSalary,
  isSafePublicIp,
  validatePublicUrl,
  safeFetchPublicUrl,
  isAllowedByRobots,
  detectAtsProvider,
  ATS_DETECTORS,
  extractJsonLdJobPostings,
  extractRssJobs,
  extractAtomJobs,
  extractSitemapUrls,
  parseArbeitnowJobs,
  parseRemotiveJobs,
  parseRemoteOkJobs,
  BrowserSweeps,
  SUPPORTED_BOARDS,
  JobScorer,
  computeFreshnessSignal,
  evaluateSalaryAlignment
} = require('../../lib/discovery');
const { OPERATING_MODES, resolveOperatingMode } = require('../../lib/guardrails/engine');
const { ApplyPackGenerator, PREFILL_RECIPES } = require('../../lib/honest-cv/apply-pack');
const { McpServer } = require('../../lib/mcp/server');

function readDocxDocumentXml(buf) {
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    if (name === 'word/document.xml') {
      const payload = buf.subarray(dataStart, dataStart + compSize);
      return (method === 8 ? zlib.inflateRawSync(payload) : payload).toString('utf8');
    }
    off = dataStart + compSize;
  }
  return '';
}

// ============================================================================
// PART A: Round 3 P1/P2 Fixes
// ============================================================================

test('voice-humanizer catches Arabic conjunction+negation, cut, and-reorder, assist count, Acting multiset, ~20, and C/R swaps', () => {
  // 1. Arabic diacritics/tatweel & attached و/ف before negation
  const arNeg = VoiceHumanizer.verifyRewriteInvariance('وما قدت المشروع.', 'وقدت المشروع.');
  assert.equal(arNeg.valid, false);
  assert.ok(arNeg.reasons.some(r => r.code === 'NEGATION_SCOPE_FLIP'));

  const arDiac = VoiceHumanizer.verifyRewriteInvariance('وَمَا قُدْتُ المَشْـرُوعَ.', 'وقدت المشروع.');
  assert.equal(arDiac.valid, false);

  // 2. `cut` removed from NEUTRAL_CONNECTOR_TOKENS
  const cutRes = VoiceHumanizer.verifyRewriteInvariance('Reviewed costs.', 'Cut costs.');
  assert.equal(cutRes.valid, false);
  assert.ok(cutRes.reasons.some(r => r.code === 'UNGROUNDED_ADDITION'));

  // 3. Clause-level polarity+subject binding across `and`
  const andFlip = VoiceHumanizer.verifyRewriteInvariance(
    'Revenue rose 10% and costs fell 20%.',
    'Costs rose 10% and revenue fell 20%.'
  );
  assert.equal(andFlip.valid, false);
  assert.ok(andFlip.reasons.some(r => r.code === 'CLAUSE_POLARITY_FLIP'));

  // 4. Per-clause assist count/binding preserved
  const assistDrop = VoiceHumanizer.verifyRewriteInvariance(
    'Led sales. Helped lead marketing.',
    'Led sales and marketing.'
  );
  assert.equal(assistDrop.valid, false);
  assert.ok(assistDrop.reasons.some(r => r.code === 'DROPPED_ASSIST_QUALIFIER'));

  // 5. Multiset count comparison for hierarchy qualifiers
  const actingDrop = VoiceHumanizer.verifyRewriteInvariance(
    'Acting Director. Acting Manager.',
    'Director. Acting Manager.'
  );
  assert.equal(actingDrop.valid, false);
  assert.ok(actingDrop.reasons.some(r => r.code === 'HIERARCHY_FLIP'));

  // 6. Leading tilde (~) counted as approx qualifier
  const tildeDrop = VoiceHumanizer.verifyRewriteInvariance(
    'Managed ~20 projects.',
    'Managed 20 projects.'
  );
  assert.equal(tildeDrop.valid, false);
  assert.ok(tildeDrop.reasons.some(r => r.code === 'QUALIFIER_MISMATCH'));

  // 7. Standalone C / R / C++ / C# caught in ANY position
  const addC = VoiceHumanizer.verifyRewriteInvariance('Skills: Java', 'Skills: C, Java');
  assert.equal(addC.valid, false);
  assert.ok(addC.reasons.some(r => r.code === 'UNGROUNDED_ADDITION'));

  const swapR = VoiceHumanizer.verifyRewriteInvariance('Used Python', 'Used R');
  assert.equal(swapR.valid, false);
  assert.ok(swapR.reasons.some(r => r.code === 'UNGROUNDED_ADDITION'));

  // Middle initial stays ignored
  const initOk = VoiceHumanizer.verifyRewriteInvariance('Reviewed with John C. Doe.', 'Reviewed with John C. Doe.');
  assert.equal(initOk.valid, true);
});

test('doc-generator handles unclosed <script> linearly, arabic-rtl implies RTL, and DOCX auto picks title template', () => {
  // 16K unclosed <script> tags must finish linearly (< 100ms)
  const evilHtml = '<p>Safe summary</p>' + '<script>'.repeat(16000);
  const start = Date.now();
  const layer = inspectAtsTextLayer(Buffer.from(evilHtml, 'utf8'), ['Safe summary'], { format: 'html' });
  const elapsed = Date.now() - start;
  assert.equal(layer.ok, true);
  assert.ok(elapsed < 100, `Expected linear HTML strip < 100ms, took ${elapsed}ms`);

  // template: 'arabic-rtl' alone implies RTL in BOTH HTML and DOCX
  const dossier = {
    candidate: { name: 'Tariq Hassan', currentTitle: 'Chief Technology Officer', location: 'Riyadh' },
    employers: [],
    claims: []
  };
  const htmlRtl = DocGenerator.generateCvHtml(dossier, { template: 'arabic-rtl' });
  assert.match(htmlRtl, /<html[^>]+lang="ar"[^>]+dir="rtl"/);

  const docxRtl = DocGenerator.generateCvDocx(dossier, { template: 'arabic-rtl' });
  const xmlRtl = readDocxDocumentXml(docxRtl);
  assert.match(xmlRtl, /xml:lang="ar-SA"/);
  assert.match(xmlRtl, /<w:bidi\/>/);

  // Stray Arabic in LTR template must NOT flip direction
  const mixed = { candidate: { name: 'Nadia الرياض', currentTitle: 'Engineer' }, employers: [], claims: [] };
  const htmlLtr = DocGenerator.generateCvHtml(mixed, { template: 'executive-modern' });
  assert.match(htmlLtr, /<html[^>]+lang="en"[^>]+dir="ltr"/);

  // DOCX template: 'auto' passes dossier candidate title (Chief Technology Officer -> board-brief shaded summary)
  const autoDocx = DocGenerator.generateCvDocx({
    candidate: { name: 'Tariq Hassan', currentTitle: 'Chief Technology Officer', summary: 'Built platform division.' },
    employers: [],
    claims: []
  }, { template: 'auto' });
  const autoXml = readDocxDocumentXml(autoDocx);
  assert.match(autoXml, /<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"\/>/);
});

test('ksa-offer calculateEosb rejects zero, null, NaN, Infinity, and negative allowances cleanly', () => {
  assert.throws(() => KsaOfferCalculator.calculateEosb(0, 3), /Invalid monthly wage/);
  assert.throws(() => KsaOfferCalculator.calculateEosb(null, 3), /Invalid monthly wage/);
  assert.throws(() => KsaOfferCalculator.calculateEosb(NaN, 3), /Invalid monthly wage/);
  assert.throws(() => KsaOfferCalculator.calculateEosb(Infinity, 3), /Invalid monthly wage/);
  assert.throws(() => KsaOfferCalculator.calculateEosb({ basic: 0, housing: 2000 }, 3), /Invalid basic salary/);
  assert.throws(() => KsaOfferCalculator.calculateEosb({ basic: 10000, housing: -100 }, 3), /Invalid housing allowance/);
  assert.throws(() => KsaOfferCalculator.calculateEosb({ basic: 10000, regularAllowances: Infinity }, 3), /Invalid regularAllowances/);
  assert.throws(() => KsaOfferCalculator.calculateEosb({ basic: 10000, regularAllowances: [{ amount: NaN }] }, 3), /Invalid regularAllowances/);
  const ok = KsaOfferCalculator.calculateEosb({ basic: 10000, housing: 2500, transport: 1000 }, 4, 'TERMINATION');
  assert.equal(ok.actualWage, 13500);
});

// ============================================================================
// PART B: Global Boards, FX, Portal Discovery, Scorer, Modes & Prefill
// ============================================================================

test('global-boards.json has 21 ISO-2 countries, 5 public APIs, and localized query templates', () => {
  const boards = loadGlobalBoards();
  const codes = Object.keys(boards.countries);
  assert.equal(codes.length, 21);
  for (const iso of ['SA', 'AE', 'QA', 'KW', 'BH', 'OM', 'EG', 'JO', 'GB', 'DE', 'FR', 'NL', 'SE', 'CH', 'ES', 'IE', 'US', 'CA', 'SG', 'AU', 'IN']) {
    assert.ok(boards.countries[iso], `Missing ISO-2 country ${iso}`);
    assert.ok(boards.countries[iso].boards.length >= 3);
  }
  assert.equal(boards.globalRemote.publicApis.length, 5);
  assert.ok(boards.queryTemplates.ar && boards.queryTemplates.de && boards.queryTemplates.fr && boards.queryTemplates.es);

  // Existing 10 browser sweep keys preserved & new localized board lookup works
  assert.equal(Object.keys(SUPPORTED_BOARDS).length, 10);
  assert.ok(BrowserSweeps.getBoardSpec('stepstone_de'));
  assert.match(BrowserSweeps.buildLocalizedQuery('Data Engineer', { lang: 'ar', mode: 'remote' }), /عن بعد/);
});

test('fx-rates.json converts across 17 currencies safely', () => {
  const fx = loadFxRates();
  assert.equal(fx.base, 'USD');
  assert.ok(Object.keys(fx.rates).length >= 16);
  assert.equal(convertSalary(1000, 'USD', 'SAR'), 3750);
  assert.equal(convertSalary(3750, 'SAR', 'USD'), 1000);
  assert.equal(convertSalary(1000, 'EUR', 'EUR'), 1000);
  assert.equal(convertSalary(1000, 'ZZZ', 'USD'), null);
  assert.equal(convertSalary(-50, 'USD', 'SAR'), null);
});

test('portal-discovery enforces SSRF guards, redirect re-validation, linear robots.txt, 17 ATS, and feed parsers', async () => {
  // SSRF IP classification
  assert.equal(isSafePublicIp('8.8.8.8'), true);
  assert.equal(isSafePublicIp('127.0.0.1'), false);
  assert.equal(isSafePublicIp('10.0.0.5'), false);
  assert.equal(isSafePublicIp('172.16.0.1'), false);
  assert.equal(isSafePublicIp('192.168.1.1'), false);
  assert.equal(isSafePublicIp('169.254.169.254'), false);
  assert.equal(isSafePublicIp('100.64.0.1'), false);
  assert.equal(isSafePublicIp('224.0.0.1'), false);
  assert.equal(isSafePublicIp('::1'), false);
  assert.equal(isSafePublicIp('fc00::1'), false);
  assert.equal(isSafePublicIp('fe80::1'), false);
  assert.equal(isSafePublicIp('::ffff:127.0.0.1'), false);
  assert.equal(isSafePublicIp('::ffff:169.254.169.254'), false);
  assert.equal(isSafePublicIp('2606:4700:4700::1111'), true);

  assert.throws(() => validatePublicUrl('http://localhost/admin'), /SSRF_BLOCKED/);
  assert.throws(() => validatePublicUrl('file:///etc/passwd'), /SSRF_BLOCKED/);
  assert.throws(() => validatePublicUrl('http://169.254.169.254/latest/meta-data/'), /SSRF_BLOCKED/);

  // Manual redirect re-validation blocks redirect to internal metadata IP
  let callCount = 0;
  await assert.rejects(
    safeFetchPublicUrl('https://public.example.org/careers', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: async () => {
        callCount++;
        return { statusCode: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' }, body: '' };
      }
    }),
    /SSRF_BLOCKED/
  );
  assert.equal(callCount, 1);

  // Redirect loop cap (<= 5 hops)
  await assert.rejects(
    safeFetchPublicUrl('https://public.example.org/loop', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: async () => ({ statusCode: 302, headers: { location: 'https://public.example.org/loop' }, body: '' })
    }),
    /maximum redirect limit/i
  );

  // Linear robots.txt matcher
  const robots = [
    'User-agent: *',
    'Disallow: /private/',
    'Disallow: /careers/*',
    'Allow: /careers/public$',
    'Allow: /careers/open'
  ].join('\n');
  assert.equal(isAllowedByRobots(robots, '/private/secret'), false);
  assert.equal(isAllowedByRobots(robots, '/careers/public'), true);
  assert.equal(isAllowedByRobots(robots, '/careers/public/extra'), false);
  assert.equal(isAllowedByRobots(robots, '/careers/open/123'), true);
  assert.equal(isAllowedByRobots('User-agent: *\nDisallow: /a*b*c*d*e*f', '/a' + 'x'.repeat(20000)), true);

  // ATS detectors (23 including pinpoint, personio, rippling, dover, jazzhr, themuse)
  assert.ok(ATS_DETECTORS.length >= 23);
  assert.equal(detectAtsProvider('https://acme.pinpointhq.com/').provider, 'pinpoint');
  assert.equal(detectAtsProvider('https://acme.jobs.personio.de/').provider, 'personio');
  assert.equal(detectAtsProvider('https://ats.rippling.com/acme/jobs').provider, 'rippling');
  assert.equal(detectAtsProvider('https://boards.greenhouse.io/acme').provider, 'greenhouse');
  assert.equal(detectAtsProvider('https://careers-acme.icims.com/jobs').provider, 'icims');
  assert.equal(detectAtsProvider('https://acme.taleo.net/careersection').provider, 'taleo');
  assert.equal(detectAtsProvider('https://career5.successfactors.eu/career').provider, 'successfactors');
  assert.equal(detectAtsProvider('https://jobs.jobvite.com/acme').provider, 'jobvite');
  assert.equal(detectAtsProvider('https://workforcenow.adp.com/mascsr/default/mdf/recruitment/index.html').provider, 'adp');
  assert.equal(detectAtsProvider('https://recruiting.paylocity.com/Recruiting/Jobs/All/abc-123').provider, 'paylocity');

  // JSON-LD, RSS, Atom, Sitemap extractors
  const ld = extractJsonLdJobPostings('<script type="application/ld+json">{"@type":"JobPosting","title":"Staff SRE","hiringOrganization":{"name":"Acme"},"jobLocation":{"address":{"addressLocality":"Berlin","addressCountry":"DE"}},"url":"https://acme.example/jobs/1"}</script>');
  assert.equal(ld.length, 1);
  assert.equal(ld[0].title, 'Staff SRE');

  const rss = extractRssJobs('<rss><channel><item><title>Data Lead</title><link>https://acme.example/jobs/2</link><description>Build data pipelines</description></item></channel></rss>');
  assert.equal(rss.length, 1);
  assert.equal(rss[0].title, 'Data Lead');

  const atom = extractAtomJobs('<feed><entry><title>Product Lead</title><link href="https://acme.example/jobs/3"/><summary>Own roadmap</summary></entry></feed>');
  assert.equal(atom.length, 1);
  assert.equal(atom[0].url, 'https://acme.example/jobs/3');

  const sm = extractSitemapUrls('<urlset><url><loc>https://acme.example/about</loc></url><url><loc>https://acme.example/careers/42</loc><lastmod>2026-12-01</lastmod></url></urlset>');
  assert.equal(sm.length, 1);
  assert.equal(sm[0].url, 'https://acme.example/careers/42');

  // Remote API parsers
  assert.equal(parseArbeitnowJobs({ data: [{ slug: 's1', title: 'Go Dev', company_name: 'Co', remote: true, url: 'https://arbeitnow.com/jobs/s1' }] }).length, 1);
  assert.equal(parseRemotiveJobs({ jobs: [{ id: 1, title: 'Rust Dev', company_name: 'Co', url: 'https://remotive.com/jobs/1' }] }).length, 1);
  assert.equal(parseRemoteOkJobs([{ legal: 'meta' }, { id: 9, position: 'ML Eng', company: 'Co', url: 'https://remoteok.com/l/9' }]).length, 1);
});

test('job-scorer handles unknown countries neutrally, company-tier calibration, freshnessSignal >= 0, explainable output, and FX salary alignment', () => {
  // Unknown country must NOT silently pretend KSA
  const unknownPref = { targetTitles: ['Software Engineer'], targetCountries: ['Atlantis'] };
  const riyadhJob = { title: 'Software Engineer', company: 'LocalCo', location: 'Riyadh, Saudi Arabia', postedAgeDays: 2 };
  const scoredUnknown = JobScorer.scoreVacancy(riyadhJob, unknownPref);
  assert.equal(scoredUnknown.dimensions.locationMatch, 2.5);

  // Company-tier calibration: mega Senior Manager calibrates equivalently to startup Director
  const dirPref = { targetTitles: ['Director of Engineering'], targetSeniority: 'Director' };
  const megaSrMgr = JobScorer.scoreVacancy({ title: 'Senior Manager, Engineering', company: 'Google', location: 'London' }, dirPref);
  const startupDir = JobScorer.scoreVacancy({ title: 'Director of Engineering', company: 'TinySeed', companyTier: 'startup', location: 'London' }, dirPref);
  assert.equal(megaSrMgr.companyTier, 'mega');
  assert.equal(startupDir.companyTier, 'startup');
  assert.equal(megaSrMgr.dimensions.seniorityMatch, 5.0);
  assert.equal(startupDir.dimensions.seniorityMatch, 5.0);

  // Strictly zero-penalty freshnessSignal (informational label only; freshnessBoost is always 0)
  assert.deepEqual(computeFreshnessSignal(0, true), { freshnessSignal: 'hot_24h', freshnessBoost: 0 });
  assert.deepEqual(computeFreshnessSignal(3, true), { freshnessSignal: 'fresh_72h', freshnessBoost: 0 });
  assert.deepEqual(computeFreshnessSignal(7, true), { freshnessSignal: 'recent_7d', freshnessBoost: 0 });
  assert.deepEqual(computeFreshnessSignal(180, true), { freshnessSignal: 'open', freshnessBoost: 0 });
  assert.ok(scoredUnknown.freshnessBoost >= 0);

  // Explainable outputs on BOTH normal & knockout results; missing JD -> unknown
  assert.equal(scoredUnknown.jdStatus, 'unknown');
  assert.match(scoredUnknown.actionableTip, /unknown/i);
  assert.ok(Array.isArray(scoredUnknown.whyMatch));
  assert.ok(Array.isArray(scoredUnknown.gaps));

  const ko = JobScorer.scoreVacancy({ title: 'Engineer', company: 'BlockedCo' }, { excludedCompanies: ['BlockedCo'] });
  assert.equal(ko.knockout, 'EXCLUDED_COMPANY');
  assert.ok(Array.isArray(ko.whyMatch) && Array.isArray(ko.gaps) && typeof ko.actionableTip === 'string');

  // Multi-currency salary alignment
  const sal = evaluateSalaryAlignment(
    { compensation: { min: 15000, max: 18750, currency: 'SAR' } },
    { targetSalaryMin: 4500, targetCurrency: 'USD' }
  );
  assert.equal(sal.status, 'aligned');
  assert.equal(sal.comparableMin, 4000);
  assert.equal(sal.comparableMax, 5000);
});

test('operating modes, allowlist-first prefill (10 ATS recipes), and MCP tools work end-to-end', async () => {
  // 3 operating modes, default tailor-then-approve, all require human submit
  assert.equal(Object.keys(OPERATING_MODES).length, 3);
  assert.equal(resolveOperatingMode().id, 'tailor-then-approve');
  for (const id of ['autopilot-to-gate', 'tailor-then-approve', 'discover-then-pick']) {
    assert.equal(resolveOperatingMode(id).requiresHumanSubmit, true);
  }
  assert.throws(() => resolveOperatingMode('auto-submit-yolo'), /GUARDRAIL_VIOLATION/);

  // 10 ATS recipes
  assert.deepEqual(
    Object.keys(PREFILL_RECIPES).sort(),
    ['ashby', 'greenhouse', 'lever', 'linkedin_easy_apply', 'oracle', 'recruitee', 'smartrecruiters', 'teamtailor', 'workable', 'workday']
  );

  const dossier = {
    candidate: { name: 'Amina Farouk', email: 'amina@example.org', phone: '+966500000000', workAuthorization: 'Authorized', noticePeriodDays: 30 },
    claims: []
  };

  // HTTPS allowlisted Greenhouse host gets exact selectors
  const ghPlan = ApplyPackGenerator.buildPreFillPlan(
    { id: 'gh1', company: 'Acme', url: 'https://boards.greenhouse.io/acme/jobs/123' },
    dossier
  );
  assert.equal(ghPlan.atsRecipe, 'greenhouse');
  assert.equal(ghPlan.safetyGate.status, 'ready-to-submit');
  assert.ok(ghPlan.fieldMappings.some(m => m.selector === 'input#first_name'));
  assert.ok(ghPlan.fieldMappings.every(m => m.type === 'text' || m.type === 'select'));

  // Unknown host or non-HTTPS host skips all fields
  const evilPlan = ApplyPackGenerator.buildPreFillPlan(
    { id: 'e1', company: 'Unknown', url: 'https://evil.example.com/apply' },
    dossier
  );
  assert.equal(evilPlan.fieldMappings.length, 0);
  assert.ok(evilPlan.skippedFields.length >= 4);

  // Hard-block button.apply-now & type:'click'
  assert.throws(() => ApplyPackGenerator.validateSafetyGate({
    safetyGate: { status: 'ready-to-submit' },
    fieldMappings: [{ selector: 'button.apply-now', value: 'click', type: 'click' }]
  }), /SAFETY_GATE_VIOLATION/);

  assert.throws(() => ApplyPackGenerator.validateSafetyGate({
    safetyGate: { status: 'ready-to-submit' },
    fieldMappings: [{ selector: 'button.apply-now', value: 'go', type: 'text' }]
  }), /SAFETY_GATE_VIOLATION/);

  assert.throws(() => ApplyPackGenerator.validateSafetyGate({
    safetyGate: { status: 'ready-to-submit' },
    fieldMappings: [{ selector: 'input#secret', value: 'x', type: 'password' }]
  }), /SAFETY_GATE_VIOLATION/);

  // MCP tools registered & functional
  const server = new McpServer({ workspace: process.cwd() });
  assert.ok(server.tools.has('crew_discover_portal'));
  assert.ok(server.tools.has('crew_list_boards'));
  assert.ok(server.tools.has('crew_operating_mode'));

  const boardsRes = await server.tools.get('crew_list_boards').handler({ country: 'DE' });
  assert.equal(boardsRes.country.iso2, 'DE');
  const modeRes = await server.tools.get('crew_operating_mode').handler({ mode: 'discover-then-pick' });
  assert.equal(modeRes.active.requiresHumanSubmit, true);
});
