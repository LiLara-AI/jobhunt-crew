'use strict';

/**
 * Unit Test Suite — CV Visual Templates, Arabic RTL, ATS Simulator,
 * O(N) Text-Layer Verification & Adversarial Hardening Probes
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const {
  DocGenerator,
  CV_TEMPLATES,
  TEMPLATE_ALIASES,
  listCvTemplates,
  resolveTemplate,
  recommendTemplate,
  renderPlainTextAts,
  inspectAtsTextLayer,
  normalizePdfTextLinear,
  findBrowserExecutable,
  VoiceHumanizer,
  ClaimVerifier,
  extractEntities,
  stripContactPrefix,
  parseMarkdownRoleHeader
} = require('../../lib/honest-cv');
const { KsaOfferCalculator } = require('../../lib/crew/ksa-offer');
const { McpServer } = require('../../lib/mcp/server');

const CLI = path.resolve(__dirname, '../../bin/crew.js');

function readDocxEntry(zipBuf, entryName) {
  let off = 0;
  while (off + 30 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(off + 8);
    const compSize = zipBuf.readUInt32LE(off + 18);
    const nameLen = zipBuf.readUInt16LE(off + 26);
    const extraLen = zipBuf.readUInt16LE(off + 28);
    const name = zipBuf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const start = off + 30 + nameLen + extraLen;
    if (name === entryName) {
      const payload = zipBuf.subarray(start, start + compSize);
      return (method === 8 ? zlib.inflateRawSync(payload) : payload).toString('utf8');
    }
    off = start + compSize;
  }
  throw new Error(`${entryName} not found in DOCX`);
}

const PPR_ORDER = ['pStyle', 'keepNext', 'keepLines', 'pBdr', 'shd', 'tabs', 'bidi', 'spacing', 'ind', 'jc', 'outlineLvl'];

function assertEcmaPPrOrder(xml) {
  for (const m of xml.matchAll(/<w:pPr>([\s\S]*?)<\/w:pPr>/g)) {
    const tags = [...m[1].matchAll(/<w:([A-Za-z]+)(?=[\s/>])/g)].map(t => t[1]);
    // Only check direct child elements in PPR_ORDER
    let lastIdx = -1;
    for (const tag of tags) {
      const idx = PPR_ORDER.indexOf(tag);
      if (idx === -1) continue;
      assert.ok(idx >= lastIdx, `ECMA-376 <w:pPr> order violation: "${tag}" appeared after "${PPR_ORDER[lastIdx]}" in ${m[1]}`);
      lastIdx = idx;
    }
  }
}

function makeArabicDossier() {
  return {
    candidate: {
      name: 'سارة المنصور',
      currentTitle: 'مهندسة برمجيات أولى',
      email: 'sara.mansour@example.org',
      phone: '+966 55 222 3333',
      location: 'الرياض، المملكة العربية السعودية',
      summary: 'خبرة في تطوير أنظمة C++ و .NET وخطوط CI/CD بميزانية SAR 45,000 وتحسين الأداء بنسبة 35% منذ ديسمبر 2020.'
    },
    employers: [
      {
        id: 'emp_01',
        name: 'شركة التقنية الحديثة',
        title: 'مهندسة منصات أولى',
        location: 'الرياض',
        startYear: 2020,
        endYear: null,
        isCurrent: true
      }
    ],
    claims: [
      {
        id: 'C-01',
        employerId: 'emp_01',
        text: 'تطوير خدمات C++ و .NET و CI/CD وتقليل زمن الاستجابة بنسبة 35% في ديسمبر 2022 ضمن ميزانية SAR 45,000.',
        status: 'VERIFIED'
      },
      {
        id: 'C-02',
        employerId: 'emp_01',
        text: 'ادعاء غير مؤكد بنسبة 99%.',
        status: 'CONFIRM'
      }
    ],
    degrees: [{ degree: 'بكالوريوس علوم الحاسب', institution: 'جامعة الملك سعود', year: 2018 }],
    certifications: [{ name: 'AWS Solutions Architect', issuer: 'Amazon', year: 2023 }],
    skills: { languages: ['C++', '.NET', 'CI/CD'] }
  };
}

function makeEnglishDossier(title = 'Senior Platform Engineer', location = 'Riyadh, Saudi Arabia') {
  return {
    candidate: {
      name: 'Jordan Patel',
      currentTitle: title,
      email: 'jordan.patel@example.org',
      phone: '+966 50 444 5555',
      location,
      summary: 'Platform architect delivering reliable cloud infrastructure across GCC enterprises.'
    },
    employers: [
      { id: 'emp_01', name: 'Meridian Cloud', title, location: 'Riyadh', startYear: 2021, endYear: null, isCurrent: true }
    ],
    claims: [
      { id: 'C-01', employerId: 'emp_01', text: 'Reduced deployment latency by 40% across 12 services.', status: 'VERIFIED' },
      { id: 'C-02', employerId: 'emp_01', text: 'Unverified secret claim about 99% growth.', status: 'CONFIRM' }
    ],
    degrees: [{ degree: 'B.Sc. Computer Science', institution: 'Example Tech', year: 2016 }],
    certifications: [{ name: 'CKA', issuer: 'CNCF', year: 2022 }],
    skills: { infra: ['Kubernetes', 'PostgreSQL'] }
  };
}

// ============================================================================
// 1. 10 VISUAL TEMPLATES + 2 ALIASES + RESOLVE / RECOMMEND
// ============================================================================

describe('CV visual templates, aliases, resolveTemplate & recommendTemplate', () => {
  test('registry exposes 10 distinct single-column ATS-safe templates + 2 aliases', () => {
    const ids = Object.keys(CV_TEMPLATES).sort();
    assert.deepEqual(ids, [
      'academic-medical',
      'arabic-rtl',
      'board-brief',
      'executive-modern',
      'first-job',
      'hands-on',
      'harvard-classic',
      'jake-engineering',
      'long-career',
      'minimal-clean'
    ]);
    assert.equal(TEMPLATE_ALIASES.compact, 'jake-engineering');
    assert.equal(TEMPLATE_ALIASES.standard, 'executive-modern');
    const listed = listCvTemplates();
    assert.equal(listed.length, 10);
    assert.ok(listed.every(t => t.singleColumn === true && t.atsSafe === true));
  });

  test('every template produces distinct HTML class/CSS and valid single-column DOCX', () => {
    const dossier = makeEnglishDossier();
    const seenClasses = new Set();
    for (const id of Object.keys(CV_TEMPLATES)) {
      const html = DocGenerator.generateCvHtml(dossier, { template: id, language: id === 'arabic-rtl' ? 'ar' : 'en' });
      assert.ok(html.includes(`class="tpl-${id}"`), `Missing class tpl-${id}`);
      assert.doesNotMatch(html, /<table/i);
      seenClasses.add(`tpl-${id}`);

      const docx = DocGenerator.generateCvDocx(dossier, { template: id, language: id === 'arabic-rtl' ? 'ar' : 'en' });
      const xml = readDocxEntry(docx, 'word/document.xml');
      assert.doesNotMatch(xml, /<w:tbl|<w:txbxContent|<w:hdr/);
      assertEcmaPPrOrder(xml);
      if (id === 'board-brief') {
        assert.ok(xml.includes('<w:shd w:val="clear"'), 'board-brief summary must include shading band');
        assert.ok(html.includes('background:#f2f4f7'), 'board-brief HTML must include shaded summary band');
      }
    }
    assert.equal(seenClasses.size, 10);
  });

  test('resolveTemplate handles auto, aliases, raw HTML, safe templates/ path, traversal & unknown IDs', () => {
    assert.equal(resolveTemplate('compact').id, 'jake-engineering');
    assert.equal(resolveTemplate('standard').id, 'executive-modern');
    assert.equal(resolveTemplate('auto', { language: 'ar' }).id, 'arabic-rtl');
    assert.equal(resolveTemplate('auto', { title: 'Chief Technology Officer' }).id, 'board-brief');
    assert.equal(resolveTemplate('auto', { title: 'Staff Software Engineer' }).id, 'jake-engineering');
    assert.equal(resolveTemplate('auto', { title: 'Product Manager' }).id, 'executive-modern');

    // Never renders literal "auto"
    const autoHtml = DocGenerator.generateCvHtml(makeEnglishDossier('CTO'), { template: 'auto' });
    assert.ok(autoHtml.includes('class="tpl-board-brief"'));
    assert.equal(autoHtml.trim(), autoHtml.replace(/^auto$/m, '').trim());

    // Raw HTML
    const raw = resolveTemplate('<html><body>{{cv.html}}</body></html>');
    assert.equal(raw.kind, 'raw');

    // Safe path inside templates/
    const fromFile = resolveTemplate('cv-modern.html');
    assert.equal(fromFile.kind, 'raw');
    assert.ok(fromFile.html.includes('{{cv.html}}'));

    // Traversal rejected
    assert.throws(() => resolveTemplate('../package.json'), /escapes allowed templates directory/i);

    // Unknown ID rejected with valid list
    assert.throws(() => resolveTemplate('nonexistent-theme'), /harvard-classic.*arabic-rtl/);
  });

  test('recommendTemplate uses document language, never nationality, and chooses page size', () => {
    const arRec = recommendTemplate({ language: 'ar', title: 'CTO' });
    assert.equal(arRec.template, 'arabic-rtl');
    assert.equal(arRec.pageSize, 'A4');

    const usExec = recommendTemplate({ language: 'en', title: 'VP of Operations', location: 'New York, USA' });
    assert.equal(usExec.template, 'board-brief');
    assert.equal(usExec.pageSize, 'Letter');

    const saudiInEnglish = recommendTemplate({ nationality: 'Saudi', language: 'en', title: 'Software Engineer', location: 'Riyadh, KSA' });
    assert.equal(saudiInEnglish.template, 'jake-engineering');
    assert.equal(saudiInEnglish.pageSize, 'A4');
  });
});

// ============================================================================
// 2. ARABIC RTL DOCX / HTML PERFECTION & FALLBACK PDF
// ============================================================================

describe('Arabic RTL DOCX/HTML perfection & fallback PDF contract', () => {
  test('Arabic RTL DOCX uses strict <w:pPr> order, segmented runs, start jc/ind, zero forbidden tags', () => {
    const docx = DocGenerator.generateCvDocx(makeArabicDossier(), { language: 'ar', template: 'arabic-rtl' });
    const xml = readDocxEntry(docx, 'word/document.xml');
    assertEcmaPPrOrder(xml);
    assert.match(xml, /<w:bidi\/>/);
    assert.match(xml, /<w:jc w:val="start"\/>/);
    assert.match(xml, /<w:ind w:start="260" w:hanging="260"\/>/);
    assert.match(xml, /<w:rtl\/>/);
    assert.match(xml, /<w:rtl w:val="0"\/>/);
    assert.match(xml, /<w:lang w:val="en-US" w:bidi="ar-SA"\/>/);
    assert.ok(xml.includes('الملخص المهني'));
    assert.ok(xml.includes('حتى الآن'));
    assert.doesNotMatch(xml, /<w:jc w:val="right"\/>|<w:tbl|<w:txbxContent|<w:hdr|ادعاء غير مؤكد|\[C-01\]/);
  });

  test('Arabic RTL HTML wraps mixed LTR tokens in <bdi dir="ltr"> and disables uppercase/tracking', () => {
    const html = DocGenerator.generateCvHtml(makeArabicDossier(), { language: 'ar', template: 'arabic-rtl' });
    assert.match(html, /<html lang="ar" dir="rtl">/);
    assert.match(html, /<bdi dir="ltr">C\+\+<\/bdi>/);
    assert.match(html, /<bdi dir="ltr">\.NET<\/bdi>/);
    assert.match(html, /<bdi dir="ltr">CI\/CD<\/bdi>/);
    assert.match(html, /<bdi dir="ltr">SAR 45,000<\/bdi>/);
    assert.match(html, /<bdi dir="ltr">35%<\/bdi>/);
    assert.ok(html.includes('text-transform:none;letter-spacing:0;'));
    assert.ok(html.includes('حتى الآن'));
    assert.doesNotMatch(html, /ادعاء غير مؤكد/);
  });

  test('fallback PDF keeps candidate name when title="Resume" and still refuses Arabic without browser', () => {
    const prev = process.env.CREW_NO_BROWSER_PDF;
    process.env.CREW_NO_BROWSER_PDF = '1';
    try {
      const pdfBuf = DocGenerator.generateCvPdf(makeEnglishDossier(), { title: 'Resume', quiet: true });
      const inspected = inspectAtsTextLayer(pdfBuf, ['Jordan Patel', 'Meridian Cloud', '40%']);
      assert.equal(inspected.ok, true, JSON.stringify(inspected));

      assert.throws(
        () => DocGenerator.generateCvPdf(makeArabicDossier(), { language: 'ar', quiet: true }),
        /PDF_UNAVAILABLE.*DOCX or HTML/
      );
    } finally {
      if (prev === undefined) delete process.env.CREW_NO_BROWSER_PDF;
      else process.env.CREW_NO_BROWSER_PDF = prev;
    }
  });
});

// ============================================================================
// 3. ATS PLAIN-TEXT SIMULATOR & O(N) TEXT-LAYER VERIFIER
// ============================================================================

describe('ATS Plain-Text Simulator & O(N) inspectAtsTextLayer', () => {
  test('renderPlainTextAts outputs UTF-8/LF single-column headings, hyphen bullets, and excludes [CONFIRM]', () => {
    const txtEn = renderPlainTextAts(makeEnglishDossier());
    assert.equal(txtEn.includes('\r'), false);
    assert.ok(txtEn.includes('PROFESSIONAL SUMMARY'));
    assert.ok(txtEn.includes('- Reduced deployment latency by 40%'));
    assert.equal(txtEn.includes('Unverified secret claim'), false);

    const txtAr = renderPlainTextAts(makeArabicDossier(), { language: 'ar' });
    assert.ok(txtAr.includes('الملخص المهني'));
    assert.ok(txtAr.includes('الخبرات المهنية'));
    assert.ok(txtAr.includes('حتى الآن'));
    assert.equal(txtAr.includes('ادعاء غير مؤكد'), false);
  });

  test('inspectAtsTextLayer reads DOCX, HTML, TXT and rejects textless mocked PDF', () => {
    const dossier = makeArabicDossier();
    const expected = ['ديسمبر', '35%', 'C++', '.NET', 'CI/CD', 'SAR 45,000', 'حتى الآن'];

    const docxRes = inspectAtsTextLayer(DocGenerator.generateCvDocx(dossier, { language: 'ar' }), expected, { format: 'docx' });
    assert.equal(docxRes.ok, true, JSON.stringify(docxRes.missingTerms));

    const htmlRes = inspectAtsTextLayer(Buffer.from(DocGenerator.generateCvHtml(dossier, { language: 'ar' }), 'utf8'), expected, { format: 'html' });
    assert.equal(htmlRes.ok, true, JSON.stringify(htmlRes.missingTerms));

    const txtRes = inspectAtsTextLayer(Buffer.from(renderPlainTextAts(dossier, { language: 'ar' }), 'utf8'), expected, { format: 'txt' });
    assert.equal(txtRes.ok, true, JSON.stringify(txtRes.missingTerms));

    // Mocked textless PDF (image/scanned PDF simulation)
    const textlessPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n%%EOF\n', 'latin1');
    const pdfRes = inspectAtsTextLayer(textlessPdf, ['Jordan Patel'], { format: 'pdf' });
    assert.equal(pdfRes.ok, false);
    assert.equal(pdfRes.readable, false);
    assert.equal(pdfRes.reason, 'NO_TEXT_LAYER');
  });

  test('normalizePdfTextLinear finishes < 150ms on 60,000 unspaced Arabic Presentation Form pairs', () => {
    const bigPf = '\uFE91\uFEE4'.repeat(30000); // 60,000 chars unspaced PF pairs
    const t0 = Date.now();
    const out = normalizePdfTextLinear(bigPf);
    const elapsed = Date.now() - t0;
    assert.ok(out.length > 0);
    assert.ok(elapsed < 150, `Expected < 150ms, took ${elapsed}ms`);
  });

  test('live Chrome Arabic RTL PDF text-layer check (runs if Chrome/Edge installed)', { skip: !findBrowserExecutable() }, () => {
    const prev = process.env.CREW_NO_BROWSER_PDF;
    delete process.env.CREW_NO_BROWSER_PDF;
    try {
      const arDossier = makeArabicDossier();
      const docxBuf = DocGenerator.generateCvDocx(arDossier, { language: 'ar', template: 'arabic-rtl' });
      const docxRes = inspectAtsTextLayer(docxBuf, ['ديسمبر', '35%', 'C++', '.NET', 'CI/CD', 'SAR 45,000', 'حتى الآن'], { format: 'docx' });
      assert.equal(docxRes.ok, true, `Arabic DOCX must recall 100% logical terms: ${docxRes.missingTerms.join(', ')}`);
      const pdfBuf = DocGenerator.generateCvPdf(arDossier, { language: 'ar', template: 'arabic-rtl', quiet: true });
      assert.ok(pdfBuf.subarray(0, 5).toString('latin1') === '%PDF-');
      const res = inspectAtsTextLayer(pdfBuf, ['35%', 'C++', '.NET', 'CI/CD', 'SAR 45,000'], { format: 'pdf' });
      assert.equal(res.readable, true, 'Chrome PDF must have readable text layer');
      assert.equal(res.ok, true, `Missing Latin/numeric terms in live Chrome Arabic PDF: ${res.missingTerms.join(', ')}`);
      assert.ok(res.elapsedMs < 2000);
    } finally {
      if (prev !== undefined) process.env.CREW_NO_BROWSER_PDF = prev;
    }
  });
});

// ============================================================================
// 4. ADVERSARIAL PROBES
// ============================================================================

describe('Adversarial hardening fixes', () => {
  test('ReDoS fixes complete well under latency budgets', () => {
    let s = Date.now();
    VoiceHumanizer.detectVoiceIssues('\n'.repeat(5000) + 'a');
    assert.ok(Date.now() - s < 100, 'detectVoiceIssues ReDoS budget exceeded');

    s = Date.now();
    VoiceHumanizer.verifyRewriteInvariance('a' + ' '.repeat(50000) + 'b', 'a b');
    assert.ok(Date.now() - s < 100, 'verifyRewriteInvariance ReDoS budget exceeded');

    s = Date.now();
    extractEntities('1'.repeat(50000));
    assert.ok(Date.now() - s < 200, 'extractEntities ReDoS budget exceeded');

    s = Date.now();
    ClaimVerifier.verifyDraft(makeEnglishDossier(), '1'.repeat(50000));
    assert.ok(Date.now() - s < 200, 'verifyDraft ReDoS budget exceeded');
  });

  test('invariance catches Arabic ما/لست negations, qualifiers, leaks, reorders, passive & short tech', () => {
    const rejects = [
      ['ما قدت الفريق.', 'قدت الفريق.'],
      ['لست مسؤولة عن الميزانية.', 'مسؤولة عن الميزانية.'],
      ['Partially automated billing.', 'Automated billing.'],
      ['Pursuing PMP certification.', 'PMP certification.'],
      ['Estimated 20% savings.', '20% savings.'],
      ['Approx 100 users.', '100 users.'],
      ['Tentative Q3 launch.', 'Q3 launch.'],
      ['Projected 15% growth.', '15% growth.'],
      ['Draft architecture doc.', 'Architecture doc.'],
      ['Latency < 50ms.', 'Latency 50ms.'],
      ['Uptime > 99%.', 'Uptime 99%.'],
      ['Cost <= $100.', 'Cost $100.'],
      ['Team >= 5 engineers.', 'Team 5 engineers.'],
      ['Roughly 10 projects.', '10 projects.'],
      ['Fewer than 3 outages.', '3 outages.'],
      ['Up to 20 nodes.', '20 nodes.'],
      ['Worked on billing migration.', 'Led billing migration.'],
      ['Revenue up 10%.', 'Revenue down 10%.'],
      ['Revenue rose 10%. Costs fell 20%.', 'Costs rose 10%. Revenue fell 20%.'],
      ['Churn dropped from 2% to 8%.', 'Churn dropped from 8% to 2%.'],
      ['Managed 5 engineers and 20 vendors.', 'Managed 20 engineers and 5 vendors.'],
      ['Built dashboards. Never automated audit reports.', 'Built dashboards and automated audit reports.'],
      ['Acting Director of Engineering.', 'Director of Engineering.'],
      ['Interim Manager.', 'Manager.'],
      ['قائم بأعمال مدير التقنية.', 'مدير التقنية.'],
      ['Trainee analyst.', 'Analyst.'],
      ['Trained by senior engineers.', 'Trained senior engineers.'],
      ['Acquired by Oracle.', 'Acquired Oracle.'],
      ['Migrated one-fifth of apps.', 'Migrated apps.'],
      ['Acme (2015-2023). Beta (2023-2024).', 'Beta (2015-2023). Acme (2023-2024).'],
      ['Built services in Python.', 'Built services in Python, C, R, C++ and C#.'],
      ['Built APIs.', 'Built\u061C APIs.'],
      ['Built APIs.', 'Built\uDB40\uDC61 APIs.']
    ];
    for (const [b, a] of rejects) {
      const r = VoiceHumanizer.verifyRewriteInvariance(b, a);
      assert.equal(r.passed, false, `Expected rejection: "${b}" -> "${a}"`);
    }

    // Valid suggestion-swap pair passes when source verb matches
    assert.equal(VoiceHumanizer.verifyRewriteInvariance('Spearheaded billing migration.', 'Led billing migration.').passed, true);

    // Arabic clitic tolerance (no false fails)
    assert.equal(VoiceHumanizer.verifyRewriteInvariance('عملت بالفريق الهندسي.', 'عملت للفريق الهندسي.').passed, true);
    assert.equal(VoiceHumanizer.verifyRewriteInvariance('تعاونت مع وفريق العمل.', 'تعاونت مع فريق العمل.').passed, true);

    // EN-05 technical exemptions
    assert.equal(VoiceHumanizer.detectVoiceIssues('Managed a dedicated server and dedicated GPU cluster.', { lang: 'en' }).issues.filter(i => i.id === 'EN-05').length, 0);
    assert.equal(VoiceHumanizer.detectVoiceIssues('Configured dynamic DNS and dynamic IP allocation.', { lang: 'en' }).issues.filter(i => i.id === 'EN-05').length, 0);
  });

  test('CLI humanize-cv rejects bare --draft and writes --out alongside --json', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-r2-cli-'));
    try {
      const bare = spawnSync(process.execPath, [CLI, 'humanize-cv', '--workspace', ws, '--draft'], { encoding: 'utf8' });
      assert.equal(bare.status, 1);

      const outFile = path.join(ws, 'polished.txt');
      const ok = spawnSync(process.execPath, [
        CLI, 'humanize-cv', '--workspace', ws, '--mode', 'polish',
        '--draft', 'Built   APIs  cleanly..', '--out', outFile, '--json'
      ], { encoding: 'utf8' });
      assert.equal(ok.status, 0, ok.stderr);
      const parsed = JSON.parse(ok.stdout);
      assert.equal(parsed.outputPath, outFile);
      assert.equal(fs.readFileSync(outFile, 'utf8'), 'Built APIs cleanly.');

      const listRes = spawnSync(process.execPath, [CLI, 'list-templates', '--json', '--title', 'CTO'], { encoding: 'utf8' });
      assert.equal(listRes.status, 0, listRes.stderr);
      const listJson = JSON.parse(listRes.stdout);
      assert.equal(listJson.templates.length, 10);
      assert.equal(listJson.recommendation.template, 'board-brief');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('MCP crew_humanize_cv fails closed on missing explicit dossier and crew_list_cv_templates works', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-r2-mcp-'));
    try {
      const server = new McpServer({ workspace: ws });
      await assert.rejects(
        () => server.callTool('crew_humanize_cv', { mode: 'polish', text: 'Built APIs.', dossier_path: 'missing-dossier.json' }),
        /Dossier file not found/
      );
      const tplRes = await server.callTool('crew_list_cv_templates', { language: 'ar' });
      assert.equal(tplRes.templates.length, 10);
      assert.equal(tplRes.recommendation.template, 'arabic-rtl');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('ksa-offer validates blank probation, tenure, separation type & explicit legacy cohort override', () => {
    assert.equal(KsaOfferCalculator.evaluateOffer({ totalSalary: 20000, probationDays: '' }).probation.days, null);
    assert.equal(KsaOfferCalculator.evaluateOffer({ totalSalary: 20000, probationDays: '   ' }).probation.stated, false);
    assert.throws(() => KsaOfferCalculator.calculateEosb(20000, 0, 'TERMINATION'), /positive/);
    assert.throws(() => KsaOfferCalculator.calculateEosb(20000, 3, 'UNKNOWN_REASON'), /separation type/i);
    const legacyOverride = KsaOfferCalculator.calculateGosi(10000, true, {
      cohort: 'legacy',
      firstContributionDate: '2025-01-01',
      effectiveDate: '2026-08-01'
    });
    assert.equal(legacyOverride.cohort, 'legacy');
    assert.equal(legacyOverride.employeeRate, 0.0975);
  });

  test('json-resume helpers strip EN/AR contact prefixes and parse markdown headers', () => {
    assert.equal(stripContactPrefix('Email: sara@example.org'), 'sara@example.org');
    assert.equal(stripContactPrefix('البريد الإلكتروني: sara@example.org'), 'sara@example.org');
    assert.equal(stripContactPrefix('الجوال: +966 50 000 0000'), '+966 50 000 0000');

    const h1 = parseMarkdownRoleHeader('### Senior Engineer — Acme Cloud (2021-2024)');
    assert.deepEqual([h1.primary, h1.secondary, h1.dates], ['Senior Engineer', 'Acme Cloud', '2021-2024']);

    const h2 = parseMarkdownRoleHeader('### Platform Lead | Meridian');
    assert.deepEqual([h2.primary, h2.secondary], ['Platform Lead', 'Meridian']);
  });
});
