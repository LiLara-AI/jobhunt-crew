'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { PROVIDER_MANIFEST } = require('../../lib/discovery/ats/manifest');
const { ATS_REGISTRY, AtsParser } = require('../../lib/discovery/ats');
const { ALLOWED_ATS, validateSeedRecord } = require('../../lib/discovery/employer-seeds');
const { extractJsonLdJobPostings, crawlSitemapJobPostings, computeDiscoveryCoverage } = require('../../lib/discovery/portal-discovery');
const { JobScorer } = require('../../lib/discovery/job-scorer');
const { runBm25Funnel } = require('../../lib/discovery/bm25-funnel');
const { computeEvalCacheKey, EvalCache, extractCompactJd, TokenBudgetTracker } = require('../../lib/discovery/eval-cache');
const { assertZeroCandidatePii, runConnectorQuery } = require('../../lib/discovery/connectors');
const { verifyShardIntegrity, loadCompanyIndex, queryCompanyIndex } = require('../../lib/discovery/company-index');
const { buildCompanyIndex } = require('../../scripts/build-company-index');
const { runBenchmark } = require('../../scripts/benchmark-discovery');

test('P1-1/P1-3: Single manifest unlocks all 26 providers + SuccessFactors, iCIMS, Taleo parse fixtures', () => {
  assert.equal(PROVIDER_MANIFEST.length, 26);
  for (const entry of PROVIDER_MANIFEST) {
    assert.ok(ATS_REGISTRY[entry.id], `Missing registry adapter for ${entry.id}`);
    assert.ok(ALLOWED_ATS.has(entry.id), `Seed loader ALLOWED_ATS missing ${entry.id}`);
  }
  const cov = computeDiscoveryCoverage();
  assert.equal(cov.uniqueProvidersCount, 26);

  // Validate new enterprise ATS seeds
  const sfSeed = validateSeedRecord({ name: 'Acme', region: 'SA', sector: 'Energy', ats: 'successfactors', slug: 'acme', url: 'https://career2.successfactors.eu/career?company=acme' });
  assert.equal(sfSeed.ats, 'successfactors');
  const icimsSeed = validateSeedRecord({ name: 'Beta', region: 'US', sector: 'Tech', ats: 'icims', slug: 'beta', url: 'https://careers-beta.icims.com/jobs/search' });
  assert.equal(icimsSeed.ats, 'icims');
  const taleoSeed = validateSeedRecord({ name: 'Gamma', region: 'EU', sector: 'Industrial', ats: 'taleo', slug: 'gamma', url: 'https://gamma.taleo.net/careersection/ext/jobsearch.ftl' });
  assert.equal(taleoSeed.ats, 'taleo');

  // Parse fixtures
  const sfJobs = AtsParser.parseSuccessFactors({ d: { results: [{ jobReqId: '101', jobTitle: 'Cloud Architect', city: 'Riyadh', country: 'SA', externalJobDescription: 'AWS Kubernetes' }] } }, 'acme');
  assert.equal(sfJobs.length, 1);
  assert.equal(sfJobs[0].provider || sfJobs[0].ats || sfJobs[0].source, 'successfactors');

  const icimsJobs = AtsParser.parseIcims({ jobs: [{ data: { req_id: '202', title: 'Platform Engineer', city: 'Berlin', country: 'DE', description: 'Kafka Go' } }] }, 'beta');
  assert.equal(icimsJobs.length, 1);

  const taleoJobs = AtsParser.parseTaleo({ requisitionList: [{ contestNo: '303', title: 'Program Director', location: 'Jeddah, SA' }] }, 'gamma');
  assert.equal(taleoJobs.length, 1);
});

test('P1-3: JSON-LD preserves multi-location arrays and sitemap crawler enforces cap', async () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: 'Staff SRE',
    hiringOrganization: { name: 'Orbit' },
    jobLocationType: 'TELECOMMUTE',
    jobLocation: [
      { address: { addressLocality: 'Riyadh', addressCountry: 'SA' } },
      { address: { addressLocality: 'Dubai', addressCountry: 'AE' } }
    ],
    description: 'Kubernetes and observability.'
  })}</script>`;
  const jobs = extractJsonLdJobPostings(html);
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].locations, ['Riyadh, SA', 'Dubai, AE', 'Remote']);
  assert.equal(jobs[0].remoteStatus, 'remote');

  const crawled = await crawlSitemapJobPostings('https://example.com/sitemap.xml', {
    maxUrls: 2,
    fetchFn: async (u) => u.endsWith('.xml')
      ? { body: '<urlset><url><loc>https://example.com/jobs/1</loc></url><url><loc>https://example.com/jobs/2</loc></url><url><loc>https://example.com/jobs/3</loc></url></urlset>' }
      : { body: html }
  });
  assert.equal(crawled.inspectedUrls, 2);
  assert.equal(crawled.jobs.length, 2);
});

test('P1-2: Signed sharded company index rejects tampered/unsigned manifests', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-idx-'));
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

    const manifest = buildCompanyIndex({ outDir: tmpDir, privateKeyPem: privPem });
    assert.ok(manifest.totalCompanies >= 100);
    assert.ok(manifest.gccCompanies >= 20);
    assert.ok(verifyShardIntegrity(tmpDir, { publicKeyPem: pubPem }).ok);

    const loaded = loadCompanyIndex({ shardDir: tmpDir, publicKeyPem: pubPem });
    assert.equal(loaded.companies.length, manifest.totalCompanies);
    const gccRows = queryCompanyIndex({ region: 'SA' }, { shardDir: tmpDir, publicKeyPem: pubPem });
    assert.ok(gccRows.length > 0);

    // Wrong key fails signature check
    const { publicKey: wrongKey } = crypto.generateKeyPairSync('ed25519');
    assert.equal(verifyShardIntegrity(tmpDir, { publicKeyPem: wrongKey.export({ type: 'spki', format: 'pem' }) }).ok, false);

    // Tampered shard fails SHA-256 check
    const shardFile = path.join(tmpDir, manifest.shards[0].file);
    fs.appendFileSync(shardFile, Buffer.from([0x00]));
    assert.equal(verifyShardIntegrity(tmpDir, { publicKeyPem: pubPem }).reason, 'sha256_mismatch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5: JobScorer ignores rawPayload decoys, empty {} hasJdText, weights must-haves, and enforces Zero Age Penalty', async () => {
  const decoyJob = {
    title: 'Software Engineer',
    company: 'Acme',
    location: 'Riyadh, SA',
    description: '',
    rawPayload: { internalMeta: 'kubernetes kafka redis python rust golang aws' }
  };
  const decoyRes = JobScorer.scoreVacancy(decoyJob, { targetTitles: ['Software Engineer'] }, ['kubernetes', 'kafka', 'redis']);
  assert.equal(decoyRes.whyMatch.some(w => /Matched \d+ candidate skill/i.test(w)), false);
  // Empty description with {} rawPayload gets neutral 3.5 (not penalized as mismatch!)
  assert.equal(decoyRes.dimensions.techStackMatch, 3.5);

  // Must-have (2x) outweighs preferred (1x)
  const skills = ['kubernetes', 'kafka', 'redis', 'graphql', 'svelte', 'elixir'];
  const mustHit = JobScorer.scoreVacancy(
    { title: 'Backend Engineer', company: 'X', location: 'Riyadh', description: 'Must have kubernetes and kafka.', mustHaveSkills: ['kubernetes', 'kafka'] },
    { targetTitles: ['Backend Engineer'] },
    skills
  );
  const prefHit = JobScorer.scoreVacancy(
    { title: 'Backend Engineer', company: 'X', location: 'Riyadh', description: 'Nice to have graphql and svelte.', mustHaveSkills: ['kubernetes', 'kafka'] },
    { targetTitles: ['Backend Engineer'] },
    skills
  );
  assert.ok(mustHit.dimensions.techStackMatch > prefHit.dimensions.techStackMatch);

  // Zero Age Penalty: identical open jobs aged 1, 180, 400, 730 days score identically
  const baseJob = { title: 'Staff Engineer', company: 'Acme', location: 'Riyadh, SA', description: 'Kubernetes AWS Node.js' };
  const scores = [1, 180, 400, 730].map(days => JobScorer.scoreVacancy({ ...baseJob, postedAgeDays: days }, { targetTitles: ['Staff Engineer'] }, ['Kubernetes', 'AWS']).score);
  assert.equal(new Set(scores).size, 1);

  // BM25 funnel keeps 730-day open role and uses 0 tokens
  const funnel = await runBm25Funnel([
    { id: 'old', title: 'مهندس برمجيات', company: 'A', location: 'Riyadh', url: 'https://a.example/1', description: 'Kubernetes microservices', postedAgeDays: 730 },
    { id: 'dup', title: 'مهندس برمجيات', company: 'A', location: 'Riyadh', url: 'https://a.example/1?utm_source=x', description: 'Kubernetes microservices', postedAgeDays: 1 }
  ], { titles: ['Software Engineer'], skills: ['k8s'] });
  assert.equal(funnel.counts.afterDedup, 1);
  assert.equal(funnel.selected[0].job.id, 'old');
  assert.equal(funnel.tokensUsed, 0);
});

test('P1-6/P1-4/P1-8: Eval cache 5-part key, compact JD <=450 tokens, budget cap, zero-PII connectors & benchmark', async () => {
  const k1 = computeEvalCacheKey({ jdText: 'Hello World', profileDigest: 'p1', prefsDigest: 'pr1', rubricVersion: 'r1', modelVersion: 'm1' });
  const k2 = computeEvalCacheKey({ jdText: 'Hello World', profileDigest: 'p2', prefsDigest: 'pr1', rubricVersion: 'r1', modelVersion: 'm1' });
  assert.notEqual(k1.key, k2.key);

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-cache-'));
  try {
    const cache = new EvalCache(tmpWs);
    cache.set(k1.key, { score: 4.5 });
    cache.save();
    const reloaded = new EvalCache(tmpWs);
    assert.equal(reloaded.get(k1.key).value.score, 4.5);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }

  const longJd = 'Equal opportunity employer. '.repeat(80) + '\nRequirements\n- 5+ years Kubernetes experience\n- Strong SQL and Go\nPreferred\n- Experience with Arabic NLP';
  const compact = extractCompactJd({ title: 'Staff Engineer', company: 'Acme', location: 'Riyadh', description: longJd });
  assert.ok(compact.estimatedTokens <= 450, `Expected <=450 tokens, got ${compact.estimatedTokens}`);
  assert.ok(compact.card.spans.length > 0);

  const tracker = new TokenBudgetTracker({ maxUsd: 0.002 });
  assert.throws(() => tracker.assertCanSpend({ usd: 0.005 }), /BUDGET_EXCEEDED/);

  // Connectors disabled by default & enforce zero PII
  const disabled = await runConnectorQuery('serper', { query: 'Staff Engineer' }, { enabled: false });
  assert.equal(disabled.skipped, true);
  assert.throws(() => assertZeroCandidatePii({ query: 'test', dossier: {} }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'jane.doe@example.com' }), /CONNECTOR_PRIVACY_VIOLATION/);
  assert.throws(() => assertZeroCandidatePii({ query: 'Alex Rivera engineer' }, { candidate: { name: 'Alex Rivera' } }), /CONNECTOR_PRIVACY_VIOLATION/);

  // Mocked BYOK search connector enforces spend cap
  const okConn = await runConnectorQuery('serper', { query: 'Staff Engineer Riyadh' }, {
    enabled: true,
    apiKey: 'fake-key',
    budgetTracker: tracker,
    fetchImpl: async () => ({ json: async () => ({ organic: [{ title: 'Staff Eng', link: 'https://boards.greenhouse.io/a/1', snippet: 'K8s' }] }) })
  });
  assert.equal(okConn.ok, true);
  assert.equal(okConn.jobs.length, 1);

  // Verify real benchmark math & thresholds on 64-job corpus
  const bench = await runBenchmark();
  assert.equal(bench.totalTokensBilled, 0);
  assert.equal(bench.queriesRun, 4);
  assert.ok(bench.corpusSize >= 60);
  for (const r of bench.results) {
    assert.ok(r.precisionAt20 >= 0.70, `Expected P@20 >= 0.70 for ${r.queryId}, got ${r.precisionAt20}`);
    assert.ok(r.recallAt50 >= 0.90, `Expected R@50 >= 0.90 for ${r.queryId}, got ${r.recallAt50}`);
  }
});
