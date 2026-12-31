'use strict';

/**
 * JobHunt Crew — Signed Compressed Sharded Company ATS Index
 *
 * Loads region/ATS `.json.gz` shards with SHA-256 checksum & optional Ed25519
 * manifest signature verification (zero query telemetry, offline-cached).
 * Tampered or unsigned shards are rejected while keeping the last valid cache.
 *
 * @module lib/discovery/company-index
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const DEFAULT_SHARDS_DIR = path.join(__dirname, 'data', 'index-shards');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalManifestPayload(manifest) {
  const clone = { ...manifest };
  delete clone.signature;
  const sortObj = v => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sortObj);
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortObj(v[k]);
    return out;
  };
  return JSON.stringify(sortObj(clone));
}

function signIndexManifest(manifest, privateKeyPem) {
  const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
  const sig = crypto.sign(null, payload, privateKeyPem).toString('base64');
  return { ...manifest, signature: sig };
}

function verifyIndexManifestSignature(manifest, publicKeyPem) {
  if (!manifest || typeof manifest !== 'object') return { ok: false, reason: 'invalid_manifest' };
  if (!publicKeyPem) return { ok: true, signed: false };
  if (!manifest.signature || typeof manifest.signature !== 'string') {
    return { ok: false, reason: 'missing_signature' };
  }
  try {
    const payload = Buffer.from(canonicalManifestPayload(manifest), 'utf8');
    const sigBuf = Buffer.from(manifest.signature, 'base64');
    const valid = crypto.verify(null, payload, publicKeyPem, sigBuf);
    return valid ? { ok: true, signed: true } : { ok: false, reason: 'bad_signature' };
  } catch (err) {
    return { ok: false, reason: `verify_error:${err.message}` };
  }
}

function verifyShardIntegrity(shardDir, options = {}) {
  const isDefaultDir = !shardDir || path.resolve(shardDir) === path.resolve(DEFAULT_SHARDS_DIR);
  const dir = path.resolve(shardDir || DEFAULT_SHARDS_DIR);
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: 'manifest_missing', dir, shards: [] };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  let pubKeyPem = options.publicKeyPem || null;
  if (!pubKeyPem) {
    const pinnedPath = path.join(dir, 'public-key.pem');
    if (fs.existsSync(pinnedPath)) {
      pubKeyPem = fs.readFileSync(pinnedPath, 'utf8');
    } else if (isDefaultDir && options.allowUnsigned !== true) {
      return { ok: false, reason: 'missing_public_key', dir, shards: [] };
    }
  }
  const sigRes = verifyIndexManifestSignature(manifest, pubKeyPem);
  if (!sigRes.ok) {
    return { ok: false, reason: sigRes.reason, dir, shards: [] };
  }

  const results = [];
  let allOk = true;
  for (const shard of (manifest.shards || [])) {
    // Reject manifest path traversal outside shard directory
    if (!shard || typeof shard.file !== 'string' || !shard.file || path.basename(shard.file) !== shard.file || shard.file.includes('..') || shard.file.includes('/') || shard.file.includes('\\')) {
      allOk = false;
      results.push({ file: String((shard && shard.file) || ''), ok: false, reason: 'invalid_shard_path' });
      continue;
    }
    const shardPath = path.join(dir, shard.file);
    if (!fs.existsSync(shardPath)) {
      allOk = false;
      results.push({ file: shard.file, ok: false, reason: 'missing' });
      continue;
    }
    const raw = fs.readFileSync(shardPath);
    const actualSha = sha256Buffer(raw);
    if (actualSha !== shard.sha256) {
      allOk = false;
      results.push({ file: shard.file, ok: false, reason: 'sha256_mismatch', expected: shard.sha256, actual: actualSha });
      continue;
    }
    results.push({ file: shard.file, ok: true, region: shard.region, count: shard.count });
  }
  const firstErr = results.find(r => !r.ok);
  return {
    ok: allOk,
    reason: allOk ? null : (firstErr && firstErr.reason ? firstErr.reason : 'shard_failed'),
    dir,
    version: manifest.version || '1.0',
    totalCompanies: manifest.totalCompanies || 0,
    gccCompanies: manifest.gccCompanies || 0,
    generatedAt: manifest.generatedAt || null,
    signed: sigRes.signed,
    shards: results
  };
}

function loadCompanyIndex(options = {}) {
  const dir = path.resolve(options.shardDir || DEFAULT_SHARDS_DIR);
  const verified = verifyShardIntegrity(dir, options);
  if (!verified.ok) {
    throw new Error(`INDEX_INTEGRITY_FAILED: ${verified.reason || 'shard checksum mismatch'}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const records = [];
  for (const shard of (manifest.shards || [])) {
    if (!shard || typeof shard.file !== 'string' || path.basename(shard.file) !== shard.file || shard.file.includes('..')) {
      throw new Error(`INDEX_INTEGRITY_FAILED: invalid_shard_path`);
    }
    const raw = fs.readFileSync(path.join(dir, shard.file));
    const jsonText = shard.file.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    const parsed = JSON.parse(jsonText);
    if (Array.isArray(parsed.companies)) {
      records.push(...parsed.companies);
    }
  }
  return { manifest, companies: records };
}

/**
 * Loads the company index and caches a verified last-good snapshot inside workspace `.crew/`.
 * If a refreshed shard fails integrity verification, falls back to the last valid cache.
 */
function loadCompanyIndexWithFallback(options = {}) {
  const cachePath = options.workspaceDir
    ? path.join(options.workspaceDir, '.crew', 'index-last-good.json')
    : null;
  try {
    const loaded = loadCompanyIndex(options);
    if (cachePath) {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify({
        cachedAt: new Date().toISOString(),
        version: loaded.manifest.version,
        totalCompanies: loaded.companies.length,
        manifest: loaded.manifest,
        companies: loaded.companies
      }, null, 2) + '\n', 'utf8');
    }
    return { ...loaded, fromFallback: false };
  } catch (err) {
    if (cachePath && fs.existsSync(cachePath)) {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      return {
        manifest: cached.manifest,
        companies: Array.isArray(cached.companies) ? cached.companies : [],
        fromFallback: true,
        fallbackReason: err.message
      };
    }
    throw err;
  }
}

function queryCompanyIndex(filters = {}, options = {}) {
  const { companies } = loadCompanyIndex(options);
  const region = filters.region ? String(filters.region).trim().toUpperCase() : '';
  const ats = filters.ats ? String(filters.ats).trim().toLowerCase() : '';
  const sector = filters.sector ? String(filters.sector).trim().toLowerCase() : '';
  const q = filters.query ? String(filters.query).trim().toLowerCase() : '';
  const limit = Number(filters.limit || 0);

  let out = companies;
  if (region) out = out.filter(c => String(c.region || '').toUpperCase() === region);
  if (ats) out = out.filter(c => String(c.ats || '').toLowerCase() === ats);
  if (sector) out = out.filter(c => String(c.sector || '').toLowerCase().includes(sector));
  if (q) out = out.filter(c => `${c.name || ''} ${c.slug || ''} ${c.sector || ''}`.toLowerCase().includes(q));
  if (limit > 0) out = out.slice(0, limit);
  return out;
}

module.exports = {
  DEFAULT_SHARDS_DIR,
  sha256Buffer,
  signIndexManifest,
  verifyIndexManifestSignature,
  verifyShardIntegrity,
  loadCompanyIndex,
  loadCompanyIndexWithFallback,
  queryCompanyIndex
};
