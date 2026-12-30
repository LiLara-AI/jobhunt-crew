'use strict';

/**
 * JobHunt Crew — Pinpoint Public ATS Adapter
 * Public endpoint: GET https://{tenant}.pinpointhq.com/postings.json
 *
 * @module lib/discovery/ats/pinpoint
 */

const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { stripTagsLinear } = require('./public-feeds');

class PinpointAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('pinpoint', options);
  }

  static parseJobs(data, tenant = 'company', options = {}) {
    const rows = Array.isArray(data && data.data) ? data.data : (Array.isArray(data) ? data : []);
    const company = options.company || tenant;

    return rows
      .filter(p => p && typeof p === 'object' && (p.title || p.url))
      .map((p, idx) => {
        const id = String(p.id || idx);
        const locationObj = p.location && typeof p.location === 'object' ? p.location : null;
        const location = locationObj
          ? [locationObj.city, locationObj.province, locationObj.country].filter(Boolean).join(', ')
          : String(p.location || p.city || '').trim();
        const workplace = String(p.workplace_type || '').toLowerCase();
        let remoteStatus = 'unknown';
        if (workplace === 'remote' || /\bremote\b/i.test(`${location} ${p.title || ''}`)) remoteStatus = 'remote';
        else if (workplace === 'hybrid' || /\bhybrid\b/i.test(`${location} ${p.title || ''}`)) remoteStatus = 'hybrid';
        else if (location) remoteStatus = 'onsite';

        const comp = (p.compensation_minimum || p.compensation_maximum)
          ? { min: p.compensation_minimum || null, max: p.compensation_maximum || null, currency: p.compensation_currency || null }
          : (p.compensation || null);

        return {
          id: `pinpoint-${tenant}-${id}`,
          requisitionId: String(p.requisition_code || id),
          title: String(p.title || '').trim(),
          company: String(p.company_name || company).trim(),
          url: normalizeJobUrl(p.url || `https://${tenant}.pinpointhq.com/en/postings/${encodeURIComponent(id)}`),
          location,
          remoteStatus,
          department: (p.job && p.job.department && p.job.department.name) || p.department || null,
          compensation: comp,
          postedAt: safeIsoDate(p.created_at || p.published_at),
          description: stripTagsLinear(p.description || ''),
          rawPayload: p,
          source: 'pinpoint'
        };
      });
  }

  async fetchBoard(tenant, options = {}) {
    const cleanTenant = String(tenant || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(cleanTenant)) {
      throw new Error(`Invalid Pinpoint tenant slug: "${tenant}"`);
    }
    const base = this.baseUrl || `https://${cleanTenant}.pinpointhq.com`;
    const res = await this.request(`${base}/postings.json`, { method: 'GET', timeoutMs: options.timeoutMs || 10000 });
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
    return PinpointAdapter.parseJobs(data, cleanTenant, options);
  }
}

module.exports = { PinpointAdapter };
