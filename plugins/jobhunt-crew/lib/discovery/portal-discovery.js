'use strict';

/**
 * JobHunt Crew — Safe Company Portal Discovery, Robots Compliance & Public Feed Extractors
 *
 * Clean-room implementation providing:
 * 1. SSRF protection (`isSafePublicIp`, `validatePublicUrl`, pinned-IP DNS lookup, manual redirect re-validation <= 5 hops).
 * 2. Linear O(N) `robots.txt` matcher (longest-match Allow/Disallow, `*` and `$` anchors, zero catastrophic regex backtracking).
 * 3. 17 ATS URL/HTML detectors (11 core + iCIMS, Taleo, SuccessFactors, Jobvite, ADP, Paylocity).
 * 4. Feed extractors for JSON-LD `JobPosting`, RSS, Atom, and XML `<urlset>` sitemaps.
 * 5. Public remote job API adapters (`arbeitnow`, `remotive`, `remoteok`).
 * 6. Cross-currency salary converter backed by `data/fx-rates.json`.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 *
 * @module lib/discovery/portal-discovery
 */

const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { writeFileAtomicWithRetry, withSyncFileLock } = require('../utils/workspace-settings');
const { sanitizeUntrustedText, detectPromptInjection } = require('../guardrails/untrusted-content');

const MAX_REDIRECT_HOPS = 5;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_USER_AGENT = 'JobHuntCrew/0.10.0 (+https://github.com/LiLara-AI/jobhunt-crew)';

let GLOBAL_BOARDS_CACHE = null;
let FX_RATES_CACHE = null;

function loadGlobalBoards() {
  if (!GLOBAL_BOARDS_CACHE) {
    const file = path.join(__dirname, 'data', 'global-boards.json');
    GLOBAL_BOARDS_CACHE = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return GLOBAL_BOARDS_CACHE;
}

function loadFxRates() {
  if (!FX_RATES_CACHE) {
    const file = path.join(__dirname, 'data', 'fx-rates.json');
    FX_RATES_CACHE = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return FX_RATES_CACHE;
}

/**
 * Converts a salary figure between currencies using `data/fx-rates.json`.
 * Returns `null` for invalid amounts or unknown currency codes.
 */
function convertSalary(amount, fromCurrency, toCurrency, ratesTable = null) {
  if (amount === null || amount === undefined || typeof amount === 'boolean' || Array.isArray(amount)) return null;
  if (typeof amount === 'string' && amount.trim() === '') return null;
  const num = Number(amount);
  if (!Number.isFinite(num) || num < 0) return null;
  const fx = ratesTable || loadFxRates();
  const rates = fx && fx.rates ? fx.rates : {};
  const from = String(fromCurrency || '').trim().toUpperCase();
  const to = String(toCurrency || '').trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(rates, from) || !Object.prototype.hasOwnProperty.call(rates, to)) {
    return null;
  }
  if (from === to) {
    const same = Number(num.toFixed(2));
    return Number.isFinite(same) ? same : null;
  }
  const usdValue = num / rates[from];
  if (!Number.isFinite(usdValue)) return null;
  const scaled = usdValue * rates[to];
  if (!Number.isFinite(scaled)) return null;
  const rounded = Number(scaled.toFixed(2));
  return Number.isFinite(rounded) ? rounded : null;
}

// ============================================================================
// 1. SSRF PROTECTION (IP Classification, URL Validation, Pinned Redirect Fetch)
// ============================================================================

function parseIpv4Octets(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

const BLOCKED_V4_RANGES = [
  [0, 0, 255, 255],
  [10, 0, 255, 255],
  [100, 64, 127, 255],
  [127, 0, 255, 255],
  [169, 254, 254, 255],
  [172, 16, 31, 255],
  [192, 0, 0, 0],
  [192, 0, 0, 2],
  [192, 88, 88, 99],
  [192, 168, 168, 255],
  [198, 18, 19, 255],
  [198, 51, 51, 100],
  [203, 0, 0, 113]
];

function isSafePublicIpv4(ip) {
  const quad = parseIpv4Octets(ip);
  if (!quad) return false;
  const [first, second, third] = quad;
  if (first >= 224) return false;
  for (const [f, sMin, sMax, tExact] of BLOCKED_V4_RANGES) {
    if (first === f && second >= sMin && second <= sMax) {
      if (tExact === 255 || third === tExact) return false;
    }
  }
  return true;
}

function expandIpv6ToWords(ip) {
  const lower = String(ip || '').toLowerCase().split('%')[0];
  if (!lower.includes(':')) return null;

  // Handle dotted-quad tail in IPv4-mapped/embedded IPv6 (e.g. ::ffff:127.0.0.1)
  let working = lower;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const full = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (full.length !== 8) return null;

  const words = [];
  for (const h of full) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    words.push(parseInt(h, 16));
  }
  return words;
}

function isSafePublicIp(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '');
  if (!ip) return false;
  const family = net.isIP(ip);
  if (family === 4) return isSafePublicIpv4(ip);
  if (family !== 6) return false;

  const w = expandIpv6ToWords(ip);
  if (!w) return false;

  const isAllZeroPrefix = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
  // :: (unspecified) or ::1 (loopback)
  if (isAllZeroPrefix && w[5] === 0 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return false;

  // ::ffff:0:0/96 IPv4-mapped, ::0:0/96 IPv4-compatible, or ::ffff:0:0:0/96 IPv4-translated (RFC 2765)
  if (isAllZeroPrefix && (w[5] === 0xffff || w[5] === 0)) {
    const embeddedV4 = `${w[6] >> 8}.${w[6] & 0xff}.${w[7] >> 8}.${w[7] & 0xff}`;
    return isSafePublicIpv4(embeddedV4);
  }
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    return false;
  }

  // 100::/64 discard-only prefix (RFC 6666)
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return false;

  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (w[0] === 0x0064 && w[1] === 0xff9b) {
    if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) return false;
    if (w[2] === 0x0001) return false;
  }

  // 2001::/32 (Teredo tunneling)
  if (w[0] === 0x2001 && w[1] === 0x0000) return false;
  // 2002::/16 (6to4 relay / embedded IPv4)
  if (w[0] === 0x2002) return false;
  // 2001:db8::/32 documentation
  if (w[0] === 0x2001 && w[1] === 0x0db8) return false;
  // 3fff::/20 documentation (RFC 9637)
  if (w[0] === 0x3fff && (w[1] & 0xf000) === 0x0000) return false;
  // 2001:2::/48 benchmarking (RFC 5180)
  if (w[0] === 0x2001 && w[1] === 0x0002 && w[2] === 0x0000) return false;
  // 2001:20::/28 ORCHIDv2 (RFC 7343)
  if (w[0] === 0x2001 && (w[1] & 0xfff0) === 0x0020) return false;
  // fc00::/7 unique local addresses (ULA)
  if ((w[0] & 0xfe00) === 0xfc00) return false;
  // fe80::/10 link-local
  if ((w[0] & 0xffc0) === 0xfe80) return false;
  // fec0::/10 deprecated site-local
  if ((w[0] & 0xffc0) === 0xfec0) return false;
  // ff00::/8 multicast
  if ((w[0] & 0xff00) === 0xff00) return false;

  return true;
}

const RESERVED_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'metadata'
]);

function validatePublicUrl(inputUrl) {
  let u;
  try {
    u = new URL(String(inputUrl || ''));
  } catch (_) {
    throw new Error(`SSRF_BLOCKED: Malformed target URL "${inputUrl}"`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`SSRF_BLOCKED: Protocol rejected "${u.protocol}"`);
  }
  if (u.username || u.password) {
    throw new Error('SSRF_BLOCKED: Embedded userinfo credentials disallowed');
  }
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || RESERVED_HOST_SUFFIXES.some(sfx => hostname.endsWith(sfx))) {
    throw new Error(`SSRF_BLOCKED: Disallowed host "${hostname}"`);
  }
  if (net.isIP(hostname) && !isSafePublicIp(hostname)) {
    throw new Error(`SSRF_BLOCKED: Non-routable IP "${hostname}"`);
  }
  return u;
}

async function resolveAndValidateHost(rawHost, customResolver = null) {
  const host = String(rawHost || '').replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (!isSafePublicIp(host)) throw new Error(`SSRF_BLOCKED: Non-routable IP "${host}"`);
    return [{ address: host, family: net.isIP(host) }];
  }
  const lookup = customResolver || ((name) => dns.promises.lookup(name, { all: true, verbatim: true }));
  const answers = await lookup(host);
  const addrs = Array.isArray(answers) ? answers : [answers];
  if (!addrs.length) throw new Error(`SSRF_BLOCKED: Empty DNS result for "${host}"`);
  for (const item of addrs) {
    if (!item || !isSafePublicIp(item.address)) {
      throw new Error(`SSRF_BLOCKED: Private or reserved DNS answer "${item && item.address}" for "${host}"`);
    }
  }
  return addrs;
}

function performPinnedRequest(parsedUrl, pinnedRecord, options = {}) {
  const client = parsedUrl.protocol === 'https:' ? https : http;
  const pinnedAddr = pinnedRecord.address;
  const pinnedFam = pinnedRecord.family || net.isIP(pinnedAddr) || 4;
  const customLookup = (_h, opts, done) => {
    if (opts && opts.all) done(null, [{ address: pinnedAddr, family: pinnedFam }]);
    else done(null, pinnedAddr, pinnedFam);
  };
  const limitBytes = options.maxBytes || 2097152;
  const waitMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (err) reject(err);
      else resolve(value);
    };

    const req = client.request(parsedUrl, {
      method: options.method || 'GET',
      headers: {
        'User-Agent': options.userAgent || DEFAULT_USER_AGENT,
        'Accept': options.accept || 'text/html,application/json,application/xml,text/plain,*/*',
        ...(options.headers || {})
      },
      lookup: customLookup,
      timeout: waitMs
    }, (res) => {
      const parts = [];
      let byteCount = 0;
      res.on('data', (piece) => {
        if (settled) return;
        byteCount += piece.length;
        if (byteCount > limitBytes) {
          const err = new Error(`Payload exceeds ${limitBytes} byte ceiling`);
          req.destroy(err);
          finish(err);
          return;
        }
        parts.push(piece);
      });
      res.on('error', (err) => finish(err));
      res.on('aborted', () => finish(new Error('Upstream response aborted before completion')));
      res.on('close', () => {
        if (!settled) finish(new Error('Upstream response closed before end'));
      });
      res.on('end', () => finish(null, {
        statusCode: res.statusCode || 0,
        headers: res.headers || {},
        body: Buffer.concat(parts).toString('utf8'),
        finalUrl: parsedUrl.toString()
      }));
    });
    deadline = setTimeout(() => {
      const err = new Error(`Absolute request deadline exceeded (${waitMs}ms)`);
      req.destroy(err);
      finish(err);
    }, waitMs);
    if (typeof deadline.unref === 'function') deadline.unref();
    req.on('error', (err) => finish(err));
    req.on('timeout', () => {
      const err = new Error(`Socket timeout (${waitMs}ms)`);
      req.destroy(err);
      finish(err);
    });
    req.end();
  });
}

const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'x-session-token'
]);

function stripSensitiveHeaders(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const cleaned = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase())) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

/**
 * Checks robots.txt for a URL using RFC 9309 semantics:
 * - HTTP 404 means no restrictions (allowed: true).
 * - HTTP 2xx parses Allow/Disallow rules.
 * - Non-2xx/non-404 status or network error fails closed (allowed: false).
 */
async function checkRobotsForUrl(parsedUrl, options = {}, cache = null) {
  const origin = parsedUrl.origin;
  let entry = cache && cache.has(origin) ? cache.get(origin) : null;
  if (!entry) {
    try {
      const robotsRes = await safeFetchPublicUrl(`${origin}/robots.txt`, {
        ...options,
        method: 'GET',
        respectRobots: false,
        accept: 'text/plain'
      });
      const code = Number(robotsRes.statusCode || 0);
      if (code === 404) {
        entry = { checked: true, body: '', failClosed: false };
      } else if (code >= 200 && code < 300) {
        entry = { checked: true, body: robotsRes.body || '', failClosed: false };
      } else {
        entry = { checked: false, body: '', failClosed: true };
      }
    } catch (_) {
      entry = { checked: false, body: '', failClosed: true };
    }
    if (cache) cache.set(origin, entry);
  }
  if (entry.failClosed) {
    return { robotsChecked: false, robotsAllowed: false };
  }
  const allowed = entry.body
    ? isAllowedByRobots(entry.body, parsedUrl.pathname + parsedUrl.search, options.userAgent || 'jobhuntcrew')
    : true;
  return { robotsChecked: true, robotsAllowed: allowed };
}

/**
 * Fetches a public URL with SSRF protection, pinned-IP DNS lookup,
 * and manual redirect handling (`<= 5` hops) re-running validation on every hop.
 */
async function safeFetchPublicUrl(rawUrl, options = {}) {
  const maxHops = options.maxRedirects !== undefined ? options.maxRedirects : MAX_REDIRECT_HOPS;
  const fetcher = options.requestFn || performPinnedRequest;
  const lookupFn = options.lookupFn || null;
  const robotsCache = options.robotsCache || (options.respectRobots === true ? new Map() : null);
  let currentUrl = String(rawUrl || '');
  let activeOptions = options;
  let previousParsed = null;

  for (let hop = 0; hop <= maxHops; hop++) {
    const parsed = validatePublicUrl(currentUrl);
    if (previousParsed) {
      if (previousParsed.protocol === 'https:' && parsed.protocol === 'http:') {
        throw new Error(`SSRF_BLOCKED: HTTPS to HTTP downgrade disallowed (${parsed.toString()})`);
      }
      if (previousParsed.origin !== parsed.origin && activeOptions.headers) {
        activeOptions = { ...activeOptions, headers: stripSensitiveHeaders(activeOptions.headers) };
      }
    }
    if (options.respectRobots === true && options.skipRobotsCheck !== true) {
      const robotsState = await checkRobotsForUrl(parsed, activeOptions, robotsCache);
      if (!robotsState.robotsAllowed) {
        const label = previousParsed ? 'Redirect target' : 'Target URL';
        throw new Error(`ROBOTS_DISALLOWED: ${label} blocked by robots.txt (${parsed.toString()})`);
      }
    }
    const records = await resolveAndValidateHost(parsed.hostname, lookupFn);
    const res = await fetcher(parsed, records[0], activeOptions);
    const code = Number(res.statusCode || 0);

    if (code >= 300 && code < 400 && res.headers && res.headers.location) {
      if (hop === maxHops) {
        throw new Error(`SSRF_BLOCKED: Exceeded maximum redirect limit (${maxHops})`);
      }
      previousParsed = parsed;
      currentUrl = new URL(res.headers.location, parsed).toString();
      continue;
    }
    return {
      statusCode: code,
      headers: res.headers || {},
      body: typeof res.body === 'string' ? res.body : String(res.body || ''),
      finalUrl: parsed.toString(),
      redirects: hop
    };
  }
  throw new Error(`SSRF_BLOCKED: Exceeded maximum redirect limit (${maxHops})`);
}

// ============================================================================
// 2. LINEAR O(N) ROBOTS.TXT PARSER & MATCHER (ZERO REGEX BACKTRACKING)
// ============================================================================

/**
 * Matches a URL path against a robots.txt rule pattern in strict O(P + T) time
 * using segment indexOf matching — zero backtracking, immune to ReDoS.
 * Rules are prefix matches unless explicitly anchored at the end with `$`.
 */
function matchRobotsPatternLinear(pattern, targetPath) {
  let pat = String(pattern || '');
  const target = String(targetPath || '');
  const anchoredEnd = pat.endsWith('$');
  if (anchoredEnd) pat = pat.slice(0, -1);

  if (!pat.includes('*')) {
    return anchoredEnd ? target === pat : target.startsWith(pat);
  }

  const parts = pat.split('*');
  const startsWithWildcard = pat.startsWith('*');
  const endsWithWildcard = pat.endsWith('*');
  let pos = 0;

  const first = parts[0];
  if (!startsWithWildcard && first.length > 0) {
    if (!target.startsWith(first)) return false;
    pos = first.length;
  }

  const lastIndex = parts.length - 1;
  const loopEnd = (anchoredEnd && !endsWithWildcard) ? lastIndex : parts.length;
  for (let i = 1; i < loopEnd; i++) {
    const seg = parts[i];
    if (!seg) continue;
    const hit = target.indexOf(seg, pos);
    if (hit === -1) return false;
    pos = hit + seg.length;
  }

  if (anchoredEnd && !endsWithWildcard) {
    const last = parts[lastIndex];
    if (last.length > 0) {
      return target.length - last.length >= pos && target.endsWith(last);
    }
  }
  return true;
}

function parseRobotsTxt(rawText) {
  const sections = [];
  let agents = [];
  let directives = [];
  let sawRule = false;

  const commit = () => {
    if (agents.length && directives.length) sections.push({ agents, rules: directives });
    agents = [];
    directives = [];
    sawRule = false;
  };

  for (const row of String(rawText || '').split(/\r?\n/)) {
    const hashPos = row.indexOf('#');
    const cleanRow = (hashPos === -1 ? row : row.slice(0, hashPos)).trim();
    const sep = cleanRow.indexOf(':');
    if (sep === -1) continue;
    const key = cleanRow.slice(0, sep).trim().toLowerCase();
    const val = cleanRow.slice(sep + 1).trim();

    if (key === 'user-agent') {
      if (sawRule) commit();
      agents.push(val.toLowerCase());
    } else if (key === 'allow' || key === 'disallow') {
      sawRule = true;
      if (val) directives.push({ type: key, pattern: val, length: Buffer.byteLength(val, 'utf8') });
    }
  }
  commit();
  return sections;
}

function isAllowedByRobots(rawText, requestPath, botToken = 'jobhuntcrew') {
  const sections = parseRobotsTxt(rawText);
  if (!sections.length) return true;
  const token = String(botToken || '').toLowerCase();
  const named = [];
  const fallback = [];
  for (const sec of sections) {
    if (sec.agents.some(name => name !== '*' && token.includes(name))) named.push(...sec.rules);
    else if (sec.agents.includes('*')) fallback.push(...sec.rules);
  }
  const pool = named.length ? named : fallback;
  if (!pool.length) return true;

  const normalizedPath = String(requestPath || '/').startsWith('/') ? String(requestPath) : `/${requestPath}`;
  let winner = null;
  for (const entry of pool) {
    if (!matchRobotsPatternLinear(entry.pattern, normalizedPath)) continue;
    if (!winner || entry.length > winner.length || (entry.length === winner.length && entry.type === 'allow' && winner.type === 'disallow')) {
      winner = entry;
    }
  }
  return winner ? winner.type === 'allow' : true;
}

// ============================================================================
// 3. 17 ATS PLATFORM DETECTORS
// ============================================================================

const ATS_DETECTORS = Object.freeze([
  { id: 'greenhouse', name: 'Greenhouse', apiSupported: true, urlRe: /(?:boards(?:-api)?\.greenhouse\.io|job-boards\.greenhouse\.io)\/([A-Za-z0-9._-]+)/i, htmlRe: /boards\.greenhouse\.io|gh_jid=|greenhouse-job-board/i },
  { id: 'lever', name: 'Lever', apiSupported: true, urlRe: /jobs\.lever\.co\/([A-Za-z0-9._-]+)/i, htmlRe: /jobs\.lever\.co\/|lever-jobs-embed/i },
  { id: 'ashby', name: 'Ashby', apiSupported: true, urlRe: /jobs\.ashbyhq\.com\/([A-Za-z0-9._-]+)/i, htmlRe: /jobs\.ashbyhq\.com\/|ashby_jid=/i },
  { id: 'workday', name: 'Workday', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com/i, htmlRe: /myworkdayjobs\.com/i },
  { id: 'smartrecruiters', name: 'SmartRecruiters', apiSupported: true, urlRe: /jobs\.smartrecruiters\.com\/([A-Za-z0-9._-]+)/i, htmlRe: /jobs\.smartrecruiters\.com\/|smartrecruiters/i },
  { id: 'oracle', name: 'Oracle Cloud HCM', apiSupported: true, urlRe: /([A-Za-z0-9.-]+\.oraclecloud\.com)\/hcmUI\/CandidateExperience/i, htmlRe: /oraclecloud\.com\/hcmUI\/CandidateExperience/i },
  { id: 'workable', name: 'Workable', apiSupported: true, urlRe: /apply\.workable\.com\/([A-Za-z0-9._-]+)/i, htmlRe: /apply\.workable\.com\//i },
  { id: 'recruitee', name: 'Recruitee', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.recruitee\.com/i, htmlRe: /\.recruitee\.com/i },
  { id: 'teamtailor', name: 'Teamtailor', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.teamtailor\.com/i, htmlRe: /\.teamtailor\.com/i },
  { id: 'breezy', name: 'Breezy HR', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.breezy\.hr/i, htmlRe: /\.breezy\.hr/i },
  { id: 'bamboohr', name: 'BambooHR', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.bamboohr\.com\/careers/i, htmlRe: /\.bamboohr\.com\/(?:careers|jobs)/i },
  { id: 'pinpoint', name: 'Pinpoint', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.pinpointhq\.com/i, htmlRe: /\.pinpointhq\.com/i },
  { id: 'personio', name: 'Personio', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.jobs\.personio\.(?:de|com)/i, htmlRe: /\.jobs\.personio\.(?:de|com)/i },
  { id: 'rippling', name: 'Rippling', apiSupported: true, urlRe: /ats\.rippling\.com\/([A-Za-z0-9._-]+)/i, htmlRe: /ats\.rippling\.com\//i },
  { id: 'dover', name: 'Dover', apiSupported: true, urlRe: /app\.dover\.com\/apply\/([A-Za-z0-9._-]+)/i, htmlRe: /app\.dover\.com\/apply\//i },
  { id: 'jazzhr', name: 'JazzHR', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.applytojob\.com/i, htmlRe: /\.applytojob\.com/i },
  { id: 'themuse', name: 'The Muse', apiSupported: true, urlRe: /themuse\.com\/jobs\/([A-Za-z0-9._-]+)/i, htmlRe: /themuse\.com\/jobs\//i },
  { id: 'icims', name: 'iCIMS', apiSupported: true, urlRe: /careers-([A-Za-z0-9-]+)\.icims\.com|([A-Za-z0-9-]+)\.icims\.com/i, htmlRe: /\.icims\.com/i },
  { id: 'taleo', name: 'Oracle Taleo', apiSupported: true, urlRe: /([A-Za-z0-9-]+)\.taleo\.net/i, htmlRe: /\.taleo\.net\/careersection/i },
  { id: 'successfactors', name: 'SAP SuccessFactors', apiSupported: true, urlRe: /([A-Za-z0-9.-]+(?:successfactors|sapsf)\.(?:com|eu)|performancemanager\d*\.successfactors)/i, htmlRe: /(?:successfactors|sapsf)\.(?:com|eu)|sap\.ui\.core.{0,80}sfCareer|\/go\/[A-Za-z0-9_-]{1,80}\/\d{5,}/i },
  { id: 'jobvite', name: 'Jobvite', apiSupported: false, urlRe: /jobs\.jobvite\.com\/([A-Za-z0-9._-]+)/i, htmlRe: /jobs\.jobvite\.com\//i },
  { id: 'adp', name: 'ADP Workforce Now', apiSupported: false, urlRe: /workforcenow\.adp\.com\/mascsr\/default\/mdf\/recruitment/i, htmlRe: /workforcenow\.adp\.com\/.{0,120}recruitment/i },
  { id: 'paylocity', name: 'Paylocity', apiSupported: false, urlRe: /recruiting\.paylocity\.com\/Recruiting\/Jobs\/All\/([A-Za-z0-9-]+)/i, htmlRe: /recruiting\.paylocity\.com\//i }
]);

function detectAtsProvider(urlOrHtml, htmlContent = '') {
  const urlStr = String(urlOrHtml || '');
  const htmlStr = String(htmlContent || '');
  for (const det of ATS_DETECTORS) {
    const urlMatch = urlStr.match(det.urlRe);
    if (urlMatch) {
      return {
        provider: det.id,
        name: det.name,
        apiSupported: det.apiSupported,
        slug: urlMatch[1] || urlMatch[2] || null,
        matchedVia: 'url'
      };
    }
  }
  const combined = `${urlStr}\n${htmlStr}`;
  for (const det of ATS_DETECTORS) {
    if (det.htmlRe.test(combined)) {
      const slugMatch = combined.match(det.urlRe);
      return {
        provider: det.id,
        name: det.name,
        apiSupported: det.apiSupported,
        slug: slugMatch ? (slugMatch[1] || slugMatch[2] || null) : null,
        matchedVia: 'html'
      };
    }
  }
  return null;
}

// ============================================================================
// 4. STRUCTURED FEED EXTRACTORS (JSON-LD JobPosting, RSS, Atom, Sitemap)
// ============================================================================

const XML_NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function isTagBoundaryChar(ch) {
  return ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function unescapeFeedText(fragment) {
  const input = String(fragment || '');
  let s = '';
  let pos = 0;
  while (pos < input.length) {
    const start = input.indexOf('<![CDATA[', pos);
    if (start === -1) {
      s += input.slice(pos);
      break;
    }
    s += input.slice(pos, start);
    const end = input.indexOf(']]>', start + 9);
    if (end === -1) {
      s += input.slice(start);
      break;
    }
    s += input.slice(start + 9, end);
    pos = end + 3;
  }
  return s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_m, name) => (name === '#39' ? "'" : XML_NAMED_ENTITIES[name]));
}

// Length-preserving ASCII-only lowercase so non-ASCII expansions (e.g. Turkish İ -> i\u0307)
// never shift UTF-16 indices when slicing back into `raw`.
function asciiLower(str) {
  return String(str || '').replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function forEachTagBlock(xml, tagName, onBlock) {
  const raw = String(xml || '');
  const lc = asciiLower(raw);
  const openToken = `<${asciiLower(tagName)}`;
  const closeToken = `</${asciiLower(tagName)}`;
  let cursor = 0;

  while (cursor < raw.length) {
    const open = lc.indexOf(openToken, cursor);
    if (open === -1) break;
    const afterOpen = open + openToken.length;
    if (afterOpen < lc.length && !isTagBoundaryChar(lc[afterOpen])) {
      cursor = afterOpen;
      continue;
    }
    const gt = lc.indexOf('>', afterOpen);
    if (gt === -1) break;
    if (raw[gt - 1] === '/') {
      cursor = gt + 1;
      continue;
    }
    let searchFrom = gt + 1;
    let close = -1;
    let closeEnd = -1;
    while (searchFrom < raw.length) {
      const candidate = lc.indexOf(closeToken, searchFrom);
      if (candidate === -1) break;
      const afterClose = candidate + closeToken.length;
      if (afterClose < lc.length && !isTagBoundaryChar(lc[afterClose])) {
        searchFrom = afterClose;
        continue;
      }
      const cgt = lc.indexOf('>', afterClose);
      close = candidate;
      closeEnd = cgt === -1 ? raw.length : cgt + 1;
      break;
    }
    if (close === -1) break;
    onBlock(raw.slice(gt + 1, close));
    cursor = closeEnd;
  }
}

function readTagInner(chunk, tag) {
  let found = '';
  let matched = false;
  forEachTagBlock(chunk, tag, (inner) => {
    if (!matched) {
      matched = true;
      found = unescapeFeedText(inner).trim();
    }
  });
  return found;
}

function extractAtomLinkHrefLinear(body) {
  const raw = String(body || '');
  const lc = asciiLower(raw);
  let cursor = 0;
  while (cursor < raw.length) {
    const open = lc.indexOf('<link', cursor);
    if (open === -1) break;
    const afterOpen = open + 5;
    if (afterOpen < lc.length && !isTagBoundaryChar(lc[afterOpen])) {
      cursor = afterOpen;
      continue;
    }
    const gt = lc.indexOf('>', afterOpen);
    if (gt === -1) break;
    const tagLc = lc.slice(afterOpen, gt);
    const hrefPos = tagLc.indexOf('href');
    if (hrefPos !== -1) {
      let i = hrefPos + 4;
      while (i < tagLc.length && (tagLc[i] === ' ' || tagLc[i] === '\t' || tagLc[i] === '\n' || tagLc[i] === '\r')) i++;
      if (tagLc[i] === '=') {
        i++;
        while (i < tagLc.length && (tagLc[i] === ' ' || tagLc[i] === '\t' || tagLc[i] === '\n' || tagLc[i] === '\r')) i++;
        const quote = tagLc[i];
        if (quote === '"' || quote === "'") {
          const valStart = afterOpen + i + 1;
          const valEnd = raw.indexOf(quote, valStart);
          if (valEnd !== -1 && valEnd <= gt) {
            return unescapeFeedText(raw.slice(valStart, valEnd)).trim();
          }
        }
      }
    }
    cursor = gt + 1;
  }
  return '';
}

function stripMarkup(input) {
  let text = sanitizeUntrustedText(String(input || ''));
  let out = '';
  let insideTag = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '<') {
      insideTag = true;
      out += ' ';
    } else if (ch === '>') {
      insideTag = false;
    } else if (!insideTag) {
      out += ch;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** The advert's text with its lines kept: a list of requirements must stay a list. */
function readableText(html) {
  const { stripTagsLinear, decodeHtmlEntities } = require('./ats/public-feeds');
  return stripTagsLinear(decodeHtmlEntities(String(html || '')));
}

function gatherSchemaJobs(entry, acc) {
  if (!entry || typeof entry !== 'object') return;
  if (Array.isArray(entry)) {
    entry.forEach(item => gatherSchemaJobs(item, acc));
    return;
  }
  const kind = Array.isArray(entry['@type']) ? entry['@type'] : [entry['@type']];
  if (kind.some(k => String(k || '').toLowerCase() === 'jobposting')) {
    const rawLocs = Array.isArray(entry.jobLocation) ? entry.jobLocation : (entry.jobLocation ? [entry.jobLocation] : []);
    const locations = rawLocs.map(loc => {
      const addr = loc && loc.address;
      return typeof addr === 'string'
        ? addr.trim()
        : (addr ? [addr.addressLocality, addr.addressRegion, addr.addressCountry].filter(Boolean).join(', ') : '');
    }).filter(Boolean);
    const isRemote = String(entry.jobLocationType || '').toUpperCase() === 'TELECOMMUTE';
    if (isRemote && !locations.some(l => /remote/i.test(l))) locations.push('Remote');
    const formattedLoc = locations[0] || (isRemote ? 'Remote' : '');
    const org = entry.hiringOrganization;
    acc.push({
      title: String(entry.title || '').trim(),
      company: org && typeof org === 'object' ? String(org.name || '').trim() : String(org || '').trim(),
      location: formattedLoc,
      locations,
      remoteStatus: isRemote ? 'remote' : undefined,
      url: String(entry.url || entry.sameAs || '').trim(),
      postedAt: entry.datePosted || null,
      deadlineAt: entry.validThrough || null,
      description: readableText(entry.description),
      source: 'json-ld'
    });
  }
  if (Array.isArray(entry['@graph'])) gatherSchemaJobs(entry['@graph'], acc);
}

function extractJsonLdJobPostings(markup) {
  const results = [];
  const raw = String(markup || '');
  const lc = asciiLower(raw);
  let cursor = 0;
  while (cursor < raw.length) {
    const open = lc.indexOf('<script', cursor);
    if (open === -1) break;
    const gt = lc.indexOf('>', open + 7);
    if (gt === -1) break;
    const close = lc.indexOf('</script', gt + 1);
    if (close === -1) break;
    if (lc.slice(open, gt).includes('ld+json')) {
      try { gatherSchemaJobs(JSON.parse(raw.slice(gt + 1, close).trim()), results); } catch (_) {}
    }
    cursor = close + 8;
  }
  return results;
}

function extractRssJobs(xml, feedTag = 'rss') {
  const rows = [];
  forEachTagBlock(xml, 'item', (body) => {
    const title = readTagInner(body, 'title');
    const url = readTagInner(body, 'link') || readTagInner(body, 'guid');
    if (!title && !url) return;
    rows.push({
      title,
      url,
      description: stripMarkup(readTagInner(body, 'description')),
      postedAt: readTagInner(body, 'pubDate') || null,
      source: feedTag
    });
  });
  return rows;
}

function extractAtomJobs(xml, feedTag = 'atom') {
  const rows = [];
  forEachTagBlock(xml, 'entry', (body) => {
    const title = readTagInner(body, 'title');
    const url = extractAtomLinkHrefLinear(body) || readTagInner(body, 'id');
    if (!title && !url) return;
    rows.push({
      title,
      url,
      description: stripMarkup(readTagInner(body, 'summary') || readTagInner(body, 'content')),
      postedAt: readTagInner(body, 'published') || readTagInner(body, 'updated') || null,
      source: feedTag
    });
  });
  return rows;
}

const JOB_PATH_RE = /\/(?:jobs?|careers?|positions?|vacancies?|openings?|roles?|posting|apply)\b/i;

function extractSitemapUrls(xml, opts = {}) {
  const onlyJobs = opts.filterJobs !== false;
  const rows = [];
  forEachTagBlock(xml, 'url', (body) => {
    const loc = readTagInner(body, 'loc');
    if (!loc) return;
    if (!onlyJobs || JOB_PATH_RE.test(loc)) {
      rows.push({ url: loc, lastmod: readTagInner(body, 'lastmod') || null, source: 'sitemap' });
    }
  });
  return rows;
}

// ============================================================================
// 5. PUBLIC REMOTE JOB API ADAPTERS (Arbeitnow, Remotive, RemoteOK)
// ============================================================================

function mapArbeitnowRow(item, idx) {
  return {
    id: `arbeitnow-${item.slug || idx}`,
    requisitionId: String(item.slug || idx),
    title: String(item.title || '').trim(),
    company: String(item.company_name || '').trim(),
    location: String(item.location || (item.remote ? 'Remote' : '')).trim(),
    url: String(item.url || '').trim(),
    remoteStatus: item.remote ? 'remote' : (item.location ? 'onsite' : 'unknown'),
    department: Array.isArray(item.tags) && item.tags.length ? item.tags[0] : null,
    compensation: null,
    postedAt: typeof item.created_at === 'number' ? new Date(item.created_at * 1000).toISOString() : (item.created_at || null),
    description: stripMarkup(item.description),
    rawPayload: item,
    source: 'arbeitnow'
  };
}

function parseArbeitnowJobs(payload) {
  const rows = Array.isArray(payload && payload.data) ? payload.data : (Array.isArray(payload) ? payload : []);
  return rows.map(mapArbeitnowRow);
}

function mapRemotiveRow(item, idx) {
  return {
    id: `remotive-${item.id || idx}`,
    requisitionId: String(item.id || idx),
    title: String(item.title || '').trim(),
    company: String(item.company_name || '').trim(),
    location: String(item.candidate_required_location || 'Remote').trim(),
    url: String(item.url || '').trim(),
    remoteStatus: 'remote',
    department: item.category || null,
    compensation: item.salary || null,
    postedAt: item.publication_date || null,
    description: stripMarkup(item.description),
    rawPayload: item,
    source: 'remotive'
  };
}

function parseRemotiveJobs(payload) {
  const rows = Array.isArray(payload && payload.jobs) ? payload.jobs : (Array.isArray(payload) ? payload : []);
  return rows.map(mapRemotiveRow);
}

function parseRemoteOkJobs(payload) {
  const list = Array.isArray(payload) ? payload : [];
  return list.filter(x => x && x.id && (x.position || x.title)).map(item => ({
    id: `remoteok-${item.id}`,
    requisitionId: String(item.id),
    title: String(item.position || item.title || '').trim(),
    company: String(item.company || '').trim(),
    location: String(item.location || 'Remote').trim(),
    url: String(item.url || item.apply_url || '').trim(),
    remoteStatus: 'remote',
    department: Array.isArray(item.tags) && item.tags.length ? item.tags[0] : null,
    compensation: (item.salary_min || item.salary_max) ? { min: item.salary_min || null, max: item.salary_max || null, currency: 'USD' } : null,
    postedAt: item.date || null,
    description: stripMarkup(item.description),
    rawPayload: item,
    source: 'remoteok'
  }));
}

async function fetchPublicRemoteApi(apiId, options = {}) {
  const id = String(apiId || '').toLowerCase();
  const endpoints = {
    arbeitnow: 'https://www.arbeitnow.com/api/job-board-api',
    remotive: options.query
      ? `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(options.query)}`
      : 'https://remotive.com/api/remote-jobs',
    remoteok: 'https://remoteok.com/api'
  };
  if (!endpoints[id]) {
    throw new Error(`Unsupported public remote API: "${apiId}". Supported: arbeitnow, remotive, remoteok`);
  }
  const res = await safeFetchPublicUrl(options.endpoint || endpoints[id], {
    ...options,
    accept: 'application/json'
  });
  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch (err) {
    throw new Error(`Invalid JSON returned by public API "${id}": ${err.message}`);
  }
  if (id === 'arbeitnow') return parseArbeitnowJobs(parsed);
  if (id === 'remotive') return parseRemotiveJobs(parsed);
  return parseRemoteOkJobs(parsed);
}

/**
 * Inspects a company careers page safely:
 * - validates public URL + DNS + redirect chain
 * - checks `robots.txt` before fetching target path
 * - detects ATS provider and extracts any embedded JSON-LD / RSS / Atom / Sitemap entries
 */
async function discoverCompanyPortal(careersUrl, options = {}) {
  const parsed = validatePublicUrl(careersUrl);
  const respectRobots = options.respectRobots !== false;
  const robotsCache = respectRobots ? new Map() : null;
  let robotsAllowed = true;
  let robotsChecked = false;

  if (respectRobots) {
    const initialRobots = await checkRobotsForUrl(parsed, options, robotsCache);
    robotsChecked = initialRobots.robotsChecked;
    robotsAllowed = initialRobots.robotsAllowed;
  }

  if (!robotsAllowed) {
    return {
      url: parsed.toString(),
      robotsChecked,
      robotsAllowed: false,
      ats: detectAtsProvider(parsed.toString()),
      jobs: [],
      sitemapUrls: []
    };
  }

  let pageRes;
  try {
    pageRes = await safeFetchPublicUrl(parsed.toString(), {
      ...options,
      respectRobots,
      robotsCache
    });
  } catch (err) {
    if (err && /ROBOTS_DISALLOWED/.test(err.message)) {
      return {
        url: parsed.toString(),
        robotsChecked: true,
        robotsAllowed: false,
        ats: detectAtsProvider(parsed.toString()),
        jobs: [],
        sitemapUrls: []
      };
    }
    throw err;
  }
  const body = pageRes.body || '';
  const ats = detectAtsProvider(pageRes.finalUrl || parsed.toString(), body);
  const jsonLdJobs = extractJsonLdJobPostings(body);
  const rssJobs = /<rss\b|<channel\b/i.test(body) ? extractRssJobs(body) : [];
  const atomJobs = /<feed\b/i.test(body) ? extractAtomJobs(body) : [];
  const sitemapUrls = /<urlset\b/i.test(body) ? extractSitemapUrls(body) : [];
  const untrustedScan = detectPromptInjection(body);

  return {
    url: pageRes.finalUrl || parsed.toString(),
    statusCode: pageRes.statusCode,
    robotsChecked,
    robotsAllowed: true,
    ats,
    jobs: [...jsonLdJobs, ...rssJobs, ...atomJobs],
    sitemapUrls,
    untrustedWarnings: untrustedScan.findings,
    untrustedRiskLevel: untrustedScan.riskLevel
  };
}

const DISCOVERED_PORTALS_FILENAME = 'discovered-portals.json';
const TRACKING_QUERY_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'igshid', 'ref', 'referrer', 'source', 'gh_src'
]);

function isTrackingParam(name) {
  const low = String(name || '').toLowerCase();
  return low.startsWith('utm_') || low.startsWith('mc_') || TRACKING_QUERY_PARAMS.has(low);
}

function meaningfulQueryString(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(String(rawUrl).trim());
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (!isTrackingParam(k)) kept.push([k.toLowerCase(), v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    return kept.length > 0 ? '?' + kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
  } catch (_) {
    return '';
  }
}

function portalDedupKey(portal = {}) {
  if (!portal || typeof portal !== 'object') return '';
  if (portal.ats && portal.ats.provider && portal.ats.slug) {
    const qs = meaningfulQueryString(portal.url);
    return `ats:${String(portal.ats.provider).toLowerCase()}:${String(portal.ats.slug).toLowerCase()}${qs}`;
  }
  const rawUrl = String(portal.url || '').trim();
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    const cleanPath = u.pathname.replace(/\/+$/, '').toLowerCase();
    return `url:${u.hostname.toLowerCase()}${cleanPath}${meaningfulQueryString(rawUrl)}`;
  } catch (_) {
    return `url:${rawUrl.toLowerCase()}`;
  }
}

function getDiscoveredPortalsPath(workspaceDir) {
  return path.join(workspaceDir, '.crew', DISCOVERED_PORTALS_FILENAME);
}

function getDiscoveredPortalsLockPath(workspaceDir) {
  return path.join(workspaceDir, '.crew', `${DISCOVERED_PORTALS_FILENAME}.lock`);
}

function loadDiscoveredPortals(workspaceDir) {
  const filePath = getDiscoveredPortalsPath(workspaceDir);
  if (!fs.existsSync(filePath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`CORRUPT_PORTALS_FILE: "${filePath}" contains invalid JSON (${err.message}). File preserved without overwriting.`);
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.portals)) return parsed.portals;
  throw new Error(`CORRUPT_PORTALS_FILE: "${filePath}" has an unexpected schema. File preserved without overwriting.`);
}

function saveDiscoveredPortals(workspaceDir, portals) {
  const crewDir = path.join(workspaceDir, '.crew');
  fs.mkdirSync(crewDir, { recursive: true });
  const filePath = getDiscoveredPortalsPath(workspaceDir);

  const list = Array.isArray(portals) ? portals : [];
  const deduped = [];
  const indexByKey = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = portalDedupKey(item);
    if (!key) continue;
    const record = {
      url: String(item.url || ''),
      statusCode: item.statusCode || null,
      robotsChecked: Boolean(item.robotsChecked),
      robotsAllowed: item.robotsAllowed !== false,
      ats: item.ats || null,
      jobsCount: Array.isArray(item.jobs) ? item.jobs.length : (typeof item.jobsCount === 'number' ? item.jobsCount : 0),
      sitemapUrlsCount: Array.isArray(item.sitemapUrls) ? item.sitemapUrls.length : (typeof item.sitemapUrlsCount === 'number' ? item.sitemapUrlsCount : 0),
      dedupKey: key,
      discoveredAt: item.discoveredAt || new Date().toISOString()
    };
    if (indexByKey.has(key)) {
      deduped[indexByKey.get(key)] = record;
    } else {
      indexByKey.set(key, deduped.length);
      deduped.push(record);
    }
  }

  const payload = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    count: deduped.length,
    portals: deduped
  }, null, 2) + '\n';

  writeFileAtomicWithRetry(filePath, payload, 'utf8');

  return { filePath, count: deduped.length, portals: deduped };
}

function mergeDiscoveredPortal(workspaceDir, portal) {
  return withSyncFileLock(getDiscoveredPortalsLockPath(workspaceDir), () => {
    const existing = loadDiscoveredPortals(workspaceDir);
    existing.push(portal);
    return saveDiscoveredPortals(workspaceDir, existing);
  });
}

function computeDiscoveryCoverage(workspaceDir) {
  const { ATS_REGISTRY } = require('./ats');
  const { summarizePortalHealth } = require('./portal-health');
  const uniqueProviders = [...new Set(Object.values(ATS_REGISTRY).map(A => A && A.name))].filter(Boolean);
  const registryKeys = Object.keys(ATS_REGISTRY);
  const canonicalIds = registryKeys.filter(k => !['oraclecloud', 'breezyhr', 'sapsf'].includes(k));
  const boards = loadGlobalBoards();
  const countries = Object.keys((boards && boards.countries) || {});
  let seedsCount = 0;
  try {
    const seeds = require('./employer-seeds').loadEmployerSeeds();
    seedsCount = Array.isArray(seeds) ? seeds.length : 0;
  } catch (_) {}
  const discovered = workspaceDir ? loadDiscoveredPortals(workspaceDir) : [];
  const health = workspaceDir ? summarizePortalHealth(workspaceDir) : { totalBoards: 0, healthy: 0, degraded: 0, openCircuits: 0 };
  return {
    uniqueProvidersCount: canonicalIds.length,
    providers: canonicalIds,
    adapterClassesCount: uniqueProviders.length,
    detectorCount: ATS_DETECTORS.length,
    apiSupportedDetectors: ATS_DETECTORS.filter(d => d.apiSupported).length,
    countriesCount: countries.length,
    countries,
    employerSeedsCount: seedsCount,
    discoveredPortalsCount: discovered.length,
    portalHealth: health
  };
}

/**
 * Crawls a sitemap URL and fetches candidate job URLs to extract JSON-LD JobPostings
 * (respecting SSRF guards, robots.txt, and explicit maxUrls cap; zero age filtering).
 */
async function crawlSitemapJobPostings(sitemapUrl, options = {}) {
  const maxUrls = Math.max(1, Math.min(50, Number(options.maxUrls || 15)));
  const urlPattern = options.urlPattern instanceof RegExp
    ? options.urlPattern
    : /(?:\/jobs?\/|\/careers?\/|\/positions?\/|\/openings?\/)/i;
  const fetchFn = options.fetchFn || ((u) => safeFetchPublicUrl(u, { respectRobots: options.respectRobots !== false, timeoutMs: options.timeoutMs || 8000 }));

  const sitemapRes = await fetchFn(sitemapUrl);
  const sitemapXml = String((sitemapRes && sitemapRes.body) || '');
  const urls = extractSitemapUrls(sitemapXml)
    .map(r => (typeof r === 'string' ? r : (r && r.url ? r.url : '')))
    .filter(u => u && urlPattern.test(u))
    .slice(0, maxUrls);

  const jobs = [];
  const errors = [];
  for (const jobUrl of urls) {
    try {
      const pageRes = await fetchFn(jobUrl);
      const found = extractJsonLdJobPostings(String((pageRes && pageRes.body) || ''));
      for (const j of found) {
        if (!j.url) j.url = jobUrl;
        jobs.push(j);
      }
    } catch (err) {
      errors.push({ url: jobUrl, error: err && err.message ? err.message : String(err) });
    }
  }
  return { sitemapUrl, inspectedUrls: urls.length, jobs, errors };
}

module.exports = {
  MAX_REDIRECT_HOPS,
  ATS_DETECTORS,
  DISCOVERED_PORTALS_FILENAME,
  computeDiscoveryCoverage,
  crawlSitemapJobPostings,
  loadGlobalBoards,
  loadFxRates,
  convertSalary,
  isSafePublicIp,
  validatePublicUrl,
  resolveAndValidateHost,
  safeFetchPublicUrl,
  checkRobotsForUrl,
  matchRobotsPatternLinear,
  parseRobotsTxt,
  isAllowedByRobots,
  detectAtsProvider,
  extractJsonLdJobPostings,
  extractRssJobs,
  extractAtomJobs,
  extractSitemapUrls,
  parseArbeitnowJobs,
  parseRemotiveJobs,
  parseRemoteOkJobs,
  fetchPublicRemoteApi,
  discoverCompanyPortal,
  portalDedupKey,
  getDiscoveredPortalsPath,
  loadDiscoveredPortals,
  saveDiscoveredPortals,
  mergeDiscoveredPortal
};
