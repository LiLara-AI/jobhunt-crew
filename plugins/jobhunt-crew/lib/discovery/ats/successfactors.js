'use strict';

/**
 * JobHunt Crew — SAP SuccessFactors Public Career Site Adapter
 *
 * Parses public SuccessFactors OData / JSON / XML career feeds without
 * authentication or browser scraping.
 *
 * @module lib/discovery/ats/successfactors
 */

const { BaseAtsAdapter } = require('./base-adapter');

class SuccessFactorsAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('successfactors', options);
  }

  async fetchBoard(company, options = {}) {
    const cleanCompany = String(company || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(cleanCompany)) {
      throw new Error(`Invalid SuccessFactors company/host identifier: "${cleanCompany}"`);
    }
    const rawHost = options.host ? String(options.host).trim() : (cleanCompany.includes('.') ? cleanCompany : `careers.${cleanCompany}.com`);
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(rawHost)) {
      throw new Error(`Invalid SuccessFactors host: "${rawHost}"`);
    }
    const baseUrl = this.baseUrl || `https://${rawHost}`;
    const url = `${baseUrl}/talentcommunity/apply/odata/v2/JobRequisition?$format=json&$top=${Number(options.limit || 100)}`;
    const res = await this.fetchJson(url, options);
    if (!res) return [];
    return SuccessFactorsAdapter.parseJobs(res, cleanCompany, { host: rawHost });
  }

  static parseJobs(data, company = 'enterprise', options = {}) {
    if (!data) return [];
    const results = (data.d && Array.isArray(data.d.results))
      ? data.d.results
      : (Array.isArray(data.jobs) ? data.jobs : (Array.isArray(data) ? data : []));
    const host = options.host || `careers.${company}.com`;
    const adapter = new SuccessFactorsAdapter();
    return results.map(item => {
      const id = String(item.jobReqId || item.id || '').trim();
      const title = String(item.jobTitle || item.title || '').trim();
      if (!title) return null;
      const location = [item.city, item.country, item.location].filter(Boolean).join(', ') || 'Unknown';
      const url = item.jobUrl || item.url || (id ? `https://${host}/job/${encodeURIComponent(id)}` : `https://${host}/search`);
      const description = String(item.externalJobDescription || item.jobDescription || item.description || '').trim();
      const deadlineAt = item.closeDate || item.applicationDeadline || item.deadlineAt || undefined;
      const status = item.status || item.jobReqStatus || item.reqStatus || undefined;
      return adapter.normalizeJob({
        id: id ? `sf_${company}_${id}` : undefined,
        requisitionId: id || null,
        title,
        company: item.companyName || company,
        location,
        url,
        description,
        deadlineAt,
        ...(status !== undefined ? { status } : {}),
        ...(typeof item.isOpen === 'boolean' ? { isOpen: item.isOpen } : {}),
        ...(item.explicitlyClosed === true ? { explicitlyClosed: true } : {}),
        postedAt: item.postedDate || item.createdDate || undefined,
        rawPayload: item
      });
    }).filter(Boolean);
  }
}

module.exports = { SuccessFactorsAdapter };
