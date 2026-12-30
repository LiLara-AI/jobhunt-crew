'use strict';

/**
 * JobHunt Crew — Offline Token-Shingle JD Similarity Clustering (v0.7.0 F5)
 *
 * Groups near-duplicate or templated JDs across boards using pure-JS word
 * k-shingles and Jaccard similarity.
 * STRICTLY ADVISORY: never merges, deletes, hides, or alters vacancy scores or drafts.
 *
 * @module lib/discovery/jd-similarity
 */

const { stripTagsLinear } = require('./ats/public-feeds');

function buildShingles(text, k = 3) {
  const clean = stripTagsLinear(String(text || ''))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2);
  const shingles = new Set();
  if (clean.length === 0) return shingles;
  if (clean.length < k) {
    shingles.add(clean.join(' '));
    return shingles;
  }
  for (let i = 0; i <= clean.length - k; i++) {
    shingles.add(clean.slice(i, i + k).join(' '));
  }
  return shingles;
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const item of small) {
    if (big.has(item)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Finds near-duplicate JD pairs and clusters across a list of jobs.
 * @param {Array<Object>} jobs
 * @param {Object} [options]
 * @param {number} [options.threshold=0.55]
 * @param {number} [options.shingleSize=3]
 * @param {number} [options.minWords=12]
 */
function clusterSimilarJds(jobs = [], options = {}) {
  const threshold = typeof options.threshold === 'number' ? Math.max(0.1, Math.min(1, options.threshold)) : 0.55;
  const k = typeof options.shingleSize === 'number' ? Math.max(2, Math.min(6, Math.floor(options.shingleSize))) : 3;
  const minWords = typeof options.minWords === 'number' ? options.minWords : 12;

  const list = Array.isArray(jobs) ? jobs : Object.values(jobs || {});
  const indexed = [];
  for (const job of list) {
    if (!job || typeof job !== 'object') continue;
    const body = `${job.title || ''} ${job.description || job.jdText || ''}`.trim();
    const wc = body.split(/\s+/).filter(Boolean).length;
    if (wc < minWords) continue;
    indexed.push({
      id: job.id || '',
      title: job.title || '',
      company: job.company || '',
      shingles: buildShingles(body, k)
    });
  }

  const pairs = [];
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    let cur = x;
    while (cur !== r) {
      const next = parent.get(cur);
      parent.set(cur, r);
      cur = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (let i = 0; i < indexed.length; i++) {
    for (let j = i + 1; j < indexed.length; j++) {
      const sim = jaccardSimilarity(indexed[i].shingles, indexed[j].shingles);
      if (sim >= threshold) {
        const score = Number(sim.toFixed(3));
        pairs.push({
          aId: indexed[i].id,
          aTitle: indexed[i].title,
          aCompany: indexed[i].company,
          bId: indexed[j].id,
          bTitle: indexed[j].title,
          bCompany: indexed[j].company,
          similarity: score,
          sameCompany: indexed[i].company.toLowerCase() === indexed[j].company.toLowerCase()
        });
        union(indexed[i].id, indexed[j].id);
      }
    }
  }

  const groups = new Map();
  for (const item of indexed) {
    if (!parent.has(item.id)) continue;
    const root = find(item.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push({ id: item.id, title: item.title, company: item.company });
  }

  const clusters = [...groups.values()]
    .filter(g => g.length >= 2)
    .sort((a, b) => b.length - a.length);

  return {
    advisoryOnly: true,
    neverMutatesScore: true,
    threshold,
    shingleSize: k,
    evaluatedCount: indexed.length,
    pairs: pairs.sort((a, b) => b.similarity - a.similarity),
    clusters
  };
}

module.exports = {
  buildShingles,
  jaccardSimilarity,
  clusterSimilarJds
};
