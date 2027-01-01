'use strict';

/**
 * JobHunt Crew — Public Remote Job Feed Adapters
 *
 * Wraps 5 zero-auth public remote job APIs into the standard BaseAtsAdapter
 * contract so they participate directly inside ATS_REGISTRY (16 providers total):
 * - ArbeitnowAdapter  (arbeitnow)
 * - RemotiveAdapter   (remotive)
 * - RemoteOkAdapter   (remoteok)
 * - JobicyAdapter     (jobicy)
 * - HimalayasAdapter  (himalayas)
 *
 * Safety invariants:
 * - Live external HTTP fetches route through `safeFetchPublicUrl()` (DNS validation,
 *   IP pinning, redirect re-validation, 2 MB byte cap, timeout).
 * - `allowLocal` / `baseUrl` are strictly constructor-only options for unit tests;
 *   per-call `fetchBoard(slug, options)` never honors `options.allowLocal` or `options.endpoint`.
 * - Zero Age Penalty: postedAt is strictly informational; unknown dates yield null.
 * - Zero external dependencies.
 *
 * @module lib/discovery/ats/public-feeds
 */

const crypto = require('crypto');
const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { sanitizeUntrustedText, detectPromptInjection } = require('../../guardrails/untrusted-content');
const { safeFetchPublicUrl, validatePublicUrl } = require('../portal-discovery');

const HTML_NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
});

function decodeHtmlEntities(input) {
  return String(input || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_NAMED_ENTITIES, low)) {
      return HTML_NAMED_ENTITIES[low];
    }
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return m;
  });
}

const KNOWN_HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
  'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup',
  'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label',
  'legend', 'li', 'link', 'main', 'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript',
  'object', 'ol', 'optgroup', 'option', 'output', 'p', 'picture', 'pre', 'progress', 'q', 'rp',
  'rt', 'ruby', 's', 'samp', 'script', 'section', 'select', 'small', 'source', 'span', 'strong',
  'style', 'sub', 'summary', 'sup', 'svg', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot',
  'th', 'thead', 'time', 'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr', 'font', 'center'
]);

const LINE_TAGS = new Set(['p', 'br', 'div', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'table', 'section', 'article', 'header', 'footer', 'blockquote', 'hr', 'dt', 'dd', 'pre']);

function isAsciiLetter(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isTagNameChar(ch) {
  return isAsciiLetter(ch) || (ch >= '0' && ch <= '9') || ch === '-' || ch === ':' || ch === '_';
}

function isHtmlWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isLikelyTagStart(src, ltIdx) {
  if (ltIdx + 1 >= src.length) return false;
  const next = src[ltIdx + 1];
  return isAsciiLetter(next) || next === '/' || next === '!' || next === '?';
}

/**
 * Strictly O(N), quote-aware HTML tag stripper.
 * - Tracks `noMoreComments` and `noMoreGt` so unclosed `<!--` or `<` never trigger O(N^2) rescans.
 * - Respects quoted attribute values (e.g. `<a title="Budget > 10M">Apply</a>`).
 * - Preserves prose inequalities like `latency <threshold and >baseline`.
 * - Keeps the lines of the advert: a paragraph, heading or list item starts a new one, so "Requirements" stays a heading.
 * - Caps cumulative attribute lookahead steps so adversarial inputs stay O(N).
 */
function stripTagsLinear(raw) {
  const src = sanitizeUntrustedText(String(raw || '')).replace(/[\uE000\uE001]/g, ' ');
  const len = src.length;
  let out = '';
  let lastEmit = 0;
  let i = 0;
  let noMoreComments = false;
  let noMoreGt = false;
  let scanBudget = len * 2;
  let hasAmp = false;

  const flushSkip = (start, nextPos) => {
    if (start > lastEmit) out += src.slice(lastEmit, start);
    const tag = (/^<\/?([a-z][a-z0-9]*)/i.exec(src.slice(start, start + 14)) || [])[1];
    out += !tag ? ' ' : /^li$/i.test(tag) && src[start + 1] !== '/' ? '\uE001' : LINE_TAGS.has(tag.toLowerCase()) ? '\uE000' : ' ';
    lastEmit = nextPos;
    i = nextPos;
  };

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;
    i = lt;
    if (noMoreGt) break;

    if (isLikelyTagStart(src, i)) {
      const next = src[i + 1];
      if (next === '!' && src[i + 2] === '-' && src[i + 3] === '-') {
        if (!noMoreComments) {
          const endComment = src.indexOf('-->', i + 4);
          if (endComment !== -1) {
            flushSkip(i, endComment + 3);
            continue;
          }
          noMoreComments = true;
        }
        i += 4;
        continue;
      }

      if (next === '!' || next === '?') {
        const gt = src.indexOf('>', i + 2);
        if (gt === -1) {
          noMoreGt = true;
          break;
        }
        flushSkip(i, gt + 1);
        continue;
      }

      if (next === '/') {
        let j = i + 2;
        if (j < len && isAsciiLetter(src[j])) {
          while (j < len && isTagNameChar(src[j])) j++;
          while (j < len && isHtmlWhitespace(src[j])) j++;
          if (j < len && src[j] === '>') {
            flushSkip(i, j + 1);
            continue;
          }
        }
        i++;
        continue;
      }

      // Opening or self-closing tag: scan tag name + optional quote-aware attributes.
      let j = i + 1;
      const nameStart = j;
      while (j < len && isTagNameChar(src[j])) j++;
      const tagName = src.slice(nameStart, j).toLowerCase();

      if (j < len && src[j] === '>') {
        flushSkip(i, j + 1);
        continue;
      }
      if (j + 1 < len && src[j] === '/' && src[j + 1] === '>') {
        flushSkip(i, j + 2);
        continue;
      }

      if (j < len && isHtmlWhitespace(src[j]) && scanBudget > 0) {
        const attrStart = j;
        let quote = null;
        let hasAttrEquals = false;
        let selfClosing = false;
        let closedAt = -1;
        let aborted = false;

        while (j < len) {
          if (--scanBudget <= 0) {
            aborted = true;
            break;
          }
          const c = src[j];
          if (quote) {
            if (c === quote) {
              quote = null;
              // Next char after a closing quote in valid HTML must be whitespace, /, or >.
              const afterQ = src[j + 1];
              if (afterQ !== undefined && !isHtmlWhitespace(afterQ) && afterQ !== '/' && afterQ !== '>') {
                aborted = true;
                break;
              }
            }
            j++;
            continue;
          }
          if (c === '"' || c === "'") {
            quote = c;
            j++;
            continue;
          }
          if (c === '<') {
            aborted = true;
            break;
          }
          if (c === '=') {
            hasAttrEquals = true;
            j++;
            continue;
          }
          if (c === '/' && j + 1 < len && src[j + 1] === '>') {
            selfClosing = true;
            closedAt = j + 2;
            break;
          }
          if (c === '>') {
            closedAt = j + 1;
            break;
          }
          j++;
        }

        if (!aborted && j >= len && !quote) {
          noMoreGt = true;
          break;
        }
        const innerAttr = closedAt !== -1 ? src.slice(attrStart, closedAt - (selfClosing ? 2 : 1)).trim() : '';
        const HTML_ATTR_UNIT = '(?:[a-z][a-z0-9_.:-]*\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|https?:[^\\s"\'<>`]+|[^\\s"\'=<>`]+)|(?:hidden|disabled|checked|selected|readonly|open|required|multiple|reversed|nowrap|scope|download|controls|itemscope|novalidate|async|defer|loop|muted|autoplay|playsinline)(?=$|[\\s/]))';
        const validAttrs = innerAttr === '' || new RegExp(`^${HTML_ATTR_UNIT}(?:\\s+${HTML_ATTR_UNIT})*$`, 'i').test(innerAttr);
        if (!aborted && closedAt !== -1 && validAttrs) {
          flushSkip(i, closedAt);
          continue;
        }
      }
    }
    i++;
  }

  const combined = lastEmit === 0 ? src : (lastEmit < len ? out + src.slice(lastEmit) : out);
  hasAmp = combined.includes('&');
  const decoded = hasAmp ? decodeHtmlEntities(combined) : combined;
  // In HTML a line break in the source means nothing; in plain text it is the only structure there is.
  const lined = lastEmit === 0 ? decoded.replace(/[^\S\n]+/g, ' ') : decoded.replace(/\s+/g, ' ').replace(/ ?\uE001 ?(?:\uE000 ?)?/g, '\n- ').replace(/\uE000/g, '\n');
  return lined.replace(/ ?(?:\n ?)+(?:- ?(?=\n|$))?/g, '\n').replace(/\n{2,}/g, '\n').trim();
}

function sanitizeHttpUrl(rawUrl) {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) return '';
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_) {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }
  return normalizeJobUrl(parsed.toString());
}

function stableFallbackId(provider, url, company, title) {
  const seed = `${provider}|${url || `${company}|${title}`}`;
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
}

function coerceEpochOrIso(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? safeIsoDate(value > 1e12 ? value : value * 1000) : null;
  }
  if (typeof value === 'string') {
    const clean = String(value).trim();
    if (!clean.length) return null;
    if (/^\d+(?:\.\d+)?$/.test(clean)) {
      const epoch = Number(clean);
      return (Number.isFinite(epoch) && epoch > 0)
        ? safeIsoDate(epoch > 1e12 ? epoch : epoch * 1000)
        : null;
    }
    return safeIsoDate(clean);
  }
  return safeIsoDate(value);
}

function assertNoErrorEnvelope(provider, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  if (data.error !== undefined && data.error !== null && data.error !== false && data.error !== '') {
    const detail = typeof data.error === 'string' ? data.error : JSON.stringify(data.error);
    throw new Error(`${provider} API returned error envelope: ${detail}`);
  }
  if (typeof data.status === 'string' && data.status.toLowerCase() === 'error') {
    throw new Error(`${provider} API returned error status: ${data.message || 'unknown error'}`);
  }
}

function buildFeedUrl(base, queryParam, queryValue, allowLocal) {
  const url = new URL(base);
  if (queryParam && queryValue) {
    url.searchParams.set(queryParam, String(queryValue).trim());
  }
  if (allowLocal) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`SSRF_BLOCKED: Protocol rejected "${url.protocol}"`);
    }
    return url.toString();
  }
  return validatePublicUrl(url.toString()).toString();
}

function hasTitleOrUrl(row) {
  return Boolean(row.title || row.url);
}

class PublicFeedAdapter extends BaseAtsAdapter {
  constructor(source, defaultBaseUrl, options = {}) {
    super(source, options);
    this.defaultBaseUrl = defaultBaseUrl;
    // Strictly constructor-only overrides for local test servers.
    this._baseUrl = options.baseUrl || null;
    this._allowLocal = options.allowLocal === true && Boolean(this._baseUrl);
  }

  async fetchFeedJson(targetUrl, options = {}) {
    const requestTimeout = (typeof options.timeoutMs === 'number' && options.timeoutMs > 0)
      ? options.timeoutMs
      : this.timeoutMs;

    if (this._allowLocal && this._baseUrl) {
      const res = await this.fetchWithRetry(targetUrl, {
        timeoutMs: requestTimeout,
        maxRetries: options.maxRetries !== undefined ? options.maxRetries : 0,
        testMode: true
      });
      if (!res || !res.success) {
        const msg = (res && (res.error || res.message)) || 'request failed';
        this.lastFailure = { url: targetUrl, statusCode: (res && res.statusCode) || null, error: msg };
        throw new Error(`${this.source} feed request failed: ${msg}`);
      }
      if (typeof res.data !== 'object' || res.data === null) {
        throw new Error(`${this.source} feed returned invalid JSON payload`);
      }
      assertNoErrorEnvelope(this.source, res.data);
      return res.data;
    }

    // Live public external fetch routed through pinned SSRF-safe transport.
    validatePublicUrl(targetUrl);
    if (this.rateLimiter && typeof this.rateLimiter.acquire === 'function') {
      await this.rateLimiter.acquire(new URL(targetUrl).hostname);
    }
    const res = await safeFetchPublicUrl(targetUrl, {
      accept: 'application/json',
      timeoutMs: requestTimeout,
      maxBytes: 2 * 1024 * 1024
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      this.lastFailure = { url: targetUrl, statusCode: res.statusCode, error: `HTTP ${res.statusCode}` };
      const err = new Error(`${this.source} feed returned HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(res.body);
    } catch (err) {
      this.lastFailure = { url: targetUrl, statusCode: res.statusCode, error: err.message };
      throw new Error(`${this.source} feed returned invalid JSON: ${err.message}`);
    }
    assertNoErrorEnvelope(this.source, parsed);
    return parsed;
  }
}

class ArbeitnowAdapter extends PublicFeedAdapter {
  constructor(options = {}) {
    super('arbeitnow', 'https://www.arbeitnow.com/api/job-board-api', options);
  }

  static parseJobs(data, _slug = 'arbeitnow', options = {}) {
    assertNoErrorEnvelope('arbeitnow', data);
    const rows = Array.isArray(data && data.data) ? data.data : (Array.isArray(data) ? data : []);
    return rows.filter(item => item && typeof item === 'object').map(item => {
      const title = String(item.title || '').trim();
      const company = String(item.company_name || options.company || '').trim();
      const url = sanitizeHttpUrl(item.url);
      const reqId = String(item.slug || item.id || stableFallbackId('arbeitnow', url, company, title));
      const location = String(item.location || (item.remote ? 'Remote' : '')).trim();
      return {
        id: `arbeitnow-${reqId}`,
        requisitionId: reqId,
        title,
        company,
        url,
        location,
        remoteStatus: item.remote === true ? 'remote' : (/\bremote\b/i.test(location + ' ' + title) ? 'remote' : (/\bhybrid\b/i.test(location + ' ' + title) ? 'hybrid' : (location ? 'onsite' : 'unknown'))),
        department: Array.isArray(item.tags) && item.tags.length > 0 ? String(item.tags[0]) : null,
        compensation: null,
        postedAt: coerceEpochOrIso(item.created_at),
        description: stripTagsLinear(item.description),
        untrustedWarnings: detectPromptInjection(String(item.description || '')).findings,
        rawPayload: item,
        source: 'arbeitnow'
      };
    }).filter(hasTitleOrUrl);
  }

  async fetchBoard(slug = 'arbeitnow', options = {}) {
    const endpoint = this._baseUrl || this.defaultBaseUrl;
    const safeUrl = buildFeedUrl(endpoint, null, null, this._allowLocal);
    const data = await this.fetchFeedJson(safeUrl, options);
    return ArbeitnowAdapter.parseJobs(data, slug, options);
  }
}

class RemotiveAdapter extends PublicFeedAdapter {
  constructor(options = {}) {
    super('remotive', 'https://remotive.com/api/remote-jobs', options);
  }

  static parseJobs(data, _slug = 'remotive', options = {}) {
    assertNoErrorEnvelope('remotive', data);
    const rows = Array.isArray(data && data.jobs) ? data.jobs : (Array.isArray(data) ? data : []);
    return rows.filter(item => item && typeof item === 'object').map(item => {
      const title = String(item.title || '').trim();
      const company = String(item.company_name || options.company || '').trim();
      const url = sanitizeHttpUrl(item.url);
      const reqId = String(item.id || stableFallbackId('remotive', url, company, title));
      return {
        id: `remotive-${reqId}`,
        requisitionId: reqId,
        title,
        company,
        url,
        location: String(item.candidate_required_location || 'Remote').trim(),
        remoteStatus: 'remote',
        department: item.category ? String(item.category) : null,
        compensation: item.salary || null,
        postedAt: safeIsoDate(item.publication_date),
        description: stripTagsLinear(item.description),
        untrustedWarnings: detectPromptInjection(String(item.description || '')).findings,
        rawPayload: item,
        source: 'remotive'
      };
    }).filter(hasTitleOrUrl);
  }

  async fetchBoard(query = '', options = {}) {
    const base = this._baseUrl || this.defaultBaseUrl;
    const effectiveQuery = (options && options.query)
      ? String(options.query)
      : (query && query !== 'remotive' ? String(query) : '');
    const safeUrl = buildFeedUrl(base, 'search', effectiveQuery, this._allowLocal);
    const data = await this.fetchFeedJson(safeUrl, options);
    return RemotiveAdapter.parseJobs(data, query, options);
  }
}

class RemoteOkAdapter extends PublicFeedAdapter {
  constructor(options = {}) {
    super('remoteok', 'https://remoteok.com/api', options);
  }

  static parseJobs(data, _slug = 'remoteok', options = {}) {
    assertNoErrorEnvelope('remoteok', data);
    const rows = Array.isArray(data) ? data : (data && Array.isArray(data.jobs) ? data.jobs : []);
    return rows
      .filter(item => item && typeof item === 'object' && item.id && (item.position || item.title))
      .map(item => {
        const title = String(item.position || item.title || '').trim();
        const company = String(item.company || options.company || '').trim();
        const url = sanitizeHttpUrl(item.url || item.apply_url);
        const reqId = String(item.id || stableFallbackId('remoteok', url, company, title));
        const min = Number(item.salary_min);
        const max = Number(item.salary_max);
        const hasComp = (Number.isFinite(min) && min > 0) || (Number.isFinite(max) && max > 0);
        return {
          id: `remoteok-${reqId}`,
          requisitionId: reqId,
          title,
          company,
          url,
          location: String(item.location || 'Remote').trim(),
          remoteStatus: 'remote',
          department: Array.isArray(item.tags) && item.tags.length > 0 ? String(item.tags[0]) : null,
          compensation: hasComp
            ? { min: Number.isFinite(min) && min > 0 ? min : null, max: Number.isFinite(max) && max > 0 ? max : null, currency: 'USD' }
            : null,
          postedAt: coerceEpochOrIso(item.date || item.epoch),
          description: stripTagsLinear(item.description),
          untrustedWarnings: detectPromptInjection(String(item.description || '')).findings,
          rawPayload: item,
          source: 'remoteok'
        };
      }).filter(hasTitleOrUrl);
  }

  async fetchBoard(slug = 'remoteok', options = {}) {
    const endpoint = this._baseUrl || this.defaultBaseUrl;
    const safeUrl = buildFeedUrl(endpoint, null, null, this._allowLocal);
    const data = await this.fetchFeedJson(safeUrl, options);
    return RemoteOkAdapter.parseJobs(data, slug, options);
  }
}

class JobicyAdapter extends PublicFeedAdapter {
  constructor(options = {}) {
    super('jobicy', 'https://jobicy.com/api/v2/remote-jobs', options);
  }

  static parseJobs(data, _slug = 'jobicy', options = {}) {
    assertNoErrorEnvelope('jobicy', data);
    const rows = Array.isArray(data && data.jobs) ? data.jobs : (Array.isArray(data) ? data : []);
    return rows.filter(item => item && typeof item === 'object').map(item => {
      const title = String(item.jobTitle || item.title || '').trim();
      const company = String(item.companyName || item.company || options.company || '').trim();
      const url = sanitizeHttpUrl(item.url);
      const reqId = String(item.id || stableFallbackId('jobicy', url, company, title));
      const min = Number(item.annualSalaryMin);
      const max = Number(item.annualSalaryMax);
      const hasComp = (Number.isFinite(min) && min > 0) || (Number.isFinite(max) && max > 0);
      const dept = Array.isArray(item.jobIndustry) && item.jobIndustry.length > 0
        ? String(item.jobIndustry[0])
        : (item.jobIndustry ? String(item.jobIndustry) : null);
      return {
        id: `jobicy-${reqId}`,
        requisitionId: reqId,
        title,
        company,
        url,
        location: String(item.jobGeo || item.location || 'Remote').trim(),
        remoteStatus: 'remote',
        department: dept,
        compensation: hasComp
          ? {
              min: Number.isFinite(min) && min > 0 ? min : null,
              max: Number.isFinite(max) && max > 0 ? max : null,
              currency: String(item.salaryCurrency || 'USD').toUpperCase()
            }
          : null,
        postedAt: safeIsoDate(item.pubDate || item.postedAt),
        description: stripTagsLinear(item.jobDescription || item.jobExcerpt || item.description),
        untrustedWarnings: detectPromptInjection(String(item.jobDescription || item.jobExcerpt || item.description || '')).findings,
        rawPayload: item,
        source: 'jobicy'
      };
    }).filter(hasTitleOrUrl);
  }

  async fetchBoard(tag = '', options = {}) {
    const base = this._baseUrl || this.defaultBaseUrl;
    const effectiveTag = (options && (options.tag || options.query))
      ? String(options.tag || options.query)
      : (tag && tag !== 'jobicy' ? String(tag) : '');
    const safeUrl = buildFeedUrl(base, 'tag', effectiveTag, this._allowLocal);
    const data = await this.fetchFeedJson(safeUrl, options);
    return JobicyAdapter.parseJobs(data, tag, options);
  }
}

class HimalayasAdapter extends PublicFeedAdapter {
  constructor(options = {}) {
    super('himalayas', 'https://himalayas.app/jobs/api', options);
  }

  static parseJobs(data, _slug = 'himalayas', options = {}) {
    assertNoErrorEnvelope('himalayas', data);
    const rows = Array.isArray(data && data.jobs) ? data.jobs : (Array.isArray(data) ? data : []);
    return rows.filter(item => item && typeof item === 'object').map(item => {
      const title = String(item.title || '').trim();
      const company = String(item.companyName || item.company || options.company || '').trim();
      const url = sanitizeHttpUrl(item.applicationLink || item.url || item.guid);
      const reqId = String(item.guid || item.id || item.slug || stableFallbackId('himalayas', url, company, title));
      const min = Number(item.minSalary);
      const max = Number(item.maxSalary);
      const hasComp = (Number.isFinite(min) && min > 0) || (Number.isFinite(max) && max > 0);
      const restrictions = Array.isArray(item.locationRestrictions) && item.locationRestrictions.length > 0
        ? item.locationRestrictions.join(', ')
        : '';
      const dept = Array.isArray(item.categories) && item.categories.length > 0
        ? String(item.categories[0])
        : (item.category ? String(item.category) : null);
      return {
        id: `himalayas-${reqId}`,
        requisitionId: reqId,
        title,
        company,
        url,
        location: String(restrictions || item.location || 'Remote').trim(),
        remoteStatus: 'remote',
        department: dept,
        compensation: hasComp
          ? {
              min: Number.isFinite(min) && min > 0 ? min : null,
              max: Number.isFinite(max) && max > 0 ? max : null,
              currency: String(item.currency || 'USD').toUpperCase()
            }
          : null,
        postedAt: coerceEpochOrIso(item.pubDate || item.postedAt),
        description: stripTagsLinear(item.description || item.excerpt),
        untrustedWarnings: detectPromptInjection(String(item.description || item.excerpt || '')).findings,
        rawPayload: item,
        source: 'himalayas'
      };
    }).filter(hasTitleOrUrl);
  }

  async fetchBoard(slug = 'himalayas', options = {}) {
    const endpoint = this._baseUrl || this.defaultBaseUrl;
    const safeUrl = buildFeedUrl(endpoint, null, null, this._allowLocal);
    const data = await this.fetchFeedJson(safeUrl, options);
    return HimalayasAdapter.parseJobs(data, slug, options);
  }
}

class WeWorkRemotelyAdapter extends PublicFeedAdapter {
  constructor(options = {}) {
    super('weworkremotely', 'https://weworkremotely.com/remote-jobs.rss', options);
  }

  static parseJobs(xmlOrData, _slug = 'weworkremotely', options = {}) {
    if (xmlOrData && typeof xmlOrData === 'object' && Array.isArray(xmlOrData.jobs)) {
      return xmlOrData.jobs.filter(Boolean).map((item, idx) => ({
        id: `weworkremotely-${item.id || idx}`,
        requisitionId: String(item.id || idx),
        title: String(item.title || '').trim(),
        company: String(item.company || options.company || '').trim(),
        url: sanitizeHttpUrl(item.url || item.link),
        location: String(item.region || item.location || 'Remote').trim(),
        remoteStatus: 'remote',
        department: item.category || null,
        compensation: null,
        postedAt: coerceEpochOrIso(item.pubDate || item.postedAt),
        description: stripTagsLinear(item.description || ''),
        untrustedWarnings: detectPromptInjection(String(item.description || '')).findings,
        rawPayload: item,
        source: 'weworkremotely'
      })).filter(hasTitleOrUrl);
    }

    // Strictly linear O(N) RSS <item> extraction (zero regex backtracking).
    const src = String(xmlOrData || '');
    const items = [];
    let cursor = 0;
    const tagVal = (block, tag) => {
      const open = `<${tag}`;
      const close = `</${tag}>`;
      const s = block.indexOf(open);
      if (s === -1) return '';
      const gt = block.indexOf('>', s + open.length);
      if (gt === -1) return '';
      const e = block.indexOf(close, gt + 1);
      if (e === -1) return '';
      let v = block.slice(gt + 1, e).trim();
      if (v.startsWith('<![CDATA[') && v.endsWith(']]>')) v = v.slice(9, -3);
      return decodeHtmlEntities(v).trim();
    };
    while (cursor < src.length) {
      const s = src.indexOf('<item>', cursor);
      if (s === -1) break;
      const e = src.indexOf('</item>', s + 6);
      if (e === -1) break;
      const block = src.slice(s + 6, e);
      cursor = e + 7;
      const rawTitle = tagVal(block, 'title');
      const colon = rawTitle.indexOf(':');
      const company = colon > 0 ? rawTitle.slice(0, colon).trim() : (options.company || '');
      const title = colon > 0 ? rawTitle.slice(colon + 1).trim() : rawTitle;
      const link = sanitizeHttpUrl(tagVal(block, 'link'));
      const region = tagVal(block, 'region') || 'Remote';
      const category = tagVal(block, 'category') || null;
      const pubDate = tagVal(block, 'pubDate');
      const guid = tagVal(block, 'guid') || stableFallbackId('weworkremotely', link, company, title);
      const rawDesc = tagVal(block, 'description');
      items.push({
        id: `weworkremotely-${String(guid).replace(/[^A-Za-z0-9_-]/g, '').slice(-20) || items.length}`,
        requisitionId: String(guid).slice(-40),
        title,
        company,
        url: link,
        location: region,
        remoteStatus: 'remote',
        department: category,
        compensation: null,
        postedAt: coerceEpochOrIso(pubDate),
        description: stripTagsLinear(rawDesc),
        untrustedWarnings: detectPromptInjection(rawDesc).findings,
        rawPayload: { title: rawTitle, link, region, category, pubDate },
        source: 'weworkremotely'
      });
    }
    return items.filter(hasTitleOrUrl);
  }

  async fetchBoard(slug = 'weworkremotely', options = {}) {
    const endpoint = this._baseUrl || this.defaultBaseUrl;
    const safeUrl = buildFeedUrl(endpoint, null, null, this._allowLocal);
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 10000;
    if (this.rateLimiter && typeof this.rateLimiter.acquire === 'function') {
      await this.rateLimiter.acquire(safeUrl);
    }
    let res;
    if (this._allowLocal) {
      res = await this.request(safeUrl, {
        method: 'GET',
        headers: { Accept: 'application/rss+xml,application/xml,text/xml' },
        timeoutMs
      });
    } else {
      res = await safeFetchPublicUrl(safeUrl, {
        accept: 'application/rss+xml,application/xml,text/xml',
        timeoutMs
      });
    }
    if (!res || res.statusCode < 200 || res.statusCode >= 300) {
      this.lastFailure = { statusCode: res ? res.statusCode : 0, error: `HTTP ${res ? res.statusCode : 'ERR'}` };
      return [];
    }
    const body = res.body !== undefined ? res.body : (res.rawText !== undefined ? res.rawText : '');
    return WeWorkRemotelyAdapter.parseJobs(body, slug, options);
  }
}

module.exports = {
  ArbeitnowAdapter,
  RemotiveAdapter,
  RemoteOkAdapter,
  JobicyAdapter,
  HimalayasAdapter,
  WeWorkRemotelyAdapter,
  stripTagsLinear,
  decodeHtmlEntities,
  coerceEpochOrIso
};
