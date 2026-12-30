'use strict';

/**
 * JobHunt Crew — CLI Humanize-CV Command
 *
 * Exposes VoiceHumanizer (EN/AR AI-pattern detection, safe mechanical polish,
 * and fail-closed rewrite invariance verification) from the command line.
 *
 * @module lib/cli/commands/humanize
 */

const fs = require('fs');
const path = require('path');
const { VoiceHumanizer } = require('../../honest-cv/voice-humanizer');
const { parseArgs, resolveWorkspace } = require('../shared');

const MAX_INPUT_CHARS = 200000;

function readTextOrFile(input, baseDir) {
  if (typeof input !== 'string') return '';
  const resolved = path.resolve(baseDir, input);
  if (input.length < 4096 && !/[\r\n]/.test(input) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_INPUT_CHARS * 4) {
      throw new Error(`Input file exceeds maximum allowed size (${MAX_INPUT_CHARS} chars): ${resolved}`);
    }
    return fs.readFileSync(resolved, 'utf8');
  }
  return input;
}

function loadDossier(workspaceDir, explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(workspaceDir, String(explicitPath));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Dossier file not found: ${resolved}`);
    }
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  }
  const candidates = [
    path.join(workspaceDir, '.crew', 'dossier.json'),
    path.join(workspaceDir, 'dossier.json')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return JSON.parse(fs.readFileSync(c, 'utf8'));
  }
  return null;
}

async function runHumanizeCv(rawArgs = []) {
  const { flags, positional } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);
  const mode = String(flags.mode || 'analyze').toLowerCase();
  if (!['analyze', 'polish', 'verify'].includes(mode)) {
    console.error(`[ERROR] Invalid --mode "${mode}". Use analyze, polish, or verify.`);
    return 1;
  }

  const rawTextArg = flags.draft !== undefined ? flags.draft
    : (flags.text !== undefined ? flags.text
      : (flags.input !== undefined ? flags.input : positional[0]));
  if (typeof rawTextArg !== 'string' || !rawTextArg.trim()) {
    console.error('[ERROR] Usage: crew humanize-cv --draft <path|text> [--mode analyze|polish|verify] [--candidate <path|text>] [--dossier <path>] [--lang auto|en|ar] [--out <file>] [--json]');
    return 1;
  }

  let text;
  let dossier = null;
  try {
    text = readTextOrFile(rawTextArg, workspaceDir);
    if (text.length > MAX_INPUT_CHARS) {
      throw new Error(`Input text length (${text.length}) exceeds maximum allowed cap (${MAX_INPUT_CHARS} chars).`);
    }
    dossier = loadDossier(workspaceDir, flags.dossier);
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    return 1;
  }

  const claimIds = flags.claimIds || flags['claim-ids']
    ? String(flags.claimIds || flags['claim-ids']).split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const options = {
    lang: flags.lang || 'auto',
    dossier,
    claimIds,
    targetCompany: flags.company
  };

  let result;
  if (mode === 'analyze') {
    const detection = VoiceHumanizer.detectVoiceIssues(text, { lang: options.lang });
    const voiceProfile = VoiceHumanizer.extractVoiceProfile([text]);
    result = {
      mode: 'analyze',
      ...detection,
      suggestions: detection.verbSwaps.map(s => `Consider "${s.from}" -> "${s.suggest}" (suggestion only)`),
      voiceProfile
    };
  } else if (mode === 'verify') {
    const candidateArg = flags.candidate !== undefined ? flags.candidate
      : (flags.after !== undefined ? flags.after : flags.rewrite);
    if (typeof candidateArg !== 'string' || !candidateArg.trim()) {
      console.error('[ERROR] --candidate <path|text> is required for --mode verify.');
      return 1;
    }
    let candidate;
    try {
      candidate = readTextOrFile(candidateArg, workspaceDir);
      if (candidate.length > MAX_INPUT_CHARS) {
        throw new Error(`Candidate text length (${candidate.length}) exceeds maximum allowed cap (${MAX_INPUT_CHARS} chars).`);
      }
    } catch (err) {
      console.error(`[ERROR] ${err.message}`);
      return 1;
    }
    const inv = VoiceHumanizer.verifyRewriteInvariance(text, candidate, dossier, options);
    result = { mode: 'verify', ...inv };
  } else {
    const candidateArg = flags.candidate !== undefined ? flags.candidate
      : (flags.after !== undefined ? flags.after : flags.rewrite);
    if (candidateArg !== undefined) {
      if (typeof candidateArg !== 'string' || !candidateArg.trim()) {
        console.error('[ERROR] --candidate must be a non-empty file path or text string.');
        return 1;
      }
      try {
        const candidate = readTextOrFile(candidateArg, workspaceDir);
        if (candidate.length > MAX_INPUT_CHARS) {
          throw new Error(`Candidate text length (${candidate.length}) exceeds maximum allowed cap (${MAX_INPUT_CHARS} chars).`);
        }
        options.candidateRewrite = candidate;
      } catch (err) {
        console.error(`[ERROR] ${err.message}`);
        return 1;
      }
    }
    result = { mode: 'polish', ...VoiceHumanizer.humanize(text, options) };
  }

  let writtenOutPath = null;
  if (flags.out && typeof flags.out === 'string' && mode === 'polish') {
    writtenOutPath = path.resolve(workspaceDir, flags.out);
    fs.mkdirSync(path.dirname(writtenOutPath), { recursive: true });
    fs.writeFileSync(writtenOutPath, result.output, 'utf8');
  }

  if (flags.json) {
    console.log(JSON.stringify(writtenOutPath ? { ...result, outputPath: writtenOutPath } : result, null, 2));
  } else if (mode === 'verify') {
    if (result.passed) {
      console.log('[HUMANIZE-CV] VERIFY PASSED — rewrite preserved all facts, units, polarity, and scope.');
    } else {
      console.log(`[HUMANIZE-CV] VERIFY REJECTED (fail-closed) — ${result.reasons.length} reason(s):`);
      for (const r of result.reasons) console.log(`  - [${r.code}] ${r.details}`);
    }
  } else if (mode === 'analyze') {
    console.log(`[HUMANIZE-CV] Score: ${result.summary.score}/100 | EN issues: ${result.summary.englishIssues} | AR issues: ${result.summary.arabicIssues} | Suggestion-only verb swaps: ${result.summary.suggestionOnlyCount}`);
    for (const issue of result.issues) {
      console.log(`  - [${issue.id}] "${issue.match}" — ${issue.label}`);
    }
  } else {
    console.log(`[HUMANIZE-CV] Accepted: ${result.accepted} | Changed: ${result.changed} | Score: ${result.summary.score}/100`);
    if (result.rejectedReasons && result.rejectedReasons.length > 0) {
      for (const r of result.rejectedReasons) console.log(`  - [REJECTED ${r.code}] ${r.details}`);
    }
    if (writtenOutPath) {
      console.log(`[HUMANIZE-CV] Output written to: ${writtenOutPath}`);
    } else {
      console.log(result.output);
    }
  }

  if (mode === 'verify') return result.passed ? 0 : 1;
  if (mode === 'polish' && !result.accepted) return 1;
  return 0;
}

module.exports = { runHumanizeCv };
