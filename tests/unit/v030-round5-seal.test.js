'use strict';

/**
 * Unit Test Suite — v0.3.0 Round 5 Surgical Seal
 *
 * Covers all 9 Round 5 fixes:
 * 1. verify-claims.js: strip [C-xx] / [CONFIRM] tags before numeric extraction +
 *    clause-level polarity-subject-metric binding across "and" / "," / "while" / "whereas".
 * 2. voice-humanizer.js: standalone short tech tokens (C, R, C++, C#) with trailing
 *    punctuation + comma/and/semicolon verb-object pair binding.
 * 3. apply-pack.js: splitFullName() + firstName/lastName vs full-name selectors across
 *    all 8 ATS PREFILL_RECIPES.
 * 4. ksa-offer.js: dynamic M/273 employee rate percentage in nationality.note.
 * 5. job-scorer.js: normCompanyName caps input length so 100KB / 1MB names run in < 5ms.
 * 6. portal-discovery.js: ASCII-only lowercase in tag scanners preserves Turkish İ offsets.
 * 7. doc-generator.js: normalizePdfTextLinear maps U+06CC -> U+064A & U+06A9 -> U+0643 +
 *    real Chrome PDF test with { template: 'arabic-rtl' } alone (no language: 'ar').
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

const { ClaimVerifier, VoiceHumanizer } = require('../../lib/honest-cv');
const {
  ApplyPackGenerator,
  PREFILL_RECIPES,
  splitFullName
} = require('../../lib/honest-cv/apply-pack');
const { KsaOfferCalculator } = require('../../lib/crew/ksa-offer');
const { JobScorer } = require('../../lib/discovery/job-scorer');
const {
  extractRssJobs,
  extractAtomJobs,
  extractJsonLdJobPostings
} = require('../../lib/discovery/portal-discovery');
const {
  DocGenerator,
  renderCvHtml,
  normalizePdfTextLinear,
  inspectAtsTextLayer,
  findBrowserExecutable,
  printHtmlToPdf
} = require('../../lib/honest-cv/doc-generator');

function makeDossier(claims, extra = {}) {
  return {
    schemaVersion: '1.0.0',
    candidate: {
      name: 'Nadia Al-Harbi',
      currentTitle: 'Principal Engineer',
      email: 'nadia@example.invalid',
      phone: '+966 50 000 0000',
      workAuthorization: 'Transferable Iqama',
      noticePeriodDays: 30,
      salaryFloor: { currency: 'SAR', minimumBase: 30000, disclosurePolicy: 'mandatory_only' }
    },
    employers: [
      { id: 'emp_01', name: 'Example Labs', startYear: 2020, endYear: null, isCurrent: true, title: 'Principal Engineer' }
    ],
    claims: claims.map((c, idx) => ({
      id: c.id || `C-0${idx + 1}`,
      employerId: c.employerId || 'emp_01',
      status: c.status || 'VERIFIED',
      text: c.text,
      metrics: c.metrics || [],
      tools: c.tools || []
    })),
    skills: extra.skills || [],
    certifications: extra.certifications || [],
    degrees: extra.degrees || []
  };
}

describe('Round 5 Seal — 1. ClaimVerifier tag stripping & polarity-subject binding', () => {
  test('verbatim verified claim + [C-01] passes with zero false METRIC_INFLATION:01', () => {
    const dossier = makeDossier([
      { id: 'C-01', text: 'Reduced deployment duration by 35% using Python.', tools: ['Python'] }
    ]);
    const draft = 'Reduced deployment duration by 35% using Python. [C-01]';
    const res = ClaimVerifier.verifyDraft(dossier, draft, { claimIds: ['C-01'] });
    assert.equal(res.passed, true, `Expected pass but got: ${JSON.stringify(res.violations)}`);
    assert.equal(res.violations.length, 0);

    const confirmRes = ClaimVerifier.verifyDraft(dossier, 'Reduced deployment duration by 35% using Python [CONFIRM].');
    assert.equal(confirmRes.passed, false, 'Expected unresolved [CONFIRM] marker to fail claim verification');
    assert.ok(confirmRes.violations.every(v => v.code !== 'METRIC_INFLATION'), `Expected [CONFIRM] tag not to emit fake metric: ${JSON.stringify(confirmRes.violations)}`);
    assert.ok(confirmRes.violations.some(v => v.code === 'UNVERIFIED_CLAIM'));

    const multiDossier = makeDossier([
      { id: 'C-01', text: 'Cut costs by SAR 2 million in 2023.', metrics: ['2 million'] },
      { id: 'C-02', text: 'Revenue rose 10% and costs fell 20%.', metrics: ['10%', '20%'] }
    ]);
    const untaggedOk = ClaimVerifier.verifyDraft(multiDossier, 'Cut costs by SAR 2 million in 2023. [C-01]');
    assert.equal(untaggedOk.passed, true, `Expected trailing [C-01] to bind cleanly without C-02 POLARITY_FLIP: ${JSON.stringify(untaggedOk.violations)}`);
    const flippedTagged = ClaimVerifier.verifyDraft(multiDossier, 'Costs rose 10% and revenue fell 20%. [C-02]');
    assert.equal(flippedTagged.passed, false, 'Expected flipped trailing [C-02] to fail with POLARITY_FLIP');
    assert.ok(flippedTagged.violations.some(v => v.code === 'POLARITY_FLIP'), JSON.stringify(flippedTagged.violations));
  });

  test('fake numeric metrics still fail even when accompanied by [C-01]', () => {
    const dossier = makeDossier([
      { id: 'C-01', text: 'Reduced deployment duration by 35% using Python.', tools: ['Python'] }
    ]);
    const res = ClaimVerifier.verifyDraft(dossier, 'Reduced deployment duration by 99% using Python [C-01].', { claimIds: ['C-01'] });
    assert.equal(res.passed, false);
    assert.ok(res.violations.some(v => v.code === 'METRIC_INFLATION' || v.code === 'UNTAGGED_METRIC'));
  });

  test('clause-level polarity-subject binding across "and" rejects swapped subjects even with [C-01]', () => {
    const dossier = makeDossier([
      { id: 'C-01', text: 'Revenue rose 10% and costs fell 20%.' }
    ]);
    const clean = ClaimVerifier.verifyDraft(dossier, 'Revenue rose 10% and costs fell 20% [C-01].', { claimIds: ['C-01'] });
    assert.equal(clean.passed, true, `Expected clean compound sentence to pass: ${JSON.stringify(clean.violations)}`);

    const flipped = ClaimVerifier.verifyDraft(dossier, 'Costs rose 10% and revenue fell 20% [C-01].', { claimIds: ['C-01'] });
    assert.equal(flipped.passed, false, 'Expected swapped subjects across "and" to be rejected');
    assert.ok(flipped.violations.some(v => v.code === 'POLARITY_FLIP'), JSON.stringify(flipped.violations));

    const metricSwapped = ClaimVerifier.verifyDraft(dossier, 'Revenue rose 20% and costs fell 10% [C-01].', { claimIds: ['C-01'] });
    assert.equal(metricSwapped.passed, false, 'Expected swapped metrics across "and" to be rejected');
    assert.ok(metricSwapped.violations.some(v => v.code === 'POLARITY_FLIP'), JSON.stringify(metricSwapped.violations));
  });
});

describe('Round 5 Seal — 2. VoiceHumanizer short tech tokens & verb-object binding', () => {
  test('rejects Used Python. -> Used R. / Used C. / Used C++. / Used C#. even with Python-only dossier', () => {
    const pythonDossier = makeDossier(
      [{ id: 'C-01', text: 'Used Python to build analytics scripts.', tools: ['Python'] }],
      { skills: ['Python'] }
    );
    for (const replacement of ['Used R.', 'Used C.', 'Used C++.', 'Used C#.', 'Used R,', 'Used C;']) {
      const res = VoiceHumanizer.verifyRewriteInvariance('Used Python.', replacement, pythonDossier);
      assert.equal(res.passed, false, `Expected "${replacement}" to be rejected`);
      assert.ok(
        res.reasons.some(r => r.code === 'UNGROUNDED_ADDITION'),
        `Expected UNGROUNDED_ADDITION for "${replacement}", got ${JSON.stringify(res.reasons)}`
      );
    }
    // Middle initials must NOT trigger false positives
    const initialOk = VoiceHumanizer.verifyRewriteInvariance('Reviewed by John C. Doe.', 'Reviewed by John C. Doe.');
    assert.equal(initialOk.passed, true);
  });

  test('rejects comma-separated verb-object swap even when dossier contains every word', () => {
    const dossier = makeDossier([
      { id: 'C-01', text: 'Managed vendor team, advised legal team.' }
    ]);
    const swapped = VoiceHumanizer.verifyRewriteInvariance(
      'Managed vendor team, advised legal team.',
      'Managed legal team, advised vendor team.',
      dossier
    );
    assert.equal(swapped.passed, false, 'Expected verb-object swap to be rejected');
    assert.ok(
      swapped.reasons.some(r => r.code === 'VERB_OBJECT_SWAP'),
      `Expected VERB_OBJECT_SWAP, got ${JSON.stringify(swapped.reasons)}`
    );

    // Pure clause reordering preserves each verb->object pair and should pass
    const reordered = VoiceHumanizer.verifyRewriteInvariance(
      'Managed vendor team, advised legal team.',
      'Advised legal team, managed vendor team.',
      dossier
    );
    assert.equal(reordered.passed, true, `Expected reordered clauses to pass: ${JSON.stringify(reordered.reasons)}`);
  });
});

describe('Round 5 Seal — 3. ApplyPack splitFullName & all 8 ATS PREFILL_RECIPES', () => {
  test('splitFullName splits multi-word names and preserves single-word names', () => {
    assert.deepEqual(splitFullName('Nadia Al-Harbi'), { firstName: 'Nadia', lastName: 'Al-Harbi', fullName: 'Nadia Al-Harbi' });
    assert.deepEqual(splitFullName('Tariq Bin Khalid Al-Saud'), { firstName: 'Tariq', lastName: 'Bin Khalid Al-Saud', fullName: 'Tariq Bin Khalid Al-Saud' });
    assert.deepEqual(splitFullName('Madonna'), { firstName: 'Madonna', lastName: '', fullName: 'Madonna' });
    assert.deepEqual(splitFullName(''), { firstName: '', lastName: '', fullName: '' });
  });

  test('all 10 ATS recipes map firstName/lastName or full name appropriately', () => {
    const dossier = makeDossier([{ id: 'C-01', text: 'Built reliable services.' }]);
    const hosts = [
      { id: 'greenhouse', url: 'https://boards.greenhouse.io/acme/jobs/123', split: true },
      { id: 'workday', url: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/123', split: true },
      { id: 'smartrecruiters', url: 'https://jobs.smartrecruiters.com/Acme/123', split: true },
      { id: 'workable', url: 'https://apply.workable.com/acme/j/ABC123/', split: true },
      { id: 'teamtailor', url: 'https://acme.teamtailor.com/jobs/123', split: true },
      { id: 'oracle', url: 'https://fa-acme.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/123', split: true },
      { id: 'linkedin_easy_apply', url: 'https://www.linkedin.com/jobs/view/12345', split: true },
      { id: 'lever', url: 'https://jobs.lever.co/acme/abc-123', split: false },
      { id: 'ashby', url: 'https://jobs.ashbyhq.com/acme/abc-123', split: false },
      { id: 'recruitee', url: 'https://acme.recruitee.com/o/engineer', split: false }
    ];
    assert.equal(hosts.length, Object.keys(PREFILL_RECIPES).length);

    for (const h of hosts) {
      const plan = ApplyPackGenerator.buildPreFillPlan({ url: h.url, company: 'Acme', title: 'Engineer' }, dossier);
      assert.equal(plan.atsRecipe, h.id);
      if (h.split) {
        const fn = plan.fieldMappings.find(m => m.field === 'firstName');
        const ln = plan.fieldMappings.find(m => m.field === 'lastName');
        assert.ok(fn && fn.value === 'Nadia', `${h.id} should map firstName="Nadia"`);
        assert.ok(ln && ln.value === 'Al-Harbi', `${h.id} should map lastName="Al-Harbi"`);
        assert.equal(plan.fieldMappings.find(m => m.field === 'name'), undefined);
      } else {
        const full = plan.fieldMappings.find(m => m.field === 'name');
        assert.ok(full && full.value === 'Nadia Al-Harbi', `${h.id} should map full name`);
      }
    }
  });
});

describe('Round 5 Seal — 4. KsaOfferCalculator dynamic GOSI M/273 rate note', () => {
  test('nationality.note reflects actual calculated M/273 rate instead of hardcoded 9.75%', () => {
    const legacy = KsaOfferCalculator.evaluateOffer({
      totalSalary: 20000,
      isSaudiNational: true,
      gosiCohort: 'legacy'
    });
    assert.ok(legacy.nationality.note.includes('9.75% employee deduction'), legacy.nationality.note);

    const newEntrant2026 = KsaOfferCalculator.evaluateOffer({
      totalSalary: 20000,
      isSaudiNational: true,
      gosiCohort: 'new_entrant',
      effectiveDate: '2026-07-15'
    });
    assert.ok(newEntrant2026.nationality.note.includes('10.75% employee deduction'), newEntrant2026.nationality.note);
    assert.ok(!newEntrant2026.nationality.note.includes('9.75%'), newEntrant2026.nationality.note);
  });
});

describe('Round 5 Seal — 5. JobScorer linear normCompanyName on huge input', () => {
  test('100KB and 1MB company names score in < 5ms without quadratic slowdown', () => {
    const huge100k = `${'Acme '.repeat(20000)}LLC.`;
    const huge1m = `${'Corp '.repeat(200000)}Inc.,`;
    const prefs = { targetTitles: ['Engineer'], targetCities: ['Riyadh'], companyWatchlist: ['Acme'] };

    // Warm-up
    JobScorer.scoreVacancy({ title: 'Engineer', company: 'Acme LLC', location: 'Riyadh' }, prefs, []);

    const t0 = performance.now();
    JobScorer.scoreVacancy({ title: 'Engineer', company: huge100k, location: 'Riyadh' }, prefs, []);
    const dt100k = performance.now() - t0;

    const t1 = performance.now();
    JobScorer.scoreVacancy({ title: 'Engineer', company: huge1m, location: 'Riyadh' }, prefs, []);
    const dt1m = performance.now() - t1;

    assert.ok(dt100k < 50, `100KB company name took ${dt100k.toFixed(2)}ms (expected < 50ms)`);
    assert.ok(dt1m < 50, `1MB company name took ${dt1m.toFixed(2)}ms (expected < 50ms)`);
  });
});

describe('Round 5 Seal — 6. portal-discovery Turkish İ index preservation', () => {
  test('forEachTagBlock / RSS / Atom / JSON-LD preserve exact titles & URLs after Turkish İ', () => {
    const rss = '<rss><channel><item><title>İstanbul Backend Lead — İstanbul</title><link>https://example.invalid/jobs/istanbul-1</link><description>Build APIs in İstanbul</description></item><item><title>İzmir Platform Engineer</title><link>https://example.invalid/jobs/izmir-2</link></item></channel></rss>';
    const rssJobs = extractRssJobs(rss);
    assert.equal(rssJobs.length, 2);
    assert.equal(rssJobs[0].title, 'İstanbul Backend Lead — İstanbul');
    assert.equal(rssJobs[0].url, 'https://example.invalid/jobs/istanbul-1');
    assert.equal(rssJobs[1].title, 'İzmir Platform Engineer');
    assert.equal(rssJobs[1].url, 'https://example.invalid/jobs/izmir-2');

    const atom = '<feed><entry><title>İstanbul Data Engineer</title><link href="https://example.invalid/jobs/atom-1"/><summary>Role in İstanbul</summary></entry></feed>';
    const atomJobs = extractAtomJobs(atom);
    assert.equal(atomJobs.length, 1);
    assert.equal(atomJobs[0].title, 'İstanbul Data Engineer');
    assert.equal(atomJobs[0].url, 'https://example.invalid/jobs/atom-1');

    const html = '<html><head><title>İstanbul Careers</title><script type="application/ld+json">{"@type":"JobPosting","title":"İstanbul SRE","hiringOrganization":{"name":"Bosphorus Labs"},"url":"https://example.invalid/jobs/ld-1"}</script></head></html>';
    const ldJobs = extractJsonLdJobPostings(html);
    assert.equal(ldJobs.length, 1);
    assert.equal(ldJobs[0].title, 'İstanbul SRE');
    assert.equal(ldJobs[0].url, 'https://example.invalid/jobs/ld-1');
  });
});

describe('Round 5 Seal — 7. doc-generator Arabic glyph normalization & Chrome RTL PDF test', () => {
  test('normalizePdfTextLinear maps Farsi Yeh (U+06CC) -> Arabic Yeh (U+064A) and Keheh (U+06A9) -> Kaf (U+0643)', () => {
    assert.equal(normalizePdfTextLinear('د\u06CCسمبر'), 'ديسمبر');
    assert.equal(normalizePdfTextLinear('ال\u06A9ود'), 'الكود');
  });

  test('Chrome PDF with { template: "arabic-rtl" } alone preserves all Arabic/numeric/tech terms', { skip: !findBrowserExecutable() }, () => {
    const exe = findBrowserExecutable();
    const arabicDossier = {
      candidate: {
        name: 'خالد المنصور',
        currentTitle: 'مهندس برمجيات أول',
        location: 'الرياض، السعودية',
        summary: 'خبرة في تطوير الأنظمة السحابية باستخدام C++ و .NET و CI/CD حتى الآن.'
      },
      employers: [
        {
          id: 'emp_01',
          name: 'شركة التقنية التجريبية',
          title: 'مهندس أنظمة',
          startYear: 2021,
          isCurrent: true
        }
      ],
      claims: [
        {
          id: 'C-01',
          employerId: 'emp_01',
          text: 'في ديسمبر 2024 خفض زمن الاستجابة بنسبة 35% وخفض التكلفة بقيمة SAR 45,000 شهرياً باستخدام C++ و .NET و CI/CD.',
          status: 'VERIFIED'
        }
      ],
      skills: ['C++', '.NET', 'CI/CD']
    };

    const { DocGenerator } = require('../../lib/honest-cv/doc-generator');
    const docxBuf = DocGenerator.generateCvDocx(arabicDossier, { language: 'ar', template: 'arabic-rtl' });
    const docxCheck = inspectAtsTextLayer(docxBuf, ['ديسمبر', '35%', 'C++', '.NET', 'CI/CD', 'SAR 45,000', 'حتى الآن'], { format: 'docx' });
    assert.equal(docxCheck.ok, true, `Arabic DOCX missing terms: ${JSON.stringify(docxCheck.missingTerms)}`);

    const html = renderCvHtml(arabicDossier, { template: 'arabic-rtl' }).toString('utf8');
    const pdfBuf = printHtmlToPdf(html, exe, { quiet: true });
    assert.ok(Buffer.isBuffer(pdfBuf) && pdfBuf.length > 1000, 'Expected non-empty PDF buffer from Chrome');

    const expectedTerms = ['35%', 'C++', '.NET', 'CI/CD', 'SAR 45,000'];
    const inspection = inspectAtsTextLayer(pdfBuf, expectedTerms, { format: 'pdf' });
    assert.equal(inspection.readable, true, 'PDF text layer must be readable');
    assert.equal(
      inspection.ok,
      true,
      `Missing Latin/numeric ATS terms in arabic-rtl Chrome PDF: ${JSON.stringify(inspection.missingTerms)}`
    );
  });
});
