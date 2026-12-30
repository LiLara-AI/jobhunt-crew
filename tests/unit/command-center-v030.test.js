'use strict';

/**
 * JobHunt Crew — Round 4 & Command Center v0.3.0 Verification Suite
 *
 * Covers:
 * - portal-discovery: linear O(N) Atom/RSS/Sitemap (< 50ms), linear robots.txt
 *   wildcard prefix matching & 20K stress (< 50ms), SSRF IPv4/IPv6 ranges,
 *   https->http downgrade blocking, cross-origin sensitive header stripping,
 *   per-hop robots.txt re-check, RFC 9309 404 handling & fail-closed on non-404 error,
 *   convertSalary null/empty/overflow rejection.
 * - apply-pack: true allowlist-first pre-fill (missing/unknown/spoofed host emits 0
 *   mappings, selector allowlist, CR/LF/NUL value rejection, blocked patterns).
 * - job-scorer: string postedAgeDays "365", case-sensitive US matching, legal suffix
 *   normalization ("Google LLC", "Meta Platforms"), mega Intern/Senior Product Manager
 *   calibration, NEOM {} === 4.2.
 * - engine: resolveOperatingMode rejects false, "", 123, and invalid strings.
 * - Command Center v0.3.0: DOM containers, 5 added ATS filters, safeUrl XSS guard,
 *   system dark theme, REST /api/settings, /api/coverage, /api/humanize, /api/preview,
 *   version parity, and offline export mobile check.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const {
  convertSalary,
  isSafePublicIp,
  safeFetchPublicUrl,
  matchRobotsPatternLinear,
  isAllowedByRobots,
  extractAtomJobs,
  extractRssJobs,
  extractSitemapUrls,
  discoverCompanyPortal
} = require('../../lib/discovery/portal-discovery');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const {
  JobScorer,
  computeFreshnessSignal,
  resolveCompanyTier,
  calibratedJobLevel
} = require('../../lib/discovery/job-scorer');
const { resolveOperatingMode } = require('../../lib/guardrails/engine');
const { CommandCenterServer } = require('../../lib/command-center/server');
const { exportDashboard, verifyZeroRemoteAssets } = require('../../lib/command-center/exporter');

const repoRoot = path.resolve(__dirname, '../..');

function httpReq(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ============================================================================
// 1. portal-discovery: Linear feed extractors (< 50ms)
// ============================================================================

test('Atom, RSS, and Sitemap extractors run linearly (< 50ms) on pathological inputs', () => {
  const tAtomStart = Date.now();
  const atomOut = extractAtomJobs('<entry>' + '<link href="'.repeat(5000) + '</entry>');
  const atomMs = Date.now() - tAtomStart;
  assert.ok(Array.isArray(atomOut));
  assert.ok(atomMs < 50, `extractAtomJobs took ${atomMs}ms (expected < 50ms)`);

  const tRssStart = Date.now();
  const rssOut = extractRssJobs('<item '.repeat(20000));
  const rssMs = Date.now() - tRssStart;
  assert.equal(rssOut.length, 0);
  assert.ok(rssMs < 50, `extractRssJobs took ${rssMs}ms (expected < 50ms)`);

  const tSmStart = Date.now();
  const smOut = extractSitemapUrls('<url '.repeat(20000));
  const smMs = Date.now() - tSmStart;
  assert.equal(smOut.length, 0);
  assert.ok(smMs < 50, `extractSitemapUrls took ${smMs}ms (expected < 50ms)`);

  // Happy-path parsing with CDATA, entities, and single-quoted href
  const validAtom = extractAtomJobs(
    '<feed><entry><title><![CDATA[Lead & Staff]]></title><link rel="alternate" href=\'https://example.org/jobs/9?a=1&amp;b=2\'/><summary>Role desc</summary></entry></feed>'
  );
  assert.equal(validAtom.length, 1);
  assert.equal(validAtom[0].title, 'Lead & Staff');
  assert.equal(validAtom[0].url, 'https://example.org/jobs/9?a=1&b=2');
});

// ============================================================================
// 2. portal-discovery: Linear robots.txt wildcard matching (< 50ms)
// ============================================================================

test('robots.txt wildcard rules enforce prefix matching and run in linear time (< 50ms)', () => {
  const rules = [
    'User-agent: *',
    'Disallow: /*?',
    'Disallow: /*.php',
    'Disallow: /*/apply',
    'Allow: /careers/public$'
  ].join('\n');

  assert.equal(isAllowedByRobots(rules, '/jobs?page=2'), false, '/*? must block /jobs?page=2');
  assert.equal(isAllowedByRobots(rules, '/index.php?x=1'), false, '/*.php must block /index.php?x=1');
  assert.equal(isAllowedByRobots(rules, '/jobs/1/apply/form'), false, '/*/apply must block /jobs/1/apply/form');
  assert.equal(isAllowedByRobots(rules, '/careers/public'), true, '$ anchor allows exact match');
  assert.equal(isAllowedByRobots(rules, '/careers/open/123'), true, 'unmatched path remains allowed');

  const t0 = Date.now();
  const hit = matchRobotsPatternLinear('*' + 'a'.repeat(20000) + 'b', 'a'.repeat(40000));
  const elapsed = Date.now() - t0;
  assert.equal(hit, false);
  assert.ok(elapsed < 50, `matchRobotsPatternLinear took ${elapsed}ms (expected < 50ms)`);
});

// ============================================================================
// 3. portal-discovery: SSRF IPv4/IPv6, redirects, header stripping & robots
// ============================================================================

test('SSRF guards block reserved IPv4/IPv6, https->http downgrade, strip cross-origin auth headers, and re-check robots', async () => {
  // IPv4 special-purpose ranges
  for (const ip of ['192.0.0.1', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '10.0.0.1', '127.0.0.1', '169.254.169.254']) {
    assert.equal(isSafePublicIp(ip), false, `IPv4 ${ip} must be blocked`);
  }
  // IPv6 special-purpose ranges
  for (const ip of ['2002::1', '64:ff9b::1', '64:ff9b:1::1', 'fec0::1', 'fc00::1', 'fe80::1', 'ff00::1', '::1', '::', '::ffff:127.0.0.1', '2001:db8::1']) {
    assert.equal(isSafePublicIp(ip), false, `IPv6 ${ip} must be blocked`);
  }
  assert.equal(isSafePublicIp('8.8.8.8'), true);
  assert.equal(isSafePublicIp('2606:4700:4700::1111'), true);

  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // Block https -> http downgrade
  await assert.rejects(
    safeFetchPublicUrl('https://start.example.org/jobs', {
      lookupFn: pubLookup,
      requestFn: async () => ({ statusCode: 302, headers: { location: 'http://start.example.org/jobs' }, body: '' })
    }),
    /downgrade/i
  );

  // Strip sensitive headers on cross-origin redirect
  let seenHeadersSecond = null;
  const xOrigin = await safeFetchPublicUrl('https://a.example.org/jobs', {
    lookupFn: pubLookup,
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'X-Session-Token': 'tok', Accept: 'text/html' },
    requestFn: async (parsed, _rec, opts) => {
      if (parsed.origin === 'https://a.example.org') {
        return { statusCode: 302, headers: { location: 'https://b.example.org/careers' }, body: '' };
      }
      seenHeadersSecond = opts.headers;
      return { statusCode: 200, headers: {}, body: 'ok' };
    }
  });
  assert.equal(xOrigin.statusCode, 200);
  assert.equal(seenHeadersSecond.Authorization, undefined);
  assert.equal(seenHeadersSecond.Cookie, undefined);
  assert.equal(seenHeadersSecond['X-Session-Token'], undefined);
  assert.equal(seenHeadersSecond.Accept, 'text/html');

  // Redirect hop blocked by destination robots.txt
  const redirectRobots = await discoverCompanyPortal('https://a.example.org/jobs', {
    lookupFn: pubLookup,
    requestFn: async (parsed) => {
      if (parsed.origin === 'https://a.example.org' && parsed.pathname === '/robots.txt') {
        return { statusCode: 404, headers: {}, body: '' }; // RFC 9309: 404 = allowed
      }
      if (parsed.origin === 'https://a.example.org') {
        return { statusCode: 302, headers: { location: 'https://b.example.org/private/jobs' }, body: '' };
      }
      if (parsed.origin === 'https://b.example.org' && parsed.pathname === '/robots.txt') {
        return { statusCode: 200, headers: {}, body: 'User-agent: *\nDisallow: /private/' };
      }
      throw new Error('Should never fetch disallowed redirect target');
    }
  });
  assert.equal(redirectRobots.robotsAllowed, false);
  assert.equal(redirectRobots.jobs.length, 0);

  // Robots fetch non-404 error fails closed (skips target page fetch)
  let targetFetchedOnErr = false;
  const failClosed = await discoverCompanyPortal('https://err.example.org/careers', {
    lookupFn: pubLookup,
    requestFn: async (parsed) => {
      if (parsed.pathname === '/robots.txt') {
        return { statusCode: 503, headers: {}, body: 'Service Unavailable' };
      }
      targetFetchedOnErr = true;
      return { statusCode: 200, headers: {}, body: '<html></html>' };
    }
  });
  assert.equal(failClosed.robotsAllowed, false);
  assert.equal(targetFetchedOnErr, false);
});

// ============================================================================
// 4. convertSalary null / empty / non-numeric / overflow rejection
// ============================================================================

test('convertSalary rejects null, undefined, empty strings, booleans, and overflow', () => {
  assert.equal(convertSalary(null, 'USD', 'SAR'), null);
  assert.equal(convertSalary(undefined, 'USD', 'SAR'), null);
  assert.equal(convertSalary('', 'USD', 'SAR'), null);
  assert.equal(convertSalary('   ', 'USD', 'SAR'), null);
  assert.equal(convertSalary(true, 'USD', 'SAR'), null);
  assert.equal(convertSalary([], 'USD', 'SAR'), null);
  assert.equal(convertSalary(NaN, 'USD', 'SAR'), null);
  assert.equal(convertSalary(Infinity, 'USD', 'SAR'), null);
  assert.equal(convertSalary(Number.MAX_VALUE, 'USD', 'SAR'), null);
  assert.equal(convertSalary(0, 'USD', 'SAR'), 0);
  assert.equal(convertSalary(1000, 'USD', 'SAR'), 3750);
});

// ============================================================================
// 5. apply-pack: true allowlist-first pre-fill & injection guards
// ============================================================================

test('apply-pack enforces strict allowlist-first pre-fill and rejects unsafe URLs, selectors, and control chars', () => {
  const dossier = {
    candidate: { name: 'Sara Ali', email: 'sara@example.org', phone: '+966500000001', workAuthorization: 'Authorized', noticePeriodDays: 30 },
    claims: []
  };

  // Missing job.url -> ZERO automated fieldMappings, never fabricates careers.example.org
  const missingPlan = ApplyPackGenerator.buildPreFillPlan({ id: 'm1', company: 'Acme' }, dossier);
  assert.equal(missingPlan.fieldMappings.length, 0);
  assert.notEqual(missingPlan.targetUrl, 'https://careers.example.org');
  assert.ok(missingPlan.skippedFields.length >= 4);

  // Spoofed host suffix -> ZERO automated fieldMappings
  const spoofPlan = ApplyPackGenerator.buildPreFillPlan(
    { id: 's1', company: 'Spoof', url: 'https://greenhouse.io.evil.com/acme/jobs/1' },
    dossier
  );
  assert.equal(spoofPlan.fieldMappings.length, 0);

  // Direct validateSafetyGate rejections
  const blockedSelectors = [
    '#apply',
    'button[class="apply-now"]',
    'input#otp_code',
    'input[name=pwd]',
    'select#eeo_race',
    'input[name=website]',
    'input[name=ssn]',
    'input[name="unapproved_field"]'
  ];
  for (const selector of blockedSelectors) {
    assert.throws(() => ApplyPackGenerator.validateSafetyGate({
      targetUrl: 'https://boards.greenhouse.io/acme/jobs/1',
      safetyGate: { status: 'ready-to-submit' },
      fieldMappings: [{ selector, value: 'ok', type: 'text' }]
    }), /SAFETY_GATE_VIOLATION/, `Selector ${selector} must be rejected`);
  }

  // Control character injection (\r, \n, \0) rejected
  for (const badVal of ['hello\nworld', 'hello\rworld', 'hello\0world']) {
    assert.throws(() => ApplyPackGenerator.validateSafetyGate({
      targetUrl: 'https://boards.greenhouse.io/acme/jobs/1',
      safetyGate: { status: 'ready-to-submit' },
      fieldMappings: [{ selector: 'input#first_name', value: badVal, type: 'text' }]
    }), /SAFETY_GATE_VIOLATION/, 'Control chars must be rejected');
  }
});

// ============================================================================
// 6. job-scorer: age string, case-sensitive US, legal suffixes, calibration
// ============================================================================

test('job-scorer handles string postedAgeDays, case-sensitive US, legal suffixes, and mega calibration', () => {
  assert.deepEqual(computeFreshnessSignal('365', true), { freshnessSignal: 'open', freshnessBoost: 0 });
  const aged = JobScorer.scoreVacancy({ title: 'Engineer', company: 'Co', location: 'Riyadh', postedAgeDays: '365' }, {});
  assert.equal(aged.freshnessSignal, 'open');
  assert.equal(aged.freshnessBoost, 0);

  // Case-sensitive US country code
  const lagos = JobScorer.scoreVacancy(
    { title: 'Engineer', company: 'Co', location: 'Join us in Lagos' },
    { targetTitles: ['Engineer'], targetCountries: ['US'] }
  );
  assert.equal(lagos.dimensions.locationMatch, 1.0);

  const austin = JobScorer.scoreVacancy(
    { title: 'Engineer', company: 'Co', location: 'Austin, US' },
    { targetTitles: ['Engineer'], targetCountries: ['US'] }
  );
  assert.equal(austin.dimensions.locationMatch, 3.5);

  // Legal suffix normalization
  assert.equal(resolveCompanyTier({ company: 'Google LLC' }), 'mega');
  assert.equal(resolveCompanyTier({ company: 'Meta Platforms' }), 'mega');
  assert.equal(calibratedJobLevel('Intern', 'mega'), 0);
  assert.equal(calibratedJobLevel('Senior Product Manager', 'mega'), 4);
  assert.equal(calibratedJobLevel('Senior Manager', 'mega'), 4);

  // Preserve NEOM {} baseline score
  assert.equal(JobScorer.scoreVacancy({ title: 'Principal Engineer', company: 'NEOM' }, {}).score, 4.2);
});

// ============================================================================
// 7. resolveOperatingMode rejects invalid/falsy non-undefined values
// ============================================================================

test('resolveOperatingMode defaults only on undefined/null and rejects false, empty string, and numbers', () => {
  assert.equal(resolveOperatingMode(undefined).id, 'tailor-then-approve');
  assert.equal(resolveOperatingMode(null).id, 'tailor-then-approve');
  for (const bad of [false, '', '   ', 123, {}, 'auto-submit']) {
    assert.throws(() => resolveOperatingMode(bad), /GUARDRAIL_VIOLATION/);
  }
});

// ============================================================================
// 8. Command Center v0.3.0 UI assets, REST endpoints & export parity
// ============================================================================

test('Command Center v0.3.0 assets include required containers, 5 ATS filters, XSS guard, dark mode, and mobile rules', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'lib/command-center/public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(repoRoot, 'lib/command-center/public/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(repoRoot, 'lib/command-center/public/styles.css'), 'utf8');

  assert.ok(html.includes(`v${require('../../package.json').version}</span>`));;
  for (const id of ['funnel-container', 'profile-sync-container', 'offline-banner', 'operating-mode-select', 'global-coverage-container']) {
    assert.ok(html.includes(`id="${id}"`), `Missing #${id}`);
  }
  for (const ats of ['workable', 'recruitee', 'teamtailor', 'breezy', 'bamboohr']) {
    assert.ok(html.includes(`value="${ats}"`), `Missing ATS filter ${ats}`);
  }
  assert.equal(/\bToday\b/i.test(html), false);
  const legacyPrefix = 'window.' + 'Q_';
  assert.equal(html.includes(legacyPrefix), false);
  assert.equal(appJs.includes(legacyPrefix), false);
  assert.ok(appJs.includes('function safeUrl('));
  assert.ok(appJs.includes('rel="noopener noreferrer"'));
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(css.includes('[data-theme="system"]'));
  assert.ok(css.includes('@media (max-width: 768px)'));
});

test('Command Center v0.3.0 server serves /api/settings, /api/coverage, /api/humanize, /api/preview and exports cleanly', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-v030-cc-'));
  fs.mkdirSync(path.join(ws, '.crew'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'dossier.json'),
    JSON.stringify({
      candidate: { name: 'Nadia Saleh', currentTitle: 'Staff Software Engineer', email: 'nadia@example.org' },
      employers: [{ id: 'e1', name: 'CloudCo', startYear: 2022, isCurrent: true, title: 'Staff Software Engineer' }],
      claims: [{ id: 'C-01', employerId: 'e1', category: 'eng', text: 'Reduced p99 latency by 40%', status: 'VERIFIED' }]
    }),
    'utf8'
  );

  const token = 'v030-test-token-123456';
  const server = new CommandCenterServer({ workspaceDir: ws, port: 0, token });
  await server.start();
  const baseUrl = server.getBaseUrl();
  const headers = { 'X-Session-Token': token, 'Content-Type': 'application/json' };

  try {
    // Settings GET/POST
    const sGet = await httpReq(`${baseUrl}/api/settings`, { headers });
    assert.equal(sGet.statusCode, 200);
    assert.equal(JSON.parse(sGet.body).operatingMode, 'tailor-then-approve');

    const sBad = await httpReq(`${baseUrl}/api/settings`, {
      method: 'POST', headers, body: JSON.stringify({ operatingMode: false })
    });
    assert.equal(sBad.statusCode, 400);

    const sPost = await httpReq(`${baseUrl}/api/settings`, {
      method: 'POST', headers, body: JSON.stringify({ operatingMode: 'discover-then-pick' })
    });
    assert.equal(sPost.statusCode, 200);
    assert.equal(JSON.parse(sPost.body).operatingMode, 'discover-then-pick');

    // Coverage endpoint (21 countries + 5 public APIs)
    const cov = await httpReq(`${baseUrl}/api/coverage`, { headers });
    assert.equal(cov.statusCode, 200);
    const covJson = JSON.parse(cov.body);
    assert.equal(covJson.countryCount, 21);
    assert.equal(covJson.apiCount, 5);

    // Humanize endpoint
    const hum = await httpReq(`${baseUrl}/api/humanize`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Spearheaded synergy across teams to leverage robust solutions.' })
    });
    assert.equal(hum.statusCode, 200);
    assert.ok(JSON.parse(hum.body).issueCount >= 1);

    // Preview endpoint (html, txt, docx, pdf)
    for (const format of ['txt', 'html', 'docx', 'pdf']) {
      const prev = await httpReq(`${baseUrl}/api/preview`, {
        method: 'POST', headers, body: JSON.stringify({ template: 'jake-engineering', format })
      });
      assert.equal(prev.statusCode, 200, `Preview failed for ${format}`);
      const pj = JSON.parse(prev.body);
      assert.equal(pj.format, format);
      assert.ok(pj.sizeBytes > 0);
    }

    // Export security check
    const exp = await exportDashboard({ workspace: ws });
    assert.equal(verifyZeroRemoteAssets(exp.html), true);
    assert.equal(exp.dashboard.globalCoverage.countryCount, 21);
    assert.equal(exp.dashboard.globalCoverage.apiCount, 5);
  } finally {
    await server.stop();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
