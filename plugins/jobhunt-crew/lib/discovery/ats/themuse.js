'use strict';

/**
 * JobHunt Crew — The Muse Public Jobs API Adapter (v0.7.0 F6)
 * Public zero-auth endpoint: GET https://www.themuse.com/api/public/jobs?page=1
 *
 * @module lib/discovery/ats/themuse
 */

const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { stripTagsLinear } = require('./public-feeds');

class TheMuseAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('themuse', options);
    this.defaultBaseUrl = 'https://www.themuse.com';
  }

  static parseJobs(data, options = {}) {
    const rows = Array.isArray(data && data.results) ? data.results : (Array.isArray(data) ? data : []);
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 50;
    return rows
      .filter(p => p && typeof p === 'object' && (p.name || p.title))
      .slice(0, limit)
      .map((p, idx) => {
        const id = String(p.id || idx);
        const locs = Array.isArray(p.locations)
          ? p.locations.map(l => (typeof l === 'string' ? l : l.name)).filter(Boolean).join(' / ')
          : String(p.location || '').trim();
        let remoteStatus = 'unknown';
        if (/\b(?:remote|flexible)\b/i.test(`${locs} ${p.name || ''}`)) remoteStatus = 'remote';
        else if (/\bhybrid\b/i.test(`${locs} ${p.name || ''}`)) remoteStatus = 'hybrid';
        else if (locs) remoteStatus = 'onsite';
        const companyName = (p.company && p.company.name) || options.company || 'Unknown';
        const categories = Array.isArray(p.categories) ? p.categories.map(c => c.name).filter(Boolean).join(', ') : null;
        return {
          id: `themuse-${id}`,
          requisitionId: id,
          title: String(p.name || p.title || '').trim(),
          company: String(companyName).trim(),
          url: normalizeJobUrl((p.refs && p.refs.landing_page) || p.url || `https://www.themuse.com/jobs/${encodeURIComponent(id)}`),
          location: locs || 'Remote',
          remoteStatus,
          department: categories || null,
          compensation: null,
          postedAt: safeIsoDate(p.publication_date || p.postedAt),
          deadlineAt: safeIsoDate(p.closing_date || p.deadline_at),
          ...(p.status !== undefined && p.status !== null && String(p.status).trim() !== '' ? { status: String(p.status).trim() } : {}),
          ...(typeof p.isOpen === 'boolean' ? { isOpen: p.isOpen } : {}),
          ...(p.explicitlyClosed === true ? { explicitlyClosed: true } : {}),
          description: stripTagsLinear(p.contents || p.description || ''),
          rawPayload: p,
          source: 'themuse'
        };
      });
  }

  async fetchBoard(target = {}, options = {}) {
    const base = this.baseUrl || this.defaultBaseUrl;
    const page = Number(options.page || (target && target.page) || 1);
    const company = typeof target === 'string' ? target : (options.company || (target && target.company) || '');
    const qs = new URLSearchParams({ page: String(Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1) });
    if (company) qs.set('company', String(company));
    const res = await this.request(`${base}/api/public/jobs?${qs.toString()}`, {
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
    return TheMuseAdapter.parseJobs(data, options);
  }
}

module.exports = { TheMuseAdapter };
