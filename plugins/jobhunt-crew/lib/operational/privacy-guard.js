'use strict';

/**
 * JobHunt Crew — Best-Effort Outbound Privacy & PII Scrubber (F7)
 *
 * Reads the local gitignored `.pii-denylist` (literal strings, `/regex/`, `# comments`)
 * and scrubs common structured PII patterns (emails, phones, IBANs, national IDs,
 * local filesystem paths) for sharing logs, diagnostics, or anonymized reports.
 * Always reports per-category counts and notes best-effort scope (human preview required).
 *
 * @module lib/operational/privacy-guard
 */

const fs = require('fs');
const path = require('path');

function loadDenylistEntries(workspaceDir) {
  const filePath = path.join(path.resolve(workspaceDir || process.cwd()), '.pii-denylist');
  if (!fs.existsSync(filePath)) return { configured: false, filePath, entries: [] };
  const raw = fs.readFileSync(filePath, 'utf8');
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
      const lastSlash = trimmed.lastIndexOf('/');
      const body = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1).replace(/[^imu]/g, '') + 'g';
      try {
        entries.push({ kind: 'regex', pattern: new RegExp(body, flags), label: 'denylist' });
      } catch (_) {}
    } else {
      const esc = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      entries.push({ kind: 'literal', pattern: new RegExp(esc, 'gi'), label: 'denylist' });
    }
  }
  return { configured: true, filePath, entries };
}

const BUILTIN_PATTERNS = Object.freeze([
  { category: 'emails', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, mask: '[EMAIL_REDACTED]' },
  { category: 'ibans', re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, mask: '[IBAN_REDACTED]' },
  { category: 'phones', re: /(?:\+\d{1,3}[\s.-]?\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\+\d{8,15}|00966\d{8,9}|\b05\d{8}\b|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]\d{3,4}|\b\d{2,4}[\s.-]\d{3,4}[\s.-]\d{3,4})\b/g, mask: '[PHONE_REDACTED]' },
  { category: 'nationalIds', re: /\b[12]\d{9}\b/g, mask: '[ID_REDACTED]' },
  { category: 'localPaths', re: /(?:[A-Za-z]:\\Users\\[^\s"'`<>|]+|\/(?:Users|home)\/[^\s"'`<>|]+)/g, mask: '[PATH_REDACTED]' }
]);

function getPrivacyStatus(workspaceDir) {
  const dl = loadDenylistEntries(workspaceDir);
  return {
    denylistConfigured: dl.configured,
    denylistPath: dl.filePath,
    denylistRulesCount: dl.entries.length,
    builtinCategories: BUILTIN_PATTERNS.map(p => p.category),
    bestEffortNotice: 'Automated scrubbing is best-effort; always preview output before sharing externally.'
  };
}

function scrubOutboundText(text, options = {}) {
  let out = String(text || '');
  const categories = {
    denylist: 0,
    emails: 0,
    ibans: 0,
    phones: 0,
    nationalIds: 0,
    localPaths: 0
  };

  const dl = options.workspaceDir ? loadDenylistEntries(options.workspaceDir) : { entries: [] };
  for (const entry of dl.entries) {
    entry.pattern.lastIndex = 0;
    out = out.replace(entry.pattern, () => {
      categories.denylist += 1;
      return '[DENYLIST_REDACTED]';
    });
  }

  for (const p of BUILTIN_PATTERNS) {
    p.re.lastIndex = 0;
    out = out.replace(p.re, () => {
      categories[p.category] += 1;
      return p.mask;
    });
  }

  const scrubbedCount = Object.values(categories).reduce((a, b) => a + b, 0);
  return {
    text: out,
    scrubbedCount,
    categories,
    bestEffortNotice: 'Automated scrubbing is best-effort; always preview output before sharing externally.'
  };
}

module.exports = {
  loadDenylistEntries,
  getPrivacyStatus,
  scrubOutboundText
};
