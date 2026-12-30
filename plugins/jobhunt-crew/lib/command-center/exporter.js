'use strict';

/**
 * JobHunt Crew — Offline Single-File Dashboard Exporter
 * Bundles the Command Center UI and materialized snapshot into a portable,
 * standalone HTML file with zero remote dependencies.
 *
 * Location: lib/command-center/exporter.js
 */

const fs = require('fs');
const path = require('path');
const { replayLedger } = require('../ledger/reducer');
const { EventLedger } = require('../ledger/ledger');
const { generateCareerInsights } = require('../operational/career-intelligence');
const { loadGlobalBoards } = require('../discovery/portal-discovery');
const { readWorkspaceSettings } = require('../utils/workspace-settings');

/**
 * Validates that an HTML string contains zero remote asset URLs or CDN links.
 * Throws an Error if any remote reference is detected.
 *
 * @param {string} html - Inlined HTML content
 * @returns {boolean} true if verification passes
 */
function verifyZeroRemoteAssets(html) {
  if (typeof html !== 'string') {
    throw new Error('EXPORT_SECURITY_VIOLATION: Expected HTML content string');
  }

  // Scope security verification to the UI shell by excluding the inlined data snapshot
  // so legitimate job descriptions or notes mentioning CDN domains do not cause false positives
  const targetHtml = html.replace(/<script\b[^>]*id=["']snapshot-data["'][^>]*>[\s\S]*?<\/script>/gi, '');

  const remotePatterns = [
    /(?:src|href|data)\s*=\s*(?:["']\s*)?(?:https?:|\/\/)/i,
    /url\s*\(\s*['"]?\s*(?:https?:|\/\/)/i,
    /@import\s+/i,
    /(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com|unpkg\.com|jsdelivr\.net)/i
  ];

  for (const pattern of remotePatterns) {
    if (pattern.test(targetHtml)) {
      throw new Error(`EXPORT_SECURITY_VIOLATION: Remote asset detected in export matching pattern ${pattern}`);
    }
  }

  return true;
}

/**
 * Safely sanitizes JSON text for embedding within a <script type="application/json"> tag.
 * Replaces all '<' characters with RFC 8259-compliant '\\u003c' unicode escapes,
 * preventing HTML parser breakout while remaining natively parseable via JSON.parse().
 *
 * @param {Object|string} data - Snapshot object or JSON string to sanitize
 * @returns {string} Sanitized JSON string
 */
function serializeSnapshotSafely(data) {
  const json = typeof data === 'string' ? data : JSON.stringify(data);
  return json.replace(/</g, '\\u003c');
}

// Crew roster shown in the charter view of every export. Mandates are kept
// short on purpose: the charter answers "who may do what" at a glance.
const AGENT_CHARTER = [
  { name: 'Dispatcher', role: 'State Waking', tier: 'Flash', mandate: 'Reads local state first and routes each request to a single owner.' },
  { name: 'Recon', role: 'Discovery & Triage', tier: 'Flash', mandate: 'Finds vacancies and scores fit without any penalty for posting age.' },
  { name: 'Scribe', role: 'CV & Cover Letter', tier: 'Pro', mandate: 'Drafts only from verified claims; anything unproven stays marked for confirmation.' },
  { name: 'Inquisitor', role: 'Claim Verifier', tier: 'Pro+Script', mandate: 'Checks every cited claim against the dossier before a pack can advance.' },
  { name: 'Critic', role: 'Blind Review Panel', tier: 'Pro', mandate: 'Reviews anonymized packs for quality before they are marked ready.' },
  { name: 'Liaison', role: 'Signals & Cadence', tier: 'Flash', mandate: 'Tracks replies and follow-up timing; drafts outreach but never sends it.' },
  { name: 'Navigator', role: 'Browser Sessions', tier: 'Flash', mandate: 'Prefills application forms and stops at ready-to-submit for a human.' }
];

function countByStatus(jobs) {
  const counts = {};
  for (const job of Object.values(jobs || {})) {
    const status = String((job && job.status) || 'discovered').toLowerCase();
    counts[status] = (counts[status] || 0) + 1;
  }
  return counts;
}

function rate(numerator, denominator) {
  if (!denominator) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

function computeGlobalCoverage() {
  try {
    const data = loadGlobalBoards();
    const countryMap = (data && data.countries) || {};
    const countries = Object.values(countryMap).map(c => ({
      iso2: c.iso2,
      name: c.name,
      region: c.region,
      currency: c.currency,
      boardCount: Array.isArray(c.boards) ? c.boards.length : 0
    }));
    const rawApis = (data && data.globalRemote && Array.isArray(data.globalRemote.publicApis))
      ? data.globalRemote.publicApis
      : [];
    const publicApis = rawApis.map(a => ({
      id: a.id,
      name: a.name,
      format: a.format || 'json',
      authRequired: Boolean(a.authRequired),
      regions: Array.isArray(a.regions) ? a.regions : []
    }));
    return {
      countryCount: countries.length,
      apiCount: publicApis.length,
      countries,
      publicApis
    };
  } catch (_) {
    return { countryCount: 0, apiCount: 0, countries: [], publicApis: [] };
  }
}

/**
 * Derives funnel, profile-sync, global coverage, and charter data for the exported file.
 * Everything is computed from local snapshot and dossier content.
 */
function computeDashboardExtras(snapshot, dossier) {
  const jobs = (snapshot && snapshot.jobs) || {};
  const applications = (snapshot && snapshot.applications) || {};
  const byStatus = countByStatus(jobs);
  const totalJobs = Object.values(jobs).length;
  const totalApplications = Object.values(applications).length;
  const shortlisted = (byStatus.shortlisted || 0) + (byStatus.selected || 0);
  const ready = (byStatus.ready || 0) + Object.values(applications).filter(a => a && a.status === 'ready').length;
  const submitted = (byStatus.submitted || 0) + (byStatus.applied || 0) +
    Object.values(applications).filter(a => a && a.status === 'submitted').length;

  const claims = dossier && Array.isArray(dossier.claims) ? dossier.claims : [];
  const verifiedClaims = claims.filter(c => c && c.status === 'VERIFIED').length;
  const pendingClaims = claims.filter(c => c && c.status === 'CONFIRM').length;

  return {
    funnel: {
      byStatus,
      totalJobs,
      totalApplications,
      stages: [
        { id: 'discovered', label: 'Discovered', count: totalJobs },
        { id: 'shortlisted', label: 'Shortlisted', count: shortlisted },
        { id: 'ready', label: 'Ready Packs', count: ready },
        { id: 'submitted', label: 'Submitted', count: submitted },
        { id: 'closed', label: 'Closed', count: byStatus.closed || 0 }
      ],
      conversion: {
        discoveredToShortlisted: rate(shortlisted, totalJobs),
        shortlistedToReady: rate(ready, shortlisted),
        readyToSubmitted: rate(submitted, ready),
        discoveredToSubmitted: rate(submitted, totalJobs)
      }
    },
    profileSync: {
      dossierPresent: Boolean(dossier),
      updatedAt: (dossier && dossier.updatedAt) || null,
      candidateTitle: (dossier && dossier.candidate && dossier.candidate.currentTitle) || '',
      employerCount: dossier && Array.isArray(dossier.employers) ? dossier.employers.length : 0,
      claimsTotal: claims.length,
      claimsVerified: verifiedClaims,
      claimsPending: pendingClaims,
      verifiedShare: rate(verifiedClaims, claims.length),
      snapshotLastEventId: (snapshot && snapshot.lastEventId) || 0,
      snapshotUpdatedAt: (snapshot && snapshot.updatedAt) || null,
      inSync: pendingClaims === 0
    },
    agentCharter: AGENT_CHARTER.map(agent => ({ ...agent })),
    globalCoverage: computeGlobalCoverage()
  };
}

function loadDossierForWorkspace(workspaceDir) {
  const candidates = [
    path.join(workspaceDir, '.crew', 'dossier.json'),
    path.join(workspaceDir, 'dossier.json')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try { return JSON.parse(fs.readFileSync(candidate, 'utf8')); } catch (_) { return null; }
    }
  }
  return null;
}

function publicDossierView(dossier) {
  if (!dossier) return null;
  return {
    schemaVersion: dossier.schemaVersion || '1.0.0',
    updatedAt: dossier.updatedAt || null,
    candidate: {
      currentTitle: (dossier.candidate && dossier.candidate.currentTitle) || '',
      location: (dossier.candidate && dossier.candidate.location) || ''
    },
    employers: Array.isArray(dossier.employers) ? dossier.employers : [],
    claims: Array.isArray(dossier.claims) ? dossier.claims : []
  };
}

/**
 * Fallback HTML template in case public assets are unavailable.
 */
function getFallbackTemplate() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>JobHunt Crew — Command Center (Offline Snapshot)</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <div id="offline-banner" class="offline-banner">
    <div class="banner-content">
      <span class="badge badge-offline">OFFLINE SNAPSHOT</span>
      <span id="export-timestamp-label">Exported: {{EXPORT_TIMESTAMP}}</span>
      <span class="separator">·</span>
      <span id="export-seq-label">Ledger Sequence: #{{LAST_EVENT_ID}}</span>
      <span class="separator">·</span>
      <span class="banner-note">Read-Only Mode (Run <code>crew ui</code> for live decisions)</span>
    </div>
  </div>

  <header class="app-header">
    <div class="brand">
      <div class="logo-icon">⚡</div>
      <div class="brand-text">
        <h1>JobHunt Crew</h1>
        <span class="subtitle">Command Center</span>
      </div>
    </div>
    <nav class="view-nav">
      <button class="nav-tab active" data-view="decision-queue">Decision Queue</button>
      <button class="nav-tab" data-view="pipeline-board">Pipeline Board</button>
      <button class="nav-tab" data-view="workbench">Workbench</button>
      <button class="nav-tab" data-view="evidence-map">Evidence Map</button>
      <button class="nav-tab" data-view="runs-timeline">Runs Timeline</button>
      <button class="nav-tab" data-view="setup-policy">Setup &amp; Policy</button>
    </nav>
  </header>

  <main class="app-main">
    <section id="view-decision-queue" class="view-panel active">
      <h2>Decision Queue</h2>
      <div class="cards-grid" id="decision-cards-container"></div>
    </section>
    <section id="view-pipeline-board" class="view-panel">
      <h2>Pipeline Board</h2>
      <div id="funnel-container"></div>
      <div class="kanban-grid" id="pipeline-kanban-container"></div>
    </section>
    <section id="view-workbench" class="view-panel">
      <h2>Workbench</h2>
      <div id="workbench-container"></div>
    </section>
    <section id="view-evidence-map" class="view-panel">
      <h2>Evidence Map</h2>
      <div id="profile-sync-container"></div>
      <div id="evidence-container"></div>
    </section>
    <section id="view-runs-timeline" class="view-panel">
      <h2>Runs Timeline</h2>
      <div id="agent-grid-container"></div>
      <div id="timeline-container"></div>
    </section>
    <section id="view-setup-policy" class="view-panel">
      <h2>Setup &amp; Policy</h2>
      <div id="setup-policy-container"></div>
    </section>
  </main>

  <script src="app.js"></script>
</body>
</html>`;
}

/**
 * Fallback CSS styles matching system typography and dark/light mode.
 */
function getFallbackStyles() {
  return `:root {
  --bg-primary: #0f172a;
  --bg-secondary: #1e293b;
  --bg-card: #334155;
  --text-primary: #f8fafc;
  --text-secondary: #94a3b8;
  --border-color: #475569;
  --accent-blue: #38bdf8;
  --accent-green: #4ade80;
  --font-system: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg-primary: #f8fafc;
    --bg-secondary: #ffffff;
    --bg-card: #f1f5f9;
    --text-primary: #0f172a;
    --text-secondary: #475569;
    --border-color: #e2e8f0;
    --accent-blue: #0284c7;
    --accent-green: #16a34a;
  }
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: var(--font-system); background-color: var(--bg-primary); color: var(--text-primary); line-height: 1.5; padding: 16px; }
.offline-banner { background: #b45309; color: #fff; padding: 8px 16px; border-radius: 6px; margin-bottom: 16px; font-size: 0.875rem; }
.app-header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); padding-bottom: 12px; margin-bottom: 20px; }
.view-nav { display: flex; gap: 8px; }
.nav-tab { background: var(--bg-secondary); border: 1px solid var(--border-color); color: var(--text-primary); padding: 8px 14px; border-radius: 6px; cursor: pointer; }
.nav-tab.active { background: var(--accent-blue); color: #000; font-weight: 600; }
.view-panel { display: none; }
.view-panel.active { display: block; }
.card { background: var(--bg-secondary); border: 1px solid var(--border-color); border-radius: 8px; padding: 16px; margin-bottom: 12px; }`;
}

/**
 * Fallback client script.
 */
function getFallbackScript() {
  return `(function() {
  'use strict';
  document.addEventListener('DOMContentLoaded', function() {
    var snapshotEl = document.getElementById('snapshot-data');
    var snapshot = snapshotEl ? JSON.parse(snapshotEl.textContent) : { jobs: {}, applications: {}, decisions: [] };
    var tabs = document.querySelectorAll('.nav-tab');
    tabs.forEach(function(tab) {
      tab.addEventListener('click', function() {
        tabs.forEach(function(t) { t.classList.remove('active'); });
        document.querySelectorAll('.view-panel').forEach(function(p) { p.classList.remove('active'); });
        tab.classList.add('active');
        var view = tab.getAttribute('data-view');
        var panel = document.getElementById('view-' + view);
        if (panel) panel.classList.add('active');
      });
    });
  });
})();`;
}

/**
 * Generates the complete standalone, single-file HTML export.
 *
 * @param {Object} options
 * @param {string} [options.workspace] - Path to workspace directory
 * @param {string} [options.outFile] - Destination output file path
 * @param {Object} [options.snapshot] - Optional pre-loaded snapshot object
 * @param {string} [options.publicDir] - Optional directory containing public UI assets
 * @returns {Promise<{ html: string, outFile?: string, sizeBytes: number, exportedAt: string, lastEventId: number, jobCount: number }>}
 */
async function exportDashboard(options = {}) {
  const workspaceDir = options.workspace ? path.resolve(options.workspace) : process.cwd();
  const crewDir = path.join(workspaceDir, '.crew');
  const snapshotPath = path.join(crewDir, 'snapshot.json');
  const ledgerPath = path.join(crewDir, 'ledger.jsonl');

  // 1. Resolve or compute fresh snapshot
  let snapshot = options.snapshot;
  if (!snapshot) {
    if (fs.existsSync(ledgerPath)) {
      snapshot = await replayLedger({
        workspaceDir,
        ledgerPath,
        snapshotPath,
        rebuild: false
      });
    } else if (fs.existsSync(snapshotPath)) {
      try {
        snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
      } catch (_) {
        snapshot = { version: 1, lastEventId: 0, updatedAt: new Date().toISOString(), jobs: {}, applications: {}, decisions: [], health: {} };
      }
    } else {
      snapshot = {
        version: 1,
        lastEventId: 0,
        updatedAt: new Date().toISOString(),
        jobs: {},
        applications: {},
        decisions: [],
        health: {}
      };
    }
  }

  const exportedAt = new Date().toISOString();
  const lastEventId = snapshot.lastEventId || 0;
  const jobCount = Object.keys(snapshot.jobs || {}).length;

  const dossier = options.dossier !== undefined ? options.dossier : loadDossierForWorkspace(workspaceDir);
  const dashboard = computeDashboardExtras(snapshot, dossier);
  let events = [];
  try {
    if (fs.existsSync(ledgerPath)) {
      events = new EventLedger({ workspaceDir, ledgerPath }).readEvents();
    }
  } catch (_) {
    events = [];
  }
  const safeAnalytics = generateCareerInsights(dossier || {}, events, snapshot);
  // Offline snapshot contains aggregate analytics only — never raw contacts, emails, debriefs,
  // personal salary floor/target, or n<5 individual offer figures.
  const scrubSalaryBucket = (b) => {
    if (!b || typeof b !== 'object') return b;
    const hideRaw = b.insufficientData === true || Number(b.count || 0) < 5;
    return hideRaw
      ? { count: b.count || 0, min: null, max: null, median: null, gapVsFloor: null, gapVsTarget: null, insufficientData: true }
      : { count: b.count, min: b.min, max: b.max, median: b.median, gapVsFloor: null, gapVsTarget: null, insufficientData: false };
  };
  dashboard.analytics = {
    generatedAt: safeAnalytics.generatedAt,
    minCohortN: safeAnalytics.minCohortN,
    totals: safeAnalytics.totals,
    patterns: {
      totalTracked: safeAnalytics.patterns.totalTracked,
      insufficientData: safeAnalytics.patterns.insufficientData,
      overall: safeAnalytics.patterns.overall,
      rejectionReasons: safeAnalytics.patterns.rejectionReasons,
      byChannel: safeAnalytics.patterns.byChannel
    },
    calibration: {
      advisoryOnly: true,
      weightsMutated: false,
      buckets: safeAnalytics.calibration.buckets,
      advisoryNote: safeAnalytics.calibration.advisoryNote
    },
    velocity: safeAnalytics.velocity,
    salaryGap: {
      targetCurrency: safeAnalytics.salaryGap.targetCurrency,
      floor: null,
      target: null,
      advertised: scrubSalaryBucket(safeAnalytics.salaryGap.advertised),
      offered: scrubSalaryBucket(safeAnalytics.salaryGap.offered)
    },
    upskillGaps: safeAnalytics.upskillGaps,
    advisories: safeAnalytics.advisories
  };

  // Scrub private operational fields from snapshot copy before embedding in offline HTML
  const scrubApplications = (apps) => {
    const out = {};
    for (const [id, app] of Object.entries(apps || {})) {
      if (!app || typeof app !== 'object') continue;
      const copy = { ...app };
      delete copy.debriefs;
      delete copy.replies;
      delete copy.offers;
      delete copy.offersReceived;
      delete copy.latestOffer;
      delete copy.offer;
      delete copy.notes;
      delete copy.outcomes;
      out[id] = copy;
    }
    return out;
  };
  const hideAdvertisedComp = Boolean(
    dashboard.analytics.salaryGap.advertised &&
    (dashboard.analytics.salaryGap.advertised.insufficientData === true ||
      Number(dashboard.analytics.salaryGap.advertised.count || 0) < 5)
  );
  const scrubEmailsInText = (text) =>
    typeof text === 'string'
      ? text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL_REDACTED]')
      : text;
  const scrubCompInText = (text) => {
    if (typeof text !== 'string') return text;
    // Strictly linear O(N): negative lookbehind prevents retrying mid-number on long comma-separated strings
    const dig = '[0-9\\u0660-\\u0669]';
    const sep = '[,\\u066C]';
    const numCore = `(?:${dig}{1,3}(?:${sep}${dig}{3}){1,4}|${dig}{1,9})`;
    const amt = `(?<![0-9\\u0660-\\u0669,\\u066C])${numCore}(?:\\.${dig}{1,2})?(?:\\s*[kKmM])?`;
    const rangeSep = '(?:\\s*(?:[-–—]|\\bto\\b)\\s*)';
    const curCode = '(?<![A-Za-z])(?:USD|SAR|AED|EUR|GBP|CAD|AUD|INR|CHF|SGD|JPY|CNY|SR)(?![A-Za-z])';
    const curAr = '(?:ريال|ر\\.س\\.?)(?![\\p{L}\\p{N}])';
    const prefixCur = `(?:[$€£¥]|${curCode}|${curAr})`;
    const suffixCur = `(?:[$€£¥]|${curCode}|${curAr})`;
    // 1. Prefix symbol/currency (incl. compact USD195,000 / SAR20000 / SR20,000) + optional range
    let out = text.replace(
      new RegExp(`${prefixCur}\\s*${amt}(?:${rangeSep}(?:${prefixCur}\\s*)?${amt})?`, 'giu'),
      '[COMP_REDACTED]'
    );
    // 2. Suffix symbol/currency (incl. 195000USD / 20000SAR / 90,000 € / ٢٠٬٠٠٠ ريال) + optional leading range
    const amtSuffix = `(?<![0-9\\u0660-\\u0669,\\u066C])${numCore}(?:\\.${dig}{1,2})?(?:[kKmM])?`;
    out = out.replace(
      new RegExp(`${amtSuffix}(?:${rangeSep}${amtSuffix})?\\s*${suffixCur}`, 'giu'),
      '[COMP_REDACTED]'
    );
    // 3. Bare k/K salary ranges (e.g. 180k-210k, 180-210k, 180k to 210k) without matching "10k users"
    out = out.replace(
      /(?<![\d,])\d{2,3}(?:\.\d+)?\s*(?:[kK]\s*)?(?:[-–—]|\bto\b)\s*\d{2,3}(?:\.\d+)?\s*[kK](?![A-Za-z])/g,
      '[COMP_REDACTED]'
    );
    // 4. Bare comma-formatted ranges with explicit pay period (e.g. 180,000 - 210,000 per year)
    out = out.replace(
      /(?<![\d,])\d{1,3}(?:,\d{3}){1,2}\s*(?:[-–—]|\bto\b)\s*\d{1,3}(?:,\d{3}){1,2}\s*(?:per\s+(?:year|month|annum)|a\s+(?:year|month)|annually|monthly|\/\s*(?:yr|year|mo|month))\b/gi,
      '[COMP_REDACTED]'
    );
    return out;
  };
  const scrubJobs = (jobs) => {
    const out = {};
    for (const [id, job] of Object.entries(jobs || {})) {
      if (!job || typeof job !== 'object') continue;
      const copy = { ...job };
      // Preserve job.notes (required by exporter XSS/Unicode contract); scrub private contact/triage fields
      delete copy.triageNotes;
      delete copy.email;
      delete copy.recruiterEmail;
      delete copy.contactEmail;
      if (typeof copy.jdText === 'string') {
        copy.jdText = scrubEmailsInText(copy.jdText);
        if (hideAdvertisedComp) copy.jdText = scrubCompInText(copy.jdText);
      }
      if (typeof copy.description === 'string') {
        copy.description = scrubEmailsInText(copy.description);
        if (hideAdvertisedComp) copy.description = scrubCompInText(copy.description);
      }
      if (hideAdvertisedComp) {
        delete copy.salary;
        delete copy.salaryMin;
        delete copy.salaryMax;
        delete copy.salaryRange;
        delete copy.salaryText;
        delete copy.compensation;
        delete copy.comp;
        delete copy.advertisedSalary;
        delete copy.advertisedComp;
      }
      out[id] = copy;
    }
    return out;
  };
  const safeSnapshot = {
    ...snapshot,
    jobs: scrubJobs(snapshot.jobs),
    applications: scrubApplications(snapshot.applications)
  };
  const rawSettings = readWorkspaceSettings(workspaceDir).settings || {};
  const savedSettings = { ...rawSettings };
  delete savedSettings.salaryFloor;
  delete savedSettings.salaryTarget;

  const exportPayload = {
    ...safeSnapshot,
    dossier: publicDossierView(dossier),
    dashboard,
    settings: savedSettings,
    exportedAt,
    mode: 'offline-snapshot'
  };

  // 2. Resolve HTML template, CSS styles, and client JS
  const publicDir = options.publicDir ? path.resolve(options.publicDir) : path.join(__dirname, 'public');
  let htmlTemplate = getFallbackTemplate();
  let cssContent = getFallbackStyles();
  let jsContent = getFallbackScript();

  const indexPath = path.join(publicDir, 'index.html');
  const stylesPath = path.join(publicDir, 'styles.css');
  const altStylePath = path.join(publicDir, 'style.css');
  const appJsPath = path.join(publicDir, 'app.js');

  if (fs.existsSync(indexPath)) {
    htmlTemplate = fs.readFileSync(indexPath, 'utf8');
  }
  if (fs.existsSync(stylesPath)) {
    cssContent = fs.readFileSync(stylesPath, 'utf8');
  } else if (fs.existsSync(altStylePath)) {
    cssContent = fs.readFileSync(altStylePath, 'utf8');
  }
  if (fs.existsSync(appJsPath)) {
    jsContent = fs.readFileSync(appJsPath, 'utf8');
  }

  // 3. Inline CSS: Replace <link rel="stylesheet" ...> with <style>...</style>
  let inlinedHtml = htmlTemplate;
  const linkRegex = /<link\s+[^>]*rel=["']stylesheet["'][^>]*\/?>/i;
  if (linkRegex.test(inlinedHtml)) {
    inlinedHtml = inlinedHtml.replace(linkRegex, `<style>\n${cssContent}\n</style>`);
  } else if (inlinedHtml.includes('</head>')) {
    inlinedHtml = inlinedHtml.replace('</head>', `<style>\n${cssContent}\n</style>\n</head>`);
  } else {
    inlinedHtml = `<style>\n${cssContent}\n</style>\n` + inlinedHtml;
  }

  // 4. Inline Snapshot Data safely before client script
  const sanitizedJson = serializeSnapshotSafely(exportPayload);
  const dataScriptTag = `<script type="application/json" id="snapshot-data">\n${sanitizedJson}\n</script>`;

  // 5. Inline JavaScript: Replace <script ... src="...app.js"...></script> with dataScript + <script>...</script>
  const scriptRegex = /<script\s+[^>]*src=["'][^"']*app\.js["'][^>]*><\/script>/i;
  if (scriptRegex.test(inlinedHtml)) {
    inlinedHtml = inlinedHtml.replace(scriptRegex, `${dataScriptTag}\n<script>\n${jsContent}\n</script>`);
  } else if (inlinedHtml.includes('</body>')) {
    inlinedHtml = inlinedHtml.replace('</body>', `${dataScriptTag}\n<script>\n${jsContent}\n</script>\n</body>`);
  } else {
    inlinedHtml += `\n${dataScriptTag}\n<script>\n${jsContent}\n</script>`;
  }

  // 6. Replace template placeholders
  inlinedHtml = inlinedHtml
    .replace(/{{EXPORT_TIMESTAMP}}/g, exportedAt)
    .replace(/{{LAST_EVENT_ID}}/g, String(lastEventId));

  // 7. Security verification: Ensure zero remote assets
  verifyZeroRemoteAssets(inlinedHtml);

  // 8. Write to output file if requested
  let outFile = options.outFile;
  if (outFile) {
    outFile = path.resolve(outFile);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, inlinedHtml, 'utf8');
  }

  return {
    html: inlinedHtml,
    outFile,
    sizeBytes: Buffer.byteLength(inlinedHtml, 'utf8'),
    exportedAt,
    lastEventId,
    jobCount,
    dashboard
  };
}

module.exports = {
  exportDashboard,
  verifyZeroRemoteAssets,
  serializeSnapshotSafely,
  computeDashboardExtras,
  computeGlobalCoverage,
  loadDossierForWorkspace,
  publicDossierView,
  AGENT_CHARTER
};
