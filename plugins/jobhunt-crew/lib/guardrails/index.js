'use strict';

/**
 * JobHunt Crew — Guardrails Module Entry Point
 * @module lib/guardrails
 */

const engine = require('./engine');
const dedup = require('./dedup');
const untrustedContent = require('./untrusted-content');
const readiness = require('./readiness');

module.exports = {
  // Engine
  GuardrailEngine: engine.GuardrailEngine,
  OPERATING_MODES: engine.OPERATING_MODES,
  DEFAULT_OPERATING_MODE: engine.DEFAULT_OPERATING_MODE,
  DEFAULT_AUTOMATION_POLICY: engine.DEFAULT_AUTOMATION_POLICY,
  FILTER_ACTIONS: engine.FILTER_ACTIONS,
  INVALID_AGE_CLOSURE_REASONS: engine.INVALID_AGE_CLOSURE_REASONS,
  VALID_OUTCOME_STAGES: engine.VALID_OUTCOME_STAGES,
  canonicalizeEventName: engine.canonicalizeEventName,
  isAgeClosureReason: engine.isAgeClosureReason,
  resolveOperatingMode: engine.resolveOperatingMode,
  normalizeAutomationPolicy: engine.normalizeAutomationPolicy,
  evaluateAutomationPolicy: engine.evaluateAutomationPolicy,
  validateSubmission: engine.validateSubmission,
  validateClosure: engine.validateClosure,
  validateApplicationReadiness: engine.validateApplicationReadiness,
  validateReadiness: engine.validateReadiness,
  VALID_CLOSURE_EVIDENCE_TYPES: engine.VALID_CLOSURE_EVIDENCE_TYPES,

  // Shared Readiness & Draft-Hash Gate
  PRIVILEGED_EVENTS: readiness.PRIVILEGED_EVENTS,
  computeDraftHash: readiness.computeDraftHash,
  computeCvTextHash: readiness.computeCvTextHash,
  getEffectiveDraftHash: readiness.getEffectiveDraftHash,
  matchesRegisteredDraft: readiness.matchesRegisteredDraft,
  hashMatchesDraft: readiness.hashMatchesDraft,
  evaluateApplicationReadiness: readiness.evaluateApplicationReadiness,
  assertApplicationReadyForPack: readiness.assertApplicationReadyForPack,
  assertApplicationReadyForSubmit: readiness.assertApplicationReadyForSubmit,

  // Dedup & Normalizer
  normalizeJobUrl: dedup.normalizeJobUrl,
  canonicalizeUrl: dedup.canonicalizeUrl,
  normalizeUrl: dedup.normalizeUrl,
  generateRequisitionKey: dedup.generateRequisitionKey,
  generateFingerprint: dedup.generateFingerprint,
  checkDuplicateRequisition: dedup.checkDuplicateRequisition,
  DuplicateApplicationGuard: dedup.DuplicateApplicationGuard,
  JobFingerprinter: dedup.JobFingerprinter,

  // Untrusted External Content Guard
  detectPromptInjection: untrustedContent.detectPromptInjection,
  sanitizeUntrustedText: untrustedContent.sanitizeUntrustedText,
  wrapUntrustedData: untrustedContent.wrapUntrustedData,
  neutralizeUntrustedDelimiters: untrustedContent.neutralizeUntrustedDelimiters
};
