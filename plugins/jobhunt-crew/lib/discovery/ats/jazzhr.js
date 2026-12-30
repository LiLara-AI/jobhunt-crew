'use strict';

/**
 * JobHunt Crew — JazzHR Public Feed Adapter (v0.7.0 F6)
 * Public endpoint: GET https://{tenant}.applytojob.com/apply/feed (JSON/XML board fallback)
 *
 * @module lib/discovery/ats/jazzhr
 */

const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { stripTagsLinear } = require('./public-feeds');

class JazzHrAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('jazzhr', options);
  }

  static parseJobs(data, tenant = 'company', options = {}) {
    const rows = Array.isArray(data) ? data : (Array.isArray(data && data.jobs) ? data.jobs : []);
    const company = options.company || tenant;
    return rows
      .filter(p => p && typeof p === 'object' && (p.title || p.name))
      .map((p, idx) => {
        const id = String(p.id || p.board_code || idx);
        const location = [p.city, p.state, p.country_id].filter(Boolean).join(', ') || String(p.location || '').trim() || 'Unknown';
        let remoteStatus = 'unknown';
        if (/\bremote\b/i.test(`${location} ${p.title || ''}`)) remoteStatus = 'remote';
        else if (/\bhybrid\b/i.test(`${location} ${p.title || ''}`)) remoteStatus = 'hybrid';
        else if (location !== 'Unknown') remoteStatus = 'onsite';
        return {
          id: `jazzhr-${tenant}-${id}`,
          requisitionId: id,
          title: String(p.title || p.name || '').trim(),
          company: String(p.company || company).trim(),
          url: normalizeJobUrl(p.apply_url || p.url || `https://${tenant}.applytojob.com/apply/${encodeURIComponent(id)}`),
          location,
          remoteStatus,
          department: p.department || null,
          compensation: p.compensation || null,
          postedAt: safeIsoDate(p.original_open_date || p.posted_at || p.created_at),
          deadlineAt: safeIsoDate(p.closing_date || p.deadline_at),
          description: stripTagsLinear(p.description || ''),
          rawPayload: p,
          source: 'jazzhr'
        };
      });
  }

  async fetchBoard(tenant, options = {}) {
    const cleanTenant = String(tenant || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(cleanTenant)) {
      throw new Error(`Invalid JazzHR tenant slug: "${tenant}"`);
    }
    const base = this.baseUrl || `https://${cleanTenant}.applytojob.com`;
    const res = await this.request(`${base}/apply/jobs.json`, {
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
    return JazzHrAdapter.parseJobs(data, cleanTenant, options);
  }
}

module.exports = { JazzHrAdapter };
