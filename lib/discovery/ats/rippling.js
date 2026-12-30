'use strict';

/**
 * JobHunt Crew — Rippling Public ATS Adapter
 * Public endpoint: GET https://api.rippling.com/platform/api/ats/v1/board/{slug}/jobs
 *
 * @module lib/discovery/ats/rippling
 */

const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { stripTagsLinear } = require('./public-feeds');

class RipplingAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('rippling', options);
    this.defaultBaseUrl = 'https://api.rippling.com';
  }

  static parseJobs(data, slug = 'company', options = {}) {
    const rows = Array.isArray(data) ? data : (Array.isArray(data && data.jobs) ? data.jobs : []);
    const company = options.company || slug;

    return rows
      .filter(p => p && typeof p === 'object' && (p.name || p.title))
      .map((p, idx) => {
        const id = String(p.uuid || p.id || idx);
        const title = String(p.name || p.title || '').trim();
        const workLoc = p.workLocation && typeof p.workLocation === 'object' ? p.workLocation : null;
        const location = workLoc
          ? String(workLoc.label || [workLoc.city, workLoc.state, workLoc.country].filter(Boolean).join(', '))
          : String(p.location || '').trim();
        let remoteStatus = 'unknown';
        if (/\bremote\b/i.test(`${location} ${title}`)) remoteStatus = 'remote';
        else if (/\bhybrid\b/i.test(`${location} ${title}`)) remoteStatus = 'hybrid';
        else if (location) remoteStatus = 'onsite';

        return {
          id: `rippling-${slug}-${id}`,
          requisitionId: id,
          title,
          company: String(p.companyName || company).trim(),
          url: normalizeJobUrl(p.url || `https://ats.rippling.com/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(id)}`),
          location,
          remoteStatus,
          department: (p.department && (p.department.label || p.department.name)) || (typeof p.department === 'string' ? p.department : null),
          compensation: p.payRangeDetails || p.compensation || null,
          postedAt: safeIsoDate(p.createdOn || p.publishedAt),
          description: stripTagsLinear(p.description || ''),
          rawPayload: p,
          source: 'rippling'
        };
      });
  }

  async fetchBoard(slug, options = {}) {
    const cleanSlug = String(slug || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(cleanSlug)) {
      throw new Error(`Invalid Rippling board slug: "${slug}"`);
    }
    const base = this.baseUrl || this.defaultBaseUrl;
    const res = await this.request(`${base}/platform/api/ats/v1/board/${encodeURIComponent(cleanSlug)}/jobs`, {
      method: 'GET',
      timeoutMs: options.timeoutMs || 10000
    });
    if (!res || res.statusCode < 200 || res.statusCode >= 300) {
      this.lastFailure = { statusCode: res ? res.statusCode : 0, error: `HTTP ${res ? res.statusCode : 'ERR'}` };
      return [];
    }
    const raw = res.rawText !== undefined ? res.rawText : (res.data !== undefined ? JSON.stringify(res.data) : '[]');
    let data;
    try {
      data = (res.data && typeof res.data === 'object') ? res.data : JSON.parse(raw || '[]');
    } catch (err) {
      this.lastFailure = { statusCode: res.statusCode, error: `Invalid JSON response: ${err.message}` };
      return [];
    }
    return RipplingAdapter.parseJobs(data, cleanSlug, options);
  }
}

module.exports = { RipplingAdapter };
