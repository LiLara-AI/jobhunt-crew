'use strict';

/**
 * JobHunt Crew — iCIMS Public Career Portal Adapter
 *
 * Parses public iCIMS JSON / embedded career search responses.
 *
 * @module lib/discovery/ats/icims
 */

const { BaseAtsAdapter } = require('./base-adapter');

class IcimsAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('icims', options);
  }

  async fetchBoard(tenant, options = {}) {
    const cleanTenant = String(tenant || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(cleanTenant)) {
      throw new Error(`Invalid iCIMS tenant identifier: "${cleanTenant}"`);
    }
    const baseUrl = this.baseUrl || `https://careers-${cleanTenant}.icims.com`;
    const url = `${baseUrl}/jobs/search?ss=1&in_iframe=1&mode=job&format=json`;
    const res = await this.fetchJson(url, options);
    if (!res) return [];
    return IcimsAdapter.parseJobs(res, cleanTenant, { baseUrl });
  }

  static parseJobs(data, tenant = 'enterprise', options = {}) {
    if (!data) return [];
    const list = Array.isArray(data.jobs) ? data.jobs : (Array.isArray(data.results) ? data.results : (Array.isArray(data) ? data : []));
    const baseUrl = options.baseUrl || `https://careers-${tenant}.icims.com`;
    const adapter = new IcimsAdapter();
    return list.map(entry => {
      const item = entry.data || entry;
      const id = String(item.req_id || item.id || item.jobId || '').trim();
      const title = String(item.title || item.jobTitle || '').trim();
      if (!title) return null;
      const locParts = [item.city, item.state, item.country].filter(Boolean);
      const location = item.location_name || item.location || (locParts.length ? locParts.join(', ') : 'Unknown');
      const url = item.apply_url || item.canonical_url || item.url || (id ? `${baseUrl}/jobs/${encodeURIComponent(id)}/job` : `${baseUrl}/jobs/search`);
      return adapter.normalizeJob({
        id: id ? `icims_${tenant}_${id}` : undefined,
        requisitionId: id || null,
        title,
        company: item.company || item.hiring_organization || tenant,
        location,
        url,
        description: String(item.description || item.responsibilities || '').trim(),
        deadlineAt: item.closing_date || item.validThrough || item.deadlineAt || undefined,
        postedAt: item.posted_date || item.create_date || undefined,
        rawPayload: item
      });
    }).filter(Boolean);
  }
}

module.exports = { IcimsAdapter };
