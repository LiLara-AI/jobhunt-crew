'use strict';

/**
 * JobHunt Crew — Dover Public ATS Adapter (v0.7.0 F6)
 * Public endpoint: GET https://app.dover.com/api/v1/careers-page/{slug}/jobs
 *
 * @module lib/discovery/ats/dover
 */

const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { stripTagsLinear } = require('./public-feeds');

class DoverAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('dover', options);
    this.defaultBaseUrl = 'https://app.dover.com';
  }

  static parseJobs(data, slug = 'company', options = {}) {
    const rows = Array.isArray(data && data.results) ? data.results : (Array.isArray(data && data.jobs) ? data.jobs : (Array.isArray(data) ? data : []));
    const company = options.company || slug;
    return rows
      .filter(p => p && typeof p === 'object' && (p.title || p.name))
      .map((p, idx) => {
        const id = String(p.id || p.slug || idx);
        const locs = Array.isArray(p.locations)
          ? p.locations.map(l => (typeof l === 'string' ? l : (l.name || [l.city, l.state, l.country].filter(Boolean).join(', ')))).filter(Boolean).join(' / ')
          : String(p.location || '').trim();
        let remoteStatus = 'unknown';
        if (p.is_remote === true || /\bremote\b/i.test(`${locs} ${p.title || ''}`)) remoteStatus = 'remote';
        else if (/\bhybrid\b/i.test(`${locs} ${p.title || ''}`)) remoteStatus = 'hybrid';
        else if (locs) remoteStatus = 'onsite';
        return {
          id: `dover-${slug}-${id}`,
          requisitionId: id,
          title: String(p.title || p.name || '').trim(),
          company: String(p.company_name || company).trim(),
          url: normalizeJobUrl(p.apply_url || p.url || `https://app.dover.com/apply/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`),
          location: locs || 'Unknown',
          remoteStatus,
          department: p.department || null,
          compensation: p.compensation || null,
          postedAt: safeIsoDate(p.created_at || p.published_at),
          deadlineAt: safeIsoDate(p.closing_date || p.deadline_at || p.application_deadline),
          description: stripTagsLinear(p.description || p.user_provided_description || ''),
          rawPayload: p,
          source: 'dover'
        };
      });
  }

  async fetchBoard(slug, options = {}) {
    const cleanSlug = String(slug || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(cleanSlug)) {
      throw new Error(`Invalid Dover board slug: "${slug}"`);
    }
    const base = this.baseUrl || this.defaultBaseUrl;
    const res = await this.request(`${base}/api/v1/careers-page/${encodeURIComponent(cleanSlug)}/jobs`, {
      method: 'GET',
      timeoutMs: options.timeoutMs || 10000
    });
    if (!res || res.statusCode < 200 || res.statusCode >= 300) {
      this.lastFailure = { statusCode: res ? res.statusCode : 0, error: `HTTP ${res ? res.statusCode : 'ERR'}` };
      return [];
    }
    const raw = res.rawText !== undefined ? res.rawText : (res.data !== undefined ? JSON.stringify(res.data) : '{}');
    let data;
    try {
      data = (res.data && typeof res.data === 'object') ? res.data : JSON.parse(raw || '{}');
    } catch (err) {
      this.lastFailure = { statusCode: res.statusCode, error: `Invalid JSON response: ${err.message}` };
      return [];
    }
    return DoverAdapter.parseJobs(data, cleanSlug, options);
  }
}

module.exports = { DoverAdapter };
