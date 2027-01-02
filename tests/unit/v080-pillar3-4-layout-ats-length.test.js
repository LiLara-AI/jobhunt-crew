'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { DocGenerator, auditCvAtsReadability } = require('../../lib/honest-cv/doc-generator');
const { resolvePageLengthPolicy, evaluatePageLength } = require('../../lib/honest-cv/page-length-policy');
const { extractJdRequirements, scoreRequirementCoverage, loadAtsProfiles, runAtsRoundTrip } = require('../../lib/honest-cv/ats-audit');
const { evaluateLayoutMetrics, detectPdfLayoutDefects } = require('../../lib/honest-cv/layout-qa');

const EN_CV = {
  schemaVersion: '1.0',
  language: 'en',
  candidate: {
    name: 'Morgan Vance',
    headline: 'VP of Platform Engineering',
    contact: { phone: '+1 555-0100', email: 'morgan@example.com', location: 'Riyadh, SA', linkedin: 'https://linkedin.com/in/morgan-vance' }
  },
  summary: { text: 'Engineering leader with 14 years scaling distributed systems and cloud platforms across enterprise environments.', claimIds: ['C-01'] },
  experience: [
    {
      employer: 'Apex Systems',
      title: 'VP of Engineering',
      location: 'Riyadh, SA',
      startDate: 'Jan 2021',
      endDate: 'Present',
      isCurrent: true,
      bullets: [
        { text: 'Reduced cloud infrastructure spend by 32% while sustaining 99.99% uptime across Kubernetes clusters.', claimIds: ['C-01'] },
        { text: 'Scaled platform reliability organization from 18 to 45 engineers across 3 regions.', claimIds: ['C-02'] }
      ]
    },
    {
      employer: 'Oasis Digital',
      title: 'Director of Engineering',
      location: 'Jeddah, SA',
      startDate: 'Mar 2016',
      endDate: 'Dec 2020',
      isCurrent: false,
      bullets: [
        { text: 'Architected event-driven Kafka pipelines processing 25,000 events per second.', claimIds: ['C-03'] }
      ]
    }
  ],
  skillGroups: [
    { category: 'Cloud & Platform', items: ['Kubernetes', 'AWS', 'Terraform'] },
    { category: 'Data & Messaging', items: ['Kafka', 'PostgreSQL', 'Redis'] }
  ],
  education: ['M.Sc. Computer Science, Example University, 2012']
};

test('P3-2/P3-3: Upgraded DOCX emits numbering.xml, hyperlinks, dates beside the employer; HTML embeds OFL fonts & fixes cv-modern.html escaping', async () => {
  const docxBuf = DocGenerator.generateCvDocx(EN_CV, { template: 'executive-modern' });
  const zipStr = docxBuf.toString('latin1');
  assert.ok(zipStr.includes('word/numbering.xml'), 'DOCX must include word/numbering.xml');
  const rt = await runAtsRoundTrip(docxBuf, EN_CV, { format: 'docx' });
  assert.equal(rt.extraction, 'ooxml');
  assert.equal(rt.allCriticalRecalled, true, `DOCX round-trip missing: ${JSON.stringify(rt.fields)}`);

  // Check raw XML contains hyperlinks and w:numPr, and no tab that would set the dates apart as a column
  const zlib = require('zlib');
  let off = 0;
  let docXml = '';
  let relsXml = '';
  while (off + 30 <= docxBuf.length && docxBuf.readUInt32LE(off) === 0x04034b50) {
    const method = docxBuf.readUInt16LE(off + 8);
    const compSize = docxBuf.readUInt32LE(off + 18);
    const nameLen = docxBuf.readUInt16LE(off + 26);
    const extraLen = docxBuf.readUInt16LE(off + 28);
    const name = docxBuf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const data = docxBuf.subarray(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + compSize);
    const txt = (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    if (name === 'word/document.xml') docXml = txt;
    if (name === 'word/_rels/document.xml.rels') relsXml = txt;
    off = off + 30 + nameLen + extraLen + compSize;
  }
  assert.match(docXml, /<w:numPr>/);
  assert.doesNotMatch(docXml, /<w:tab\b/);
  assert.match(docXml, /<w:hyperlink r:id="/);
  assert.match(relsXml, /relationships\/hyperlink/);

  // Bundled OFL fonts exist & HTML embeds local @font-face (zero external CDNs)
  const htmlEn = DocGenerator.generateCvHtml(EN_CV, { template: 'executive-modern' });
  assert.match(htmlEn, /Inter-Regular\.woff2/);
  assert.match(htmlEn, /class="role-date"/);
  assert.match(htmlEn, /class="skill-row"/);
  assert.doesNotMatch(htmlEn, /fonts\.googleapis\.com/);

  const htmlAr = DocGenerator.generateCvHtml(EN_CV, { template: 'arabic-rtl', language: 'ar' });
  assert.match(htmlAr, /IBMPlexSansArabic-Regular\.woff2/);
  assert.match(htmlAr, /font-family:"IBM Plex Sans Arabic",Arial,Tahoma,"Segoe UI",sans-serif/);
  assert.match(htmlAr, /letter-spacing:0/);
  assert.match(htmlAr, /line-height:1\.60/);

  // cv-modern.html renders real HTML (NOT escaped &lt;h1&gt;)
  const customHtml = DocGenerator.generateCvHtml(EN_CV, { template: 'cv-modern.html' });
  assert.match(customHtml, /<h1>Morgan Vance<\/h1>/);
  assert.doesNotMatch(customHtml, /&lt;h1&gt;/);

  // Fonts directory manifest exists
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'assets', 'fonts', 'manifest.json'), 'utf8'));
  assert.equal(Object.keys(manifest.files).length, 8);
});

test('P3-4: Layout QA detects orphan headings, overflow, collisions, and <30% trailing page', () => {
  const defects = detectPdfLayoutDefects([
    { pageNumber: 1, width: 595, height: 842, bounds: { minX: 40, maxX: 550, minY: 40, maxY: 790 }, lines: [{ text: 'Experience', top: 60, bottom: 45 }] },
    { pageNumber: 2, width: 595, height: 842, bounds: { minX: 40, maxX: 550, minY: 600, maxY: 790 }, lines: [{ text: 'Bullet line', top: 780, bottom: 760 }] }
  ], ['Experience']);
  assert.ok(defects.some(d => d.code === 'ORPHAN_HEADING'));

  const qa = evaluateLayoutMetrics({ externalRequests: 0, horizontalOverflow: false, dateCollisions: 1, pageCount: 2, lastPageFill: 0.25 });
  assert.equal(qa.passed, false);
  assert.ok(qa.issues.some(i => i.code === 'DATE_COLLISION'));
  assert.ok(qa.warnings.some(w => w.code === 'SPARSE_TRAILING_PAGE'));
});

test('P4-2/P4-3: Fixes -35 unreachable branch & .slice(0,20), credits concepts once, honest 7 ATS profiles', () => {
  // Readable artifact missing ONE skill gets TEXT_LAYER_MISSING_TERMS (NOT -35 UNREADABLE_TEXT_LAYER)
  const readableTxt = Buffer.from('Morgan Vance\nKubernetes\nAWS\nTerraform\nKafka\n', 'utf8');
  const audit = auditCvAtsReadability(EN_CV, { artifactBuffer: readableTxt, artifactFormat: 'txt' });
  assert.ok(audit.deductions.some(d => d.code === 'TEXT_LAYER_MISSING_TERMS'));
  assert.ok(!audit.deductions.some(d => d.code === 'UNREADABLE_TEXT_LAYER'));

  // Requirement beyond the first 20 tokens is detected (company blurb ignored)
  const longJd = 'About Us\n' + 'Happy customers global mission innovation values growth excellence '.repeat(12) + '\nRequirements\n- Must have Kubernetes and PostgreSQL expertise\n- Experience with Terraform';
  const reqs = extractJdRequirements(longJd);
  assert.ok(reqs.some(r => r.key === 'kubernetes'));
  assert.ok(reqs.some(r => r.key === 'postgresql'));
  assert.ok(reqs.some(r => r.key === 'terraform'));

  // Repeating keyword adds 0 extra credit and triggers stuffing flag
  const normal = scoreRequirementCoverage('Kubernetes PostgreSQL', 'Requirements\n- Kubernetes\n- PostgreSQL');
  const stuffed = scoreRequirementCoverage('Kubernetes '.repeat(10) + 'PostgreSQL', 'Requirements\n- Kubernetes\n- PostgreSQL');
  assert.equal(normal.weightedRatio, stuffed.weightedRatio);
  assert.ok(stuffed.stuffedTerms.some(s => s.term.toLowerCase() === 'kubernetes'));

  // 7 ATS profiles honestly labeled with zero fake pass-rate %
  const table = loadAtsProfiles();
  assert.equal(table.profiles.length, 7);
  for (const p of table.profiles) {
    assert.ok(['locally-simulated', 'unknown'].includes(p.verificationStatus));
    assert.doesNotMatch(JSON.stringify(p), /pass.?rate|\d+\s*%/i);
  }
});

test('LEN-1: Abolishes wordCount>1200 penalty, enforces us-federal 2p hard cap, market bands, and 30% trailing fill', () => {
  // Verify NO WORD_BUDGET_OVER / WORD_BUDGET_UNDER penalty fires on 1,600-word dense CV
  const denseBullets = Array.from({ length: 40 }, (_, i) => ({
    id: `C-${i + 1}`,
    employerId: 'emp1',
    status: 'VERIFIED',
    text: `Delivered platform modernization initiative ${i + 1} reducing operational overhead by ${10 + (i % 20)}% across distributed enterprise systems spanning cloud infrastructure and governance.`
  }));
  const denseDossier = {
    candidate: { name: 'Morgan Vance', email: 'm@example.com', phone: '+966500000001', currentTitle: 'VP Engineering', summary: 'Executive leader.' },
    employers: [{ id: 'emp1', name: 'Apex', title: 'VP Engineering', startYear: 2012, isCurrent: true }],
    degrees: [{ degree: 'MSc CS', institution: 'Uni', year: 2011 }],
    skills: ['Kubernetes', 'AWS'],
    claims: denseBullets
  };
  const denseAudit = auditCvAtsReadability(denseDossier, { market: 'gcc', yearsExperience: 15, renderedPages: 3, lastPageFill: 0.72 });
  assert.ok(!denseAudit.deductions.some(d => /WORD_BUDGET/i.test(d.code)));
  assert.equal(denseAudit.lengthPolicy.lengthPenalty, 0);

  // Market & seniority matrix checks
  assert.deepEqual([resolvePageLengthPolicy({ market: 'us', yearsExperience: 3 }).targetMin, resolvePageLengthPolicy({ market: 'us', yearsExperience: 3 }).targetMax], [1, 1]);
  assert.deepEqual([resolvePageLengthPolicy({ market: 'eu', yearsExperience: 8 }).targetMin, resolvePageLengthPolicy({ market: 'eu', yearsExperience: 8 }).targetMax], [2, 2]);
  assert.deepEqual([resolvePageLengthPolicy({ market: 'gcc', yearsExperience: 15 }).targetMin, resolvePageLengthPolicy({ market: 'gcc', yearsExperience: 15 }).targetMax], [2, 4]);
  assert.equal(resolvePageLengthPolicy({ roleFamily: 'academic' }).uncapped, true);

  // US Federal / USAJOBS hard 2-page cap
  const fedPolicy = resolvePageLengthPolicy({ destination: 'us-federal', market: 'us', yearsExperience: 15 });
  assert.equal(fedPolicy.hardLimit, 2);
  assert.equal(evaluatePageLength({ renderedPages: 2 }, fedPolicy).passed, true);
  const fedFail = evaluatePageLength({ renderedPages: 3 }, fedPolicy);
  assert.equal(fedFail.passed, false);
  assert.ok(fedFail.blockers.some(b => b.code === 'PAGE_LIMIT_EXCEEDED'));

  // Trailing page boundary: 29% triggers advisory, 31% does not
  const sparse29 = evaluatePageLength({ renderedPages: 2, lastPageFill: 0.29 }, { market: 'gcc', yearsExperience: 8 });
  assert.ok(sparse29.warnings.some(w => w.code === 'SPARSE_TRAILING_PAGE'));
  const ok31 = evaluatePageLength({ renderedPages: 2, lastPageFill: 0.31 }, { market: 'gcc', yearsExperience: 8 });
  assert.ok(!ok31.warnings.some(w => w.code === 'SPARSE_TRAILING_PAGE'));

  // Conditional quality-only -5 (non-stacking) when above targetMax AND >30% weak bullets
  const bloated = evaluatePageLength({ renderedPages: 5, weakBulletShare: 0.45, duplicateShingleRatio: 0.20 }, { market: 'gcc', yearsExperience: 15 });
  assert.equal(bloated.lengthPenalty, 0);
  assert.equal(bloated.deductions.length, 1);
  assert.equal(bloated.deductions[0].code, 'LOW_VALUE_LENGTH');
  assert.equal(bloated.deductions[0].points, 5);
});
