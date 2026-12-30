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

// POSIX filesystem paths (e.g. /Users/alice, /home/bob/cv.pdf, /var/log/app) must be matched
// literally unless prefixed with "regex:".
const POSIX_PATH_RE = /^\/(?:Users|home|root|var|tmp|opt|etc|usr|mnt|srv|private|Applications|Volumes)\//;

function parseDenylistLine(trimmed, lineNumber) {
  if (trimmed.startsWith('regex:')) {
    const expr = trimmed.slice('regex:'.length).trim();
    const m = expr.match(/^\/(.+)\/([dgimsuvy]*)$/);
    const body = m ? m[1] : expr;
    const rawFlags = m ? m[2] : 'i';
    const flags = Array.from(new Set((rawFlags.replace(/[^imus]/g, '') + 'g').split(''))).join('');
    try {
      return { entry: { kind: 'regex', pattern: new RegExp(body, flags), label: 'denylist' }, error: null };
    } catch (err) {
      return { entry: null, error: { line: lineNumber, reason: `Invalid regex rule (${err.message})` } };
    }
  }
  const slashMatch = !POSIX_PATH_RE.test(trimmed) && trimmed.match(/^\/([^/]+(?:\/[^/]+)*)\/([imus]*)$/);
  if (slashMatch) {
    const body = slashMatch[1];
    const flags = Array.from(new Set((slashMatch[2] + 'g').split(''))).join('');
    try {
      return { entry: { kind: 'regex', pattern: new RegExp(body, flags), label: 'denylist' }, error: null };
    } catch (err) {
      return { entry: null, error: { line: lineNumber, reason: `Invalid regex rule (${err.message})` } };
    }
  }
  const esc = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { entry: { kind: 'literal', pattern: new RegExp(esc, 'gi'), label: 'denylist' }, error: null };
}

function loadDenylistEntries(workspaceDir) {
  const filePath = path.join(path.resolve(workspaceDir || process.cwd()), '.pii-denylist');
  if (!fs.existsSync(filePath)) return { configured: false, filePath, entries: [], errors: [] };
  const raw = fs.readFileSync(filePath, 'utf8');
  const entries = [];
  const errors = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parsed = parseDenylistLine(trimmed, i + 1);
    if (parsed.error) errors.push(parsed.error);
    else if (parsed.entry) entries.push(parsed.entry);
  }
  return { configured: true, filePath, entries, errors };
}

const BUILTIN_PATTERNS = Object.freeze([
  { category: 'emails', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, mask: '[EMAIL_REDACTED]' },
  { category: 'ibans', re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, mask: '[IBAN_REDACTED]' },
  { category: 'phones', re: /(?:\+\d{1,3}[\s.-]?\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\+\d{8,15}|00966\d{8,9}|\b05\d{8}\b|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]\d{3,4}|\b\d{2,4}[\s.-]\d{3,4}[\s.-]\d{3,4})\b/g, mask: '[PHONE_REDACTED]' },
  // Context-aware national ID / Iqama matcher avoids corrupting 10-digit Unix epoch timestamps (16xxxxxxxx–19xxxxxxxx).
  { category: 'nationalIds', re: /\b(?:(?:iqama|national\s*id|nid|id\s*(?:no|number|#)|هوية|اقامة|إقامة)\s*[:#-]?\s*)?([12]\d{9})\b/gi, mask: '[ID_REDACTED]', isContextId: true },
  // Support Windows paths (incl. spaced folders, dotted dirs like "v1.2", and dotted filenames like "CV.v2 Jane Doe.pdf") without consuming trailing prose.
  { category: 'localPaths', re: /(?:[A-Za-z]:\\Users\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]+?\.(?:pdf|docx?|xlsx?|pptx?|txt|md|rtf|csv|json|ya?ml|html?|xml|zip|tar|gz|png|jpe?g|webp|svg|log|env|key|pem|tex|js|cjs|mjs|ts|py)(?![\\\w])|[A-Za-z]:\\Users\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]+?\.[A-Za-z0-9]{1,8}(?![\\\w])|[A-Za-z]:\\Users\\[^\s"'`<>|]+|\/(?:Users|home)\/[^\s"'`<>|]+)/gi, mask: '[PATH_REDACTED]' }
]);

function isLikelyEpochTimestamp(digits, fullText, index) {
  if (!/^1[5-9]\d{8}$/.test(digits)) return false;
  // Only inspect immediately preceding context so a later label ("... 1735600000 vs iqama 2123456789") never matches.
  const ctx = fullText.slice(Math.max(0, index - 24), index).toLowerCase();
  if (/(?:iqama|national|nid|id\s*(?:no|num|#)|هوية|اقامة|إقامة)\s*[:#-]?\s*$/.test(ctx)) return false;
  return true;
}

function getPrivacyStatus(workspaceDir) {
  const dl = loadDenylistEntries(workspaceDir);
  return {
    denylistConfigured: dl.configured,
    denylistPath: dl.filePath,
    denylistRulesCount: dl.entries.length,
    denylistErrors: dl.errors,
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

  const dl = options.workspaceDir ? loadDenylistEntries(options.workspaceDir) : { entries: [], errors: [] };
  if (dl.errors && dl.errors.length > 0 && options.failOnInvalidDenylist !== false) {
    const details = dl.errors.map(e => `line ${e.line}: ${e.reason}`).join('; ');
    throw new Error(`PRIVACY_DENYLIST_ERROR: Invalid .pii-denylist rule(s) — ${details}`);
  }
  for (const entry of dl.entries) {
    entry.pattern.lastIndex = 0;
    out = out.replace(entry.pattern, () => {
      categories.denylist += 1;
      return '[DENYLIST_REDACTED]';
    });
  }

  for (const p of BUILTIN_PATTERNS) {
    p.re.lastIndex = 0;
    if (p.isContextId) {
      const source = out;
      out = out.replace(p.re, (match, digits, offset) => {
        const hasLabel = match.length > digits.length;
        if (!hasLabel && isLikelyEpochTimestamp(digits, source, offset)) return match;
        categories[p.category] += 1;
        return hasLabel ? match.slice(0, match.length - digits.length) + p.mask : p.mask;
      });
    } else {
      out = out.replace(p.re, () => {
        categories[p.category] += 1;
        return p.mask;
      });
    }
  }

  const scrubbedCount = Object.values(categories).reduce((a, b) => a + b, 0);
  return {
    text: out,
    scrubbedCount,
    categories,
    denylistErrors: dl.errors || [],
    bestEffortNotice: 'Automated scrubbing is best-effort; always preview output before sharing externally.'
  };
}

module.exports = {
  loadDenylistEntries,
  getPrivacyStatus,
  scrubOutboundText
};
