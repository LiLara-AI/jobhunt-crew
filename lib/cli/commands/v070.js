'use strict';

/**
 * JobHunt Crew — CLI Commands for v0.7.0 Features (F1, F4, F5, F6)
 *
 * @module lib/cli/commands/v070
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace } = require('../shared');
const { EventLedger } = require('../../ledger/ledger');

function loadSnapshot(ws) {
  const p = path.join(ws, '.crew', 'snapshot.json');
  if (!fs.existsSync(p)) return { jobs: {}, applications: {} };
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return { jobs: {}, applications: {} }; }
}

function loadDossier(ws) {
  const crewP = path.join(ws, '.crew', 'dossier.json');
  const rootP = path.join(ws, 'dossier.json');
  const p = fs.existsSync(crewP) ? crewP : (fs.existsSync(rootP) ? rootP : null);
  if (!p) return {};
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return {}; }
}

async function runSkillProof(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const ws = resolveWorkspace(flags);
  const dossier = loadDossier(ws);
  const { ClaimVerifier } = require('../../honest-cv/verify-claims');
  const skills = typeof flags.skills === 'string'
    ? flags.skills.split(',').map(s => s.trim()).filter(Boolean)
    : null;
  const res = ClaimVerifier.verifySkillProof(dossier, skills, { allowAsk: flags.allowAsk === true || flags['allow-ask'] === true });
  console.log(JSON.stringify(res, null, 2));
  return res.passed ? 0 : 1;
}

async function runStoryProvenance(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const ws = resolveWorkspace(flags);
  const dossier = loadDossier(ws);
  const { StarRStoryBank } = require('../../crew/interview-story-bank');
  let story;
  if (flags.story) {
    const raw = String(flags.story);
    story = JSON.parse(fs.existsSync(raw) ? fs.readFileSync(raw, 'utf8') : raw);
  } else {
    const storiesPath = path.join(ws, '.crew', 'stories.json');
    const stories = fs.existsSync(storiesPath) ? JSON.parse(fs.readFileSync(storiesPath, 'utf8')) : [];
    const results = (Array.isArray(stories) ? stories : []).map(s => ({ id: s.id, ...StarRStoryBank.verifyStoryProvenance(dossier, s) }));
    console.log(JSON.stringify({ count: results.length, allPassed: results.every(r => r.passed), results }, null, 2));
    return results.every(r => r.passed) ? 0 : 1;
  }
  const res = StarRStoryBank.verifyStoryProvenance(dossier, story);
  console.log(JSON.stringify(res, null, 2));
  return res.passed ? 0 : 1;
}

async function runIntel(subcommand = 'digest', rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const ws = resolveWorkspace(flags);
  const snap = loadSnapshot(ws);
  const ledger = new EventLedger({ workspaceDir: ws });
  const events = ledger.readEvents();
  const dossier = loadDossier(ws);
  const ci = require('../../operational/career-intelligence');
  if (subcommand === 'latency') {
    console.log(JSON.stringify(ci.analyzeRejectionLatency(events, snap), null, 2));
    return 0;
  }
  if (subcommand === 'discards') {
    console.log(JSON.stringify(ci.analyzeDiscards(events, snap), null, 2));
    return 0;
  }
  const digest = ci.generateWeeklyDigest(dossier, events, snap, { windowDays: flags.days ? Number(flags.days) : 7 });
  if (flags.json) console.log(JSON.stringify(digest, null, 2));
  else console.log(digest.markdown);
  return 0;
}

async function runRoleClarity(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const ws = resolveWorkspace(flags);
  const snap = loadSnapshot(ws);
  const { evaluateRoleClarity } = require('../../discovery/role-clarity');
  const jobId = flags.jobId || flags['job-id'] || flags.id;
  const job = jobId && snap.jobs ? snap.jobs[jobId] : {
    id: jobId || null,
    title: flags.title || '',
    company: flags.company || '',
    location: flags.location || '',
    description: flags.jd ? (fs.existsSync(String(flags.jd)) ? fs.readFileSync(String(flags.jd), 'utf8') : String(flags.jd)) : ''
  };
  if (!job) {
    console.error(`[ERROR] Job not found: ${jobId}`);
    return 1;
  }
  console.log(JSON.stringify(evaluateRoleClarity(job), null, 2));
  return 0;
}

async function runJdSimilarity(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const ws = resolveWorkspace(flags);
  const snap = loadSnapshot(ws);
  const { clusterSimilarJds } = require('../../discovery/jd-similarity');
  const threshold = flags.threshold !== undefined ? Number(flags.threshold) : 0.55;
  console.log(JSON.stringify(clusterSimilarJds(Object.values(snap.jobs || {}), { threshold }), null, 2));
  return 0;
}

async function runDiscoverCoverage(rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const ws = resolveWorkspace(flags);
  const { computeDiscoveryCoverage } = require('../../discovery/portal-discovery');
  console.log(JSON.stringify(computeDiscoveryCoverage(ws), null, 2));
  return 0;
}

module.exports = {
  runSkillProof,
  runStoryProvenance,
  runIntel,
  runRoleClarity,
  runJdSimilarity,
  runDiscoverCoverage
};
