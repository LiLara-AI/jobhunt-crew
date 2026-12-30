'use strict';

/**
 * JobHunt Crew — Personio Public XML ATS Adapter
 * Public endpoint: GET https://{company}.jobs.personio.de/xml?language=en
 * Strictly linear O(N) XML extraction (zero ReDoS backtracking).
 *
 * @module lib/discovery/ats/personio
 */

const { BaseAtsAdapter, safeIsoDate } = require('./base-adapter');
const { normalizeJobUrl } = require('../../guardrails/dedup');
const { stripTagsLinear, decodeHtmlEntities } = require('./public-feeds');

function extractXmlTagLinear(block, tagName) {
  const open = `<${tagName}`;
  const close = `</${tagName}>`;
  const start = block.indexOf(open);
  if (start === -1) return '';
  const gt = block.indexOf('>', start + open.length);
  if (gt === -1) return '';
  const end = block.indexOf(close, gt + 1);
  if (end === -1) return '';
  let val = block.slice(gt + 1, end).trim();
  if (val.startsWith('<![CDATA[') && val.endsWith(']]>')) {
    val = val.slice(9, -3);
  }
  return decodeHtmlEntities(val).trim();
}

function splitPositionBlocksLinear(xml) {
  const src = String(xml || '');
  const blocks = [];
  let cursor = 0;
  const openTag = '<position>';
  const closeTag = '</position>';
  while (cursor < src.length) {
    const start = src.indexOf(openTag, cursor);
    if (start === -1) break;
    const end = src.indexOf(closeTag, start + openTag.length);
    if (end === -1) break;
    blocks.push(src.slice(start + openTag.length, end));
    cursor = end + closeTag.length;
  }
  return blocks;
}

class PersonioAdapter extends BaseAtsAdapter {
  constructor(options = {}) {
    super('personio', options);
  }

  static parseJobs(xmlOrData, tenant = 'company', options = {}) {
    const company = options.company || tenant;
    if (xmlOrData && typeof xmlOrData === 'object' && !Buffer.isBuffer(xmlOrData)) {
      const list = Array.isArray(xmlOrData.positions) ? xmlOrData.positions : (Array.isArray(xmlOrData) ? xmlOrData : []);
      return list.filter(p => p && p.name).map((p, idx) => {
        const id = String(p.id || idx);
        const location = String(p.office || p.location || '').trim();
        return {
          id: `personio-${tenant}-${id}`,
          requisitionId: id,
          title: String(p.name || '').trim(),
          company,
          url: normalizeJobUrl(p.url || `https://${tenant}.jobs.personio.de/job/${encodeURIComponent(id)}`),
          location,
          remoteStatus: /\bremote\b/i.test(`${location} ${p.name || ''}`) ? 'remote' : (/\bhybrid\b/i.test(location) ? 'hybrid' : (location ? 'onsite' : 'unknown')),
          department: p.department || null,
          compensation: null,
          postedAt: safeIsoDate(p.createdAt),
          description: stripTagsLinear(p.jobDescriptions || p.description || ''),
          rawPayload: p,
          source: 'personio'
        };
      });
    }

    const blocks = splitPositionBlocksLinear(String(xmlOrData || ''));
    return blocks.map((block, idx) => {
      const id = extractXmlTagLinear(block, 'id') || String(idx);
      const title = extractXmlTagLinear(block, 'name');
      const office = extractXmlTagLinear(block, 'office');
      const subcompany = extractXmlTagLinear(block, 'subcompany');
      const department = extractXmlTagLinear(block, 'department') || null;
      const createdAt = extractXmlTagLinear(block, 'createdAt');
      const descXml = extractXmlTagLinear(block, 'jobDescriptions');
      const description = stripTagsLinear(descXml);
      let remoteStatus = 'unknown';
      if (/\bremote\b/i.test(`${office} ${title}`)) remoteStatus = 'remote';
      else if (/\bhybrid\b/i.test(`${office} ${title}`)) remoteStatus = 'hybrid';
      else if (office) remoteStatus = 'onsite';
      return {
        id: `personio-${tenant}-${id}`,
        requisitionId: id,
        title,
        company: subcompany || company,
        url: normalizeJobUrl(`https://${tenant}.jobs.personio.de/job/${encodeURIComponent(id)}`),
        location: office,
        remoteStatus,
        department,
        compensation: null,
        postedAt: safeIsoDate(createdAt),
        description,
        rawPayload: { id, title, office, department, createdAt },
        source: 'personio'
      };
    }).filter(j => Boolean(j.title));
  }

  async fetchBoard(tenant, options = {}) {
    const cleanTenant = String(tenant || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(cleanTenant)) {
      throw new Error(`Invalid Personio tenant slug: "${tenant}"`);
    }
    const lang = options.language || 'en';
    const base = this.baseUrl || `https://${cleanTenant}.jobs.personio.de`;
    const res = await this.request(`${base}/xml?language=${encodeURIComponent(lang)}`, { method: 'GET', timeoutMs: options.timeoutMs || 10000 });
    if (!res || res.statusCode < 200 || res.statusCode >= 300) {
      this.lastFailure = { statusCode: res ? res.statusCode : 0, error: `HTTP ${res ? res.statusCode : 'ERR'}` };
      return [];
    }
    const raw = res.rawText !== undefined ? res.rawText : (res.data !== undefined ? String(res.data) : '');
    return PersonioAdapter.parseJobs(raw, cleanTenant, options);
  }
}

module.exports = { PersonioAdapter, splitPositionBlocksLinear, extractXmlTagLinear };
