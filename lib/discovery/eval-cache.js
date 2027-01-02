'use strict';

/**
 * JobHunt Crew — Persistent JD Evaluation Cache, Compact Extractor & Token Budget Tracker
 *
 * Cache key = sha256(jdHash | profileDigest | prefsDigest | rubricVersion | modelVersion | jobIdentityHash).
 * Cache entries NEVER expire due to posting age (Zero Age Penalty invariant).
 *
 * @module lib/discovery/eval-cache
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');

// Raise this when the judging rules change, so answers saved under the old rules are not served again.
const RUBRIC_VERSION = 'v0.10.0';
const CACHE_FILENAME = 'jd-eval-cache.json';

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

const SAFE_HTML_TAG_NAMES = 'a|abbr|address|article|aside|b|bdi|bdo|blockquote|br|caption|cite|code|col|colgroup|data|dd|del|details|dfn|div|dl|dt|em|figcaption|figure|footer|h[1-6]|header|hr|i|img|ins|kbd|label|li|main|mark|nav|ol|p|pre|q|s|samp|section|small|span|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|time|tr|u|ul|var|wbr';
const HTML_ATTR = '(?:\\s+(?:[a-z][a-z0-9_.:-]*\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+)|(?:hidden|disabled|checked|selected|readonly|open|required|multiple|reversed|nowrap|scope)(?=[\\s/>])))';
const BLOCK_HTML_TAG_RE = new RegExp(`<(?:\\/(?:p|div|li|br|h[1-6]|tr)\\s*|(?:p|div|li|br|h[1-6]|tr)${HTML_ATTR}*\\s*\\/?)>`, 'gi');
const INLINE_HTML_TAG_RE = new RegExp(`<(?:\\/(?:${SAFE_HTML_TAG_NAMES})\\s*|(?:${SAFE_HTML_TAG_NAMES})${HTML_ATTR}*\\s*\\/?)>`, 'gi');

function normalizeJdForHash(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(BLOCK_HTML_TAG_RE, '\n')
    .replace(INLINE_HTML_TAG_RE, ' ')
    .split('\n')
    .map(l => l.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

function resolveEffectiveDeadline(job = {}) {
  if (!job || typeof job !== 'object') return null;
  for (const val of [job.deadlineAt, job.closingDate, job.deadline, job.applicationDeadline]) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (val instanceof Date && !Number.isNaN(val.getTime())) return val.toISOString();
  }
  return null;
}

function computeDeadlineBucket(deadline, nowMs = Date.now()) {
  if (!deadline) return null;
  let deadlineMs = NaN;
  if (typeof deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(deadline.trim())) {
    deadlineMs = Date.parse(`${deadline.trim()}T23:59:59.999Z`);
  } else {
    deadlineMs = new Date(deadline).getTime();
  }
  if (Number.isNaN(deadlineMs)) {
    return 'unparseable:' + new Date(nowMs).toISOString().slice(0, 10);
  }
  const diffMs = deadlineMs - nowMs;
  if (diffMs < 0) return 'expired';
  if (diffMs <= 7 * 86400000) return 'closing_soon:' + Math.floor(diffMs / 3600000);
  return 'future';
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return value === undefined ? 'null' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(v => (v === undefined ? 'null' : stableStringify(v))).join(',') + ']';
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function normalizeUrlKeepPathCase(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    // URL constructor lowercases protocol & host automatically while preserving path/query/hash case.
    return u.toString();
  } catch (_) {
    return s;
  }
}

function computeEvalProfileDigest(dossier = {}, historyEvents = []) {
  const cand = (dossier && dossier.candidate) || {};
  const hist = Array.isArray(historyEvents) ? historyEvents : [];
  const lastHist = hist.length > 0 ? hist[hist.length - 1] : null;
  const payload = {
    candidate: {
      workAuthorization: cand.workAuthorization ?? null,
      workAuth: cand.workAuth ?? null,
      nationality: cand.nationality ?? null,
      location: cand.location ?? null,
      currentTitle: cand.currentTitle ?? null,
      salaryFloor: cand.salaryFloor ?? null,
      languages: cand.languages ?? null,
      yearsExperience: cand.yearsExperience ?? null,
      skillsPendingConfirmation: cand.skillsPendingConfirmation ?? null,
      skillsStatus: cand.skillsStatus ?? null
    },
    skillsPendingConfirmation: dossier && dossier.skillsPendingConfirmation !== undefined ? dossier.skillsPendingConfirmation : null,
    skillsStatus: dossier && dossier.skillsStatus !== undefined ? dossier.skillsStatus : null,
    claims: (dossier && dossier.claims) || [],
    skills: (dossier && dossier.skills) || [],
    employers: (dossier && dossier.employers) || [],
    degrees: (dossier && dossier.degrees) || [],
    certifications: (dossier && dossier.certifications) || [],
    languages: (dossier && dossier.languages) || [],
    licences: (dossier && (dossier.licences || dossier.licenses)) || [],
    stories: (dossier && dossier.stories) || [],
    storyBank: (dossier && dossier.storyBank) || [],
    historyCount: hist.length,
    historyLastId: lastHist && (lastHist.id ?? lastHist.ts ?? null)
  };
  return sha256(stableStringify(payload)).slice(0, 16);
}

function computeEvalCacheKey({ jdText, jobIdentity, profileDigest, prefsDigest, rubricVersion = 'v0.8', modelVersion = 'deterministic' } = {}) {
  const jdHash = sha256(normalizeJdForHash(jdText));
  const parts = [jdHash, profileDigest || '', prefsDigest || '', rubricVersion, modelVersion];
  if (jobIdentity && typeof jobIdentity === 'object') {
    const idObj = {
      ...jobIdentity,
      title: String(jobIdentity.title || '').trim().toLowerCase(),
      company: String(jobIdentity.company || '').trim().toLowerCase(),
      location: String(jobIdentity.location || '').trim().toLowerCase(),
      url: normalizeUrlKeepPathCase(jobIdentity.url)
    };
    parts.push(sha256(stableStringify(idObj)));
  }
  const key = sha256(parts.join('|'));
  return { jdHash, key };
}

class EvalCache {
  constructor(workspaceDir) {
    this.filePath = path.join(workspaceDir, '.crew', CACHE_FILENAME);
    this.data = { schemaVersion: '1.0', entries: {} };
    this.load();
  }

  load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed.entries === 'object') {
        this.data = parsed;
      }
    } catch (_) {}
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileAtomicWithRetry(this.filePath, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
  }

  get(key) {
    const entry = this.data.entries[key];
    // Never expire by posting age
    return entry ? { ...entry, cacheHit: true } : null;
  }

  set(key, value) {
    this.data.entries[key] = {
      value,
      cachedAt: new Date().toISOString()
    };
  }

  size() {
    return Object.keys(this.data.entries).length;
  }
}

function estimateTokens(text) {
  const len = String(text || '').length;
  return Math.ceil(len / 4);
}

/**
 * Strips HTML/nav/EEO/benefits boilerplate into a bounded <=450-token structured
 * JD card with verbatim source spans.
 */
function extractCompactJd(job = {}, options = {}) {
  const maxTokens = Number(options.maxTokens || 450);
  const raw = String(job.description || job.requirements || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(BLOCK_HTML_TAG_RE, '\n')
    .replace(INLINE_HTML_TAG_RE, ' ');

  const lines = raw.split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const skipBoilerplate = /(?:^|[\s.,;:!?])(?:equal\s+opportunity|eeo|affirmative\s+action|privacy\s+policy|cookie\s+policy|all\s+qualified\s+applicants|without\s+regard\s+to\s+race|medical,?\s+dental,?\s+and\s+vision|401\(k\))(?=$|[\s.,;:!?])/i;
  const mustRe = /(?:^|[\s.,;:!?()\-*•])(?:must[- ]?have|required|requirements|minimum|mandatory|essential|متطلبات|يشترط|المتطلبات)(?=$|[\s.,;:!?()\-*•])/i;
  const prefRe = /(?:^|[\s.,;:!?()\-*•])(?:preferred|nice[- ]?to[- ]?have|bonus|plus|desired|يفضل|ميزة\s+إضافية)(?=$|[\s.,;:!?()\-*•])/i;

  const mustHave = [];
  const preferred = [];
  const spans = [];
  let mode = 'general';

  for (const line of lines) {
    if (skipBoilerplate.test(line)) continue;
    const words = line.split(/\s+/).filter(Boolean).length;
    const strippedHeader = line.replace(/^#+\s*/, '').replace(/:$/, '').trim();
    const isBareHeader = line.length < 55 && words <= 4 && !/:\s*\S/.test(line) && !/[.,;]\s*\S/.test(line)
      && /^(?:must[- ]?have|required|requirements|minimum\s+(?:qualifications|requirements)|mandatory|essential|preferred|nice[- ]?to[- ]?have|bonus|desired|qualifications|skills|متطلبات|المتطلبات|يفضل)(?:\s+(?:skills|qualifications|experience|requirements))?$/i.test(strippedHeader);
    if (isBareHeader && prefRe.test(strippedHeader)) { mode = 'preferred'; continue; }
    if (isBareHeader && mustRe.test(strippedHeader)) { mode = 'must'; continue; }
    const fullLine = line.replace(/^[-*•▪]\s*/, '').trim();
    if (fullLine.length < 8) continue;
    const isNegatedMust = /\bnot\s+(?:required|mandatory|essential)\b/i.test(fullLine);
    if (isNegatedMust) continue;
    const fullForPref = fullLine.replace(/\bc\s+plus\s+plus\b/gi, 'cpp');
    const hasHardMustWord = /(?:^|[\s.,;:!?()\-*•])(?:must[- ]?have|required|mandatory|essential|يشترط)(?=$|[\s.,;:!?()\-*•])/i.test(fullLine);
    const isExplicitPref = prefRe.test(fullForPref) && !hasHardMustWord;
    const isExplicitMust = mustRe.test(fullLine) && !prefRe.test(fullForPref);
    const clean = fullLine.slice(0, 140);
    if (isExplicitPref) {
      if (preferred.length < 5) {
        preferred.push(clean);
        spans.push({ section: 'preferred', quote: clean });
      }
    } else if (isExplicitMust) {
      if (mustHave.length < 8) {
        mustHave.push(clean);
        spans.push({ section: 'mustHave', quote: clean });
      }
    } else if (mode === 'must') {
      if (mustHave.length < 8) {
        mustHave.push(clean);
        spans.push({ section: 'mustHave', quote: clean });
      }
    } else if (mode === 'preferred') {
      if (preferred.length < 5) {
        preferred.push(clean);
        spans.push({ section: 'preferred', quote: clean });
      }
    } else if (mode === 'general' && mustHave.length < 6 && /\d\+?\s*years?|experience|degree|proficiency|خبرة|بكالوريوس|سنوات|مهارات/i.test(clean)) {
      mustHave.push(clean);
      spans.push({ section: 'requirements', quote: clean });
    }
  }

  const rawSal = job.salary || (job.compensation && job.compensation.raw) || null;
  const boundedSalary = rawSal === null ? null : (typeof rawSal === 'string' ? rawSal.slice(0, 60) : String(JSON.stringify(rawSal)).slice(0, 60));
  const rawLocs = Array.isArray(job.locations) && job.locations.length ? job.locations.slice(0, 4) : (job.location ? [job.location] : []);
  const effDeadline = resolveEffectiveDeadline(job);
  const card = {
    title: String(job.title || '').slice(0, 100),
    company: String(job.company || '').slice(0, 80),
    locations: rawLocs.map(l => String(l || '').slice(0, 50)).filter(Boolean),
    salary: boundedSalary,
    deadlineAt: effDeadline ? String(effDeadline).slice(0, 30) : null,
    mustHave,
    preferred,
    spans
  };

  // Strict final serialization cap <= maxTokens on ANY input
  while (estimateTokens(JSON.stringify(card)) > maxTokens && card.preferred.length > 0) {
    card.preferred.pop();
    card.spans = card.spans.filter(s => s.section !== 'preferred' || card.preferred.includes(s.quote));
  }
  while (estimateTokens(JSON.stringify(card)) > maxTokens && card.mustHave.length > 0) {
    card.mustHave.pop();
    card.spans = card.spans.filter(s => card.mustHave.includes(s.quote) || card.preferred.includes(s.quote));
  }
  if (estimateTokens(JSON.stringify(card)) > maxTokens && card.spans.length > 0) {
    card.spans = [];
  }
  if (estimateTokens(JSON.stringify(card)) > maxTokens) {
    card.salary = null;
    card.locations = card.locations.slice(0, 1).map(l => l.slice(0, 24));
    card.title = card.title.slice(0, 60);
    card.company = card.company.slice(0, 40);
  }

  const estimatedTokens = estimateTokens(JSON.stringify(card));
  return { card, estimatedTokens, jdHash: sha256(normalizeJdForHash(raw)) };
}

class TokenBudgetTracker {
  constructor(options = {}) {
    if (options.maxTokens !== undefined && options.maxTokens !== null) {
      const mt = Number(options.maxTokens);
      if (!Number.isFinite(mt) || mt < 0) throw new Error(`INVALID_BUDGET: maxTokens must be a non-negative finite number`);
      this.maxTokens = mt;
    } else {
      this.maxTokens = Infinity;
    }
    if (options.maxUsd !== undefined && options.maxUsd !== null) {
      const mu = Number(options.maxUsd);
      if (!Number.isFinite(mu) || mu < 0) throw new Error(`INVALID_BUDGET: maxUsd must be a non-negative finite number`);
      this.maxUsd = mu;
    } else {
      this.maxUsd = Infinity;
    }
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.usdSpent = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.byStage = {};
  }

  /**
   * Atomically checks and reserves spend synchronously before any async I/O.
   */
  reserve({ stage = 'general', tokens = 0, inputTokens = 0, outputTokens = 0, usd = 0 } = {}) {
    const addInput = Number(inputTokens || 0) + Number(tokens || 0);
    const addOutput = Number(outputTokens || 0);
    const totalTok = addInput + addOutput;
    this.assertCanSpend({ tokens: totalTok, usd });
    this.record({ stage, inputTokens: addInput, outputTokens: addOutput, usd });
    return true;
  }

  canSpend({ tokens = 0, usd = 0 } = {}) {
    if ((this.inputTokens + this.outputTokens + tokens) > this.maxTokens) return false;
    if ((this.usdSpent + usd) > this.maxUsd) return false;
    return true;
  }

  assertCanSpend(cost = {}) {
    if (!this.canSpend(cost)) {
      const err = new Error(`BUDGET_EXCEEDED: Estimated cost (tokens=${cost.tokens || 0}, usd=${cost.usd || 0}) exceeds remaining budget.`);
      err.code = 'BUDGET_EXCEEDED';
      throw err;
    }
  }

  record({ stage = 'general', inputTokens = 0, outputTokens = 0, usd = 0, cacheHit = false } = {}) {
    this.inputTokens += inputTokens;
    this.outputTokens += outputTokens;
    this.usdSpent = Number((this.usdSpent + usd).toFixed(6));
    if (cacheHit) this.cacheHits++;
    else this.cacheMisses++;
    if (!this.byStage[stage]) this.byStage[stage] = { inputTokens: 0, outputTokens: 0, usd: 0, calls: 0 };
    this.byStage[stage].inputTokens += inputTokens;
    this.byStage[stage].outputTokens += outputTokens;
    this.byStage[stage].usd = Number((this.byStage[stage].usd + usd).toFixed(6));
    this.byStage[stage].calls++;
  }

  summary() {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      usdSpent: this.usdSpent,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      maxTokens: Number.isFinite(this.maxTokens) ? this.maxTokens : null,
      maxUsd: Number.isFinite(this.maxUsd) ? this.maxUsd : null,
      byStage: this.byStage
    };
  }
}

module.exports = {
  RUBRIC_VERSION,
  CACHE_FILENAME,
  computeDeadlineBucket,
  computeEvalCacheKey,
  computeEvalProfileDigest,
  EvalCache,
  estimateTokens,
  extractCompactJd,
  resolveEffectiveDeadline,
  TokenBudgetTracker
};
