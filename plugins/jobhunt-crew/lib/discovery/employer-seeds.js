'use strict';

/**
 * JobHunt Crew — Offline Employer Seed Picker & Shareable Seed-Pack Interchange
 *
 * Zero-token offline search across 120+ curated public ATS company board slugs.
 * Optional live verification reuses `safeFetchPublicUrl()`.
 * Shareable seed packs are strictly schema- and SSRF-validated (zero telemetry).
 *
 * @module lib/discovery/employer-seeds
 */

const fs = require('fs');
const path = require('path');
const { safeFetchPublicUrl, validatePublicUrl } = require('./portal-discovery');

const ALLOWED_ATS = new Set([
  'greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'workday', 'oracle'
]);

let SEEDS_CACHE = null;

function loadEmployerSeeds() {
  if (!SEEDS_CACHE) {
    const file = path.join(__dirname, 'data', 'employer-seeds.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    SEEDS_CACHE = Array.isArray(parsed && parsed.seeds) ? parsed.seeds : [];
  }
  return SEEDS_CACHE.map(s => ({ ...s }));
}

const ATS_HOST_PATTERNS = Object.freeze({
  greenhouse: /(?:^|\.)greenhouse\.io$/i,
  lever: /(?:^|\.)lever\.co$/i,
  ashby: /(?:^|\.)ashbyhq\.com$/i,
  workable: /(?:^|\.)workable\.com$/i,
  smartrecruiters: /(?:^|\.)smartrecruiters\.com$/i,
  workday: /(?:^|\.)myworkdayjobs\.com$/i,
  oracle: /(?:^|\.)oraclecloud\.com$/i
});

function validateSeedRecord(seed) {
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) {
    throw new Error('SEED_INVALID: Seed record must be a plain object.');
  }
  const name = String(seed.name || '').trim();
  const region = String(seed.region || '').trim().toUpperCase();
  const sector = String(seed.sector || '').trim();
  const ats = String(seed.ats || '').trim().toLowerCase();
  const slug = String(seed.slug || '').trim();
  const urlStr = String(seed.url || '').trim();

  if (!name) throw new Error('SEED_INVALID: Seed "name" is required.');
  if (!region || !/^[A-Z0-9_-]{2,12}$/.test(region)) {
    throw new Error(`SEED_INVALID: Seed "region" is invalid for "${name}".`);
  }
  if (!sector) throw new Error(`SEED_INVALID: Seed "sector" is required for "${name}".`);
  if (!ALLOWED_ATS.has(ats)) {
    throw new Error(`SEED_INVALID: Unsupported ATS "${ats}" for "${name}".`);
  }
  if (!slug || !/^[A-Za-z0-9._-]{1,100}$/.test(slug)) {
    throw new Error(`SEED_INVALID: Invalid slug "${slug}" for "${name}".`);
  }
  // SSRF validation + https://-only + host-matches-ATS verification on every seed URL
  const parsedUrl = validatePublicUrl(urlStr);
  if (parsedUrl.protocol !== 'https:') {
    throw new Error(`SEED_INVALID: Seed URL must use https:// for "${name}".`);
  }
  const hostRe = ATS_HOST_PATTERNS[ats];
  if (!hostRe || !hostRe.test(parsedUrl.hostname)) {
    throw new Error(`SEED_INVALID: Seed URL host "${parsedUrl.hostname}" does not match declared ATS "${ats}" for "${name}".`);
  }
  const safeUrl = parsedUrl.toString();

  return {
    name,
    region,
    sector,
    ats,
    slug,
    url: safeUrl,
    verifiedAt: typeof seed.verifiedAt === 'string' && seed.verifiedAt.trim() ? seed.verifiedAt.trim() : null
  };
}

/**
 * Zero-token offline search across curated employer seeds.
 *
 * @param {Object} [filters={}]
 * @returns {Array<Object>}
 */
function pickEmployerSeeds(filters = {}) {
  const { query, region, ats, sector, limit } = filters;
  const q = query ? String(query).trim().toLowerCase() : '';
  const reg = region ? String(region).trim().toUpperCase() : '';
  const atsNorm = ats ? String(ats).trim().toLowerCase() : '';
  const sec = sector ? String(sector).trim().toLowerCase() : '';

  let results = loadEmployerSeeds();
  if (q) {
    results = results.filter(s =>
      s.name.toLowerCase().includes(q) ||
      s.slug.toLowerCase().includes(q) ||
      s.sector.toLowerCase().includes(q) ||
      s.region.toLowerCase().includes(q)
    );
  }
  if (reg) {
    results = results.filter(s => s.region.toUpperCase() === reg);
  }
  if (atsNorm) {
    results = results.filter(s => s.ats.toLowerCase() === atsNorm);
  }
  if (sec) {
    results = results.filter(s => s.sector.toLowerCase().includes(sec));
  }
  const cap = typeof limit === 'number' && limit > 0 ? Math.floor(limit) : 0;
  return cap > 0 ? results.slice(0, cap) : results;
}

/**
 * Optional SSRF-safe live check for a single employer seed.
 * Reuses `safeFetchPublicUrl()`. Never throws on 403/429/timeout.
 */
async function verifyEmployerSeed(seed, options = {}) {
  const valid = validateSeedRecord(seed);
  const nowIso = new Date().toISOString();
  try {
    const res = await safeFetchPublicUrl(valid.url, options);
    const code = Number(res.statusCode || 0);
    const live = code >= 200 && code < 400;
    return {
      ...valid,
      reachable: live,
      httpStatus: code,
      verifiedAt: live ? nowIso : valid.verifiedAt,
      status: live ? 'verified' : (code === 404 || code === 410 ? 'not_found' : 'unknown')
    };
  } catch (err) {
    return {
      ...valid,
      reachable: null,
      httpStatus: null,
      verifiedAt: valid.verifiedAt,
      status: 'unknown',
      error: err && err.message ? err.message : 'Verification request failed'
    };
  }
}

/**
 * Exports a clean, zero-telemetry shareable JSON seed pack.
 */
function exportSeedPack(seeds = []) {
  const list = Array.isArray(seeds) ? seeds : [];
  const validated = list.map(validateSeedRecord);
  return {
    schema: 'jobhunt-crew-seed-pack-v1',
    version: 1,
    exportedAt: new Date().toISOString(),
    count: validated.length,
    seeds: validated
  };
}

/**
 * Imports and strictly schema- + SSRF-validates a shareable JSON seed pack.
 */
function importSeedPack(pack) {
  const parsed = typeof pack === 'string' ? JSON.parse(pack) : pack;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('SEED_PACK_INVALID: Seed pack must be a JSON object.');
  }
  if (parsed.schema && parsed.schema !== 'jobhunt-crew-seed-pack-v1') {
    throw new Error(`SEED_PACK_INVALID: Unsupported schema "${parsed.schema}".`);
  }
  if (!Array.isArray(parsed.seeds)) {
    throw new Error('SEED_PACK_INVALID: Seed pack must contain a "seeds" array.');
  }
  const seen = new Set();
  const validated = [];
  for (const raw of parsed.seeds) {
    const clean = validateSeedRecord(raw);
    const key = `${clean.ats}:${clean.slug.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    validated.push(clean);
  }
  return {
    schema: 'jobhunt-crew-seed-pack-v1',
    count: validated.length,
    seeds: validated
  };
}

module.exports = {
  ALLOWED_ATS,
  loadEmployerSeeds,
  validateSeedRecord,
  pickEmployerSeeds,
  verifyEmployerSeed,
  exportSeedPack,
  importSeedPack
};
