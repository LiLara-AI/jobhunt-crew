'use strict';

/**
 * JobHunt Crew — Zero-Token BM25 + Bilingual Synonym Funnel
 *
 * Multi-stage deterministic filter before any LLM call:
 *   Stage 0: Canonical URL & (company, title, location) dedup
 *   Stage 1: Hard explicit exclusions (NEVER posting age!)
 *   Stage 2: BM25 + curated EN/AR synonym scoring
 *   Stage 3: Optional pluggable RerankerProvider seam
 *   Stage 4: Top-K handoff with full per-stage drop telemetry
 *
 * @module lib/discovery/bm25-funnel
 */

const { normalizeJobUrl } = require('../guardrails/dedup');
const { ArabicQueryNormalizer } = require('./ksa-pack');

const BILINGUAL_SYNONYMS = Object.freeze([
  ['software engineer', 'developer', 'backend engineer', 'frontend engineer', 'مهندس برمجيات', 'مطور برمجيات'],
  ['product manager', 'product lead', 'product owner', 'مدير منتج', 'قائد منتج'],
  ['project manager', 'program manager', 'pmo', 'مدير مشاريع', 'مدير برامج'],
  ['kubernetes', 'k8s', 'container orchestration', 'كوبرز', 'حاويات'],
  ['finance', 'fp&a', 'financial planning', 'مالية', 'تخطيط مالي'],
  ['supply chain', 'logistics', 'procurement', 'سلاسل الإمداد', 'مشتريات', 'لوجستية'],
  ['machine learning', 'ai', 'ml', 'artificial intelligence', 'تعلم الآلة', 'ذكاء اصطناعي'],
  ['executive', 'director', 'vp', 'vice president', 'head of', 'مدير عام', 'نائب رئيس', 'رئيس تنفيذي']
]);

function tokenize(text) {
  const norm = ArabicQueryNormalizer.normalize(String(text || '').toLowerCase());
  return norm
    .split(/[^\p{L}\p{N}+#.]+/u)
    .map(t => t.replace(/^\.(?!net$)/, '').replace(/\.+$/, ''))
    .filter(t => t.length >= 2);
}

function expandWithSynonyms(tokens) {
  const tokenSet = new Set(tokens);
  const padded = ` ${tokens.join(' ')} `;
  const out = new Set(tokens);
  for (const group of BILINGUAL_SYNONYMS) {
    const hit = group.some(term => {
      const low = ArabicQueryNormalizer.normalize(term.toLowerCase()).trim();
      if (!low) return false;
      return low.includes(' ') ? padded.includes(` ${low} `) : tokenSet.has(low);
    });
    if (hit) {
      for (const term of group) {
        for (const t of tokenize(term)) out.add(t);
      }
    }
  }
  return [...out];
}

function scoreBm25(queryTerms, docs, options = {}) {
  const k1 = Number(options.k1 || 1.5);
  const b = Number(options.b || 0.75);
  const expanded = expandWithSynonyms(queryTerms);
  if (expanded.length === 0 || docs.length === 0) return docs.map(() => 0);

  const docTokens = docs.map(d => tokenize(d));
  const avgLen = docTokens.reduce((s, t) => s + t.length, 0) / Math.max(1, docTokens.length);
  const df = new Map();
  for (const term of expanded) {
    let count = 0;
    for (const toks of docTokens) {
      if (toks.includes(term)) count++;
    }
    df.set(term, count);
  }

  const N = docTokens.length;
  return docTokens.map(toks => {
    const tfMap = new Map();
    for (const t of toks) tfMap.set(t, (tfMap.get(t) || 0) + 1);
    const dl = toks.length || 1;
    let score = 0;
    for (const term of expanded) {
      const f = tfMap.get(term) || 0;
      if (f === 0) continue;
      const nq = df.get(term) || 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / avgLen))));
    }
    return Number(score.toFixed(4));
  });
}

function dedupKey(job) {
  const rawUrl = String(job.canonicalUrl || job.url || '').trim();
  if (rawUrl) {
    return `url:${normalizeJobUrl(rawUrl)}`;
  }
  const comp = String(job.company || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const title = String(job.title || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const loc = String(job.location || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const reqId = String(job.requisitionId || job.reqId || '').trim().toLowerCase();
  return reqId ? `tuple:${comp}:${title}:${loc}:req:${reqId}` : `tuple:${comp}:${title}:${loc}`;
}

/**
 * Runs the 0-token multi-stage funnel. Posting age is NEVER read, filtered, or weighted.
 */
async function runBm25Funnel(jobs = [], query = {}, options = {}) {
  const topK = Number(options.topK || 30);
  const dropLog = [];

  const isExplicitlyClosed = (job) => (
    job.explicitlyClosed === true ||
    job.isOpen === false ||
    String(job.status || '').trim().toLowerCase() === 'closed'
  );

  // Collect closure evidence BEFORE deduplicating so a closed duplicate overrides an unknown-status one.
  const closedKeys = new Set();
  for (const job of (Array.isArray(jobs) ? jobs : [])) {
    if (job && typeof job === 'object' && isExplicitlyClosed(job)) {
      closedKeys.add(dedupKey(job));
    }
  }

  // Stage 0: Deduplicate
  const seen = new Set();
  const deduped = [];
  for (const job of (Array.isArray(jobs) ? jobs : [])) {
    if (!job || typeof job !== 'object') continue;
    const key = dedupKey(job);
    if (closedKeys.has(key)) {
      dropLog.push({ id: job.id || key, stage: 'hard_filter', reason: 'explicitly_closed' });
      continue;
    }
    if (seen.has(key)) {
      dropLog.push({ id: job.id || key, stage: 'dedup', reason: 'duplicate_url_or_tuple' });
      continue;
    }
    seen.add(key);
    deduped.push(job);
  }

  // Stage 1: Hard explicit exclusions ONLY (zero age filtering!)
  const exclCompanies = new Set((query.excludedCompanies || []).map(c => String(c).toLowerCase().trim()).filter(Boolean));
  const eligible = [];
  for (const job of deduped) {
    const compLow = String(job.company || '').toLowerCase().trim();
    if (isExplicitlyClosed(job)) {
      dropLog.push({ id: job.id || job.url, stage: 'hard_filter', reason: 'explicitly_closed' });
      continue;
    }
    if (compLow && exclCompanies.has(compLow)) {
      dropLog.push({ id: job.id || job.url, stage: 'hard_filter', reason: 'excluded_company' });
      continue;
    }
    eligible.push(job);
  }

  // Stage 2: BM25 + bilingual synonym scoring (strictly whitelisted JD text fields)
  const qText = [
    ...(Array.isArray(query.titles) ? query.titles : (query.title ? [query.title] : [])),
    ...(Array.isArray(query.skills) ? query.skills : []),
    query.text || ''
  ].join(' ');
  const qTerms = tokenize(qText);
  const docs = eligible.map(j => [j.title, j.description, j.requirements, j.qualifications, j.location].filter(Boolean).join(' '));
  const scores = scoreBm25(qTerms, docs, options);

  let ranked = eligible.map((job, idx) => ({
    job,
    bm25Score: scores[idx]
  }));

  // Stage 3: Optional pluggable RerankerProvider seam (e.g. future ONNX reranker)
  if (options.reranker && typeof options.reranker.rerank === 'function') {
    ranked = await options.reranker.rerank(qText, ranked);
  }

  ranked.sort((a, b) => (b.rerankScore !== undefined ? b.rerankScore : b.bm25Score) - (a.rerankScore !== undefined ? a.rerankScore : a.bm25Score));
  const minScore = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : -Infinity;
  const filtered = ranked.filter(item => {
    const score = item.rerankScore !== undefined ? item.rerankScore : item.bm25Score;
    if (score < minScore) {
      dropLog.push({ id: item.job.id || item.job.url, stage: 'min_score_cutoff', reason: 'below_min_score' });
      return false;
    }
    return true;
  });
  const selected = filtered.slice(0, topK);
  for (const item of filtered.slice(topK)) {
    dropLog.push({ id: item.job.id || item.job.url, stage: 'top_k_cutoff', reason: 'below_top_k' });
  }

  return {
    selected,
    counts: {
      input: Array.isArray(jobs) ? jobs.length : 0,
      afterDedup: deduped.length,
      afterHardFilters: eligible.length,
      selected: selected.length,
      dropped: dropLog.length
    },
    dropLog,
    tokensUsed: 0
  };
}

function isExplicitlyClosedJob(job) {
  return Boolean(
    job &&
    (job.explicitlyClosed === true ||
      job.isOpen === false ||
      String(job.status || '').trim().toLowerCase() === 'closed')
  );
}

/**
 * Drops explicitly closed vacancies AND any duplicate sharing the same dedupKey
 * as a closed vacancy (zero age penalty: open roles remain eligible regardless of age).
 */
function filterClosedCandidates(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const closedKeys = new Set();
  for (const job of list) {
    if (job && typeof job === 'object' && isExplicitlyClosedJob(job)) {
      closedKeys.add(dedupKey(job));
    }
  }
  return list.filter(job => job && typeof job === 'object' && !closedKeys.has(dedupKey(job)));
}

module.exports = {
  BILINGUAL_SYNONYMS,
  tokenize,
  expandWithSynonyms,
  scoreBm25,
  dedupKey,
  isExplicitlyClosedJob,
  filterClosedCandidates,
  runBm25Funnel
};
