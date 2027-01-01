#!/usr/bin/env node
'use strict';

/**
 * Rebuilds the packed reference data next to this file from its open sources.
 * Maintainers run it by hand; the engine only reads the results.
 *
 *   node lib/discovery/data/refresh.js cities   <cities15000.txt> <NUTS_AT_2021.csv> <district-points.csv>
 *   node lib/discovery/data/refresh.js points   <district-points.csv>     (only the district positions)
 *   node lib/discovery/data/refresh.js titles   <esco.jsonl>
 *   node lib/discovery/data/refresh.js boards   <folder with crawl-*.jsonl>
 *
 * district-points.csv has the columns code,lat,lon,names (names joined by "|"): every Wikidata item with a
 * five-letter NUTS code (P605), its position (P625) and its labels.
 *
 * Sources and licences are listed in NOTICE, section 3.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const pack = (name, value) => {
  const file = path.join(__dirname, name);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(value), 'utf8'), { level: 9 });
  gz.writeUInt32LE(0, 4); // stable header time, so the same input gives the same file
  fs.writeFileSync(file, gz);
  console.log(`${name}: ${gz.length} bytes`);
};

const ARABIC_COUNTRIES = new Set(['SA', 'AE', 'QA', 'KW', 'BH', 'OM', 'EG', 'JO', 'LB', 'IQ', 'SY', 'YE', 'PS', 'MA', 'DZ', 'TN', 'LY', 'SD', 'MR']);

/** GeoNames columns: 1 name, 2 ascii, 3 alternates, 4 and 5 position, 7 feature, 8 country, 10 region, 14 population. */
function cities(geoFile, nutsFile, pointsFile) {
  const { fold } = require('../places');
  const rows = fs.readFileSync(geoFile, 'utf8').split('\n').map(l => l.split('\t')).filter(c => c.length > 14 && c[7] !== 'PPLX');
  rows.sort((a, b) => Number(b[14]) - Number(a[14]));
  const out = [];
  for (const c of rows) {
    const population = Number(c[14]);
    const names = new Set([fold(c[1]), fold(c[2])]);
    for (const alt of c[3].split(',')) {
      const isArabic = /^[\u0600-\u06ff\s]+$/.test(alt) && ARABIC_COUNTRIES.has(c[8]);
      const isLatin = population >= 200000 && /^[\p{Script=Latin}\s'.-]{4,}$/u.test(alt);
      if (isArabic || isLatin) names.add(fold(alt));
    }
    names.delete('');
    out.push([c[8], ['US', 'CA', 'AU'].includes(c[8]) ? c[10] : '', c[1], [...names].join('|'), Math.round(c[4] * 10) / 10, Math.round(c[5] * 10) / 10]);
  }
  const nuts = {};
  for (const line of fs.readFileSync(nutsFile, 'utf8').trim().split('\n').slice(1)) {
    const m = line.match(/^(\w\w),(\w+),("(?:[^"]|"")*"|[^,]*),/);
    if (m && m[2].length === 5) nuts[m[2]] = m[3].replace(/^"|"$/g, '').split('/')[0].trim();
  }
  pack('cities.json.gz', { cities: out, nuts, nutsAt: districtPoints(nuts, pointsFile) });
}

/** Middle of each district. Many items still carry an older code, so the name inside the same country comes first. */
function districtPoints(nuts, pointsFile) {
  const { fold } = require('../places');
  const plain = s => fold(s).replace(/\b(?:podregion|departement|department|province|provincia|judetul|judet|county|landkreis|kreisfreie stadt|regional unit|of|de|du|la|le|region|zupanija)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const byCode = {};
  const byName = {};
  for (const line of fs.readFileSync(pointsFile, 'utf8').trim().split(/\r?\n/).slice(1)) {
    const m = line.match(/^(\w{5}),([^,]+),([^,]+),"?(.*?)"?$/);
    if (!m) continue;
    const at = [Math.round(m[2] * 10) / 10, Math.round(m[3] * 10) / 10];
    byCode[m[1]] = byCode[m[1]] || at;
    for (const name of m[4].split('|')) byName[m[1].slice(0, 2) + plain(name)] = at;
  }
  const out = {};
  for (const [code, name] of Object.entries(nuts)) {
    const at = byName[code.slice(0, 2) + plain(name)] || byCode[code];
    if (at) out[code] = at;
  }
  console.log(`${Object.keys(out).length} of ${Object.keys(nuts).length} districts have a position`);
  return out;
}

function points(pointsFile) {
  const data = require('../places').readPacked('cities.json.gz');
  pack('cities.json.gz', { ...data, nutsAt: districtPoints(data.nuts, pointsFile) });
}

/** Input rows: {u: id, c: ESCO code, L: {lang: [labels]}}. */
function titles(escoFile) {
  const { fold } = require('../places');
  const seen = new Set();
  const out = [];
  for (const line of fs.readFileSync(escoFile, 'utf8').trim().split('\n')) {
    const row = JSON.parse(line);
    if (seen.has(row.u)) continue;
    seen.add(row.u);
    const labels = {};
    for (const [lang, list] of Object.entries(row.L)) {
      const uniq = new Map();
      for (const raw of list.flatMap(s => s.split(/\s*\/\s*/))) {
        const text = raw.trim();
        const key = fold(text);
        // English plurals repeat the singular ("3D animators"); keep one of the two.
        if (key.length < 3 || (lang === 'en' && key.endsWith('s') && uniq.has(key.slice(0, -1)))) continue;
        if (!uniq.has(key)) uniq.set(key, text);
      }
      if (lang === 'en') for (const key of [...uniq.keys()]) if (uniq.has(`${key}s`)) uniq.delete(`${key}s`);
      labels[lang] = [...uniq.values()].slice(0, lang === 'en' ? 18 : 5);
    }
    out.push([row.c, row.u, labels]);
  }
  out.sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true }));
  pack('occupations.json.gz', out);
}

/**
 * Input rows: {s: slug, n: name, j: [[title, place, remote, place2, country]]}.
 * A large employer may come as a sample: `t` openings in all, `c` how many in each country, `o` and `on` places and number of those that name none.
 */
function boards(folder) {
  const { resolvePlace } = require('../places');
  const { fieldOf } = require('../titles');
  const once = fn => { const memo = new Map(); return key => { if (!memo.has(key)) memo.set(key, fn(key)); return memo.get(key); }; };
  const placeOf = once(resolvePlace);
  const kindOf = once(title => fieldOf(title, ['en', 'de', 'fr', 'es', 'nl', 'sv']));
  // A system, or an employer, without a new crawl keeps what is known about it.
  const { readPacked } = require('../places');
  const byAts = readPacked('employer-boards.json.gz').boards;
  let count = 0;
  for (const file of fs.readdirSync(folder).filter(f => /^crawl-\w+\.jsonl$/.test(f)).sort()) {
    const ats = file.slice(6, -6);
    const before = byAts[ats] || [];
    byAts[ats] = [];
    for (const line of fs.readFileSync(path.join(folder, file), 'utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (!row.j || row.j.length === 0) continue;
      const countries = { ...(row.c || {}) };
      const scale = row.o && row.o.length > 0 ? row.on / row.o.length : 1;
      const fields = {};
      // Large employers: 80 openings spread over the list show where and what they hire.
      const step = Math.max(1, row.j.length / 80);
      const sample = Array.from({ length: Math.min(80, row.j.length) }, (_, i) => row.j[Math.floor(i * step)]);
      const addPlace = (found, remote, n) => {
        for (const c of found.countries) countries[c] = (countries[c] || 0) + n;
        // "Remote - US" is a US job; only a post without a country is open to everyone.
        if ((remote || found.remote) && found.countries.length === 0) countries.remote = (countries.remote || 0) + n;
        if (found.countries.length === 0 && !found.remote && !remote) countries['?'] = (countries['?'] || 0) + n;
      };
      for (const [place, remote] of row.o || []) addPlace(placeOf(place), remote, Math.max(1, Math.round(scale)));
      for (const [title, place, remote, place2, country] of sample) {
        const field = kindOf(title);
        if (field) fields[field] = (fields[field] || 0) + 1;
        if (row.c) continue;
        const found = placeOf([country, place, place2].filter(Boolean).join(', '));
        addPlace(found, remote, 1);
      }
      const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}:${n}`).join(' ');
      byAts[ats].push([row.s, row.n || '', row.t || row.j.length, top(countries), top(fields)]);
      count++;
    }
    const fresh = new Set(byAts[ats].map(r => r[0]));
    byAts[ats].push(...before.filter(r => !fresh.has(r[0])));
    byAts[ats].sort((a, b) => b[2] - a[2] || (a[0] < b[0] ? -1 : 1));
  }
  pack('employer-boards.json.gz', { checked: new Date().toISOString().slice(0, 10), boards: byAts });
  console.log(`${count} employers`);
}

if (require.main === module) {
  const [step, ...args] = process.argv.slice(2);
  const steps = { cities, points, titles, boards };
  if (!steps[step]) {
    console.error('Usage: refresh.js cities|points|titles|boards <input files>');
    process.exit(1);
  }
  steps[step](...args);
}
