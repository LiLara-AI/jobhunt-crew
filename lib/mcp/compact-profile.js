'use strict';

/**
 * JobHunt Crew — Compact MCP Facade Profile (12 Domain Facades)
 *
 * Opt-in `--profile compact` / `CREW_MCP_PROFILE=compact` advertises 12 domain
 * facades in `tools/list` to reduce upfront schema tokens while dispatching
 * straight to the exact same underlying tool handlers and guardrails.
 * All legacy flat tool names remain callable directly in `tools/call`.
 *
 * @module lib/mcp/compact-profile
 */

const COMPACT_FACADES = Object.freeze([
  Object.freeze({
    name: 'crew_workspace',
    description: 'Workspace health, backup, restore, migration, privacy scrub, and operating mode.',
    actions: Object.freeze({
      doctor: 'crew_doctor',
      backup: 'crew_backup',
      restore: 'crew_restore',
      migrate: 'crew_migrate_legacy',
      export: 'crew_export',
      operating_mode: 'crew_operating_mode',
      privacy_scrub: 'crew_privacy_scrub',
      editorial_rules: 'crew_editorial_rules'
    })
  }),
  Object.freeze({
    name: 'crew_ledger',
    description: 'Append typed ledger events or read the materialized snapshot.',
    actions: Object.freeze({
      record_event: 'crew_record_event',
      snapshot: 'crew_get_snapshot'
    })
  }),
  Object.freeze({
    name: 'crew_jobs',
    description: 'Read, triage, close, evaluate, or analyze similarity/clarity for jobs.',
    actions: Object.freeze({
      get: 'crew_get_job',
      triage: 'crew_triage_job',
      close: 'crew_close_job',
      evaluate: 'crew_evaluate_role',
      role_clarity: 'crew_role_clarity',
      jd_similarity: 'crew_jd_similarity',
      jd_diff: 'crew_jd_diff',
      multi_vacancy: 'crew_multi_vacancy',
      check_liveness: 'crew_check_liveness'
    })
  }),
  Object.freeze({
    name: 'crew_discover',
    description: 'Plan and run a job search (sweep with args.action), inspect portals, list boards, check health/coverage, or import alerts.',
    actions: Object.freeze({
      sweep: 'crew_discover_sweep',
      portal: 'crew_discover_portal',
      smoke: 'crew_discover_smoke',
      coverage: 'crew_discover_coverage',
      boards: 'crew_list_boards',
      health: 'crew_portal_health',
      import_linkedin: 'crew_import_linkedin'
    })
  }),
  Object.freeze({
    name: 'crew_claims',
    description: 'Read resumes, confirm claims, verify skill proof and story provenance, or convert JSON Resume.',
    actions: Object.freeze({
      read_resume: 'crew_read_resume',
      confirm: 'crew_confirm_claims',
      skill_proof: 'crew_skill_proof',
      story_provenance: 'crew_story_provenance',
      json_resume: 'crew_json_resume',
      answer_bank: 'crew_answer_bank'
    })
  }),
  Object.freeze({
    name: 'crew_draft',
    description: 'Verify tailored drafts, run human-voice audit, run ATS check, or list CV templates.',
    actions: Object.freeze({
      verify: 'crew_verify_draft',
      humanize: 'crew_humanize_cv',
      ats_check: 'crew_ats_check',
      templates: 'crew_list_cv_templates'
    })
  }),
  Object.freeze({
    name: 'crew_review',
    description: 'Run candidate-isolated blind review or record its verdict.',
    actions: Object.freeze({
      evaluate: 'crew_blind_review',
      record: 'crew_review_record'
    })
  }),
  Object.freeze({
    name: 'crew_pack',
    description: 'Writes the finished CV and letter as files and says what would make them stronger. A human submits.',
    actions: Object.freeze({
      build: 'crew_apply_pack'
    })
  }),
  Object.freeze({
    name: 'crew_intel',
    description: 'Zero-token analytics: alerts, digest, latency, discards, retrospective, and career metrics.',
    actions: Object.freeze({
      alerts: 'crew_alerts',
      analytics: 'crew_career_analytics',
      weekly_digest: 'crew_weekly_digest',
      rejection_latency: 'crew_rejection_latency',
      discards: 'crew_discard_analytics',
      retro: 'crew_retro'
    })
  }),
  Object.freeze({
    name: 'crew_prep',
    description: 'Interview stories, prep suite, and global/KSA offer analysis.',
    actions: Object.freeze({
      story: 'crew_interview_story',
      suite: 'crew_interview_suite',
      ksa_offer: 'crew_ksa_offer',
      offer_advisor: 'crew_offer_advisor'
    })
  }),
  Object.freeze({
    name: 'crew_comms',
    description: 'Draft-only outreach, emails, contacts, recruiter reply parsing, and follow-up cadence.',
    actions: Object.freeze({
      outreach: 'crew_outreach',
      draft_email: 'crew_draft_email',
      contacts: 'crew_contacts',
      parse_reply: 'crew_parse_reply',
      cadence: 'crew_cadence'
    })
  }),
  Object.freeze({
    name: 'crew_turbo',
    description: 'Inspect optional Turbo runtime capabilities and external index/connector status.',
    actions: Object.freeze({
      status: '__turbo_status__'
    })
  })
]);

const FACADE_MAP = new Map(COMPACT_FACADES.map(f => [f.name, f]));

function listCompactToolDefinitions() {
  return COMPACT_FACADES.map(f => ({
    name: f.name,
    description: f.description,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: Object.keys(f.actions),
          description: 'Action to execute'
        },
        args: {
          type: 'object',
          description: 'Arguments forwarded verbatim to the action handler'
        }
      },
      required: ['action']
    }
  }));
}

function resolveCompactFacade(facadeName, params = {}) {
  const facade = FACADE_MAP.get(facadeName);
  if (!facade) return null;
  if (!params || typeof params !== 'object' || typeof params.action !== 'string' || !params.action.trim()) {
    const err = new Error(`Invalid params: "action" is required for ${facadeName}. Allowed: ${Object.keys(facade.actions).join(', ')}`);
    err.code = -32602;
    throw err;
  }
  const action = params.action.trim();
  const targetTool = Object.prototype.hasOwnProperty.call(facade.actions, action) ? facade.actions[action] : null;
  if (!targetTool) {
    const err = new Error(`Invalid params: unknown action "${action}" for ${facadeName}. Allowed: ${Object.keys(facade.actions).join(', ')}`);
    err.code = -32602;
    throw err;
  }
  if (params.args !== undefined && (params.args === null || typeof params.args !== 'object' || Array.isArray(params.args))) {
    const err = new Error(`Invalid params: "args" must be a JSON object for ${facadeName}.${action}`);
    err.code = -32602;
    throw err;
  }
  return {
    facadeName,
    action,
    targetTool,
    args: params.args || {}
  };
}

function getMappedLegacyTools() {
  const set = new Set();
  for (const f of COMPACT_FACADES) {
    for (const target of Object.values(f.actions)) {
      if (!target.startsWith('__')) set.add(target);
    }
  }
  return set;
}

module.exports = {
  COMPACT_FACADES,
  listCompactToolDefinitions,
  resolveCompactFacade,
  getMappedLegacyTools
};
