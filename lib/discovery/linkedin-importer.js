'use strict';

/**
 * JobHunt Crew — Local Zero-Login LinkedIn Alert & Connections Importer
 *
 * Clean-room, strictly local parser for:
 * 1. LinkedIn job alert emails (EN + AR, HTML or plain text). Never fetches links.
 * 2. LinkedIn Connections CSV export (handles 3-line Notes preamble, RFC-4180 quotes,
 *    bounded O(N) unclosed-quote safety).
 * 3. Spreadsheet formula injection neutralization (ASCII + fullwidth variants,
 *    even after leading whitespace or quotes).
 * 4. Fuzzy local warm-connection matching against target companies.
 *
 * Zero external dependencies. Zero network egress.
 *
 * @module lib/discovery/linkedin-importer
 */

const { sanitizeUntrustedText, detectPromptInjection } = require('../guardrails/untrusted-content');

const TRACKING_PARAM_PREFIXES = ['utm_', 'mc_', 'lipi', 'licu', 'lici'];
const TRACKING_PARAM_NAMES = new Set([
  'trk', 'trkemail', 'refid', 'trackingid', 'midtoken', 'midsig', 'eid', 'otpToken', 'otptoken',
  'fbclid', 'gclid', 'ref', 'source'
]);

const LEGAL_SUFFIX_RE = /\s+(?:inc\.?|incorporated|llc|l\.l\.c\.?|ltd\.?|limited|corp\.?|corporation|co\.?|company|plc|group|holdings?|gmbh|ag|sa|s\.a\.|bv|b\.v\.|nv)\s*$/i;

const FORMULA_LEAD_CHARS = new Set(['=', '+', '-', '@', '\t', '\r', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20']);

/**
 * Neutralizes CSV/spreadsheet formula injection characters (`=`, `+`, `-`, `@`,
 * `\t`, `\r` AND fullwidth `＝`, `＋`, `－`, `＠`) even when preceded by leading
 * whitespace or quotes. Safe for spreadsheet-bound exports.
 *
 * @param {*} value
 * @returns {string}
 */
function neutralizeCsvFormula(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.length === 0) return '';

  // Skip leading ASCII/Unicode whitespace (incl. NBSP, ideographic space, ZWSP, BOM) and opening quotes
  let idx = 0;
  while (idx < str.length) {
    const ch = str[idx];
    if (ch === '\t' || ch === '\r') {
      return `'${str}`;
    }
    if (
      ch === ' ' || ch === '\n' || ch === '"' || ch === "'" ||
      ch === '\u00A0' || ch === '\u3000' || ch === '\u200B' || ch === '\uFEFF'
    ) {
      idx++;
      continue;
    }
    break;
  }

  if (idx < str.length && FORMULA_LEAD_CHARS.has(str[idx])) {
    return `'${str}`;
  }
  return str;
}

function isLinkedInJobUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim().replace(/&amp;/gi, '&'));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!/(?:^|\.)linkedin\.com$/i.test(parsed.hostname)) return false;
    return /^\/(?:comm\/)?jobs\/view\//i.test(parsed.pathname);
  } catch (_) {
    return false;
  }
}

/**
 * Sanitizes a LinkedIn job URL: allows only http/https and strips tracking params.
 * Never fetches the URL.
 */
function sanitizeAlertJobUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim().replace(/&amp;/gi, '&'));
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const toDelete = [];
  for (const key of parsed.searchParams.keys()) {
    const low = key.toLowerCase();
    if (TRACKING_PARAM_NAMES.has(low) || TRACKING_PARAM_PREFIXES.some(p => low.startsWith(p))) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) parsed.searchParams.delete(key);
  parsed.hash = '';
  return parsed.toString();
}

function normalizeCompanyKey(name) {
  let clean = String(name || '').trim().toLowerCase();
  if (!clean) return '';
  clean = clean.replace(/[,.;:]+$/g, '').trim();
  let prev;
  do {
    prev = clean;
    clean = clean.replace(/[.,]+$/g, '').replace(LEGAL_SUFFIX_RE, '').trim();
  } while (clean !== prev);
  return clean.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function stripTagsQuick(html) {
  let out = '';
  let inTag = false;
  for (let i = 0; i < html.length; i++) {
    const ch = html[i];
    if (ch === '<') {
      inTag = true;
      out += ' ';
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"');
}

function extractAnchorPairsLinear(html) {
  const pairs = [];
  const raw = String(html || '');
  const lower = raw.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
  let pos = 0;
  while (pos < raw.length) {
    const open = lower.indexOf('<a ', pos);
    if (open === -1) break;
    const gt = lower.indexOf('>', open + 3);
    if (gt === -1) break;
    const close = lower.indexOf('</a>', gt + 1);
    if (close === -1) break;
    const attrs = raw.slice(open + 3, gt);
    const hrefMatch = attrs.match(/href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const href = hrefMatch ? (hrefMatch[1] || hrefMatch[2] || hrefMatch[3] || '') : '';
    const innerText = stripTagsQuick(raw.slice(gt + 1, close)).replace(/\s+/g, ' ').trim();
    if (href && isLinkedInJobUrl(href)) {
      pairs.push({ url: href, text: innerText, endIdx: close + 4 });
    }
    pos = close + 4;
  }
  return pairs;
}

/**
 * Parses a raw LinkedIn job alert email (HTML or plain text, EN + AR).
 * Local zero-login extraction; strips tracking params and never fetches links.
 *
 * @param {string} rawHtmlOrText
 * @returns {{ jobs: Array<Object>, untrustedWarnings: Array<Object>, untrustedRiskLevel: string }}
 */
function parseLinkedInAlertEmail(rawHtmlOrText) {
  const raw = typeof rawHtmlOrText === 'string' ? rawHtmlOrText : '';
  if (!raw.trim()) {
    return { jobs: [], untrustedWarnings: [], untrustedRiskLevel: 'none' };
  }

  const scan = detectPromptInjection(raw);
  const cleaned = sanitizeUntrustedText(raw);
  const jobs = [];
  const seenUrls = new Set();

  const pushJob = (title, company, location, rawUrl) => {
    const safeUrl = sanitizeAlertJobUrl(rawUrl);
    if (!safeUrl || seenUrls.has(safeUrl)) return;
    const cleanTitle = sanitizeUntrustedText(String(title || '').replace(/\s+/g, ' ').trim());
    const cleanCompany = sanitizeUntrustedText(String(company || '').replace(/\s+/g, ' ').trim());
    const cleanLocation = sanitizeUntrustedText(String(location || '').replace(/\s+/g, ' ').trim());
    if (!cleanTitle) return;
    seenUrls.add(safeUrl);
    jobs.push({
      title: cleanTitle,
      company: cleanCompany || 'Unknown',
      location: cleanLocation || 'Unknown',
      url: safeUrl,
      source: 'linkedin_alert'
    });
  };

  // Strategy 1: HTML anchor blocks pointing to linkedin.com/jobs/view/...
  const anchors = extractAnchorPairsLinear(cleaned);
  for (const a of anchors) {
    const tailText = stripTagsQuick(cleaned.slice(a.endIdx, a.endIdx + 320))
      .split(/\r?\n/)
      .map(s => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    let title = a.text;
    let company = '';
    let location = '';

    // Support "Title at Company" or "Title - Company - Location" inside link text
    const atMatch = title.match(/^(.+?)\s+(?:at|في)\s+(.+)$/i);
    if (atMatch && tailText.length === 0) {
      title = atMatch[1].trim();
      company = atMatch[2].trim();
    } else if (tailText.length > 0) {
      const metaLine = tailText[0];
      const parts = metaLine.split(/\s*[·•|]\s*|\s+[-–—]\s+/).map(s => s.trim()).filter(Boolean);
      if (parts.length >= 2) {
        company = parts[0];
        location = parts.slice(1).join(', ');
      } else {
        company = metaLine;
        if (tailText[1]) location = tailText[1];
      }
    }

    pushJob(title, company, location, a.url);
  }

  // Strategy 2: Plain-text blocks (EN & AR)
  const plain = stripTagsQuick(cleaned);
  const lines = plain.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const urlMatch = lines[i].match(/(https?:\/\/(?:[a-z0-9-]+\.)*linkedin\.com\/(?:comm\/)?jobs\/view\/[^\s<>]+)/i);
    if (!urlMatch || !isLinkedInJobUrl(urlMatch[1])) continue;
    const url = urlMatch[1];
    if (seenUrls.has(sanitizeAlertJobUrl(url))) continue;

    // Look back up to 3 lines for title / company / location
    const prev1 = lines[i - 1] || '';
    const prev2 = lines[i - 2] || '';
    const prev3 = lines[i - 3] || '';
    let title = '';
    let company = '';
    let location = '';

    if (prev1 && prev1.includes('·')) {
      const parts = prev1.split('·').map(s => s.trim());
      company = parts[0] || '';
      location = parts.slice(1).join(', ');
      title = prev2;
    } else if (prev1 && prev2 && !/https?:\/\//i.test(prev2)) {
      if (prev3 && !/https?:\/\//i.test(prev3) && !/^(?:your job alert|new jobs|تنبيه الوظائف)/i.test(prev3)) {
        title = prev3;
        company = prev2;
        location = prev1;
      } else {
        title = prev2;
        const parts = prev1.split(/\s*[·•|]\s*|\s+[-–—]\s+/).map(s => s.trim()).filter(Boolean);
        company = parts[0] || prev1;
        location = parts.slice(1).join(', ');
      }
    } else {
      title = prev1.replace(/^[-•*]\s*/, '');
    }

    // Handle inline "Title at Company (Location)" / Arabic "مسمى في شركة"
    const enInline = title.match(/^(.+?)\s+at\s+([^()]+?)(?:\s*\(([^)]+)\))?$/i);
    const arInline = title.match(/^(.+?)\s+في\s+([^()]+?)(?:\s*\(([^)]+)\))?$/);
    const inline = enInline || arInline;
    if (inline) {
      title = inline[1].trim();
      if (!company) company = inline[2].trim();
      if (!location && inline[3]) location = inline[3].trim();
    }

    pushJob(title, company, location, url);
  }

  return {
    jobs,
    untrustedWarnings: scan.findings,
    untrustedRiskLevel: scan.riskLevel
  };
}

/**
 * Bounded O(N) RFC-4180 CSV parser with unclosed-quote safety.
 */
function parseCsvRowsLinear(input, maxCells = 100000) {
  const src = String(input || '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let cellCount = 0;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < src.length && src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      if (++cellCount > maxCells) break;
    } else if (ch === '\r') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      if (i + 1 < src.length && src[i + 1] === '\n') i++;
      if (++cellCount > maxCells) break;
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      if (++cellCount > maxCells) break;
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function findHeaderRowIndex(rows) {
  // Handle LinkedIn's 3-line preamble starting with "Notes:"
  const limit = Math.min(rows.length, 10);
  for (let i = 0; i < limit; i++) {
    const cells = rows[i].map(c => String(c || '').trim().toLowerCase());
    if (cells.includes('first name') && (cells.includes('last name') || cells.includes('company'))) {
      return i;
    }
  }
  return 0;
}

/**
 * Parses a local LinkedIn Connections.csv export.
 * Handles LinkedIn's 3-line `Notes:` preamble, preserves raw values internally
 * for accurate matching, and also emits spreadsheet-safe neutralized fields.
 *
 * @param {string} csvText
 * @returns {Array<Object>}
 */
function parseConnectionsCsv(csvText) {
  if (typeof csvText !== 'string' || !csvText.trim()) return [];
  // Strip UTF-8 BOM if present
  const cleanCsv = csvText.charCodeAt(0) === 0xFEFF ? csvText.slice(1) : csvText;
  const rows = parseCsvRowsLinear(cleanCsv);
  if (rows.length === 0) return [];

  const headerIdx = findHeaderRowIndex(rows);
  if (headerIdx >= rows.length) return [];

  const headers = rows[headerIdx].map(h => String(h || '').trim().toLowerCase());
  const col = (names) => headers.findIndex(h => names.includes(h));

  const idxFirst = col(['first name', 'firstname']);
  const idxLast = col(['last name', 'lastname']);
  const idxUrl = col(['url', 'profile url', 'linkedin']);
  const idxEmail = col(['email address', 'email']);
  const idxCompany = col(['company', 'organization']);
  const idxPosition = col(['position', 'title', 'role']);
  const idxConnected = col(['connected on', 'connected']);

  const contacts = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every(c => !String(c || '').trim())) continue;

    const firstName = idxFirst >= 0 ? String(r[idxFirst] || '').trim() : '';
    const lastName = idxLast >= 0 ? String(r[idxLast] || '').trim() : '';
    const name = `${firstName} ${lastName}`.trim();
    const company = idxCompany >= 0 ? String(r[idxCompany] || '').trim() : '';
    const position = idxPosition >= 0 ? String(r[idxPosition] || '').trim() : '';
    const email = idxEmail >= 0 ? String(r[idxEmail] || '').trim() : '';
    const rawProfileUrl = idxUrl >= 0 ? String(r[idxUrl] || '').trim() : '';
    const profileUrl = sanitizeAlertJobUrl(rawProfileUrl) || '';
    const connectedOn = idxConnected >= 0 ? String(r[idxConnected] || '').trim() : '';

    if (!name && !company && !email) continue;

    contacts.push({
      firstName,
      lastName,
      name,
      company,
      position,
      email,
      profileUrl,
      connectedOn,
      // Spreadsheet-safe neutralized copy for optional CSV export
      csvSafe: {
        name: neutralizeCsvFormula(name),
        company: neutralizeCsvFormula(company),
        position: neutralizeCsvFormula(position),
        email: neutralizeCsvFormula(email),
        profileUrl: neutralizeCsvFormula(profileUrl),
        connectedOn: neutralizeCsvFormula(connectedOn)
      }
    });
  }

  return contacts;
}

/**
 * Matches local LinkedIn connections against target companies using legal-suffix-insensitive
 * fuzzy normalization. Strictly local — sends nothing off disk.
 *
 * @param {Array<Object>} connections
 * @param {Array<string>} targetCompanies
 * @returns {Array<{ company: string, normalizedKey: string, matches: Array<Object> }>}
 */
function matchWarmConnections(connections = [], targetCompanies = []) {
  const list = Array.isArray(connections) ? connections : [];
  const targets = Array.isArray(targetCompanies) ? targetCompanies : [];

  const indexed = list
    .map(conn => ({ conn, key: normalizeCompanyKey(conn && conn.company) }))
    .filter(item => item.key.length > 0);

  return targets.map(targetName => {
    const tKey = normalizeCompanyKey(targetName);
    if (!tKey) return { company: String(targetName || ''), normalizedKey: '', matches: [] };
    const tTokens = tKey.split(' ').filter(t => t.length >= 3);

    const matches = [];
    for (const item of indexed) {
      let matchType = null;
      if (item.key === tKey) {
        matchType = 'exact_normalized';
      } else if (tKey.length >= 3 && item.key.length >= 3) {
        const iWords = item.key.split(' ').filter(Boolean);
        const tWords = tKey.split(' ').filter(Boolean);
        const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wordBound = (hay, needle) => new RegExp(`(?:^|\\s)${esc(needle)}(?:$|\\s)`).test(hay);
        if (wordBound(item.key, tKey) || wordBound(tKey, item.key)) {
          matchType = 'boundary_normalized';
        } else if (tTokens.length >= 2 && tTokens.every(tok => iWords.includes(tok))) {
          matchType = 'token_match';
        } else if (tWords.length === 1 && iWords.length === 1 && tKey.length >= 4 && item.key.length >= 4 && tKey === item.key) {
          matchType = 'exact_normalized';
        }
      }

      if (matchType) {
        matches.push({
          name: item.conn.name,
          company: item.conn.company,
          position: item.conn.position,
          profileUrl: item.conn.profileUrl,
          connectedOn: item.conn.connectedOn,
          matchType
        });
      }
    }

    return {
      company: String(targetName),
      normalizedKey: tKey,
      matches
    };
  });
}

module.exports = {
  parseLinkedInAlertEmail,
  neutralizeCsvFormula,
  parseConnectionsCsv,
  matchWarmConnections,
  normalizeCompanyKey,
  sanitizeAlertJobUrl
};
