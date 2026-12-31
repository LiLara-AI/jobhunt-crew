'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  parseDraftTextToCvDocument,
  verifyTailoredCvDocument,
  stripClaimTagsForRender,
  computeCvDocumentHash
} = require('../../lib/honest-cv/cv-document');
const { detectRoleFamily, buildJdEvidenceMatrix } = require('../../lib/honest-cv/role-playbooks');
const { analyzeCvCraft } = require('../../lib/honest-cv/voice-humanizer');
const {
  RECRUITER_WEIGHT,
  HIRING_MANAGER_WEIGHT,
  BlindReviewPanel,
  buildBlindLlmReviewBrief,
  validateBlindReviewResponse
} = require('../../lib/honest-cv/review-panel');
const { ApplyPackGenerator } = require('../../lib/honest-cv/apply-pack');
const { extractDocxOoxmlText } = require('../../lib/honest-cv/ats-audit');

const DOSSIER = {
  candidate: {
    name: 'Alex Rivera',
    email: 'alex@example.com',
    phone: '+966500000001',
    location: 'Riyadh, SA',
    currentTitle: 'Senior Backend Engineer',
    summary: 'Generic base summary from dossier.'
  },
  employers: [
    { id: 'emp1', name: 'Apex Cloud', title: 'Staff Engineer', location: 'Riyadh, SA', startYear: 2022, isCurrent: true, status: 'VERIFIED' },
    { id: 'emp2', name: 'Desert Labs', title: 'Software Engineer', location: 'Jeddah, SA', startYear: 2019, endYear: 2022, status: 'VERIFIED' }
  ],
  claims: [
    { id: 'C-01', employerId: 'emp1', status: 'VERIFIED', text: 'Reduced payment API latency by 45% across 12,000 requests per second using Redis.' },
    { id: 'C-02', employerId: 'emp2', status: 'VERIFIED', text: 'Assisted with migration of legacy batch jobs to Kubernetes.' },
    { id: 'C-03', employerId: 'emp1', status: 'VERIFIED', text: 'Unused unrelated claim about mobile notifications.' }
  ],
  skills: { cloud: ['Kubernetes', 'AWS'], data: ['Redis', 'PostgreSQL'] }
};

test('P2-1: TailoredCvDocument drives apply-pack artifacts, replaces stale files, and refuses empty claims dump', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'jhc-p21-'));
  try {
    // Empty claimsUsed + no tailored draft NEVER dumps full dossier
    const emptyPack = ApplyPackGenerator.writeApplyPack(ws, 'Acme', 'Staff Engineer', {
      dossier: DOSSIER,
      claimsUsed: [],
      verification: { passed: true, violations: [] },
      reviewVerdict: { verdict: 'APPROVE', overallScore: 4.5 }
    });
    assert.equal(emptyPack.artifacts.cvDocx, undefined);
    assert.ok(emptyPack.artifactNotes.some(n => /never dumps the entire dossier/i.test(n)));

    // Revision 1 with sentinel tailored bullet
    const doc1 = {
      schemaVersion: '1.0',
      language: 'en',
      candidate: { name: 'Alex Rivera', headline: 'Senior Backend Engineer — Redis Payment API', contact: { email: 'alex@example.com', phone: '+966500000001', location: 'Riyadh, SA' } },
      summary: { text: 'Tailored summary highlighting payment latency reduction by 45% [C-01].', claimIds: ['C-01'] },
      experience: [{
        employerId: 'emp1',
        employer: 'Apex Cloud',
        title: 'Staff Engineer',
        location: 'Riyadh, SA',
        startDate: 'Jan 2022',
        endDate: 'Present',
        isCurrent: true,
        bullets: [{ text: 'Reduced payment API latency by 45% across 12,000 requests per second using Redis [C-01].', claimIds: ['C-01'] }]
      }],
      skillGroups: [{ category: 'Cloud', items: ['Kubernetes', 'AWS'] }]
    };

    const pack1 = ApplyPackGenerator.writeApplyPack(ws, 'Acme', 'Staff Engineer', {
      dossier: DOSSIER,
      tailoredCv: doc1,
      includeHtml: true,
      includeTxt: true,
      includeJson: true,
      verification: { passed: true, violations: [] },
      reviewVerdict: { verdict: 'APPROVE', overallScore: 4.5 }
    });
    const docxText1 = extractDocxOoxmlText(fs.readFileSync(path.join(pack1.dir, pack1.artifacts.cvDocx)));
    assert.match(docxText1, /Senior Backend Engineer — Redis Payment API/);
    assert.doesNotMatch(docxText1, /Unused unrelated claim/);
    assert.doesNotMatch(docxText1, /\[C-01\]/, 'Claim tags must be stripped in rendered artifacts');
    const manifest1 = JSON.parse(fs.readFileSync(path.join(pack1.dir, '.pack-manifest.json'), 'utf8'));
    assert.equal(manifest1.revisionHash, pack1.revisionHash);

    // Revision 2 replaces stale artifacts automatically
    const doc2 = { ...doc1, candidate: { ...doc1.candidate, headline: 'Staff Engineer — Kubernetes Cloud' } };
    const pack2 = ApplyPackGenerator.writeApplyPack(ws, 'Acme', 'Staff Engineer', {
      dossier: DOSSIER,
      tailoredCv: doc2,
      includeHtml: true,
      verification: { passed: true, violations: [] },
      reviewVerdict: { verdict: 'APPROVE', overallScore: 4.5 }
    });
    assert.notEqual(pack2.revisionHash, pack1.revisionHash);
    const docxText2 = extractDocxOoxmlText(fs.readFileSync(path.join(pack2.dir, pack2.artifacts.cvDocx)));
    assert.match(docxText2, /Staff Engineer — Kubernetes Cloud/);
    assert.doesNotMatch(docxText2, /Senior Backend Engineer — Redis Payment API/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('P2-2: Deterministic per-bullet grounding blocks scope inflation, unknown tags, [CONFIRM], and unrelated valid [C-xx]', () => {
  const validDraft = parseDraftTextToCvDocument([
    'Alex Rivera',
    'Staff Engineer',
    'Experience',
    'Staff Engineer | Apex Cloud | Riyadh, SA | Jan 2022 - Present',
    '- Reduced payment API latency by 45% across 12,000 requests per second using Redis [C-01].'
  ].join('\n'), DOSSIER);
  assert.equal(verifyTailoredCvDocument(validDraft, DOSSIER).passed, true);
  assert.doesNotMatch(JSON.stringify(stripClaimTagsForRender(validDraft)), /\[C-01\]/);
  assert.ok(computeCvDocumentHash(validDraft).length === 64);

  // Scope verb inflation ("assisted" -> "led")
  const inflated = parseDraftTextToCvDocument([
    'Alex Rivera',
    'Experience',
    'Software Engineer | Desert Labs',
    '- Led migration of legacy batch jobs to Kubernetes [C-02].'
  ].join('\n'), DOSSIER);
  const inflatedRes = verifyTailoredCvDocument(inflated, DOSSIER);
  assert.equal(inflatedRes.passed, false);
  assert.ok(inflatedRes.violations.some(v => v.code === 'SCOPE_VERB_INFLATION'));

  // Unrelated invented sentence hiding behind valid [C-01]
  const unrelated = parseDraftTextToCvDocument([
    'Alex Rivera',
    'Experience',
    'Staff Engineer | Apex Cloud',
    '- Won the national innovation award for robotics excellence [C-01].'
  ].join('\n'), DOSSIER);
  assert.equal(verifyTailoredCvDocument(unrelated, DOSSIER).passed, false);

  // Unresolved [CONFIRM] blocks
  const confirmDraft = parseDraftTextToCvDocument([
    'Alex Rivera',
    'Experience',
    'Staff Engineer | Apex Cloud',
    '- Reduced latency by 90% [CONFIRM].'
  ].join('\n'), DOSSIER);
  assert.equal(verifyTailoredCvDocument(confirmDraft, DOSSIER).passed, false);

  // Unknown claim tag blocks
  const unknownTag = parseDraftTextToCvDocument([
    'Alex Rivera',
    'Experience',
    'Staff Engineer | Apex Cloud',
    '- Reduced payment API latency by 45% [C-99].'
  ].join('\n'), DOSSIER);
  const unkRes = verifyTailoredCvDocument(unknownTag, DOSSIER);
  assert.equal(unkRes.passed, false);
  assert.ok(unkRes.violations.some(v => v.code === 'UNVERIFIED_TAG'));
});

test('P2-3/P2-4: Role-family playbooks, craft lint, JD-aware 40/60 blind review & quote validation', () => {
  assert.equal(detectRoleFamily('FP&A, IFRS, EBITDA, forecasting', 'Finance Director').id, 'finance');
  assert.equal(detectRoleFamily('Patient safety, JCI accreditation, EHR', 'Clinical Director').id, 'healthcare');
  assert.equal(detectRoleFamily('Vision 2030, ministry governance, giga-project', 'Program Director').id, 'public-sector');

  const matrix = buildJdEvidenceMatrix('Requirements:\n- Kubernetes and Redis experience\nPreferred:\n- Quantum computing research', DOSSIER);
  assert.equal(matrix.summary.mustCovered >= 1, true);
  assert.ok(matrix.gaps.some(g => /Quantum/i.test(g.requirement)));

  const craft = analyzeCvCraft([
    '- Responsible for maintaining servers across cloud regions.',
    '- Built automation tool.',
    '- Built automation tool.',
    '- Built automation tool.',
    '- لعبت دورا محوريا في تحسين العمليات الداخلية.'
  ].join('\n'));
  assert.ok(craft.findings.some(f => f.code === 'PASSIVE_DUTY_LEAD'));
  assert.ok(craft.findings.some(f => f.code === 'REPEATED_OPENER'));
  assert.ok(craft.findings.some(f => f.code === 'AR_CALQUE'));

  // Exact 40/60 weighting matches agents/critic.md
  assert.equal(RECRUITER_WEIGHT, 0.4);
  assert.equal(HIRING_MANAGER_WEIGHT, 0.6);

  const brief = buildBlindLlmReviewBrief(
    { title: 'Finance Director', requirementsText: 'IFRS EBITDA forecasting budget' },
    { type: 'cv', content: 'Alex Rivera alex@example.com Led IFRS forecasting and reduced variance by 20%.' },
    { dossier: DOSSIER }
  );
  assert.equal(brief.roleFamily, 'finance');
  assert.equal(brief.weights.recruiter, 0.4);
  assert.equal(brief.weights.hiringManager, 0.6);

  const check = validateBlindReviewResponse({
    recruiter: { score: 4.0, findings: [{ quote: 'Led IFRS forecasting', issue: 'Clear', fix: 'Add scope' }] },
    hiringManager: { score: 5.0, findings: [{ quote: 'reduced variance by 20%', issue: 'Strong', fix: 'None' }] }
  }, brief.draft.content);
  assert.equal(check.valid, true);
  assert.equal(check.overallScore, 4.6); // 4.0*0.4 + 5.0*0.6 = 4.6

  const badQuote = validateBlindReviewResponse({
    recruiter: { score: 4.0, findings: [{ quote: 'nonexistent quote', issue: 'Bad', fix: 'Fix' }] },
    hiringManager: { score: 4.0, findings: [] }
  }, brief.draft.content);
  assert.equal(badQuote.valid, false);

  // Changing reqText alters HM score/feedback (fixes dead reqText defect)
  const finDraft = 'Summary: Finance Director.\nExperience\nFinance Director, Acme\n- Directed IFRS budgeting and EBITDA forecasting cutting close cycle by 35%.\nEducation: MBA\nSkills: IFRS, EBITDA, SAP, Forecasting';
  const aligned = BlindReviewPanel.evaluate({ title: 'Finance Director', requirementsText: 'IFRS EBITDA forecasting budgeting SAP' }, { type: 'cv', content: finDraft });
  const unrelated = BlindReviewPanel.evaluate({ title: 'Pastry Chef', requirementsText: 'Chocolate tempering viennoiserie sugar work' }, { type: 'cv', content: finDraft });
  assert.ok(aligned.hiringManager.score > unrelated.hiringManager.score);
});
