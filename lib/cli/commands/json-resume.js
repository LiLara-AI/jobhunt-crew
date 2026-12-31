'use strict';

/**
 * JobHunt Crew — CLI JSON Resume v1.0.0 Interchange Commands
 *
 * Implements:
 * - crew json-resume export [--out <path>] [--dossier <path>] [--workspace <dir>] [--json]
 *     Exports ONLY strictly verified dossier facts (`status === 'VERIFIED'`).
 *     Unconfirmed/quarantined imported facts, `[CONFIRM]` summaries, and
 *     draft/watermark exports are strictly excluded/rejected. Unknown dates are omitted.
 * - crew json-resume import --file <path> [--out <path>] [--write] [--workspace <dir>] [--json]
 *     Imports a JSON Resume v1.0.0 document and quarantines every imported fact
 *     with `status: 'CONFIRM'` (never auto-verifies external facts).
 *
 * @module lib/cli/commands/json-resume
 */

const fs = require('fs');
const path = require('path');
const { parseArgs, resolveWorkspace, isTruthyFlag } = require('../shared');
const { dossierToJsonResume, jsonResumeToDossierData } = require('../../honest-cv/json-resume');
const { resolveSkillQuarantine, filterVisibleClaims, hasConfirmMarker, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('../../honest-cv/dossier');

function nativeRealpath(targetPath) {
  return typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native(targetPath)
    : fs.realpathSync(targetPath);
}

function resolveWithRealAncestors(targetPath) {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return nativeRealpath(abs);
  }
  const missingSegments = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = fs.existsSync(cursor) ? nativeRealpath(cursor) : cursor;
  return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
}

function isPathInside(rootDir, candidatePath) {
  const rel = process.platform === 'win32'
    ? path.relative(rootDir.toLowerCase(), candidatePath.toLowerCase())
    : path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function ensureContainedPath(workspaceDir, targetPath, options = {}) {
  const { allowCrewDir = true, forWrite = false } = options;
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Path must be a non-empty string.');
  }
  if (targetPath.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Null bytes are disallowed in path.');
  }
  const rawWithoutDrive = process.platform === 'win32'
    ? targetPath.replace(/^[A-Za-z]:/, '')
    : targetPath;
  if (rawWithoutDrive.includes(':')) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: NTFS alternate data streams / colons are disallowed in path ("${targetPath}").`);
  }

  const rootResolved = path.resolve(workspaceDir);
  const realRoot = fs.existsSync(rootResolved) ? nativeRealpath(rootResolved) : rootResolved;
  const candidateAbs = path.resolve(realRoot, targetPath);
  const realCandidate = resolveWithRealAncestors(candidateAbs);

  const relFromRoot = process.platform === 'win32'
    ? path.relative(realRoot.toLowerCase(), realCandidate.toLowerCase())
    : path.relative(realRoot, realCandidate);
  if (relFromRoot.includes(':') || !isPathInside(realRoot, realCandidate)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Path "${targetPath}" escapes workspace "${realRoot}".`);
  }

  const crewDir = path.join(realRoot, '.crew');
  const realCrewDir = resolveWithRealAncestors(crewDir);
  if ((forWrite || !allowCrewDir) && isPathInside(realCrewDir, realCandidate)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Writing inside ".crew/" is strictly forbidden ("${targetPath}").`);
  }

  if (forWrite) {
    const allowed = Array.isArray(options.allowedExtensions) && options.allowedExtensions.length > 0
      ? options.allowedExtensions.map(e => String(e).toLowerCase())
      : ['.json'];
    const ext = path.extname(realCandidate).toLowerCase();
    if (!allowed.includes(ext)) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Output file must use an allowed extension (${allowed.join(', ')}) ("${targetPath}").`);
    }
    if (realCandidate === realRoot) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Output path cannot be the workspace directory itself ("${targetPath}").`);
    }
  }

  return realCandidate;
}

function findDossierPath(workspaceDir, explicitPath = null) {
  if (explicitPath) {
    return ensureContainedPath(workspaceDir, explicitPath, { allowCrewDir: true, forWrite: false });
  }
  const primary = path.join(workspaceDir, '.crew', 'dossier.json');
  if (fs.existsSync(primary)) return ensureContainedPath(workspaceDir, primary, { allowCrewDir: true, forWrite: false });
  return ensureContainedPath(workspaceDir, 'dossier.json', { allowCrewDir: true, forWrite: false });
}

function isUnconfirmedRecord(record) {
  if (!record || typeof record !== 'object') return true;
  if (record.pendingConfirmation === true) return true;
  if (record.status === undefined) return false;
  return String(record.status).trim().toUpperCase() !== 'VERIFIED';
}

function assertNoForbiddenExportFlags(options = {}) {
  if (
    isTruthyFlag(options.draft) ||
    isTruthyFlag(options.allowDraft) ||
    isTruthyFlag(options.allow_draft) ||
    isTruthyFlag(options['allow-draft']) ||
    isTruthyFlag(options.watermark)
  ) {
    throw new Error('GUARDRAIL_VIOLATION: Draft or watermarked JSON Resume exports are strictly forbidden.');
  }
}

/**
 * Core library helper shared by CLI and MCP (`crew_json_resume`).
 * Strictly exports only `status === 'VERIFIED'` claims and excludes quarantined/unconfirmed facts.
 */
function exportVerifiedJsonResume(dossier, options = {}) {
  assertNoForbiddenExportFlags(options);
  if (!dossier || typeof dossier !== 'object') {
    throw new Error('Dossier object is required for JSON Resume export.');
  }

  // Require STRICT status === 'VERIFIED' for claims (reject '', false, 0, 'CONFIRM', 'PENDING', undefined, hidden/ask, and [CONFIRM] markers).
  const allClaims = Array.isArray(dossier.claims) ? dossier.claims : [];
  const visIds = new Set(
    filterVisibleClaims(dossier, { allowAsk: options.allowAsk }).visible
      .map(c => String(c.id || '').replace(/^\[|\]$/g, '').trim())
      .filter(Boolean)
  );
  const verifiedClaims = allClaims.filter(c => {
    if (!c || c.status !== 'VERIFIED' || c.pendingConfirmation === true) return false;
    if (claimHasConfirmMarker(c)) return false;
    const cid = String(c.id || '').replace(/^\[|\]$/g, '').trim();
    return cid ? visIds.has(cid) : String(c.visibility || 'public').trim().toLowerCase() === 'public';
  });
  const excludedCount = allClaims.length - verifiedClaims.length;

  const rawCand = (dossier.candidate && typeof dossier.candidate === 'object') ? dossier.candidate : {};
  const isCandBad = (val, ...statusKeys) => (
    rawCand.pendingConfirmation === true ||
    statusKeys.some(k => rawCand[k] !== undefined && String(rawCand[k] === null ? '' : rawCand[k]).trim().toUpperCase() !== 'VERIFIED') ||
    /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(val || ''))
  );
  const rawSummary = typeof rawCand.summary === 'string' ? rawCand.summary : '';
  const rawTitle = typeof rawCand.currentTitle === 'string' ? rawCand.currentTitle : '';
  const sanitizedCandidate = {
    ...rawCand,
    name: isCandBad(rawCand.name, 'nameStatus') ? '' : (rawCand.name || ''),
    summary: isCandBad(rawSummary, 'summaryStatus') ? '' : rawSummary,
    currentTitle: isCandBad(rawTitle, ...TITLE_STATUS_KEYS) ? '' : rawTitle,
    email: isCandBad(rawCand.email, 'emailStatus') ? '' : (rawCand.email || ''),
    phone: isCandBad(rawCand.phone, 'phoneStatus') ? '' : (rawCand.phone || ''),
    location: isCandBad(rawCand.location, 'locationStatus') ? '' : (rawCand.location || '')
  };

  // Marked employer dates and locations stay in place here; dossierToJsonResume omits them on export.
  const verifiedEmployers = (Array.isArray(dossier.employers) ? dossier.employers : [])
    .filter(emp => !isUnconfirmedRecord(emp) && !hasConfirmMarker([emp.name, emp.title]));
  const verifiedEmployerIds = new Set(verifiedEmployers.map(e => e.id));
  const exportableClaims = verifiedClaims.filter(c => !c.employerId || verifiedEmployerIds.has(c.employerId));

  const verifiedDegrees = (Array.isArray(dossier.degrees) ? dossier.degrees : [])
    .filter(deg => !isUnconfirmedRecord(deg) && !hasConfirmMarker(deg));
  const verifiedCertifications = (Array.isArray(dossier.certifications) ? dossier.certifications : [])
    .filter(cert => !isUnconfirmedRecord(cert) && !hasConfirmMarker(cert));

  const sanitizedSkills = {};
  const sq = resolveSkillQuarantine(dossier);
  if (dossier.skills && !sq.allBlocked) {
    if (Array.isArray(dossier.skills)) {
      const items = dossier.skills
        .filter(item => sq.isSkillItemAllowed(item, { requireExplicitObjectVerified: true }))
        .map(item => sq.getSkillName(item))
        .filter(Boolean);
      if (items.length) sanitizedSkills.general = items;
    } else if (typeof dossier.skills === 'object') {
      for (const [bucket, items] of Object.entries(dossier.skills)) {
        if (!Array.isArray(items)) continue;
        if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(bucket) || sq.containsQuarantinedSkill(bucket)) continue;
        sanitizedSkills[bucket] = items
          .filter(item => sq.isSkillItemAllowed(item, { requireExplicitObjectVerified: true }))
          .map(item => sq.getSkillName(item))
          .filter(Boolean);
      }
    }
  }

  const sanitized = {
    ...dossier,
    candidate: sanitizedCandidate,
    employers: verifiedEmployers,
    claims: exportableClaims,
    degrees: verifiedDegrees,
    certifications: verifiedCertifications,
    skills: sanitizedSkills
  };
  delete sanitized.pendingFacts;

  const resume = dossierToJsonResume(sanitized);

  return {
    schema: 'json-resume-v1.0.0',
    excludedUnconfirmedClaims: excludedCount,
    verifiedClaimsExported: exportableClaims.length,
    resume
  };
}

function importJsonResumeWithConfirm(resumeInput) {
  const parsed = typeof resumeInput === 'string' ? JSON.parse(resumeInput) : resumeInput;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON Resume input must be a valid JSON object.');
  }
  const dossierData = jsonResumeToDossierData(parsed);

  // Quarantine EVERY imported claim, summary, label/title, employer, degree, certification, and skill.
  const importedSummary = (dossierData.candidate && dossierData.candidate.summary) || '';
  const importedLabel = (dossierData.candidate && dossierData.candidate.currentTitle) || '';
  if (dossierData.candidate) {
    dossierData.candidate = {
      ...dossierData.candidate,
      summary: importedSummary,
      ...(importedSummary ? { summaryStatus: 'CONFIRM' } : {}),
      ...(importedLabel ? { labelStatus: 'CONFIRM', titleStatus: 'CONFIRM' } : {})
    };
  }

  dossierData.claims = (Array.isArray(dossierData.claims) ? dossierData.claims : []).map(cl => ({
    ...cl,
    status: 'CONFIRM',
    clarificationPrompt: cl.clarificationPrompt || 'Imported from JSON Resume — please confirm exact wording and metrics before use.'
  }));

  dossierData.employers = (dossierData.employers || []).map(emp => ({
    ...emp,
    status: 'CONFIRM',
    pendingConfirmation: true,
    startYear: Number.isInteger(emp.startYear) ? emp.startYear : null,
    endYear: Number.isInteger(emp.endYear) ? emp.endYear : null,
    isCurrent: emp.isCurrent === true
  }));

  dossierData.degrees = (dossierData.degrees || []).map(deg => ({
    ...deg,
    status: 'CONFIRM',
    pendingConfirmation: true,
    year: Number.isInteger(deg.year) ? deg.year : null
  }));

  dossierData.certifications = (dossierData.certifications || []).map(cert => ({
    ...cert,
    status: 'CONFIRM',
    pendingConfirmation: true,
    year: Number.isInteger(cert.year) ? cert.year : null
  }));

  const rawSkills = dossierData.skills || {};
  dossierData.skillsPendingConfirmation = true;
  dossierData.skillsStatus = 'CONFIRM';
  dossierData.pendingFacts = {
    summary: importedSummary || null,
    label: importedLabel || null,
    employers: dossierData.employers,
    degrees: dossierData.degrees,
    certifications: dossierData.certifications,
    skills: rawSkills
  };

  return {
    importedClaimsCount: dossierData.claims.length,
    allFlaggedConfirm: dossierData.claims.every(c => c.status === 'CONFIRM'),
    dossierData
  };
}

function writeJsonExclusive(outPath, payloadObj) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payloadObj, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
}

async function runJsonResume(subcommand, rawArgs = []) {
  const { flags } = parseArgs(rawArgs);
  const workspaceDir = resolveWorkspace(flags);

  if (subcommand === 'export') {
    try {
      assertNoForbiddenExportFlags(flags);
    } catch (err) {
      console.error(`[ERROR] ${err.message}`);
      return 1;
    }
    const dossierPath = findDossierPath(workspaceDir, flags.dossier);
    if (!fs.existsSync(dossierPath)) {
      console.error(`[ERROR] Dossier not found: ${dossierPath}`);
      return 1;
    }
    const dossier = JSON.parse(fs.readFileSync(dossierPath, 'utf8'));
    const exported = exportVerifiedJsonResume(dossier, flags);

    if (flags.out) {
      const outPath = ensureContainedPath(workspaceDir, flags.out, { forWrite: true });
      writeJsonExclusive(outPath, exported.resume);
      console.log(JSON.stringify({
        ok: true,
        outPath,
        verifiedClaimsExported: exported.verifiedClaimsExported,
        excludedUnconfirmedClaims: exported.excludedUnconfirmedClaims
      }, null, 2));
      return 0;
    }

    console.log(JSON.stringify(exported.resume, null, 2));
    return 0;
  }

  if (subcommand === 'import') {
    if (!flags.file) {
      console.error('[ERROR] Missing --file <path-to-resume.json>');
      return 1;
    }
    const filePath = ensureContainedPath(workspaceDir, flags.file, { allowCrewDir: true, forWrite: false });
    if (!fs.existsSync(filePath)) {
      console.error(`[ERROR] JSON Resume file not found: ${filePath}`);
      return 1;
    }
    const imported = importJsonResumeWithConfirm(fs.readFileSync(filePath, 'utf8'));

    if (flags.out || flags.write === true) {
      const outPath = ensureContainedPath(workspaceDir, flags.out || 'dossier.imported.json', { forWrite: true });
      writeJsonExclusive(outPath, imported.dossierData);
      console.log(JSON.stringify({
        ok: true,
        outPath,
        importedClaimsCount: imported.importedClaimsCount,
        allFlaggedConfirm: imported.allFlaggedConfirm
      }, null, 2));
      return 0;
    }

    console.log(JSON.stringify(imported, null, 2));
    return 0;
  }

  console.error(`[ERROR] Unknown json-resume subcommand "${subcommand}". Use "export" or "import".`);
  return 1;
}

module.exports = {
  runJsonResume,
  exportVerifiedJsonResume,
  importJsonResumeWithConfirm,
  ensureContainedPath,
  assertNoForbiddenExportFlags,
  writeJsonExclusive
};
