'use strict';

/**
 * JobHunt Crew — Base ATS Adapter
 *
 * Provides shared HTTP transport, canonical URL normalization,
 * remote status classification, pagination guards, and 12-field normalized schema.
 *
 * @module lib/discovery/ats/base-adapter
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { parseStrictPostingTimestamp } = require('../../guardrails/engine');
const { validatePublicUrl, resolveAndValidateHost } = require('../portal-discovery');
const { executeWithRetry, DomainTokenBucketRateLimiter } = require('../rate-limiter');

const defaultRateLimiter = new DomainTokenBucketRateLimiter();
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB
const LOOPBACK_BASE_URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::\d+)?(?:\/|$)/i;

class BaseAtsAdapter {
  /** Malformed, boolean, `"0"`, or impossible calendar dates -> null (never RangeError). */
  static safeIsoDate(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    if (value instanceof Date) {
      const t = value.getTime();
      return Number.isNaN(t) ? null : value.toISOString();
    }
    const ts = parseStrictPostingTimestamp(value);
    return ts === null ? null : new Date(ts).toISOString();
  }

  constructor(source, options = {}) {
    this.source = source;
    this.baseUrl = options.baseUrl || null;
    this.rateLimiter = options.rateLimiter || defaultRateLimiter;
    this.timeoutMs = options.timeoutMs || 10000;
    this.lookupFn = typeof options.lookupFn === 'function' ? options.lookupFn : null;
    // Constructor-only bypass for local mock test servers.
    this.allowLocal = options.allowLocal === true || (Boolean(this.baseUrl) && LOOPBACK_BASE_URL_RE.test(String(this.baseUrl)));
  }

  /**
   * Performs an HTTP/HTTPS GET or POST request with unified DNS-validated,
   * IP-pinned SSRF protection for all live external requests.
   */
  async request(targetUrl, requestOptions = {}) {
    let parsedUrl;
    let pinnedLookup = undefined;

    if (this.allowLocal) {
      parsedUrl = new URL(targetUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`SSRF_BLOCKED: Protocol rejected "${parsedUrl.protocol}"`);
      }
    } else {
      parsedUrl = validatePublicUrl(targetUrl);
      const records = await resolveAndValidateHost(parsedUrl.hostname, this.lookupFn);
      const pinned = records[0];
      const pinnedAddr = pinned.address;
      const pinnedFam = pinned.family || 4;
      pinnedLookup = (_host, opts, done) => {
        if (opts && opts.all) done(null, [{ address: pinnedAddr, family: pinnedFam }]);
        else done(null, pinnedAddr, pinnedFam);
      };
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const client = isHttps ? https : http;

    const method = requestOptions.method || 'GET';
    const maxBytes = typeof requestOptions.maxBytes === 'number' && requestOptions.maxBytes > 0
      ? requestOptions.maxBytes
      : DEFAULT_MAX_RESPONSE_BYTES;
    const headers = {
      'User-Agent': 'JobHuntCrew/0.10.4 (Job Discovery Engine)',
      'Accept': 'application/json, text/plain, */*',
      ...(requestOptions.headers || {})
    };

    let bodyData = null;
    if (requestOptions.body) {
      if (typeof requestOptions.body === 'object' && !Buffer.isBuffer(requestOptions.body)) {
        bodyData = JSON.stringify(requestOptions.body);
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
        headers['Content-Length'] = Buffer.byteLength(bodyData);
      } else {
        bodyData = requestOptions.body;
      }
    }

    // Token bucket rate limiting
    if (this.rateLimiter && typeof this.rateLimiter.acquire === 'function') {
      await this.rateLimiter.acquire(parsedUrl.hostname);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        fn(arg);
      };

      const req = client.request(parsedUrl, {
        method,
        headers,
        timeout: this.timeoutMs,
        ...(isHttps ? { ALPNProtocols: ['http/1.1'] } : {}), // some government sites drop clients that name no protocol
        ...(pinnedLookup ? { lookup: pinnedLookup } : {})
      }, res => {
        const chunks = [];
        let byteCount = 0;
        res.on('data', chunk => {
          byteCount += chunk.length;
          if (byteCount > maxBytes) {
            const sizeErr = new Error(`HTTP response exceeds ${maxBytes} byte cap: ${targetUrl}`);
            req.destroy(sizeErr);
            done(reject, sizeErr);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsedData = rawText;
          try {
            parsedData = JSON.parse(rawText);
          } catch (_) {}

          done(resolve, {
            statusCode: res.statusCode,
            headers: res.headers,
            data: parsedData,
            rawText
          });
        });
        res.on('error', err => done(reject, err));
      });

      const deadlineTimer = setTimeout(() => {
        const timeoutErr = new Error(`HTTP request exceeded ${this.timeoutMs}ms deadline: ${targetUrl}`);
        req.destroy(timeoutErr);
        done(reject, timeoutErr);
      }, this.timeoutMs);
      if (deadlineTimer.unref) deadlineTimer.unref();

      req.on('error', err => done(reject, err));
      req.on('timeout', () => {
        const timeoutErr = new Error(`HTTP request timed out after ${this.timeoutMs}ms: ${targetUrl}`);
        req.destroy(timeoutErr);
        done(reject, timeoutErr);
      });

      if (bodyData) {
        req.write(bodyData);
      }
      req.end();
    });
  }

  /**
   * Executes request with rate limiter and exponential backoff.
   */
  async fetchWithRetry(url, options = {}) {
    const domain = new URL(url).hostname;
    const res = await executeWithRetry(
      async () => this.request(url, options),
      {
        domain,
        source: this.source,
        maxRetries: options.maxRetries !== undefined ? options.maxRetries : 3,
        testMode: options.testMode || Boolean(this.baseUrl)
      }
    );
    if (res && res.success === false) {
      this.lastFailure = { url, statusCode: res.statusCode || null, error: res.error || res.message || 'request failed' };
    }
    return res;
  }

  /**
   * Fetches and parses a JSON endpoint using fetchWithRetry(), throwing on HTTP/network failure.
   */
  async fetchJson(url, options = {}) {
    const res = await this.fetchWithRetry(url, options);
    if (!res || res.success === false) {
      const err = new Error(`ATS fetch failed for ${this.source} (${(res && res.statusCode) || 'network'}): ${(res && (res.error || res.message)) || 'request failed'}`);
      if (res && res.statusCode) err.statusCode = res.statusCode;
      throw err;
    }
    return res.data;
  }

  /**
   * Classifies remote arrangement from title, location, or explicit flag.
   *
   * @param {string} text - Title or location string
   * @param {boolean} [explicitRemote=false] - Provider remote boolean flag
   * @returns {'remote' | 'hybrid' | 'onsite' | 'unknown'}
   */
  classifyRemoteStatus(text, explicitRemote = false) {
    if (explicitRemote === true) return 'remote';
    const str = String(text || '').toLowerCase();
    if (/(\bremote\b|work from home|telecommute|عن بعد)/i.test(str)) {
      return 'remote';
    }
    if (/(\bhybrid\b|هجين)/i.test(str)) {
      return 'hybrid';
    }
    if (/(\bonsite\b|on-site|حضوري)/i.test(str)) {
      return 'onsite';
    }
    if (str.trim().length > 0) {
      return 'onsite';
    }
    return 'unknown';
  }

  /**
   * Invariant 12-field normalized schema builder.
   *
   * @param {object} params
   * @returns {object} NormalizedJob
   */
  normalizeJob(params) {
    const rawUrl = params.url || '';
    const cleanUrl = normalizeJobUrl(rawUrl);
    const source = this.source || params.source || 'ats';
    const slug = (params.slug || params.company || 'co').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const requisitionId = String(params.requisitionId || params.id || '').trim();
    const id = params.customId || `${source}-${slug}-${requisitionId}`;

    return {
      id,
      requisitionId,
      title: String(params.title || '').trim(),
      company: String(params.company || params.slug || '').trim(),
      url: cleanUrl,
      location: String(params.location || '').trim(),
      remoteStatus: params.remoteStatus || this.classifyRemoteStatus(params.location + ' ' + params.title, params.isRemote),
      department: params.department !== undefined ? params.department : null,
      compensation: params.compensation !== undefined ? params.compensation : null,
      postedAt: BaseAtsAdapter.safeIsoDate(params.postedAt),
      ...(params.description && String(params.description).trim() ? { description: String(params.description).trim() } : {}),
      ...(params.deadlineAt ? { deadlineAt: BaseAtsAdapter.safeIsoDate(params.deadlineAt) } : {}),
      ...(params.status !== undefined && params.status !== null && String(params.status).trim() !== '' ? { status: String(params.status).trim() } : {}),
      ...(typeof params.isOpen === 'boolean' ? { isOpen: params.isOpen } : {}),
      ...(params.explicitlyClosed === true ? { explicitlyClosed: true } : {}),
      rawPayload: params.rawPayload && typeof params.rawPayload === 'object' ? params.rawPayload : {},
      source
    };
  }

  /**
   * Generic multi-strategy pagination controller.
   *
   * @param {Function} fetchPageFn - async ({ page, offset, cursor }) => { items, hasMore, nextOffset, nextCursor }
   * @param {object} [options] - Pagination options { maxPages = 50 }
   * @returns {Promise<Array<object>>} Aggregated items across all pages
   */
  async paginate(fetchPageFn, options = {}) {
    const maxPages = options.maxPages || 50;
    const allItems = [];
    let page = 1;
    let offset = 0;
    let cursor = null;
    const seenSignatures = new Set();

    for (let iteration = 0; iteration < maxPages; iteration++) {
      const pageResult = await fetchPageFn({ page, offset, cursor });
      if (!pageResult || !Array.isArray(pageResult.items) || pageResult.items.length === 0) {
        break;
      }

      // Cycle detection guard
      const signature = crypto.createHash('sha256').update(JSON.stringify(pageResult.items)).digest('hex');
      if (seenSignatures.has(signature)) {
        break;
      }
      seenSignatures.add(signature);

      allItems.push(...pageResult.items);

      if (pageResult.hasMore === false) {
        break;
      }

      // Advance pointers
      page++;
      offset = pageResult.nextOffset !== undefined ? pageResult.nextOffset : (offset + pageResult.items.length);
      cursor = pageResult.nextCursor || null;
    }

    return allItems;
  }
}

function safeIsoDate(value) {
  return BaseAtsAdapter.safeIsoDate(value);
}

module.exports = {
  BaseAtsAdapter,
  safeIsoDate
};
