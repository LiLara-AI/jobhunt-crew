'use strict';

/**
 * JobHunt Crew — Native stdio MCP Server
 *
 * Implements the Model Context Protocol (MCP) JSON-RPC 2.0 stdio server.
 * Exposes core JobHunt Crew operations to Antigravity 2.0 and Claude Code agent teams.
 *
 * Zero external dependencies. Uses Node.js built-in runtime.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { EventLedger } = require('../ledger/ledger');
const { reduceEvents, writeSnapshotAtomically, replayLedger } = require('../ledger/reducer');
const { withLock } = require('../ledger/lock');
const { GuardrailEngine, OPERATING_MODES, resolveOperatingMode, canonicalizeEventName } = require('../guardrails/engine');
const { wrapUntrustedData, detectPromptInjection, sanitizeUntrustedText, neutralizeUntrustedDelimiters } = require('../guardrails/untrusted-content');
const { evaluateRole } = require('../discovery/role-evaluator');
const { verifyPostingLiveness } = require('../discovery/posting-signals');
const { ROADS, run: runRoad } = require('../discovery/roads');
const { ClaimVerifier } = require('../honest-cv/verify-claims');
const { VoiceHumanizer } = require('../honest-cv/voice-humanizer');
const { listCvTemplates, recommendTemplate, renderLatexCv } = require('../honest-cv/doc-generator');
const { generateCareerInsights, analyzePatterns, calibrateScores, analyzeFunnelVelocity, analyzeSalaryGap, analyzeUpskillGaps } = require('../operational/career-intelligence');
const { normalizeTotalComp, compareOffers, generateNegotiationScripts, scanContractRedFlags } = require('../crew/offer-advisor');
const { draftApplicationEmail, draftProactivePitch } = require('../crew/email-and-pitch');
const { buildPrepPlan, loadDebriefs, recordDebrief, analyzeEmployerRedFlags, exportInterviewIcs } = require('../crew/interview-suite');
const { EditorialRuleEngine } = require('../honest-cv/editorial-rules');
const { DiscoveryEngine, BrowserSweeps, ATS_REGISTRY, discoverCompanyPortal, mergeDiscoveredPortal, loadGlobalBoards } = require('../discovery');
const { exportVerifiedJsonResume, importJsonResumeWithConfirm, ensureContainedPath, assertNoForbiddenExportFlags, writeJsonExclusive } = require('../cli/commands/json-resume');
const { ApplyPackGenerator } = require('../honest-cv/apply-pack');
const { writeFileAtomicWithRetry } = require('../utils/workspace-settings');
const { BlindReviewPanel } = require('../honest-cv/review-panel');
const { OutreachGenerator } = require('../crew/outreach');
const { StarRStoryBank } = require('../crew/interview-story-bank');
const { KsaOfferCalculator } = require('../crew/ksa-offer');
const { CadenceEngine } = require('../crew/cadence');
const { createBackup, restoreBackup } = require('../operational/backup');
const { scanClosingSoonAlerts } = require('../operational/alerts');
const { generateRetrospective } = require('../operational/retrospective');
const { exportDashboard } = require('../command-center/exporter');
const { ContactTracker } = require('../operational/contacts');
const { normalizeJobUrl, checkDuplicateRequisition, generateRequisitionKey } = require('../guardrails/dedup');
const { resolveWorkspace, workspaceRefusal } = require('../cli/shared');

// lib/operational/migrate-legacy.js is owned by another workstream and may not
// exist yet. Resolve it lazily so the server still starts without it.
function loadMigrateLegacy() {
  try {
    return require('../operational/migrate-legacy');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

// A one-line value ending in a document extension is a path, not inline draft text:
// verifying the literal path string would "pass" with zero claims checked.
function looksLikeMissingFile(value) {
  return typeof value === 'string' && !/[\r\n]/.test(value) && /\.(md|markdown|txt|html?|json|docx?|pdf|rtf)$/i.test(value.trim());
}

const STORIES_FILE = 'stories.json';

/**
 * Loads interview stories saved by crew_interview_story into the bank and
 * returns the saved list. A story whose claim no longer validates against the
 * dossier is skipped rather than failing every story call.
 */
function loadSavedStories(workspace, bank) {
  const file = path.join(workspace, '.crew', STORIES_FILE);
  let saved = [];
  try {
    if (fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) { saved = []; }
  if (!Array.isArray(saved)) saved = [];
  for (const story of saved) {
    try { bank.addStory({ ...story }); } catch (_) {}
  }
  return saved;
}

const SERVER_NAME = 'jobhunt-crew-mcp';
const SERVER_VERSION = '0.10.3';
const PROTOCOL_VERSION = '2024-11-05';
// Versions this server can speak; echo the client's if listed, else fall back.
const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const { listCompactToolDefinitions, resolveCompactFacade } = require('./compact-profile');

/** Editors on Windows put an invisible mark at the start of a file. */
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

class McpServer {
  constructor(options = {}) {
    // Precedence: explicit option (the --workspace flag), CREW_WORKSPACE, then cwd.
    this.workspace = resolveWorkspace({ workspace: options.workspace }, { guard: false });
    const rawProfile = String(options.profile || process.env.CREW_MCP_PROFILE || 'full').trim().toLowerCase();
    this.profile = rawProfile === 'compact' ? 'compact' : 'full';
    // Hosts launch MCP servers from the plugin folder or the home directory; refuse to write .crew/ there.
    this.workspaceError = workspaceRefusal(this.workspace);
    this.crewDir = path.join(this.workspace, '.crew');
    this.ledgerPath = path.join(this.crewDir, 'ledger.jsonl');
    this.snapshotPath = path.join(this.crewDir, 'snapshot.json');
    this.lockPath = path.join(this.crewDir, 'ledger.lock');

    this.ledger = new EventLedger({
      workspaceDir: this.workspace,
      ledgerPath: this.ledgerPath,
      lockPath: this.lockPath
    });

    this.rl = null;
    this.tools = new Map();
    this.registerTools();
  }

  // ==========================================================================
  // Tool Definitions & Schema Registration
  // ==========================================================================

  registerTools() {
    this.tools.set('crew_record_event', {
      name: 'crew_record_event',
      description: 'Appends a typed domain event to the append-only ledger with concurrency locking, hash chaining, and guardrail enforcement.',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            description: 'Domain event type (e.g. JOB_DISCOVERED, JOB_TRIAGED, DRAFT_GENERATED, etc.)'
          },
          payload: {
            type: 'object',
            description: 'Structured event payload object'
          },
          actor: {
            type: 'string',
            description: 'Actor identity (e.g. agent:recon, agent:scribe, human)',
            default: 'agent'
          }
        },
        required: ['type', 'payload']
      },
      handler: (args) => this.toolRecordEvent(args)
    });

    this.tools.set('crew_get_snapshot', {
      name: 'crew_get_snapshot',
      description: 'Returns the latest materialized state snapshot of the job search workspace, optionally filtered.',
      inputSchema: {
        type: 'object',
        properties: {
          filter: {
            type: 'object',
            description: 'Optional filter criteria (e.g. status, company, limit)',
            properties: {
              status: { type: 'string', description: 'Filter jobs by status (e.g. discovered, shortlisted, submitted)' },
              company: { type: 'string', description: 'Filter jobs by company name substring' },
              limit: { type: 'integer', description: 'Maximum number of jobs to return' }
            }
          }
        }
      },
      handler: (args) => this.toolGetSnapshot(args)
    });

    this.tools.set('crew_triage_job', {
      name: 'crew_triage_job',
      description: 'Triages a discovered job with preference score and status verdict.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Unique vacancy ID' },
          score: { type: 'number', description: 'Rubric score from 0.0 to 5.0' },
          status: {
            type: 'string',
            enum: ['PASS', 'MARGINAL', 'FAIL', 'shortlisted', 'parked'],
            description: 'Triage verdict status'
          },
          rationale: { type: 'string', description: 'Reasoning for the triage score' }
        },
        required: ['job_id', 'score', 'status']
      },
      handler: (args) => this.toolTriageJob(args)
    });

    this.tools.set('crew_close_job', {
      name: 'crew_close_job',
      description: 'Closes a job with mandatory evidence (rejection notice, 404/410, passed deadline). Posting age alone is rejected by guardrails.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Unique vacancy ID to close' },
          evidence_type: {
            type: 'string',
            enum: ['http_404', 'http_410', 'explicit_closure_notice', 'passed_deadline', 'direct_rejection_email'],
            description: 'Type of verifiable evidence'
          },
          proof: { type: 'string', description: 'Non-empty evidence proof string, DOM snippet, or timestamp' },
          reason: { type: 'string', description: 'Human-readable explanation of closure' }
        },
        required: ['job_id', 'evidence_type', 'proof']
      },
      handler: (args) => this.toolCloseJob(args)
    });

    this.tools.set('crew_get_job', {
      name: 'crew_get_job',
      description: 'Fetches complete job details, status, and historical ledger events by vacancy ID.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Unique vacancy ID' }
        },
        required: ['job_id']
      },
      handler: (args) => this.toolGetJob(args)
    });

    this.tools.set('crew_doctor', {
      name: 'crew_doctor',
      description: 'Inspects system health, runtime state, lock status, and PII denylist configuration. Reports the absolute workspace folder in use and whether a candidate dossier exists there.',
      inputSchema: {
        type: 'object',
        properties: {
          fix: { type: 'boolean', description: 'Attempt automatic remediation of non-critical issues', default: false }
        }
      },
      handler: (args) => this.toolDoctor(args)
    });

    this.tools.set('crew_confirm_claims', {
      name: 'crew_confirm_claims',
      description: 'Marks dossier claims as VERIFIED. Call ONLY after the candidate has confirmed each of those facts in this conversation; never to unblock a draft on your own. Unconfirmed claims block verification and packaging.',
      inputSchema: {
        type: 'object',
        properties: {
          claim_ids: { type: 'array', items: { type: 'string' }, description: 'Claim IDs the candidate confirmed' },
          all: { type: 'boolean', description: 'Confirm every claim (only when the candidate reviewed the full list)' },
          evidence: { type: 'string', description: 'Optional note on how the candidate confirmed it' },
          dossier_path: { type: 'string', description: 'Optional path to candidate dossier JSON' }
        }
      },
      handler: (args) => {
        const { confirmClaimsInFile, findDossierFile } = require('../cli/commands/claim');
        const ids = args.all === true ? 'all' : (Array.isArray(args.claim_ids) ? args.claim_ids : []);
        if (ids !== 'all' && ids.length === 0) throw new Error('Provide "claim_ids" or "all": true');
        const file = findDossierFile(this.workspace, args.dossier_path);
        if (!fs.existsSync(file)) throw new Error(`Dossier file not found: ${file}`);
        return confirmClaimsInFile(file, ids, args.evidence);
      }
    });

    this.tools.set('crew_verify_draft', {
      name: 'crew_verify_draft',
      description: 'Compares a draft CV or letter with everything the user said, to catch a slip of the writer such as a mistyped figure. "violations" and "warnings" name details the profile does not hold, each with the exact words and the user\'s own version. Advice for the assistant; it stops nothing and says nothing about wording.',
      inputSchema: {
        type: 'object',
        properties: {
          draft_path: { type: 'string', description: 'Path to draft text file, or inline text string' },
          cover_letter_text: { type: 'string', description: 'Optional cover letter text for combined AST + CL verification' },
          dossier_path: { type: 'string', description: 'Optional path to candidate dossier JSON (defaults to <workspace>/dossier.json)' },
          job_id: { type: 'string', description: 'Optional vacancy ID' },
          company: { type: 'string', description: 'Optional target employer name (taken from job_id when omitted)' },
          facts: { type: 'array', items: { type: 'string' }, description: 'Things the user said in the chat that are not saved yet' }
        },
        required: ['draft_path']
      },
      handler: (args) => this.toolVerifyDraft(args)
    });

    this.tools.set('crew_humanize_cv', {
      name: 'crew_humanize_cv',
      description: 'Audits English (27) and Arabic (14) CV AI-writing patterns, applies safe mechanical polish (never auto-swapping verbs), and enforces fail-closed all-or-nothing rewrite invariance verification against the candidate dossier.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['analyze', 'polish', 'verify'],
            description: 'analyze = report issues & verb-swap suggestions; polish = safe mechanical cleanup or validate candidate_rewrite; verify = fail-closed invariance check between text and candidate_rewrite',
            default: 'analyze'
          },
          text: { type: 'string', description: 'Original CV or cover letter text (or workspace file path)' },
          candidate_rewrite: { type: 'string', description: 'Proposed rewritten text to verify fail-closed (required for verify, optional for polish)' },
          dossier_path: { type: 'string', description: 'Optional path to candidate dossier JSON' },
          claim_ids: { type: 'array', items: { type: 'string' }, description: 'Optional claim IDs to pass to ClaimVerifier' },
          company: { type: 'string', description: 'Optional target company name for ClaimVerifier' },
          lang: { type: 'string', enum: ['auto', 'en', 'ar'], description: 'Language pattern catalog to scan', default: 'auto' }
        },
        required: ['text']
      },
      handler: (args) => this.toolHumanizeCv(args)
    });

    this.tools.set('crew_list_cv_templates', {
      name: 'crew_list_cv_templates',
      description: 'Lists the CV looks and, for a profile and a job, recommends the format: look, pages, order of the sections, room for each job, and the reason in one sentence.',
      inputSchema: {
        type: 'object',
        properties: {
          language: { type: 'string', description: 'Optional document language (e.g. "en" or "ar") for recommendation' },
          title: { type: 'string', description: 'Optional role title for recommendation' },
          location: { type: 'string', description: 'Optional location for page-size recommendation (A4 vs Letter)' },
          dossier_path: { type: 'string', description: 'Optional path to candidate dossier JSON for recommendation' }
        }
      },
      handler: (args) => {
        const templates = listCvTemplates();
        let recommendation = null;
        if (args && (args.language || args.title || args.location || args.dossier_path)) {
          const dossier = args.dossier_path ? this.loadDossier(args.dossier_path, { required: true, enforceContainment: true }) : null;
          recommendation = recommendTemplate({
            language: args.language,
            title: args.title,
            location: args.location,
            dossier
          });
        }
        return { templates, recommendation };
      }
    });

    this.tools.set('crew_editorial_rules', {
      name: 'crew_editorial_rules',
      description: 'Manages self-learning editorial rules (list, learn, undo, or apply).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'learn', 'undo', 'apply'],
            description: 'Action to perform'
          },
          rule_id: { type: 'string', description: 'Rule identifier (required for learn and undo)' },
          pattern: { type: 'string', description: 'Pattern to match (required for learn)' },
          replacement: { type: 'string', description: 'Replacement string (required for learn)' },
          rationale: { type: 'string', description: 'Rationale or explanation' },
          category: { type: 'string', description: 'Category (vocabulary, omission, conciseness, formatting, styling)' },
          text: { type: 'string', description: 'Text to transform (required for apply)' }
        },
        required: ['action']
      },
      handler: (args) => this.toolEditorialRules(args)
    });

    this.tools.set('crew_discover_sweep', {
      name: 'crew_discover_sweep',
      description: 'Finds jobs. Without a provider it works from the saved preferences: action plan lists titles and sources, search reads the sources (about a minute; call again while goOn is true), add_jobs saves jobs found elsewhere and remembers the job boards behind them for the next search, why explains a job that was missed and repairs the cause, aside lists what was left out and why, coverage reports what was and was not searched. For boards that turn programs away: boards gives ready links, page_script the text to run in an open page, read_page turns pages into jobs; alert_setup, alert_searches and read_alerts do the same with job alert mails; services and search_services use the job data services the user has a key for; read_results takes the results of any other job tool as they came, and connector_searches gives the searches for such tools. With provider and target it reads one employer board (greenhouse, lever, ashby, workday, ...); ingest=true saves the new ones.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['plan', 'search', 'add_jobs', 'why', 'aside', 'coverage', ...ROADS], description: 'What to do with the saved preferences' },
          also: { type: 'array', items: { type: 'string' }, description: 'plan, search: further job titles to search for, any language' },
          jobs: { type: 'array', items: { type: 'object' }, description: 'add_jobs, why (one row): rows with title, company, location, url, source, postedAt, description, descriptionStatus, workMode' },
          searched: { type: 'array', items: { type: 'string' }, description: 'add_jobs: ids of the sources that were gone through' },
          about: { type: 'string', description: 'aside: a word to look for' },
          days: { type: 'integer', description: 'boards: only adverts of the last days' },
          pages: { type: 'integer', description: 'boards: links for how many pages of each search (1)' },
          board: { type: 'string', description: 'page_script: id of the board; empty for an unknown site' },
          page: { type: ['object', 'array', 'string'], description: 'read_page: what the page script handed back, or { url, title, html | snapshot | text }, or a list of these' },
          mails: { type: 'array', items: { type: 'object' }, description: 'read_alerts: mails as { from, subject, date, html, text }' },
          files: { type: 'array', items: { type: 'string' }, description: 'read_alerts: .eml, .html or .txt files, or a folder, in the workspace' },
          since: { type: ['string', 'integer'], description: 'alert_searches: a date, or a number of days (14)' },
          results: { type: ['object', 'array', 'string'], description: 'read_results: the answer of the other tool as it came' },
          file: { type: 'string', description: 'read_page, read_results: a file in the workspace instead' },
          tool: { type: 'string', description: 'read_results: name of the tool, e.g. JobSpy' },
          columns: { type: 'object', description: 'read_results: names of columns that were not recognised, e.g. { title: "text" }' },
          only: { type: 'array', items: { type: 'string' }, description: 'search_services: ids of the services to use' },
          more: { type: 'boolean', description: 'search_services: go on where the last run stopped' },
          save: { type: 'boolean', description: 'read_page, read_alerts, read_results: save the jobs at once' },
          provider: { type: 'string', description: 'ATS provider key' },
          target: {
            type: ['string', 'object'],
            description: 'Board token or company slug (string), or a board config object: Workday { tenant, dc, site }, Oracle { host, site }'
          },
          limit: { type: 'integer', description: 'Optional maximum vacancies to return' },
          ingest: { type: 'boolean', description: 'Record each new vacancy as a JOB_DISCOVERED ledger event', default: false }
        },
        required: []
      },
      handler: (args) => this.toolDiscoverSweep(args)
    });

    this.tools.set('crew_discover_smoke', {
      name: 'crew_discover_smoke',
      description: 'Smoke-checks discovery surfaces: lists ATS providers and attended browser boards, and evaluates a board session probe when supplied.',
      inputSchema: {
        type: 'object',
        properties: {
          board: { type: 'string', description: 'Optional browser board key (linkedin, bayt, gulftalent, naukrigulf, indeed)' },
          html: { type: 'string', description: 'Optional probed page HTML for session health evaluation' },
          logged_in_found: { type: 'boolean', description: 'Optional DOM probe: logged-in selector found' },
          login_wall_found: { type: 'boolean', description: 'Optional DOM probe: login wall selector found' }
        }
      },
      handler: (args) => this.toolDiscoverSmoke(args)
    });

    this.tools.set('crew_discover_portal', {
      name: 'crew_discover_portal',
      description: 'Safely inspects a company careers URL (SSRF-guarded, robots.txt-compliant, redirect-validated) to detect its ATS provider and extract embedded JSON-LD, RSS, Atom, or sitemap job postings. Set save=true to persist atomically to .crew/discovered-portals.json.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public HTTPS/HTTP company careers page URL' },
          respect_robots: { type: 'boolean', description: 'Check robots.txt before fetching target path', default: true },
          save: { type: 'boolean', description: 'Persist discovered portal atomically to .crew/discovered-portals.json', default: false }
        },
        required: ['url']
      },
      handler: async (args) => {
        const result = await discoverCompanyPortal(args.url, { respectRobots: args.respect_robots !== false });
        if (args.save === true) {
          const saved = mergeDiscoveredPortal(this.workspace, result);
          result.saved = { filePath: saved.filePath, totalPortals: saved.count };
        }
        return result;
      }
    });

    this.tools.set('crew_json_resume', {
      name: 'crew_json_resume',
      description: 'Interchanges candidate data with JSON Resume v1.0.0. Export strictly excludes unconfirmed [CONFIRM] claims and rejects draft/watermark flags; import tags every imported claim with [CONFIRM] instead of auto-verifying.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['export', 'import'], description: 'Operation to perform' },
          dossier_path: { type: 'string', description: 'Optional dossier path inside workspace (export)' },
          file: { type: 'string', description: 'Optional JSON Resume file path inside workspace (import)' },
          resume: { type: 'object', description: 'Inline JSON Resume v1.0.0 object (import)' },
          out_file: { type: 'string', description: 'Optional output path inside workspace' },
          draft: { type: 'boolean', description: 'Forbidden on export; always rejected', default: false }
        },
        required: ['action']
      },
      handler: (args) => {
        if (args.action === 'export') {
          assertNoForbiddenExportFlags(args);
          const safeDossierPath = args.dossier_path
            ? ensureContainedPath(this.workspace, args.dossier_path, { allowCrewDir: true, forWrite: false })
            : undefined;
          const dossier = this.loadDossier(safeDossierPath, { required: true, enforceContainment: true });
          const exported = exportVerifiedJsonResume(dossier, args);
          if (args.out_file) {
            const safeOut = ensureContainedPath(this.workspace, args.out_file, { forWrite: true });
            writeJsonExclusive(safeOut, exported.resume);
            return { ...exported, outPath: safeOut };
          }
          return exported;
        }
        if (args.action === 'import') {
          let payload = args.resume;
          if (!payload && args.file) {
            const safeIn = ensureContainedPath(this.workspace, args.file, { allowCrewDir: true, forWrite: false });
            if (!fs.existsSync(safeIn)) throw new Error(`JSON Resume file not found: ${safeIn}`);
            payload = fs.readFileSync(safeIn, 'utf8');
          }
          if (!payload) throw new Error('Provide "file" or "resume" for json-resume import.');
          const imported = importJsonResumeWithConfirm(payload);
          if (args.out_file) {
            const safeOut = ensureContainedPath(this.workspace, args.out_file, { forWrite: true });
            writeJsonExclusive(safeOut, imported.dossierData);
            return { ...imported, outPath: safeOut };
          }
          return imported;
        }
        throw new Error(`Unsupported crew_json_resume action: "${args.action}"`);
      }
    });

    this.tools.set('crew_list_boards', {
      name: 'crew_list_boards',
      description: 'Lists country-aware job boards (21 ISO-2 countries), localized query templates (EN/AR/DE/FR/ES), and public remote job APIs.',
      inputSchema: {
        type: 'object',
        properties: {
          country: { type: 'string', description: 'Optional ISO-2 country code filter (e.g. SA, AE, DE, GB, US)' }
        }
      },
      handler: (args) => {
        const data = loadGlobalBoards();
        if (args && args.country) {
          const code = String(args.country).trim().toUpperCase();
          const entry = data.countries && data.countries[code];
          if (!entry) throw new Error(`Unsupported country code: "${args.country}". Available: ${Object.keys(data.countries || {}).join(', ')}`);
          return { country: entry, queryTemplates: data.queryTemplates, publicApis: data.globalRemote.publicApis };
        }
        return {
          countryCount: Object.keys(data.countries || {}).length,
          countries: Object.keys(data.countries || {}),
          publicApis: data.globalRemote.publicApis,
          queryTemplates: data.queryTemplates
        };
      }
    });

    this.tools.set('crew_operating_mode', {
      name: 'crew_operating_mode',
      description: 'Resolves and explains the active operating mode (autopilot-to-gate, tailor-then-approve, discover-then-pick). All modes enforce human-only final submission.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', description: 'Optional operating mode ID to resolve' }
        }
      },
      handler: (args) => ({
        active: resolveOperatingMode(args && args.mode),
        availableModes: Object.values(OPERATING_MODES)
      })
    });

    this.tools.set('crew_review_record', {
      name: 'crew_review_record',
      description: 'Records a blind review verdict for a job application into the append-only ledger as BLIND_REVIEW_RECORDED.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Vacancy ID the review belongs to' },
          verdict: { type: 'string', enum: ['APPROVE', 'REQUEST_CHANGES'], description: 'Review panel verdict' },
          overall_score: { type: 'number', description: 'Overall panel score 0.0 to 5.0' },
          mode: { type: 'string', enum: ['standard', 'fast_lane'], description: 'Review mode used' },
          recommendations: { type: 'array', items: { type: 'string' }, description: 'Top panel recommendations' }
        },
        required: ['job_id', 'verdict']
      },
      handler: (args) => this.toolReviewRecord(args)
    });

    this.tools.set('crew_backup', {
      name: 'crew_backup',
      description: 'Creates a checksum-verified JSON backup of the .crew workspace directory plus dossier.json and search-config.json.',
      inputSchema: {
        type: 'object',
        properties: {
          out_file: { type: 'string', description: 'Optional output backup file path' }
        }
      },
      handler: (args) => this.toolBackup(args)
    });

    this.tools.set('crew_restore', {
      name: 'crew_restore',
      description: 'Restores a crew backup archive after checksum and ledger-chain verification.',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Path to the backup archive JSON' }
        },
        required: ['file']
      },
      handler: (args) => this.toolRestore(args)
    });

    this.tools.set('crew_alerts', {
      name: 'crew_alerts',
      description: 'Scans the snapshot for open vacancies whose deadlines fall inside the alert window (default 48 hours).',
      inputSchema: {
        type: 'object',
        properties: {
          window_hours: { type: 'number', description: 'Alert window in hours', default: 48 }
        }
      },
      handler: (args) => this.toolAlerts(args)
    });

    this.tools.set('crew_retro', {
      name: 'crew_retro',
      description: 'Generates a retrospective funnel report from recent ledger events (default window 7 days).',
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: 'Lookback window in days', default: 7 }
        }
      },
      handler: (args) => this.toolRetro(args)
    });

    this.tools.set('crew_export', {
      name: 'crew_export',
      description: 'Exports the offline single-file command-center dashboard HTML for the current snapshot.',
      inputSchema: {
        type: 'object',
        properties: {
          out_file: { type: 'string', description: 'Optional destination HTML file path' }
        }
      },
      handler: (args) => this.toolExport(args)
    });

    this.tools.set('crew_apply_pack', {
      name: 'crew_apply_pack',
      description: 'Writes the finished files to applications/<company>-<role>/: CV.pdf, CV.docx, Letter.pdf, Letter.docx and notes.md (a second language of the same job gets names such as CV-ar.pdf). Always writes, as drafted. "table" has one row for each thing the advert asks for, required first, and says where the CV answers it, what the user told you about it that the CV leaves out, and what nobody has said: work through it. "improve" names the changes that would lift this CV most: work through them and call again. "notPrinted" names saved things this CV leaves out. "notSaid" names details the profile does not hold, in case one is your own slip. "fixes" lists the only things not printed: open questions and wrong contact details. "pages" and "lastPageFill" show how full the last page is. A human submits.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Optional tracked vacancy ID (company, title, URL read from snapshot)' },
          company: { type: 'string', description: 'Employer name (required when job_id is absent)' },
          role_title: { type: 'string', description: 'Role title (required when job_id is absent)' },
          job_url: { type: 'string', description: 'Posting URL' },
          location: { type: 'string', description: 'Where the job is, as the posting writes it (sets paper size, length, and date and subject of the letter)' },
          tailored_cv: { type: 'object', description: 'The CV: { schemaVersion: "1.0", language: "en", "ar", "fr", ..., template, candidate: { headline }, summary: { text }, experience: [{ employer, title, location, startDate: "YYYY-MM", endDate, isCurrent, intro: "one or two lines about the job", bullets: ["..."] }], gaps: [{ from, to, label, note }], sections: [{ heading, before: "experience"|null, items: ["..." or { lead: "short label", text }] }], skillsFirst, level ("first-job"|"specialist"|"manager"|"executive"), pages, order: ["summary","results","experience","projects","sections","education","certifications","skills"] (leave these three out unless the user wants something else), skillGroups: [{ category, items }], education: ["..."], certifications: ["..."], languages: [{ name, level }] }. Name, contact details, links, languages and career breaks come from the profile when omitted.' },
          cv_text: { type: 'string', description: 'The CV as Markdown, instead of tailored_cv' },
          cover_letter_text: { type: 'string', description: 'The letter, plain text' },
          notes: { type: 'object', description: '{ emphasis: ["..."], gaps: ["..."], questions: ["..."] } for notes.md, in the user\'s language' },
          job_description: { type: 'string', description: 'The posting text when the job is not tracked' },
          facts: { type: 'array', items: { type: 'string' }, description: 'Things the user said in the chat that are not saved yet; they are added to the profile' },
          template: { type: 'string', description: 'Look of the CV: auto (default) or an id from crew_list_cv_templates' },
          language: { type: 'string', description: 'Language of the CV: en, ar, fr, de, es, it, nl, pt, pl, sv, da, no, fi, cs, ro, hu or el' },
          claims_used: { type: 'array', items: { type: 'string' }, description: 'Only without a draft: which saved facts the plain CV uses' },
          stated_page_limit: { type: 'number', description: 'Optional explicit employer/posting page limit' },
          destination: { type: 'string', description: 'Optional destination rule id (e.g. us-federal)' },
          market: { type: 'string', description: 'Optional target market (us | eu | gcc)' },
          details: { type: 'boolean', description: 'Also return full paths, the whole format plan and the form pre-fill plan', default: false }
        }
      },
      handler: (args) => this.toolApplyPack(args)
    });

    this.tools.set('crew_read_resume', {
      name: 'crew_read_resume',
      description: 'Reads a resume file (.docx, .txt or .md) from the workspace folder and returns its text. PDF is not supported.',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Resume file path inside the workspace folder' }
        },
        required: ['file']
      },
      handler: (args) => this.toolReadResume(args)
    });

    this.tools.set('crew_blind_review', {
      name: 'crew_blind_review',
      description: 'Runs the candidate-isolated dual-persona (Recruiter and Hiring Manager) blind review on a draft.',
      inputSchema: {
        type: 'object',
        properties: {
          job_title: { type: 'string', description: 'Target role title' },
          company: { type: 'string', description: 'Target employer' },
          requirements_text: { type: 'string', description: 'Job requirements text' },
          draft_text: { type: 'string', description: 'Draft document text (or use draft_path)' },
          draft_path: { type: 'string', description: 'Path to draft file (alternative to draft_text)' },
          document_type: { type: 'string', enum: ['cv', 'cover_letter'], description: 'Draft document type', default: 'cv' },
          mode: { type: 'string', enum: ['standard', 'fast_lane'], description: 'Review depth', default: 'standard' },
          dossier_path: { type: 'string', description: 'Optional dossier path used to scrub identity and audit isolation' }
        }
      },
      handler: (args) => this.toolBlindReview(args)
    });

    this.tools.set('crew_outreach', {
      name: 'crew_outreach',
      description: 'Drafts a sub-300-character outreach note for a recruiter, hiring manager, or peer, grounded in one verified claim. Draft only.',
      inputSchema: {
        type: 'object',
        properties: {
          persona: { type: 'string', enum: ['RECRUITER', 'HIRING_MANAGER', 'PEER'], description: 'Recipient persona', default: 'RECRUITER' },
          job_id: { type: 'string', description: 'Optional tracked vacancy ID' },
          company: { type: 'string', description: 'Employer name when job_id is absent' },
          role_title: { type: 'string', description: 'Role title when job_id is absent' },
          claim_id: { type: 'string', description: 'Optional claim ID to ground the note' },
          dossier_path: { type: 'string', description: 'Optional dossier path' }
        }
      },
      handler: (args) => this.toolOutreach(args)
    });

    this.tools.set('crew_interview_story', {
      name: 'crew_interview_story',
      description: 'Manages STAR+R interview stories bound to dossier claims: list confirmed stories, validate and add a story (saved to .crew/stories.json), or compile an interview pack.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'pack'], description: 'Operation to perform' },
          story: { type: 'object', description: 'Story object for add (situation, task, action, result, reflection, claimId)' },
          job_id: { type: 'string', description: 'Optional tracked vacancy ID for pack context' },
          company: { type: 'string', description: 'Employer name for pack when job_id is absent' },
          role_title: { type: 'string', description: 'Role title for pack when job_id is absent' },
          selected_story_ids: { type: 'array', items: { type: 'string' }, description: 'Optional story IDs for pack' },
          dossier_path: { type: 'string', description: 'Optional dossier path' }
        },
        required: ['action']
      },
      handler: (args) => this.toolInterviewStory(args)
    });

    this.tools.set('crew_ksa_offer', {
      name: 'crew_ksa_offer',
      description: 'Saudi labor offer calculations: salary split, GOSI, end-of-service benefits, non-compete checks, or a full offer evaluation.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['evaluate', 'salary', 'gosi', 'eosb', 'noncompete'], description: 'Calculation to run' },
          total_salary: { type: 'number', description: 'Monthly gross salary (evaluate, salary)' },
          basic: { type: 'number', description: 'Monthly basic salary when gross is unknown' },
          housing: { type: 'number', description: 'Monthly housing allowance (gosi wage object)' },
          is_saudi_national: { type: 'boolean', description: 'GOSI nationality branch: true for a Saudi national; omitted or false means non-Saudi (expatriate)', default: false },
          gosi_cohort: { type: 'string', enum: ['legacy', 'new_entrant'], description: 'GOSI cohort under Royal Decree M/273 (new_entrant for Saudi nationals registered on/after 2024-07-03)' },
          first_contribution_date: { type: 'string', description: 'ISO date of first GOSI contribution (auto-selects M/273 cohort)' },
          effective_date: { type: 'string', description: 'ISO calculation date for M/273 July step-ups' },
          monthly_wage: { type: 'number', description: 'Monthly actual wage for EOSB: basic + housing + transport + regular allowances (eosb)' },
          tenure_years: { type: 'number', description: 'Service years for EOSB (eosb, evaluate)' },
          separation_type: { type: 'string', enum: ['TERMINATION', 'CONTRACT_EXPIRY', 'RESIGNATION'], description: 'EOSB separation type (eosb, evaluate)' },
          probation_days: { type: 'integer', description: 'Probation length in days (evaluate)' },
          non_compete_months: { type: 'number', description: 'Non-compete duration in months' },
          non_compete_scope: { type: 'string', description: 'Non-compete geographic scope text' },
          transport: { type: 'number', description: 'Monthly transport allowance (evaluate)' },
          qiwa_notice_date: { type: 'string', description: 'Qiwa service-transfer notice date (evaluate)' },
          title: { type: 'string', description: 'Job title for localized-profession screening (evaluate)' }
        },
        required: ['action']
      },
      handler: (args) => this.toolKsaOffer(args)
    });

    this.tools.set('crew_cadence', {
      name: 'crew_cadence',
      description: 'Applications and follow-ups. "applied" saves an application the user has sent (Application.md beside the CV), gives the follow-up date and names earlier applications to that employer; call it again with day7_sent when the follow-up is out. "evaluate" lists every application with what is due. "calculate" works out one date.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['evaluate', 'calculate', 'applied'], description: 'Operation to perform', default: 'evaluate' },
          job_id: { type: 'string', description: 'Saved job (applied)' },
          company: { type: 'string', description: 'Employer, without job_id (applied)' },
          role_title: { type: 'string', description: 'Job title, without job_id (applied)' },
          job_url: { type: 'string', description: 'Link (applied)' },
          country: { type: 'string', description: 'Two-letter country, for its weekend (applied)' },
          answers: { type: 'object', description: 'What was answered in the form: { "Notice period": "30 days" } (applied). Never passwords, codes or ID numbers' },
          cover_letter_text: { type: 'string', description: 'The letter or message as sent (applied)' },
          notes: { type: 'string', description: 'Anything worth keeping for the interview (applied)' },
          submission_date: { type: 'string', description: 'ISO submission date (required for calculate; today when left out for applied)' },
          reference_date: { type: 'string', description: 'Optional ISO reference date' },
          day7_sent: { type: 'boolean', description: 'Whether the day-7 follow-up was sent (calculate)' },
          day14_sent: { type: 'boolean', description: 'Whether the day-14 follow-up was sent (calculate)' }
        }
      },
      handler: (args) => this.toolCadence(args)
    });

    this.tools.set('crew_migrate_legacy', {
      name: 'crew_migrate_legacy',
      description: 'Imports a legacy job-search workspace into the crew ledger. Requires lib/operational/migrate-legacy.js; reports clearly when that module is not present.',
      inputSchema: {
        type: 'object',
        properties: {
          source_path: { type: 'string', description: 'Path to the legacy workspace to import' },
          dry_run: { type: 'boolean', description: 'Preview the migration without writing', default: false }
        },
        required: ['source_path']
      },
      handler: (args) => this.toolMigrateLegacy(args)
    });

    this.tools.set('crew_evaluate_role', {
      name: 'crew_evaluate_role',
      description: 'Checks one posting against the user\'s dossier and returns `judge` ({score, verdict: apply|maybe|skip, blockers with the posting\'s own words, fits, gaps, confidence, needsReading}) and `notInProfile` (what the posting requires and the profile never mentions). With details: true also Sections A-H (kind of work, requirement-to-verified-claim matrix, tier strategy, FX alignment, tailoring angles, STAR+R stories, legitimacy/work-auth/repost/liveness, and Go/No-Go). It helps you read; you have the last word (skill judge-job). Always pass the location line. External JD text is fenced inside nonce-tagged <untrusted_data>.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Optional tracked vacancy ID from snapshot' },
          title: { type: 'string', description: 'Role title' },
          company: { type: 'string', description: 'Employer name' },
          location: { type: 'string', description: 'Role location' },
          url: { type: 'string', description: 'Posting URL' },
          jd_text: { type: 'string', description: 'Full job description text (untrusted external input)' },
          dossier_path: { type: 'string', description: 'Optional path to candidate dossier JSON' },
          check_live: { type: 'boolean', description: 'Perform SSRF-safe live URL check', default: false },
          details: { type: 'boolean', description: 'Also return sections A-H and the fenced posting text', default: false }
        }
      },
      handler: (args) => this.toolEvaluateRole(args)
    });

    this.tools.set('crew_contacts', {
      name: 'crew_contacts',
      description: 'Local recruiter contact book (.crew/contacts.jsonl): add, list, get, search, or record an interaction.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'get', 'search', 'record_interaction'], description: 'Operation to perform' },
          id: { type: 'string', description: 'Contact ID (get, record_interaction)' },
          name: { type: 'string', description: 'Contact name (add, or get by name)' },
          company: { type: 'string', description: 'Company name (add, list filter)' },
          role: { type: 'string', description: 'Contact role/title (add)' },
          persona: { type: 'string', description: 'Persona RECRUITER, HIRING_MANAGER, or PEER (add, list filter)' },
          email: { type: 'string', description: 'Email address (add)' },
          linkedin: { type: 'string', description: 'LinkedIn/profile URL (add)' },
          profile_url: { type: 'string', description: 'Profile URL (add)' },
          job_id: { type: 'string', description: 'Related vacancy ID (add, list filter)' },
          notes: { type: 'string', description: 'Notes (add)' },
          query: { type: 'string', description: 'Search query (search)' },
          channel: { type: 'string', description: 'Interaction channel (record_interaction)' },
          summary: { type: 'string', description: 'Interaction summary (record_interaction)' },
          next_follow_up_at: { type: 'string', description: 'Next follow-up ISO date' },
          last_contacted_at: { type: 'string', description: 'Last contacted ISO date (add)' }
        },
        required: ['action']
      },
      handler: (args) => this.toolContacts(args)
    });

    this.tools.set('crew_ats_check', {
      name: 'crew_ats_check',
      description: 'Reads a finished CV file back as an applicant system does and reports what it finds: name, contact, headings, each job with employer, title and dates, in order; which of the advert\'s own terms stand in the file and which do not; and the usual length for the country. No score. Without artifact_path it takes the CV written last, with its saved advert.',
      inputSchema: {
        type: 'object',
        properties: {
          artifact_path: { type: 'string', description: 'The file to read, inside the job-hunt folder (.pdf, .docx, .html or .txt)' },
          jd_text: { type: 'string', description: 'The posting text, when the file has no Posting.md beside it' },
          job_id: { type: 'string', description: 'Optional tracked vacancy, for its posting text and place' },
          title: { type: 'string', description: 'Job title' },
          company: { type: 'string', description: 'Employer' },
          location: { type: 'string', description: 'Where the job is; decides the usual length' },
          keywords: { type: 'array', items: { type: 'string' }, description: 'Terms to look for instead of those of the posting' },
          dossier_path: { type: 'string', description: 'Optional path to the profile' },
          language: { type: 'string', enum: ['en', 'ar'], description: 'Language of the LaTeX export' },
          template: { type: 'string', description: 'Look of the LaTeX export' },
          emit_latex: { type: 'boolean', description: 'Also return the profile as a single-column .tex file' }
        }
      },
      handler: (args) => this.toolAtsCheck(args)
    });

    this.tools.set('crew_career_analytics', {
      name: 'crew_career_analytics',
      description: 'Computes zero-token career intelligence analytics (patterns, advisory calibration, velocity, salary gap, upskill gaps, or unified summary) from local outcome events.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['summary', 'patterns', 'calibrate', 'velocity', 'salary-gap', 'upskill'], default: 'summary' },
          target_currency: { type: 'string', description: 'Optional target currency for FX normalization' },
          dossier_path: { type: 'string', description: 'Optional workspace-contained dossier path' }
        }
      },
      handler: (args) => this.toolCareerAnalytics(args)
    });

    this.tools.set('crew_offer_advisor', {
      name: 'crew_offer_advisor',
      description: 'Normalizes global total compensation, compares multiple offers side-by-side (with KSA calculator enrichment), drafts honest negotiation scripts, and scans EN/AR contracts for red flags (informational checklist only — not legal advice).',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['normalize', 'compare', 'scripts', 'redflags'] },
          offer: { type: 'object', description: 'Single offer object' },
          offers: { type: 'array', items: { type: 'object' }, description: 'Offers list for comparison' },
          preferences: { type: 'object', description: 'Preferences (targetCurrency, salaryFloor)' },
          target_currency: { type: 'string', description: 'Target currency code' },
          desired_floor: { type: 'number', description: 'Candidate desired floor for negotiation scripts' },
          competing_offer: { type: 'object', description: 'Optional real competing offer' },
          contract_text: { type: 'string', description: 'Contract text (EN/AR) for red-flag scan' }
        },
        required: ['action']
      },
      handler: (args) => this.toolOfferAdvisor(args)
    });

    this.tools.set('crew_draft_email', {
      name: 'crew_draft_email',
      description: 'Drafts claim-verified, voice-checked formal application emails or proactive pitches (strictly draft-only, zero sending, full CONFIRM quarantine).',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['application', 'pitch'], default: 'application' },
          dossier_path: { type: 'string', description: 'Optional workspace-contained dossier path' },
          job: { type: 'object', description: 'Job record (company, title, description)' },
          channel: { type: 'string', enum: ['direct', 'recruiter', 'referral'], default: 'direct' },
          company: { type: 'string', description: 'Target company (pitch mode)' },
          target_role: { type: 'string', description: 'Target role (pitch mode)' },
          evidenced_need: { type: 'string', description: 'Observed need/signal (pitch mode)' },
          recipient_name: { type: 'string', description: 'Optional recipient name' },
          override_body: { type: 'string', description: 'Optional custom body to verify fail-closed' }
        }
      },
      handler: (args) => this.toolDraftEmail(args)
    });

    this.tools.set('crew_interview_suite', {
      name: 'crew_interview_suite',
      description: 'Full interview suite: verified-story prep plans, locked debrief persistence with sparse abstention, EN/AR employer red-flag checklist, and strict RFC 5545 .ics export.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['plan', 'debrief_record', 'debrief_list', 'redflags', 'ics'] },
          job: { type: 'object', description: 'Job details' },
          dossier_path: { type: 'string', description: 'Optional workspace-contained dossier path' },
          interview_date: { type: 'string', description: 'Strict ISO timestamp for interview' },
          rounds: { type: 'array', items: { type: 'string' } },
          debrief: { type: 'object', description: 'Debrief record payload' },
          jd_text: { type: 'string', description: 'JD text for red-flag scan' },
          interview_notes: { type: 'string', description: 'Interview notes for red-flag scan' },
          posting_signals: { type: 'object', description: 'Optional repost signals' },
          company: { type: 'string' },
          role: { type: 'string' },
          start_iso: { type: 'string' },
          duration_minutes: { type: 'integer' },
          location: { type: 'string' },
          notes: { type: 'string' },
          url: { type: 'string', description: 'Optional https:// meeting link' },
          out_path: { type: 'string', description: 'Optional workspace-contained .ics output path' }
        },
        required: ['action']
      },
      handler: (args) => this.toolInterviewSuite(args)
    });

    // === v0.6.0 MCP Parity Tools (46 total) ===
    this.tools.set('crew_parse_reply', {
      name: 'crew_parse_reply',
      description: 'Classifies a recruiter email/DM (rejection-first + scam check) and proposes a stage update matched against active jobs without auto-applying.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Message body text' },
          subject: { type: 'string', description: 'Optional email subject' },
          sender: { type: 'string', description: 'Optional sender address or name' },
          apply: { type: 'boolean', description: 'If true, append REPLY_RECORDED for high-confidence non-scam match' }
        },
        required: ['text']
      },
      handler: (args) => this.toolParseReply(args)
    });

    this.tools.set('crew_check_liveness', {
      name: 'crew_check_liveness',
      description: 'Checks posting liveness using SSRF-safe DNS-pinned requests. Unknown/403/429/age never close a vacancy.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public HTTPS posting URL' },
          job_id: { type: 'string', description: 'Optional snapshot job ID' }
        }
      },
      handler: (args) => this.toolCheckLiveness(args)
    });

    this.tools.set('crew_multi_vacancy', {
      name: 'crew_multi_vacancy',
      description: 'Evaluates multiple vacancies at the same employer and recommends apply/skip strategy.',
      inputSchema: {
        type: 'object',
        properties: {
          company: { type: 'string', description: 'Employer name filter' },
          dossier_path: { type: 'string', description: 'Optional workspace-contained dossier path' }
        },
        required: ['company']
      },
      handler: (args) => this.toolMultiVacancy(args)
    });

    this.tools.set('crew_import_linkedin', {
      name: 'crew_import_linkedin',
      description: 'Parses zero-login LinkedIn job-alert emails or Connections CSV text/files locally with formula neutralization.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['alert', 'connections'], default: 'alert' },
          text: { type: 'string', description: 'Inline alert email or CSV text' },
          file_path: { type: 'string', description: 'Workspace-contained file path' }
        }
      },
      handler: (args) => this.toolImportLinkedIn(args)
    });

    this.tools.set('crew_answer_bank', {
      name: 'crew_answer_bank',
      description: 'Manages claim-verified, sensitivity-gated reusable screening answers under .crew/answer-bank.json.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'remove', 'match', 'unanswered'] },
          question: { type: 'string' },
          answer: { type: 'string' },
          topic: { type: 'string' },
          claim_ids: { type: 'array', items: { type: 'string' } },
          questions: { type: 'array', items: { type: 'string' } },
          id: { type: 'string' },
          dossier_path: { type: 'string' }
        },
        required: ['action']
      },
      handler: (args) => this.toolAnswerBank(args)
    });

    this.tools.set('crew_portal_health', {
      name: 'crew_portal_health',
      description: 'Inspects or records persistent per-board portal health, failure streaks, and half-open recovery.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['summary', 'record', 'should_probe'], default: 'summary' },
          provider: { type: 'string' },
          slug: { type: 'string' },
          status: { type: 'string' },
          http_status: { type: 'integer' },
          latency_ms: { type: 'integer' },
          job_count: { type: 'integer' },
          error: { type: 'string' }
        }
      },
      handler: (args) => this.toolPortalHealth(args)
    });

    this.tools.set('crew_jd_diff', {
      name: 'crew_jd_diff',
      description: 'Stores immutable content-hashed JD snapshots and computes offline revision diffs without inferring closure.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['record', 'history'], default: 'record' },
          job_id: { type: 'string' },
          text: { type: 'string' }
        },
        required: ['job_id']
      },
      handler: (args) => this.toolJdDiff(args)
    });

    this.tools.set('crew_privacy_scrub', {
      name: 'crew_privacy_scrub',
      description: 'Checks .pii-denylist status or performs best-effort outbound PII scrubbing returning per-category counts.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'scrub'], default: 'status' },
          text: { type: 'string' },
          file_path: { type: 'string', description: 'Optional workspace-contained input file path' }
        }
      },
      handler: (args) => this.toolPrivacyScrub(args)
    });

    this.tools.set('crew_skill_proof', {
      name: 'crew_skill_proof',
      description: 'Deterministically verifies every claimed skill against confirmed visible dossier claims, degrees, and certifications.',
      inputSchema: {
        type: 'object',
        properties: {
          skills: { type: 'array', items: { type: 'string' } },
          allow_ask: { type: 'boolean' },
          dossier_path: { type: 'string' }
        }
      },
      handler: (args) => this.toolSkillProof(args)
    });

    this.tools.set('crew_story_provenance', {
      name: 'crew_story_provenance',
      description: 'Verifies STAR+R interview story provenance, exact normalized metrics, claim binding, and visibility rules.',
      inputSchema: {
        type: 'object',
        properties: {
          story: { type: 'object' },
          dossier_path: { type: 'string' }
        },
        required: ['story']
      },
      handler: (args) => this.toolStoryProvenance(args)
    });

    this.tools.set('crew_weekly_digest', {
      name: 'crew_weekly_digest',
      description: 'Generates zero-token executive weekly digest from local ledger, explicit deadlines, latency, and discards.',
      inputSchema: {
        type: 'object',
        properties: {
          window_days: { type: 'number', default: 7 }
        }
      },
      handler: (args) => this.toolWeeklyDigest(args)
    });

    this.tools.set('crew_rejection_latency', {
      name: 'crew_rejection_latency',
      description: 'Computes submitted-to-rejection latency by channel with strict n < 5 cohort abstention.',
      inputSchema: { type: 'object', properties: {} },
      handler: () => this.toolRejectionLatency()
    });

    this.tools.set('crew_discard_analytics', {
      name: 'crew_discard_analytics',
      description: 'Summarizes excluded, parked, and objectively closed role reason counts (never counts posting-age drops).',
      inputSchema: { type: 'object', properties: {} },
      handler: () => this.toolDiscardAnalytics()
    });

    this.tools.set('crew_role_clarity', {
      name: 'crew_role_clarity',
      description: 'Advisory-only JD clarity decoder flagging missing compensation, scope sprawl, buzzwords, and team context.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          title: { type: 'string' },
          company: { type: 'string' },
          location: { type: 'string' },
          description: { type: 'string' }
        }
      },
      handler: (args) => this.toolRoleClarity(args)
    });

    this.tools.set('crew_jd_similarity', {
      name: 'crew_jd_similarity',
      description: 'Advisory-only offline token-shingle JD similarity clustering across tracked jobs.',
      inputSchema: {
        type: 'object',
        properties: {
          threshold: { type: 'number', default: 0.55 }
        }
      },
      handler: (args) => this.toolJdSimilarity(args)
    });

    this.tools.set('crew_discover_coverage', {
      name: 'crew_discover_coverage',
      description: 'Reports discovery adapter coverage, ATS detector count, regional packs, seed counts, and portal health.',
      inputSchema: { type: 'object', properties: {} },
      handler: () => this.toolDiscoverCoverage()
    });
  }

  // ==========================================================================
  // Core Helpers
  // ==========================================================================

  readSnapshot() {
    if (!fs.existsSync(this.snapshotPath)) {
      return { version: 1, lastEventId: 0, updatedAt: new Date().toISOString(), jobs: {}, applications: {}, decisions: [] };
    }
    try {
      return JSON.parse(fs.readFileSync(this.snapshotPath, 'utf8'));
    } catch (_) {
      return { version: 1, lastEventId: 0, updatedAt: new Date().toISOString(), jobs: {}, applications: {}, decisions: [] };
    }
  }

  loadDossier(dossierPathArg, { required = false, enforceContainment = true } = {}) {
    if (dossierPathArg) {
      const resolved = enforceContainment
        ? ensureContainedPath(this.workspace, dossierPathArg, { allowCrewDir: true, forWrite: false })
        : path.resolve(this.workspace, dossierPathArg);
      if (!fs.existsSync(resolved)) {
        if (required) throw new Error(`Dossier file not found: ${resolved}`);
        return null;
      }
      return readJson(resolved);
    }
    // Exporter order: .crew/dossier.json first, then <workspace>/dossier.json.
    const candidates = [
      path.join(this.workspace, '.crew', 'dossier.json'),
      path.join(this.workspace, 'dossier.json')
    ];
    for (const candidate of candidates) {
      const safeCandidate = ensureContainedPath(this.workspace, candidate, { allowCrewDir: true, forWrite: false });
      if (fs.existsSync(safeCandidate)) return readJson(safeCandidate);
    }
    if (required) throw new Error(`Dossier file not found: ${path.join(this.workspace, 'dossier.json')}`);
    return null;
  }

  resolveJobRecord(args) {
    if (args.job_id) {
      const snapshot = this.readSnapshot();
      const job = snapshot.jobs ? snapshot.jobs[args.job_id] : null;
      if (!job) throw new Error(`Job not found in snapshot: ${args.job_id}`);
      return {
        id: job.id || args.job_id,
        company: job.company || args.company || '',
        title: job.title || args.role_title || '',
        url: job.canonicalUrl || job.url || args.job_url || '',
        score: job.score
      };
    }
    return {
      id: args.job_id || 'job_target',
      company: args.company || '',
      title: args.role_title || args.job_title || '',
      url: args.job_url || ''
    };
  }

  async appendLedgerEvent(type, payload, actor = 'agent') {
    const canonicalType = canonicalizeEventName(type);
    const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD\u034F\u061C\u0000-\u001F\u007F]/g;
    const statusIsSubmitted = String((payload && payload.status) || '').replace(INVISIBLE_RE, '').trim().toLowerCase() === 'submitted';

    // 1. Guardrail Validation (strictly against canonical event name)
    const { assertApplicationReadyForPack, assertApplicationReadyForSubmit, computeDraftHash, getEffectiveDraftHash } = require('../guardrails/readiness');
    if (canonicalType === 'APPLICATION_SUBMITTED' || canonicalType === 'JOB_SUBMITTED' || statusIsSubmitted) {
      const jobId = payload.jobId || payload.id;
      GuardrailEngine.validateSubmission(actor, jobId, payload.token);
      if (!payload.token || typeof payload.token !== 'string' || payload.token.trim().length === 0) {
        throw new Error('GUARDRAIL_VIOLATION: Human submission requires a non-empty authorization token.');
      }
      const snapshot = this.readSnapshot();
      const job = snapshot.jobs ? snapshot.jobs[jobId] : null;
      const app = snapshot.applications ? snapshot.applications[jobId] : null;

      const isAlreadySubmitted = (job && job.status === 'submitted') || (app && (app.status === 'submitted' || app.confirmedByHuman === true));
      if (isAlreadySubmitted) {
        throw new Error('GUARDRAIL_VIOLATION: Application has already been submitted.');
      }

      assertApplicationReadyForSubmit(snapshot, jobId);

      if (process.env.CREW_HUMAN_SESSION_TOKEN) {
        const providedSession = String(payload.humanSessionToken || payload.token || '');
        const expectedBuf = Buffer.from(String(process.env.CREW_HUMAN_SESSION_TOKEN), 'utf8');
        const providedBuf = Buffer.from(providedSession, 'utf8');
        const matches = expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
        if (!matches) {
          throw new Error('GUARDRAIL_VIOLATION: MCP actor cannot spoof human submission without a matching human session token.');
        }
      } else if (process.env.CREW_ALLOW_LEGACY_MCP_SUBMIT !== '1') {
        throw new Error('GUARDRAIL_VIOLATION: MCP submission requires CREW_HUMAN_SESSION_TOKEN to be configured (or set CREW_ALLOW_LEGACY_MCP_SUBMIT=1 for legacy local tests).');
      }
    }

    if (canonicalType === 'DRAFT_GENERATED') {
      if ((payload.cvText !== undefined && payload.cvText !== null && typeof payload.cvText !== 'string')
        || (payload.clText !== undefined && payload.clText !== null && typeof payload.clText !== 'string')) {
        throw new Error('GUARDRAIL_VIOLATION: DRAFT_GENERATED cvText and clText must be strings when provided.');
      }
    }
    if (canonicalType === 'PACKAGE_MARKED_READY') {
      if (payload.claimVerification && Array.isArray(payload.claimVerification.violations) && payload.claimVerification.violations.length > 0) {
        throw new Error('GUARDRAIL_VIOLATION: Package cannot be marked ready with unresolved claim violations');
      }
      const jobId = payload.jobId || payload.id;
      if (jobId) {
        assertApplicationReadyForPack(this.readSnapshot(), jobId);
      } else {
        if (!payload.claimVerification || payload.claimVerification.passed !== true) {
          throw new Error('GUARDRAIL_VIOLATION: Package cannot be marked ready without passing claim verification');
        }
        if (!payload.reviewPanel || payload.reviewPanel.verdict !== 'APPROVE') {
          throw new Error('GUARDRAIL_VIOLATION: Package cannot be marked ready without review panel approval');
        }
      }
    }

    if (canonicalType === 'JOB_CLOSED') {
      const evidence = payload.evidence || {
        type: payload.evidenceType,
        proof: payload.proof,
        reason: payload.reason,
        days: payload.days,
        postedAgeDays: payload.postedAgeDays
      };
      GuardrailEngine.validateClosure(evidence);
    }

    if (canonicalType === 'FOLLOW_UP_SENT') GuardrailEngine.validateFollowUpSent(payload, this.readSnapshot());

    // 2. Append event via EventLedger (pass original token solely for ledger validation; ledger redacts on persist)
    const eventRecord = await this.ledger.appendEvent({
      event: type,
      payload,
      actor
    });

    // 3. Update snapshot
    await replayLedger({
      workspaceDir: this.workspace,
      ledgerPath: this.ledgerPath,
      snapshotPath: this.snapshotPath,
      rebuild: false
    });

    return eventRecord;
  }

  // ==========================================================================
  // Tool Handlers
  // ==========================================================================

  async toolRecordEvent(args) {
    const { type, payload, actor = 'agent' } = args;
    if (!type || typeof type !== 'string') throw new Error('Parameter "type" must be a non-empty string');
    if (!payload || typeof payload !== 'object') throw new Error('Parameter "payload" must be an object');

    const { hasReservedId } = require('../ledger/ledger');
    if (hasReservedId(payload)) {
      throw new Error('GUARDRAIL_VIOLATION: "__proto__", "constructor" and "prototype" cannot be used as a job id');
    }

    // Prevent agents from forging privileged verification, review, readiness, or human-decision events via generic crew_record_event.
    const { canonicalizeEventName } = require('../guardrails/engine');
    const canonicalType = canonicalizeEventName(type);
    const { PRIVILEGED_EVENTS } = require('../guardrails/readiness');
    if (PRIVILEGED_EVENTS.has(canonicalType)) {
      throw new Error(`GUARDRAIL_VIOLATION: Event "${canonicalType}" cannot be recorded directly via crew_record_event. Use its dedicated verified tool or human UI.`);
    }
    if (canonicalType === 'DRAFT_GENERATED') {
      if ((payload.cvText !== undefined && payload.cvText !== null && typeof payload.cvText !== 'string')
        || (payload.clText !== undefined && payload.clText !== null && typeof payload.clText !== 'string')) {
        throw new Error('GUARDRAIL_VIOLATION: DRAFT_GENERATED cvText and clText must be strings when provided.');
      }
    }
    if (canonicalType === 'PACKAGE_MARKED_READY') {
      const { assertApplicationReadyForPack } = require('../guardrails/readiness');
      const jobId = payload.jobId || payload.id;
      payload.jobId = jobId;
      assertApplicationReadyForPack(this.readSnapshot(), jobId);
    }

    const isSubmitEvt = canonicalType === 'APPLICATION_SUBMITTED' || canonicalType === 'JOB_SUBMITTED';
    const cleanActor = String(actor || '').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u00AD\u034F\u061C\u0000-\u001F\u007F]/g, '').trim();
    const safeActor = (!isSubmitEvt && /^human\b/i.test(cleanActor)) ? 'agent:mcp' : actor;
    const event = await this.appendLedgerEvent(type, payload, safeActor);
    return {
      success: true,
      seq: event.id || event.seq,
      timestamp: event.timestamp,
      hash: event.hash
    };
  }

  async toolGetSnapshot(args) {
    const filter = args.filter || {};
    const snapshot = this.readSnapshot();

    const fenceSnapshotJob = (job) => {
      if (!job || typeof job !== 'object') return job;
      const rawJd = String(job.jdText || job.description || '');
      const copy = { ...job };
      if (rawJd) {
        const scan = detectPromptInjection(rawJd);
        copy.untrustedRiskLevel = scan.riskLevel;
        copy.untrustedWarningsCount = scan.findings.length;
      }
      if ('description' in copy && copy.description) copy.description = '[FENCED — call crew_get_job]';
      if ('jdText' in copy && copy.jdText) copy.jdText = '[FENCED — call crew_get_job]';
      return copy;
    };

    if (!filter.status && !filter.company && !filter.limit) {
      const fencedJobs = {};
      for (const [id, job] of Object.entries(snapshot.jobs || {})) {
        fencedJobs[id] = fenceSnapshotJob(job);
      }
      return { workspace: this.workspace, ...snapshot, jobs: fencedJobs };
    }

    let jobs = Object.values(snapshot.jobs || {});
    if (filter.status) {
      jobs = jobs.filter(j => j.status && j.status.toLowerCase() === filter.status.toLowerCase());
    }
    if (filter.company) {
      jobs = jobs.filter(j => j.company && j.company.toLowerCase().includes(filter.company.toLowerCase()));
    }
    if (typeof filter.limit === 'number' && filter.limit > 0) {
      jobs = jobs.slice(0, filter.limit);
    }

    return {
      workspace: this.workspace,
      version: snapshot.version,
      lastEventId: snapshot.lastEventId,
      updatedAt: snapshot.updatedAt,
      filteredJobsCount: jobs.length,
      jobs: jobs.map(fenceSnapshotJob)
    };
  }

  async toolTriageJob(args) {
    const { job_id, score, status, rationale = '' } = args;
    if (!job_id) throw new Error('Parameter "job_id" is required');
    if (typeof score !== 'number' || score < 0.0 || score > 5.0) {
      throw new Error('Parameter "score" must be a number between 0.0 and 5.0');
    }
    if (!status) throw new Error('Parameter "status" is required');

    const snapshot = this.readSnapshot();
    if (!snapshot.jobs || !snapshot.jobs[job_id]) {
      throw new Error(`Job not found in snapshot: ${job_id}`);
    }

    const payload = {
      id: job_id,
      score,
      status,
      verdict: status,
      shortlisted: status === 'PASS' || status === 'MARGINAL' || status === 'shortlisted',
      rationale
    };

    const snapJob = snapshot.jobs[job_id];
    const event = await this.appendLedgerEvent('JOB_TRIAGED', payload, 'agent:recon');
    let archivedJd = null;
    if (payload.shortlisted) {
      try {
        const engine = new DiscoveryEngine({ workspaceDir: this.workspace });
        archivedJd = engine.archiveShortlistedJd(
          { ...snapJob, title: snapJob.title, company: snapJob.company, url: snapJob.canonicalUrl || snapJob.url, description: snapJob.description },
          { shortlisted: true, score, verdict: status },
          {}
        );
      } catch (_) { archivedJd = null; }
    }
    return {
      success: true,
      job_id,
      score,
      status,
      eventId: event.id || event.seq,
      archivedJd
    };
  }

  async toolCloseJob(args) {
    const { job_id, evidence_type, proof, reason = '' } = args;
    if (!job_id) throw new Error('Parameter "job_id" is required');
    if (!evidence_type) throw new Error('Parameter "evidence_type" is required');
    if (!proof) throw new Error('Parameter "proof" is required');

    const snapshot = this.readSnapshot();
    if (!snapshot.jobs || !snapshot.jobs[job_id]) {
      throw new Error(`Job not found in snapshot: ${job_id}`);
    }

    const payload = {
      id: job_id,
      reason: reason || `Closed with evidence: ${evidence_type}`,
      evidence: {
        type: evidence_type,
        proof
      }
    };

    const event = await this.appendLedgerEvent('JOB_CLOSED', payload, 'agent:recon');
    return {
      success: true,
      job_id,
      status: 'closed',
      evidenceType: evidence_type,
      eventId: event.id || event.seq
    };
  }

  async toolGetJob(args) {
    const { job_id } = args;
    if (!job_id) throw new Error('Parameter "job_id" is required');

    const snapshot = this.readSnapshot();
    const job = snapshot.jobs ? snapshot.jobs[job_id] : null;
    if (!job) {
      throw new Error(`Job not found: ${job_id}`);
    }

    const allEvents = this.ledger.readEvents();
    const rawHistory = allEvents.filter(e => e.payload && (e.payload.id === job_id || e.payload.jobId === job_id));
    const rawJd = String(job.jdText || job.description || '');
    const extraUntrustedTexts = [];
    if (job.jdText && job.description && job.description !== job.jdText) {
      extraUntrustedTexts.push(String(job.description));
    }
    const collectStrings = (val, seen = new WeakSet()) => {
      if (typeof val === 'string') {
        if (val.length > 0) extraUntrustedTexts.push(val);
        return;
      }
      if (!val || typeof val !== 'object' || seen.has(val)) return;
      seen.add(val);
      if (Array.isArray(val)) {
        for (const item of val) collectStrings(item, seen);
      } else {
        for (const v of Object.values(val)) collectStrings(v, seen);
      }
    };
    for (const ev of rawHistory) {
      if (ev && ev.payload && ev.payload.rawPayload) collectStrings(ev.payload.rawPayload);
    }
    const RISK_RANK = { none: 0, low: 1, medium: 2, high: 3 };
    const mergedFindings = [];
    const seenFindingIds = new Set();
    let maxRisk = 'none';
    const scanChunked = (str) => {
      const CHUNK = 180000;
      const OVERLAP = 2000;
      const step = CHUNK - OVERLAP;
      for (let offset = 0; offset < str.length; offset += step) {
        const res = detectPromptInjection(str.slice(offset, offset + CHUNK));
        if (RISK_RANK[res.riskLevel] > RISK_RANK[maxRisk]) maxRisk = res.riskLevel;
        for (const f of res.findings) {
          if (!seenFindingIds.has(f.id)) {
            seenFindingIds.add(f.id);
            mergedFindings.push(f);
          }
        }
        if (offset + CHUNK >= str.length) break;
      }
    };
    for (const part of [rawJd, ...extraUntrustedTexts]) {
      if (part) scanChunked(part);
    }
    const untrustedScan = {
      flagged: mergedFindings.length > 0,
      riskLevel: maxRisk,
      findings: mergedFindings
    };

    // Fence/redact raw unfenced JD copies recursively from both job and history payloads on MCP egress
    const safeJob = { ...job };
    if (safeJob.description) safeJob.description = '[FENCED — see fencedDescription]';
    if (safeJob.jdText) safeJob.jdText = '[FENCED — see fencedDescription]';
    const fenceNestedJd = (val, seen = new WeakSet()) => {
      if (!val || typeof val !== 'object') return val;
      if (seen.has(val)) return '[CYCLE]';
      seen.add(val);
      if (Array.isArray(val)) return val.map(item => fenceNestedJd(item, seen));
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === 'rawPayload' && v != null) {
          out[k] = '[REDACTED — raw ATS payload stored in ledger only]';
        } else if ((k === 'description' || k === 'jdText') && typeof v === 'string' && v.length > 0) {
          out[k] = wrapUntrustedData('job_description_history', v);
        } else {
          out[k] = fenceNestedJd(v, seen);
        }
      }
      return out;
    };
    const history = rawHistory.map(e => {
      if (!e || !e.payload || typeof e.payload !== 'object') return e;
      return { ...e, payload: fenceNestedJd(e.payload) };
    });
    const sanitizedWarnings = untrustedScan.findings.map(f => ({
      id: f.id,
      rule: f.id,
      category: f.category,
      severity: f.severity,
      riskLevel: f.severity,
      matchLength: typeof f.match === 'string' ? f.match.length : 0
    }));

    return {
      job: safeJob,
      history,
      ...(rawJd ? { fencedDescription: wrapUntrustedData('job_description', rawJd) } : {}),
      untrustedWarnings: sanitizedWarnings,
      untrustedRiskLevel: untrustedScan.riskLevel
    };
  }

  async toolDoctor(args = {}) {
    const shouldFix = Boolean(args.fix);
    const { runDiagnostics } = require('../operational/diagnostics');
    const report = await runDiagnostics({ workspace: this.workspace, fix: shouldFix });
    const dossierPath = [path.join(this.crewDir, 'dossier.json'), path.join(this.workspace, 'dossier.json')]
      .find(p => fs.existsSync(p)) || null;
    return {
      status: report.hasCriticalFailure ? 'FAIL' : 'PASS',
      workspace: this.workspace,
      dossier: { exists: Boolean(dossierPath), path: dossierPath },
      checks: (report.results || []).map(r => ({
        name: r.name,
        probeId: r.probeId,
        pass: r.probeId === 'WORKSPACE_DOSSIER' ? Boolean(dossierPath) && r.pass : r.pass,
        critical: Boolean(r.critical),
        message: r.message
      }))
    };
  }

  async toolVerifyDraft(args) {
    const { draft_path, dossier_path } = args;
    if (!draft_path) throw new Error('Parameter "draft_path" is required');

    // Same lookup as every other tool (.crew/dossier.json, then dossier.json); never a test fixture.
    const dossier = this.loadDossier(dossier_path, { required: true, enforceContainment: true });

    let draftText = draft_path;
    const isFileCandidate = looksLikeMissingFile(draft_path) ||
      (typeof draft_path === 'string' && !draft_path.includes('\n') && draft_path.length < 4096 &&
       (draft_path.includes('/') || draft_path.includes('\\') || draft_path.includes('..') || /\.(?:md|txt|docx|html|tex|json)$/i.test(draft_path)));
    if (isFileCandidate) {
      const resolvedDraftPath = ensureContainedPath(this.workspace, draft_path, { allowCrewDir: true, forWrite: false });
      if (fs.existsSync(resolvedDraftPath)) {
        const rawBuf = fs.readFileSync(resolvedDraftPath);
        if (rawBuf.includes(0) || (rawBuf.length >= 4 && ((rawBuf[0] === 0x50 && rawBuf[1] === 0x4b) || rawBuf.slice(0, 5).toString('latin1') === '%PDF-'))) {
          throw new Error(`GUARDRAIL_VIOLATION: Binary draft file (${path.basename(resolvedDraftPath)}) cannot be verified as UTF-8 text. Convert to .txt/.md first.`);
        }
        draftText = rawBuf.toString('utf8');
      } else if (looksLikeMissingFile(draft_path)) {
        throw new Error(`Draft file not found: ${resolvedDraftPath}`);
      }
    }

    // The employer being applied to is a legitimate name in a cover letter.
    const { computeDraftHash, getEffectiveDraftHash, matchesRegisteredDraft } = require('../guardrails/readiness');
    const snap = this.readSnapshot();
    const targetCompany = args.company ||
      (args.job_id && ((snap.jobs || {})[args.job_id] || {}).company) || undefined;
    const regApp = args.job_id && snap.applications ? snap.applications[args.job_id] : null;
    let parsedAst = null;
    let envelopeCl = null;
    if (typeof draftText === 'string' && draftText.trim().startsWith('{')) {
      try {
        const candidateJson = JSON.parse(draftText);
        if (candidateJson && typeof candidateJson === 'object' && candidateJson.schemaVersion === '1.0') {
          parsedAst = candidateJson;
        } else if (candidateJson && typeof candidateJson === 'object' && candidateJson.tailoredCv && typeof candidateJson.tailoredCv === 'object' && candidateJson.tailoredCv.schemaVersion === '1.0') {
          parsedAst = candidateJson.tailoredCv;
          if (typeof candidateJson.clText === 'string' && candidateJson.clText.trim()) envelopeCl = candidateJson.clText;
        }
      } catch (_) {}
    }
    const combinedClText = (typeof args.cover_letter_text === 'string' && args.cover_letter_text.trim())
      ? args.cover_letter_text
      : envelopeCl;
    const { verifyDraftFacts, computeCvDocumentHash } = require('../honest-cv/cv-document');
    const checkOptions = { targetCompany, facts: args.facts, job: { ...((args.job_id && (snap.jobs || {})[args.job_id]) || {}), company: targetCompany } };
    const parts = [verifyDraftFacts(parsedAst || draftText, dossier, checkOptions)];
    if (parsedAst && combinedClText) parts.push(verifyDraftFacts(combinedClText, dossier, checkOptions));
    const result = {
      passed: parts.every(r => r.passed),
      violations: parts.flatMap(r => r.violations),
      warnings: parts.flatMap(r => r.warnings)
    };
    result.summary = { passed: result.passed, violationsCount: result.violations.length, warningsCount: result.warnings.length, claimsUsed: parts[0].claimsUsed };
    let draftHash = parsedAst ? computeDraftHash('', combinedClText || '', parsedAst) : computeDraftHash(draftText, '');
    const reg = regApp && regApp.draft;
    const sameDraft = reg && (parsedAst
      ? reg.tailoredCv && !String(reg.cvText || '').trim() && computeCvDocumentHash(reg.tailoredCv) === computeCvDocumentHash(parsedAst) && String(reg.clText || '').trim() === String(combinedClText || '').trim()
      : matchesRegisteredDraft(draftText, reg.cvText, reg.clText, reg.tailoredCv));
    if (sameDraft) draftHash = getEffectiveDraftHash(regApp) || draftHash;

    // With a job_id the verdict is recorded, bound to draftHash so apply packs and submit gate can verify parity.
    let recorded = false;
    if (args.job_id) {
      await this.appendLedgerEvent('CLAIMS_VERIFIED', {
        jobId: args.job_id,
        passed: result.passed === true,
        violationsCount: (result.violations || []).length,
        violations: result.violations || [],
        draftHash
      }, 'agent:inquisitor');
      recorded = true;
    }

    return {
      passed: result.passed,
      draftHash,
      summary: result.summary,
      violations: result.violations,
      warnings: result.warnings,
      recorded
    };
  }

  async toolHumanizeCv(args) {
    const mode = String(args.mode || 'analyze').toLowerCase();
    if (!['analyze', 'polish', 'verify'].includes(mode)) {
      throw new Error(`Invalid mode "${mode}". Expected analyze, polish, or verify.`);
    }
    if (typeof args.text !== 'string') {
      throw new Error('Parameter "text" is required');
    }

    let original = args.text;
    if (!/[\r\n]/.test(args.text) && args.text.length < 4096) {
      const candidateResolved = path.resolve(this.workspace, args.text);
      const isTraversalOrAbs = path.isAbsolute(args.text) ||
        /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(args.text) ||
        args.text.includes('\0');
      const existsAtResolved = !args.text.includes('\0') && fs.existsSync(candidateResolved);

      if (isTraversalOrAbs || existsAtResolved) {
        const safeInputPath = ensureContainedPath(this.workspace, args.text, { allowCrewDir: true, forWrite: false });
        if (fs.existsSync(safeInputPath) && fs.statSync(safeInputPath).isFile()) {
          original = fs.readFileSync(safeInputPath, 'utf8');
        }
      }
    }

    // Fail closed when caller explicitly specifies a dossier path that does not exist.
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true });
    const options = {
      lang: args.lang || 'auto',
      dossier,
      claimIds: Array.isArray(args.claim_ids) ? args.claim_ids : [],
      targetCompany: args.company
    };

    if (mode === 'analyze') {
      const detection = VoiceHumanizer.detectVoiceIssues(original, { lang: options.lang });
      const voiceProfile = VoiceHumanizer.extractVoiceProfile([original]);
      return {
        mode: 'analyze',
        ...detection,
        suggestions: detection.verbSwaps.map(s => `Consider "${s.from}" -> "${s.suggest}" (suggestion only)`),
        voiceProfile
      };
    }

    if (mode === 'verify') {
      if (typeof args.candidate_rewrite !== 'string') {
        throw new Error('Parameter "candidate_rewrite" is required for mode "verify"');
      }
      const invariance = VoiceHumanizer.verifyRewriteInvariance(original, args.candidate_rewrite, dossier, options);
      return { mode: 'verify', ...invariance };
    }

    if (typeof args.candidate_rewrite === 'string') {
      options.candidateRewrite = args.candidate_rewrite;
    }
    return { mode: 'polish', ...VoiceHumanizer.humanize(original, options) };
  }

  async toolEditorialRules(args) {
    const { action, rule_id, pattern, replacement, rationale, category, text } = args;
    if (!action) throw new Error('Parameter "action" is required');

    const engine = new EditorialRuleEngine({ workspaceDir: this.workspace });

    switch (action) {
      case 'list': {
        const rules = engine.listRules();
        return {
          rulesCount: rules.length,
          rules
        };
      }

      case 'learn': {
        if (!rule_id || !pattern || replacement === undefined) {
          throw new Error('Parameters "rule_id", "pattern", and "replacement" are required for action "learn"');
        }
        const rule = engine.learnRuleFromCorrection(rule_id, pattern, replacement, rationale, { category });
        return {
          success: true,
          action: 'learned',
          rule
        };
      }

      case 'undo': {
        if (!rule_id) throw new Error('Parameter "rule_id" is required for action "undo"');
        const rule = engine.undoRule(rule_id);
        return {
          success: true,
          action: 'undone',
          rule
        };
      }

      case 'apply': {
        if (text === undefined) throw new Error('Parameter "text" is required for action "apply"');
        const transformed = engine.applyRules(text);
        return {
          success: true,
          transformedText: transformed
        };
      }

      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  /** The same plan, search and import as the command line, for hosts without a shell. */
  async discoverByAction(args) {
    const { loadPlan } = require('../cli/commands/discover');
    const search = require('../discovery/search');
    if (args.action === 'aside') {
      const jobs = search.listAside(this.workspace, String(args.about || ''));
      return { total: jobs.length, jobs: jobs.slice(0, 200) };
    }
    if (ROADS.includes(args.action)) {
      let saved = null;
      try { saved = loadPlan(this.workspace, {}); } catch (_) { /* some roads work without saved preferences */ }
      const inside = f => ensureContainedPath(this.workspace, f, { allowCrewDir: true, forWrite: false });
      return runRoad(this.workspace, args.action, { ...args, file: args.file ? inside(args.file) : undefined, files: args.files ? [].concat(args.files).map(inside) : undefined,
        // A path in "results" would be read from anywhere on the disk; files come through "file".
        results: typeof args.results === 'string' ? `\n${args.results}` : args.results }, saved);
    }
    const plan = loadPlan(this.workspace, { also: Array.isArray(args.also) ? args.also.join(';') : undefined });
    if (args.action === 'plan') return plan;
    if (args.action === 'search') return search.runSearch(this.workspace, plan, { seconds: 40 });
    if (args.action === 'coverage') return search.readCoverage(this.workspace, plan);
    if (args.action === 'why') return require('../discovery/own-boards').explainJob(this.workspace, plan, (Array.isArray(args.jobs) && args.jobs[0]) || {});
    if (args.action === 'add_jobs') {
      if (!Array.isArray(args.jobs)) throw new Error('Parameter "jobs" is required: a list of found jobs');
      return search.importJobs(this.workspace, args.jobs, plan, Array.isArray(args.searched) ? args.searched : []);
    }
    throw new Error(`Unknown action "${args.action}"`);
  }

  async toolDiscoverSweep(args) {
    const { provider, target, limit } = args;
    if (args.action && !provider) return this.discoverByAction(args);
    if (!provider) throw new Error('Parameter "provider" is required');
    if (!target || (typeof target !== 'string' && (typeof target !== 'object' || Array.isArray(target)))) {
      throw new Error('Parameter "target" is required: a board slug string, or an object such as { tenant, dc, site } (Workday) or { host, site } (Oracle)');
    }
    const ingest = args.ingest === true;
    const engine = new DiscoveryEngine({ workspaceDir: this.workspace });
    const sweepOpts = (typeof limit === 'number' && limit > 0) ? { limit: Math.max(limit * 5, 100) } : {};
    const result = await engine.sweepAts(provider, target, sweepOpts);
    const found = Array.isArray(result) ? result : (result && Array.isArray(result.jobs) ? result.jobs : []);
    const { filterClosedCandidates } = require('../discovery/bm25-funnel');
    const openFound = filterClosedCandidates(found);
    const capped = typeof limit === 'number' && limit > 0 ? openFound.slice(0, limit) : openFound;

    // Same dedup/ingest steps as the CLI `discover sweep` (lib/cli/commands/discover.js).
    const existingJobs = Object.values(this.readSnapshot().jobs || {});
    const jobs = [];
    let ingested = 0;
    let duplicates = 0;
    for (const cand of capped) {
      const cleanUrl = normalizeJobUrl(cand.url);
      const reqKey = generateRequisitionKey(cand.company, cand.title, cleanUrl, {
        location: cand.location,
        requisitionId: cand.requisitionId
      });
      const candidateObj = {
        id: cand.id || `job_${reqKey.slice(0, 10)}`,
        title: cand.title,
        company: cand.company,
        location: cand.location,
        url: cleanUrl,
        rawUrl: cand.url,
        requisitionId: cand.requisitionId || '',
        requisitionKey: reqKey,
        channel: cand.source || 'ats',
        source: cand.source || 'ats',
        remoteStatus: cand.remoteStatus,
        department: cand.department,
        compensation: cand.compensation,
        description: cand.description || cand.jdText || '',
        postedAt: cand.postedAt,
        deadlineAt: (() => { const { resolveEffectiveDeadline } = require('../discovery/eval-cache'); return resolveEffectiveDeadline(cand) || undefined; })(),
        closingDate: (() => { const { resolveEffectiveDeadline } = require('../discovery/eval-cache'); return resolveEffectiveDeadline(cand) || undefined; })(),
        deadline: cand.deadline || undefined,
        applicationDeadline: cand.applicationDeadline || undefined,
        deadlineEvidence: cand.deadlineEvidence || undefined,
        postedAgeDays: cand.postedAt ? Math.max(0, Math.floor((Date.now() - new Date(cand.postedAt).getTime()) / 86400000)) : 0,
        rawPayload: cand.rawPayload
      };
      const isDuplicate = checkDuplicateRequisition(existingJobs, candidateObj, { throwOnError: false }).isDuplicate;
      if (isDuplicate) duplicates++;
      else if (ingest) {
        await this.ledger.appendEvent({ event: 'JOB_DISCOVERED', payload: candidateObj, actor: 'agent:recon' });
        ingested++;
      }
      // Within one sweep a repeated posting counts as a duplicate whether or not it is ingested.
      if (!isDuplicate) existingJobs.push(candidateObj);
      // The model gets a slim row; rawPayload (full posting JSON) stays in the ledger only.
      jobs.push({
        id: candidateObj.id,
        title: candidateObj.title,
        company: candidateObj.company,
        location: candidateObj.location,
        url: candidateObj.url,
        postedAt: candidateObj.postedAt,
        remoteStatus: candidateObj.remoteStatus,
        department: candidateObj.department,
        duplicate: isDuplicate
      });
    }
    if (ingested > 0) {
      await replayLedger({ workspaceDir: this.workspace, ledgerPath: this.ledgerPath, snapshotPath: this.snapshotPath, rebuild: false });
    }
    return { provider, target, found: capped.length, ingested, duplicates, count: jobs.length, jobs };
  }

  async toolDiscoverSmoke(args) {
    const boards = BrowserSweeps.getTargetBoards();
    const atsProviders = ATS_REGISTRY
      ? (Array.isArray(ATS_REGISTRY) ? ATS_REGISTRY.map(p => p.id || p.name || String(p)) : Object.keys(ATS_REGISTRY))
      : [];
    const out = { atsProviders, browserBoards: boards };
    if (args.board) {
      out.board = BrowserSweeps.getBoardSpec(args.board);
      if (!out.board) throw new Error(`Unknown browser board: ${args.board}`);
      if (args.html || args.logged_in_found !== undefined || args.login_wall_found !== undefined) {
        out.session = BrowserSweeps.evaluateSessionHealth(args.board, {
          html: args.html || '',
          loggedInFound: args.logged_in_found,
          loginWallFound: args.login_wall_found
        });
      }
    }
    return out;
  }

  async toolReviewRecord(args) {
    const { job_id, verdict, overall_score, mode, recommendations, draft_hash } = args;
    if (!job_id) throw new Error('Parameter "job_id" is required');
    if (!verdict) throw new Error('Parameter "verdict" is required');
    const { getEffectiveDraftHash } = require('../guardrails/readiness');
    const app = (this.readSnapshot().applications || {})[job_id];
    const draftHash = (typeof draft_hash === 'string' && draft_hash.trim())
      ? draft_hash.trim()
      : (app ? getEffectiveDraftHash(app) : null);
    // Same flat event the CLI `review record` writes; bound to current draftHash.
    const event = await this.appendLedgerEvent('BLIND_REVIEW_RECORDED', {
      jobId: job_id,
      verdict: String(verdict).toUpperCase(),
      score: typeof overall_score === 'number' ? overall_score : null,
      mode: mode || 'standard',
      recommendations: Array.isArray(recommendations) ? recommendations : [],
      ...(draftHash ? { draftHash } : {})
    }, 'agent:critic');
    return { success: true, job_id, verdict, draftHash, eventId: event.id || event.seq };
  }

  async toolBackup(args) {
    let safeOutFile;
    if (args.out_file) {
      try {
        safeOutFile = ensureContainedPath(this.workspace, args.out_file, { allowCrewDir: false, forWrite: true, allowedExtensions: ['.json'] });
      } catch (err) {
        throw new Error(`Backup file path must stay inside the workspace as a .json file (outside .crew/): ${err.message}`);
      }
      const nativeReal = (p) => (typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p));
      const realWs = fs.existsSync(this.workspace) ? nativeReal(this.workspace) : path.resolve(this.workspace);
      const rel = (process.platform === 'win32'
        ? path.relative(realWs.toLowerCase(), safeOutFile.toLowerCase())
        : path.relative(realWs, safeOutFile)).split(path.sep).join('/').toLowerCase();
      if (rel === 'dossier.json' || rel === 'search-config.json' || rel.startsWith('applications/')) {
        throw new Error(`GUARDRAIL_VIOLATION: Backup file cannot overwrite reserved workspace path "${rel}".`);
      }
    }
    const { withLock } = require('../ledger/lock');
    const lockPath = path.join(this.crewDir, 'ledger.lock');
    return await withLock(async () => createBackup({
      workspaceDir: this.workspace,
      outFile: safeOutFile,
      exclusive: Boolean(safeOutFile)
    }), { lockPath, leaseMs: 30000, timeoutMs: 10000 });
  }

  async toolRestore(args) {
    if (!args.file) throw new Error('Parameter "file" is required');
    const containedBackup = ensureContainedPath(this.workspace, args.file, { allowCrewDir: true, forWrite: false });
    return restoreBackup({
      file: containedBackup,
      workspaceDir: this.workspace
    });
  }

  async toolAlerts(args) {
    const windowHours = typeof args.window_hours === 'number' && args.window_hours > 0 ? args.window_hours : 48;
    const alerts = scanClosingSoonAlerts(this.readSnapshot(), windowHours);
    return { windowHours, count: alerts.length, alerts };
  }

  async toolRetro(args) {
    const days = typeof args.days === 'number' && args.days > 0 ? args.days : 7;
    const events = this.ledger.readEvents();
    return generateRetrospective(events, { days });
  }

  async toolExport(args) {
    const rawOut = args.out_file || 'command-center-export.html';
    const outFile = ensureContainedPath(this.workspace, rawOut, { allowCrewDir: false, forWrite: true, allowedExtensions: ['.html', '.htm'] });
    const result = await exportDashboard({ workspace: this.workspace, outFile, includeDrafts: false });
    // Do not return the full HTML payload over MCP; report where it landed.
    return {
      outFile: result.outFile || outFile,
      sizeBytes: result.sizeBytes,
      exportedAt: result.exportedAt,
      lastEventId: result.lastEventId,
      jobCount: result.jobCount
    };
  }

  async toolApplyPack(args) {
    const job = this.resolveJobRecord(args);
    if (!job.company) throw new Error('Parameter "company" is required when job_id is absent or has no company');
    if (!job.title) throw new Error('Parameter "role_title" is required when job_id is absent or has no title');
    const dossier = this.loadDossier(args.dossier_path) || { candidate: {}, claims: [] };
    const snapshot = this.readSnapshot();
    const tracked = (args.job_id && snapshot.jobs && snapshot.jobs[args.job_id]) || {};
    const draft = ((args.job_id && snapshot.applications && snapshot.applications[args.job_id]) || {}).draft || {};
    const isTailored = Boolean(args.tailored_cv && typeof args.tailored_cv === 'object');
    const isText = typeof args.cv_text === 'string' && args.cv_text.trim().length > 0;
    const tailoredCv = isTailored ? args.tailored_cv : (isText ? null : draft.tailoredCv || null);
    const cvText = isText ? args.cv_text : (isTailored ? '' : String(draft.cvText || ''));
    const letterText = typeof args.cover_letter_text === 'string' && args.cover_letter_text.trim() ? args.cover_letter_text : String(draft.clText || '');
    const jobFacts = { ...job, location: args.location || tracked.location, description: args.job_description || tracked.jdText || tracked.description };
    const screeningAnswers = ApplyPackGenerator.generateScreeningAnswers(dossier, jobFacts, { facts: args.facts, language: args.language || (tailoredCv || {}).language });
    const preFillPlan = ApplyPackGenerator.buildPreFillPlan(jobFacts, dossier);

    const pack = ApplyPackGenerator.writeApplyPack(this.workspace, job.company, job.title, {
      dossier,
      jobId: args.job_id || null,
      jobUrl: job.url,
      jobLocation: jobFacts.location,
      jobDescription: jobFacts.description,
      tailoredCv,
      cvText,
      claimsUsed: args.claims_used,
      coverLetterText: letterText,
      facts: args.facts,
      notes: args.notes,
      template: args.template,
      language: args.language,
      statedPageLimit: args.stated_page_limit,
      destination: args.destination,
      market: args.market,
      screeningAnswers,
      preFillPlan
    });

    if (args.job_id) {
      // The files are ready. What the profile does not hold is noted beside that and stops nothing.
      const { computeDraftHash } = require('../guardrails/readiness');
      await this.appendLedgerEvent('DRAFT_GENERATED', { jobId: args.job_id, cvText, clText: letterText, ...(tailoredCv ? { tailoredCv } : {}), claimsUsed: args.claims_used || [] }, 'agent:scribe');
      await this.appendLedgerEvent('CLAIMS_VERIFIED', { jobId: args.job_id, passed: true, violationsCount: 0, violations: [], notInProfile: pack.notSaid.map(n => n.words), draftHash: computeDraftHash(cvText, letterText, tailoredCv) }, 'agent:inquisitor');
      if (cvText || tailoredCv || letterText) await this.appendLedgerEvent('PACKAGE_MARKED_READY', { jobId: args.job_id, applyPackPath: pack.relativePath, claimVerification: { passed: true, violations: [] } }, 'agent:scribe');
    }
    const factsSaved = this.saveFacts(args.facts, args.dossier_path);
    if (args.details === true) return { ...pack, factsSaved, screeningAnswers, preFillPlan, safetyGate: preFillPlan.safetyGate };
    // What the writer works with, and nothing else.
    const brief = ({ kind, words, where, yours, fix }) => ({ kind, words, where, ...(yours ? { yours } : {}), fix });
    const { confirmRequired, ...form } = screeningAnswers;
    return {
      status: pack.status, dir: pack.dir, files: Object.keys(pack.files), pages: pack.pages, lastPageFill: pack.lastPageFill,
      format: { template: pack.format.template, level: pack.format.level, pages: pack.format.pages, jobs: pack.format.jobs.map(j => `${j.employer}: ${j.bullets}`), reason: pack.format.reason },
      table: pack.table, ...(pack.notPrinted ? { notPrinted: pack.notPrinted } : {}), improve: pack.improve, fixes: pack.fixes.map(brief), notSaid: pack.notSaid.map(brief), warnings: pack.warnings.map(brief), messages: pack.messages,
      form: { ...form, stillOpen: confirmRequired.map(c => c.field).filter(f => f !== 'summary' && f !== 'currentRole') }, ...(factsSaved ? { factsSaved } : {})
    };
  }

  /** What the user said in the chat belongs to the profile, so that the next letter knows it too. */
  saveFacts(facts, dossierPath) {
    const said = (Array.isArray(facts) ? facts : []).map(f => String((f && f.text) || f || '').trim()).filter(f => f && f.length < 1000 && !/\[\s*CONFIRM/i.test(f));
    if (!said.length) return 0;
    const file = (dossierPath ? [path.resolve(this.workspace, dossierPath)] : [path.join(this.workspace, '.crew', 'dossier.json'), path.join(this.workspace, 'dossier.json')]).find(f => fs.existsSync(f));
    if (!file) return 0;
    const target = ensureContainedPath(this.workspace, file, { allowCrewDir: true, forWrite: true });
    const dossier = readJson(target);
    const key = t => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const known = new Set([...(Array.isArray(dossier.facts) ? dossier.facts : []), ...(Array.isArray(dossier.claims) ? dossier.claims.map(c => c && c.text) : [])].map(key));
    const fresh = [...new Set(said)].filter(f => !known.has(key(f)));
    if (!fresh.length) return 0;
    dossier.facts = [...(Array.isArray(dossier.facts) ? dossier.facts : []), ...fresh];
    writeFileAtomicWithRetry(target, JSON.stringify(dossier, null, 2) + '\n');
    return fresh.length;
  }

  /** Resolves a tool path argument and refuses a path that leaves the workspace. Links are not followed here (toolReadResume adds a realpath check). */
  resolveInWorkspace(value, label) {
    const file = path.resolve(this.workspace, String(value));
    const rel = path.relative(this.workspace, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`${label} must be inside the workspace folder.`);
    }
    return file;
  }

  async toolReadResume(args) {
    if (!args.file) throw new Error('Parameter "file" is required');
    // Workspace files only: this tool must not become a way to read arbitrary local files.
    const file = this.resolveInWorkspace(args.file, 'Resume file');
    const rel = path.relative(this.workspace, file);
    if (!['.docx', '.txt', '.md'].includes(path.extname(file).toLowerCase())) {
      throw new Error('Unsupported resume file type. Use .docx, .txt or .md, or paste the resume text instead.');
    }
    if (!fs.existsSync(file)) throw new Error(`Resume file not found: ${file}`);
    // A link or junction inside the workspace must not lead outside it.
    const realRel = path.relative(fs.realpathSync(this.workspace), fs.realpathSync(file));
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('Resume file must be inside the workspace folder.');
    }
    if (fs.statSync(file).size > 5 * 1024 * 1024) {
      throw new Error('Resume file is larger than 5 MB. Paste the resume text instead.');
    }
    const { readResumeFile } = require('../honest-cv/intake-wizard');
    const text = readResumeFile(file);
    return { file: rel, characters: text.length, text };
  }

  async toolBlindReview(args) {
    let draftText = args.draft_text;
    if (!draftText && args.draft_path) {
      const resolved = ensureContainedPath(this.workspace, args.draft_path, { allowCrewDir: true, forWrite: false });
      if (!fs.existsSync(resolved)) throw new Error(`Draft file not found: ${resolved}`);
      // A Word or PDF file is read as its text, never as its bytes.
      if (/\.(?:docx|pdf|html?)$/i.test(resolved)) {
        const { runAtsRoundTrip } = require('../honest-cv/ats-audit');
        draftText = (await runAtsRoundTrip(resolved, {})).extractedText;
        if (!String(draftText || '').trim()) throw new Error(`No text can be read from ${path.basename(resolved)}.`);
      } else draftText = fs.readFileSync(resolved, 'utf8');
    }
    if (!draftText) throw new Error('Parameter "draft_text" or "draft_path" is required');
    // Fail closed when caller explicitly specifies a dossier path that does not exist.
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true });
    return BlindReviewPanel.evaluate(
      { title: args.job_title || '', company: args.company || '', requirementsText: args.requirements_text || '' },
      { type: args.document_type || 'cv', content: draftText },
      { mode: args.mode || 'standard', ...(dossier ? { dossier } : {}) }
    );
  }

  async toolOutreach(args) {
    const job = this.resolveJobRecord(args);
    const dossier = this.loadDossier(args.dossier_path) || {};
    return OutreachGenerator.generateOutreach({
      persona: args.persona || 'RECRUITER',
      jobRecord: { company: job.company || undefined, title: job.title || undefined },
      dossier,
      claimId: args.claim_id || undefined
    });
  }

  async toolInterviewStory(args) {
    const { action } = args;
    if (!action) throw new Error('Parameter "action" is required');
    const dossier = this.loadDossier(args.dossier_path) || {};
    const bank = new StarRStoryBank(dossier);
    const saved = loadSavedStories(this.workspace, bank);
    switch (action) {
      case 'list':
        return { stories: bank.getStoriesForRole({}) };
      case 'add': {
        if (!args.story || typeof args.story !== 'object') throw new Error('Parameter "story" is required for action "add"');
        // Own id namespace: the bank numbers id-less dossier stories by position, which would collide with saved ones.
        let id = args.story.id;
        for (let n = saved.length + 1; !id; n++) {
          if (!bank.stories.has(`saved_story_${n}`)) id = `saved_story_${n}`;
        }
        const validated = bank.addStory({ ...args.story, id });
        // StarRStoryBank is in-memory, so added stories are kept in .crew/stories.json (same id replaces).
        // The input is stored, not the validated copy, so status and rubric are re-derived from the dossier on each load.
        const storiesPath = path.join(this.crewDir, STORIES_FILE);
        fs.mkdirSync(this.crewDir, { recursive: true });
        fs.writeFileSync(storiesPath, JSON.stringify([...saved.filter(s => s.id !== id), { ...args.story, id }], null, 2), 'utf8');
        return { success: true, persisted: true, storiesPath, story: validated };
      }
      case 'pack': {
        const job = this.resolveJobRecord(args);
        return bank.generateInterviewPack(
          { company: job.company || undefined, title: job.title || undefined },
          Array.isArray(args.selected_story_ids) ? args.selected_story_ids : null
        );
      }
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  async toolKsaOffer(args) {
    const { action } = args;
    if (!action) throw new Error('Parameter "action" is required');
    // Not stated means non-Saudi (expatriate), the same default as the CLI and the library.
    const isSaudi = args.is_saudi_national === true;
    switch (action) {
      case 'salary': {
        const amount = typeof args.total_salary === 'number' ? args.total_salary : args.basic;
        if (typeof amount !== 'number') throw new Error('Parameter "total_salary" (or "basic") is required for action "salary"');
        return KsaOfferCalculator.calculateSalaryStructure(amount, { isGross: typeof args.total_salary === 'number' });
      }
      case 'gosi': {
        if (typeof args.basic !== 'number' && typeof args.total_salary !== 'number') {
          throw new Error('Parameter "basic" (with optional "housing") or "total_salary" is required for action "gosi"');
        }
        const wage = typeof args.basic === 'number'
          ? { basic: args.basic, housing: typeof args.housing === 'number' ? args.housing : 0 }
          : KsaOfferCalculator.calculateSalaryStructure(args.total_salary);
        return KsaOfferCalculator.calculateGosi(wage, isSaudi, {
          cohort: args.gosi_cohort,
          firstContributionDate: args.first_contribution_date,
          effectiveDate: args.effective_date
        });
      }
      case 'eosb': {
        if (typeof args.monthly_wage !== 'number' || typeof args.tenure_years !== 'number') {
          throw new Error('Parameters "monthly_wage" and "tenure_years" are required for action "eosb"');
        }
        return KsaOfferCalculator.calculateEosb(args.monthly_wage, args.tenure_years, args.separation_type || 'TERMINATION');
      }
      case 'noncompete':
        return KsaOfferCalculator.validateNonCompete({
          durationMonths: args.non_compete_months,
          geographicScope: args.non_compete_scope
        });
      case 'evaluate':
        return KsaOfferCalculator.evaluateOffer({
          totalSalary: args.total_salary,
          basic: args.basic,
          housing: args.housing,
          transport: args.transport,
          isSaudiNational: typeof args.is_saudi_national === 'boolean' ? isSaudi : undefined,
          gosiCohort: args.gosi_cohort,
          firstContributionDate: args.first_contribution_date,
          effectiveDate: args.effective_date,
          tenureYears: args.tenure_years,
          separationType: args.separation_type,
          probationDays: args.probation_days,
          nonCompeteMonths: args.non_compete_months,
          nonCompeteScope: args.non_compete_scope,
          qiwaNoticeDate: args.qiwa_notice_date,
          title: args.title
        });
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  async toolCadence(args) {
    const action = args.action || 'evaluate';
    const referenceDate = args.reference_date ? new Date(args.reference_date) : new Date();
    if (action === 'calculate') {
      if (!args.submission_date) throw new Error('Parameter "submission_date" is required for action "calculate"');
      return CadenceEngine.calculateCadence(args.submission_date, referenceDate, {
        day7FollowUpSent: args.day7_sent === true,
        day14FollowUpSent: args.day14_sent === true
      });
    }
    const { recordApplied, readApplied } = require('../crew/applied');
    if (action === 'applied') {
      const job = this.resolveJobRecord(args);
      const saved = (args.job_id && (this.readSnapshot().jobs || {})[args.job_id]) || {};
      const prefs = ((this.loadDossier() || {}).preferences || {}).countries;
      return recordApplied(this.workspace, {
        company: job.company, title: job.title, jobId: args.job_id, url: job.url, appliedOn: args.submission_date,
        country: args.country || saved.countryCode || (Array.isArray(prefs) ? prefs[0] : ''),
        answers: args.answers, letter: args.cover_letter_text, notes: args.notes, day7Sent: args.day7_sent, day14Sent: args.day14_sent
      });
    }
    if (action === 'evaluate') {
      const snapshot = this.readSnapshot();
      const tracked = Object.values(snapshot.applications || {});
      const known = new Set(tracked.filter(a => a.submittedAt || a.appliedAt).map(a => a.jobId || a.id));
      const applications = [...tracked, ...readApplied(this.workspace).filter(a => !a.jobId || !known.has(a.jobId))];
      const results = CadenceEngine.evaluateApplications(applications, referenceDate);
      return { count: results.length, applications: results };
    }
    throw new Error(`Unknown action: ${action}`);
  }

  async toolEvaluateRole(args = {}) {
    const snapshot = this.readSnapshot();
    const snapJob = (args.job_id && snapshot.jobs) ? snapshot.jobs[args.job_id] : null;
    if (args.job_id && !snapJob) {
      throw new Error(`Job not found in snapshot: ${args.job_id}`);
    }
    const rawJd = args.jd_text !== undefined
      ? String(args.jd_text)
      : String((snapJob && (snapJob.jdText || snapJob.description)) || '');
    const job = {
      ...(snapJob || {}),
      title: args.title || (snapJob && snapJob.title) || 'Target Role',
      company: args.company || (snapJob && snapJob.company) || 'Unknown',
      location: args.location || (snapJob && snapJob.location) || 'Unknown',
      url: args.url || (snapJob && (snapJob.canonicalUrl || snapJob.url)) || '',
      jdText: rawJd
    };
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true }) || {};
    let storiesFromDisk = null;
    try {
      const storiesPath = path.join(this.workspace, '.crew', 'stories.json');
      if (fs.existsSync(storiesPath)) {
        const parsedStories = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
        if (Array.isArray(parsedStories)) storiesFromDisk = parsedStories;
      }
    } catch (_) {}
    const evalDossier = storiesFromDisk
      ? { ...dossier, stories: [...(Array.isArray(dossier.stories) ? dossier.stories : []), ...storiesFromDisk] }
      : dossier;
    const historyEvents = this.ledger.readEvents({ event: 'JOB_DISCOVERED' });
    const liveness = (args.check_live === true && job.url)
      ? await verifyPostingLiveness(job.url)
      : null;

    const { EvalCache, computeEvalCacheKey, computeEvalProfileDigest, computeDeadlineBucket, extractCompactJd, resolveEffectiveDeadline, TokenBudgetTracker, RUBRIC_VERSION } = require('../discovery/eval-cache');
    const isLiveCheck = Boolean(args.check_live === true || liveness);
    const cache = isLiveCheck ? null : new EvalCache(this.workspace);
    const profileDigest = computeEvalProfileDigest(evalDossier, historyEvents);
    const prefsDigest = crypto.createHash('sha256').update(JSON.stringify(args.preferences || dossier.preferences || {})).digest('hex').slice(0, 16);
    const tracker = new TokenBudgetTracker(args.max_budget_usd !== undefined ? { maxUsd: Number(args.max_budget_usd) } : {});
    const compact = extractCompactJd({ title: job.title, company: job.company, location: job.location, description: rawJd });
    const anyDeadline = resolveEffectiveDeadline(job);
    const jobIdentity = {
      title: job.title,
      company: job.company,
      location: job.location,
      url: job.url,
      salary: job.salary ?? null,
      salaryMin: job.salaryMin ?? null,
      salaryMax: job.salaryMax ?? null,
      salaryCurrency: job.salaryCurrency ?? null,
      compensation: job.compensation ?? null,
      remoteStatus: job.remoteStatus ?? null,
      country: job.country ?? null,
      workMode: job.workMode ?? null,
      deadlineAt: job.deadlineAt ?? null,
      closingDate: job.closingDate ?? null,
      applicationDeadline: job.applicationDeadline ?? null,
      deadline: job.deadline ?? null,
      deadlineBucket: computeDeadlineBucket(anyDeadline)
    };
    const { key: cacheKey, jdHash } = computeEvalCacheKey({ jdText: rawJd, jobIdentity, profileDigest, prefsDigest, rubricVersion: RUBRIC_VERSION, modelVersion: 'deterministic' });
    const skipCache = Boolean(args.no_cache === true || isLiveCheck);
    const cached = (skipCache || !cache) ? null : cache.get(cacheKey);
    tracker.record({ stage: 'evaluate', cacheHit: Boolean(cached && cached.value), inputTokens: 0, outputTokens: 0, usd: 0 });
    const report = (cached && cached.value)
      ? cached.value
      : (() => {
          const computed = evaluateRole({
            job,
            dossier: evalDossier,
            preferences: args.preferences || dossier.preferences,
            historyEvents,
            liveness
          });
          if (!isLiveCheck && cache) {
            cache.set(cacheKey, computed);
            try { cache.save(); } catch (_) {}
          }
          return computed;
        })();
    // Fence/neutralize JD lines echoed inside sections.B and sections.E on MCP egress
    const safeText = v => neutralizeUntrustedDelimiters(sanitizeUntrustedText(String(v || '')));
    const safeReport = {
      ...report,
      judge: {
        ...report.judge,
        blockers: report.judge.blockers.map(b => ({ ...b, quote: safeText(b.quote) })),
        gaps: report.judge.gaps.map(safeText),
        fits: report.judge.fits.map(safeText)
      },
      sections: {
        ...report.sections,
        H: { ...report.sections.H, rationale: safeText(report.sections.H.rationale) },
        B: (report.sections.B || []).map(row => ({
          ...row,
          requirement: neutralizeUntrustedDelimiters(sanitizeUntrustedText(String(row.requirement || '')))
        })),
        E: (report.sections.E || []).map(item => ({
          ...item,
          requirementLink: neutralizeUntrustedDelimiters(sanitizeUntrustedText(String(item.requirementLink || '')))
        }))
      }
    };
    const { openNeeds } = require('../honest-cv/answer-table');
    const notInProfile = openNeeds({ job: { ...job, description: rawJd }, dossier }).map(safeText);
    // The answer first; the long sections only for whoever asks for them.
    if (args.details !== true) return { judge: safeReport.judge, ...(notInProfile.length ? { notInProfile } : {}), note: 'details: true adds the sections A to H and the posting text.' };
    return {
      ...safeReport,
      notInProfile,
      fencedJd: rawJd ? wrapUntrustedData('job_description', rawJd) : null
    };
  }

  async toolContacts(args) {
    const action = args.action === 'recordInteraction' ? 'record_interaction' : args.action;
    if (!action) throw new Error('Parameter "action" is required');
    const tracker = new ContactTracker({ workspaceDir: this.workspace });
    switch (action) {
      case 'add': {
        if (!args.name) throw new Error('Parameter "name" is required for action "add"');
        const contact = tracker.addContact({
          id: args.id,
          name: args.name,
          company: args.company || '',
          role: args.role || '',
          persona: args.persona,
          email: args.email || '',
          profileUrl: args.profile_url || args.linkedin || args.profileUrl || '',
          jobId: args.job_id || args.jobId || null,
          notes: args.notes || '',
          lastContactedAt: args.last_contacted_at,
          nextFollowUpAt: args.next_follow_up_at
        });
        return { success: true, contact };
      }
      case 'list': {
        const filter = {};
        if (args.company) filter.company = args.company;
        if (args.persona) filter.persona = args.persona;
        if (args.job_id || args.jobId) filter.jobId = args.job_id || args.jobId;
        const contacts = tracker.listContacts(filter);
        return { count: contacts.length, contacts };
      }
      case 'get': {
        const key = args.id || args.name || args.query;
        if (!key) throw new Error('Parameter "id" (or "name") is required for action "get"');
        let contact = tracker.getContact(key);
        if (!contact) {
          const hits = tracker.searchContacts(key);
          contact = hits.find(c => String(c.name || '').toLowerCase() === String(key).toLowerCase()) || hits[0] || null;
        }
        if (!contact) throw new Error(`Contact not found: ${key}`);
        return { contact };
      }
      case 'search': {
        const contacts = tracker.searchContacts(args.query || args.name || '');
        return { count: contacts.length, contacts };
      }
      case 'record_interaction': {
        let id = args.id;
        if (!id && args.name) {
          const hits = tracker.searchContacts(args.name);
          if (hits[0]) id = hits[0].id;
        }
        if (!id) throw new Error('Parameter "id" is required for action "record_interaction"');
        const contact = tracker.recordInteraction(id, {
          channel: args.channel,
          summary: args.summary || args.notes || '',
          at: args.at || args.last_contacted_at,
          nextFollowUpAt: args.next_follow_up_at
        });
        return { success: true, contact };
      }
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  async toolMigrateLegacy(args) {
    if (!args.source_path) throw new Error('Parameter "source_path" is required');
    const mod = loadMigrateLegacy();
    if (!mod) {
      throw new Error('NOT_AVAILABLE: lib/operational/migrate-legacy.js is not present yet. Legacy migration is delivered by a separate workstream; the MCP tool crew_migrate_legacy is registered and will activate once that module lands.');
    }
    const fn = mod.migrateLegacy || mod.runMigration || mod.migrate || (typeof mod === 'function' ? mod : null);
    if (typeof fn !== 'function') {
      throw new Error('NOT_AVAILABLE: lib/operational/migrate-legacy.js does not export a migrate function (expected migrateLegacy, runMigration, or migrate).');
    }
    const fromDir = ensureContainedPath(this.workspace, args.source_path, { allowCrewDir: false, forWrite: false });
    return fn({
      fromDir,
      from: fromDir,
      sourceDir: fromDir,
      sourcePath: fromDir,
      source_path: fromDir,
      workspaceDir: this.workspace,
      workspace: this.workspace,
      dryRun: args.dry_run === true,
      dry_run: args.dry_run === true
    });
  }

  async toolAtsCheck(args = {}) {
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true }) || {};
    const tracked = args.job_id ? (this.readSnapshot().jobs || {})[args.job_id] || {} : {};
    let file = null;
    if (args.artifact_path) {
      file = ensureContainedPath(this.workspace, args.artifact_path, { allowCrewDir: true, forWrite: false });
      if (!fs.existsSync(file)) throw new Error(`Artifact file not found: ${file}`);
    } else {
      // The CV written last is the one meant.
      const root = path.join(this.workspace, 'applications');
      const made = fs.existsSync(root) ? fs.readdirSync(root).flatMap(d => { try { return fs.readdirSync(path.join(root, d)).filter(f => /^CV(?:-[a-z]{2})?\.(?:pdf|docx)$/.test(f)).map(f => path.join(root, d, f)); } catch (_) { return []; } }) : [];
      [file] = made.sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs);
    }
    const extra = args.emit_latex === true ? { latex: renderLatexCv(dossier, { language: args.language, template: args.template || 'auto' }) } : {};
    if (!file) return { canBeRead: false, problems: ['There is no CV file yet. Write one with crew_apply_pack, or give artifact_path.'], ...extra };
    const folder = path.dirname(file);
    let record = {};
    try { record = JSON.parse(fs.readFileSync(path.join(folder, '.pack.json'), 'utf8')); } catch (_) { /* a file from elsewhere */ }
    const code = (/^CV-([a-z]{2})\./.exec(path.basename(file)) || [])[1];
    const isOurs = Object.prototype.hasOwnProperty.call(record.files || {}, path.basename(file));
    const own = (isOurs && record.job) || {};
    const posting = path.join(folder, 'Posting.md');
    const description = args.jd_text || tracked.jdText || tracked.description || (isOurs && fs.existsSync(posting) ? fs.readFileSync(posting, 'utf8').split(/\nSaved on [\d-]+\n/).pop() : '');
    const { checkCvFile } = require('../honest-cv/ats-audit');
    return { ...await checkCvFile(file, { expected: isOurs ? (record.cv || {})[code ? `-${code}` : 'main'] : null, dossier, keywords: args.keywords, job: { title: args.title || tracked.title || own.title, company: args.company || tracked.company || own.company, location: args.location || tracked.location || own.location, description } }), ...extra };
  }

  async toolCareerAnalytics(args = {}) {
    const mode = String(args.mode || 'summary').trim().toLowerCase();
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true }) || {};
    const snapshot = this.readSnapshot();
    const events = this.ledger.readEvents();
    const opts = args.target_currency ? { targetCurrency: args.target_currency } : {};
    switch (mode) {
      case 'patterns': return analyzePatterns(events, snapshot);
      case 'calibrate': return calibrateScores(events, snapshot);
      case 'velocity': return analyzeFunnelVelocity(events, snapshot, opts);
      case 'salary-gap': return analyzeSalaryGap(dossier, snapshot, events, opts);
      case 'upskill': return analyzeUpskillGaps(dossier, snapshot, events);
      case 'summary':
      default: return generateCareerInsights(dossier, events, snapshot, opts);
    }
  }

  async toolOfferAdvisor(args = {}) {
    const action = String(args.action || '').trim().toLowerCase();
    switch (action) {
      case 'normalize':
        return normalizeTotalComp(args.offer || {}, args.target_currency || (args.preferences && args.preferences.targetCurrency) || 'USD');
      case 'compare':
        return compareOffers(args.offers || (args.offer ? [args.offer] : []), args.preferences || { targetCurrency: args.target_currency });
      case 'scripts':
        return generateNegotiationScripts({
          offer: args.offer || {},
          desiredFloor: args.desired_floor,
          competingOffer: args.competing_offer,
          targetCurrency: args.target_currency
        });
      case 'redflags':
        return scanContractRedFlags(args.contract_text || '');
      default:
        throw new Error(`Unknown crew_offer_advisor action: "${action}"`);
    }
  }

  async toolDraftEmail(args = {}) {
    const mode = String(args.mode || 'application').trim().toLowerCase();
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true }) || {};
    if (mode === 'pitch') {
      return draftProactivePitch({
        dossier,
        company: args.company || '',
        targetRole: args.target_role || '',
        evidencedNeed: args.evidenced_need || '',
        recipientName: args.recipient_name || '',
        overrideBody: args.override_body || null
      });
    }
    return draftApplicationEmail({
      dossier,
      job: args.job || { company: args.company, title: args.target_role },
      channel: args.channel || 'direct',
      recipientName: args.recipient_name || '',
      overrideBody: args.override_body || null
    });
  }

  async toolInterviewSuite(args = {}) {
    const action = String(args.action || '').trim().toLowerCase();
    const dossier = this.loadDossier(args.dossier_path, { required: Boolean(args.dossier_path), enforceContainment: true }) || {};
    let evalDossier = dossier;
    try {
      const storiesPath = path.join(this.workspace, '.crew', 'stories.json');
      if (fs.existsSync(storiesPath)) {
        const parsedStories = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
        if (Array.isArray(parsedStories)) {
          evalDossier = { ...dossier, stories: [...(Array.isArray(dossier.stories) ? dossier.stories : []), ...parsedStories] };
        }
      }
    } catch (_) {}
    switch (action) {
      case 'plan':
        return buildPrepPlan({
          job: args.job || { company: args.company, title: args.role },
          dossier: evalDossier,
          interviewDate: args.interview_date || args.start_iso || null,
          rounds: args.rounds || []
        });
      case 'debrief_record':
        return recordDebrief(this.workspace, args.debrief || {});
      case 'debrief_list': {
        const listScope = (args.job_id || args.company)
          ? { jobId: args.job_id || null, company: args.company || '' }
          : null;
        return loadDebriefs(this.workspace, listScope);
      }
      case 'redflags':
        return analyzeEmployerRedFlags({
          jdText: args.jd_text || '',
          interviewNotes: args.interview_notes || '',
          postingSignals: args.posting_signals || null
        });
      case 'ics': {
        const ics = exportInterviewIcs({
          company: args.company || (args.job && args.job.company) || '',
          role: args.role || (args.job && args.job.title) || '',
          startIso: args.start_iso || args.interview_date || '',
          durationMinutes: args.duration_minutes || 60,
          location: args.location || '',
          notes: args.notes || '',
          url: args.url || ''
        });
        let writtenPath = null;
        if (args.out_path) {
          writtenPath = ensureContainedPath(this.workspace, args.out_path, {
            allowCrewDir: false,
            forWrite: true,
            allowedExtensions: ['.ics']
          });
          fs.mkdirSync(path.dirname(writtenPath), { recursive: true });
          fs.writeFileSync(writtenPath, ics, { encoding: 'utf8', flag: 'wx' });
        }
        return { ics, outPath: writtenPath };
      }
      default:
        throw new Error(`Unknown crew_interview_suite action: "${action}"`);
    }
  }

  // ==========================================================================
  // JSON-RPC 2.0 Protocol Lifecycle
  // ==========================================================================

  static _result(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  static _error(id, code, message, data) {
    return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
  }

  sendResponse(id, result) {
    process.stdout.write(JSON.stringify(McpServer._result(id, result)) + '\n');
  }

  sendError(id, code, message, data) {
    process.stdout.write(JSON.stringify(McpServer._error(id, code, message, data)) + '\n');
  }

  /**
   * Runs one tool by name with plain arguments. Shared by MCP tools/call and
   * the `crew tool` CLI bridge so hosts without MCP get identical behaviour.
   */
  async callTool(name, args = {}) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Tool not found: ${name}`);
    if (this.workspaceError) throw new Error(this.workspaceError);
    return tool.handler(args || {});
  }

  /**
   * Transport-independent JSON-RPC dispatch. Returns the response message,
   * or null for notifications (which must never be answered).
   */
  async dispatch(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return McpServer._error(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = request;

    if (id === undefined || id === null) {
      if (method === 'notifications/initialized') {
        process.stderr.write(`[MCP] Client connection initialized successfully.\n`);
      }
      return null;
    }

    try {
      switch (method) {
        case 'initialize': {
          const requested = params && params.protocolVersion;
          return McpServer._result(id, {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
          });
        }

        case 'ping':
          return McpServer._result(id, {});

        case 'tools/list':
          if (this.profile === 'compact') {
            return McpServer._result(id, {
              tools: listCompactToolDefinitions()
            });
          }
          return McpServer._result(id, {
            tools: Array.from(this.tools.values()).map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema
            }))
          });

        case 'tools/call': {
          if (!params || !params.name) {
            return McpServer._error(id, -32602, 'Invalid params: "name" required');
          }
          let dispatchName = params.name;
          let dispatchArgs = params.arguments;
          if (!this.tools.has(dispatchName)) {
            let resolvedFacade = null;
            try {
              resolvedFacade = resolveCompactFacade(dispatchName, params.arguments);
            } catch (facadeErr) {
              return McpServer._error(id, facadeErr.code || -32602, facadeErr.message);
            }
            if (!resolvedFacade) {
              return McpServer._error(id, -32601, `Tool not found: ${params.name}`);
            }
            if (resolvedFacade.targetTool === '__turbo_status__') {
              const { detectTurboCapabilities } = require('../turbo/loader');
              return McpServer._result(id, {
                content: [{ type: 'text', text: JSON.stringify(detectTurboCapabilities(), null, 2) }],
                isError: false
              });
            }
            dispatchName = resolvedFacade.targetTool;
            dispatchArgs = resolvedFacade.args;
          }
          try {
            const rawResult = await this.callTool(dispatchName, dispatchArgs);
            return McpServer._result(id, {
              content: [{ type: 'text', text: typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult, null, 2) }],
              isError: false
            });
          } catch (toolErr) {
            // Guardrail or domain violation is returned as isError: true per MCP spec
            return McpServer._result(id, {
              content: [{ type: 'text', text: toolErr.message || String(toolErr) }],
              isError: true
            });
          }
        }

        default:
          return McpServer._error(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return McpServer._error(id, -32603, `Internal error: ${err.message}`);
    }
  }

  // ==========================================================================
  // v0.6.0 MCP Parity Handlers (F3–F7)
  // ==========================================================================

  async toolParseReply(args = {}) {
    if (!args.text || typeof args.text !== 'string') throw new Error('Parameter "text" is required');
    const { InboxSignalParser, ScamSentinel } = require('../crew/cadence');
    const signal = InboxSignalParser.parseSignal({ subject: args.subject || '', sender: args.sender || '', body: args.text });
    const scam = ScamSentinel.triage({ subject: args.subject || '', sender: args.sender || '', body: args.text });
    const snap = this.readSnapshot();
    const match = InboxSignalParser.correlateWithApplications(signal, snap.jobs || {});
    const matchedJob = match && match.matchedJob ? match.matchedJob : null;
    const stageMap = { INTERVIEW_INVITATION: 'interview', OFFER: 'offer', REJECTION: 'rejected', POSITIVE_ENGAGEMENT: 'screen', APPLICATION_ACKNOWLEDGED: 'acknowledged' };
    const proposedStage = stageMap[signal.category] || null;
    let applied = false;
    const scamBlocked = Boolean(scam && (scam.isScam || ['HIGH', 'CRITICAL'].includes(String(scam.riskLevel || '').toUpperCase())));
    const highConfidence = typeof signal.confidence === 'number' ? signal.confidence >= 0.7 : true;
    if (args.apply === true && matchedJob && matchedJob.id && proposedStage && !scamBlocked && highConfidence) {
      await this.appendLedgerEvent('RECRUITER_REPLIED', { jobId: matchedJob.id, classification: signal.category, stage: proposedStage, summary: signal.rawSnippet }, 'agent:liaison');
      applied = true;
    }
    return {
      category: signal.category,
      confidence: signal.confidence,
      isInterview: signal.isInterview,
      scamRisk: scam,
      matchedJob: matchedJob ? { id: matchedJob.id, title: matchedJob.title, company: matchedJob.company, correlationMethod: match.correlationMethod } : null,
      proposedStage,
      applied
    };
  }

  async toolCheckLiveness(args = {}) {
    const { verifyPostingLiveness } = require('../discovery/posting-signals');
    let url = args.url ? String(args.url) : '';
    if (!url && args.job_id) {
      const job = (this.readSnapshot().jobs || {})[args.job_id];
      if (!job) throw new Error(`Job not found in snapshot: ${args.job_id}`);
      url = job.canonicalUrl || job.url || '';
    }
    if (!url) throw new Error('Provide "url" or "job_id"');
    return await verifyPostingLiveness(url);
  }

  async toolMultiVacancy(args = {}) {
    if (!args.company) throw new Error('Parameter "company" is required');
    const { MultiVacancyStrategist } = require('../honest-cv/multi-vacancy');
    const dossier = this.loadDossier(args.dossier_path, { enforceContainment: true }) || { candidate: {}, claims: [] };
    const company = String(args.company).trim();
    const roles = Object.values(this.readSnapshot().jobs || {}).filter(j => j && String(j.company || '').toLowerCase().includes(company.toLowerCase()));
    return { company, matchingRoles: roles.length, ...MultiVacancyStrategist.evaluateCompanyVacancies(company, roles, { dossier }) };
  }

  async toolImportLinkedIn(args = {}) {
    const { parseLinkedInAlertEmail, parseConnectionsCsv } = require('../discovery/linkedin-importer');
    let text = typeof args.text === 'string' ? args.text : '';
    if (!text && args.file_path) {
      const file = ensureContainedPath(this.workspace, args.file_path, { allowCrewDir: true, forWrite: false });
      if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
      text = fs.readFileSync(file, 'utf8');
    }
    if (!text) throw new Error('Provide "text" or workspace-contained "file_path"');
    return args.mode === 'connections' ? parseConnectionsCsv(text) : parseLinkedInAlertEmail(text);
  }

  async toolAnswerBank(args = {}) {
    const bank = require('../honest-cv/answer-bank');
    const dossier = this.loadDossier(args.dossier_path, { enforceContainment: true });
    switch (args.action) {
      case 'list': return { entries: bank.listAnswers(this.workspace, dossier) };
      case 'add': return { saved: true, entry: bank.addVerifiedAnswer(this.workspace, { question: args.question, answer: args.answer, topic: args.topic, claimIds: args.claim_ids || [], dossier }) };
      case 'remove': return bank.removeAnswer(this.workspace, args.id || args.question);
      case 'match': return bank.matchAnswer(this.workspace, args.question, dossier);
      case 'unanswered': return { unansweredQuestions: bank.rollupUnansweredQuestions(this.workspace, args.questions || [], dossier) };
      default: throw new Error(`Unknown answer bank action: ${args.action}`);
    }
  }

  async toolPortalHealth(args = {}) {
    const ph = require('../discovery/portal-health');
    const action = args.action || 'summary';
    if (action === 'record') {
      return ph.recordBoardCheck(this.workspace, {
        provider: args.provider, slug: args.slug, status: args.status,
        httpStatus: args.http_status, latencyMs: args.latency_ms, jobCount: args.job_count, error: args.error
      });
    }
    if (action === 'should_probe') return ph.shouldProbeBoard(this.workspace, args.provider, args.slug);
    return ph.summarizePortalHealth(this.workspace);
  }

  async toolJdDiff(args = {}) {
    if (!args.job_id) throw new Error('Parameter "job_id" is required');
    const { recordJdSnapshot, getJdSnapshotHistory } = require('../discovery/jd-snapshot');
    const job = (this.readSnapshot().jobs || {})[args.job_id];
    if (!job) throw new Error(`Job not found in snapshot: ${args.job_id}`);
    if (args.action === 'history') return getJdSnapshotHistory(this.workspace, job) || { revisions: [] };
    return recordJdSnapshot(this.workspace, job, args.text !== undefined ? args.text : (job.jdText || job.description || ''));
  }

  async toolPrivacyScrub(args = {}) {
    const { getPrivacyStatus, scrubOutboundText } = require('../operational/privacy-guard');
    if (args.action !== 'scrub') return getPrivacyStatus(this.workspace);
    let text = typeof args.text === 'string' ? args.text : '';
    if (!text && args.file_path) {
      const file = ensureContainedPath(this.workspace, args.file_path, { allowCrewDir: true, forWrite: false });
      if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
      text = fs.readFileSync(file, 'utf8');
    }
    if (!text) throw new Error('Provide "text" or workspace-contained "file_path"');
    return scrubOutboundText(text, { workspaceDir: this.workspace });
  }

  async toolSkillProof(args = {}) {
    const dossier = this.loadDossier(args.dossier_path, { enforceContainment: true });
    return ClaimVerifier.verifySkillProof(dossier, args.skills || null, { allowAsk: args.allow_ask });
  }

  async toolStoryProvenance(args = {}) {
    if (!args.story || typeof args.story !== 'object') throw new Error('Parameter "story" object is required');
    const dossier = this.loadDossier(args.dossier_path, { enforceContainment: true });
    return StarRStoryBank.verifyStoryProvenance(dossier, args.story);
  }

  async toolWeeklyDigest(args = {}) {
    const { generateWeeklyDigest } = require('../operational/career-intelligence');
    const dossier = this.loadDossier(undefined, { enforceContainment: false });
    const windowDays = typeof args.window_days === 'number' && args.window_days > 0 ? args.window_days : 7;
    return generateWeeklyDigest(dossier, this.ledger.readEvents(), this.readSnapshot(), { windowDays });
  }

  async toolRejectionLatency() {
    const { analyzeRejectionLatency } = require('../operational/career-intelligence');
    return analyzeRejectionLatency(this.ledger.readEvents(), this.readSnapshot());
  }

  async toolDiscardAnalytics() {
    const { analyzeDiscards } = require('../operational/career-intelligence');
    return analyzeDiscards(this.ledger.readEvents(), this.readSnapshot());
  }

  async toolRoleClarity(args = {}) {
    const { evaluateRoleClarity } = require('../discovery/role-clarity');
    const snapJob = args.job_id ? ((this.readSnapshot().jobs || {})[args.job_id] || null) : null;
    const job = snapJob || {
      id: args.job_id || null,
      title: args.title || '',
      company: args.company || '',
      location: args.location || '',
      description: args.description || ''
    };
    return evaluateRoleClarity(job);
  }

  async toolJdSimilarity(args = {}) {
    const { clusterSimilarJds } = require('../discovery/jd-similarity');
    const threshold = typeof args.threshold === 'number' ? args.threshold : 0.55;
    return clusterSimilarJds(Object.values(this.readSnapshot().jobs || {}), { threshold });
  }

  async toolDiscoverCoverage() {
    const { computeDiscoveryCoverage } = require('../discovery/portal-discovery');
    return computeDiscoveryCoverage(this.workspace);
  }

  async handleRequest(request) {
    const response = await this.dispatch(request);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  }

  start() {
    process.stderr.write(`[MCP] Starting ${SERVER_NAME} v${SERVER_VERSION} (stdio transport)...\n`);
    if (this.workspaceError) process.stderr.write(`[MCP] ${this.workspaceError}\n`);
    this.rl = readline.createInterface({
      input: process.stdin,
      terminal: false
    });

    const pending = new Set();
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        this.sendError(null, -32700, `Parse error: ${err.message}`);
        return;
      }
      const p = this.handleRequest(parsed).finally(() => pending.delete(p));
      pending.add(p);
    });

    this.rl.on('close', async () => {
      process.stderr.write(`[MCP] Standard input closed. Shutting down.\n`);
      // Finish in-flight tool calls and flush stdout so piped responses are not truncated on exit (macOS/Node 18).
      await Promise.allSettled([...pending]);
      await new Promise((resolve) => {
        if (process.stdout.destroyed) return resolve();
        process.stdout.write('', resolve);
      });
      process.exit(0);
    });
  }

  /**
   * Stateless Streamable HTTP transport (JSON responses, no SSE stream) for
   * hosts that only reach remote MCP servers, e.g. ChatGPT connectors.
   * Binds to loopback; every request must carry the secret token, either as
   * the last path segment (/mcp/<token>) or as `Authorization: Bearer <token>`.
   */
  startHttp(options = {}) {
    const http = require('http');
    const crypto = require('crypto');
    const host = options.host || '127.0.0.1';
    const port = options.port === undefined ? 8787 : Number(options.port);
    const token = String(options.token || '');
    if (token.length < 16) throw new Error('HTTP transport requires a token of at least 16 characters');
    const tokenBuf = Buffer.from(token);
    const matches = (candidate) => {
      const buf = Buffer.from(String(candidate || ''));
      return buf.length === tokenBuf.length && crypto.timingSafeEqual(buf, tokenBuf);
    };
    const MAX_BODY = 5 * 1024 * 1024;
    const MAX_BATCH = 50;

    const server = http.createServer((req, res) => {
      let url;
      try {
        url = new URL(String(req.url || '/'), 'http://localhost');
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(McpServer._error(null, -32600, 'Malformed request URL')));
      }
      const segments = url.pathname.split('/').filter(Boolean);
      const auth = String(req.headers.authorization || '');
      const authorized = (segments[0] === 'mcp' && segments.length === 2 && matches(segments[1])) ||
        (segments[0] === 'mcp' && segments.length === 1 && auth.startsWith('Bearer ') && matches(auth.slice(7)));
      const sendJson = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };

      if (!authorized) return sendJson(404, { error: 'not found' });
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' });
        return res.end();
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return sendJson(415, McpServer._error(null, -32600, 'Content-Type must be application/json'));
      }

      const hostHeader = String(req.headers.host || '').toLowerCase();
      if (!hostHeader) {
        return sendJson(400, McpServer._error(null, -32600, 'Missing Host header'));
      }
      const hostOnly = hostHeader.startsWith('[') ? hostHeader.slice(1, hostHeader.indexOf(']')) : hostHeader.split(':')[0];
      if (!['127.0.0.1', 'localhost', '::1'].includes(hostOnly)) {
        return sendJson(403, McpServer._error(null, -32600, 'Forbidden Host header'));
      }

      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_BODY) {
          tooLarge = true;
          if (!res.headersSent) sendJson(413, McpServer._error(null, -32600, 'Request too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', async () => {
        if (res.writableEnded) return;
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (err) {
          return sendJson(400, McpServer._error(null, -32700, `Parse error: ${err.message}`));
        }
        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            return sendJson(400, McpServer._error(null, -32600, 'Invalid Request: empty batch'));
          }
          if (parsed.length > MAX_BATCH) {
            return sendJson(400, McpServer._error(null, -32600, `Invalid Request: batch exceeds limit (${MAX_BATCH})`));
          }
        }
        const batch = Array.isArray(parsed) ? parsed : [parsed];
        const responses = (await Promise.all(batch.map(m => this.dispatch(m)))).filter(Boolean);
        if (responses.length === 0) {
          res.writeHead(202);
          return res.end();
        }
        sendJson(200, Array.isArray(parsed) ? responses : responses[0]);
      });
    });

    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        this.httpServer = server;
        const addr = server.address();
        process.stderr.write(`[MCP] ${SERVER_NAME} v${SERVER_VERSION} (HTTP transport) on http://${host}:${addr.port}/mcp/<token>\n`);
        resolve(server);
      });
    });
  }

  stop() {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.httpServer) {
      this.httpServer.close();
      this.httpServer = null;
    }
  }
}

module.exports = {
  McpServer,
  loadSavedStories,
  SERVER_NAME,
  SERVER_VERSION,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS
};
