/**
 * JobHunt Crew — Local Command Center Client Application Controller
 * Zero external dependencies. Vanilla ES6+ reactive controller.
 * Supports live HTTP backend mode and standalone offline snapshot mode.
 */
(function() {
  'use strict';

  // ==========================================================================
  // 1. Authenticated API Client
  // ==========================================================================

  class CrewApiClient {
    constructor(baseUrl = '', token = '') {
      this.baseUrl = baseUrl.replace(/\/$/, '');
      this.token = token || this._loadToken();
    }

    _loadToken() {
      if (typeof window !== 'undefined' && window.location) {
        const params = new URLSearchParams(window.location.search);
        const queryToken = params.get('token');
        if (queryToken) {
          try { sessionStorage.setItem('crew_session_token', queryToken); } catch (_) {}
          try {
            if (window.history && typeof window.history.replaceState === 'function') {
              params.delete('token');
              const rest = params.toString();
              window.history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : '') + window.location.hash);
            }
          } catch (_) {}
          return queryToken;
        }
      }
      try {
        return sessionStorage.getItem('crew_session_token') || '';
      } catch (_) {
        return '';
      }
    }

    setToken(token) {
      this.token = token;
      try {
        if (token) {
          sessionStorage.setItem('crew_session_token', token);
        } else {
          sessionStorage.removeItem('crew_session_token');
        }
      } catch (_) {}
    }

    async request(endpoint, options = {}) {
      const url = `${this.baseUrl}${endpoint}`;
      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        ...(this.token ? { 'X-Session-Token': this.token } : {}),
        ...options.headers
      };

      let response;
      try {
        response = await fetch(url, { ...options, headers });
      } catch (networkErr) {
        throw new Error(`Unable to reach Command Center server at ${this.baseUrl || '127.0.0.1'}`);
      }

      if (response.status === 401) {
        throw new Error('AUTH_UNAUTHORIZED');
      }

      const contentType = response.headers.get('content-type') || '';
      let data;
      if (contentType.includes('application/json')) {
        data = await response.json();
      } else {
        data = await response.text();
      }

      if (!response.ok) {
        const errMsg = (data && data.error) ? data.error : `HTTP ${response.status}: ${response.statusText}`;
        const err = new Error(errMsg);
        err.status = response.status;
        err.data = data;
        throw err;
      }

      return data;
    }

    getHealth() { return this.request('/api/health'); }
    getSnapshot(rebuild = false) { return this.request(`/api/snapshot${rebuild ? '?rebuild=true' : ''}`); }
    getDecisions() { return this.request('/api/decisions'); }
    submitDecision(payload) {
      return this.request('/api/decision', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
    getJobs(params = {}) {
      const qs = new URLSearchParams(params).toString();
      return this.request(`/api/jobs${qs ? '?' + qs : ''}`);
    }
    getRuns() { return this.request('/api/runs'); }
    getDossier() { return this.request('/api/dossier'); }
    getSettings() { return this.request('/api/settings'); }
    setOperatingMode(mode) {
      return this.request('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ operatingMode: mode })
      });
    }
    updateSettings(partial) {
      return this.request('/api/settings', {
        method: 'POST',
        body: JSON.stringify(partial || {})
      });
    }
    getCoverage() { return this.request('/api/coverage'); }
    getAnalytics() { return this.request('/api/analytics'); }
    previewLinkedInAlert(content) {
      return this.request('/api/linkedin-import', {
        method: 'POST',
        body: JSON.stringify({ content })
      });
    }
    matchWarmConnections(csv, companies = []) {
      return this.request('/api/warm-connections', {
        method: 'POST',
        body: JSON.stringify({ csv, companies })
      });
    }
    humanizeDraft(payload) {
      return this.request('/api/humanize', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
    previewDocument(payload) {
      return this.request('/api/preview', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }
  }

  // ==========================================================================
  // 2. Reactive Store
  // ==========================================================================

  class CrewStore {
    constructor(apiClient) {
      this.api = apiClient;
      this.listeners = new Set();
      this.isOffline = false;

      this.state = {
        activeView: 'decision-queue',
        theme: 'system',
        isLoading: true,
        lastSync: null,
        error: null,
        authNeeded: false,
        snapshot: {
          version: 1,
          lastEventId: 0,
          updatedAt: null,
          jobs: {},
          applications: {},
          outreach: {},
          health: {},
          decisions: []
        },
        decisionsData: {
          totalPending: 0,
          counts: {},
          decisions: {
            unconfirmedClaims: [],
            shortlistedRoles: [],
            readyPacks: [],
            outreachPending: [],
            excludedRoles: []
          }
        },
        runsData: {
          totalEvents: 0,
          agentRunsSummary: {},
          events: []
        },
        dossier: null,
        selectedJobId: null,
        operatingMode: 'tailor-then-approve',
        settings: {
          operatingMode: 'tailor-then-approve',
          preferredCvTemplate: 'auto',
          automationPolicy: {
            age: 'off',
            maxPostingAgeDays: null,
            minFitScore: null,
            minFitScoreAction: 'off',
            excludedCompanies: [],
            excludedCompaniesAction: 'off',
            workModes: [],
            workModesAction: 'off',
            countries: [],
            countriesAction: 'off',
            requireSalary: 'off'
          },
          targetCountries: [],
          workModes: [],
          unhiddenIds: []
        },
        coverage: null,
        workbenchTemplate: 'auto',
        workbenchFormat: 'html',
        workbenchPreview: null,
        workbenchVoiceReport: null,
        policySaveStatus: '',
        policyFormDirty: false,
        filters: {
          search: '',
          channel: 'all',
          minScore: 0
        }
      };

      this.pollingTimer = null;
    }

    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    notify() {
      for (const listener of this.listeners) {
        try { listener(this.state); } catch (e) { console.error('[STORE] Listener error:', e); }
      }
    }

    setState(partial) {
      this.state = { ...this.state, ...partial };
      this.notify();
    }

    async init() {
      // Check for inlined snapshot (offline export mode)
      const offlineScript = document.getElementById('snapshot-data') || document.getElementById('crew-snapshot-payload');
      if (offlineScript && offlineScript.textContent.trim()) {
        try {
          const inlinedSnapshot = JSON.parse(offlineScript.textContent);
          this.isOffline = true;
          const inlinedSettings = (inlinedSnapshot && inlinedSnapshot.settings && typeof inlinedSnapshot.settings === 'object')
            ? inlinedSnapshot.settings
            : null;
          this.setState({
            snapshot: inlinedSnapshot,
            dossier: inlinedSnapshot.dossier || null,
            ...(inlinedSettings ? {
              settings: inlinedSettings,
              operatingMode: inlinedSettings.operatingMode || this.state.operatingMode
            } : {}),
            isLoading: false,
            lastSync: inlinedSnapshot.exportedAt || inlinedSnapshot.updatedAt
          });
          return;
        } catch (e) {
          console.warn('[STORE] Failed to parse offline snapshot, falling back to HTTP API:', e);
        }
      }

      // Online HTTP API mode
      try {
        await this.refreshAll();
        this.startPolling(5000);
      } catch (err) {
        if (err.message === 'AUTH_UNAUTHORIZED') {
          this.setState({ authNeeded: true, isLoading: false });
        } else {
          this.setState({ error: err.message, isLoading: false });
        }
      }
    }

    async refreshAll() {
      if (this.isOffline) return;
      try {
        const [snapshot, decisionsData, runsData, dossier, settings, coverage, analytics] = await Promise.all([
          this.api.getSnapshot(),
          this.api.getDecisions().catch(() => ({ totalPending: 0, counts: {}, decisions: {} })),
          this.api.getRuns().catch(() => ({ totalEvents: 0, agentRunsSummary: {}, events: [] })),
          this.api.getDossier().catch(() => null),
          this.api.getSettings().catch(() => null),
          this.api.getCoverage().catch(() => null),
          this.api.getAnalytics().catch(() => null)
        ]);

        this.setState({
          snapshot,
          decisionsData,
          runsData,
          dossier: dossier || snapshot.dossier || this.state.dossier || null,
          operatingMode: (settings && settings.operatingMode) || this.state.operatingMode,
          settings: settings || this.state.settings,
          coverage: coverage || (snapshot.dashboard && snapshot.dashboard.globalCoverage) || this.state.coverage,
          analytics: analytics || (snapshot.dashboard && snapshot.dashboard.analytics) || this.state.analytics || null,
          lastSync: new Date().toISOString(),
          isLoading: false,
          authNeeded: false,
          error: null
        });
      } catch (err) {
        if (err.message === 'AUTH_UNAUTHORIZED') {
          this.setState({ authNeeded: true, isLoading: false });
        } else {
          throw err;
        }
      }
    }

    startPolling(intervalMs = 5000) {
      if (this.pollingTimer) clearInterval(this.pollingTimer);
      this.pollingTimer = setInterval(async () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        if (this.state.authNeeded || this.isOffline) return;

        try {
          const health = await this.api.getHealth();
          if (health && health.storage && health.storage.snapshotLastEventId !== this.state.snapshot.lastEventId) {
            await this.refreshAll();
          }
        } catch (_) {}
      }, intervalMs);
    }

    async executeDecision(decisionPayload) {
      if (this.isOffline) {
        alert('Action disabled in offline snapshot mode. Run "crew ui" to execute live decisions.');
        return;
      }

      try {
        const res = await this.api.submitDecision(decisionPayload);
        await this.refreshAll();
        return res;
      } catch (err) {
        alert(`Action failed: ${err.message}`);
        throw err;
      }
    }
  }

  // ==========================================================================
  // 3. UI Helpers & View Renderers
  // ==========================================================================

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
  const esc = escapeHtml;

  /**
   * Allows only http: and https: URLs to prevent javascript:/data: XSS injection.
   */
  function safeUrl(raw) {
    if (!raw || typeof raw !== 'string') return '#';
    const trimmed = raw.trim();
    if (!trimmed) return '#';
    try {
      const base = (typeof window !== 'undefined' && window.location && window.location.origin)
        ? window.location.origin
        : undefined;
      const parsed = base && base !== 'null' ? new URL(trimmed, base) : new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return escapeHtml(parsed.toString());
      }
      return '#';
    } catch (_) {
      return '#';
    }
  }

  function renderGlobalCoverage(store) {
    const container = document.getElementById('global-coverage-container');
    if (!container) return;
    const cov = store.state.coverage ||
      (store.state.snapshot && store.state.snapshot.dashboard && store.state.snapshot.dashboard.globalCoverage) ||
      null;
    if (!cov || !Array.isArray(cov.countries) || cov.countries.length === 0) {
      container.innerHTML = '';
      return;
    }
    const apiChips = (cov.publicApis || []).map(a =>
      `<span class="chip">${esc(a.id)}</span>`
    ).join('');
    const countryChips = cov.countries.map(c =>
      `<span class="chip" title="${esc(c.name)} (${esc(c.currency)}, ${c.boardCount} boards)">${esc(c.iso2)} · ${esc(c.name)}</span>`
    ).join('');
    container.innerHTML = `
      <div class="card">
        <h3>Global Discovery Coverage (${cov.countryCount} Countries · ${cov.apiCount} Public APIs)</h3>
        <p style="font-size:0.8rem; color:var(--text-secondary); margin-top:4px;">Public remote APIs (no auth required):</p>
        <div class="chip-list">${apiChips}</div>
        <p style="font-size:0.8rem; color:var(--text-secondary); margin-top:10px;">Configured ISO-2 markets:</p>
        <div class="chip-list">${countryChips}</div>
      </div>
    `;
  }

  function metricText(metric) {
    if (metric === null || metric === undefined) return '';
    if (typeof metric === 'object') {
      const value = metric.value !== undefined ? metric.value : '';
      const unit = metric.unit || '';
      return `${value}${unit ? ' ' + unit : ''}`.trim();
    }
    return String(metric);
  }

  function getDossierClaims(store) {
    const dossier = store.state.dossier || (store.state.snapshot && store.state.snapshot.dossier) || null;
    if (dossier && Array.isArray(dossier.claims) && dossier.claims.length > 0) {
      return dossier.claims.map(c => ({
        claimId: c.id || c.claimId || c.tag || '',
        category: c.category || 'general',
        status: c.status || 'VERIFIED',
        text: c.text || '',
        metrics: Array.isArray(c.metrics) ? c.metrics.map(metricText).filter(Boolean) : []
      }));
    }
    // Live fallback when no dossier endpoint is available: unconfirmed claims
    // from the decisions feed plus claim ids cited by drafted applications.
    const claims = [];
    const decData = store.state.decisionsData || {};
    const pending = (decData.decisions && decData.decisions.unconfirmedClaims) || [];
    pending.forEach(c => claims.push({
      claimId: c.claimId || c.id || '', category: c.category || 'general',
      status: 'CONFIRM', text: c.text || '', metrics: []
    }));
    const apps = Object.values((store.state.snapshot && store.state.snapshot.applications) || {});
    const seen = new Set(claims.map(c => c.claimId));
    apps.forEach(app => {
      const used = (app.draft && app.draft.claimsUsed) || [];
      used.forEach(id => {
        const clean = String(id).replace(/^\[|\]$/g, '');
        if (!seen.has(clean)) {
          seen.add(clean);
          claims.push({ claimId: clean, category: 'cited in draft', status: 'VERIFIED', text: `Cited by application ${app.jobId || ''}`, metrics: [] });
        }
      });
    });
    return claims;
  }

  function computeFunnel(store) {
    const snapshot = store.state.snapshot || {};
    if (snapshot.dashboard && snapshot.dashboard.funnel) return snapshot.dashboard.funnel;
    const jobs = Object.values(snapshot.jobs || {});
    const apps = Object.values(snapshot.applications || {});
    const byStatus = {};
    jobs.forEach(j => {
      const status = String(j.status || 'discovered').toLowerCase();
      byStatus[status] = (byStatus[status] || 0) + 1;
    });
    const shortlistedIds = new Set();
    const readyIds = new Set();
    const submittedIds = new Set();
    jobs.forEach(j => {
      const s = String(j.status || 'discovered').toLowerCase();
      if (s === 'shortlisted' || s === 'selected') shortlistedIds.add(j.id);
      if (s === 'ready') readyIds.add(j.id);
      if (s === 'submitted' || s === 'applied') submittedIds.add(j.id);
    });
    apps.forEach(a => {
      const aid = a.jobId || a.id;
      if (a.status === 'ready') readyIds.add(aid);
      if (a.status === 'submitted' || a.confirmedByHuman === true) submittedIds.add(aid);
    });
    const shortlisted = shortlistedIds.size;
    const ready = readyIds.size;
    const submitted = submittedIds.size;
    const pct = (n, d) => (d ? Number(((n / d) * 100).toFixed(1)) : 0);
    return {
      byStatus, totalJobs: jobs.length, totalApplications: apps.length,
      stages: [
        { id: 'discovered', label: 'Discovered', count: jobs.length },
        { id: 'shortlisted', label: 'Shortlisted', count: shortlisted },
        { id: 'ready', label: 'Ready Packs', count: ready },
        { id: 'submitted', label: 'Submitted', count: submitted },
        { id: 'closed', label: 'Closed', count: byStatus.closed || 0 }
      ],
      conversion: {
        discoveredToShortlisted: pct(shortlisted, jobs.length),
        shortlistedToReady: pct(ready, shortlisted),
        readyToSubmitted: pct(submitted, ready),
        discoveredToSubmitted: pct(submitted, jobs.length)
      }
    };
  }

  function switchView(store, viewId) {
    document.querySelectorAll('.nav-pill, .nav-tab').forEach(b => {
      const active = b.getAttribute('data-view') === viewId;
      b.classList.toggle('active', active);
      if (b.hasAttribute('aria-selected')) b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
    const panel = document.getElementById(`view-${viewId}`);
    if (panel) panel.classList.add('active');
    store.setState({ activeView: viewId });
  }

  function renderDecisionQueue(store) {
    const container = document.getElementById('decision-cards-container');
    const badgeCount = document.getElementById('badge-decisions-count');
    if (!container) return;

    const snapshot = store.state.snapshot || {};
    const decData = store.state.decisionsData || {};
    const decisions = decData.decisions || {};

    const claims = decisions.unconfirmedClaims || [];
    const shortlisted = decisions.shortlistedRoles || [];
    const readyPacks = decisions.readyPacks || [];
    const outreach = decisions.outreachPending || [];
    const excluded = decisions.excludedRoles || [];

    const total = claims.length + shortlisted.length + readyPacks.length + outreach.length;
    if (badgeCount) badgeCount.textContent = total;

    if (total === 0) {
      container.innerHTML = `
        <div class="card" style="text-align:center; padding: 48px 24px;">
          <p style="font-size: 1.1rem; color: var(--text-secondary);">No pending human decisions.</p>
          <p style="font-size: 0.85rem; color: var(--text-muted); margin-top: 6px;">
            The autonomous crew is actively monitoring vacancies, vetting claims, and preparing applications.
          </p>
        </div>
      `;
    } else {
      let html = '';

      // 1. Unconfirmed Claims
      if (claims.length > 0) {
        html += `<div class="decision-category"><h3><span>🔍</span> Unconfirmed Claims (${claims.length})</h3><div class="grid">`;
        claims.forEach(c => {
          html += `
            <div class="card decision-card claim-card">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span class="badge-confirm">[${escapeHtml(c.claimId)}]</span>
                <span style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(c.category)}</span>
              </div>
              <p style="margin: 12px 0; font-size:0.95rem;">"${escapeHtml(c.text)}"</p>
              ${c.clarificationPrompt ? `<p style="font-size:0.8rem; color:var(--text-muted);"><strong>Prompt:</strong> ${escapeHtml(c.clarificationPrompt)}</p>` : ''}
              <div class="card-actions">
                <button class="btn btn-success btn-sm btn-confirm-claim" data-claim-id="${escapeHtml(c.claimId)}">✓ Confirm & Verify</button>
              </div>
            </div>
          `;
        });
        html += `</div></div>`;
      }

      // 2. Shortlisted Roles
      if (shortlisted.length > 0) {
        html += `<div class="decision-category"><h3><span>🎯</span> Curated Shortlist (${shortlisted.length})</h3><div class="grid">`;
        shortlisted.forEach(j => {
          const flagReasons = Array.isArray(j.flagReasons) ? j.flagReasons.map(r => r.message).join('; ') : '';
          const flagBadge = j.flagged
            ? `<span class="badge-confirm" title="${escapeHtml(flagReasons || 'Flagged by user rule')}">Flagged</span>`
            : '';
          html += `
            <div class="card decision-card">
              <div style="align-items:center; gap:6px; justify-content:space-between; display:flex;">
                <span style="display:flex; gap:6px; align-items:center;">
                  <span class="badge-status selected">Shortlisted</span>
                  ${flagBadge}
                </span>
                <span style="font-weight:700; color:var(--color-primary);">${j.score ? j.score.toFixed(1) : '-'} / 5.0</span>
              </div>
              <h4 style="margin: 8px 0 4px 0;">${escapeHtml(j.title)}</h4>
              <p style="font-size:0.85rem; color:var(--text-secondary);">${escapeHtml(j.company)} · ${escapeHtml(j.location || 'Remote')}</p>
              ${j.flagged && flagReasons ? `<p style="font-size:0.76rem; color:var(--text-muted); margin-top:4px;">${escapeHtml(flagReasons)}</p>` : ''}
              <div class="card-actions">
                <button class="btn btn-primary btn-sm btn-select-role" data-job-id="${escapeHtml(j.jobId)}">✓ Select & Scribe</button>
                <button class="btn btn-secondary btn-sm btn-park-role" data-job-id="${escapeHtml(j.jobId)}">✕ Park</button>
                <button class="btn btn-danger btn-sm btn-exclude-role" data-job-id="${escapeHtml(j.jobId)}">🚫 Not Interested</button>
              </div>
            </div>
          `;
        });
        html += `</div></div>`;
      }

      // 3. Ready Packages
      if (readyPacks.length > 0) {
        html += `<div class="decision-category"><h3><span>✅</span> Ready Application Packages (${readyPacks.length})</h3><div class="grid">`;
        readyPacks.forEach(p => {
          html += `
            <div class="card decision-card pack-card">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span class="badge-verified">Verified · Ready</span>
                <span style="font-size:0.75rem; color:var(--color-success); font-weight:600;">Verdict: ${escapeHtml(p.verdict)}</span>
              </div>
              <h4 style="margin: 8px 0 4px 0;">${escapeHtml(p.title)}</h4>
              <p style="font-size:0.85rem; color:var(--text-secondary);">${escapeHtml(p.company)}</p>
              <div class="card-actions">
                <button class="btn btn-success btn-sm btn-open-submit-modal" data-job-id="${escapeHtml(p.jobId)}">✓ Mark Submitted</button>
                <button class="btn btn-secondary btn-sm btn-view-workbench" data-job-id="${escapeHtml(p.jobId)}">View Workbench</button>
              </div>
            </div>
          `;
        });
        html += `</div></div>`;
      }

      // 4. Outreach Pending
      if (outreach.length > 0) {
        html += `<div class="decision-category"><h3><span>💬</span> Outreach Drafts (${outreach.length})</h3><div class="grid">`;
        outreach.forEach(o => {
          html += `
            <div class="card decision-card">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span class="badge-status selected">${escapeHtml(o.persona || 'Recruiter')}</span>
                <span style="font-size:0.75rem; color:var(--text-muted);">${o.charCount || 0} / 300 chars</span>
              </div>
              <p style="margin: 10px 0; font-size:0.85rem; font-style:italic;">"${escapeHtml(o.text)}"</p>
              <div class="card-actions">
                <button class="btn btn-primary btn-sm btn-approve-outreach" data-job-id="${escapeHtml(o.jobId)}" data-text="${escapeHtml(o.text)}">📋 Copy & Approve</button>
              </div>
            </div>
          `;
        });
        html += `</div></div>`;
      }

      container.innerHTML = html;
    }

    // Excluded Roles Drawer
    const excludedContainer = document.getElementById('excluded-roles-section');
    if (excludedContainer) {
      if (excluded.length === 0) {
        excludedContainer.innerHTML = '';
      } else {
        let exHtml = `
          <details style="background:var(--bg-surface); border:1px solid var(--border-subtle); border-radius:var(--radius-md); padding:var(--space-md);">
            <summary style="cursor:pointer; font-weight:600; font-size:0.9rem; color:var(--text-secondary);">
              🚫 Excluded / Parked Roles (${excluded.length})
            </summary>
            <div style="margin-top:12px; display:flex; flex-direction:column; gap:8px;">
        `;
        excluded.forEach(x => {
          exHtml += `
            <div style="display:flex; justify-content:space-between; align-items:center; padding:8px; border-bottom:1px solid var(--border-subtle);">
              <div>
                <strong>${escapeHtml(x.title)}</strong> — <span style="color:var(--text-secondary);">${escapeHtml(x.company)}</span>
                <span style="font-size:0.75rem; color:var(--text-muted); margin-left:8px;">(${escapeHtml(x.closedReason || 'not_interested')})</span>
              </div>
              <button class="btn btn-secondary btn-sm btn-restore-exclusion" data-job-id="${escapeHtml(x.jobId)}">↺ Restore</button>
            </div>
          `;
        });
        exHtml += `</div></details>`;
        excludedContainer.innerHTML = exHtml;
      }
    }

    // Reversible "Hidden by My Rules" & User-Unhidden Section
    const hiddenContainer = document.getElementById('hidden-by-rules-section');
    const hiddenByRules = decisions.hiddenByRules || [];
    const unhiddenActive = decisions.unhiddenActive || [];
    if (hiddenContainer) {
      if (hiddenByRules.length === 0 && unhiddenActive.length === 0) {
        hiddenContainer.innerHTML = '';
      } else {
        const itemsHtml = hiddenByRules.map(item => {
          const reasonText = (item.reasons || []).map(r => r.message).join('; ') || 'Hidden by user rule';
          return `
            <div class="hidden-rule-row">
              <div>
                <strong>${escapeHtml(item.title || item.jobId)}</strong> — <span style="color:var(--text-secondary);">${escapeHtml(item.company || 'Unknown')}</span>
                <div style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">${escapeHtml(reasonText)}</div>
              </div>
              <button class="btn btn-secondary btn-sm btn-unhide-rule" data-job-id="${escapeHtml(item.jobId)}">↺ Unhide</button>
            </div>
          `;
        }).join('');
        const unhiddenHtml = unhiddenActive.map(item => `
          <div class="hidden-rule-row">
            <div>
              <strong>${escapeHtml(item.title || item.jobId)}</strong> — <span style="color:var(--text-secondary);">${escapeHtml(item.company || 'Unknown')}</span>
              <div style="font-size:0.78rem; color:var(--text-muted); margin-top:2px;">Unhidden manually (override active)</div>
            </div>
            <button class="btn btn-secondary btn-sm btn-rehide-rule" data-job-id="${escapeHtml(item.jobId)}">Rehide</button>
          </div>
        `).join('');
        hiddenContainer.innerHTML = `
          ${hiddenByRules.length > 0 ? `<details open class="card">
            <summary style="cursor:pointer; font-weight:600; font-size:0.9rem; color:var(--text-secondary);">
              Hidden by My Rules (${hiddenByRules.length}) — Always Reversible
            </summary>
            <div class="hidden-rules-list">${itemsHtml}</div>
          </details>` : ''}
          ${unhiddenActive.length > 0 ? `<details class="card" style="margin-top:12px;">
            <summary style="cursor:pointer; font-weight:600; font-size:0.9rem; color:var(--text-secondary);">
              Manually Unhidden (${unhiddenActive.length})
            </summary>
            <div class="hidden-rules-list">${unhiddenHtml}</div>
          </details>` : ''}
        `;
      }
    }
  }

  function renderSetupPolicy(store) {
    const container = document.getElementById('setup-policy-container');
    if (!container) return;
    // Do not wipe unsaved form edits while background polling refreshes state.
    if (store.state.policyFormDirty && document.getElementById('setup-policy-form')) {
      const statusEl = document.getElementById('setup-policy-status');
      if (statusEl && store.state.policySaveStatus) statusEl.textContent = store.state.policySaveStatus;
      return;
    }
    const s = store.state.settings || (store.state.snapshot && store.state.snapshot.settings) || {};
    const p = s.automationPolicy || {};
    const disabledAttr = store.isOffline ? ' disabled' : '';
    const templateChoices = [
      { id: 'auto', label: 'Auto (Recommended)' },
      { id: 'harvard-classic', label: 'Harvard Classic' },
      { id: 'jake-engineering', label: 'Jake Engineering' },
      { id: 'executive-modern', label: 'Executive Modern' },
      { id: 'minimal-clean', label: 'Minimal Clean' },
      { id: 'board-brief', label: 'Board Brief' },
      { id: 'long-career', label: 'Long Career' },
      { id: 'arabic-rtl', label: 'Arabic RTL' }
    ];
    const modeChoices = [
      { id: 'autopilot-to-gate', label: 'Autopilot to Gate (Human Submit Only)' },
      { id: 'tailor-then-approve', label: 'Tailor Then Approve (Default)' },
      { id: 'discover-then-pick', label: 'Discover Then Pick' }
    ];
    const actionOpts = (selected) => ['off', 'flag', 'hide'].map(act =>
      `<option value="${act}"${(selected || 'off') === act ? ' selected' : ''}>${act.toUpperCase()}</option>`
    ).join('');
    const currentModes = new Set(Array.isArray(s.workModes) ? s.workModes : (Array.isArray(p.workModes) ? p.workModes : []));
    const currentCountries = Array.isArray(s.targetCountries) ? s.targetCountries : (Array.isArray(p.countries) ? p.countries : []);
    const excludedCompanies = Array.isArray(p.excludedCompanies) ? p.excludedCompanies : [];

    container.innerHTML = `
      <form id="setup-policy-form" class="card policy-grid">
        <div class="policy-field">
          <label for="policy-operating-mode"><strong>Operating Mode</strong></label>
          <select id="policy-operating-mode"${disabledAttr}>
            ${modeChoices.map(m => `<option value="${esc(m.id)}"${s.operatingMode === m.id ? ' selected' : ''}>${esc(m.label)}</option>`).join('')}
          </select>
          <span class="policy-hint">Final submission always stays human-only.</span>
        </div>

        <div class="policy-field">
          <label for="policy-cv-template"><strong>Preferred CV Template</strong></label>
          <select id="policy-cv-template"${disabledAttr}>
            ${templateChoices.map(t => `<option value="${esc(t.id)}"${(s.preferredCvTemplate || 'auto') === t.id ? ' selected' : ''}>${esc(t.label)}</option>`).join('')}
          </select>
          <span class="policy-hint">Single-column ATS-safe layouts across 5 export formats.</span>
        </div>

        <div class="policy-field">
          <label for="policy-age-action"><strong>Posting Age Filter (Default: OFF · Zero Age Penalty)</strong></label>
          <div class="policy-inline">
            <select id="policy-age-action"${disabledAttr}>${actionOpts(p.age)}</select>
            <input type="number" id="policy-max-age" min="1" placeholder="Max days (optional)" value="${p.maxPostingAgeDays !== null && p.maxPostingAgeDays !== undefined ? esc(p.maxPostingAgeDays) : ''}"${disabledAttr}>
          </div>
          <span class="policy-hint">Unknown posting age is never hidden and never penalized.</span>
        </div>

        <div class="policy-field">
          <label for="policy-min-score-action"><strong>Minimum Fit Score Filter</strong></label>
          <div class="policy-inline">
            <select id="policy-min-score-action"${disabledAttr}>${actionOpts(p.minFitScoreAction)}</select>
            <input type="number" id="policy-min-score" min="0" max="5" step="0.1" placeholder="Score 0–5" value="${p.minFitScore !== null && p.minFitScore !== undefined ? esc(p.minFitScore) : ''}"${disabledAttr}>
          </div>
        </div>

        <div class="policy-field">
          <label for="policy-salary-action"><strong>Require Salary Disclosure</strong></label>
          <select id="policy-salary-action"${disabledAttr}>${actionOpts(p.requireSalary)}</select>
        </div>

        <div class="policy-field">
          <label for="policy-excluded-companies-action"><strong>Excluded Companies</strong></label>
          <div class="policy-inline">
            <select id="policy-excluded-companies-action"${disabledAttr}>${actionOpts(p.excludedCompaniesAction)}</select>
            <input type="text" id="policy-excluded-companies" placeholder="e.g. Acme Corp, Foo Inc" value="${esc(excludedCompanies.join(', '))}"${disabledAttr}>
          </div>
        </div>

        <div class="policy-field">
          <label for="policy-countries-action"><strong>Target Countries (ISO-2, comma-separated)</strong></label>
          <div class="policy-inline">
            <select id="policy-countries-action"${disabledAttr}>${actionOpts(p.countriesAction)}</select>
            <input type="text" id="policy-target-countries" placeholder="e.g. SA, AE, GB, US" value="${esc(currentCountries.join(', '))}"${disabledAttr}>
          </div>
        </div>

        <div class="policy-field">
          <label for="policy-workmodes-action"><strong>Preferred Work Modes</strong></label>
          <div class="policy-inline">
            <select id="policy-workmodes-action"${disabledAttr}>${actionOpts(p.workModesAction)}</select>
          </div>
          <div class="policy-checkboxes">
            ${['remote', 'hybrid', 'onsite'].map(wm => `<label><input type="checkbox" class="policy-workmode-cb" value="${wm}"${currentModes.has(wm) ? ' checked' : ''}${disabledAttr}> ${esc(wm)}</label>`).join('')}
          </div>
        </div>

        <div class="policy-field policy-actions">
          <button type="submit" class="btn btn-primary"${disabledAttr}>Save Setup &amp; Policy</button>
          <span id="setup-policy-status" class="policy-hint">${esc(store.state.policySaveStatus || '')}</span>
        </div>
      </form>
    `;
  }

  function renderPipelineBoard(store) {
    const container = document.getElementById('pipeline-kanban-container');
    if (!container) return;

    const snapshot = store.state.snapshot || {};
    const jobs = Object.values(snapshot.jobs || {});
    const filters = store.state.filters;

    // Cross-reference flagged status from decisions payload so Kanban cards display Flagged badges.
    const flaggedById = new Map();
    const decDecisions = (store.state.decisionsData && store.state.decisionsData.decisions) || {};
    for (const list of [decDecisions.flaggedRoles, decDecisions.shortlistedRoles]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || !item.flagged) continue;
        const fid = item.jobId || item.id;
        if (fid && !flaggedById.has(fid)) {
          flaggedById.set(fid, Array.isArray(item.flagReasons) ? item.flagReasons : []);
        }
      }
    }

    // Apply filters
    const filteredJobs = jobs.filter(j => {
      if (filters.search) {
        const q = filters.search.toLowerCase();
        const t = (j.title || '').toLowerCase();
        const c = (j.company || '').toLowerCase();
        if (!t.includes(q) && !c.includes(q)) return false;
      }
      if (filters.channel !== 'all' && (j.channel || '').toLowerCase() !== filters.channel.toLowerCase()) {
        return false;
      }
      if (filters.minScore > 0 && (j.score || 0) < filters.minScore) {
        return false;
      }
      return true;
    });

    const stages = [
      { id: 'discovered', label: 'Discovered' },
      { id: 'triaged', label: 'Triaged' },
      { id: 'selected', label: 'Selected' },
      { id: 'drafted', label: 'Drafted' },
      { id: 'ready', label: 'Ready' },
      { id: 'submitted', label: 'Submitted' },
      { id: 'screen', label: 'Screen / Interview' },
      { id: 'closed', label: 'Closed' }
    ];

    const funnel = computeFunnel(store);
    const funnelHtml = `
      <div class="card" style="margin-bottom:16px;">
        <h3 style="margin-bottom:8px;">Funnel Conversion</h3>
        <div style="display:flex; flex-wrap:wrap; gap:12px; font-size:0.85rem;">
          ${funnel.stages.map(s => `<span><strong>${s.count}</strong> ${escapeHtml(s.label)}</span>`).join('<span aria-hidden="true">→</span>')}
        </div>
        <p style="font-size:0.8rem; color:var(--text-secondary); margin-top:8px;">
          Discovered → Shortlisted ${funnel.conversion.discoveredToShortlisted}% ·
          Shortlisted → Ready ${funnel.conversion.shortlistedToReady}% ·
          Ready → Submitted ${funnel.conversion.readyToSubmitted}% ·
          End to end ${funnel.conversion.discoveredToSubmitted}%
        </p>
      </div>
    `;
    const funnelContainer = document.getElementById('funnel-container');
    if (funnelContainer) funnelContainer.innerHTML = funnelHtml;

    let html = funnelContainer ? '' : funnelHtml;
    // Ledger statuses (reducer + triage verdicts) mapped onto board columns;
    // unknown values fall back to Discovered so no job silently disappears.
    const STAGE_OF = { shortlisted: 'triaged', parked: 'triaged', pass: 'triaged', fail: 'triaged', preparing: 'drafted', interview: 'screen' };
    const stageIds = new Set(stages.map(s => s.id));
    const stageOf = (status) => {
      const k = String(status || 'discovered').toLowerCase();
      return STAGE_OF[k] || (stageIds.has(k) ? k : 'discovered');
    };
    stages.forEach(st => {
      const colJobs = filteredJobs.filter(j => stageOf(j.status) === st.id);
      html += `
        <div class="kanban-column">
          <div class="column-header">
            <span>${st.label}</span>
            <span class="badge" style="background:var(--border-subtle); padding:2px 6px; border-radius:10px;">${colJobs.length}</span>
          </div>
          <div class="column-cards">
      `;
      if (colJobs.length === 0) {
        html += `<p style="font-size:0.75rem; color:var(--text-muted); text-align:center; padding:16px 0;">No roles</p>`;
      } else {
        colJobs.forEach(j => {
          const isFlagged = Boolean(j.flagged || flaggedById.has(j.id));
          const reasonsArr = (Array.isArray(j.flagReasons) && j.flagReasons.length > 0)
            ? j.flagReasons
            : (flaggedById.get(j.id) || []);
          const flagReasons = reasonsArr.map(r => (typeof r === 'string' ? r : (r && r.message) || '')).filter(Boolean).join('; ');
          const flagBadge = isFlagged
            ? `<span class="badge-confirm" title="${escapeHtml(flagReasons || 'Flagged by user rule')}">Flagged</span>`
            : '';
          html += `
            <div class="kanban-card btn-open-drawer" data-job-id="${escapeHtml(j.id)}">
              <div style="align-items:center; gap:4px; margin-bottom:4px; justify-content:space-between; display:flex;">
                <span style="font-size:0.75rem; font-weight:600; color:var(--color-primary);">${escapeHtml(j.channel || 'direct')}</span>
                <span style="display:flex; align-items:center; gap:4px;">
                  ${flagBadge}
                  ${j.score ? `<span style="font-size:0.75rem; font-weight:700;">${j.score.toFixed(1)}</span>` : ''}
                </span>
              </div>
              <h4 style="font-size:0.875rem; margin-bottom:2px;">${escapeHtml(j.title)}</h4>
              <p style="font-size:0.75rem; color:var(--text-secondary);">${escapeHtml(j.company)}</p>
            </div>
          `;
        });
      }
      html += `</div></div>`;
    });

    container.innerHTML = html;
  }

  function renderWorkbench(store) {
    const container = document.getElementById('workbench-container');
    if (!container) return;

    const snapshot = store.state.snapshot || {};
    const apps = Object.values(snapshot.applications || {});

    if (apps.length === 0) {
      container.innerHTML = `
        <div class="card" style="grid-column: 1 / -1; text-align:center; padding:48px;">
          <p style="font-size:1.1rem; color:var(--text-secondary);">No application packages drafted yet.</p>
          <p style="font-size:0.85rem; color:var(--text-muted); margin-top:6px;">
            Select roles from the Decision Queue to activate the Scribe tailoring engine.
          </p>
        </div>
      `;
      return;
    }

    const selectedId = store.state.selectedJobId;
    const app = apps.find(a => a.jobId === selectedId) || apps[0];
    const draft = app.draft || {};
    const job = (snapshot.jobs && snapshot.jobs[app.jobId]) || { title: app.jobId, company: 'Company' };
    const verification = app.verification || null;
    const review = app.review || null;
    const claimsUsed = Array.isArray(draft.claimsUsed) ? draft.claimsUsed : [];
    const dossierClaims = getDossierClaims(store);
    const claimById = {};
    dossierClaims.forEach(c => { claimById[c.claimId] = c; });

    const selectorOptions = apps.map(candidate => {
      const candidateJob = (snapshot.jobs && snapshot.jobs[candidate.jobId]) || {};
      const label = `${candidateJob.title || candidate.jobId} — ${candidateJob.company || ''} (${candidate.status || 'drafted'})`;
      const selected = candidate.jobId === app.jobId ? ' selected' : '';
      return `<option value="${escapeHtml(candidate.jobId)}"${selected}>${escapeHtml(label)}</option>`;
    }).join('');

    const vCount = Number.isFinite(Number(verification && verification.violationsCount)) ? Math.max(0, Math.floor(Number(verification.violationsCount))) : 0;
    const verificationBadge = verification
      ? `<span class="${verification.passed ? 'badge-verified' : 'badge-confirm'}">${verification.passed ? 'PASSED' : 'NEEDS ATTENTION'}</span>
         <span style="font-size:0.875rem;">${vCount} violation(s) · ${claimsUsed.length} claim(s) cited</span>`
      : `<span class="badge-confirm">NOT VERIFIED YET</span>
         <span style="font-size:0.875rem;">${claimsUsed.length} claim(s) cited</span>`;

    const reviewHtml = review
      ? `<p style="font-size:0.8rem; color:var(--text-secondary);">Panel Score: ${review.score !== undefined && review.score !== null ? escapeHtml(review.score) : '—'} / 5.0</p>
         <p style="font-size:0.8rem; color:var(--color-success); margin-top:4px;">Verdict: ${escapeHtml(review.verdict || 'PENDING')}</p>
         ${review.recruiterFeedback ? `<p style="font-size:0.8rem; margin-top:6px;"><strong>Recruiter:</strong> ${escapeHtml(review.recruiterFeedback)}</p>` : ''}
         ${review.hiringManagerFeedback ? `<p style="font-size:0.8rem; margin-top:4px;"><strong>Hiring Manager:</strong> ${escapeHtml(review.hiringManagerFeedback)}</p>` : ''}`
      : `<p style="font-size:0.8rem; color:var(--text-secondary);">No blind review recorded for this application yet.</p>`;

    const citedHtml = claimsUsed.length > 0
      ? claimsUsed.map(id => {
          const clean = String(id).replace(/^\[|\]$/g, '');
          const known = claimById[clean];
          const status = known ? known.status : 'UNKNOWN';
          return `<li style="font-size:0.8rem;"><code>[${escapeHtml(clean)}]</code> ${escapeHtml(status)}${known && known.text ? ` — ${escapeHtml(known.text)}` : ''}</li>`;
        }).join('')
      : '<li style="font-size:0.8rem; color:var(--text-muted);">No claims cited in this draft.</li>';

    const templateIds = [
      { id: 'auto', label: 'Auto (Recommended)' },
      { id: 'harvard-classic', label: 'Harvard Classic' },
      { id: 'jake-engineering', label: 'Jake Engineering' },
      { id: 'executive-modern', label: 'Executive Modern' },
      { id: 'minimal-clean', label: 'Minimal Clean' },
      { id: 'board-brief', label: 'Board Brief' },
      { id: 'long-career', label: 'Long Career' },
      { id: 'arabic-rtl', label: 'Arabic RTL' }
    ];
    const tplOptions = templateIds.map(t =>
      `<option value="${esc(t.id)}"${store.state.workbenchTemplate === t.id ? ' selected' : ''}>${esc(t.label)}</option>`
    ).join('');
    const fmtOptions = ['html', 'docx', 'pdf', 'txt', 'tex'].map(f =>
      `<option value="${f}"${store.state.workbenchFormat === f ? ' selected' : ''}>${f.toUpperCase()}</option>`
    ).join('');
    const voiceReport = store.state.workbenchVoiceReport;
    const voiceLabel = voiceReport
      ? `Human-Voice: ${voiceReport.issueCount} flag(s)`
      : 'Human-Voice Check (/humanize-cv)';
    const preview = store.state.workbenchPreview;
    const previewBlock = preview
      ? `<div style="margin-top:12px; padding:10px; background:var(--bg-surface-sunken); border-radius:var(--radius-sm); font-size:0.8rem;">
          <strong>Preview (${esc(preview.format.toUpperCase())} · ${esc(preview.templateResolved || preview.templateRequested)} · ${preview.sizeBytes || 0} bytes):</strong>
          <pre style="white-space:pre-wrap; margin-top:6px; max-height:200px; overflow-y:auto; font-family:var(--font-mono);">${esc(preview.previewText || '')}</pre>
        </div>`
      : '';

    container.innerHTML = `
      <div class="card workbench-toolbar" style="grid-column: 1 / -1;">
        <label for="workbench-app-selector" style="font-weight:600; font-size:0.85rem;">Application</label>
        <select id="workbench-app-selector">
          ${selectorOptions}
        </select>
        <label for="workbench-template-select" style="font-size:0.8rem; color:var(--text-muted);">Template</label>
        <select id="workbench-template-select">${tplOptions}</select>
        <label for="workbench-format-select" style="font-size:0.8rem; color:var(--text-muted);">Format</label>
        <select id="workbench-format-select">${fmtOptions}</select>
        <button class="btn btn-secondary btn-sm" id="btn-workbench-preview" data-job-id="${esc(app.jobId)}">Preview</button>
        <button class="voice-pill" id="btn-voice-check" data-job-id="${esc(app.jobId)}" title="Run humanize-cv voice audit">${esc(voiceLabel)}</button>
      </div>
      <div class="doc-viewer card">
        <h3 style="margin-bottom:8px;">${esc(job.title)} — ${esc(job.company)}</h3>
        <p style="font-size:0.8rem; color:var(--text-muted); margin-bottom:16px;">
          Status: <span class="badge-status ready">${esc(app.status || 'ready')}</span>
        </p>
        <div style="background:var(--bg-surface-sunken); padding:16px; border-radius:var(--radius-sm); font-family:var(--font-mono); font-size:0.85rem; white-space:pre-wrap; max-height:500px; overflow-y:auto;">
${esc(draft.cvText || 'Tailored CV Content')}
        </div>
        ${previewBlock}
      </div>
      <div class="card">
        <h3>AST Verifier & Blind Review</h3>
        <div style="margin-top:16px;">
          <div style="display:flex; align-items:center; gap:8px; margin-bottom:12px;">
            ${verificationBadge}
          </div>
          <ul style="margin:0 0 16px 16px;">${citedHtml}</ul>
          <div style="background:var(--bg-surface-sunken); padding:12px; border-radius:var(--radius-sm); margin-bottom:16px;">
            <h4 style="font-size:0.85rem; margin-bottom:4px;">Blind Review Panel</h4>
            ${reviewHtml}
          </div>
        </div>
      </div>
    `;
  }

  function renderEvidenceMap(store) {
    const container = document.getElementById('evidence-container');
    if (!container) return;

    const snapshot = store.state.snapshot || {};
    const claims = getDossierClaims(store);
    const profileSync = (snapshot.dashboard && snapshot.dashboard.profileSync) || null;
    const verified = claims.filter(c => c.status === 'VERIFIED').length;
    const pending = claims.filter(c => c.status === 'CONFIRM').length;

    const syncHtml = `
      <div class="card" style="margin-bottom:16px;">
        <h3 style="margin-bottom:6px;">Profile Sync</h3>
        <p style="font-size:0.85rem; color:var(--text-secondary);">
          Dossier ${profileSync && profileSync.dossierPresent === false && claims.length === 0 ? 'not loaded' : 'loaded'} ·
          ${claims.length} claim(s) · ${verified} verified · ${pending} awaiting confirmation ·
          Snapshot event #${snapshot.lastEventId || 0}
          ${profileSync && profileSync.updatedAt ? ` · Profile updated ${escapeHtml(profileSync.updatedAt)}` : ''}
        </p>
        <p style="font-size:0.8rem; margin-top:4px;">${pending === 0 ? 'All loaded claims are verified.' : 'Unconfirmed claims stay out of generated packs until a human confirms them.'}</p>
      </div>
    `;
    const syncContainer = document.getElementById('profile-sync-container');
    if (syncContainer) syncContainer.innerHTML = syncHtml;

    if (claims.length === 0) {
      container.innerHTML = `${syncContainer ? '' : syncHtml}
        <div class="card" style="text-align:center; padding:32px;">
          <p style="color:var(--text-secondary);">No dossier claims loaded yet.</p>
          <p style="font-size:0.85rem; color:var(--text-muted); margin-top:6px;">Claims appear here once a candidate dossier is available to the Command Center.</p>
        </div>`;
      return;
    }

    const rows = claims.map(c => `
      <tr>
        <td><code>[${escapeHtml(c.claimId)}]</code></td>
        <td>${escapeHtml(c.category)}</td>
        <td><span class="${c.status === 'VERIFIED' ? 'badge-verified' : 'badge-confirm'}">${escapeHtml(c.status)}</span></td>
        <td>${escapeHtml(c.text)}${c.metrics.length ? ` <span style="color:var(--text-muted);">(${escapeHtml(c.metrics.join(', '))})</span>` : ''}</td>
      </tr>
    `).join('');

    container.innerHTML = `
      ${syncContainer ? '' : syncHtml}
      <div class="table-scroll">
        <table class="matrix-table">
          <thead>
            <tr>
              <th>Claim</th>
              <th>Category</th>
              <th>Status</th>
              <th>Evidence Text</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function renderRunsTimeline(store) {
    const gridContainer = document.getElementById('agent-grid-container');
    const timelineContainer = document.getElementById('timeline-container');
    if (!gridContainer || !timelineContainer) return;

    const snapshot = store.state.snapshot || {};
    const charter = (snapshot.dashboard && Array.isArray(snapshot.dashboard.agentCharter) && snapshot.dashboard.agentCharter.length > 0)
      ? snapshot.dashboard.agentCharter
      : [
          { name: 'Dispatcher', role: 'State Waking', tier: 'Flash', mandate: 'Reads local state first and routes each request to a single owner.' },
          { name: 'Recon', role: 'Discovery & Triage', tier: 'Flash', mandate: 'Finds vacancies and scores fit without any penalty for posting age.' },
          { name: 'Scribe', role: 'CV & Cover Letter', tier: 'Pro', mandate: 'Drafts only from verified claims.' },
          { name: 'Inquisitor', role: 'Claim Verifier', tier: 'Pro+Script', mandate: 'Checks every cited claim against the dossier.' },
          { name: 'Critic', role: 'Blind Review Panel', tier: 'Pro', mandate: 'Reviews anonymized packs before they are marked ready.' },
          { name: 'Liaison', role: 'Signals & Cadence', tier: 'Flash', mandate: 'Tracks replies and follow-up timing; never sends outreach.' },
          { name: 'Navigator', role: 'Browser Sessions', tier: 'Flash', mandate: 'Prefills forms and stops at ready-to-submit for a human.' }
        ];
    const runsSummary = (store.state.runsData && store.state.runsData.agentRunsSummary) || {};

    gridContainer.innerHTML = charter.map(a => {
      const activity = runsSummary[`agent:${String(a.name).toLowerCase()}`] || runsSummary[a.name] || null;
      const statusLine = activity ? `${activity.eventCount} event(s)` : 'Charter';
      return `
      <div class="agent-card">
        <div style="flex:1;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <strong>${escapeHtml(a.name)}</strong>
            <span style="font-size:0.7rem; color:var(--text-muted);">${escapeHtml(a.tier || '')}</span>
          </div>
          <div style="font-size:0.75rem; color:var(--text-secondary);">${escapeHtml(a.role || '')}</div>
          <div style="font-size:0.72rem; color:var(--text-secondary); margin-top:4px;">${escapeHtml(a.mandate || '')}</div>
          <div style="font-size:0.7rem; color:var(--color-success); font-weight:600; margin-top:4px;">${escapeHtml(statusLine)}</div>
        </div>
      </div>`;
    }).join('');

    const runs = store.state.runsData || {};
    const events = runs.events || [];

    if (events.length === 0) {
      timelineContainer.innerHTML = `
        <div class="card" style="text-align:center; padding:24px;">
          <p style="color:var(--text-muted); font-size:0.875rem;">No ledger events loaded.</p>
        </div>
      `;
    } else {
      timelineContainer.innerHTML = events.slice(-30).reverse().map(e => `
        <div class="timeline-event">
          <div>
            <span style="font-family:var(--font-mono); font-size:0.75rem; font-weight:700; color:var(--color-primary); margin-right:8px;">#${e.id !== undefined ? e.id : e.seq}</span>
            <span style="font-size:0.85rem; font-weight:600;">${escapeHtml(e.event || e.type)}</span>
            <span style="font-size:0.75rem; color:var(--text-muted); margin-left:8px;">by ${escapeHtml(e.actor || 'system')}</span>
          </div>
          <div style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(new Date(e.timestamp || 0).toLocaleTimeString())}</div>
        </div>
      `).join('');
    }
  }

  function renderInsights(store) {
    const container = document.getElementById('insights-container');
    if (!container) return;
    const data = store.state.analytics ||
      (store.state.snapshot && store.state.snapshot.dashboard && store.state.snapshot.dashboard.analytics) ||
      null;
    if (!data) {
      container.innerHTML = `<div class="card"><p style="color:var(--text-secondary);">No analytics data available yet. Record outcomes in the local ledger to populate insights.</p></div>`;
      return;
    }
    const overall = (data.patterns && data.patterns.overall) || { n: 0, replied: 0, interviewed: 0, offered: 0, rejected: 0, insufficientData: true };
    const over14 = (data.velocity && data.velocity.silenceLatency && data.velocity.silenceLatency.over14Days) || 0;
    const bucketEntries = Object.entries((data.calibration && data.calibration.buckets) || {});
    const calRows = bucketEntries.map(([bucket, stats]) => `
      <tr>
        <td><strong>${esc(bucket)}</strong></td>
        <td>${esc(stats.n)}</td>
        <td>${stats.insufficientData ? '<span class="chip">insufficient data (n&lt;5)</span>' : esc(`${stats.interviewRate}%`)}</td>
        <td>${stats.insufficientData ? '<span class="chip">insufficient data (n&lt;5)</span>' : esc(`${stats.offerRate}%`)}</td>
      </tr>
    `).join('');

    const channelEntries = Object.entries((data.patterns && data.patterns.byChannel) || {});
    const chRows = channelEntries.length > 0
      ? channelEntries.map(([ch, stats]) => `
        <tr>
          <td><strong>${esc(ch)}</strong></td>
          <td>${esc(stats.n)}</td>
          <td>${esc(stats.pending)}</td>
          <td>${stats.insufficientData ? '<span class="chip">n&lt;5</span>' : esc(`${stats.interviewRate}%`)}</td>
        </tr>`).join('')
      : `<tr><td colspan="4" style="color:var(--text-muted);">No tracked applications yet.</td></tr>`;

    const gaps = (data.upskillGaps && Array.isArray(data.upskillGaps.gaps)) ? data.upskillGaps.gaps : [];
    const gapsHtml = gaps.length > 0
      ? `<ul>${gaps.map(g => `<li><strong>${esc(g.skill)}</strong> (weight ${esc(g.weightedFrequency)}) — ${esc(g.upskillBrief)}</li>`).join('')}</ul>`
      : `<p style="color:var(--text-muted);">No recurring missing JD skills detected yet.</p>`;

    const advHtml = Array.isArray(data.advisories) && data.advisories.length > 0
      ? `<div class="card insights-advisories"><h3>Advisories</h3><ul>${data.advisories.map(a => `<li>${esc(a)}</li>`).join('')}</ul></div>`
      : '';

    const liPreview = store.state.linkedinPreview || null;
    const liResultHtml = liPreview
      ? `<p style="margin-top:8px; font-size:0.85rem;">Parsed <strong>${esc(liPreview.count)}</strong> job alert item(s) (preview only, nothing fetched).</p>
         <ul>${(liPreview.items || []).map(i => `<li><strong>${esc(i.title)}</strong> — ${esc(i.company)} (${esc(i.location || 'N/A')})</li>`).join('')}</ul>`
      : '';

    const wcResult = store.state.warmConnectionsResult || null;
    const wcResultHtml = wcResult
      ? `<p style="margin-top:8px; font-size:0.85rem;">Checked <strong>${esc(wcResult.connectionCount)}</strong> local connections in memory (never saved).</p>
         <ul>${(wcResult.matchedCompanies || []).map(g => `<li><strong>${esc(g.company)}</strong>: ${esc(g.matchCount)} match(es)</li>`).join('') || '<li>No matches found.</li>'}</ul>`
      : '';

    const liveHelpersHtml = store.isOffline
      ? `<div class="card"><h3>Local LinkedIn Helpers</h3><p style="color:var(--text-muted);">Available in live mode (<code>crew ui</code>). Raw emails and connection CSVs are never embedded in offline exports.</p></div>`
      : `
      <div class="insights-grid">
        <div class="card">
          <h3>LinkedIn Alert Email Previewer</h3>
          <p class="view-subtitle" style="margin-bottom:8px;">Paste raw alert email text/HTML. Parsed locally; zero links fetched.</p>
          <textarea id="insights-li-input" rows="4" class="insights-textarea" placeholder="Paste LinkedIn job alert email..."></textarea>
          <div style="margin-top:8px;"><button class="btn btn-secondary btn-sm" id="btn-insights-li-preview">Preview Alert</button></div>
          <div id="insights-li-result">${liResultHtml}</div>
        </div>
        <div class="card">
          <h3>Warm Connections Matcher (In-Memory)</h3>
          <p class="view-subtitle" style="margin-bottom:8px;">Paste Connections CSV content. Matched in memory only — never persisted.</p>
          <textarea id="insights-wc-input" rows="4" class="insights-textarea" placeholder="First Name,Last Name,URL,Email Address,Company,Position,Connected On"></textarea>
          <div style="margin-top:8px;"><button class="btn btn-secondary btn-sm" id="btn-insights-wc-match">Match Companies</button></div>
          <div id="insights-wc-result">${wcResultHtml}</div>
        </div>
      </div>`;

    container.innerHTML = `
      <div class="insights-kpi-grid">
        <div class="card insights-kpi"><div class="kpi-label">Tracked Apps</div><div class="kpi-value">${esc(overall.n)}</div></div>
        <div class="card insights-kpi"><div class="kpi-label">Replied</div><div class="kpi-value">${esc(overall.replied)}</div></div>
        <div class="card insights-kpi"><div class="kpi-label">Interviewed</div><div class="kpi-value">${esc(overall.interviewed)}</div></div>
        <div class="card insights-kpi"><div class="kpi-label">Offers</div><div class="kpi-value">${esc(overall.offered)}</div></div>
        <div class="card insights-kpi"><div class="kpi-label">Waiting &ge;14d</div><div class="kpi-value">${esc(over14)}</div></div>
      </div>
      ${advHtml}
      <div class="insights-grid">
        <div class="card">
          <h3>Channel Funnel Cohorts</h3>
          <div class="insights-table-wrap">
            <table class="insights-table"><thead><tr><th>Channel</th><th>n</th><th>Pending</th><th>Interview %</th></tr></thead><tbody>${chRows}</tbody></table>
          </div>
        </div>
        <div class="card">
          <h3>Score Calibration (Advisory Only)</h3>
          <p class="view-subtitle" style="margin-bottom:8px;">${esc((data.calibration && data.calibration.advisoryNote) || 'Weights are never auto-mutated.')}</p>
          <div class="insights-table-wrap">
            <table class="insights-table"><thead><tr><th>Bucket</th><th>n</th><th>Interview %</th><th>Offer %</th></tr></thead><tbody>${calRows}</tbody></table>
          </div>
        </div>
      </div>
      <div class="card" style="margin-top:16px;">
        <h3>Recurring Missing JD Skills (Read-Only Brief)</h3>
        <div style="margin-top:8px;">${gapsHtml}</div>
      </div>
      <div style="margin-top:16px;">${liveHelpersHtml}</div>
    `;
  }

  // ==========================================================================
  // 4. App Initialization & Event Wiring
  // ==========================================================================

  function init() {
    const api = new CrewApiClient();
    const store = new CrewStore(api);

    // Restore persisted theme preference
    try {
      const savedTheme = localStorage.getItem('crew_theme');
      if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'system') {
        document.documentElement.setAttribute('data-theme', savedTheme);
      }
    } catch (_) {}

    // Subscribe renderers
    store.subscribe(() => {
      renderDecisionQueue(store);
      renderPipelineBoard(store);
      renderGlobalCoverage(store);
      renderWorkbench(store);
      renderEvidenceMap(store);
      renderRunsTimeline(store);
      renderInsights(store);
      renderSetupPolicy(store);

      const syncLabel = document.getElementById('sync-label');
      if (syncLabel) {
        syncLabel.textContent = store.isOffline ? 'Offline' : 'Sync';
      }
      const offlineBanner = document.getElementById('offline-banner');
      if (offlineBanner) {
        offlineBanner.hidden = !store.isOffline;
      }
      const modeSelect = document.getElementById('operating-mode-select');
      if (modeSelect) {
        modeSelect.value = store.state.operatingMode || 'tailor-then-approve';
        modeSelect.disabled = store.isOffline;
      }
    });

    // Nav Pills Tab Switching
    document.querySelectorAll('.nav-pill, .nav-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        switchView(store, btn.getAttribute('data-view'));
      });
    });

    // Operating Mode Switcher
    const modeSelectEl = document.getElementById('operating-mode-select');
    if (modeSelectEl) {
      modeSelectEl.addEventListener('change', async e => {
        const nextMode = e.target.value;
        if (store.isOffline) return;
        try {
          const updated = await api.setOperatingMode(nextMode);
          const resolvedMode = updated.operatingMode || nextMode;
          const policyModeEl = document.getElementById('policy-operating-mode');
          if (policyModeEl) policyModeEl.value = resolvedMode;
          store.setState({
            operatingMode: resolvedMode,
            settings: { ...(store.state.settings || {}), operatingMode: resolvedMode }
          });
        } catch (err) {
          alert(`Unable to update operating mode: ${err.message}`);
          modeSelectEl.value = store.state.operatingMode || 'tailor-then-approve';
        }
      });
    }

    // Track dirty edits inside #setup-policy-form so background polling won't overwrite them
    document.addEventListener('input', e => {
      if (e.target && e.target.closest && e.target.closest('#setup-policy-form')) {
        store.state.policyFormDirty = true;
      }
    });
    document.addEventListener('change', e => {
      if (e.target && e.target.closest && e.target.closest('#setup-policy-form')) {
        store.state.policyFormDirty = true;
      }
    });

    // Workbench controls (delegated since re-rendered)
    document.addEventListener('change', e => {
      if (!e.target) return;
      if (e.target.id === 'workbench-app-selector') {
        store.setState({ selectedJobId: e.target.value, workbenchPreview: null, workbenchVoiceReport: null });
      } else if (e.target.id === 'workbench-template-select') {
        store.setState({ workbenchTemplate: e.target.value });
      } else if (e.target.id === 'workbench-format-select') {
        store.setState({ workbenchFormat: e.target.value });
      }
    });

    // Theme Toggle (persisted to localStorage)
    const themeBtn = document.getElementById('btn-theme-toggle');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        const html = document.documentElement;
        const current = html.getAttribute('data-theme') || 'system';
        const next = current === 'dark' ? 'light' : 'dark';
        html.setAttribute('data-theme', next);
        try { localStorage.setItem('crew_theme', next); } catch (_) {}
      });
    }

    // Filter Bar Events
    const searchInput = document.getElementById('filter-search');
    if (searchInput) {
      searchInput.addEventListener('input', e => {
        store.setState({ filters: { ...store.state.filters, search: e.target.value } });
      });
    }
    const channelSelect = document.getElementById('filter-channel');
    if (channelSelect) {
      channelSelect.addEventListener('change', e => {
        store.setState({ filters: { ...store.state.filters, channel: e.target.value } });
      });
    }
    const scoreSelect = document.getElementById('filter-min-score');
    if (scoreSelect) {
      scoreSelect.addEventListener('change', e => {
        store.setState({ filters: { ...store.state.filters, minScore: parseFloat(e.target.value) || 0 } });
      });
    }

    // Modal Submission Handlers
    let currentSubmitJobId = null;
    const submitModal = document.getElementById('submit-modal');
    const tokenInput = document.getElementById('modal-submit-token');

    document.addEventListener('click', e => {
      const target = e.target;

      // Select role
      if (target.classList.contains('btn-select-role')) {
        const jobId = target.getAttribute('data-job-id');
        store.executeDecision({ type: 'shortlist', jobId });
      }

      // Park role
      if (target.classList.contains('btn-park-role')) {
        const jobId = target.getAttribute('data-job-id');
        store.executeDecision({ type: 'park', jobId, reason: 'user_parked' });
      }

      // Exclude role
      if (target.classList.contains('btn-exclude-role')) {
        const jobId = target.getAttribute('data-job-id');
        store.executeDecision({ type: 'not_interested', jobId, reason: 'not_interested' });
      }

      // Confirm claim
      if (target.classList.contains('btn-confirm-claim')) {
        const claimId = target.getAttribute('data-claim-id');
        store.executeDecision({ type: 'confirm_claim', claimId, evidence: 'Confirmed via Command Center UI' });
      }

      // Restore exclusion
      if (target.classList.contains('btn-restore-exclusion')) {
        const jobId = target.getAttribute('data-job-id');
        store.executeDecision({ type: 'restore_exclusion', jobId });
      }

      // Unhide a vacancy hidden by user automation rules
      if (target.classList.contains('btn-unhide-rule')) {
        const jobId = target.getAttribute('data-job-id');
        if (store.isOffline) {
          alert('Action disabled in offline snapshot mode. Run "crew ui" to unhide roles.');
          return;
        }
        api.updateSettings({ unhideJobId: jobId }).then(() => store.refreshAll()).catch(err => alert(`Unhide failed: ${err.message}`));
        return;
      }

      // Rehide a manually unhidden vacancy
      if (target.classList.contains('btn-rehide-rule')) {
        const jobId = target.getAttribute('data-job-id');
        if (store.isOffline) {
          alert('Action disabled in offline snapshot mode. Run "crew ui" to rehide roles.');
          return;
        }
        api.updateSettings({ rehideJobId: jobId }).then(() => store.refreshAll()).catch(err => alert(`Rehide failed: ${err.message}`));
        return;
      }

      // Approve outreach draft: copy the text for manual sending, then record
      // the approval. The crew never sends outreach itself.
      if (target.classList.contains('btn-approve-outreach')) {
        const jobId = target.getAttribute('data-job-id');
        const text = target.getAttribute('data-text') || '';
        const copyDone = () => {
          target.textContent = 'Copied — approval recorded';
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(copyDone).catch(() => {});
        } else {
          const helper = document.createElement('textarea');
          helper.value = text;
          document.body.appendChild(helper);
          helper.select();
          try { document.execCommand('copy'); copyDone(); } catch (_) {}
          document.body.removeChild(helper);
        }
        store.executeDecision({ type: 'approve_outreach', jobId, text }).catch(() => {});
      }

      // Jump from a ready pack straight into its workbench view
      if (target.classList.contains('btn-view-workbench')) {
        const jobId = target.getAttribute('data-job-id');
        store.setState({ selectedJobId: jobId });
        switchView(store, 'workbench');
      }

      // Open submit modal
      if (target.classList.contains('btn-open-submit-modal')) {
        currentSubmitJobId = target.getAttribute('data-job-id');
        if (submitModal) submitModal.classList.add('active');
      }

      // Cancel modal
      if (target.id === 'btn-modal-cancel') {
        if (submitModal) submitModal.classList.remove('active');
        currentSubmitJobId = null;
      }

      // Confirm modal submit
      if (target.id === 'btn-modal-confirm-submit') {
        const token = tokenInput ? tokenInput.value.trim() : '';
        if (!token) {
          alert('Guardrail Warning: A non-empty human authorization token is required.');
          return;
        }
        store.executeDecision({
          type: 'mark_submitted',
          jobId: currentSubmitJobId,
          token
        }).then(() => {
          if (submitModal) submitModal.classList.remove('active');
          if (tokenInput) tokenInput.value = '';
          currentSubmitJobId = null;
        });
      }

      // Workbench Preview
      if (target.id === 'btn-workbench-preview') {
        if (store.isOffline) {
          alert('Live document preview requires "crew ui".');
          return;
        }
        const jobId = target.getAttribute('data-job-id');
        api.previewDocument({
          jobId,
          template: store.state.workbenchTemplate,
          format: store.state.workbenchFormat
        }).then(res => {
          store.setState({ workbenchPreview: res });
        }).catch(err => alert(`Preview failed: ${err.message}`));
        return;
      }

      // Workbench Human-Voice Audit
      if (target.id === 'btn-voice-check') {
        if (store.isOffline) {
          alert('Human-Voice check requires "crew ui".');
          return;
        }
        const jobId = target.getAttribute('data-job-id');
        api.humanizeDraft({ jobId, lang: 'auto' }).then(res => {
          store.setState({ workbenchVoiceReport: res });
        }).catch(err => alert(`Voice check failed: ${err.message}`));
        return;
      }

      // Insights: LinkedIn Alert Previewer
      if (target.id === 'btn-insights-li-preview') {
        if (store.isOffline) return;
        const input = document.getElementById('insights-li-input');
        const content = input ? input.value : '';
        if (!content.trim()) return;
        api.previewLinkedInAlert(content).then(res => {
          store.setState({ linkedinPreview: res });
        }).catch(err => alert(`Preview failed: ${err.message}`));
        return;
      }

      // Insights: In-memory Warm Connections Matcher
      if (target.id === 'btn-insights-wc-match') {
        if (store.isOffline) return;
        const input = document.getElementById('insights-wc-input');
        const csv = input ? input.value : '';
        if (!csv.trim()) return;
        api.matchWarmConnections(csv).then(res => {
          store.setState({ warmConnectionsResult: res });
        }).catch(err => alert(`Match failed: ${err.message}`));
        return;
      }

      // Open Drawer
      const card = target.closest('.btn-open-drawer');
      if (card) {
        const jId = card.getAttribute('data-job-id');
        const drawer = document.getElementById('job-drawer');
        const content = document.getElementById('drawer-content');
        const titleEl = document.getElementById('drawer-job-title');
        const snap = store.state.snapshot || {};
        const job = (snap.jobs && snap.jobs[jId]) || {};
        if (drawer && content) {
          if (titleEl) titleEl.textContent = job.title || jId;
          const freshSignal = job.freshnessSignal || 'open';
          const freshBoost = typeof job.freshnessBoost === 'number' && job.freshnessBoost >= 0 ? job.freshnessBoost : 0;
          const safeHref = safeUrl(job.url);
          const whyList = Array.isArray(job.whyMatch) ? job.whyMatch : [];
          const gapList = Array.isArray(job.gaps) ? job.gaps : [];
          const tip = job.actionableTip ? `<div class="drawer-section"><strong>Actionable Tip</strong><p style="margin-top:4px;">${esc(job.actionableTip)}</p></div>` : '';
          const whyHtml = whyList.length
            ? `<div class="drawer-section"><strong>Why Match</strong><ul>${whyList.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>`
            : '';
          const gapsHtml = gapList.length
            ? `<div class="drawer-section"><strong>Gaps</strong><ul>${gapList.map(g => `<li>${esc(g)}</li>`).join('')}</ul></div>`
            : '';
          content.innerHTML = `
            <p><strong>Company:</strong> ${esc(job.company || 'N/A')}</p>
            <p><strong>Location:</strong> ${esc(job.location || 'N/A')}</p>
            <p><strong>Score:</strong> ${job.score !== undefined && job.score !== null ? esc(job.score) : 'N/A'}</p>
            <p><strong>Status:</strong> ${esc(job.status || 'N/A')}</p>
            <p style="margin-top:8px;"><span class="freshness-badge ${freshSignal === 'open' ? 'open' : ''}">${esc(freshSignal)} (+${esc(freshBoost.toFixed(2))})</span></p>
            ${whyHtml}
            ${gapsHtml}
            ${tip}
            <p style="margin-top:12px;"><strong>URL:</strong> <a href="${safeHref}" target="_blank" rel="noopener noreferrer" style="color:var(--color-primary);">${esc(job.url || 'None')}</a></p>
          `;
          drawer.classList.add('open');
        }
      }

      // Close Drawer
      if (target.id === 'btn-close-drawer') {
        const drawer = document.getElementById('job-drawer');
        if (drawer) drawer.classList.remove('open');
      }
    });

    // Save Setup & Policy Form
    document.addEventListener('submit', async e => {
      if (!e.target || e.target.id !== 'setup-policy-form') return;
      e.preventDefault();
      if (store.isOffline) return;
      const maxAgeVal = (document.getElementById('policy-max-age') || {}).value;
      const minScoreVal = (document.getElementById('policy-min-score') || {}).value;
      const countriesRaw = (document.getElementById('policy-target-countries') || {}).value || '';
      const excludedRaw = (document.getElementById('policy-excluded-companies') || {}).value || '';
      const checkedModes = [...document.querySelectorAll('.policy-workmode-cb:checked')].map(el => el.value);
      const countriesList = countriesRaw.split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
      const excludedList = excludedRaw.split(',').map(x => x.trim()).filter(Boolean);
      const payload = {
        operatingMode: (document.getElementById('policy-operating-mode') || {}).value,
        preferredCvTemplate: (document.getElementById('policy-cv-template') || {}).value,
        targetCountries: countriesList,
        workModes: checkedModes,
        automationPolicy: {
          age: (document.getElementById('policy-age-action') || {}).value || 'off',
          maxPostingAgeDays: maxAgeVal ? Number(maxAgeVal) : null,
          minFitScoreAction: (document.getElementById('policy-min-score-action') || {}).value || 'off',
          minFitScore: minScoreVal ? Number(minScoreVal) : null,
          requireSalary: (document.getElementById('policy-salary-action') || {}).value || 'off',
          excludedCompanies: excludedList,
          excludedCompaniesAction: (document.getElementById('policy-excluded-companies-action') || {}).value || 'off',
          countries: countriesList,
          countriesAction: (document.getElementById('policy-countries-action') || {}).value || 'off',
          workModes: checkedModes,
          workModesAction: (document.getElementById('policy-workmodes-action') || {}).value || 'off'
        }
      };
      try {
        const savedSettings = await api.updateSettings(payload);
        store.state.policyFormDirty = false;
        store.state.policySaveStatus = 'Saved locally.';
        if (savedSettings && savedSettings.operatingMode) {
          store.state.operatingMode = savedSettings.operatingMode;
          store.state.settings = savedSettings;
        }
        await store.refreshAll();
        const statusElAfter = document.getElementById('setup-policy-status');
        if (statusElAfter) statusElAfter.textContent = 'Saved locally.';
      } catch (err) {
        store.state.policySaveStatus = `Save failed: ${err.message}`;
        const statusElAfter = document.getElementById('setup-policy-status');
        if (statusElAfter) statusElAfter.textContent = store.state.policySaveStatus;
      }
    });

    // Boot
    store.init();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
