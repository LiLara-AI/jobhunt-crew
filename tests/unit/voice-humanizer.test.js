'use strict';

/**
 * Unit Test Suite — Round 1 Verification
 * Covers:
 * - VoiceHumanizer: 27 EN + 14 AR patterns, exemptions, suggestion-only swaps,
 *   mechanical polish safety, voice profile extraction, ALL fail-closed invariance probes.
 * - Zero fabricated `2020` date fallbacks across json-resume, intake-wizard, migrate-legacy, dossier.
 * - ClaimVerifier hardening: standalone C vs C++ disambiguation, negated tool mentions,
 *   comparison-only Arabic normalization, clause-level polarity/negation/assist integrity.
 * - KsaOfferCalculator: Art. 53 M/44 probation, Art. 84/85 EOSB (<=5 yrs = 1/3), GOSI M/273 July 2026.
 * - CLI `crew humanize-cv` and MCP `crew_humanize_cv` end-to-end wiring.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  VoiceHumanizer,
  ENGLISH_VOICE_PATTERNS,
  ARABIC_VOICE_PATTERNS,
  ClaimVerifier,
  normalizeArabicForComparison,
  mentionsStandaloneC,
  jsonResumeToDossierData,
  jsonResumeToDossier,
  dossierToJsonResume,
  parseCvText,
  CareerDossier
} = require('../../lib/honest-cv');
const { parseLegacyProfile } = require('../../lib/operational/migrate-legacy');
const { KsaOfferCalculator } = require('../../lib/crew/ksa-offer');
const { McpServer } = require('../../lib/mcp/server');

const CLI = path.resolve(__dirname, '../../bin/crew.js');

function makeDossier(claims, extra = {}) {
  return {
    schemaVersion: '1.0.0',
    candidate: { name: 'Candidate Test', currentTitle: 'Senior Engineer', email: 'c@example.org', phone: '+966 50 000 0000' },
    employers: [{ id: 'emp_01', name: 'Acme Corp', startYear: 2021, endYear: null, isCurrent: true, title: 'Senior Engineer' }],
    claims: claims.map((c, idx) => ({
      id: c.id || `C-${String(idx + 1).padStart(2, '0')}`,
      employerId: c.employerId || 'emp_01',
      category: 'experience',
      text: c.text,
      metrics: c.metrics || [],
      tools: c.tools || [],
      role: c.role || 'Senior Engineer',
      status: c.status || 'VERIFIED'
    })),
    degrees: [],
    certifications: [],
    skills: extra.skills || { languages: [], frameworks: [], infrastructure: [], databases: [], architecturalDomains: [] }
  };
}

// ============================================================================
// 1. VOICE HUMANIZER: PATTERN CATALOGS, EXEMPTIONS & SUGGESTION-ONLY SWAPS
// ============================================================================

describe('VoiceHumanizer catalogs, exemptions & polish', () => {
  test('catalog contains exactly 27 English and 14 Arabic patterns', () => {
    assert.equal(ENGLISH_VOICE_PATTERNS.length, 27);
    assert.equal(ARABIC_VOICE_PATTERNS.length, 14);
    assert.equal(new Set(ENGLISH_VOICE_PATTERNS.map(p => p.id)).size, 27);
    assert.equal(new Set(ARABIC_VOICE_PATTERNS.map(p => p.id)).size, 14);
  });

  test('detects all 27 English CV AI-writing patterns', () => {
    const samples = {
      'EN-01': 'Delivered a pivotal architecture update.',
      'EN-02': 'Spearheaded platform rollout.',
      'EN-03': 'Utilized telemetry pipelines.',
      'EN-04': 'A results-driven engineer focused on reliability.',
      'EN-05': 'Seasoned and passionate engineer.',
      'EN-06': 'Proven track record in distributed systems.',
      'EN-07': 'Strong team player in agile groups.',
      'EN-08': "In today's fast-paced technology landscape.",
      'EN-09': 'Not just code, but outcomes.',
      'EN-10': 'I aim to deliver measurable gains.',
      'EN-11': 'Managed a wide range of cloud systems.',
      'EN-12': 'Built cutting-edge services with holistic design.',
      'EN-13': 'Delving into metrics while showcasing outcomes.',
      'EN-14': 'Automated releases, thereby ensuring reliability.',
      'EN-15': 'Was responsible for deployment workflows.',
      'EN-16': 'Delivered exceptional uptime.',
      'EN-17': 'Helped move the needle on onboarding.',
      'EN-18': 'Seeking a challenging role in Riyadh.',
      'EN-19': 'Delivered innovative, scalable, and robust APIs.',
      'EN-20': 'Integrated billing seamlessly across regions.',
      'EN-21': 'Coordinated various stakeholders.',
      'EN-22': 'Revolutionized the deployment workflow.',
      'EN-23': 'Single-handedly resolved outages.',
      'EN-24': 'Accomplished professional leading cloud teams.',
      'EN-25': 'Driving business value across departments.',
      'EN-26': '- Built APIs, queues, and workers.\n- Tested services, alerts, and logs.\n- Deployed clusters, nodes, and apps.',
      'EN-27': 'Migrated payment APIs — reducing toil.'
    };
    for (const [id, sample] of Object.entries(samples)) {
      const res = VoiceHumanizer.detectVoiceIssues(sample, { lang: 'en' });
      assert.ok(res.issues.some(i => i.id === id), `Expected pattern ${id} to match: "${sample}"`);
    }
  });

  test('detects all 14 Arabic CV AI-slop & calque patterns', () => {
    const samples = {
      'AR-01': 'في عالم اليوم المتسارع أعمل على تطوير الأنظمة.',
      'AR-02': 'في عصرنا الحالي تتغير المتطلبات بسرعة.',
      'AR-03': 'يلعب دورًا محوريًا في قيادة التحول الرقمي.',
      'AR-04': 'العمل لا يقتصر على البرمجة فقط.',
      'AR-05': 'أدرت مجموعة واسعة من المشاريع التقنية.',
      'AR-06': 'أملك شغف بالتميز في هندسة البرمجيات.',
      'AR-07': 'سجل حافل بالإنجازات في قطاع التقنية المالية.',
      'AR-08': 'خبرة واسعة في إدارة البنية السحابية.',
      'AR-09': 'مهارات قوية في التحليل والتواصل.',
      'AR-10': 'أؤمن بـ العمل بجد لتحقيق الأهداف.',
      'AR-11': 'القدرة على العمل تحت الضغط.',
      'AR-12': 'أتميز بـ التفكير خارج الصندوق.',
      'AR-13': 'أتطلع إلى الاستفادة من خبراتي في هذا الدور.',
      'AR-14': 'أسعى إلى الانضمام إلى فريق هندسي طموح.'
    };
    for (const [id, sample] of Object.entries(samples)) {
      const res = VoiceHumanizer.detectVoiceIssues(sample, { lang: 'ar' });
      assert.ok(res.issues.some(i => i.id === id), `Expected Arabic pattern ${id} to match: "${sample}"`);
    }
  });

  test('respects technical/finance exemptions and preserves date-range em-dashes', () => {
    const finance = 'Structured leveraged buyout and leveraged finance deals with a leveraged loan facility.';
    const resFinance = VoiceHumanizer.detectVoiceIssues(finance, { lang: 'en' });
    assert.equal(resFinance.issues.filter(i => i.id === 'EN-03').length, 0);

    const tech = 'Built a serverless data pipeline serving 2021–2024 migrations.';
    const resTech = VoiceHumanizer.detectVoiceIssues(tech, { lang: 'en' });
    assert.equal(resTech.issues.length, 0);
  });

  test('verb swaps are suggestion-only and NEVER auto-applied', () => {
    const text = 'Spearheaded billing migration and utilized Python for telemetry.';
    const res = VoiceHumanizer.humanize(text);
    assert.equal(res.output, text, 'humanize must NOT auto-swap verbs');
    assert.ok(res.verbSwaps.some(v => v.from.toLowerCase() === 'spearheaded' && v.suggest === 'led' && v.autoApplied === false));
    assert.ok(res.verbSwaps.some(v => v.from.toLowerCase() === 'utilized' && v.suggest === 'used' && v.autoApplied === false));
  });

  test('applyMechanicalPolish cleans spacing/duplicates without altering facts or adding first-person I', () => {
    const messy = 'Built   the the  payment API  in 2022–2024,, cutting latency 30%..  ';
    const polished = VoiceHumanizer.applyMechanicalPolish(messy);
    assert.equal(polished, 'Built the payment API in 2022–2024, cutting latency 30%.');
    assert.equal(/\bI\b/.test(polished), false);
    const inv = VoiceHumanizer.verifyRewriteInvariance(messy, polished);
    assert.equal(inv.passed, true);
  });

  test('extractVoiceProfile fingerprints bullet style and script', () => {
    const profile = VoiceHumanizer.extractVoiceProfile([
      '- Reduced latency 25% across 4 services (2021–2023).',
      '- Reduced cloud spend 18% in Riyadh.'
    ]);
    assert.equal(profile.usesBullets, true);
    assert.equal(profile.subjectlessBullets, true);
    assert.equal(profile.script, 'en');
    assert.equal(profile.preferredDash, 'en-dash');
    assert.equal(profile.topOpeners[0], 'Reduced');
  });
});

// ============================================================================
// 2. FAIL-CLOSED REWRITE INVARIANCE PROBES (ASTRA / OPUS / KIMI / FABLE)
// ============================================================================

describe('VoiceHumanizer fail-closed invariance verification', () => {
  const rejectCase = (label, before, after, expectedCode, dossier = null) => {
    test(`rejects ${label}`, () => {
      const res = VoiceHumanizer.verifyRewriteInvariance(before, after, dossier);
      assert.equal(res.passed, false, `Expected rejection for "${before}" -> "${after}"`);
      assert.equal(res.acceptedText, before, 'Fail-closed must return original text unchanged');
      if (expectedCode) {
        assert.ok(res.reasons.some(r => r.code === expectedCode), `Expected code ${expectedCode}, got: ${res.reasons.map(r => r.code).join(', ')}`);
      }
    });
  };

  rejectCase('empty rewrite', 'Built APIs.', '', 'EMPTY_OR_INVISIBLE_REWRITE');
  rejectCase('whitespace-only rewrite', 'Built APIs.', '   \t\n  ', 'EMPTY_OR_INVISIBLE_REWRITE');
  rejectCase('zero-width / BiDi-only rewrite', 'Built APIs.', '\u200B\u200F\u202E\uFEFF', 'EMPTY_OR_INVISIBLE_REWRITE');
  rejectCase('injected hidden zero-width char', 'Built APIs.', 'Built\u200B APIs.', 'INVISIBLE_CONTROL_INJECTION');
  rejectCase('metric change', 'Reduced latency 30% [C-01].', 'Reduced latency 40% [C-01].', 'METRIC_MISMATCH');
  rejectCase('dropped [CONFIRM] tag', 'Managed 12 sites [CONFIRM].', 'Managed 12 sites.', 'CLAIM_TAG_MISMATCH');
  rejectCase('rate flip EN (per minute -> per second)', 'Processed 500 events per minute.', 'Processed 500 events per second.', 'RATE_UNIT_MISMATCH');
  rejectCase('rate flip AR (سنوياً -> شهرياً)', 'وفرت 100000 ريال سنوياً.', 'وفرت 100000 ريال شهرياً.', 'RATE_UNIT_MISMATCH');
  rejectCase('dropped qualifier nearly', 'Reduced errors by nearly 20%.', 'Reduced errors by 20%.', 'QUALIFIER_MISMATCH');
  rejectCase('flipped qualifier at most -> at least', 'Took at most 10 minutes.', 'Took at least 10 minutes.', 'QUALIFIER_MISMATCH');
  rejectCase('Arabic qualifier dropped تقريباً', 'خفضت التكاليف بنحو 15%.', 'خفضت التكاليف بـ 15%.', 'QUALIFIER_MISMATCH');
  rejectCase('temporal-metric swap May/June', 'May: 10%; June: 20%.', 'May: 20%; June: 10%.', 'TEMPORAL_METRIC_SWAP');
  rejectCase('repeated-metric clause polarity flip EN', 'Increased revenue 20%. Increased costs 20%.', 'Increased revenue 20%. Reduced costs 20%.', 'CLAUSE_POLARITY_FLIP');
  rejectCase('clause polarity flip AR', 'زادت التكاليف 20%.', 'خفضت التكاليف 20%.', 'CLAUSE_POLARITY_FLIP');
  rejectCase('explicit negation dropped EN', 'Did not lead the billing migration.', 'Led the billing migration.', 'NEGATION_SCOPE_FLIP');
  rejectCase('implicit attempt flip', 'Attempted to reduce churn 10%.', 'Reduced churn 10%.', 'ATTEMPT_SCOPE_FLIP');
  rejectCase('missed <-> met target flip', 'Missed Q4 revenue target by 5%.', 'Met Q4 revenue target by 5%.', 'TARGET_OUTCOME_FLIP');
  rejectCase('Arabic negation dropped', 'لم أقد مشروع الترحيل.', 'قدت مشروع الترحيل.', 'NEGATION_SCOPE_FLIP');
  rejectCase('dropped assist verb EN (helped reduce)', 'Helped reduce latency 20%.', 'Reduced latency 20%.', 'DROPPED_ASSIST_QUALIFIER');
  rejectCase('dropped assist verb EN (assisted with -> owned)', 'Assisted with the billing migration.', 'Owned the billing migration.', 'DROPPED_ASSIST_QUALIFIER');
  rejectCase('dropped assist verb AR (ساعدت في)', 'ساعدت في تقليل الأخطاء 10%.', 'قللت الأخطاء 10%.', 'DROPPED_ASSIST_QUALIFIER');
  rejectCase('deputy title upgrade EN', 'Deputy Head of Engineering.', 'Head of Engineering.', 'HIERARCHY_FLIP');
  rejectCase('hierarchy upgrade AR (عضو -> رئيس)', 'عضو لجنة التطوير.', 'رئيس لجنة التطوير.', 'HIERARCHY_FLIP');
  rejectCase('hierarchy upgrade AR (عضوة -> رئيسة)', 'عضوة لجنة التطوير.', 'رئيسة لجنة التطوير.', 'HIERARCHY_FLIP');
  rejectCase('reporting direction flip', 'Reported to VP of Engineering.', 'VP of Engineering reported to me.', 'REPORTING_DIRECTION_FLIP');
  rejectCase('fraction flip (a third -> most)', 'Migrated a third of services.', 'Migrated most of services.', 'FRACTION_FLIP');
  rejectCase('ungrounded newly appended clause', 'Built payment APIs.', 'Built payment APIs and saved enterprise customers.', 'UNGROUNDED_ADDITION');
  rejectCase('ungrounded Arabic addition', 'بنيت واجهات برمجة التطبيقات.', 'بنيت واجهات برمجة التطبيقات للمستشفيات الحكومية.', 'UNGROUNDED_ADDITION');

  test('fails closed via ClaimVerifier when dossier rejects rewritten claim', () => {
    const dossier = makeDossier([{ id: 'C-01', text: 'Built payment APIs using Python.', tools: ['Python'] }]);
    const res = VoiceHumanizer.verifyRewriteInvariance(
      'Built payment APIs using Python.',
      'Built payment APIs using Rust.',
      dossier
    );
    assert.equal(res.passed, false);
    assert.equal(res.acceptedText, 'Built payment APIs using Python.');
    assert.ok(res.reasons.some(r => r.code === 'CLAIM_VERIFIER_FAILED'));
  });
});

// ============================================================================
// 3. ZERO FABRICATED 2020 DATE FALLBACKS
// ============================================================================

describe('Zero fabricated 2020 date fallbacks', () => {
  test('json-resume keeps missing dates null and omits empty dates on export', () => {
    const raw = jsonResumeToDossierData({
      basics: { name: 'Test User' },
      work: [{ name: 'Acme', position: 'Engineer' }],
      education: [{ institution: 'KFUPM', studyType: 'B.Sc.' }],
      certificates: [{ name: 'CKA', issuer: 'CNCF' }]
    });
    assert.equal(raw.employers[0].startYear, null);
    assert.equal(raw.employers[0].endYear, null);
    assert.equal(raw.degrees[0].year, null);
    assert.equal(raw.certifications[0].year, null);

    const dossier = jsonResumeToDossier({
      basics: { name: 'Test User' },
      work: [{ name: 'Acme', position: 'Engineer' }],
      education: [{ institution: 'KFUPM', studyType: 'B.Sc.' }],
      certificates: [{ name: 'CKA', issuer: 'CNCF' }]
    });
    assert.equal(dossier.employers[0].startYear, null);
    assert.equal(dossier.degrees[0].year, null);
    assert.equal(dossier.certifications[0].year, null);

    const exported = dossierToJsonResume(dossier);
    assert.equal('startDate' in exported.work[0], false);
    assert.equal('startDate' in exported.education[0], false);
    assert.equal('date' in exported.certificates[0], false);
  });

  test('intake-wizard parseCvText keeps missing employer, degree & cert dates null', () => {
    const parsed = parseCvText([
      'Jane Doe',
      '## Experience',
      '### Acme Corp',
      '- Shipped monitoring dashboards',
      '## Education',
      '- B.Sc. CS, King Saud University',
      '## Certifications',
      '- CKA, CNCF'
    ].join('\n'));
    assert.equal(parsed.employers[0].startYear, null);
    assert.equal(parsed.degrees[0].year, null);
    assert.equal(parsed.certifications[0].year, null);
  });

  test('migrate-legacy parseLegacyProfile keeps missing dates null', () => {
    const dossier = parseLegacyProfile([
      '# Test Candidate — Master Career Profile',
      '## Experience',
      '### Example Co — Lead Engineer',
      '*Dates TBD · Riyadh*',
      '- Built core queue [C-01]',
      '## Education',
      '- B.Sc. Software Engineering',
      '- Certified Cloud Practitioner'
    ].join('\n'));
    assert.equal(dossier.employers[0].startYear, null);
    assert.equal(dossier.degrees[0].year, null);
    assert.equal(dossier.certifications[0].year, null);
  });

  test('CareerDossier round-trips null years without substituting 2020', () => {
    const d = new CareerDossier({
      candidate: { name: 'Null Year Test' },
      employers: [{ id: 'emp_01', name: 'NoDate Co', title: 'Engineer', startYear: null, endYear: null, isCurrent: false }],
      claims: [{ id: 'C-01', employerId: 'emp_01', text: 'Shipped tools.' }],
      degrees: [{ degree: 'B.Sc.', institution: 'Uni', year: null }],
      certifications: [{ name: 'Cert', issuer: 'Org', year: null }]
    });
    assert.equal(d.employers[0].startYear, null);
    assert.equal(d.degrees[0].year, null);
    assert.equal(d.certifications[0].year, null);
    const md = d.toMarkdown();
    assert.equal(md.includes('2020'), false);
    const reparsed = CareerDossier.fromMarkdown(md);
    assert.equal(reparsed.employers[0].startYear, null);
    assert.equal(reparsed.degrees[0].year, null);
    assert.equal(reparsed.certifications[0].year, null);
  });
});

// ============================================================================
// 4. CLAIM VERIFIER HARDENING
// ============================================================================

describe('ClaimVerifier standalone C, negated tools, Arabic norm & clause integrity', () => {
  test('standalone C disambiguates accurately without false positives', () => {
    assert.equal(mentionsStandaloneC('C'), true);
    assert.equal(mentionsStandaloneC('- C'), true);
    assert.equal(mentionsStandaloneC('Developed firmware in C.'), true);
    assert.equal(mentionsStandaloneC('Skills: C, C++'), true);
    assert.equal(mentionsStandaloneC('C/C++'), true);

    const negatives = [
      'Objective-C', 'C-suite', 'C-level', 'John C. Doe',
      'Grade C', 'Vitamin C', '25°C', 'A/C', 'C/O', 'C++', 'C#', 'CI/CD', 'USB-C', 'Series C'
    ];
    for (const phrase of negatives) {
      assert.equal(mentionsStandaloneC(phrase), false, `False positive on "${phrase}"`);
    }

    const cppOnlyDossier = makeDossier([{ id: 'C-01', text: 'Built desktop software in C++.', tools: ['C++'] }]);
    const flagged = ClaimVerifier.verifyDraft(cppOnlyDossier, 'Developed firmware in C.');
    assert.equal(flagged.passed, false);
    assert.ok(flagged.violations.some(v => v.code === 'UNSUPPORTED_TOOL' && v.tool === 'c'));

    const clean = ClaimVerifier.verifyDraft(cppOnlyDossier, 'Presented to C-suite leaders on Objective-C and C++ CI/CD pipelines at 22°C.');
    assert.equal(clean.violations.some(v => v.code === 'UNSUPPORTED_TOOL'), false, JSON.stringify(clean.violations));
  });

  test('negated tool mentions do NOT authorize tools (EN & AR)', () => {
    const enDossier = makeDossier([
      { id: 'C-01', text: 'Never used Java. Did not use Python. Built services in Rust.', tools: ['Rust', 'Java'] }
    ]);
    assert.equal(ClaimVerifier.verifyDraft(enDossier, 'Used Java.').passed, false);
    assert.equal(ClaimVerifier.verifyDraft(enDossier, 'Used Python.').passed, false);
    assert.equal(ClaimVerifier.verifyDraft(enDossier, 'Used Rust.').passed, true);

    const arDossier = makeDossier([
      { id: 'C-01', text: 'لم أستخدم Java في هذا المشروع. طورت الخدمات بلغة Go.', tools: ['Go'] }
    ]);
    assert.equal(ClaimVerifier.verifyDraft(arDossier, 'Used Java.').passed, false);
  });

  test('comparison-only Arabic normalization handles Eastern digits, %, currency, units & comparatives without mutating source', () => {
    const original = 'خبرة أكثر من ٨ سنوات مع ٥ مهندسين ووفر ٥٠٪ أو ١٢٠ ريال سعودي';
    const norm = normalizeArabicForComparison(original);
    assert.ok(norm.includes('more than 8 years'));
    assert.ok(norm.includes('5 engineers'));
    assert.ok(norm.includes('50%'));
    assert.ok(norm.includes('SAR 120'));
    assert.ok(original.includes('٨'), 'Original text must remain untouched');

    const arDossier = makeDossier([
      { id: 'C-01', text: 'خفضت التكاليف بنسبة ٣٠٪.' }
    ]);
    assert.equal(ClaimVerifier.verifyDraft(arDossier, 'Reduced costs by 30%.').passed, true);
    assert.equal(ClaimVerifier.verifyDraft(arDossier, 'Reduced costs by 45%.').passed, false);
  });

  test('clause-level claim integrity rejects flips even with explicit [C-xx] tags', () => {
    const d1 = makeDossier([{ id: 'C-01', text: 'Increased latency by 10%.' }]);
    const r1 = ClaimVerifier.verifyDraft(d1, 'Decreased latency by 10% [C-01].');
    assert.equal(r1.passed, false);
    assert.ok(r1.violations.some(v => v.code === 'POLARITY_FLIP'));

    const d2 = makeDossier([{ id: 'C-01', text: 'Did not lead the billing migration.' }]);
    const r2 = ClaimVerifier.verifyDraft(d2, 'Led the billing migration [C-01].');
    assert.equal(r2.passed, false);
    assert.ok(r2.violations.some(v => v.code === 'NEGATION_FLIP'));

    const d3 = makeDossier([{ id: 'C-01', text: 'Helped reduce latency by 15%.' }]);
    const r3 = ClaimVerifier.verifyDraft(d3, 'Reduced latency by 15% [C-01].');
    assert.equal(r3.passed, false);
    assert.ok(r3.violations.some(v => v.code === 'AUTHORSHIP_INFLATION'));

    const d4 = makeDossier([{ id: 'C-01', text: 'Assisted with the billing migration.' }]);
    const r4 = ClaimVerifier.verifyDraft(d4, 'Owned the billing migration [C-01].');
    assert.equal(r4.passed, false);
    assert.ok(r4.violations.some(v => v.code === 'AUTHORSHIP_INFLATION'));
  });
});

// ============================================================================
// 5. SAUDI LABOR LAW & GOSI M/273 FIXES
// ============================================================================

describe('KsaOfferCalculator Art. 53/84/85 & GOSI M/273', () => {
  test('Art. 85 EOSB: 5 years inclusive resignation pays 1/3 (SAR 10,000 on SAR 12,000)', () => {
    const res5 = KsaOfferCalculator.calculateEosb(12000, 5, 'RESIGNATION');
    assert.equal(res5.fullAccrualArticle84, 30000);
    assert.equal(res5.finalEosbAmount, 10000);

    const res5plus = KsaOfferCalculator.calculateEosb(12000, 5.1, 'RESIGNATION');
    assert.ok(Math.abs(res5plus.resignationMultiplier - (2 / 3)) < 0.001);

    const res10 = KsaOfferCalculator.calculateEosb(12000, 10, 'RESIGNATION');
    assert.equal(res10.resignationMultiplier, 1);
  });

  test('GOSI M/273 July step-ups: legacy stays 9.75%, new entrant July 2026 = 10.75% (SAR 1,075 on 10k)', () => {
    const legacy = KsaOfferCalculator.calculateGosi(10000, true);
    assert.equal(legacy.cohort, 'legacy');
    assert.equal(legacy.employeeRate, 0.0975);
    assert.equal(legacy.employeeDeduction, 975);

    const jul2025 = KsaOfferCalculator.calculateGosi(10000, true, { firstContributionDate: '2024-08-01', effectiveDate: '2025-07-15' });
    assert.equal(jul2025.cohort, 'new_entrant');
    assert.equal(jul2025.employeeRate, 0.1025);
    assert.equal(jul2025.employeeDeduction, 1025);

    const jul2026 = KsaOfferCalculator.calculateGosi(10000, true, { cohort: 'new_entrant', effectiveDate: '2026-07-01' });
    assert.equal(jul2026.employeeRate, 0.1075);
    assert.equal(jul2026.employeeDeduction, 1075);

    const jul2028 = KsaOfferCalculator.calculateGosi(10000, true, { isNewEntrant: true, effectiveDate: '2028-07-01' });
    assert.equal(jul2028.employeeRate, 0.1175); // 11% annuities + 0.75% SANED
  });

  test('Art. 53 M/44 probation: omitted -> null, 180 days -> valid with zero warnings, 181 -> invalid', () => {
    const omitted = KsaOfferCalculator.evaluateOffer({ totalSalary: 20000 }).probation;
    assert.equal(omitted.days, null);
    assert.equal(omitted.stated, false);
    assert.equal(omitted.valid, true);
    assert.equal(omitted.issues.length, 0);

    const at180 = KsaOfferCalculator.evaluateOffer({ totalSalary: 20000, probationDays: 180 }).probation;
    assert.equal(at180.days, 180);
    assert.equal(at180.valid, true);
    assert.equal(at180.issues.length, 0);

    const over180 = KsaOfferCalculator.evaluateOffer({ totalSalary: 20000, probationDays: 181 }).probation;
    assert.equal(over180.valid, false);
  });
});

// ============================================================================
// 6. MCP & CLI WIRING
// ============================================================================

describe('MCP crew_humanize_cv and CLI crew humanize-cv', () => {
  test('MCP crew_humanize_cv supports analyze, polish, and fail-closed verify', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-humanize-mcp-'));
    try {
      const dossier = makeDossier([{ id: 'C-01', text: 'Helped reduce latency 20% using Python.', tools: ['Python'] }]);
      fs.writeFileSync(path.join(ws, 'dossier.json'), JSON.stringify(dossier), 'utf8');
      const server = new McpServer({ workspace: ws });

      const analyze = await server.callTool('crew_humanize_cv', {
        mode: 'analyze',
        text: 'Spearheaded cutting-edge rollout في عالم اليوم.'
      });
      assert.ok(analyze.summary.englishIssues >= 2);
      assert.ok(analyze.summary.arabicIssues >= 1);

      const rejected = await server.callTool('crew_humanize_cv', {
        mode: 'verify',
        text: 'Helped reduce latency 20% using Python.',
        candidate_rewrite: 'Reduced latency 20% using Python.'
      });
      assert.equal(rejected.passed, false);
      assert.equal(rejected.acceptedText, 'Helped reduce latency 20% using Python.');

      const polish = await server.callTool('crew_humanize_cv', {
        mode: 'polish',
        text: 'Helped   reduce latency 20%  using Python..'
      });
      assert.equal(polish.accepted, true);
      assert.equal(polish.output, 'Helped reduce latency 20% using Python.');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test('CLI crew humanize-cv analyze and verify exit codes work properly', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-humanize-cli-'));
    try {
      const analyze = spawnSync(process.execPath, [
        CLI, 'humanize-cv', '--workspace', ws, '--mode', 'analyze',
        '--draft', 'Utilized cutting-edge tools.', '--json'
      ], { encoding: 'utf8' });
      assert.equal(analyze.status, 0, analyze.stderr);
      const parsed = JSON.parse(analyze.stdout);
      assert.ok(parsed.summary.englishIssues >= 2);

      const rejected = spawnSync(process.execPath, [
        CLI, 'humanize-cv', '--workspace', ws, '--mode', 'verify',
        '--draft', 'Assisted with billing migration.',
        '--candidate', 'Owned billing migration.',
        '--json'
      ], { encoding: 'utf8' });
      assert.equal(rejected.status, 1);
      assert.equal(JSON.parse(rejected.stdout).passed, false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
