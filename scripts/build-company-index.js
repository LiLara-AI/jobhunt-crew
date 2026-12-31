#!/usr/bin/env node
'use strict';

/**
 * JobHunt Crew — Compressed Sharded Company ATS Index Builder
 *
 * Compiles verified employer seed records into region-sharded `.json.gz` files
 * with SHA-256 digests and an optional Ed25519 signature in `manifest.json`.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { loadEmployerSeeds } = require('../lib/discovery/employer-seeds');
const { DEFAULT_SHARDS_DIR, sha256Buffer, signIndexManifest } = require('../lib/discovery/company-index');

const GCC_REGIONS = new Set(['SA', 'AE', 'QA', 'KW', 'BH', 'OM', 'KSA', 'UAE', 'GCC']);

function bucketRegion(reg) {
  const r = String(reg || '').toUpperCase();
  if (GCC_REGIONS.has(r)) return 'gcc';
  if (r === 'US' || r === 'CA' || r === 'NA') return 'us';
  if (r === 'EU' || r === 'UK' || r === 'GB' || r === 'DE' || r === 'FR' || r === 'NL' || r === 'SE' || r === 'IE') return 'eu';
  return 'global';
}

function buildCompanyIndex({ outDir = DEFAULT_SHARDS_DIR, privateKeyPem = null } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const seeds = loadEmployerSeeds();
  const buckets = new Map();

  for (const s of seeds) {
    const bucket = bucketRegion(s.region);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push({
      name: s.name,
      region: s.region,
      sector: s.sector,
      ats: s.ats,
      slug: s.slug,
      url: s.url,
      verifiedAt: s.verifiedAt || null
    });
  }

  const shards = [];
  let totalCompanies = 0;
  let gccCompanies = 0;
  for (const bucket of [...buckets.keys()].sort()) {
    const list = buckets.get(bucket).sort((a, b) => a.name.localeCompare(b.name));
    const file = `companies-${bucket}.json.gz`;
    const payload = JSON.stringify({ region: bucket, count: list.length, companies: list });
    const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 9 });
    // Stabilize gzip header mtime (bytes 4..7) for bit-for-bit reproducible builds
    gz.writeUInt32LE(0, 4);
    fs.writeFileSync(path.join(outDir, file), gz);
    shards.push({
      file,
      region: bucket,
      count: list.length,
      bytes: gz.length,
      sha256: sha256Buffer(gz)
    });
    totalCompanies += list.length;
    if (bucket === 'gcc') gccCompanies += list.length;
  }

  let manifest = {
    schemaVersion: '1.0',
    version: '0.8.0',
    generatedAt: '2026-12-31T00:00:00.000Z',
    totalCompanies,
    gccCompanies,
    shards
  };
  if (privateKeyPem) {
    manifest = signIndexManifest(manifest, privateKeyPem);
  }
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

if (require.main === module) {
  const m = buildCompanyIndex();
  console.log(`[index-builder] Built ${m.shards.length} shard(s): ${m.totalCompanies} companies (${m.gccCompanies} GCC)`);
}

module.exports = { buildCompanyIndex, bucketRegion };
