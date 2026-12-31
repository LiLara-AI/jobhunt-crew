'use strict';

/**
 * JobHunt Crew — Draft-Only Formal Application Email & Proactive Pitch Generator
 *
 * ZERO mail transport, ZERO SMTP, ZERO network egress anywhere in this module.
 * - Strictly honors full `CONFIRM` quarantine (unconfirmed claims, employers,
 *   candidate title/summary/contact tags never enter outbound drafts).
 * - Runs `ClaimVerifier` AND `VoiceHumanizer.analyze()` before releasing text.
 * - Fail-closed: if claim verification fails, `blocked: true` and `body: null`.
 *
 * @module lib/crew/email-and-pitch
 */

const { ClaimVerifier } = require('../honest-cv/verify-claims');
const { filterVisibleClaims, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('../honest-cv/dossier');
const { VoiceHumanizer } = require('../honest-cv/voice-humanizer');
const { sanitizeUntrustedText } = require('../guardrails/untrusted-content');

function isVerifiedEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.pendingConfirmation === true) return false;
  if (entry.status !== undefined && String(entry.status).trim().toUpperCase() !== 'VERIFIED') return false;
  return !claimHasConfirmMarker(entry);
}

function getVerifiedClaims(dossier = {}, options = {}) {
  const claims = filterVisibleClaims(dossier, { allowAsk: options.allowAsk }).visible;
  return claims.filter(c => {
    if (!isVerifiedEntry(c)) return false;
    return Boolean(String(c.text || '').trim());
  });
}

function getSafeCandidateContact(dossier = {}) {
  const c = (dossier && dossier.candidate) || {};
  const blocked = c.pendingConfirmation === true;
  const safeVal = (v, statusKeys = []) => {
    if (blocked) return '';
    for (const statusKey of statusKeys) {
      if (c[statusKey] !== undefined && String(c[statusKey]).trim().toUpperCase() !== 'VERIFIED') return '';
    }
    const s = v === null || v === undefined ? '' : String(v).trim();
    return /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s) ? '' : s;
  };
  return {
    name: safeVal(c.name, ['nameStatus']),
    title: safeVal(c.currentTitle, TITLE_STATUS_KEYS),
    email: safeVal(c.email, ['emailStatus']),
    phone: safeVal(c.phone, ['phoneStatus']),
    location: safeVal(c.location, ['locationStatus']),
    linkedin: safeVal(c.linkedin || c.linkedIn || c.linkedinUrl, ['linkedinStatus'])
  };
}

const KNOWN_CREDENTIALS_RE = /\b(CKA|CKAD|CKS|CISSP|CISM|CISA|PMP|PgMP|PHR|SPHR|CFA|CPA|ACCA|Ph\.?D\.?|MBA|AWS\s+Certified\s+[A-Za-z ]+)\b/gi;

function checkFabricatedCredentials(body, dossier) {
  const found = body.match(KNOWN_CREDENTIALS_RE);
  if (!found || found.length === 0) return [];
  const d = dossier && typeof dossier === 'object' ? dossier : {};
  const verifiedPool = [
    ...(Array.isArray(d.certifications) ? d.certifications.filter(isVerifiedEntry).map(x => `${x.name || ''} ${x.issuer || ''}`) : []),
    ...(Array.isArray(d.degrees) ? d.degrees.filter(isVerifiedEntry).map(x => `${x.degree || ''} ${x.institution || ''}`) : []),
    ...(Array.isArray(d.claims) ? d.claims.filter(isVerifiedEntry).map(x => String(x.text || '')) : [])
  ].join(' ').toLowerCase();
  const missing = [];
  for (const cred of new Set(found.map(f => f.trim()))) {
    const esc = cred.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const credRe = new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, 'i');
    if (!credRe.test(verifiedPool)) missing.push(cred);
  }
  return missing;
}

function stripClaimMarkers(text) {
  return String(text || '')
    .replace(/\[C-\d+[A-Za-z0-9_-]*\]\s*/g, '')
    .replace(/[ \t]+([.,;!?])/g, '$1')
    .replace(/[ \t]+(\r?\n)/g, '$1');
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
}

function verifyAndPolishCheck(body, dossier, options = {}) {
  const claimResult = ClaimVerifier.verifyDraft(dossier || {}, body, {
    claimIds: options.claimIds || [],
    targetCompany: options.targetCompany
  });
  const missingCreds = checkFabricatedCredentials(body, dossier);
  const voiceResult = VoiceHumanizer.detectVoiceIssues(body, { lang: 'auto' });
  const hasConfirmMarker = /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(body);
  const blockingVoiceIssues = Array.isArray(voiceResult.issues)
    ? voiceResult.issues.filter(i => i && i.suggestionOnly === false)
    : [];
  const voiceBlocked = blockingVoiceIssues.length > 0;
  const passed = Boolean(claimResult.passed) && !hasConfirmMarker && missingCreds.length === 0 && !voiceBlocked;
  return {
    passed,
    hasConfirmMarker,
    missingCreds,
    voiceBlocked,
    claimResult,
    voiceResult
  };
}

function selectRelevantClaims(verifiedClaims, contextText, maxCount = 2) {
  if (verifiedClaims.length === 0) return [];
  const tokens = String(contextText || '')
    .toLowerCase()
    .split(/[^a-z0-9\u0600-\u06FF+#.]+/)
    .filter(t => t.length >= 3);
  const scored = verifiedClaims.map((claim, idx) => {
    const low = String(claim.text || '').toLowerCase();
    let hits = 0;
    for (const tok of tokens) {
      if (low.includes(tok)) hits += 1;
    }
    return { claim, hits, idx };
  });
  scored.sort((a, b) => (b.hits - a.hits) || (a.idx - b.idx));
  return scored.slice(0, maxCount).map(s => s.claim);
}

/**
 * Drafts a formal recruiter/referral/direct application email. Strictly draft-only.
 */
function draftApplicationEmail({ dossier = {}, job = {}, channel = 'direct', evaluation = null, recipientName = '', overrideBody = null } = {}) {
  const contact = getSafeCandidateContact(dossier);
  const verifiedClaims = getVerifiedClaims(dossier);
  const company = sanitizeHeaderValue(sanitizeUntrustedText(String(job.company || 'Hiring Team'))) || 'Hiring Team';
  const title = sanitizeHeaderValue(sanitizeUntrustedText(String(job.title || 'the open position'))) || 'the open position';
  const greetingName = sanitizeHeaderValue(sanitizeUntrustedText(String(recipientName || '')));
  const greeting = greetingName ? `Dear ${greetingName},` : (channel === 'recruiter' ? `Hello ${company} Recruiting Team,` : `Dear ${company} Hiring Team,`);

  const evalSummary = (evaluation && typeof evaluation === 'object' && evaluation.sections && evaluation.sections.A)
    ? sanitizeUntrustedText(String(evaluation.sections.A.archetype || '')).replace(/_/g, ' ')
    : '';
  const selected = selectRelevantClaims(verifiedClaims, `${title} ${job.description || job.jdText || ''} ${evalSummary}`, 2);

  let verifyTargetBody;
  let signatureLines = [];
  if (typeof overrideBody === 'string' && overrideBody.trim()) {
    verifyTargetBody = overrideBody.trim();
  } else {
    const lines = [
      greeting,
      '',
      `I am writing to apply for the ${title} role at ${company}.`
    ];
    if (selected.length > 0) {
      lines.push('', 'Selected verified highlights relevant to this role:');
      for (const cl of selected) {
        const tag = cl.id ? `[${cl.id}] ` : '';
        lines.push(`- ${tag}${String(cl.text).trim()}`);
      }
    }
    lines.push(
      '',
      'I have attached my tailored CV for your review and would welcome a conversation regarding next steps.',
      '',
      'Best regards,',
      contact.name || 'Candidate'
    );
    if (contact.title) lines.push(contact.title);
    verifyTargetBody = lines.join('\n');
    // Append contact line (which may include phone or LinkedIn numeric slug!) AFTER ClaimVerifier
    const contactLine = [contact.email, contact.phone, contact.linkedin].filter(Boolean).join(' | ');
    if (contactLine) signatureLines.push(contactLine);
  }

  const check = verifyAndPolishCheck(verifyTargetBody, dossier, {
    claimIds: typeof overrideBody === 'string' ? [] : selected.map(c => c.id).filter(Boolean),
    targetCompany: company
  });
  const subject = sanitizeHeaderValue(
    channel === 'referral'
      ? `Referral Introduction — ${title} at ${company}${contact.name ? ` (${contact.name})` : ''}`
      : `Application: ${title}${contact.name ? ` — ${contact.name}` : ''}`
  );

  const contactBlock = [contact.name, contact.title, contact.email, contact.phone, contact.location, contact.linkedin].filter(Boolean).join(' | ');
  const attachments = ['Tailored CV (.pdf or .docx)', 'Cover Letter (optional)'];

  if (!check.passed) {
    return {
      draftOnly: true,
      networkSent: false,
      blocked: true,
      reason: check.hasConfirmMarker
        ? 'Draft withheld: unconfirmed [CONFIRM] marker detected.'
        : (check.missingCreds.length > 0
            ? `Draft withheld: unverified credential(s) detected (${check.missingCreds.join(', ')}).`
            : (check.voiceBlocked
                ? 'Draft withheld: high-severity VoiceHumanizer issue detected.'
                : 'Draft withheld: claim verification failed against verified dossier facts.')),
      channel,
      subject,
      body: null,
      attachments,
      contactBlock,
      claimVerification: check.claimResult,
      voiceAnalysis: check.voiceResult
    };
  }

  // Strip [C-xx] markers from outgoing customer-facing body AFTER verification passes, then append contact signature
  const cleanBody = stripClaimMarkers(verifyTargetBody) + (signatureLines.length ? '\n' + signatureLines.join('\n') : '');

  return {
    draftOnly: true,
    networkSent: false,
    blocked: false,
    channel,
    subject,
    body: cleanBody,
    claimsCited: selected.map(c => c.id).filter(Boolean),
    attachments,
    contactBlock,
    claimVerification: check.claimResult,
    voiceAnalysis: check.voiceResult
  };
}

/**
 * Drafts an unposted-role proactive pitch grounded strictly in verified dossier
 * claims and an evidenced business need. Strictly draft-only.
 */
function draftProactivePitch({ dossier = {}, company = '', targetRole = '', evidencedNeed = '', recipientName = '', overrideBody = null } = {}) {
  const contact = getSafeCandidateContact(dossier);
  const verifiedClaims = getVerifiedClaims(dossier);
  const safeCompany = sanitizeHeaderValue(sanitizeUntrustedText(String(company || 'your team'))) || 'your team';
  const safeRole = sanitizeHeaderValue(sanitizeUntrustedText(String(targetRole || 'an upcoming leadership or specialist role')));
  const safeNeed = sanitizeUntrustedText(String(evidencedNeed || '')).trim();
  const safeRecipient = sanitizeHeaderValue(sanitizeUntrustedText(String(recipientName || '')));
  const greeting = safeRecipient ? `Hello ${safeRecipient},` : `Hello ${safeCompany} Team,`;

  const selected = selectRelevantClaims(verifiedClaims, `${safeRole} ${safeNeed}`, 2);

  let verifyTargetBody;
  let signatureLines = [];
  if (typeof overrideBody === 'string' && overrideBody.trim()) {
    verifyTargetBody = overrideBody.trim();
  } else {
    const lines = [
      greeting,
      '',
      safeNeed
        ? `I saw your team's focus on ${safeNeed}, and wanted to reach out regarding how my background could support ${safeRole}.`
        : `I am reaching out proactively to express interest in contributing in ${safeRole}.`
    ];
    if (selected.length > 0) {
      lines.push('', 'Selected verified outcomes:');
      for (const cl of selected) {
        const tag = cl.id ? `[${cl.id}] ` : '';
        lines.push(`- ${tag}${String(cl.text).trim()}`);
      }
    }
    lines.push(
      '',
      'If this aligns with your upcoming priorities, I would be glad to share a short summary or arrange a brief call.',
      '',
      'Best regards,',
      contact.name || 'Candidate'
    );
    if (contact.title) lines.push(contact.title);
    verifyTargetBody = lines.join('\n');
    // Append contact line (phone / LinkedIn numeric slug) AFTER ClaimVerifier so slugs never trigger METRIC_INFLATION
    const contactLine = [contact.email, contact.phone, contact.linkedin].filter(Boolean).join(' | ');
    if (contactLine) signatureLines.push(contactLine);
  }

  const check = verifyAndPolishCheck(verifyTargetBody, dossier, {
    claimIds: typeof overrideBody === 'string' ? [] : selected.map(c => c.id).filter(Boolean),
    targetCompany: safeCompany
  });
  const subject = sanitizeHeaderValue(`Proactive Note: ${safeRole} — ${safeCompany}`);

  if (!check.passed) {
    return {
      draftOnly: true,
      networkSent: false,
      blocked: true,
      reason: check.hasConfirmMarker
        ? 'Draft withheld: unconfirmed [CONFIRM] marker detected.'
        : (check.missingCreds.length > 0
            ? `Draft withheld: unverified credential(s) detected (${check.missingCreds.join(', ')}).`
            : (check.voiceBlocked
                ? 'Draft withheld: high-severity VoiceHumanizer issue detected.'
                : 'Draft withheld: claim verification failed against verified dossier facts.')),
      subject,
      body: null,
      claimVerification: check.claimResult,
      voiceAnalysis: check.voiceResult
    };
  }

  const cleanBody = stripClaimMarkers(verifyTargetBody) + (signatureLines.length ? '\n' + signatureLines.join('\n') : '');

  return {
    draftOnly: true,
    networkSent: false,
    blocked: false,
    subject,
    body: cleanBody,
    claimsCited: selected.map(c => c.id).filter(Boolean),
    claimVerification: check.claimResult,
    voiceAnalysis: check.voiceResult
  };
}

module.exports = {
  draftApplicationEmail,
  draftProactivePitch
};
