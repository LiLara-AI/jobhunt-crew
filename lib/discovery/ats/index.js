'use strict';

/**
 * JobHunt Crew — Modular ATS Registry & Ingestion Engine
 *
 * Unifies direct ATS scraping across Greenhouse, Lever, Ashby,
 * Workday, SmartRecruiters, and Oracle Cloud HCM into a standardized contract.
 *
 * @module lib/discovery/ats
 */

const { BaseAtsAdapter } = require('./base-adapter');
const { GreenhouseAdapter } = require('./greenhouse');
const { LeverAdapter } = require('./lever');
const { AshbyAdapter } = require('./ashby');
const { WorkdayAdapter } = require('./workday');
const { SmartRecruitersAdapter } = require('./smartrecruiters');
const { OracleCloudAdapter } = require('./oracle-cloud');
const { WorkableAdapter } = require('./workable');
const { RecruiteeAdapter } = require('./recruitee');
const { TeamtailorAdapter } = require('./teamtailor');
const { BreezyAdapter } = require('./breezy');
const { BambooHrAdapter } = require('./bamboohr');
const { PinpointAdapter } = require('./pinpoint');
const { PersonioAdapter } = require('./personio');
const { RipplingAdapter } = require('./rippling');
const { DoverAdapter } = require('./dover');
const { JazzHrAdapter } = require('./jazzhr');
const { TheMuseAdapter } = require('./themuse');
const { SuccessFactorsAdapter } = require('./successfactors');
const { IcimsAdapter } = require('./icims');
const { TaleoAdapter } = require('./taleo');
const { PROVIDER_MANIFEST, getProviderMeta } = require('./manifest');
const {
  ArbeitnowAdapter,
  RemotiveAdapter,
  RemoteOkAdapter,
  JobicyAdapter,
  HimalayasAdapter,
  WeWorkRemotelyAdapter
} = require('./public-feeds');

const ADAPTER_CLASS_BY_ID = Object.freeze({
  greenhouse: GreenhouseAdapter,
  lever: LeverAdapter,
  ashby: AshbyAdapter,
  workday: WorkdayAdapter,
  smartrecruiters: SmartRecruitersAdapter,
  oracle: OracleCloudAdapter,
  workable: WorkableAdapter,
  recruitee: RecruiteeAdapter,
  teamtailor: TeamtailorAdapter,
  breezy: BreezyAdapter,
  bamboohr: BambooHrAdapter,
  pinpoint: PinpointAdapter,
  personio: PersonioAdapter,
  rippling: RipplingAdapter,
  dover: DoverAdapter,
  jazzhr: JazzHrAdapter,
  successfactors: SuccessFactorsAdapter,
  icims: IcimsAdapter,
  taleo: TaleoAdapter,
  themuse: TheMuseAdapter,
  arbeitnow: ArbeitnowAdapter,
  remotive: RemotiveAdapter,
  remoteok: RemoteOkAdapter,
  jobicy: JobicyAdapter,
  himalayas: HimalayasAdapter,
  weworkremotely: WeWorkRemotelyAdapter
});

// Single source of truth: derive ATS_REGISTRY keys & aliases strictly from PROVIDER_MANIFEST.
const ATS_REGISTRY = {};
for (const entry of PROVIDER_MANIFEST) {
  const cls = ADAPTER_CLASS_BY_ID[entry.id];
  if (!cls) continue;
  ATS_REGISTRY[entry.id] = cls;
  for (const alias of (entry.aliases || [])) {
    ATS_REGISTRY[alias] = cls;
  }
}

const SAFE_TARGET_OPTION_KEYS = Object.freeze([
  'slug', 'query', 'tag', 'country', 'limit', 'page', 'board',
  'company', 'tenant', 'organization', 'site', 'dc', 'region', 'host', 'timeoutMs'
]);

function pickSafeTargetOptions(target) {
  if (!target || typeof target !== 'object') return {};
  const safe = {};
  for (const key of SAFE_TARGET_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(target, key) && target[key] !== undefined) {
      safe[key] = target[key];
    }
  }
  return safe;
}

/**
 * Fetches all active vacancies from an ATS board.
 *
 * @param {string} provider - 'greenhouse' | 'lever' | 'ashby' | 'workday' | 'smartrecruiters' | 'oracle'
 * @param {string|object} target - Slug/tenant string or config object { tenant, site, board, organization, company }
 * @param {object} [options] - Options { baseUrl, maxPages, limit, host }
 * @returns {Promise<Array<object>>} Normalized job objects
 */
async function fetchAtsBoard(provider, target, options = {}) {
  const normProvider = String(provider || '').toLowerCase().replace(/[^a-z]/g, '');
  const AdapterClass = ATS_REGISTRY[normProvider];

  if (!AdapterClass) {
    throw new Error(`Unsupported ATS provider: "${provider}". Supported: ${Object.keys(ATS_REGISTRY).join(', ')}`);
  }

  const adapter = new AdapterClass(options);
  const safeTarget = pickSafeTargetOptions(target);
  const mergedOptions = { ...options, ...safeTarget };

  if (normProvider === 'workday') {
    const tenant = typeof target === 'string' ? target : (safeTarget.tenant || safeTarget.slug || safeTarget.company);
    const site = safeTarget.site || options.site || 'External_Career_Site';
    return failIfUnreachable(adapter, normProvider, tenant,
      await adapter.fetchBoard(tenant, site, mergedOptions));
  }

  const slug = typeof target === 'string' ? target : (safeTarget.slug || safeTarget.board || safeTarget.organization || safeTarget.company || safeTarget.tenant);
  return failIfUnreachable(adapter, normProvider, slug,
    await adapter.fetchBoard(slug, mergedOptions));
}

// A board that answers 404/403/timeout must not look like an empty board:
// "0 jobs" hides a wrong slug or a blocked source from the user.
function failIfUnreachable(adapter, provider, slug, jobs) {
  if (Array.isArray(jobs) && jobs.length === 0 && adapter.lastFailure) {
    const f = adapter.lastFailure;
    const hint = f.statusCode === 429 || f.statusCode === 503
      ? 'The source is rate-limiting; try again in a few minutes.'
      : 'Check the board slug or careers URL.';
    const err = new Error(`${provider} board "${slug}" could not be read (${f.statusCode ? 'HTTP ' + f.statusCode : f.error}). ${hint}`);
    err.statusCode = f.statusCode || 500;
    throw err;
  }
  return jobs;
}

/**
 * Legacy/Simple parser helpers for test assertions and offline fixture parsing.
 */
class AtsParser {
  static parseGreenhouse(data, board = 'techcorp', options = {}) {
    return GreenhouseAdapter.parseJobs(data, board, options);
  }

  static parseLever(postings, site = 'apexcloud', options = {}) {
    return LeverAdapter.parseJobs(postings, site, options);
  }

  static parseAshby(data, org = 'novasystems', options = {}) {
    return AshbyAdapter.parseJobs(data, org, options);
  }

  static parseWorkday(data, tenant = 'tenant', options = {}) {
    return WorkdayAdapter.parseJobs(data, tenant, options);
  }

  static parseSmartRecruiters(data, company = 'techcorp', options = {}) {
    return SmartRecruitersAdapter.parseJobs(data, company, options);
  }

  static parseOracleCloud(data, tenant = 'neom', options = {}) {
    return OracleCloudAdapter.parseJobs(data, tenant, options);
  }

  static parseOracle(data, tenant = 'neom', options = {}) {
    return OracleCloudAdapter.parseJobs(data, tenant, options);
  }

  static parseWorkable(data, account = 'company', options = {}) {
    return WorkableAdapter.parseJobs(data, account, options);
  }

  static parseRecruitee(data, slug = 'company', options = {}) {
    return RecruiteeAdapter.parseJobs(data, slug, options);
  }

  static parseTeamtailor(data, slug = 'company', options = {}) {
    return TeamtailorAdapter.parseJobs(data, slug, options);
  }

  static parseBreezy(data, slug = 'company', options = {}) {
    return BreezyAdapter.parseJobs(data, slug, options);
  }

  static parseBambooHr(data, slug = 'company', options = {}) {
    return BambooHrAdapter.parseJobs(data, slug, options);
  }

  static parseArbeitnow(data, slug = 'arbeitnow', options = {}) {
    return ArbeitnowAdapter.parseJobs(data, slug, options);
  }

  static parseRemotive(data, slug = 'remotive', options = {}) {
    return RemotiveAdapter.parseJobs(data, slug, options);
  }

  static parseRemoteOk(data, slug = 'remoteok', options = {}) {
    return RemoteOkAdapter.parseJobs(data, slug, options);
  }

  static parseJobicy(data, slug = 'jobicy', options = {}) {
    return JobicyAdapter.parseJobs(data, slug, options);
  }

  static parseHimalayas(data, slug = 'himalayas', options = {}) {
    return HimalayasAdapter.parseJobs(data, slug, options);
  }

  static parsePinpoint(data, slug = 'company', options = {}) {
    return PinpointAdapter.parseJobs(data, slug, options);
  }

  static parsePersonio(data, slug = 'company', options = {}) {
    return PersonioAdapter.parseJobs(data, slug, options);
  }

  static parseRippling(data, slug = 'company', options = {}) {
    return RipplingAdapter.parseJobs(data, slug, options);
  }

  static parseDover(data, slug = 'company', options = {}) {
    return DoverAdapter.parseJobs(data, slug, options);
  }

  static parseJazzHr(data, slug = 'company', options = {}) {
    return JazzHrAdapter.parseJobs(data, slug, options);
  }

  static parseTheMuse(data, slug = 'themuse', options = {}) {
    return TheMuseAdapter.parseJobs(data, options);
  }

  static parseSuccessFactors(data, company = 'enterprise', options = {}) {
    return SuccessFactorsAdapter.parseJobs(data, company, options);
  }

  static parseIcims(data, tenant = 'enterprise', options = {}) {
    return IcimsAdapter.parseJobs(data, tenant, options);
  }

  static parseTaleo(data, tenant = 'enterprise', options = {}) {
    return TaleoAdapter.parseJobs(data, tenant, options);
  }

  static parseWeWorkRemotely(data, slug = 'weworkremotely', options = {}) {
    return WeWorkRemotelyAdapter.parseJobs(data, slug, options);
  }
}

module.exports = {
  PROVIDER_MANIFEST,
  getProviderMeta,
  ATS_REGISTRY,
  BaseAtsAdapter,
  GreenhouseAdapter,
  LeverAdapter,
  AshbyAdapter,
  WorkdayAdapter,
  SmartRecruitersAdapter,
  OracleCloudAdapter,
  WorkableAdapter,
  RecruiteeAdapter,
  TeamtailorAdapter,
  BreezyAdapter,
  BambooHrAdapter,
  PinpointAdapter,
  PersonioAdapter,
  RipplingAdapter,
  DoverAdapter,
  JazzHrAdapter,
  SuccessFactorsAdapter,
  IcimsAdapter,
  TaleoAdapter,
  TheMuseAdapter,
  ArbeitnowAdapter,
  RemotiveAdapter,
  RemoteOkAdapter,
  JobicyAdapter,
  HimalayasAdapter,
  WeWorkRemotelyAdapter,
  fetchAtsBoard,
  fetchAtsJobs: fetchAtsBoard,
  AtsParser
};
