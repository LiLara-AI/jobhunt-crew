'use strict';

/**
 * JobHunt Crew — Optional External Discovery Connectors (Off by Default)
 *
 * All connectors require explicit opt-in, enforce outbound zero-PII checks
 * (query/location strings only, never dossier/CV/candidate fields), and halt
 * deterministically before exceeding `maxUsdPerRun`.
 *
 * @module lib/discovery/connectors
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { TokenBudgetTracker } = require('./eval-cache');

const CONNECTOR_COST_ESTIMATES = Object.freeze({
  serper: 0.001,
  exa: 0.005,
  jobspy: 0
});

function loadWorkspaceDenylist(workspaceDir) {
  if (!workspaceDir) return [];
  const file = path.join(workspaceDir, '.pii-denylist');
  if (!fs.existsSync(file)) return [];
  try {
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
  } catch (err) {
    // Fail closed if denylist exists on disk but cannot be read
    throw new Error(`CONNECTOR_PRIVACY_VIOLATION: Unable to read .pii-denylist (${err.message})`);
  }
}

/**
 * Verifies outbound connector payloads contain zero candidate PII, denylist hits, or dossier fields.
 */
function assertZeroCandidatePii(payload, dossier = null, options = {}) {
  const allowedKeys = new Set(['query', 'location', 'country', 'limit', 'num', 'site_name', 'results_wanted']);
  for (const [key, val] of Object.entries(payload || {})) {
    if (!allowedKeys.has(key)) {
      throw new Error(`CONNECTOR_PRIVACY_VIOLATION: Forbidden outbound field "${key}" (only query/location metadata permitted).`);
    }
    if (key === 'site_name') {
      if (!Array.isArray(val) || val.some(v => typeof v !== 'string')) {
        throw new Error('CONNECTOR_PRIVACY_VIOLATION: "site_name" must be an array of strings.');
      }
    } else if (val !== undefined && val !== null && typeof val !== 'string' && typeof val !== 'number') {
      throw new Error(`CONNECTOR_PRIVACY_VIOLATION: Field "${key}" must be a primitive string or number.`);
    }
  }
  const rawSerialized = JSON.stringify(payload || {});
  let decoded = rawSerialized;
  try { decoded = decodeURIComponent(rawSerialized); } catch (_) {}
  const leafStrings = [];
  for (const val of Object.values(payload || {})) {
    if (typeof val === 'string') {
      leafStrings.push(val);
      try { const dv = decodeURIComponent(val); if (dv !== val) leafStrings.push(dv); } catch (_) {}
    } else if (Array.isArray(val)) {
      for (const el of val) {
        if (typeof el === 'string') {
          leafStrings.push(el);
          try { const dv = decodeURIComponent(el); if (dv !== el) leafStrings.push(dv); } catch (_) {}
        }
      }
    }
  }
  const ZERO_WIDTH_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]+/gu;
  const normalizeConnectorText = (str) => String(str || '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u0307/g, '')
    .replace(/\u0131/g, 'i');
  const normalizeConnectorTextSpaced = (str) => String(str || '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, ' ')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u0307/g, '')
    .replace(/\u0131/g, 'i');
  const normalizeConnectorDigits = (s) => normalizeConnectorText(s)
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
  const serialized = `${rawSerialized}\n${decoded}`.toLowerCase();
  const serializedNormDigits = normalizeConnectorDigits(serialized);
  const serializedNoZw = serialized.replace(ZERO_WIDTH_RE, '');
  const serializedNfkc = normalizeConnectorText(serialized);
  const leafJoined = leafStrings.join('\n');
  const leafNormDigits = normalizeConnectorDigits(leafJoined);
  const leafNfkc = normalizeConnectorText(leafJoined);
  const EMAIL_RE = /[\w.+-]+(?:@|%40)[\w.-]+\.[a-z]{2,}/i;
  if (EMAIL_RE.test(serialized) || EMAIL_RE.test(serializedNoZw) || EMAIL_RE.test(serializedNfkc) || EMAIL_RE.test(leafNfkc)) {
    throw new Error('CONNECTOR_PRIVACY_VIOLATION: Email address detected in outbound connector query.');
  }
  const LI_RE = /linkedin\.com\/in\//i;
  if (LI_RE.test(serialized) || LI_RE.test(serializedNoZw) || LI_RE.test(serializedNfkc) || LI_RE.test(leafNfkc)) {
    throw new Error('CONNECTOR_PRIVACY_VIOLATION: Personal LinkedIn profile URL detected in outbound connector query.');
  }
  const PHONE_RE = /\+?\(?\d[\d\s().\-\u00AD\u2212\u2010-\u2014]{7,}\d/g;
  const phoneMatches = [
    ...(serializedNormDigits.match(PHONE_RE) || []),
    ...(leafNormDigits.match(PHONE_RE) || [])
  ];
  for (const pm of phoneMatches) {
    if (pm.replace(/\D/g, '').length >= 9) {
      throw new Error('CONNECTOR_PRIVACY_VIOLATION: Phone number detected in outbound connector query.');
    }
  }
  const denylist = [
    ...(Array.isArray(options.denylist) ? options.denylist : []),
    ...loadWorkspaceDenylist(options.workspaceDir)
  ];
  const regexTargets = [
    rawSerialized,
    decoded,
    serializedNoZw,
    normalizeConnectorText(rawSerialized),
    normalizeConnectorText(decoded),
    ...leafStrings,
    ...leafStrings.map(normalizeConnectorText)
  ];
  for (const entry of denylist) {
    const rawEntry = String(entry || '').trim();
    if (!rawEntry) continue;
    const regexMatch = rawEntry.match(/^\/(.+)\/([gimsuy]*)$/);
    if (regexMatch) {
      let re;
      try { re = new RegExp(regexMatch[1], regexMatch[2].replace(/[gy]/g, '')); } catch (_) {
        throw new Error(`CONNECTOR_PRIVACY_VIOLATION: Invalid regex rule in .pii-denylist: "${rawEntry}"`);
      }
      if (regexTargets.some(t => re.test(t))) {
        throw new Error('CONNECTOR_PRIVACY_VIOLATION: Workspace denylist regex matched outbound connector query.');
      }
    } else if (rawEntry.length >= 2 && (serialized.includes(rawEntry.toLowerCase()) || serializedNoZw.includes(rawEntry.toLowerCase()))) {
      throw new Error('CONNECTOR_PRIVACY_VIOLATION: Workspace denylist term detected in outbound connector query.');
    }
  }
  if (dossier && dossier.candidate) {
    const { name, email, phone, linkedin, website } = dossier.candidate;
    const exactTokens = [email, phone, linkedin, website]
      .filter(v => typeof v === 'string' && v.trim().length >= 3);
    const digitsOnly = serializedNormDigits.replace(/\D/g, '');
    const normalizedSerialized = normalizeConnectorText(serialized);
    const normalizedSerializedSpaced = normalizeConnectorTextSpaced(serialized);
    for (const tok of exactTokens) {
      const low = normalizeConnectorText(tok.trim());
      if (low && (serialized.includes(tok.trim().toLowerCase()) || normalizedSerialized.includes(low) || normalizedSerializedSpaced.includes(low))) {
        throw new Error('CONNECTOR_PRIVACY_VIOLATION: Candidate identifier detected in outbound connector query.');
      }
      if (tok === phone) {
        const phoneDigits = normalizeConnectorDigits(tok).replace(/\D/g, '');
        if (phoneDigits.length >= 7 && digitsOnly.includes(phoneDigits)) {
          throw new Error('CONNECTOR_PRIVACY_VIOLATION: Candidate phone digits detected in outbound connector query.');
        }
      }
    }
    const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const SHORT_STOP = new Set(['al', 'de', 'la', 'di', 'le', 'of', 'in', 'to', 'at', 'by', 'or', 'an', 'as', 'is', 'it', 'on', 'up']);
    const nameTargets = [...new Set([...leafStrings, decoded].flatMap(t => [normalizeConnectorText(t), normalizeConnectorTextSpaced(t)]))];
    if (typeof name === 'string' && name.trim().length >= 1) {
      const normFullName = normalizeConnectorText(name.trim());
      const rawNameParts = normFullName.split(/\s+/).filter(Boolean);
      if (normFullName.length >= 2 || (normFullName.length === 1 && /[^\x00-\x7F]/.test(normFullName))) {
        const isCjk = HAS_CJK_RE.test(normFullName);
        const flexPattern = isCjk
          ? [...normFullName.replace(/\s+/g, '')].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*')
          : rawNameParts.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
        const hitFull = isCjk
          ? new RegExp(flexPattern, 'iu')
          : new RegExp(`(?<![\\p{L}\\p{N}])${flexPattern}(?![\\p{L}\\p{N}])`, 'iu');
        if (nameTargets.some(t => hitFull.test(t))) {
          throw new Error('CONNECTOR_PRIVACY_VIOLATION: Candidate name detected in outbound connector query.');
        }
      }
      const nameParts = rawNameParts.filter(t => (t.length >= 2 || (t.length === 1 && /[^\x00-\x7F]/.test(t))) && !SHORT_STOP.has(t));
      if (rawNameParts.length >= 2) {
        const compactName = rawNameParts.join('');
        if (compactName.length >= 5 && (normalizedSerialized.includes(compactName) || nameTargets.some(t => t.includes(compactName)))) {
          throw new Error('CONNECTOR_PRIVACY_VIOLATION: Candidate name detected in outbound connector query.');
        } else if (compactName.length >= 3) {
          const compactEsc = compactName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const compactRe = new RegExp(`(?<![\\p{L}\\p{N}])${compactEsc}(?![\\p{L}\\p{N}])`, 'iu');
          if (compactRe.test(normalizedSerialized) || compactRe.test(normalizedSerializedSpaced) || nameTargets.some(t => compactRe.test(t))) {
            throw new Error('CONNECTOR_PRIVACY_VIOLATION: Candidate name detected in outbound connector query.');
          }
        }
      }
      for (const part of nameParts) {
        const hitPart = HAS_CJK_RE.test(part)
          ? nameTargets.some(t => t.includes(part))
          : (() => {
              const esc = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const partRe = new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'iu');
              return nameTargets.some(t => partRe.test(t));
            })();
        if (hitPart) {
          throw new Error('CONNECTOR_PRIVACY_VIOLATION: Candidate name token detected in outbound connector query.');
        }
      }
    }
  }
  return true;
}

async function runConnectorQuery(connectorId, queryPayload, options = {}) {
  const id = String(connectorId || '').trim().toLowerCase();
  if (options.enabled !== true) {
    return { ok: false, skipped: true, reason: 'connector_disabled_by_default', jobs: [] };
  }
  if (!Object.prototype.hasOwnProperty.call(CONNECTOR_COST_ESTIMATES, id)) {
    throw new Error(`UNKNOWN_CONNECTOR: "${id}". Supported: ${Object.keys(CONNECTOR_COST_ESTIMATES).join(', ')}`);
  }

  assertZeroCandidatePii(queryPayload, options.dossier || null, {
    workspaceDir: options.workspaceDir,
    denylist: options.denylist
  });

  const tracker = options.budgetTracker || new TokenBudgetTracker({
    maxUsd: options.maxUsdPerRun !== undefined ? options.maxUsdPerRun : 0.25
  });
  const estCost = CONNECTOR_COST_ESTIMATES[id];
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (id === 'serper') {
    const apiKey = options.apiKey || process.env.SERPER_API_KEY;
    if (!apiKey) return { ok: false, skipped: true, reason: 'missing_SERPER_API_KEY', jobs: [] };
    // Reserve budget synchronously BEFORE awaiting network I/O to eliminate concurrent double-spend.
    if (typeof tracker.reserve === 'function') tracker.reserve({ stage: 'connector:serper', usd: estCost });
    else { tracker.assertCanSpend({ usd: estCost }); tracker.record({ stage: 'connector:serper', usd: estCost }); }
    const body = { q: String(queryPayload.query || ''), gl: String(queryPayload.country || 'sa').toLowerCase(), num: Math.min(20, Number(queryPayload.limit || 10)) };
    const res = await fetchImpl('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': apiKey },
      body: JSON.stringify(body)
    });
    if (res && typeof res.ok === 'boolean' && !res.ok) {
      return { ok: false, connector: 'serper', statusCode: res.status, error: `HTTP_${res.status}`, usdSpent: estCost, jobs: [] };
    }
    const data = await res.json();
    const organic = Array.isArray(data && data.organic) ? data.organic : [];
    return {
      ok: true,
      connector: 'serper',
      usdSpent: estCost,
      jobs: organic.map(r => ({ title: r.title || '', url: r.link || '', description: r.snippet || '', source: 'serper' })).filter(j => j.url)
    };
  }

  if (id === 'exa') {
    const apiKey = options.apiKey || process.env.EXA_API_KEY;
    if (!apiKey) return { ok: false, skipped: true, reason: 'missing_EXA_API_KEY', jobs: [] };
    if (typeof tracker.reserve === 'function') tracker.reserve({ stage: 'connector:exa', usd: estCost });
    else { tracker.assertCanSpend({ usd: estCost }); tracker.record({ stage: 'connector:exa', usd: estCost }); }
    const body = { query: String(queryPayload.query || ''), numResults: Math.min(20, Number(queryPayload.limit || 10)) };
    const res = await fetchImpl('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify(body)
    });
    if (res && typeof res.ok === 'boolean' && !res.ok) {
      return { ok: false, connector: 'exa', statusCode: res.status, error: `HTTP_${res.status}`, usdSpent: estCost, jobs: [] };
    }
    const data = await res.json();
    const results = Array.isArray(data && data.results) ? data.results : [];
    return {
      ok: true,
      connector: 'exa',
      usdSpent: estCost,
      jobs: results.map(r => ({ title: r.title || '', url: r.url || '', description: r.text || '', source: 'exa' })).filter(j => j.url)
    };
  }

  // Isolated Python JobSpy discovery-only sidecar (zero credentials, never submits)
  const pyBin = options.pythonBin || (process.platform === 'win32' ? 'python' : 'python3');
  const script = [
    'import json, sys',
    'from jobspy import scrape_jobs',
    'p = json.loads(sys.stdin.read())',
    'df = scrape_jobs(site_name=p.get("site_name", ["indeed","linkedin"]), search_term=p.get("query",""), location=p.get("location",""), results_wanted=int(p.get("limit",10)))',
    'rows = df[["title","company","location","job_url","description"]].fillna("").to_dict(orient="records") if df is not None and len(df) else []',
    'print(json.dumps(rows))'
  ].join('\n');
  try {
    const stdout = (options.execPython || ((bin, args, input) => execFileSync(bin, args, { input, encoding: 'utf8', timeout: 45000, stdio: ['pipe', 'pipe', 'pipe'] })))(
      pyBin,
      ['-c', script],
      JSON.stringify({
        query: String(queryPayload.query || ''),
        location: String(queryPayload.location || ''),
        limit: Math.min(25, Number(queryPayload.limit || 10)),
        site_name: Array.isArray(queryPayload.site_name) ? queryPayload.site_name : ['indeed', 'linkedin']
      })
    );
    const rows = JSON.parse(stdout || '[]');
    tracker.record({ stage: 'connector:jobspy', usd: 0 });
    return {
      ok: true,
      connector: 'jobspy',
      usdSpent: 0,
      jobs: rows.map(r => ({
        title: r.title || '',
        company: r.company || '',
        location: r.location || '',
        url: r.job_url || '',
        description: r.description || '',
        source: 'jobspy'
      })).filter(j => j.url)
    };
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      reason: 'jobspy_unavailable',
      error: err && err.message ? err.message : String(err),
      jobs: []
    };
  }
}

/**
 * Ready searches for job tools the assistant itself can call, such as an Indeed connector: every title in every
 * place, the user's own titles first. Each answer goes, as it came, to readOutsideResults().
 * @param {object} plan - from buildPlan()
 * @returns {{searches: object[], jobdatalake: object[], next: string}}
 */
function connectorQueries(plan) {
  const titles = [...new Set([...plan.titles, ...(plan.also || []), ...plan.terms])];
  const codes = plan.countries.map(c => c.code);
  const places = plan.remoteOnly ? [] : plan.countries.flatMap(({ code, name }) => {
    const cities = plan.cities.filter(c => c.country === code);
    return cities.length > 0 ? cities.map(c => ({ location: `${c.name}, ${name}`, country: code })) : [{ location: name, country: code }];
  });
  if (plan.remote) places.push(...(codes.length > 0 ? codes : ['']).map(country => ({ location: 'remote', country, remote: true })));
  return {
    // For any tool: put these into the fields it has. Names differ from tool to tool.
    searches: titles.flatMap(query => places.map(p => ({ query, ...p }))),
    // The fields of the JobDataLake connector (search_jobs); one call takes all countries.
    jobdatalake: titles.flatMap(query => [
      ...(plan.remoteOnly ? [] : [{ query, ...(codes.length > 0 ? { countries: codes.join(',') } : {}), per_page: 100, page: 1 }]),
      ...(plan.remote ? [{ query, ...(codes.length > 0 ? { countries: codes.join(',') } : {}), remote_type: 'fully_remote', per_page: 100, page: 1 }] : [])
    ]),
    next: 'Ask for the next page while fitting jobs keep coming, and hand every answer over unchanged.'
  };
}

module.exports = {
  CONNECTOR_COST_ESTIMATES,
  connectorQueries,
  assertZeroCandidatePii,
  runConnectorQuery
};
