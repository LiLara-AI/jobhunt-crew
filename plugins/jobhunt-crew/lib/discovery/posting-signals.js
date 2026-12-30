'use strict';

/**
 * JobHunt Crew — Posting Legitimacy, Repost, Work-Auth & Liveness Signals
 *
 * Clean-room, zero-dependency helpers providing strictly informational signals:
 * - Repost detection never penalizes scores, hides jobs, or closes vacancies.
 * - Work-authorization detection reads the full JD text (EN + AR) and returns
 *   'unknown' whenever JD text is missing.
 * - Liveness verification REUSES `safeFetchPublicUrl()` from portal-discovery.js;
 *   HTTP 403/429, timeouts, network failures, and login redirects return 'unknown'.
 *   Posting age NEVER closes a vacancy.
 *
 * @module lib/discovery/posting-signals
 */

const { normalizeJobUrl } = require('../guardrails/dedup');
const { safeFetchPublicUrl, extractJsonLdJobPostings } = require('./portal-discovery');
const { sanitizeUntrustedText } = require('../guardrails/untrusted-content');

const CLOSURE_PHRASES_EN = [
  'no longer accepting applications',
  'this job is no longer available',
  'this position has been filled',
  'this role has been filled',
  'position is closed',
  'job has been closed',
  'requisition has been closed',
  'job posting has expired',
  'vacancy has expired',
  'application deadline has passed',
  'we are no longer hiring for this position'
];

const CLOSURE_PHRASES_AR = [
  'تم إغلاق الوظيفة',
  'انتهى التقديم',
  'لم نعد نستقبل طلبات',
  'تم شغل الوظيفة',
  'هذه الوظيفة غير متاحة',
  'انتهت فترة التقديم'
];

const LOGIN_REDIRECT_HINT_RE = /\/(?:login|signin|sign-in|auth|sso|checkpoint)(?:\/|\?|$)/i;

const NO_SPONSORSHIP_PATTERNS = [
  /\bno\s+(?:visa\s+)?sponsorship\b/i,
  /\bvisa\s+sponsorship\s+(?:is\s+)?not\s+(?:available|offered|provided|possible)\b/i,
  /\bsponsorship\s+(?:is\s+)?not\s+(?:available|offered|provided|possible)\b/i,
  /\b(?:do|does|will|can)\s*not\s+(?:provide\s+|offer\s+)?(?:visa\s+)?sponsorship\b/i,
  /\b(?:do|does|will|can)\s*not\s+(?:be\s+able\s+to\s+)?sponsor(?:\s+visas?|\s+work\s+permits?)?\b/i,
  /\bdon'?t\s+(?:offer|provide|sponsor)\s+(?:visa\s+)?(?:sponsorship|visas?)\b/i,
  /\bwon'?t\s+(?:be\s+able\s+to\s+)?(?:(?:offer|provide)\s+)?(?:(?:visa\s+)?sponsorship|sponsor(?:\s+visas?|\s+work\s+permits?)?)\b/i,
  /\bunable\s+to\s+(?:(?:provide|offer)\s+(?:visa\s+)?sponsorship|sponsor)\b/i,
  /\bnot\s+eligible\s+for\s+(?:visa\s+)?sponsorship\b/i,
  /\bnot\s+able\s+to\s+sponsor(?:\s+visas?|\s+work\s+permits?)?\b/i,
  /\bcannot\s+(?:provide\s+)?(?:visa\s+)?sponsorship\b/i,
  /\bwill\s+not\s+(?:be\s+able\s+to\s+)?sponsor\b/i,
  /\bwithout\s+(?:the\s+need\s+for\s+)?(?:visa\s+)?sponsorship\b/i,
  /\bmust\s+be\s+(?:legally\s+)?authorized\s+to\s+work\b[^.\n]{0,80}\bwithout\s+(?:future\s+)?(?:visa\s+)?sponsorship\b/i,
  /\bnot\s+offering\s+(?:visa\s+)?sponsorship\b/i,
  /\bno\s+work\s+permit\s+sponsorship\b/i,
  /لا\s+(?:يوجد|يتوفر|نوفر|نقدم)\s+نقل\s+كفالة/,
  /لا\s+ننقل\s+الكفالة/,
  /بدون\s+نقل\s+كفالة/
];

const NO_IQAMA_TRANSFER_AR_RE = /لا\s+(?:يوجد|يتوفر|نوفر|نقدم)\s+نقل\s+كفالة|لا\s+ننقل\s+الكفالة|بدون\s+نقل\s+كفالة/g;

const CITIZENSHIP_OR_CLEARANCE_PATTERNS = [
  /\b(?:us|u\.s\.|united\s+states|uk|u\.k\.|british|eu|canadian|australian)\s+citizens?\s+only\b/i,
  /\bmust\s+be\s+(?:a\s+|an\s+)?(?:us|u\.s\.|united\s+states)\s+citizens?\b/i,
  /\b(?:us|u\.s\.|united\s+states)\s+citizenship\s+(?:is\s+)?required\b/i,
  /\bsaudi\s+nationals?\s+only\b/i,
  /(?<!non[-\s])\bcitizens?\s+only\b/i,
  /\bsecurity\s+clearance\s+(?:is\s+)?required\b/i,
  /\bactive\s+(?:secret|top\s+secret|ts\/sci|sc|dv)\s+clearance\b/i,
  /\bts\/sci\s+(?:clearance\s+)?required\b/i,
  /\bu\.?s\.?\s+persons?\s+(?:only|required)\b/i,
  /\bexport[-\s]controlled\b[^.\n]{0,60}\bu\.?s\.?\s+person\b/i,
  /للسعوديين\s+فقط/,
  /سعودي\s+الجنسية/,
  /للمواطنين\s+فقط/,
  /مواطن\s+سعودي\s+فقط/
];

const NEGATED_CITIZEN_OR_CLEARANCE_RE = /\b(?:no\s+(?:security\s+)?clearance\s+(?:is\s+)?required|not\s+(?:limited|restricted)\s+to\s+citizens?(?:\s+only)?|non[-\s]?citizens?\s+(?:are\s+)?(?:welcome|eligible|encouraged))\b/gi;

const TRANSFERABLE_IQAMA_PATTERNS = [
  /نقل\s+كفالة/,
  /[إا]قامة\s+قابلة\s+للتحويل/,
  /\btransferable\s+iqama\b/i,
  /\bvisa\s+transfer\b/i,
  /(?<!no\s)(?<!not\s)(?<!without\s)\b(?<!no\s+visa\s+)sponsorship\s+(?:is\s+)?available\b/i,
  /(?<!not\s)(?<!never\s)\bwill\s+sponsor\b/i
];

function normalizeCompanyTitleFingerprint(vacancy = {}) {
  const company = String(vacancy.company || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const title = String(vacancy.title || '').trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (!company || !title) return '';
  return `${company}::${title}`;
}

/**
 * Scans ledger discovery events for repeated sightings of the same canonical URL
 * or company+title fingerprint. Strictly informational (0 score deduction, never closes).
 *
 * @param {Object} vacancy
 * @param {Array<Object>} historyEvents
 * @returns {Object}
 */
function detectRepostSignals(vacancy = {}, historyEvents = []) {
  const events = Array.isArray(historyEvents) ? historyEvents : [];
  const targetUrl = vacancy.canonicalUrl || normalizeJobUrl(vacancy.url || '');
  const targetFp = normalizeCompanyTitleFingerprint(vacancy);
  const targetId = vacancy.id || null;

  const seenTimestamps = [];
  const seenEventKeys = new Set();

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = String(ev.event || ev.type || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    if (type !== 'JOB_DISCOVERED') continue;
    const p = ev.payload || {};
    const evUrl = p.canonicalUrl || normalizeJobUrl(p.url || '');
    const evFp = normalizeCompanyTitleFingerprint(p);

    const urlMatch = Boolean(targetUrl && evUrl && targetUrl === evUrl);
    const fpMatch = Boolean(targetFp && evFp && targetFp === evFp);
    const differentListingId = Boolean(targetId && p.id && p.id !== targetId);

    if (!urlMatch && !fpMatch) continue;
    // Prefer the posting's own postedAt date so re-discovering the same live posting on another day
    // does NOT falsely inflate repostCount.
    const ts = p.postedAt || ev.timestamp || p.discoveredAt || null;
    if (!ts) continue;
    const key = `${ts}|${p.id || ''}|${evUrl}`;
    if (seenEventKeys.has(key)) continue;
    seenEventKeys.add(key);
    seenTimestamps.push({ ts: String(ts), urlMatch, fpMatch, differentListingId });
  }

  seenTimestamps.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));

  // Count distinct posting dates (calendar day) as sightings
  const uniqueDates = [];
  const dateSet = new Set();
  for (const item of seenTimestamps) {
    const parsed = Date.parse(item.ts);
    const dayKey = Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : item.ts.slice(0, 10);
    if (!dateSet.has(dayKey)) {
      dateSet.add(dayKey);
      uniqueDates.push(dayKey);
    }
  }

  const repostCount = uniqueDates.length > 1 ? uniqueDates.length - 1 : 0;
  const firstSeenAt = seenTimestamps.length > 0 ? seenTimestamps[0].ts : null;
  const repostDates = uniqueDates.slice(1);
  const possibleGhostSignal = repostCount >= 2;

  let observation = 'First sighting in local ledger; no repost pattern observed.';
  if (repostCount === 1) {
    observation = `Seen across ${uniqueDates.length} distinct dates (1 repost). Informational only — open roles are never penalized by age or repost count.`;
  } else if (repostCount >= 2) {
    observation = `Seen across ${uniqueDates.length} distinct dates (${repostCount} reposts). Verify requisition activity directly before deep tailoring; informational only — never auto-closed.`;
  }

  return {
    repostCount,
    sightingDates: uniqueDates,
    firstSeenAt,
    repostDates,
    possibleGhostSignal,
    scorePenalty: 0,
    observation
  };
}

function candidateNeedsSponsorship(candidateWorkAuth) {
  if (!candidateWorkAuth) return null;
  if (typeof candidateWorkAuth === 'boolean') return candidateWorkAuth;
  if (typeof candidateWorkAuth === 'object') {
    if (typeof candidateWorkAuth.requiresSponsorship === 'boolean') return candidateWorkAuth.requiresSponsorship;
    if (typeof candidateWorkAuth.needsSponsorship === 'boolean') return candidateWorkAuth.needsSponsorship;
    const status = String(candidateWorkAuth.status || candidateWorkAuth.visaStatus || '').toLowerCase();
    // Must check non-citizen / non-national / transferable iqama BEFORE matching citizen/national!
    if (/non[-\s]?citizen|non[-\s]?national|transferable\s+iqama|need|require|visa|iqama|expat/.test(status)) return true;
    if (/citizen|permanent\s+resident|green\s+card|no\s+sponsorship/.test(status)) return false;
  }
  const str = String(candidateWorkAuth).toLowerCase();
  if (/non[-\s]?citizen|non[-\s]?national|iqama|visa|sponsor|expat/.test(str)) return true;
  if (/(?<!non[-\s])(?:citizen|national)\b|pr\b|permanent\s+resident|authorized\s+without/.test(str)) return false;
  return null;
}

function candidateCitizenshipCode(candidateWorkAuth) {
  if (!candidateWorkAuth) return null;
  let text;
  if (typeof candidateWorkAuth === 'object') {
    const explicit = String(candidateWorkAuth.citizenship || candidateWorkAuth.nationality || '').trim();
    text = explicit || `${candidateWorkAuth.country || ''} ${candidateWorkAuth.status || ''}`;
  } else {
    text = String(candidateWorkAuth);
  }
  if (/non[-\s]?saudi|expat|iqama/i.test(text) && !/saudi\s+national|سعودي/i.test(text)) return null;
  if (/(?:^|[^a-z0-9])(?:us|u\.s\.|usa|united\s+states|american)(?:$|[^a-z0-9])/i.test(text) && !/non[-\s]?(?:us|citizen)/i.test(text)) return 'US';
  if (/(?:^|[^a-z0-9])(?:uk|u\.k\.|british|united\s+kingdom)(?:$|[^a-z0-9])/i.test(text) && !/non[-\s]?(?:uk|citizen)/i.test(text)) return 'UK';
  if (/\b(?:canadian|canada)\b/i.test(text) && !/non[-\s]?(?:canadian|citizen)/i.test(text)) return 'CA';
  if (/\b(?:australian|australia)\b/i.test(text) && !/non[-\s]?(?:australian|citizen)/i.test(text)) return 'AU';
  if (/\b(?:eu|european\s+union)\b/i.test(text) && !/non[-\s]?(?:eu|citizen)/i.test(text)) return 'EU';
  if (/saudi\s+national|سعودي/i.test(text)) return 'SA';
  return null;
}

function candidateIsSaudiNational(candidateWorkAuth) {
  if (!candidateWorkAuth) return null;
  if (typeof candidateWorkAuth === 'object') {
    if (typeof candidateWorkAuth.isSaudiNational === 'boolean') return candidateWorkAuth.isSaudiNational;
    const text = `${candidateWorkAuth.nationality || ''} ${candidateWorkAuth.status || ''}`;
    if (/non[-\s]?saudi|iqama|expat/i.test(text)) return false;
    if (/saudi\s+national|سعودي/i.test(text)) return true;
  }
  const s = String(candidateWorkAuth);
  if (/non[-\s]?saudi|iqama|expat/i.test(s)) return false;
  if (/saudi\s+national|سعودي/i.test(s)) return true;
  return null;
}

/**
 * Extracts EN + AR work-authorization & sponsorship requirements from the full JD text.
 * Returns `status: 'unknown'` whenever JD text is missing or empty.
 *
 * @param {string} jdText
 * @param {Object|string|boolean} [candidateWorkAuth=null]
 * @returns {Object}
 */
function extractWorkAuthSignals(jdText, candidateWorkAuth = null) {
  const fullText = sanitizeUntrustedText(String(jdText || '')).replace(/[\u2018\u2019]/g, "'");
  if (!fullText) {
    return {
      status: 'unknown',
      required: false,
      blocker: false,
      matchedPhrases: [],
      recommendation: 'Full job description text is missing; fetch and verify work-authorization requirements before applying.'
    };
  }

  const matchedPhrases = [];
  let hasNoSponsorship = false;
  let hasNoIqamaTransfer = false;
  let hasCitizenshipOrClearance = false;
  let hasSaudiOnly = false;
  let hasTransferable = false;
  const requiredCitizenshipCountries = new Set();

  for (const re of NO_SPONSORSHIP_PATTERNS) {
    const m = fullText.match(re);
    if (m) {
      hasNoSponsorship = true;
      if (/كفالة/.test(m[0])) hasNoIqamaTransfer = true;
      matchedPhrases.push(m[0].trim());
    }
  }
  const scrubbedForCitizenship = fullText.replace(NEGATED_CITIZEN_OR_CLEARANCE_RE, ' ');
  for (const re of CITIZENSHIP_OR_CLEARANCE_PATTERNS) {
    const m = scrubbedForCitizenship.match(re);
    if (m) {
      const phrase = m[0].trim();
      hasCitizenshipOrClearance = true;
      if (/سعود|saudi/i.test(phrase)) hasSaudiOnly = true;
      if (/\b(?:us|u\.s\.|united\s+states)\s+(?:citizens?\s+only|citizenship\s+(?:is\s+)?required)\b|\bmust\s+be\s+(?:a\s+|an\s+)?(?:us|u\.s\.|united\s+states)\s+citizens?\b/i.test(phrase)) requiredCitizenshipCountries.add('US');
      else if (/\b(?:uk|u\.k\.|british)\s+citizens?\s+only\b/i.test(phrase)) requiredCitizenshipCountries.add('UK');
      else if (/\bcanadian\s+citizens?\s+only\b/i.test(phrase)) requiredCitizenshipCountries.add('CA');
      else if (/\baustralian\s+citizens?\s+only\b/i.test(phrase)) requiredCitizenshipCountries.add('AU');
      else if (/\beu\s+citizens?\s+only\b/i.test(phrase)) requiredCitizenshipCountries.add('EU');
      matchedPhrases.push(phrase);
    }
  }
  // Scrub negated Iqama transfer phrases ("لا يوجد نقل كفالة") before positive transferable match
  const scrubbedForTransferable = fullText.replace(NO_IQAMA_TRANSFER_AR_RE, ' ');
  for (const re of TRANSFERABLE_IQAMA_PATTERNS) {
    const m = scrubbedForTransferable.match(re);
    if (m) {
      const phrase = m[0].trim();
      if (hasNoSponsorship && /sponsorship\s+(?:is\s+)?available/i.test(phrase)) continue;
      hasTransferable = true;
      matchedPhrases.push(phrase);
    }
  }

  const deduped = [...new Set(matchedPhrases)];
  if (deduped.length === 0) {
    return {
      status: 'ok',
      required: false,
      blocker: false,
      matchedPhrases: [],
      recommendation: 'No sponsorship, citizenship, or clearance restriction detected in JD text.'
    };
  }

  const needsSponsor = candidateNeedsSponsorship(candidateWorkAuth);
  const isSaudi = candidateIsSaudiNational(candidateWorkAuth);

  if (hasSaudiOnly) {
    if (isSaudi === true) {
      return {
        status: 'ok',
        required: true,
        blocker: false,
        matchedPhrases: deduped,
        recommendation: 'Saudi nationality requirement matches candidate profile.'
      };
    }
    return {
      status: 'blocker',
      required: true,
      blocker: true,
      matchedPhrases: deduped,
      recommendation: 'Posting appears restricted to Saudi nationals; confirm eligibility before applying.'
    };
  }

  if (hasCitizenshipOrClearance) {
    const candCountry = candidateCitizenshipCode(candidateWorkAuth);
    const hasNonCitizenshipRestriction = matchedPhrases.some(p => /clearance|u\.?s\.?\s+persons?|export/i.test(p));
    if (candCountry && requiredCitizenshipCountries.size > 0 && requiredCitizenshipCountries.has(candCountry) && !hasNonCitizenshipRestriction) {
      return {
        status: 'ok',
        required: true,
        blocker: false,
        matchedPhrases: deduped,
        recommendation: `Citizenship requirement (${candCountry}) matches candidate profile.`
      };
    }
    return {
      status: 'blocker',
      required: true,
      blocker: true,
      matchedPhrases: deduped,
      recommendation: 'Posting states citizenship or security-clearance restriction; verify eligibility before tailoring.'
    };
  }

  if (hasNoSponsorship) {
    if (needsSponsor === false) {
      return {
        status: 'ok',
        required: true,
        blocker: false,
        matchedPhrases: deduped,
        recommendation: 'No-sponsorship clause present, but candidate does not require sponsorship.'
      };
    }
    if (needsSponsor === true || hasNoIqamaTransfer) {
      return {
        status: 'blocker',
        required: true,
        blocker: true,
        matchedPhrases: deduped,
        recommendation: 'Posting states no visa sponsorship / no Iqama transfer is offered, which blocks sponsorship-dependent applicants.'
      };
    }
    return {
      status: 'conditional',
      required: true,
      blocker: false,
      matchedPhrases: deduped,
      recommendation: 'Posting states no visa sponsorship; confirm your local work authorization before applying.'
    };
  }

  if (hasTransferable) {
    return {
      status: 'conditional',
      required: true,
      blocker: false,
      matchedPhrases: deduped,
      recommendation: 'Posting mentions transferable Iqama or visa transfer/sponsorship; confirm transfer timeline and eligibility.'
    };
  }

  return {
    status: 'conditional',
    required: true,
    blocker: false,
    matchedPhrases: deduped,
    recommendation: 'Review matched work-authorization clauses before applying.'
  };
}

function extractVisibleMainTextLinear(html, skipTags = new Set(['aside', 'footer', 'script', 'style'])) {
  const src = String(html || '');
  const len = src.length;
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const isWs = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
  const isAlpha = ch => ch && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));
  const isName = ch => ch && (isAlpha(ch) || (ch >= '0' && ch <= '9') || ch === '-' || ch === ':' || ch === '_');

  const out = [];
  const skipStack = []; // [{ tag, depth }]
  let cursor = 0;

  while (cursor < len) {
    const lt = src.indexOf('<', cursor);
    if (lt === -1) {
      if (skipStack.length === 0) out.push(src.slice(cursor));
      break;
    }
    if (skipStack.length === 0 && lt > cursor) out.push(src.slice(cursor, lt));

    // HTML comments
    if (src.startsWith('<!--', lt)) {
      const endC = src.indexOf('-->', lt + 4);
      if (endC === -1) break;
      cursor = endC + 3;
      continue;
    }

    let i = lt + 1;
    let isClose = false;
    if (src[i] === '/') { isClose = true; i++; }
    if (!isAlpha(src[i])) {
      if (skipStack.length === 0) out.push('<');
      cursor = lt + 1;
      continue;
    }
    const nameStart = i;
    while (i < len && isName(src[i])) i++;
    const tagName = src.slice(nameStart, i).toLowerCase();

    // Quote-aware scan to closing '>'
    let selfClosing = false;
    let closed = false;
    let unclosedAtEof = false;
    while (i < len) {
      const ch = src[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < len && src[i] !== quote) i++;
        if (i >= len) { unclosedAtEof = true; break; }
        i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        closed = true;
        break;
      }
      if (ch === '>') {
        i++;
        closed = true;
        break;
      }
      i++;
    }
    if (unclosedAtEof || !closed) {
      // Unclosed tag/quote reaches EOF: terminate strictly in O(N)
      break;
    }

    if (skipStack.length > 0) {
      const top = skipStack[skipStack.length - 1];
      if (isClose && tagName === top.tag) {
        top.depth--;
        if (top.depth <= 0) skipStack.pop();
      } else if (!isClose && !selfClosing && !VOID.has(tagName) && tagName === top.tag) {
        top.depth++;
      }
    } else if (!isClose && skipTags.has(tagName) && !selfClosing && !VOID.has(tagName)) {
      skipStack.push({ tag: tagName, depth: 1 });
    } else {
      // Replace tag with a single space so attributes are never scanned as closure text
      out.push(' ');
    }
    cursor = i;
  }

  return out.join('');
}

function findClosurePhrase(text) {
  const lower = String(text || '').toLowerCase();
  for (const phrase of CLOSURE_PHRASES_EN) {
    if (lower.includes(phrase)) return phrase;
  }
  for (const phrase of CLOSURE_PHRASES_AR) {
    if (text.includes(phrase)) return phrase;
  }
  return null;
}

/**
 * Verifies live posting status by REUSING `safeFetchPublicUrl()`.
 *
 * Invariants:
 * - HTTP 404 / 410 => 'closed'
 * - Explicit EN/AR closure phrase => 'closed'
 * - JSON-LD `validThrough` strictly in the past => 'closed'
 * - HTTP 403 / 429, timeouts, network errors, login redirects => 'unknown' (NEVER falsely closed!)
 * - Posting age NEVER closes a posting.
 *
 * @param {string} url
 * @param {Object} [options={}]
 * @returns {Promise<Object>}
 */
async function verifyPostingLiveness(url, options = {}) {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const checkedAt = new Date(nowMs).toISOString();

  if (!url || typeof url !== 'string') {
    return {
      status: 'unknown',
      live: null,
      httpStatus: null,
      reason: 'missing_url',
      evidence: null,
      checkedAt
    };
  }

  let res;
  try {
    res = await safeFetchPublicUrl(url, options);
  } catch (err) {
    return {
      status: 'unknown',
      live: null,
      httpStatus: null,
      reason: 'fetch_error',
      evidence: err && err.message ? err.message : 'Network error or timeout',
      checkedAt
    };
  }

  const code = Number(res.statusCode || 0);
  const finalUrl = res.finalUrl || url;

  // Check login redirect BEFORE HTTP 404/410 so a login wall returning 404 never falsely closes a live posting.
  if (LOGIN_REDIRECT_HINT_RE.test(finalUrl) && !LOGIN_REDIRECT_HINT_RE.test(url)) {
    return {
      status: 'unknown',
      live: null,
      httpStatus: code || null,
      reason: 'login_redirect',
      evidence: `Redirected to authentication page (${finalUrl})`,
      checkedAt
    };
  }

  if (code === 404 || code === 410) {
    return {
      status: 'closed',
      live: false,
      httpStatus: code,
      reason: code === 404 ? 'http_404' : 'http_410',
      evidence: `HTTP ${code} returned by ${finalUrl} at ${checkedAt}`,
      checkedAt
    };
  }

  if (code < 200 || code >= 300) {
    return {
      status: 'unknown',
      live: null,
      httpStatus: code || null,
      reason: code === 403 ? 'http_403_blocked' : (code === 429 ? 'http_429_rate_limited' : 'inconclusive_http_status'),
      evidence: `HTTP ${code || 'unknown'} — cannot verify closure reliably`,
      checkedAt
    };
  }

  const body = String(res.body || '');

  // Check JSON-LD validThrough expiration first.
  // Date-only YYYY-MM-DD is valid through 23:59:59.999Z UTC.
  // With multiple JobPosting objects, only mark closed if matching posting (or ALL postings) expired.
  const parseDeadlineUtc = (val) => {
    const s = String(val || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return Date.parse(`${s}T23:59:59.999Z`);
    }
    return Date.parse(s);
  };
  const jsonLdJobs = extractJsonLdJobPostings(body);
  if (jsonLdJobs.length > 0) {
    const normFinal = normalizeJobUrl(finalUrl);
    const matchingPosting = jsonLdJobs.find(j => j.url && normalizeJobUrl(j.url) === normFinal);
    if (matchingPosting && matchingPosting.deadlineAt) {
      const dm = parseDeadlineUtc(matchingPosting.deadlineAt);
      if (Number.isFinite(dm) && dm < nowMs) {
        return {
          status: 'closed',
          live: false,
          httpStatus: code,
          reason: 'passed_deadline',
          evidence: `JSON-LD validThrough (${matchingPosting.deadlineAt}) passed before ${checkedAt}`,
          checkedAt
        };
      }
    } else if (!matchingPosting) {
      // Only treat all-expired fallback as closed when no posting specifies a different target URL
      const hasOtherPostingUrl = jsonLdJobs.some(j => j.url && normalizeJobUrl(j.url) !== normFinal);
      const withDeadline = jsonLdJobs.filter(j => Boolean(j.deadlineAt));
      if (!hasOtherPostingUrl && withDeadline.length === jsonLdJobs.length) {
        const allExpired = withDeadline.every(j => {
          const dm = parseDeadlineUtc(j.deadlineAt);
          return Number.isFinite(dm) && dm < nowMs;
        });
        if (allExpired) {
          return {
            status: 'closed',
            live: false,
            httpStatus: code,
            reason: 'passed_deadline',
            evidence: `All JSON-LD JobPosting validThrough dates passed before ${checkedAt}`,
            checkedAt
          };
        }
      }
    }
  }

  // Strictly O(N) quote-aware strip of sidebars/footers/scripts/styles and all HTML tags/attributes
  // so attributes like data-expired-message="..." and unclosed <aside> floods never cause false closures or ReDoS.
  const visibleText = extractVisibleMainTextLinear(body)
    .replace(/(?:similar\s+jobs|related\s+jobs|you\s+may\s+also\s+like|وظائف\s+مشابهة)[\s\S]*$/i, ' ');
  const sanitizedBody = sanitizeUntrustedText(visibleText);
  const closurePhrase = findClosurePhrase(sanitizedBody);
  if (closurePhrase) {
    return {
      status: 'closed',
      live: false,
      httpStatus: code,
      reason: 'explicit_closure_notice',
      evidence: `Explicit closure notice detected: "${closurePhrase}"`,
      checkedAt
    };
  }

  return {
    status: 'open',
    live: true,
    httpStatus: code,
    reason: null,
    evidence: `HTTP ${code} live response with no closure notice or expired validThrough`,
    checkedAt
  };
}

module.exports = {
  detectRepostSignals,
  extractWorkAuthSignals,
  verifyPostingLiveness,
  CLOSURE_PHRASES_EN,
  CLOSURE_PHRASES_AR
};
