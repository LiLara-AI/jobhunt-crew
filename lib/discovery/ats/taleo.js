'use strict';

/**
 * JobHunt Crew — Oracle Taleo Public Requisition Search Adapter
 *
 * Parses public Taleo Enterprise / Business Edition requisition JSON feeds.
 *
 * @module lib/discovery/ats/taleo
 */

const { BaseAtsAdapter } = require('./base-adapter');

class TaleoAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('taleo', options);
  }

  async fetchBoard(tenant, options = {}) {
    const cleanTenant = String(tenant || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(cleanTenant)) {
      throw new Error(`Invalid Taleo tenant identifier: "${cleanTenant}"`);
    }
    const host = options.host ? String(options.host).trim() : (cleanTenant.includes('.') ? cleanTenant : `${cleanTenant}.taleo.net`);
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(host)) {
      throw new Error(`Invalid Taleo host: "${host}"`);
    }
    const baseUrl = this.baseUrl || `https://${host}`;
    const url = `${baseUrl}/careersection/rest/jobboard/searchjobs?lang=en&portal=${encodeURIComponent(options.site || '101430233')}`;
    const res = await this.fetchJson(url, options);
    if (!res) return [];
    return TaleoAdapter.parseJobs(res, cleanTenant, { host });
  }

  static parseJobs(data, tenant = 'enterprise', options = {}) {
    if (!data) return [];
    const list = Array.isArray(data.requisitionList)
      ? data.requisitionList
      : (Array.isArray(data.jobs) ? data.jobs : (Array.isArray(data) ? data : []));
    const host = options.host || `${tenant}.taleo.net`;
    const adapter = new TaleoAdapter();
    return list.map(item => {
      const col = Array.isArray(item.column) ? item.column : null;
      const id = String(item.contestNo || item.jobId || item.id || '').trim();
      const title = String(item.title || (col && col[0]) || '').trim();
      if (!title) return null;
      const location = String(item.location || (col && col[1]) || 'Unknown').trim();
      const url = item.url || (id ? `https://${host}/careersection/jobdetail.ftl?job=${encodeURIComponent(id)}` : `https://${host}/careersection/`);
      return adapter.normalizeJob({
        id: id ? `taleo_${tenant}_${id}` : undefined,
        requisitionId: id || null,
        title,
        company: item.organization || item.company || tenant,
        location,
        url,
        description: String(item.description || item.summary || '').trim(),
        deadlineAt: item.unpostingDate || item.closingDate || item.deadlineAt || undefined,
        postedAt: item.postingDate || (col && col[2]) || undefined,
        rawPayload: item
      });
    }).filter(Boolean);
  }
}

module.exports = { TaleoAdapter };
