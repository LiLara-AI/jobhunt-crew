'use strict';

/**
 * JobHunt Crew — Draft-Only Formal Application Email & Proactive Pitch Generator
 *
 * ZERO mail transport, ZERO SMTP, ZERO network egress anywhere in this module.
 * - Strictly honors full `CONFIRM` quarantine (unconfirmed claims, employers,
 *   candidate title/summary/contact tags never enter outbound drafts).
 * - Runs the fact check first: a fact the user never gave returns `blocked: true` with the correction.
 * - Wording advice from `VoiceHumanizer` is returned, never blocking.
 *
 * @module lib/crew/email-and-pitch
 */

const { verifyDraftFacts } = require('../honest-cv/cv-document');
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

function stripClaimMarkers(text) {
  return String(text || '')
    .replace(/\[C-\d+[A-Za-z0-9_-]*\]\s*/g, '')
    .replace(/[ \t]+([.,;!?])/g, '$1')
    .replace(/[ \t]+(\r?\n)/g, '$1');
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
}

/** Facts the user never gave stop an email; wording is only advice. */
function checkBody(body, dossier, job) {
  const claimResult = verifyDraftFacts(body, dossier || {}, { targetCompany: job.company, job });
  return { passed: claimResult.passed, claimResult, voiceResult: VoiceHumanizer.detectVoiceIssues(body, { lang: 'auto' }) };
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
      lines.push('', 'Most relevant to this role:');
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

  const check = checkBody(verifyTargetBody, dossier, { company, title, description: job.description || job.jdText });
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
      reason: `Draft withheld: ${check.claimResult.violations.map(v => `"${v.words}" is not something the user said. ${v.fix}`).join(' ')}`,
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
      lines.push('', 'Some results that may be relevant:');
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

  const check = checkBody(verifyTargetBody, dossier, { company: safeCompany, title: safeRole, description: safeNeed });
  const subject = sanitizeHeaderValue(`Proactive Note: ${safeRole} — ${safeCompany}`);

  if (!check.passed) {
    return {
      draftOnly: true,
      networkSent: false,
      blocked: true,
      reason: `Draft withheld: ${check.claimResult.violations.map(v => `"${v.words}" is not something the user said. ${v.fix}`).join(' ')}`,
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
