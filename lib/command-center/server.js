'use strict';

/**
 * JobHunt Crew — Local Command Center HTTP Server & REST API
 *
 * Implements:
 * 1. Strict 127.0.0.1 loopback binding with active remoteAddress & Host header validation.
 * 2. Polymorphic cryptographic session token authentication (X-Session-Token, Bearer, ?token=, Cookie).
 * 3. Complete REST API endpoints (/api/health, /api/snapshot, /api/decisions, /api/decision, /api/jobs, /api/runs, /api/export).
 * 4. Deterministic EventLedger recording with GuardrailEngine validation (human-only submission token).
 * 5. Static file serving with strict path traversal containment protection.
 * 6. Non-blocking graceful shutdown and zero external dependencies.
 *
 * @module lib/command-center/server
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventLedger } = require('../ledger/ledger');
const { replayLedger, reduceEvents } = require('../ledger/reducer');
const { GuardrailEngine, OPERATING_MODES, resolveOperatingMode, DEFAULT_AUTOMATION_POLICY, normalizeAutomationPolicy, evaluateAutomationPolicy, normalizeCountryCode } = require('../guardrails/engine');
const { CareerDossier } = require('../honest-cv/dossier');
const { VoiceHumanizer } = require('../honest-cv/voice-humanizer');
const { DocGenerator, listCvTemplates } = require('../honest-cv/doc-generator');
const { exportDashboard, computeGlobalCoverage, loadDossierForWorkspace, publicDossierView } = require('./exporter');
const { generateCareerInsights } = require('../operational/career-intelligence');
const { parseLinkedInAlertEmail, parseConnectionsCsv, matchWarmConnections } = require('../discovery/linkedin-importer');
const { readWorkspaceSettings, writeFileAtomicWithRetry, withSyncFileLock, getSettingsLockPath } = require('../utils/workspace-settings');
const { VERSION } = require('../cli/shared');

const TERMINAL_JOB_STATUSES = new Set(['closed', 'submitted', 'excluded', 'rejected']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff'
};

class CommandCenterServer {
  /**
   * @param {Object} [options]
   * @param {string} [options.workspaceDir] Workspace root directory (default: process.cwd())
   * @param {number} [options.port=8080] Port to listen on (0 for dynamic)
   * @param {string} [options.token] Session token (auto-generated if omitted)
   * @param {string} [options.publicDir] Static public directory
   */
  constructor(options = {}) {
    this.workspaceDir = options.workspaceDir ? path.resolve(options.workspaceDir) : process.cwd();
    this.requestedPort = options.port !== undefined ? parseInt(options.port, 10) : 8080;
    this.port = this.requestedPort;
    this.host = '127.0.0.1'; // Non-negotiable loopback binding
    this.token = options.token || crypto.randomBytes(24).toString('hex');
    // Dedicated scoped capture token (non-cookie headless capture clients ONLY; never embedded in bookmarklet).
    this.captureToken = options.captureToken || crypto.randomBytes(24).toString('hex');
    this.publicDir = options.publicDir ? path.resolve(options.publicDir) : path.join(__dirname, 'public');

    this.crewDir = path.join(this.workspaceDir, '.crew');
    this.ledgerPath = path.join(this.crewDir, 'ledger.jsonl');
    this.snapshotPath = path.join(this.crewDir, 'snapshot.json');
    this.lockPath = path.join(this.crewDir, 'ledger.lock');
    this.settingsPath = path.join(this.crewDir, 'settings.json');
    this.dossierPath = path.join(this.workspaceDir, 'dossier.json');

    this.ledger = new EventLedger({
      workspaceDir: this.workspaceDir,
      ledgerPath: this.ledgerPath,
      lockPath: this.lockPath
    });

    this.server = null;
    this.startTime = null;
    this.sockets = new Set();
    this.decisionsLog = [];
  }

  /**
   * Constant-time string comparison preventing timing attacks.
   */
  _timingSafeMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const bufA = Buffer.from(provided);
    const bufB = Buffer.from(expected);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  /**
   * Returns authentication method if valid, or null when unauthenticated.
   */
  _authenticateMethod(req, parsedUrl) {
    // 1. X-Session-Token header
    const xToken = req.headers['x-session-token'];
    if (xToken && this._timingSafeMatch(xToken, this.token)) return 'header';

    // 2. Authorization: Bearer <token> header
    const auth = req.headers['authorization'];
    if (auth && typeof auth === 'string' && auth.startsWith('Bearer ')) {
      const bearerToken = auth.slice(7).trim();
      if (this._timingSafeMatch(bearerToken, this.token)) return 'header';
    }

    // 3. Query parameter ?token=<token>
    const queryToken = parsedUrl.searchParams.get('token');
    if (queryToken && this._timingSafeMatch(queryToken, this.token)) return 'query';

    // 4. Session Cookie crew_session=<token>
    const cookieHeader = req.headers['cookie'];
    if (cookieHeader) {
      const match = cookieHeader.match(/(?:^|;\s*)crew_session=([^;]+)/);
      if (match && this._timingSafeMatch(match[1], this.token)) return 'cookie';
    }

    return null;
  }

  _authenticate(req, parsedUrl) {
    return this._authenticateMethod(req, parsedUrl) !== null;
  }

  _isAllowedLoopbackOrigin(originHeader) {
    if (!originHeader) return true;
    const allowed = new Set([
      `http://127.0.0.1:${this.port}`,
      `http://localhost:${this.port}`,
      `http://[::1]:${this.port}`
    ]);
    return allowed.has(String(originHeader).trim().toLowerCase());
  }

  /**
   * Safe path resolution with directory containment check preventing traversal attacks.
   */
  _resolveSafePublicPath(urlPath) {
    let decoded;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch (_) {
      return null;
    }

    if (decoded.includes('\0')) return null;

    if (decoded === '/' || decoded === '') {
      decoded = '/index.html';
    }

    const cleanSuffix = path.normalize(decoded).replace(/^(\.\.[\/\\])+/, '');
    const resolvedPath = path.resolve(this.publicDir, '.' + cleanSuffix);

    const relative = path.relative(this.publicDir, resolvedPath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return null;
    }

    return resolvedPath;
  }

  /**
   * Reads request body with a 1MB limit.
   */
  _readRequestBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      const MAX_BYTES = 1024 * 1024; // 1MB

      req.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > MAX_BYTES) {
          req.destroy(new Error('Payload too large'));
          reject(new Error('PAYLOAD_TOO_LARGE'));
          return;
        }
        chunks.push(buf);
      });

      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  /**
   * Helper to write JSON responses with standard security headers.
   */
  _sendJson(res, statusCode, data) {
    const payload = JSON.stringify(data);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; img-src 'self' data:;",
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });
    res.end(payload);
  }

  /**
   * Reads the current state from snapshot.json or replays the ledger.
   */
  async _getSnapshotState(rebuild = false) {
    if (rebuild || !fs.existsSync(this.snapshotPath)) {
      return await replayLedger({
        workspaceDir: this.workspaceDir,
        ledgerPath: this.ledgerPath,
        snapshotPath: this.snapshotPath,
        rebuild: true
      });
    }

    try {
      const raw = fs.readFileSync(this.snapshotPath, 'utf8');
      return JSON.parse(raw);
    } catch (_) {
      return await replayLedger({
        workspaceDir: this.workspaceDir,
        ledgerPath: this.ledgerPath,
        snapshotPath: this.snapshotPath,
        rebuild: true
      });
    }
  }

  /**
   * Main HTTP request router.
   */
  async _handleRequest(req, res) {
    // 1. Loopback Address Verification
    const remote = req.socket.remoteAddress;
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) {
      req.socket.destroy();
      return;
    }

    // 2. Host header rebinding guard (supports IPv4, localhost, and IPv6 [::1]:port; rejects empty Host)
    const hostHeader = req.headers['host'];
    if (!hostHeader || !String(hostHeader).trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad Request: Missing Host header' }));
      return;
    }
    let hostOnly = String(hostHeader).trim().toLowerCase();
    if (hostOnly.startsWith('[')) {
      const end = hostOnly.indexOf(']');
      hostOnly = end !== -1 ? hostOnly.slice(0, end + 1) : hostOnly;
    } else {
      hostOnly = hostOnly.split(':')[0];
    }
    if (hostOnly !== '127.0.0.1' && hostOnly !== 'localhost' && hostOnly !== '[::1]') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: Host header mismatch' }));
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(String(req.url || '/'), `http://${this.host}`);
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify({ error: 'Bad Request: Malformed URL' }));
      return;
    }
    const pathname = parsedUrl.pathname;

    // 2b. CSP-safe top-level GET /capture preview shell (exempt from SameSite=Strict cookie; contains ZERO secrets or writes).
    if (pathname === '/capture' && req.method === 'GET') {
      return this._handleGetCaptureShell(req, res);
    }

    // 2c. Headless scoped X-Capture-Token auth path for POST /api/capture (explicitly rejects cookie-only cross-origin auth).
    if (pathname === '/api/capture' && req.method === 'POST') {
      const capHeader = req.headers['x-capture-token'];
      if (capHeader !== undefined) {
        if (!this._timingSafeMatch(String(capHeader), this.captureToken)) {
          return this._sendJson(res, 401, { error: 'Unauthorized: Invalid X-Capture-Token' });
        }
        const originHeader = req.headers['origin'];
        if (originHeader && !this._isAllowedLoopbackOrigin(originHeader)) {
          return this._sendJson(res, 403, { error: 'Forbidden: Cross-origin capture blocked' });
        }
        return await this._handlePostCapture(req, res, { authMode: 'capture_token' });
      }
      // Fall through to standard session auth (requires X-Session-Token / Bearer or same-origin JSON + cookie)
      const capAuth = this._authenticateMethod(req, parsedUrl);
      if (!capAuth || capAuth === 'query') {
        return this._sendJson(res, 401, { error: 'Unauthorized: POST /api/capture requires X-Capture-Token or authenticated session token.' });
      }
      const originHeader = req.headers['origin'];
      if (originHeader && !this._isAllowedLoopbackOrigin(originHeader)) {
        return this._sendJson(res, 403, { error: 'Forbidden: Cross-origin loopback CSRF blocked' });
      }
      if (capAuth === 'cookie') {
        return this._sendJson(res, 403, { error: 'Forbidden: Cookie-only POST /api/capture is rejected; pass X-Session-Token or X-Capture-Token.' });
      }
      return await this._handlePostCapture(req, res, { authMode: capAuth });
    }

    // 3. Session Authentication Gate
    const authMethod = this._authenticateMethod(req, parsedUrl);
    if (!authMethod) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'WWW-Authenticate': 'Bearer realm="JobHunt Crew Command Center"',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY'
      });
      res.end(JSON.stringify({
        error: 'Unauthorized',
        message: 'Missing or invalid session token. Provide X-Session-Token header, Bearer token, or ?token= query parameter.'
      }));
      return;
    }

    // 3b. Cross-port loopback CSRF protection on mutating requests
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
      const originHeader = req.headers['origin'];
      if (originHeader && !this._isAllowedLoopbackOrigin(originHeader)) {
        return this._sendJson(res, 403, {
          error: 'Forbidden: Cross-origin loopback CSRF blocked',
          message: `Origin "${originHeader}" does not match server origin.`
        });
      }
      if (authMethod === 'cookie') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
          return this._sendJson(res, 403, {
            error: 'Forbidden: Cookie-authenticated mutations require application/json Content-Type'
          });
        }
      }
    }

    // Accept ?token= ONLY on the root navigation request (set HttpOnly cookie + redirect off query string if HTML).
    const queryTokenPresent = Boolean(parsedUrl.searchParams.get('token'));
    if (queryTokenPresent && pathname !== '/' && authMethod === 'query') {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(JSON.stringify({ error: 'Unauthorized: Query token is permitted only on /; use X-Session-Token, Bearer, or session cookie.' }));
      return;
    }
    if (pathname === '/' && queryTokenPresent) {
      res.setHeader('Set-Cookie', `crew_session=${this.token}; HttpOnly; SameSite=Strict; Path=/`);
      res.setHeader('Referrer-Policy', 'no-referrer');
    }

    // 4. REST API Routing
    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        return this._handleGetHealth(req, res);
      }
      if (pathname === '/api/snapshot' && req.method === 'GET') {
        return await this._handleGetSnapshot(req, res, parsedUrl);
      }
      if (pathname === '/api/decisions' && req.method === 'GET') {
        return await this._handleGetDecisions(req, res);
      }
      if (pathname === '/api/dossier' && req.method === 'GET') {
        return this._handleGetDossier(req, res);
      }
      if (pathname === '/api/decision' && req.method === 'POST') {
        return await this._handlePostDecision(req, res);
      }
      if (pathname === '/api/jobs' && req.method === 'GET') {
        return await this._handleGetJobs(req, res, parsedUrl);
      }
      if (pathname === '/api/runs' && req.method === 'GET') {
        return await this._handleGetRuns(req, res, parsedUrl);
      }
      if (pathname === '/api/settings' && req.method === 'GET') {
        return this._handleGetSettings(req, res);
      }
      if (pathname === '/api/settings' && req.method === 'POST') {
        return await this._handlePostSettings(req, res);
      }
      if (pathname === '/api/coverage' && req.method === 'GET') {
        return this._sendJson(res, 200, computeGlobalCoverage());
      }
      if (pathname === '/api/analytics' && req.method === 'GET') {
        return await this._handleGetAnalytics(req, res, parsedUrl);
      }
      if (pathname === '/api/alerts' && req.method === 'GET') {
        const { scanClosingSoonAlerts } = require('../operational/alerts');
        const snap = await this._getSnapshotState();
        const hours = Math.min(720, Math.max(1, Number(parsedUrl.searchParams.get('windowHours') || 168)));
        return this._sendJson(res, 200, { alerts: scanClosingSoonAlerts(snap, hours), zeroAgePenalty: true });
      }
      if (pathname === '/api/digest' && req.method === 'GET') {
        const { generateWeeklyDigest } = require('../operational/career-intelligence');
        const snap = await this._getSnapshotState();
        const events = this.ledger.readEvents();
        let dossier = {};
        for (const p of [path.join(this.crewDir, 'dossier.json'), this.dossierPath]) {
          if (fs.existsSync(p)) {
            try { dossier = JSON.parse(fs.readFileSync(p, 'utf8')); break; } catch (_) {}
          }
        }
        return this._sendJson(res, 200, generateWeeklyDigest(dossier, events, snap));
      }
      if (pathname === '/api/latency' && req.method === 'GET') {
        const { analyzeRejectionLatency } = require('../operational/career-intelligence');
        return this._sendJson(res, 200, analyzeRejectionLatency(this.ledger.readEvents(), await this._getSnapshotState()));
      }
      if (pathname === '/api/discards' && req.method === 'GET') {
        const { analyzeDiscards } = require('../operational/career-intelligence');
        return this._sendJson(res, 200, analyzeDiscards(this.ledger.readEvents(), await this._getSnapshotState()));
      }
      if (pathname === '/api/linkedin-import' && req.method === 'POST') {
        return await this._handlePostLinkedInImport(req, res);
      }
      if (pathname === '/api/warm-connections' && req.method === 'POST') {
        return await this._handlePostWarmConnections(req, res);
      }
      if (pathname === '/api/humanize' && req.method === 'POST') {
        return await this._handlePostHumanize(req, res);
      }
      if (pathname === '/api/preview' && req.method === 'POST') {
        return await this._handlePostPreview(req, res);
      }
      if ((pathname === '/api/export' || pathname === '/export') && req.method === 'GET') {
        return await this._handleGetExport(req, res);
      }

      // API 404
      if (pathname.startsWith('/api/')) {
        return this._sendJson(res, 404, { error: `Endpoint not found: ${req.method} ${pathname}` });
      }

      // 5. Static File Serving
      return this._handleStaticFile(req, res, pathname);
    } catch (err) {
      console.error(`[COMMAND_CENTER_ERROR] ${err.message}`, err.stack);
      this._sendJson(res, 500, {
        error: 'Internal Server Error',
        message: err.message
      });
    }
  }

  // ==========================================================================
  // REST Endpoint Handlers
  // ==========================================================================

  _handleGetCaptureShell(req, res) {
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'">
<title>JobHunt Crew — Capture Preview</title>
<style>body{font-family:system-ui,sans-serif;max-width:680px;margin:2rem auto;padding:0 1rem;background:#0f172a;color:#e2e8f0}label{display:block;margin:.75rem 0 .25rem;font-size:.85rem;color:#94a3b8}input,textarea{width:100%;padding:.5rem;border:1px solid #334155;border-radius:6px;background:#1e293b;color:#f8fafc;box-sizing:border-box}button{margin-top:1rem;padding:.6rem 1.2rem;border:0;border-radius:6px;background:#2563eb;color:#fff;font-weight:600;cursor:pointer}#status{margin-top:1rem;font-size:.9rem}</style>
</head>
<body>
<h1>Capture Job Preview</h1>
<p style="color:#94a3b8;font-size:.9rem">Review before saving. Nothing is written until you confirm.</p>
<form id="f">
  <label>Job URL</label><input id="url" required type="url">
  <label>Title</label><input id="title" required>
  <label>Company</label><input id="company" required>
  <label>Location</label><input id="location">
  <label>Explicit Deadline (optional YYYY-MM-DD)</label><input id="deadlineAt" placeholder="YYYY-MM-DD">
  <label>Job Description (sanitized as untrusted)</label><textarea id="description" rows="6"></textarea>
  <label>Session Token (local Command Center token)</label><input id="tok" type="password" placeholder="Paste X-Session-Token">
  <button type="submit">Confirm &amp; Save as Discovered</button>
</form>
<div id="status"></div>
<script>
try {
  const hash = location.hash.startsWith('#capture=') ? location.hash.slice(9) : '';
  if (hash) {
    const b64 = hash.replace(/-/g,'+').replace(/_/g,'/');
    const data = JSON.parse(decodeURIComponent(escape(atob(b64))));
    for (const k of ['url','title','company','location','description','deadlineAt']) {
      if (typeof data[k] === 'string') document.getElementById(k).value = data[k];
    }
    history.replaceState(null,'',location.pathname);
  }
} catch (_) {}
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const status = document.getElementById('status');
  const payload = {
    url: document.getElementById('url').value,
    title: document.getElementById('title').value,
    company: document.getElementById('company').value,
    location: document.getElementById('location').value,
    deadlineAt: document.getElementById('deadlineAt').value || undefined,
    description: document.getElementById('description').value
  };
  const tok = document.getElementById('tok').value.trim();
  const r = await fetch('/api/capture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': tok },
    body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  status.textContent = r.ok ? ('Saved as discovered: ' + (j.jobId || 'ok')) : ('Error ' + r.status + ': ' + (j.error || 'failed'));
});
</script>
</body></html>`;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(html);
  }

  async _handlePostCapture(req, res) {
    const MAX_CAPTURE_BYTES = 64 * 1024;
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return this._sendJson(res, 415, { error: 'Content-Type must be application/json' });
    }
    let rawBody;
    try {
      rawBody = await new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let done = false;
        req.on('data', (chunk) => {
          if (done) return;
          size += chunk.length;
          if (size > MAX_CAPTURE_BYTES) {
            done = true;
            req.resume();
            reject(new Error('PAYLOAD_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
        req.on('error', (err) => { if (!done) { done = true; reject(err); } });
      });
    } catch (err) {
      if (err.message === 'PAYLOAD_TOO_LARGE') {
        return this._sendJson(res, 413, { error: 'Capture payload exceeds 64KB limit' });
      }
      return this._sendJson(res, 400, { error: 'Failed to read capture body' });
    }
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }
    const { validatePublicUrl } = require('../discovery/portal-discovery');
    const { sanitizeUntrustedText, detectPromptInjection } = require('../guardrails/untrusted-content');
    const { normalizeJobUrl, generateRequisitionKey, checkDuplicateRequisition } = require('../guardrails/dedup');
    const rawUrl = String(body.url || '').trim();
    const title = String(body.title || '').trim();
    const company = String(body.company || '').trim();
    if (!rawUrl || !title || !company) {
      return this._sendJson(res, 400, { error: 'Capture requires url, title, and company.' });
    }
    try {
      validatePublicUrl(rawUrl);
    } catch (err) {
      return this._sendJson(res, 400, { error: `SSRF_BLOCKED: ${err.message}` });
    }
    const rawDesc = String(body.description || body.jdText || '');
    const injection = detectPromptInjection(rawDesc);
    const description = sanitizeUntrustedText(rawDesc).slice(0, 50000);
    const cleanUrl = normalizeJobUrl(rawUrl);
    const reqKey = generateRequisitionKey(company, title, cleanUrl, { location: body.location || '' });
    const snap = await this._getSnapshotState();
    const existingJobs = Object.values((snap && snap.jobs) || {});
    const jobId = `job_${reqKey.slice(0, 10)}`;
    const candidate = {
      id: jobId,
      title: sanitizeUntrustedText(title).slice(0, 240),
      company: sanitizeUntrustedText(company).slice(0, 240),
      location: sanitizeUntrustedText(String(body.location || 'Unknown')).slice(0, 160),
      url: cleanUrl,
      requisitionKey: reqKey,
      channel: 'capture',
      source: 'capture',
      description,
      deadlineAt: body.deadlineAt || body.closingDate || undefined,
      deadlineEvidence: body.deadlineAt || body.closingDate ? 'user_captured_explicit_deadline' : undefined
    };
    const dup = checkDuplicateRequisition(existingJobs, candidate, { throwOnError: false });
    if (dup.isDuplicate) {
      return this._sendJson(res, 200, { ok: true, duplicate: true, jobId: dup.existingJob ? dup.existingJob.id : jobId });
    }
    // Capture strictly caps state at 'discovered' — never auto-shortlists or auto-submits.
    await this.ledger.appendEvent({ event: 'JOB_DISCOVERED', actor: 'human:capture', payload: candidate });
    await replayLedger({ workspaceDir: this.workspaceDir, ledgerPath: this.ledgerPath, snapshotPath: this.snapshotPath, rebuild: false });
    return this._sendJson(res, 201, {
      ok: true,
      duplicate: false,
      jobId,
      status: 'discovered',
      untrustedRiskLevel: injection.riskLevel,
      untrustedWarningsCount: injection.findings.length
    });
  }

  _handleGetHealth(req, res) {
    const uptimeSeconds = this.startTime ? Number(((Date.now() - this.startTime) / 1000).toFixed(2)) : 0;
    const ledgerExists = fs.existsSync(this.ledgerPath);
    const snapshotExists = fs.existsSync(this.snapshotPath);

    let snapshotMeta = { exists: snapshotExists, lastEventId: 0, updatedAt: null };
    if (snapshotExists) {
      try {
        const snap = JSON.parse(fs.readFileSync(this.snapshotPath, 'utf8'));
        snapshotMeta.lastEventId = snap.lastEventId || 0;
        snapshotMeta.updatedAt = snap.updatedAt || null;
      } catch (_) {}
    }

    this._sendJson(res, 200, {
      status: 'ok',
      server: 'jobhunt-crew-command-center',
      version: VERSION,
      uptimeSeconds,
      workspace: this.workspaceDir,
      timestamp: new Date().toISOString(),
      storage: {
        ledgerExists,
        ledgerPath: this.ledgerPath,
        ledgerSize: ledgerExists ? fs.statSync(this.ledgerPath).size : 0,
        snapshotExists,
        snapshotPath: this.snapshotPath,
        snapshotLastEventId: snapshotMeta.lastEventId,
        snapshotUpdatedAt: snapshotMeta.updatedAt
      },
      memory: process.memoryUsage()
    });
  }

  async _handleGetSnapshot(req, res, parsedUrl) {
    const rebuild = parsedUrl.searchParams.get('rebuild') === 'true';
    const state = await this._getSnapshotState(rebuild);
    this._sendJson(res, 200, state);
  }

  _handleGetDossier(req, res) {
    const dossier = loadDossierForWorkspace(this.workspaceDir);
    if (!dossier) {
      return this._sendJson(res, 404, { error: 'Dossier not found', dossier: null });
    }
    return this._sendJson(res, 200, publicDossierView(dossier));
  }

  async _handleGetDecisions(req, res) {
    const state = await this._getSnapshotState();
    const unconfirmedClaims = [];
    const shortlistedRoles = [];
    const readyPacks = [];
    const outreachPending = [];
    const excludedRoles = [];

    // 1. Unconfirmed Claims from dossier.json (.crew fallback, exporter order)
    {
      try {
        const parsed = loadDossierForWorkspace(this.workspaceDir);
        const claims = parsed && Array.isArray(parsed.claims) ? parsed.claims : [];
        for (const c of claims) {
          if (c.status === 'CONFIRM') {
            unconfirmedClaims.push({
              claimId: c.id,
              employerId: c.employerId,
              category: c.category,
              text: c.text,
              clarificationPrompt: c.clarificationPrompt,
              status: c.status
            });
          }
        }
      } catch (_) {}
    }

    // 2. Roles, Packs, Outreach, Exclusions from Snapshot
    const settings = this._readSettings();
    const hiddenByRules = [];
    const flaggedRoles = [];
    const unhiddenActive = [];
    const unhiddenSet = new Set(settings.unhiddenIds || []);
    const jobs = Object.values(state.jobs || {});
    for (const job of jobs) {
      const statusLow = String(job.status || '').toLowerCase();
      const isTerminal = TERMINAL_JOB_STATUSES.has(statusLow);
      const policyResult = isTerminal
        ? { hidden: false, flagged: false, reasons: [], overriddenByUser: false }
        : evaluateAutomationPolicy(job, settings.automationPolicy, {
            score: job.score,
            unhiddenIds: settings.unhiddenIds
          });
      if (!isTerminal && unhiddenSet.has(String(job.id))) {
        unhiddenActive.push({
          jobId: job.id,
          title: job.title,
          company: job.company,
          location: job.location
        });
      }
      if (policyResult.hidden) {
        hiddenByRules.push({
          jobId: job.id,
          title: job.title,
          company: job.company,
          location: job.location,
          reasons: policyResult.reasons,
          reversible: true
        });
      }
      if (policyResult.flagged) {
        flaggedRoles.push({
          jobId: job.id,
          title: job.title,
          company: job.company,
          location: job.location,
          flagged: true,
          flagReasons: policyResult.reasons
        });
      }
      if (job.status === 'shortlisted' && !policyResult.hidden) {
        shortlistedRoles.push({
          jobId: job.id,
          title: job.title,
          company: job.company,
          location: job.location,
          score: job.score,
          url: job.canonicalUrl || job.url,
          channel: job.channel,
          flagged: Boolean(policyResult.flagged),
          flagReasons: policyResult.flagged ? policyResult.reasons : []
        });
      } else if (job.status === 'excluded' || (job.status === 'closed' && job.closedReason === 'not_interested')) {
        excludedRoles.push({
          jobId: job.id,
          title: job.title,
          company: job.company,
          closedReason: job.closedReason
        });
      }
    }

    const { evaluateApplicationReadiness } = require('../guardrails/readiness');
    const apps = Object.values(state.applications || {});
    for (const app of apps) {
      const job = state.jobs && state.jobs[app.jobId] ? state.jobs[app.jobId] : null;
      if (job && (job.status === 'excluded' || job.status === 'closed' || job.status === 'submitted')) continue;
      if (app.status === 'submitted' || app.confirmedByHuman) continue;
      const readiness = evaluateApplicationReadiness(state, app.jobId);
      if (readiness.ok) {
        readyPacks.push({
          jobId: app.jobId,
          company: (job && job.company) || 'Enterprise',
          title: (job && job.title) || 'Role',
          applyPackPath: app.applyPackPath || `applications/${app.jobId}/apply-pack.md`,
          verdict: (app.review && app.review.verdict) || 'UNREVIEWED',
          verifiedClaimsCount: app.draft && app.draft.claimsUsed ? app.draft.claimsUsed.length : 0
        });
      }
    }

    const outreachMap = state.outreach || {};
    for (const [jobId, out] of Object.entries(outreachMap)) {
      if (out && !out.approved) {
        outreachPending.push({
          jobId,
          persona: out.persona,
          channel: out.channel || 'linkedin',
          charCount: Array.from(out.text || '').length,
          text: out.text
        });
      }
    }

    const totalPending = unconfirmedClaims.length + shortlistedRoles.length + readyPacks.length + outreachPending.length;

    this._sendJson(res, 200, {
      totalPending,
      counts: {
        unconfirmedClaims: unconfirmedClaims.length,
        shortlistedRoles: shortlistedRoles.length,
        readyPacks: readyPacks.length,
        outreachPending: outreachPending.length,
        excludedRoles: excludedRoles.length,
        hiddenByRules: hiddenByRules.length,
        flaggedRoles: flaggedRoles.length,
        unhiddenActive: unhiddenActive.length
      },
      decisions: {
        unconfirmedClaims,
        shortlistedRoles,
        readyPacks,
        outreachPending,
        excludedRoles,
        hiddenByRules,
        flaggedRoles,
        unhiddenActive
      }
    });
  }

  async _handlePostDecision(req, res) {
    let rawBody = '';
    try {
      rawBody = await this._readRequestBody(req);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Request body exceeds 1MB limit' });
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }

    const decType = String(body.type || body.decision || body.action || '').toUpperCase();
    const jobId = body.jobId || (body.payload && body.payload.jobId);
    const claimId = body.claimId || (body.payload && body.payload.claimId);
    // Reject non-human actor spoofing explicitly; always derive 'human:web' from authenticated UI session.
    if (body.actor !== undefined && body.actor !== null) {
      const rawActor = String(body.actor).replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD\u034F\u061C\u0000-\u001F\u007F]/g, '').trim();
      if (rawActor && !(rawActor === 'human' || (rawActor.startsWith('human:') && rawActor.slice('human:'.length).trim().length > 0))) {
        return this._sendJson(res, 400, {
          error: 'GUARDRAIL_VIOLATION / Guardrail Violation: Automated actors (agent:*) are strictly forbidden from submitting or performing human UI decisions.',
          message: 'Automated actors (agent:*) are strictly forbidden from submitting or performing human UI decisions.'
        });
      }
    }
    const actor = 'human:web';
    const decisionId = body.id || `dec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    try {
      let eventName = 'DECISION_RECORDED';
      let payload = Object.assign({}, body.payload || {});

      if (decType === 'ROLE_SHORTLISTED' || decType === 'SHORTLIST' || decType === 'SELECT') {
        eventName = 'JOB_SELECTED';
        payload.jobId = jobId;
        payload.decision = 'apply';
        payload.decisionType = 'apply';
        payload.decisionId = decisionId;
      } else if (decType === 'ROLE_PARKED' || decType === 'PARK') {
        eventName = 'JOB_PARKED';
        payload.jobId = jobId;
        payload.decision = 'park';
        payload.decisionType = 'park';
        payload.decisionId = decisionId;
        payload.reason = body.reason || payload.reason || 'User parked via Command Center';
      } else if (decType === 'ROLE_EXCLUDED' || decType === 'EXCLUDE' || decType === 'NOT_INTERESTED') {
        // Reversible candidate preference — NEVER invent employer closure evidence!
        eventName = 'JOB_EXCLUDED';
        payload.jobId = jobId;
        payload.reason = body.reason || payload.reason || 'not_interested';
      } else if (decType === 'CLAIM_CONFIRMED' || decType === 'CONFIRM_CLAIM') {
        eventName = 'CLAIM_CONFIRMED';
        payload.claimId = claimId;
        payload.evidence = body.evidence || payload.evidence || 'Confirmed by candidate via Command Center';
        payload.confirmedAt = new Date().toISOString();

        // Update canonical dossier (.crew/dossier.json preferred over root dossier.json) atomically AFTER ledger append below.
        payload._confirmDossierUpdate = true;
      } else if (decType === 'PACK_APPROVED' || decType === 'APPROVE_PACK') {
        eventName = 'DECISION_RECORDED';
        payload.jobId = jobId;
        payload.decision = 'pack_approved';
        payload.decisionType = 'pack_approved';
        payload.verdict = 'APPROVE';
        payload.decisionId = decisionId;
      } else if (decType === 'APPLICATION_SUBMITTED' || decType === 'MARK_SUBMITTED' || decType === 'SUBMIT') {
        eventName = 'APPLICATION_SUBMITTED';
        payload.jobId = jobId;
        const subToken = body.token || payload.token;

        // Guardrail verification (strict human-only submit + shared fail-closed draftHash readiness gate)
        GuardrailEngine.validateSubmission(actor, jobId, subToken);
        const snap = await this._getSnapshotState();
        const snapJob = snap.jobs && jobId ? snap.jobs[jobId] : null;
        const snapApp = snap.applications && jobId ? snap.applications[jobId] : null;
        if ((snapJob && snapJob.status === 'submitted') || (snapApp && (snapApp.status === 'submitted' || snapApp.confirmedByHuman === true))) {
          return this._sendJson(res, 409, {
            error: 'GUARDRAIL_VIOLATION',
            message: 'Application has already been submitted.'
          });
        }
        const { evaluateApplicationReadiness } = require('../guardrails/readiness');
        const readiness = evaluateApplicationReadiness(snap, jobId);
        if (!readiness.ok) {
          return this._sendJson(res, 409, {
            error: 'GUARDRAIL_VIOLATION',
            message: `Application cannot be marked submitted: ${readiness.reasons.join(' ')}`
          });
        }
        payload.token = subToken;
        payload.submittedAt = new Date().toISOString();
      } else if (decType === 'OUTREACH_APPROVED' || decType === 'APPROVE_OUTREACH') {
        eventName = 'OUTREACH_APPROVED';
        payload.jobId = jobId;
        payload.persona = body.persona || payload.persona || 'RECRUITER';
        payload.text = body.text || payload.text || '';
        payload.approvedAt = new Date().toISOString();
      } else if (decType === 'EXCLUSION_RESTORED' || decType === 'RESTORE_EXCLUSION') {
        eventName = 'EXCLUSION_RESTORED';
        payload.jobId = jobId;
        payload.restoredAt = new Date().toISOString();
      } else {
        // Fallback generic recording
        eventName = 'DECISION_RECORDED';
        payload.decisionId = decisionId;
        payload.type = decType.toLowerCase();
        payload.jobId = jobId;
      }

      const confirmDossierUpdate = payload._confirmDossierUpdate === true;
      delete payload._confirmDossierUpdate;

      // Append event to ledger under atomic lock
      const recordedEvent = await this.ledger.appendEvent({
        event: eventName,
        actor,
        payload
      });

      // Synchronously update snapshot
      await replayLedger({
        workspaceDir: this.workspaceDir,
        ledgerPath: this.ledgerPath,
        snapshotPath: this.snapshotPath,
        rebuild: false
      });

      if (confirmDossierUpdate && claimId) {
        const crewDossier = path.join(this.crewDir, 'dossier.json');
        const targetDossier = fs.existsSync(crewDossier) ? crewDossier : this.dossierPath;
        if (fs.existsSync(targetDossier)) {
          try {
            const dossier = JSON.parse(fs.readFileSync(targetDossier, 'utf8'));
            if (Array.isArray(dossier.claims)) {
              const c = dossier.claims.find(x => x.id === claimId || `[${x.id}]` === claimId);
              if (c) {
                c.status = 'VERIFIED';
                delete c.pendingConfirmation;
                c.evidence = payload.evidence;
                c.updatedAt = payload.confirmedAt;
                writeFileAtomicWithRetry(targetDossier, JSON.stringify(dossier, null, 2));
              }
            }
          } catch (_) {}
        }
      }

      if (jobId && (eventName === 'JOB_SELECTED' || payload.decisionType === 'shortlist_confirm' || decType === 'SHORTLIST_CONFIRM')) {
        try {
          const state = await this._getSnapshotState();
          const snapJob = state.jobs ? state.jobs[jobId] : null;
          if (snapJob) {
            const { DiscoveryEngine } = require('../discovery');
            const engine = new DiscoveryEngine({ workspaceDir: this.workspaceDir });
            engine.archiveShortlistedJd(
              { ...snapJob, url: snapJob.canonicalUrl || snapJob.url, description: snapJob.description || (body.payload && body.payload.description) || body.description },
              { shortlisted: true, score: snapJob.score, verdict: 'shortlisted' },
              {}
            );
          }
        } catch (_) {}
      }

      this.decisionsLog.push(body);

      this._sendJson(res, 200, {
        status: 'recorded',
        decisionId,
        eventId: recordedEvent.id !== undefined ? recordedEvent.id : recordedEvent.seq,
        eventType: eventName,
        jobId: jobId || null,
        timestamp: recordedEvent.timestamp
      });
    } catch (gErr) {
      const isGuardrail = gErr.message && gErr.message.includes('GUARDRAIL_VIOLATION');
      this._sendJson(res, isGuardrail ? 400 : 500, {
        error: isGuardrail ? 'Guardrail Violation' : 'Decision Processing Error',
        message: gErr.message
      });
    }
  }

  async _handleGetJobs(req, res, parsedUrl) {
    const state = await this._getSnapshotState();
    let jobs = Object.values(state.jobs || {});

    // Filters
    const statusParam = parsedUrl.searchParams.get('status');
    if (statusParam && statusParam !== 'all') {
      const allowed = statusParam.split(',').map(s => s.trim().toLowerCase());
      jobs = jobs.filter(j => allowed.includes(String(j.status || '').toLowerCase()));
    }

    const minScore = parseFloat(parsedUrl.searchParams.get('minScore'));
    if (!isNaN(minScore)) {
      jobs = jobs.filter(j => typeof j.score === 'number' && j.score >= minScore);
    }

    const locationQuery = (parsedUrl.searchParams.get('location') || parsedUrl.searchParams.get('country') || '').toLowerCase();
    if (locationQuery) {
      jobs = jobs.filter(j => String(j.location || '').toLowerCase().includes(locationQuery));
    }

    const titleQuery = (parsedUrl.searchParams.get('title') || parsedUrl.searchParams.get('role') || '').toLowerCase();
    if (titleQuery) {
      jobs = jobs.filter(j => String(j.title || '').toLowerCase().includes(titleQuery));
    }

    const companyQuery = (parsedUrl.searchParams.get('company') || '').toLowerCase();
    if (companyQuery) {
      jobs = jobs.filter(j => String(j.company || '').toLowerCase().includes(companyQuery));
    }

    const channelQuery = (parsedUrl.searchParams.get('channel') || '').toLowerCase();
    if (channelQuery) {
      jobs = jobs.filter(j => String(j.channel || '').toLowerCase() === channelQuery);
    }

    // Sorting
    const sort = parsedUrl.searchParams.get('sort') || 'score_desc';
    jobs.sort((a, b) => {
      if (sort === 'score_desc') return (b.score || 0) - (a.score || 0);
      if (sort === 'score_asc') return (a.score || 0) - (b.score || 0);
      if (sort === 'date_desc') return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
      if (sort === 'date_asc') return new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0);
      if (sort === 'company_asc') return String(a.company || '').localeCompare(String(b.company || ''));
      if (sort === 'title_asc') return String(a.title || '').localeCompare(String(b.title || ''));
      return 0;
    });

    const total = Object.keys(state.jobs || {}).length;
    const filtered = jobs.length;
    const limit = Math.min(Math.max(parseInt(parsedUrl.searchParams.get('limit'), 10) || 50, 1), 200);
    const offset = Math.max(parseInt(parsedUrl.searchParams.get('offset'), 10) || 0, 0);

    const paginated = jobs.slice(offset, offset + limit);
    const settings = this._readSettings();
    const unhiddenSet = new Set(settings.unhiddenIds || []);
    const enriched = paginated.map(job => {
      const statusLow = String(job.status || '').toLowerCase();
      if (TERMINAL_JOB_STATUSES.has(statusLow)) {
        return { ...job, flagged: false, flagReasons: [], hiddenByPolicy: false, overriddenByUser: false };
      }
      const res = evaluateAutomationPolicy(job, settings.automationPolicy, {
        score: job.score,
        unhiddenIds: settings.unhiddenIds
      });
      return {
        ...job,
        flagged: Boolean(res.flagged),
        flagReasons: res.flagged ? res.reasons : [],
        hiddenByPolicy: Boolean(res.hidden),
        overriddenByUser: unhiddenSet.has(String(job.id))
      };
    });

    this._sendJson(res, 200, {
      total,
      filtered,
      limit,
      offset,
      jobs: enriched
    });
  }

  async _handleGetRuns(req, res, parsedUrl) {
    const limit = Math.min(Math.max(parseInt(parsedUrl.searchParams.get('limit'), 10) || 100, 1), 500);
    const fromId = parseInt(parsedUrl.searchParams.get('fromId'), 10) || undefined;
    const toId = parseInt(parsedUrl.searchParams.get('toId'), 10) || undefined;
    const actor = parsedUrl.searchParams.get('actor') || undefined;
    const event = parsedUrl.searchParams.get('event') || undefined;

    const events = this.ledger.readEvents({ limit, fromId, toId, actor, event });

    // Aggregate summary
    const agentSummary = {};
    for (const e of events) {
      const act = e.actor || 'system';
      if (!agentSummary[act]) {
        agentSummary[act] = { eventCount: 0, lastActive: e.timestamp };
      }
      agentSummary[act].eventCount++;
      if (new Date(e.timestamp) > new Date(agentSummary[act].lastActive)) {
        agentSummary[act].lastActive = e.timestamp;
      }
    }

    this._sendJson(res, 200, {
      totalEvents: events.length,
      returnedEvents: events.length,
      agentRunsSummary: agentSummary,
      events
    });
  }

  _readRawSettings() {
    return readWorkspaceSettings(this.workspaceDir).settings;
  }

  _writeRawSettings(obj) {
    writeFileAtomicWithRetry(this.settingsPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  }

  _readSettings() {
    const saved = this._readRawSettings();
    let active;
    try {
      active = resolveOperatingMode(saved.operatingMode);
    } catch (_) {
      active = resolveOperatingMode(undefined);
    }
    const templates = listCvTemplates().map(t => ({ id: t.id, label: t.label || t.id, rtl: Boolean(t.rtl) }));
    const validTplIds = new Set(['auto', ...templates.map(t => t.id)]);
    const preferredCvTemplate = (typeof saved.preferredCvTemplate === 'string' && validTplIds.has(saved.preferredCvTemplate))
      ? saved.preferredCvTemplate
      : 'auto';
    const automationPolicy = normalizeAutomationPolicy(saved.automationPolicy || DEFAULT_AUTOMATION_POLICY);
    const targetCountries = Array.isArray(saved.targetCountries)
      ? saved.targetCountries.map(x => String(x || '').trim().toUpperCase()).filter(Boolean)
      : [];
    const workModes = Array.isArray(saved.workModes)
      ? saved.workModes.map(x => String(x || '').trim().toLowerCase()).filter(m => ['remote', 'hybrid', 'onsite'].includes(m))
      : [];
    const unhiddenIds = Array.isArray(saved.unhiddenIds)
      ? [...new Set(saved.unhiddenIds.map(x => String(x || '').trim()).filter(Boolean))]
      : [];

    return {
      operatingMode: active.id,
      preferredCvTemplate,
      automationPolicy,
      targetCountries,
      workModes,
      unhiddenIds,
      active,
      availableModes: Object.values(OPERATING_MODES),
      templates,
      formats: ['html', 'docx', 'pdf', 'txt', 'tex']
    };
  }

  _handleGetSettings(req, res) {
    return this._sendJson(res, 200, this._readSettings());
  }

  async _handlePostSettings(req, res) {
    let rawBody = '';
    try {
      rawBody = await this._readRequestBody(req);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Request body exceeds 1MB limit' });
    }
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return this._sendJson(res, 400, { error: 'Settings payload must be a JSON object' });
    }

    let result;
    try {
      result = withSyncFileLock(getSettingsLockPath(this.workspaceDir), () => {
        const readRes = readWorkspaceSettings(this.workspaceDir);
        if (readRes.corrupt) {
          const err = new Error(readRes.error);
          err.statusCode = 409;
          throw err;
        }
        const current = readRes.settings || {};
        const next = { ...current };

        if (body.operatingMode !== undefined || body.mode !== undefined) {
          let active;
          try {
            active = resolveOperatingMode(body.operatingMode !== undefined ? body.operatingMode : body.mode);
          } catch (err) {
            err.statusCode = 400;
            err.isGuardrail = true;
            throw err;
          }
          next.operatingMode = active.id;
        }

        if (body.preferredCvTemplate !== undefined) {
          const validTplIds = new Set(['auto', ...listCvTemplates().map(t => t.id)]);
          const requested = String(body.preferredCvTemplate || 'auto').trim();
          if (!validTplIds.has(requested)) {
            const err = new Error(`Unsupported preferredCvTemplate "${requested}"`);
            err.statusCode = 400;
            throw err;
          }
          next.preferredCvTemplate = requested;
        }

        let policyDraft = { ...(current.automationPolicy || DEFAULT_AUTOMATION_POLICY) };
        if (body.automationPolicy !== undefined) {
          if (!body.automationPolicy || typeof body.automationPolicy !== 'object' || Array.isArray(body.automationPolicy)) {
            const err = new Error('automationPolicy must be an object');
            err.statusCode = 400;
            throw err;
          }
          policyDraft = { ...policyDraft, ...body.automationPolicy };
        }

        // Single source of truth: keep targetCountries/workModes synced with automationPolicy
        if (body.targetCountries !== undefined) {
          if (!Array.isArray(body.targetCountries)) {
            const err = new Error('targetCountries must be an array of ISO-2 codes');
            err.statusCode = 400;
            throw err;
          }
          const cleanedCountries = [...new Set(body.targetCountries.map(x => normalizeCountryCode(String(x || ''))).filter(x => /^[A-Z]{2}$/.test(x)))];
          next.targetCountries = cleanedCountries;
          policyDraft.countries = cleanedCountries;
        } else if (body.automationPolicy && body.automationPolicy.countries !== undefined) {
          next.targetCountries = normalizeAutomationPolicy(policyDraft).countries;
        }

        if (body.workModes !== undefined) {
          if (!Array.isArray(body.workModes)) {
            const err = new Error('workModes must be an array');
            err.statusCode = 400;
            throw err;
          }
          const cleanedModes = [...new Set(body.workModes.map(x => String(x || '').trim().toLowerCase()).filter(m => ['remote', 'hybrid', 'onsite'].includes(m)))];
          next.workModes = cleanedModes;
          policyDraft.workModes = cleanedModes;
        } else if (body.automationPolicy && body.automationPolicy.workModes !== undefined) {
          next.workModes = normalizeAutomationPolicy(policyDraft).workModes;
        }

        next.automationPolicy = normalizeAutomationPolicy(policyDraft);

        const existingUnhidden = new Set(Array.isArray(current.unhiddenIds) ? current.unhiddenIds.map(String) : []);
        if (body.unhideJobId !== undefined && String(body.unhideJobId).trim()) {
          existingUnhidden.add(String(body.unhideJobId).trim());
          next.unhiddenIds = [...existingUnhidden];
        }
        if (body.rehideJobId !== undefined && String(body.rehideJobId).trim()) {
          existingUnhidden.delete(String(body.rehideJobId).trim());
          next.unhiddenIds = [...existingUnhidden];
        }

        next.updatedAt = new Date().toISOString();
        this._writeRawSettings(next);
        return this._readSettings();
      });
    } catch (err) {
      const code = err.statusCode || 500;
      return this._sendJson(res, code, {
        error: err.isGuardrail ? 'Guardrail Violation' : (code === 409 ? 'Corrupt Settings Preserved' : err.message),
        message: err.message
      });
    }
    return this._sendJson(res, 200, result);
  }

  async _handleGetAnalytics(req, res, parsedUrl) {
    const state = await this._getSnapshotState();
    const dossier = loadDossierForWorkspace(this.workspaceDir) || {};
    const events = this.ledger.readEvents();
    const targetCurrency = parsedUrl && parsedUrl.searchParams ? parsedUrl.searchParams.get('currency') : null;
    const insights = generateCareerInsights(dossier, events, state, targetCurrency ? { targetCurrency } : {});
    return this._sendJson(res, 200, insights);
  }

  async _handlePostLinkedInImport(req, res) {
    let rawBody = '';
    try {
      rawBody = await this._readRequestBody(req);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Request body exceeds 1MB limit' });
    }
    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }
    const content = typeof body.content === 'string' ? body.content : (typeof body.email === 'string' ? body.email : '');
    if (!content.trim()) {
      return this._sendJson(res, 400, { error: 'Missing "content" string for LinkedIn alert preview.' });
    }
    const parsed = parseLinkedInAlertEmail(content);
    const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.jobs) ? parsed.jobs : []);
    // Preview only: never persists raw email content or fetches external links.
    return this._sendJson(res, 200, {
      previewOnly: true,
      count: items.length,
      untrustedWarnings: Array.isArray(parsed && parsed.untrustedWarnings) ? parsed.untrustedWarnings : [],
      untrustedRiskLevel: (parsed && parsed.untrustedRiskLevel) || 'none',
      items: items.slice(0, 50).map(item => ({
        title: item.title || '',
        company: item.company || '',
        location: item.location || '',
        url: item.url || null,
        warnings: Array.isArray(item.warnings) ? item.warnings : []
      }))
    });
  }

  async _handlePostWarmConnections(req, res) {
    let rawBody = '';
    try {
      rawBody = await this._readRequestBody(req);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Request body exceeds 1MB limit' });
    }
    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }
    const csvText = typeof body.csv === 'string' ? body.csv : '';
    if (!csvText.trim()) {
      return this._sendJson(res, 400, { error: 'Missing "csv" string for local connection matching.' });
    }
    let targetCompanies = Array.isArray(body.companies) ? body.companies.map(c => String(c || '').trim()).filter(Boolean) : [];
    if (targetCompanies.length === 0) {
      const state = await this._getSnapshotState();
      targetCompanies = [...new Set(Object.values((state && state.jobs) || {}).map(j => String((j && j.company) || '').trim()).filter(Boolean))].slice(0, 50);
    }
    // Strictly in-memory matching: raw CSV and contacts are never saved to snapshot or offline exports.
    const parsed = parseConnectionsCsv(csvText);
    const connections = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.connections) ? parsed.connections : []);
    const matched = matchWarmConnections(connections, targetCompanies);
    const summaries = matched
      .filter(group => Array.isArray(group.matches) && group.matches.length > 0)
      .map(group => ({
        company: group.company,
        matchCount: group.matches.length,
        matches: group.matches.slice(0, 10).map(m => ({
          name: m.name || '',
          position: m.position || '',
          company: m.company || '',
          matchType: m.matchType || 'exact_normalized'
        }))
      }));
    return this._sendJson(res, 200, {
      persisted: false,
      inMemoryOnly: true,
      connectionCount: connections.length,
      companiesChecked: targetCompanies.length,
      matchedCompanies: summaries
    });
  }

  async _handlePostHumanize(req, res) {
    let rawBody = '';
    try {
      rawBody = await this._readRequestBody(req);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Request body exceeds 1MB limit' });
    }
    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }
    const state = await this._getSnapshotState();
    const app = body.jobId && state.applications ? state.applications[body.jobId] : null;
    const text = typeof body.text === 'string' ? body.text : ((app && app.draft && app.draft.cvText) || '');
    const lang = body.lang || 'auto';
    const report = VoiceHumanizer.detectVoiceIssues(text, { lang });
    return this._sendJson(res, 200, {
      jobId: body.jobId || null,
      lang: report.summary && report.summary.language ? report.summary.language : lang,
      issueCount: Array.isArray(report.issues) ? report.issues.length : 0,
      verbSwapCount: Array.isArray(report.verbSwaps) ? report.verbSwaps.length : 0,
      issues: (report.issues || []).slice(0, 20),
      suggestions: (report.verbSwaps || []).slice(0, 12).map(s => `${s.from} -> ${s.suggest}`),
      summary: report.summary || {}
    });
  }

  async _handlePostPreview(req, res) {
    let rawBody = '';
    try {
      rawBody = await this._readRequestBody(req);
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Request body exceeds 1MB limit' });
    }
    let body;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (_) {
      return this._sendJson(res, 400, { error: 'Malformed JSON payload' });
    }
    const validFormats = new Set(['html', 'docx', 'pdf', 'txt', 'tex']);
    const format = String(body.format || 'txt').toLowerCase();
    if (!validFormats.has(format)) {
      return this._sendJson(res, 400, { error: `Unsupported preview format "${format}"` });
    }
    const validTemplates = new Set(['auto', ...listCvTemplates().map(t => t.id)]);
    const savedSettings = this._readSettings();
    const rawRequested = String(body.template || 'auto');
    if (!validTemplates.has(rawRequested)) {
      return this._sendJson(res, 400, { error: `Unsupported CV template "${rawRequested}"` });
    }
    const template = (rawRequested === 'auto' && savedSettings.preferredCvTemplate && savedSettings.preferredCvTemplate !== 'auto')
      ? savedSettings.preferredCvTemplate
      : rawRequested;
    const dossier = loadDossierForWorkspace(this.workspaceDir);
    if (!dossier) {
      return this._sendJson(res, 404, { error: 'No dossier.json loaded in workspace for preview.' });
    }
    const opts = { template, quiet: true };
    const resolved = DocGenerator.resolveTemplate(template, {
      title: dossier.candidate && dossier.candidate.currentTitle,
      lang: template === 'arabic-rtl' ? 'ar' : undefined
    });
    if (format === 'txt') {
      const txt = DocGenerator.generatePlainTextAts(dossier, opts);
      return this._sendJson(res, 200, {
        format: 'txt',
        templateRequested: template,
        templateResolved: resolved && resolved.id ? resolved.id : template,
        sizeBytes: Buffer.byteLength(txt, 'utf8'),
        previewText: txt.slice(0, 6000)
      });
    }
    if (format === 'html') {
      const html = DocGenerator.generateCvHtml(dossier, opts);
      return this._sendJson(res, 200, {
        format: 'html',
        templateRequested: template,
        templateResolved: resolved && resolved.id ? resolved.id : template,
        sizeBytes: Buffer.byteLength(html, 'utf8'),
        previewText: DocGenerator.generatePlainTextAts(dossier, opts).slice(0, 4000)
      });
    }
    if (format === 'tex') {
      const tex = DocGenerator.renderLatexCv(dossier, opts);
      return this._sendJson(res, 200, {
        format: 'tex',
        templateRequested: template,
        templateResolved: resolved && resolved.id ? resolved.id : template,
        sizeBytes: Buffer.byteLength(tex, 'utf8'),
        previewText: tex.slice(0, 6000)
      });
    }
    if (format === 'docx') {
      const buf = DocGenerator.generateCvDocx(dossier, opts);
      return this._sendJson(res, 200, {
        format: 'docx',
        templateRequested: template,
        templateResolved: resolved && resolved.id ? resolved.id : template,
        sizeBytes: buf.length,
        previewText: `Generated ATS-safe DOCX buffer (${buf.length} bytes) using template "${resolved && resolved.id ? resolved.id : template}".`
      });
    }
    const pdfBuf = DocGenerator.generateCvPdf(dossier, opts);
    return this._sendJson(res, 200, {
      format: 'pdf',
      templateRequested: template,
      templateResolved: resolved && resolved.id ? resolved.id : template,
      sizeBytes: pdfBuf.length,
      previewText: `Generated PDF buffer (${pdfBuf.length} bytes) using template "${resolved && resolved.id ? resolved.id : template}".`
    });
  }

  async _handleGetExport(req, res) {
    const state = await this._getSnapshotState();
    const result = await exportDashboard({
      workspace: this.workspaceDir,
      snapshot: state,
      publicDir: this.publicDir
    });

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(result.html),
      'Cache-Control': 'no-cache, no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;"
    });
    res.end(result.html);
  }

  // ==========================================================================
  // Static Asset Serving
  // ==========================================================================

  _handleStaticFile(req, res, pathname) {
    const safePath = this._resolveSafePublicPath(pathname);
    if (!safePath) {
      return this._sendJson(res, 403, { error: 'Forbidden: Path traversal prohibited' });
    }

    const staticHeaders = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none';"
    };

    if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const ext = path.extname(safePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const stream = fs.createReadStream(safePath);
      res.writeHead(200, { 'Content-Type': contentType, ...staticHeaders });
      stream.pipe(res);
      return;
    }

    // SPA fallback: If client accepts text/html, serve index.html
    const acceptsHtml = (req.headers['accept'] || '').includes('text/html');
    const indexPath = path.join(this.publicDir, 'index.html');
    if (acceptsHtml && fs.existsSync(indexPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...staticHeaders });
      fs.createReadStream(indexPath).pipe(res);
      return;
    }

    this._sendJson(res, 404, { error: `File not found: ${pathname}` });
  }

  // ==========================================================================
  // Server Lifecycle Management
  // ==========================================================================

  /**
   * Starts the HTTP server on 127.0.0.1.
   * @returns {Promise<{port: number, host: string, token: string, url: string}>}
   */
  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handleRequest(req, res));

      this.server.on('connection', socket => {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
      });

      this.server.listen(this.requestedPort, this.host, () => {
        const address = this.server.address();
        this.port = typeof address === 'object' ? address.port : this.requestedPort;
        this.startTime = Date.now();
        const accessUrl = `http://${this.host}:${this.port}/?token=${this.token}`;
        resolve({
          port: this.port,
          host: this.host,
          token: this.token,
          url: accessUrl
        });
      });

      this.server.on('error', reject);
    });
  }

  /**
   * Gracefully shuts down the HTTP server.
   * @returns {Promise<void>}
   */
  stop() {
    return new Promise(resolve => {
      if (!this.server) return resolve();

      this.server.close(() => {
        this.server = null;
        resolve();
      });

      setTimeout(() => {
        for (const socket of this.sockets) {
          socket.destroy();
        }
        this.sockets.clear();
        resolve();
      }, 2000).unref();
    });
  }

  getAddress() {
    return `http://${this.host}:${this.port}`;
  }

  getBaseUrl() {
    return `http://${this.host}:${this.port}`;
  }

  getAuthUrl() {
    return `http://${this.host}:${this.port}/?token=${this.token}`;
  }
}

module.exports = {
  CommandCenterServer,
  MIME_TYPES
};
