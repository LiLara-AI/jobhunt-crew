'use strict';

/**
 * JobHunt Crew — v0.8.0 CLI Subcommands
 *
 * Implements:
 *   - crew turbo <status|install|verify> [--profile render|discovery|all] [--dir <path>] [--dry-run]
 *   - crew index <stats|verify|query> [--region <r>] [--ats <a>] [--query <q>]
 *   - crew benchmark [--json]
 *   - crew cv <layout-qa|roundtrip|page-policy>
 */

const fs = require('fs');
const path = require('path');
const { detectTurboCapabilities, installTurbo, verifyTurboIntegrity } = require('../../turbo/loader');
const { verifyShardIntegrity, queryCompanyIndex } = require('../../discovery/company-index');
const { resolvePageLengthPolicy, evaluatePageLength } = require('../../honest-cv/page-length-policy');
const { runAtsRoundTrip, loadAtsProfiles } = require('../../honest-cv/ats-audit');
const { runVisualLayoutQa } = require('../../honest-cv/layout-qa');
const { DocGenerator } = require('../../honest-cv/doc-generator');

async function runTurbo(positional, flags) {
  const sub = String(positional[0] || 'status').toLowerCase();
  const isJson = Boolean(flags.json);
  if (sub === 'status') {
    const caps = detectTurboCapabilities({ dir: flags.dir, checkPython: Boolean(flags.python) });
    if (isJson) console.log(JSON.stringify(caps, null, 2));
    else {
      console.log(`Turbo Mode: ${caps.mode.toUpperCase()} (${caps.turboDir})`);
      console.log(`  playwright-core : ${caps.packages['playwright-core'] ? 'installed' : 'not installed'}`);
      console.log(`  pdfjs-dist      : ${caps.packages['pdfjs-dist'] ? 'installed' : 'not installed'}`);
      console.log(`  system browser  : ${caps.browser.available ? caps.browser.executable : 'none'}`);
    }
    return caps;
  }
  if (sub === 'install') {
    const res = installTurbo({
      profile: flags.profile || 'render',
      dir: flags.dir,
      dryRun: Boolean(flags.dryRun || flags['dry-run'])
    });
    console.log(JSON.stringify(res, null, 2));
    return res;
  }
  if (sub === 'verify') {
    const res = verifyTurboIntegrity(flags.dir);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return res;
  }
  throw new Error(`Unknown turbo subcommand "${sub}". Use: status | install | verify`);
}

async function runDiscoverIndex(positional, flags) {
  const sub = String(positional[0] || 'stats').toLowerCase();
  if (sub === 'verify' || sub === 'stats') {
    const res = verifyShardIntegrity(flags.dir || undefined);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return res;
  }
  if (sub === 'query') {
    const rows = queryCompanyIndex({
      region: flags.region,
      ats: flags.ats,
      sector: flags.sector,
      query: flags.query,
      limit: flags.limit ? Number(flags.limit) : 25
    }, { shardDir: flags.dir || undefined });
    console.log(JSON.stringify({ count: rows.length, companies: rows }, null, 2));
    return rows;
  }
  throw new Error(`Unknown index subcommand "${sub}". Use: stats | verify | query`);
}

async function runDiscoverBenchmark() {
  const { runBenchmark } = require('../../discovery/benchmark');
  const rep = await runBenchmark();
  console.log(JSON.stringify(rep, null, 2));
  return rep;
}

async function runCvV080(sub, flags, workspace) {
  if (sub === 'page-policy') {
    const policy = resolvePageLengthPolicy({
      market: flags.market || flags.country,
      yearsExperience: flags.years !== undefined ? Number(flags.years) : undefined,
      seniorityTier: flags.seniority,
      roleFamily: flags.roleFamily || flags['role-family'],
      title: flags.title,
      destination: flags.destination,
      statedPageLimit: flags.statedLimit || flags['stated-limit'],
      userPageLimit: flags.maxPages || flags['max-pages']
    });
    const out = flags.pages
      ? evaluatePageLength({ renderedPages: Number(flags.pages), lastPageFill: flags.lastFill ? Number(flags.lastFill) : null }, policy)
      : policy;
    console.log(JSON.stringify(out, null, 2));
    return out;
  }
  if (sub === 'ats-profiles') {
    const data = loadAtsProfiles();
    console.log(JSON.stringify(data, null, 2));
    return data;
  }
  if (sub === 'roundtrip') {
    const file = flags.file || flags.artifact;
    if (!file) throw new Error('--file <path.pdf|.docx> is required');
    const dossierPath = flags.dossier || path.join(workspace, 'dossier.json');
    const dossier = fs.existsSync(dossierPath) ? JSON.parse(fs.readFileSync(dossierPath, 'utf8')) : {};
    const res = await runAtsRoundTrip(file, dossier);
    console.log(JSON.stringify(res, null, 2));
    return res;
  }
  if (sub === 'layout-qa') {
    const dossierPath = flags.dossier || path.join(workspace, 'dossier.json');
    const dossier = fs.existsSync(dossierPath) ? JSON.parse(fs.readFileSync(dossierPath, 'utf8')) : {};
    const html = flags.html && fs.existsSync(flags.html)
      ? fs.readFileSync(flags.html, 'utf8')
      : DocGenerator.generateCvHtml(dossier, { template: flags.template || 'auto', language: flags.lang });
    const stripTags = s => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const extractedHeadings = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map(m => stripTags(m[1])).filter(Boolean);
    const extractedRoles = [...html.matchAll(/class="role-title"[^>]*>([\s\S]*?)<\/[^>]+>/gi)].map(m => stripTags(m[1])).filter(Boolean);
    const isRtlHtml = flags.lang === 'ar' || /dir=["']rtl["']/i.test(html);
    const expectedFonts = isRtlHtml
      ? ['IBM Plex Sans Arabic']
      : (/Source Serif 4/.test(html) ? ['Source Serif 4'] : ['Inter']);
    const res = await runVisualLayoutQa(html, {
      language: flags.lang,
      headings: extractedHeadings,
      roleTitles: extractedRoles,
      expectedFonts,
      outDir: flags.outDir || flags['out-dir']
    });
    const safeRes = { ...res };
    delete safeRes.pdfBuffer;
    console.log(JSON.stringify(safeRes, null, 2));
    return safeRes;
  }
  return null;
}

module.exports = {
  runTurbo,
  runDiscoverIndex,
  runDiscoverBenchmark,
  runCvV080
};
