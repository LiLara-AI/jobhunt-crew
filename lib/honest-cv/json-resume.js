'use strict';

/**
 * JobHunt Crew — JSON Resume v1.0.0 interchange.
 * Bidirectional mapping between CareerDossier data and JSON Resume.
 * Zero external dependencies.
 * Ref: https://github.com/jsonresume/resume-schema (v1.0.0)
 */

const { CareerDossier, hasConfirmMarker } = require('./dossier');

/**
 * Validates and normalizes an ISO-8601 partial or full date string:
 * accepts strictly `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` (rejects impossible
 * calendar dates like `2024-02-31`, booleans, `"0"`, etc.) and preserves
 * full input precision without fabricating `-01-01` or `-12-31`.
 */
function normalizeIsoDate(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 1900 && value <= 2199) {
      return String(value);
    }
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(trimmed)) return undefined;

  // Match full ISO date or timestamp prefix YYYY-MM-DD
  const ymd = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (y < 1900 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31) return undefined;
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (
      probe.getUTCFullYear() !== y ||
      probe.getUTCMonth() !== m - 1 ||
      probe.getUTCDate() !== d
    ) {
      return undefined;
    }
    return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
  }

  // Match YYYY-MM
  const ym = trimmed.match(/^(\d{4})-(\d{2})$/);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    if (y < 1900 || y > 2199 || m < 1 || m > 12) return undefined;
    return `${ym[1]}-${ym[2]}`;
  }

  // Match bare YYYY
  const yr = trimmed.match(/^(\d{4})$/);
  if (yr) {
    const y = Number(yr[1]);
    if (y < 1900 || y > 2199) return undefined;
    return yr[1];
  }

  return undefined;
}

function yearToDate(year) {
  return normalizeIsoDate(year);
}

function dateToYear(dateStr, fallback = null) {
  const iso = normalizeIsoDate(dateStr);
  if (!iso) return fallback;
  return parseInt(iso.slice(0, 4), 10);
}

function plainDossier(dossier) {
  if (dossier instanceof CareerDossier) return JSON.parse(dossier.toJson(false));
  return dossier || {};
}

/** Exports dossier data as a JSON Resume v1.0.0 document preserving date precision and visibility gating. */
function dossierToJsonResume(dossier, options = {}) {
  const { filterVisibleClaims, resolveSkillQuarantine, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');
  const rawD = plainDossier(dossier);
  const isUnconfStr = (v) => /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(v || ''));
  const isUnflagged = (rec) => Boolean(
    rec &&
    rec.pendingConfirmation !== true &&
    (rec.status === undefined || String(rec.status === null ? '' : rec.status).trim().toUpperCase() === 'VERIFIED')
  );
  const isVerifiedRec = (rec) => isUnflagged(rec) && !hasConfirmMarker(rec);
  const isVerifiedEmployer = (emp) => isUnflagged(emp) && !hasConfirmMarker([emp.name, emp.title]);
  const isVerifiedClaim = (cl) => isUnflagged(cl) && !claimHasConfirmMarker(cl);
  // A marker on either the exact date or its year blocks both, so the year never stands in for an unconfirmed date.
  const exportDate = (exact, year) => (hasConfirmMarker([exact, year]) ? undefined : (normalizeIsoDate(exact) || yearToDate(year)));
  const d = Array.isArray(rawD.claims)
    ? filterVisibleClaims(rawD, { allowAsk: options.allowAsk }).filteredDossier
    : rawD;
  const c = d.candidate || {};
  const isCandFieldBad = (val, ...statusKeys) => (
    c.pendingConfirmation === true ||
    statusKeys.some(k => c[k] !== undefined && String(c[k] === null ? '' : c[k]).trim().toUpperCase() !== 'VERIFIED') ||
    isUnconfStr(val)
  );
  const resume = {
    $schema: 'https://raw.githubusercontent.com/jsonresume/resume-schema/v1.0.0/schema.json',
    basics: {
      name: isCandFieldBad(c.name, 'nameStatus') ? '' : (c.name || ''),
      label: isCandFieldBad(c.currentTitle, ...TITLE_STATUS_KEYS) ? '' : (c.currentTitle || ''),
      email: isCandFieldBad(c.email, 'emailStatus') ? '' : (c.email || ''),
      phone: isCandFieldBad(c.phone, 'phoneStatus') ? '' : (c.phone || ''),
      summary: isCandFieldBad(c.summary, 'summaryStatus') ? '' : (c.summary || ''),
      location: { address: isCandFieldBad(c.location, 'locationStatus') ? '' : (c.location || '') },
      profiles: []
    },
    work: (d.employers || []).filter(isVerifiedEmployer).map(emp => {
      const startDate = exportDate(emp.startDate, emp.startYear);
      const endDate = emp.isCurrent
        ? undefined
        : exportDate(emp.endDate, emp.endYear);
      return {
        name: emp.name || '',
        position: emp.title || '',
        location: isUnconfStr(emp.location) ? '' : (emp.location || ''),
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        highlights: (d.claims || []).filter(cl => cl && cl.employerId === emp.id && isVerifiedClaim(cl)).map(cl => cl.text)
      };
    }),
    education: (d.degrees || []).filter(isVerifiedRec).map(deg => {
      // Never fabricate an education startDate from a graduation year.
      const startDate = normalizeIsoDate(deg.startDate);
      const endDate = normalizeIsoDate(deg.endDate) || yearToDate(deg.year);
      return {
        institution: deg.institution || '',
        studyType: deg.degree || '',
        area: deg.thesis || '',
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {})
      };
    }),
    skills: [],
    certificates: (d.certifications || []).filter(isVerifiedRec).map(cert => {
      const date = normalizeIsoDate(cert.date) || yearToDate(cert.year);
      return {
        name: cert.name || '',
        issuer: cert.issuer || '',
        ...(date ? { date } : {})
      };
    }),
    meta: { version: 'v1.0.0', lastModified: d.updatedAt || new Date().toISOString() }
  };
  const sq = resolveSkillQuarantine(rawD);
  const labelMap = {
    languages: 'Languages',
    frameworks: 'Frameworks',
    infrastructure: 'Infrastructure',
    databases: 'Databases',
    architecturalDomains: 'Architectural Domains'
  };
  if (!sq.allBlocked) {
    if (Array.isArray(d.skills)) {
      const items = d.skills.filter(it => sq.isSkillItemAllowed(it)).map(it => sq.getSkillName(it)).filter(Boolean);
      if (items.length) resume.skills.push({ name: 'General', keywords: items });
    } else if (d.skills && typeof d.skills === 'object') {
      for (const [key, rawItems] of Object.entries(d.skills)) {
        if (!Array.isArray(rawItems)) continue;
        if (isUnconfStr(key) || sq.containsQuarantinedSkill(key)) continue;
        const items = rawItems.filter(it => sq.isSkillItemAllowed(it)).map(it => sq.getSkillName(it)).filter(Boolean);
        if (items.length) {
          const label = labelMap[key] || key.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
          resume.skills.push({ name: label, keywords: items });
        }
      }
    }
  }
  return resume;
}

const CONTACT_PREFIX_RE = /^(?:email|e-mail|phone|tel|telephone|mobile|cell|location|address|city|linkedin|البريد\s*الإلكتروني|البريد\s*الالكتروني|البريد|الهاتف|الجوال|رقم\s*الجوال|رقم\s*الهاتف|الموقع|العنوان|المدينة)\s*[:：]\s*/i;

function stripContactPrefix(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(CONTACT_PREFIX_RE, '').trim();
}

/**
 * Parses a Markdown role header line (`### Title — Company`, `### Company — Title`,
 * or `### Title | Company`) with optional trailing parenthesized/bracketed dates.
 */
function parseMarkdownRoleHeader(line) {
  const cleaned = String(line || '').trim().replace(/^#{1,6}\s+/, '').trim();
  if (!cleaned) return null;
  let dates = '';
  let body = cleaned;
  const dateMatch = body.match(/\s*[\(\[]([^\)\]]*\d{4}[^\)\]]*)[\)\]]\s*$/);
  if (dateMatch) {
    dates = dateMatch[1].trim();
    body = body.slice(0, dateMatch.index).trim();
  }
  const parts = body.split(/\s*(?:—|–|\|)\s*/).map(p => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return { primary: parts[0], secondary: parts[1], dates, raw: cleaned };
  }
  return { primary: body, secondary: '', dates, raw: cleaned };
}

/** Imports a JSON Resume v1.0.0 document as raw CareerDossier data. */
function jsonResumeToDossierData(resume) {
  const r = typeof resume === 'string' ? JSON.parse(resume) : (resume || {});
  const basics = r.basics || {};
  const employers = [];
  const claims = [];
  let claimSeq = 0;
  (r.work || []).forEach((job, i) => {
    const startDate = normalizeIsoDate(job.startDate);
    const endDate = normalizeIsoDate(job.endDate);
    // Missing endDate does NOT prove current employment — mark unknown explicitly.
    const endDateUnknown = !endDate && !job.isCurrent;
    const emp = {
      id: `emp_${String(i + 1).padStart(2, '0')}`,
      name: job.name || job.company || '',
      location: job.location || '',
      startYear: dateToYear(startDate, null),
      endYear: dateToYear(endDate, null),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      ...(endDateUnknown ? { endDateUnknown: true } : {}),
      isCurrent: job.isCurrent === true,
      title: job.position || ''
    };
    employers.push(emp);
    const highlights = Array.isArray(job.highlights) ? job.highlights : [];
    for (const h of highlights) {
      claimSeq++;
      claims.push({
        id: `C-${String(claimSeq).padStart(2, '0')}`,
        employerId: emp.id, category: 'experience', text: String(h),
        metrics: [], tools: [], role: emp.title, status: 'CONFIRM',
        clarificationPrompt: 'Imported from JSON Resume — please confirm this accomplishment'
      });
    }
    if (job.summary) {
      claimSeq++;
      claims.push({
        id: `C-${String(claimSeq).padStart(2, '0')}`,
        employerId: emp.id, category: 'experience', text: String(job.summary),
        metrics: [], tools: [], role: emp.title, status: 'CONFIRM',
        clarificationPrompt: 'Imported from JSON Resume — please confirm this accomplishment'
      });
    }
  });
  const skills = { languages: [], frameworks: [], infrastructure: [], databases: [], architecturalDomains: [] };
  const bucketFor = (name) => {
    const n = String(name || '').toLowerCase();
    if (/framework|librar|platform/.test(n)) return 'frameworks';
    if (/infra|cloud|devops|tool|web/.test(n)) return 'infrastructure';
    if (/data|db|sql/.test(n)) return 'databases';
    if (/architect|domain|method|soft/.test(n)) return 'architecturalDomains';
    return 'languages';
  };
  for (const group of r.skills || []) {
    const bucket = bucketFor(group.name);
    const heldGroup = hasConfirmMarker(group.name);
    for (const kw of group.keywords || []) skills[bucket].push(heldGroup && !hasConfirmMarker(kw) ? `${kw} [CONFIRM]` : String(kw));
  }
  const loc = basics.location || {};
  const locationStr = [loc.city, loc.region, loc.countryCode].filter(Boolean).join(', ') || loc.address || '';
  return {
    schemaVersion: '1.0.0',
    candidate: {
      name: basics.name || '',
      email: stripContactPrefix(basics.email || ''),
      phone: stripContactPrefix(basics.phone || ''),
      location: stripContactPrefix(locationStr),
      currentTitle: basics.label || (employers[0] ? employers[0].title : ''),
      summary: basics.summary || ''
    },
    employers,
    claims,
    degrees: (r.education || []).map(ed => {
      const startDate = normalizeIsoDate(ed.startDate);
      const endDate = normalizeIsoDate(ed.endDate);
      const startYear = dateToYear(startDate, null);
      return {
        degree: ed.studyType || '',
        institution: ed.institution || '',
        year: dateToYear(endDate, null),
        ...(startYear !== null ? { startYear } : {}),
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
        ...(ed.area ? { thesis: ed.area } : {})
      };
    }),
    certifications: (r.certificates || []).map(cert => {
      const date = normalizeIsoDate(cert.date);
      return {
        name: cert.name || '',
        issuer: cert.issuer || '',
        year: dateToYear(date, null),
        ...(date ? { date } : {})
      };
    }),
    skills
  };
}

/** Imports JSON Resume directly as a validated CareerDossier. */
function jsonResumeToDossier(resume) {
  return new CareerDossier(jsonResumeToDossierData(resume));
}

module.exports = {
  normalizeIsoDate,
  dossierToJsonResume,
  jsonResumeToDossierData,
  jsonResumeToDossier,
  stripContactPrefix,
  parseMarkdownRoleHeader
};
