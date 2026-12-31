'use strict';

/**
 * JobHunt Crew — Canonical ATS & Public Feed Provider Manifest
 *
 * Single source of truth for all 26 unique providers driving:
 *  - lib/discovery/ats/index.js (adapter registry)
 *  - lib/discovery/employer-seeds.js (ALLOWED_ATS & host verification)
 *  - lib/discovery/portal-discovery.js (detector hints)
 *
 * @module lib/discovery/ats/manifest
 */

const PROVIDER_MANIFEST = Object.freeze([
  { id: 'greenhouse', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:greenhouse\.io)$/i },
  { id: 'lever', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:lever\.co)$/i },
  { id: 'ashby', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:ashbyhq\.com)$/i },
  { id: 'workday', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:myworkdayjobs\.com|myworkdaysite\.com)$/i },
  { id: 'smartrecruiters', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:smartrecruiters\.com)$/i },
  { id: 'oracle', aliases: ['oraclecloud'], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:oraclecloud\.com)$/i },
  { id: 'workable', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:workable\.com)$/i },
  { id: 'recruitee', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:recruitee\.com)$/i },
  { id: 'teamtailor', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:teamtailor\.com)$/i },
  { id: 'breezy', aliases: ['breezyhr'], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:breezy\.hr)$/i },
  { id: 'bamboohr', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:bamboohr\.com)$/i },
  { id: 'pinpoint', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:pinpointhq\.com)$/i },
  { id: 'personio', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:personio\.de|personio\.com)$/i },
  { id: 'rippling', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:rippling\.com)$/i },
  { id: 'dover', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:dover\.com)$/i },
  { id: 'jazzhr', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:applytojob\.com|jazzhr\.com)$/i },
  { id: 'successfactors', aliases: ['sapsf'], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:successfactors\.com|successfactors\.eu|sapsf\.com|sapsf\.eu)$/i },
  { id: 'icims', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:icims\.com)$/i },
  { id: 'taleo', aliases: [], category: 'ats', seedable: true, hostPattern: /(?:^|\.)(?:taleo\.net)$/i },
  { id: 'themuse', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:themuse\.com)$/i },
  { id: 'arbeitnow', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:arbeitnow\.com)$/i },
  { id: 'remotive', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:remotive\.com)$/i },
  { id: 'remoteok', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:remoteok\.com)$/i },
  { id: 'jobicy', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:jobicy\.com)$/i },
  { id: 'himalayas', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:himalayas\.app)$/i },
  { id: 'weworkremotely', aliases: [], category: 'feed', seedable: true, hostPattern: /(?:^|\.)(?:weworkremotely\.com)$/i }
]);

const ALLOWED_SEED_ATS = new Set();
const ATS_HOST_PATTERNS_FROM_MANIFEST = {};

for (const entry of PROVIDER_MANIFEST) {
  if (entry.seedable) {
    ALLOWED_SEED_ATS.add(entry.id);
    ATS_HOST_PATTERNS_FROM_MANIFEST[entry.id] = entry.hostPattern;
    for (const alias of (entry.aliases || [])) {
      ALLOWED_SEED_ATS.add(alias);
      ATS_HOST_PATTERNS_FROM_MANIFEST[alias] = entry.hostPattern;
    }
  }
}

function getProviderMeta(providerId) {
  const norm = String(providerId || '').toLowerCase().replace(/[^a-z]/g, '');
  return PROVIDER_MANIFEST.find(e => e.id === norm || (e.aliases || []).includes(norm)) || null;
}

module.exports = {
  PROVIDER_MANIFEST,
  ALLOWED_SEED_ATS,
  ATS_HOST_PATTERNS_FROM_MANIFEST,
  getProviderMeta
};
