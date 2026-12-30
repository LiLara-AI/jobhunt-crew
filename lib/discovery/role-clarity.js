'use strict';

/**
 * JobHunt Crew — Advisory Role-Clarity Decoder (v0.7.0 F5)
 *
 * Zero-token, clean-room heuristic that flags JD clarity signals for candidate review:
 * missing compensation, ambiguous/sprawling scope ("franken-role"), buzzword ratio,
 * missing work-mode/location details, and explicit work-auth constraints.
 * STRICTLY ADVISORY: never mutates JobScorer numeric scores or excludes open roles.
 *
 * @module lib/discovery/role-clarity
 */

const { stripTagsLinear } = require('./ats/public-feeds');

const BUZZWORD_RE = /\b(?:rockstar|ninja|guru|wizard|fast-paced|wear\s+many\s+hats|self-starter|synergy|disruptive|unlimited\s+potential|work\s+hard\s+play\s+hard|family\s+culture|hit\s+the\s+ground\s+running)\b/gi;
const FRANKEN_DOMAINS = Object.freeze([
  { id: 'frontend', re: /\b(?:react|vue|angular|css|figma|webpack|tailwind|ui\/ux)\b/i },
  { id: 'backend', re: /\b(?:microservices|graphql|grpc|postgresql|redis|kafka|rest\s+api)\b/i },
  { id: 'infra', re: /\b(?:kubernetes|terraform|helm|ci\/cd|ansible|vpc|prometheus|grafana)\b/i },
  { id: 'ml_data', re: /\b(?:pytorch|tensorflow|llm|dbt|snowflake|airflow|spark|mlops)\b/i },
  { id: 'security', re: /\b(?:penetration\s+testing|siem|soc\s*2|iso\s*27001|iam|zero\s+trust|owasp)\b/i },
  { id: 'mobile', re: /\b(?:swift|kotlin|react\s+native|flutter|ios\s+sdk|android\s+sdk)\b/i },
  { id: 'sales_gtm', re: /\b(?:quota|cold\s+calling|crm|pipeline\s+generation|account\s+executive|enterprise\s+sales)\b/i }
]);

function evaluateRoleClarity(job = {}) {
  const title = String(job.title || '').trim();
  const rawDesc = String(job.description || job.jdText || '');
  const text = stripTagsLinear(rawDesc).trim();
  const lower = text.toLowerCase();
  const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;

  const flags = [];
  let score = 100;

  // 1. JD completeness
  if (wordCount === 0) {
    score -= 40;
    flags.push({ code: 'MISSING_JD', severity: 'HIGH', message: 'Full job description is missing; scope cannot be verified.' });
  } else if (wordCount < 80) {
    score -= 18;
    flags.push({ code: 'THIN_JD', severity: 'MEDIUM', message: `Very brief job description (${wordCount} words); confirm responsibilities during screening.` });
  }

  // 2. Compensation transparency
  const hasCompObject = Boolean(job.compensation && (job.compensation.min || job.compensation.max || job.compensation.salary));
  const hasCompText = /(?:\$|€|£|\bUSD\b|\bSAR\b|\bAED\b|\bEUR\b|\bGBP\b)\s*\d|\b\d{2,3}\s*k\b|\bcompensation\b|\bsalary\s+range\b|الراتب|المكافأة/i.test(text);
  if (!hasCompObject && !hasCompText) {
    score -= 15;
    flags.push({ code: 'MISSING_COMPENSATION', severity: 'LOW', message: 'No salary or compensation range disclosed.' });
  }

  // 3. Work mode / location clarity
  const hasLoc = Boolean(job.location && String(job.location).trim() && String(job.location).toLowerCase() !== 'unknown');
  const hasWorkMode = /\b(?:remote|hybrid|on-?site|in-office)\b|عن\s*بعد|هجين|حضوري/i.test(`${job.remoteStatus || ''} ${job.location || ''} ${text}`);
  if (!hasLoc && !hasWorkMode) {
    score -= 10;
    flags.push({ code: 'MISSING_LOCATION_MODE', severity: 'LOW', message: 'Location and remote/hybrid/onsite expectations are unclear.' });
  }

  // 4. Multi-domain "franken-role" scope sprawl
  const matchedDomains = FRANKEN_DOMAINS.filter(d => d.re.test(text)).map(d => d.id);
  if (matchedDomains.length >= 4) {
    score -= 15;
    flags.push({
      code: 'BROAD_SCOPE_SPRAWL',
      severity: 'MEDIUM',
      message: `Spans ${matchedDomains.length} distinct domains (${matchedDomains.join(', ')}); clarify top 90-day priorities.`
    });
  }

  // 5. Buzzword density (scan both title and body)
  const buzzMatches = `${title} ${text}`.match(BUZZWORD_RE) || [];
  const buzzCount = buzzMatches.length;
  if (buzzCount >= 3) {
    score -= Math.min(15, buzzCount * 3);
    flags.push({
      code: 'BUZZWORD_HEAVY',
      severity: 'LOW',
      message: `Contains ${buzzCount} vague culture/scope buzzword(s) (${[...new Set(buzzMatches.map(b => b.toLowerCase()))].slice(0, 4).join(', ')}).`
    });
  }

  // 6. Reporting line / team context
  const hasTeamContext = /\b(?:reports?\s+to|team\s+of|collaborat\w+\s+with|cross-functional|squad|department|engineering\s+manager|vp\s+of|head\s+of)\b|فريق|مدير\s+مباشر/i.test(text);
  if (wordCount >= 80 && !hasTeamContext) {
    score -= 7;
    flags.push({ code: 'NO_TEAM_CONTEXT', severity: 'LOW', message: 'No reporting line or team size mentioned.' });
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const band = finalScore >= 80 ? 'CLEAR' : (finalScore >= 55 ? 'MODERATE' : 'AMBIGUOUS');

  return {
    advisoryOnly: true,
    neverMutatesScore: true,
    jobId: job.id || null,
    title,
    company: job.company || '',
    clarityScore: finalScore,
    band,
    wordCount,
    matchedDomains,
    flags,
    questionsToAsk: flags.slice(0, 3).map(f => {
      if (f.code === 'MISSING_COMPENSATION') return 'What is the budgeted base salary and bonus/equity range for this level?';
      if (f.code === 'BROAD_SCOPE_SPRAWL') return 'Which one or two domains are the highest priority in the first 90 days?';
      if (f.code === 'NO_TEAM_CONTEXT') return 'Who does this role report to, and how large is the immediate team?';
      if (f.code === 'MISSING_LOCATION_MODE') return 'Is this role remote, hybrid, or onsite, and are there travel requirements?';
      return 'Can you share concrete deliverables expected during the first 6 months?';
    })
  };
}

module.exports = {
  evaluateRoleClarity
};
