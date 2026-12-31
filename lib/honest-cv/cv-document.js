'use strict';

/**
 * JobHunt Crew — Canonical TailoredCvDocument JSON AST & Deterministic Grounding
 *
 * Single source of truth flowing from drafting -> claim verification ->
 * blind review -> every rendered artifact (DOCX, PDF, HTML, TXT, JSON, LaTeX).
 *
 * @module lib/honest-cv/cv-document
 */

const crypto = require('crypto');
const { ClaimVerifier, TECH_CATALOG, techMatchesText, provesLanguageInClause, isToolMentionNegated } = require('./verify-claims');
const { filterVisibleClaims, resolveSkillQuarantine, hasConfirmMarker, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');

const CV_DOC_SCHEMA_VERSION = '1.0';
const CLAIM_TAG_RE = /\[((?:CLM|C|ALX|MV)-\d+)\]/gi;
// Never strip [CONFIRM] markers — unresolved placeholders must remain visible and block rendering/packaging.
const STRIP_TAGS_RE = /\s*\[(?:CLM|C|ALX|MV)-\d+\]/gi;

// Scope-verb hierarchy: lower-ownership verbs in a claim cannot justify higher-ownership verbs in a draft.
const LOW_SCOPE_VERBS_RE = /\b(?:assisted|supported|helped|contributed|participated|shadowed|observed)\b/i;
const HIGH_SCOPE_VERBS_RE = /\b(?:led|spearheaded|architected|directed|owned|headed|founded|ran|managed|orchestrated)\b/i;

function bareId(id) {
  return String(id || '').replace(/^\[|\]$/g, '').trim().toUpperCase();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return value === undefined ? 'null' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(v => (v === undefined ? 'null' : stableStringify(v))).join(',') + ']';
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function computeCvDocumentHash(doc) {
  return crypto.createHash('sha256').update(`jhc-cv-doc-v1\0${stableStringify(doc || {})}`, 'utf8').digest('hex');
}

function extractInlineClaimIds(text) {
  const ids = [];
  if (typeof text !== 'string') return ids;
  CLAIM_TAG_RE.lastIndex = 0;
  let m;
  while ((m = CLAIM_TAG_RE.exec(text)) !== null) {
    const id = bareId(m[1]);
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function stripTagsText(text) {
  return String(text || '')
    .replace(STRIP_TAGS_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function isValidCalendarYmd(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function formatDatePart(val, isAr = false) {
  if (!val) return '';
  const s = String(val).trim();
  if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s)) return s;
  const mIso = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (mIso) {
    const y = Number(mIso[1]);
    const mo = Number(mIso[2]);
    const d = mIso[3] !== undefined ? Number(mIso[3]) : null;
    if (mo < 1 || mo > 12) return s;
    if (d !== null && !isValidCalendarYmd(y, mo, d)) return s;
    const monthsEn = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthsAr = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
    return `${isAr ? monthsAr[mo - 1] : monthsEn[mo - 1]} ${y}`;
  }
  return s;
}

function normalizeDigits(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
}

function isConfirmedRecord(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.pendingConfirmation === true) return false;
  if (rec.status === undefined) return true;
  return String(rec.status).trim().toUpperCase() === 'VERIFIED';
}

function getVerifiedCurrentTitle(dCand = {}) {
  if (!dCand || typeof dCand !== 'object') return '';
  if (dCand.pendingConfirmation === true) return '';
  if (TITLE_STATUS_KEYS.some(k => dCand[k] !== undefined && String(dCand[k]).trim().toUpperCase() !== 'VERIFIED')) return '';
  const t = String(dCand.currentTitle || '').trim();
  return t && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(t) ? t : '';
}

function normalizeSkillGroups(rawSkills, options = {}) {
  const preserveUnconfirmed = options && options.preserveUnconfirmed === true;
  const keepItem = (i) => {
    if (!i) return false;
    if (typeof i === 'string') return preserveUnconfirmed || !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(i);
    return preserveUnconfirmed || isConfirmedRecord(i);
  };
  const mapItem = (i) => {
    if (typeof i === 'object') {
      const name = stripTagsText(i.name);
      if (!name) return '';
      if (!isConfirmedRecord(i) && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(name)) return `${name} [CONFIRM]`;
      return name;
    }
    return stripTagsText(i);
  };

  if (!rawSkills) return [];
  if (Array.isArray(rawSkills)) {
    if (rawSkills.length === 0) return [];
    const looksGrouped = rawSkills.every(g => g && typeof g === 'object' && Array.isArray(g.items));
    if (looksGrouped) {
      return rawSkills
        .filter(g => g && typeof g === 'object' && (preserveUnconfirmed || isConfirmedRecord(g)))
        .map(g => ({
          category: String(g.category || g.group || 'Core Skills').trim(),
          items: g.items.filter(keepItem).map(mapItem).filter(Boolean),
          ...(preserveUnconfirmed && g.pendingConfirmation === true ? { pendingConfirmation: true } : {}),
          ...(preserveUnconfirmed && g.status !== undefined ? { status: g.status } : {})
        }))
        .filter(g => g.items.length > 0 || (preserveUnconfirmed && (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(g.category) || !isConfirmedRecord(g))));
    }
    const items = rawSkills.filter(keepItem).map(mapItem).filter(Boolean);
    return items.length > 0 ? [{ category: 'Core Skills', items: [...new Set(items)] }] : [];
  }
  if (typeof rawSkills === 'object') {
    const groups = [];
    for (const [cat, vals] of Object.entries(rawSkills)) {
      if (!Array.isArray(vals)) continue;
      const label = cat.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      const items = vals.filter(keepItem).map(mapItem).filter(Boolean);
      if (items.length > 0 || (preserveUnconfirmed && /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(label))) {
        groups.push({ category: label, items });
      }
    }
    return groups;
  }
  return [];
}

function buildContactFromDossier(dossier = {}) {
  const c = (dossier && dossier.candidate) || {};
  const safe = (v, statusKey) => {
    if (c.pendingConfirmation === true) return '';
    if (statusKey && c[statusKey] !== undefined && String(c[statusKey]).trim().toUpperCase() !== 'VERIFIED') return '';
    const s = String(v || '').trim();
    return /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s) ? '' : s;
  };
  return {
    phone: safe(c.phone, 'phoneStatus'),
    email: safe(c.email, 'emailStatus'),
    location: safe(c.location, 'locationStatus'),
    linkedin: safe(c.linkedin || c.linkedIn || c.linkedinUrl, 'linkedinStatus'),
    website: safe(c.website || c.portfolio, 'websiteStatus')
  };
}

function normalizeTailoredCvDocument(input, dossier = null, options = {}) {
  if (!input || typeof input !== 'object') return null;
  const isAr = options.language === 'ar' || input.language === 'ar' || input.template === 'arabic-rtl';
  const preserve = options.preserveUnconfirmed === true;
  const isObjUnconf = (obj) => Boolean(obj && typeof obj === 'object' && (
    obj.pendingConfirmation === true ||
    (obj.status !== undefined && String(obj.status === null ? '' : obj.status).trim().toUpperCase() !== 'VERIFIED')
  ));
  const isStatusBlocked = (obj, ...keys) => Boolean(
    obj && typeof obj === 'object' && (
      obj.pendingConfirmation === true ||
      keys.some(k => obj[k] !== undefined && String(obj[k] === null ? '' : obj[k]).trim().toUpperCase() !== 'VERIFIED')
    )
  );
  const cand = input.candidate || {};
  const dCand = (dossier && dossier.candidate) || {};
  const rawContact = (cand.contact && typeof cand.contact === 'object')
    ? cand.contact
    : (dossier ? buildContactFromDossier(dossier) : {});
  const contact = preserve
    ? { ...rawContact }
    : Object.fromEntries(
        Object.entries(rawContact).filter(([k, v]) => {
          if (k.endsWith('Status') || k === 'pendingConfirmation') return false;
          if (rawContact.pendingConfirmation === true || cand.pendingConfirmation === true) return false;
          if (isStatusBlocked(rawContact, `${k}Status`) || isStatusBlocked(cand, `${k}Status`)) return false;
          return !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(v || ''));
        })
      );

  const experience = Array.isArray(input.experience)
    ? input.experience
        .filter(exp => preserve || (exp && !isObjUnconf(exp)))
        .map(exp => ({
          employerId: exp.employerId || null,
          employer: String(exp.employer || exp.company || exp.name || '').trim(),
          title: String(exp.title || exp.role || '').trim(),
          location: String(exp.location || '').trim(),
          startDate: formatDatePart(exp.startDate || exp.startYear || '', isAr),
          endDate: (exp.endDate !== undefined && exp.endDate !== null && String(exp.endDate).trim() !== '')
            ? formatDatePart(exp.endDate, isAr)
            : (exp.endYear ? formatDatePart(exp.endYear, isAr) : (exp.isCurrent ? (isAr ? 'حتى الآن' : 'Present') : '')),
          isCurrent: Boolean(exp.isCurrent),
          ...(preserve && exp && exp.pendingConfirmation === true ? { pendingConfirmation: true } : {}),
          ...(preserve && exp && exp.status !== undefined ? { status: exp.status } : {}),
          bullets: (Array.isArray(exp.bullets) ? exp.bullets : [])
            .filter(b => preserve || !isObjUnconf(b))
            .map(b => {
              if (typeof b === 'string') {
                return { text: b.trim(), claimIds: extractInlineClaimIds(b), jdReqIds: [] };
              }
              const txt = String((b && b.text) || '').trim();
              const cids = Array.isArray(b && b.claimIds) && b.claimIds.length > 0
                ? b.claimIds.map(bareId).filter(Boolean)
                : extractInlineClaimIds(txt);
              return {
                text: txt,
                claimIds: [...new Set(cids)],
                jdReqIds: Array.isArray(b && b.jdReqIds) ? b.jdReqIds.map(String) : [],
                ...(preserve && b && b.pendingConfirmation === true ? { pendingConfirmation: true } : {}),
                ...(preserve && b && b.status !== undefined ? { status: b.status } : {})
              };
            }).filter(b => b.text.length > 0)
        }))
    : [];

  const summaryObj = (input.summary && typeof input.summary === 'object')
    ? {
        text: (!preserve && isObjUnconf(input.summary))
          ? ''
          : String(input.summary.text || '').trim(),
        claimIds: (!preserve && isObjUnconf(input.summary))
          ? []
          : (Array.isArray(input.summary.claimIds)
              ? [...new Set(input.summary.claimIds.map(bareId).filter(Boolean))]
              : extractInlineClaimIds(input.summary.text || '')),
        ...(preserve && input.summary.pendingConfirmation === true ? { pendingConfirmation: true } : {}),
        ...(preserve && input.summary.status !== undefined ? { status: input.summary.status } : {})
      }
    : {
        text: String(input.summary || '').trim(),
        claimIds: extractInlineClaimIds(input.summary || '')
      };

  const rawSkillGroups = normalizeSkillGroups(input.skillGroups || input.skills, {
    preserveUnconfirmed: preserve
  });
  const normInputSq = resolveSkillQuarantine(input);
  const normDossierSq = resolveSkillQuarantine(dossier || {});
  const skillGroups = preserve
    ? rawSkillGroups
    : (normInputSq.allBlocked || normDossierSq.allBlocked
      ? []
      : rawSkillGroups
          .map(g => {
            const catNorm = String(g.category || '').normalize('NFKC').trim();
            const catParts = [catNorm, ...catNorm.split(/(?:[,|/;•·&]+|\s+\+\s+|(?<=[A-Za-z0-9])\+(?=[A-Za-z0-9]))/)].map(p => p.trim()).filter(Boolean);
            if (
              normInputSq.containsQuarantinedSkill(g.category) ||
              normDossierSq.containsQuarantinedSkill(g.category) ||
              catParts.some(p => normInputSq.isSkillExplicitlyQuarantined(p) || normDossierSq.isSkillExplicitlyQuarantined(p))
            ) return null;
            const items = g.items.filter(it => (
              normInputSq.isSkillItemAllowed(it) &&
              normDossierSq.isSkillItemAllowed(it) &&
              !normInputSq.containsQuarantinedSkill(normInputSq.getSkillName(it)) &&
              !normDossierSq.containsQuarantinedSkill(normDossierSq.getSkillName(it))
            ));
            return items.length > 0 ? { ...g, items } : null;
          })
          .filter(Boolean));
  const education = Array.isArray(input.education)
    ? input.education.map(e => {
        if (typeof e === 'string') {
          const s = e.trim();
          return (!preserve && /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s)) ? '' : s;
        }
        const txt = [e.degree, e.institution, e.year].filter(Boolean).join(', ');
        const hasMark = hasConfirmMarker(e);
        if (!preserve) return (!isConfirmedRecord(e) || hasMark) ? '' : txt;
        return ((!isConfirmedRecord(e) || hasMark) && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(txt)) ? `${txt} [CONFIRM]` : txt;
      }).filter(Boolean)
    : [];
  const certifications = Array.isArray(input.certifications)
    ? input.certifications.map(e => {
        if (typeof e === 'string') {
          const s = e.trim();
          return (!preserve && /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s)) ? '' : s;
        }
        const txt = [e.name, e.issuer, e.year].filter(Boolean).join(', ');
        const hasMark = hasConfirmMarker(e);
        if (!preserve) return (!isConfirmedRecord(e) || hasMark) ? '' : txt;
        return ((!isConfirmedRecord(e) || hasMark) && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(txt)) ? `${txt} [CONFIRM]` : txt;
      }).filter(Boolean)
    : [];

  const headlineBlocked = isStatusBlocked(cand, 'headlineStatus', 'titleStatus', 'currentTitleStatus', 'labelStatus');
  const nameBlocked = isStatusBlocked(cand, 'nameStatus') || isStatusBlocked(dCand, 'nameStatus');
  const rawCandName = String(cand.name || '').trim() || String(dCand.name || '').trim();
  const safeCandName = (!preserve && (nameBlocked || /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(rawCandName))) ? '' : rawCandName;
  const rawCandHeadline = (headlineBlocked && !cand.headline && !cand.title)
    ? ''
    : String(cand.headline || cand.title || (headlineBlocked ? '' : getVerifiedCurrentTitle(dCand)) || '').trim();
  const safeCandHeadline = (!preserve && (headlineBlocked || /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(rawCandHeadline))) ? '' : rawCandHeadline;

  const preservedCandStatus = {};
  if (preserve) {
    for (const k of ['pendingConfirmation', 'nameStatus', 'headlineStatus', 'titleStatus', 'currentTitleStatus', 'labelStatus', 'emailStatus', 'phoneStatus', 'locationStatus', 'linkedinStatus', 'websiteStatus', 'skillsPendingConfirmation', 'skillsStatus']) {
      if (cand[k] !== undefined) preservedCandStatus[k] = cand[k];
    }
  }

  return {
    schemaVersion: CV_DOC_SCHEMA_VERSION,
    jobId: input.jobId || options.jobId || null,
    language: isAr ? 'ar' : (input.language || options.language || 'en'),
    template: input.template || options.template || 'auto',
    pageSize: input.pageSize || options.pageSize || null,
    statedPageLimit: input.statedPageLimit ?? options.statedPageLimit ?? null,
    destination: input.destination || options.destination || null,
    market: input.market || options.market || null,
    roleFamily: input.roleFamily || options.roleFamily || 'general',
    ...(preserve && input.skillsPendingConfirmation !== undefined ? { skillsPendingConfirmation: input.skillsPendingConfirmation } : {}),
    ...(preserve && input.skillsStatus !== undefined ? { skillsStatus: input.skillsStatus } : {}),
    candidate: {
      name: safeCandName,
      headline: safeCandHeadline,
      contact,
      ...preservedCandStatus
    },
    summary: summaryObj,
    experience,
    skillGroups,
    education,
    certifications,
    evidenceMatrix: Array.isArray(input.evidenceMatrix) ? input.evidenceMatrix : []
  };
}

/**
 * Parses a tailored markdown/plain CV draft string into a TailoredCvDocument AST,
 * preserving the authored prose, order, and inline [C-xx] bindings verbatim.
 */
function parseDraftTextToCvDocument(draftText, dossier = null, options = {}) {
  const raw = String(draftText || '').replace(/\r\n/g, '\n').trim();
  const isAr = options.language === 'ar' || options.template === 'arabic-rtl';
  const lines = raw.split('\n').map(l => l.trim());
  const dCand = (dossier && dossier.candidate) || {};

  const doc = {
    schemaVersion: CV_DOC_SCHEMA_VERSION,
    jobId: options.jobId || null,
    language: isAr ? 'ar' : 'en',
    template: options.template || 'auto',
    pageSize: options.pageSize || null,
    statedPageLimit: options.statedPageLimit ?? null,
    destination: options.destination || null,
    market: options.market || null,
    roleFamily: options.roleFamily || 'general',
    candidate: {
      name: String(dCand.name || '').trim(),
      headline: '',
      contact: dossier ? buildContactFromDossier(dossier) : {}
    },
    summary: { text: '', claimIds: [] },
    experience: [],
    skillGroups: [],
    education: [],
    certifications: [],
    evidenceMatrix: []
  };

  let section = 'header';
  let currentExp = null;
  let lastExpPrefilledDates = false;
  let lastExpPrefilledLocation = false;
  const summaryLines = [];

  const classifyHeading = (clean) => {
    const low = clean.toLowerCase();
    if (/^(?:summary|professional summary|executive summary|profile|الملخص|الملخص المهني|نبذة)$/i.test(low)) return 'summary';
    if (/^(?:experience|work experience|professional experience|employment|career history|الخبرات|الخبرة العملية|الخبرات المهنية)$/i.test(low)) return 'experience';
    if (/^(?:skills|technical skills|core competencies|competencies|المهارات|الكفاءات)$/i.test(low)) return 'skills';
    if (/^(?:education|academic background|التعليم|المؤهلات)$/i.test(low)) return 'education';
    if (/^(?:certifications|certificates|licenses|الشهادات|الاعتمادات)$/i.test(low)) return 'certifications';
    return null;
  };

  const matchEmployer = (text) => {
    if (!dossier || !Array.isArray(dossier.employers)) return null;
    const low = text.toLowerCase();
    return dossier.employers.find(e => e && e.name && low.includes(String(e.name).toLowerCase())) || null;
  };

  for (const line of lines) {
    if (!line) continue;
    const headingCandidate = line.replace(/^#{1,3}\s*/, '').replace(/:$/, '').trim();
    const detected = classifyHeading(headingCandidate);
    if (detected && (line.startsWith('#') || headingCandidate === headingCandidate.toUpperCase() || /^(?:summary|professional summary|experience|work experience|skills|education|certifications|الملخص|الخبرات|المهارات|التعليم|الشهادات)/i.test(headingCandidate))) {
      section = detected;
      currentExp = null;
      lastExpPrefilledDates = false;
      lastExpPrefilledLocation = false;
      continue;
    }

    if (section === 'header') {
      const clean = line.replace(/^#+\s*/, '').trim();
      const stripped = stripTagsText(clean);
      if (!doc.candidate.name && !clean.includes('@')) {
        doc.candidate.name = stripped;
      } else if (doc.candidate.name && stripped.toLowerCase() === doc.candidate.name.toLowerCase()) {
        // Candidate name line repeated verbatim (pre-filled from dossier) — do not copy into headline
      } else if (!doc.candidate.headline && !clean.includes('@') && !/\+?\d[\d\s-]{7,}/.test(clean)) {
        doc.candidate.headline = stripped;
      }
      continue;
    }

    if (section === 'summary') {
      const clean = line.replace(/^summary:\s*/i, '').trim();
      summaryLines.push(clean);
      continue;
    }

    if (section === 'experience') {
      const isBullet = /^[-*•▪]\s+/.test(line);
      if (isBullet) {
        const bulletText = line.replace(/^[-*•▪]\s+/, '').trim();
        lastExpPrefilledDates = false;
        lastExpPrefilledLocation = false;
        if (!currentExp) {
          currentExp = { employerId: null, employer: '', title: '', location: '', startDate: '', endDate: '', isCurrent: false, bullets: [] };
          doc.experience.push(currentExp);
        }
        currentExp.bullets.push({
          text: bulletText,
          claimIds: extractInlineClaimIds(bulletText),
          jdReqIds: []
        });
      } else {
        // Role header line: "Title | Company | Location | Date Range" or "Title, Company (Dates)"
        const cleanHeader = line.replace(/^#{2,4}\s*/, '').replace(/\*\*/g, '').trim();
        const CURRENT_AR_RE = /(?<![\p{L}])(?:حتى\s+[اأآ]?ل[اآ]?ن|ال[اآ]?ن|مستمر(?:ة)?|حالي(?:ا|اً|ًا)?)(?![\p{L}])/iu;
        const looksLikeDatePart = (seg) => {
          const norm = normalizeDigits(seg).trim();
          if (!norm) return false;
          return /(?:19|20)\d{2}/.test(norm)
            || /\b\d{1,2}[\/\-.]\d{2}\b/.test(norm)
            || /'\d{2}\b|’\d{2}\b/.test(norm)
            || /\b(?:present|current|now|ongoing|to\s+date|till\s+date|today)\b/i.test(norm)
            || CURRENT_AR_RE.test(norm);
        };
        const splitDateRange = (seg) => {
          const spaced = seg.split(/\s+[-–—]\s+|\s*[–—]\s*|\s+to\s+|\s+إلى\s+/i).map(s => s.trim()).filter(Boolean);
          if (spaced.length > 2) return [spaced[0], spaced.slice(1).join(' - ')];
          if (spaced.length === 2) return spaced;
          const compact = seg.split(/(?<=\b(?:19|20)\d{2})\s*-\s*(?=(?:19|20)\d{2}|[A-Za-z\u0600-\u06FF\[])/).map(s => s.trim()).filter(Boolean);
          if (compact.length > 2) return [compact[0], compact.slice(1).join(' - ')];
          if (compact.length === 2) return compact;
          return [seg.trim()];
        };
        const isMetaOnly = currentExp && currentExp.bullets.length === 0 && (!currentExp.startDate || lastExpPrefilledDates) &&
          looksLikeDatePart(cleanHeader) &&
          !matchEmployer(cleanHeader);
        if (isMetaOnly) {
          lastExpPrefilledDates = false;
          const hadPriorConfirm = /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(`${currentExp.location} ${currentExp.startDate} ${currentExp.endDate}`);
          let metaConfirm = false;
          const dateParts = cleanHeader.split(/\s*[|·]\s*/).filter(Boolean);
          for (const part of dateParts) {
            if (looksLikeDatePart(part)) {
              const range = splitDateRange(part);
              currentExp.startDate = (range[0] || '').trim();
              currentExp.endDate = (range[1] || '').trim();
              currentExp.isCurrent = /^(?:present|current|now|ongoing|to\s+date|till\s+date|today|حتى\s+[اأآ]?ل[اآ]?ن|ال[اآ]?ن|مستمر(?:ة)?|حالي(?:ا|اً|ًا)?)$/iu.test(currentExp.endDate);
            } else if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(part)) {
              metaConfirm = true;
            } else if (!currentExp.location || lastExpPrefilledLocation) {
              currentExp.location = part.trim();
              lastExpPrefilledLocation = false;
            }
          }
          if ((metaConfirm || hadPriorConfirm) && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(`${currentExp.location} ${currentExp.startDate} ${currentExp.endDate}`)) {
            currentExp.endDate = currentExp.endDate ? `${currentExp.endDate} [CONFIRM]` : '[CONFIRM]';
          }
          continue;
        }

        const matchedEmp = matchEmployer(cleanHeader);
        const parts = (
          cleanHeader.includes('|')
            ? cleanHeader.split(/\s*\|\s*/)
            : cleanHeader.includes('—')
              ? cleanHeader.split(/\s*—\s*/)
              : cleanHeader.split(/\s*–\s*/)
        ).map(p => p.trim()).filter(Boolean);
        let title = parts[0] || cleanHeader;
        let employer = matchedEmp ? matchedEmp.name : (parts[1] || '');
        let location = '';
        let startDate = '';
        let endDate = '';
        let isCurrent = false;
        let hasExtraConfirm = /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(cleanHeader);

        if (!employer && cleanHeader.includes(',')) {
          const commaParts = cleanHeader.split(',').map(p => p.trim());
          title = commaParts[0] || title;
          employer = commaParts[1] || '';
        }
        for (const p of parts.slice(2)) {
          if (looksLikeDatePart(p)) {
            const range = splitDateRange(p);
            if (!startDate) {
              startDate = (range[0] || '').trim();
              endDate = (range[1] || '').trim();
            } else if (!endDate && range.length === 1) {
              endDate = (range[0] || '').trim();
            } else {
              startDate = (range[0] || '').trim();
              endDate = (range[1] || '').trim();
            }
            isCurrent = /^(?:present|current|now|ongoing|to\s+date|till\s+date|today|حتى\s+[اأآ]?ل[اآ]?ن|ال[اآ]?ن|مستمر(?:ة)?|حالي(?:ا|اً|ًا)?)$/iu.test(endDate);
          } else if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(p)) {
            hasExtraConfirm = true;
          } else if (!location) {
            location = p;
          }
        }
        lastExpPrefilledDates = !startDate && Boolean(matchedEmp);
        lastExpPrefilledLocation = !location && Boolean(matchedEmp && matchedEmp.location);
        if (!startDate && matchedEmp) {
          startDate = formatDatePart(matchedEmp.startDate || matchedEmp.startYear || '', isAr);
          isCurrent = Boolean(matchedEmp.isCurrent);
          endDate = isCurrent ? (isAr ? 'حتى الآن' : 'Present') : formatDatePart(matchedEmp.endDate || matchedEmp.endYear || '', isAr);
          if (!location && matchedEmp.location) location = String(matchedEmp.location);
        }
        if (hasExtraConfirm && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(`${title} ${employer} ${location} ${startDate} ${endDate}`)) {
          endDate = endDate ? `${endDate} [CONFIRM]` : '[CONFIRM]';
        }
        currentExp = {
          employerId: matchedEmp ? matchedEmp.id : null,
          employer: stripTagsText(employer),
          title: stripTagsText(title),
          location: stripTagsText(location),
          startDate,
          endDate,
          isCurrent,
          bullets: []
        };
        doc.experience.push(currentExp);
      }
      continue;
    }

    if (section === 'skills') {
      const cleanSkill = line.replace(/^[-*•]\s+/, '').trim();
      const colonIdx = cleanSkill.indexOf(':');
      if (colonIdx > 0 && colonIdx < 40) {
        const category = stripTagsText(cleanSkill.slice(0, colonIdx));
        const items = cleanSkill.slice(colonIdx + 1).split(/[,،;·]/).map(s => stripTagsText(s)).filter(Boolean);
        if (items.length > 0) doc.skillGroups.push({ category, items });
      } else {
        const items = cleanSkill.split(/[,،;·]/).map(s => stripTagsText(s)).filter(Boolean);
        if (items.length > 0) {
          if (doc.skillGroups.length === 0) doc.skillGroups.push({ category: isAr ? 'المهارات الأساسية' : 'Core Skills', items });
          else doc.skillGroups[0].items.push(...items);
        }
      }
      continue;
    }

    if (section === 'education') {
      doc.education.push(stripTagsText(line.replace(/^[-*•]\s+/, '')));
      continue;
    }

    if (section === 'certifications') {
      doc.certifications.push(stripTagsText(line.replace(/^[-*•]\s+/, '')));
    }
  }

  if (summaryLines.length > 0) {
    const combined = summaryLines.join(' ');
    doc.summary = { text: combined, claimIds: extractInlineClaimIds(combined) };
  }

  return doc;
}

/**
 * Produces a render-clean copy of a TailoredCvDocument with verified internal
 * [C-xx] / [CLM-xxx] markers stripped strictly at export time.
 * [CONFIRM] markers are NEVER stripped.
 */
function stripClaimTagsForRender(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  return {
    ...doc,
    candidate: {
      ...(doc.candidate || {}),
      name: stripTagsText(doc.candidate && doc.candidate.name),
      headline: stripTagsText(doc.candidate && doc.candidate.headline)
    },
    summary: {
      ...(doc.summary || {}),
      text: stripTagsText(doc.summary && doc.summary.text)
    },
    experience: (doc.experience || []).map(exp => ({
      ...exp,
      employer: stripTagsText(exp.employer),
      title: stripTagsText(exp.title),
      location: stripTagsText(exp.location),
      bullets: (exp.bullets || []).map(b => ({
        ...b,
        text: stripTagsText(b.text)
      }))
    })),
    skillGroups: (doc.skillGroups || []).map(g => ({
      category: stripTagsText(g.category),
      items: (g.items || []).map(stripTagsText).filter(Boolean)
    })).filter(g => g.items.length > 0),
    education: (doc.education || []).map(stripTagsText).filter(Boolean),
    certifications: (doc.certifications || []).map(stripTagsText).filter(Boolean)
  };
}

function collectDocumentClaimIds(doc) {
  const ids = new Set();
  if (!doc || typeof doc !== 'object') return [];
  if (doc.summary && Array.isArray(doc.summary.claimIds)) {
    doc.summary.claimIds.forEach(id => ids.add(bareId(id)));
  }
  for (const exp of (doc.experience || [])) {
    for (const b of (exp.bullets || [])) {
      (b.claimIds || []).forEach(id => ids.add(bareId(id)));
      extractInlineClaimIds(b.text).forEach(id => ids.add(id));
    }
  }
  return [...ids].filter(Boolean);
}

const UNIT_CANON = Object.freeze({
  '%': '%', percent: '%', pct: '%',
  day: 'days', days: 'days',
  week: 'weeks', weeks: 'weeks',
  month: 'months', months: 'months',
  year: 'years', years: 'years', yr: 'years', yrs: 'years',
  hour: 'hours', hours: 'hours', hr: 'hours', hrs: 'hours',
  ms: 'ms', millisecond: 'ms', milliseconds: 'ms',
  s: 'seconds', sec: 'seconds', secs: 'seconds', second: 'seconds', seconds: 'seconds',
  k: 'k', m: 'm', b: 'b',
  usd: 'usd', sar: 'sar', eur: 'eur', gbp: 'gbp', aed: 'aed',
  engineer: 'engineers', engineers: 'engineers',
  user: 'users', users: 'users',
  client: 'clients', clients: 'clients',
  rps: 'rps'
});

function extractNumberUnitPairs(text) {
  const pairs = new Map();
  const re = /(\d[\d,]*(?:\.\d+)?)\s*(%|percent|pct|days?|weeks?|months?|years?|yrs?|hours?|hrs?|milliseconds?|ms|seconds?|secs?|engineers?|users?|clients?|rps|usd|sar|eur|gbp|aed|[kmb]\b)/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const num = m[1].replace(/,/g, '');
    const rawUnit = m[2].toLowerCase();
    const unit = UNIT_CANON[rawUnit] || rawUnit;
    if (!pairs.has(num)) pairs.set(num, new Set());
    pairs.get(num).add(unit);
  }
  return pairs;
}

function extractYears(str) {
  const norm = normalizeDigits(str);
  const years = [...norm.matchAll(/\b((?:19|20)\d{2})\b/g)].map(m => Number(m[1]));
  for (const m of norm.matchAll(/(?:^|[\s\-\/–—])['’](\d{2})\b/g)) {
    const yy = Number(m[1]);
    years.push(yy <= 49 ? 2000 + yy : 1900 + yy);
  }
  return years;
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeNameForMatch(s) {
  return String(s || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Deterministic per-bullet and field-level claim verification for a TailoredCvDocument.
 * Checks:
 *  - Every cited [C-xx] exists and is VERIFIED + allowed by visibility policy
 *  - No inline [CONFIRM] markers remain anywhere in the AST
 *  - Scope-verb inflation & metric unit equality ("20%" != "20 days")
 *  - Employer, title, dates, and claim-to-employer binding
 *  - Candidate name, headline, skills, education, and certifications grounded in verified dossier records
 */
const STRICT_MONTH_MAP = {
  jan: 1, january: 1, يناير: 1,
  feb: 2, february: 2, فبراير: 2,
  mar: 3, march: 3, مارس: 3,
  apr: 4, april: 4, أبريل: 4, ابريل: 4,
  may: 5, مايو: 5,
  jun: 6, june: 6, يونيو: 6,
  jul: 7, july: 7, يوليو: 7,
  aug: 8, august: 8, أغسطس: 8, اغسطس: 8,
  sep: 9, sept: 9, september: 9, سبتمبر: 9,
  oct: 10, october: 10, أكتوبر: 10, اكتوبر: 10,
  nov: 11, november: 11, نوفمبر: 11,
  dec: 12, december: 12, ديسمبر: 12
};

function parseStrictDateField(rawStr, allowCurrent = false) {
  const s = normalizeDigits(rawStr).trim();
  if (!s) return { empty: true, ok: true, year: null, month: null, isCurrent: false };
  if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s)) return { empty: false, ok: false, year: null, month: null, isCurrent: false };
  if (allowCurrent && /^(?:present|current|now|ongoing|to\s+date|till\s+date|today|حتى\s+[اأآ]?ل[اآ]?ن|ال[اآ]?ن|مستمر(?:ة)?|حالي(?:ا|اً|ًا)?)$/iu.test(s)) {
    return { empty: false, ok: true, year: null, month: null, isCurrent: true };
  }
  let m;
  if ((m = s.match(/^((?:19|20)\d{2})$/))) {
    return { empty: false, ok: true, year: Number(m[1]), month: null, isCurrent: false };
  }
  if ((m = s.match(/^((?:19|20)\d{2})-(0[1-9]|1[0-2])(?:-(\d{2}))?$/))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (m[3] !== undefined && !isValidCalendarYmd(y, mo, Number(m[3]))) {
      return { empty: false, ok: false, year: null, month: null, isCurrent: false };
    }
    return { empty: false, ok: true, year: y, month: mo, isCurrent: false };
  }
  if ((m = s.match(/^(0?[1-9]|1[0-2])[\/\-.]((?:19|20)\d{2})$/))) {
    return { empty: false, ok: true, year: Number(m[2]), month: Number(m[1]), isCurrent: false };
  }
  if ((m = s.match(/^([\p{L}]+)\.?[\s,.\-]+((?:19|20)\d{2})$/u))) {
    const mon = STRICT_MONTH_MAP[m[1].toLowerCase()];
    if (mon) return { empty: false, ok: true, year: Number(m[2]), month: mon, isCurrent: false };
  }
  if ((m = s.match(/^((?:19|20)\d{2})[\s,.\-]+([\p{L}]+)\.?$/u))) {
    const mon = STRICT_MONTH_MAP[m[2].toLowerCase()];
    if (mon) return { empty: false, ok: true, year: Number(m[1]), month: mon, isCurrent: false };
  }
  return { empty: false, ok: false, year: null, month: null, isCurrent: false };
}

function extractMonths(str) {
  const norm = normalizeDigits(str);
  const out = [];
  for (const m of norm.matchAll(/\b(?:19|20)\d{2}-(0[1-9]|1[0-2])(?:\b|-\d{2}\b)/g)) {
    out.push(Number(m[1]));
  }
  for (const m of norm.matchAll(/(?:^|[^\d])(0?[1-9]|1[0-2])[\/\-.](?:19|20)\d{2}\b/g)) {
    out.push(Number(m[1]));
  }
  for (const tok of norm.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (Object.prototype.hasOwnProperty.call(STRICT_MONTH_MAP, tok)) out.push(STRICT_MONTH_MAP[tok]);
  }
  return out;
}

const HEADLINE_RANK_BUCKETS = [
  { name: 'ceo', re: /\b(?:ceo|chief[\s-]+executive(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:ceo|chief[\s-]+executive(?:[\s-]+officer)?)\b/i] },
  { name: 'cto', re: /\b(?:cto|chief[\s-]+technology(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:cto|chief[\s-]+technology(?:[\s-]+officer)?)\b/i] },
  { name: 'cfo', re: /\b(?:cfo|chief[\s-]+financial(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:cfo|chief[\s-]+financial(?:[\s-]+officer)?)\b/i] },
  { name: 'coo', re: /\b(?:coo|chief[\s-]+operating(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:coo|chief[\s-]+operating(?:[\s-]+officer)?)\b/i] },
  { name: 'cio', re: /\b(?:cio|chief[\s-]+information[\s-]+officer)\b/i, allowed: [/\b(?:cio|chief[\s-]+information[\s-]+officer)\b/i] },
  { name: 'ciso', re: /\b(?:ciso|chief[\s-]+information[\s-]+security(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:ciso|chief[\s-]+information[\s-]+security(?:[\s-]+officer)?)\b/i] },
  { name: 'cpo', re: /\b(?:cpo|chief[\s-]+product(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:cpo|chief[\s-]+product(?:[\s-]+officer)?)\b/i] },
  { name: 'cdo', re: /\b(?:cdo|chief[\s-]+data(?:[\s-]+officer)?)\b/i, allowed: [/\b(?:cdo|chief[\s-]+data(?:[\s-]+officer)?)\b/i] },
  { name: 'chief', re: /\bchief\b/i, allowed: [/\bchief\b/i, /\bc[etfoipsd]o\b/i, /\bciso\b/i] },
  { name: 'founder', re: /\b(?:co[\s-]?founder|founder)\b/i, allowed: [/\b(?:co[\s-]?founder|founder)\b/i] },
  { name: 'managing_partner', re: /(?<![\p{L}\p{N}])managing[^\p{L}\p{N}]+partner(?![\p{L}\p{N}])/iu, allowed: [/(?<![\p{L}\p{N}])managing[^\p{L}\p{N}]+partner(?![\p{L}\p{N}])/iu] },
  { name: 'partner', re: /\bpartner\b/i, allowed: [/\bpartner\b/i] },
  { name: 'ar_ceo', re: /(?<![\p{L}\p{N}])(?:الرئيس\s+التنفيذي|رئيس\s+تنفيذي|المدير\s+التنفيذي|مدير\s+تنفيذي)(?![\p{L}\p{N}])/iu, allowed: [/(?<![\p{L}\p{N}])(?:الرئيس\s+التنفيذي|رئيس\s+تنفيذي|المدير\s+التنفيذي|مدير\s+تنفيذي|ceo|chief[\s-]+executive)(?![\p{L}\p{N}])/iu] },
  { name: 'ar_cto', re: /(?<![\p{L}\p{N}])(?:رئيس\s+التقنية|الرئيس\s+التقني|كبير\s+مسؤولي\s+التقنية)(?![\p{L}\p{N}])/iu, allowed: [/(?<![\p{L}\p{N}])(?:رئيس\s+التقنية|الرئيس\s+التقني|كبير\s+مسؤولي\s+التقنية|cto|chief[\s-]+technology)(?![\p{L}\p{N}])/iu] },
  { name: 'ar_vp', re: /(?<![\p{L}\p{N}])نائب\s+(?:الرئيس|رئيس)(?![\p{L}\p{N}])/iu, allowed: [/(?<![\p{L}\p{N}])(?:نائب\s+(?:الرئيس|رئيس)|vp|vice[\s-]+president)(?![\p{L}\p{N}])/iu] },
  { name: 'ar_director', re: /(?<![\p{L}\p{N}])مدير\s+(?:عام|إدارة|تنفيذي)(?![\p{L}\p{N}])/iu, allowed: [/(?<![\p{L}\p{N}])(?:مدير\s+(?:عام|إدارة|تنفيذي)|director|ceo)(?![\p{L}\p{N}])/iu] },
  { name: 'evp', re: /\b(?:evp|executive[\s-]+vice[\s-]+president)\b/i, allowed: [/\b(?:evp|executive[\s-]+vice[\s-]+president)\b/i] },
  { name: 'svp', re: /\b(?:svp|senior[\s-]+vice[\s-]+president)\b/i, allowed: [/\b(?:svp|senior[\s-]+vice[\s-]+president|evp|executive[\s-]+vice[\s-]+president)\b/i] },
  { name: 'vp', re: /\b(?:vp|vice[\s-]+president)\b/i, allowed: [/\b(?:vp|vice[\s-]+president|svp|senior[\s-]+vice[\s-]+president|evp|executive[\s-]+vice[\s-]+president)\b/i] },
  { name: 'president', re: /(?<!vice[\s-]+)\bpresident\b/i, allowed: [/(?<!vice[\s-]+)\bpresident\b/i] },
  { name: 'director', re: /\bdirector\b/i, allowed: [/\bdirector\b/i] },
  { name: 'head', re: /\bhead(?:[\s-]+of)?\b/i, allowed: [/\bhead(?:[\s-]+of)?\b/i] },
  { name: 'manager', re: /\bmanager\b/i, allowed: [/\bmanager\b/i] },
  { name: 'principal', re: /\bprincipal\b/i, allowed: [/\bprincipal\b/i] },
  { name: 'staff', re: /\bstaff\b/i, allowed: [/\bstaff\b/i] },
  { name: 'lead', re: /\blead\b/i, allowed: [/\blead\b/i] },
  { name: 'senior', re: /\bsenior\b/i, allowed: [/\bsenior\b/i] }
];

const CREDENTIAL_TERM_SRC = '(?:phd|dphil|doctorate|mba|msc|bsc|meng|beng|md|jd|ll\\.m\\.?|pmp|pgmp|cfa|cpa|acca|cka|ckad|cks|cissp|cism|cisa|aws\\s+certified|certified|chartered(?:\\s+[a-z]+)?|licensed|registered\\s+nurse|medical\\s+doctor|ts\\/sci(?:\\s+cleared)?|security\\s+clearance|top\\s+secret|clearance|bachelor(?:\'s|s)?\\s+(?:of|in)\\s+(?:business\\s+administration|computer\\s+science|information\\s+technology|data\\s+science|applied\\s+science|fine\\s+arts|public\\s+health|electrical\\s+engineering|mechanical\\s+engineering|civil\\s+engineering|software\\s+engineering|[a-z]+)|bachelor(?:\'s|s)?\\s+degree|master(?:\'s|s)?\\s+(?:of|in)\\s+(?:business\\s+administration|computer\\s+science|information\\s+technology|data\\s+science|applied\\s+science|fine\\s+arts|public\\s+health|public\\s+administration|engineering\\s+management|software\\s+engineering|laws|[a-z]+)|master(?:\'s|s)\\b(?:\\s+[a-z]+)?|master(?:\'s|s)?\\s+degree|(?:bs|ms|ba|ma)\\b(?:\\s+(?:in|of)\\s+[a-z]+|\\s+[a-z]+)|doctor\\s+of\\s+(?:philosophy|medicine|science|engineering|business\\s+administration|business|laws|education|dental\\s+surgery|pharmacy|[a-z]+)|doctoral\\s+degree|postdoctoral|associate(?:\'s|s)?\\s+degree|harvard|stanford|mit|oxford|cambridge|yale|princeton|columbia|berkeley|caltech|wharton|insead|ivy\\s+league)';
const CREDENTIAL_AR_SRC = '(?:دكتوراه|ماجستير|بكالوريوس|زمالة|معتمد(?:ة)?)';
const CREDENTIAL_TERM_RE = new RegExp(`(?<![\\p{L}\\p{N}])${CREDENTIAL_TERM_SRC}(?![\\p{L}\\p{N}])|(?<![\\p{L}])${CREDENTIAL_AR_SRC}(?![\\p{L}])`, 'iu');
const CREDENTIAL_TERM_GLOBAL_RE = new RegExp(`(?<![\\p{L}\\p{N}])${CREDENTIAL_TERM_SRC}(?![\\p{L}\\p{N}])|(?<![\\p{L}])${CREDENTIAL_AR_SRC}(?![\\p{L}])`, 'giu');
const SOLUTIONS_ARCHITECT_RE = /\bsolutions[\s-]+architect\b/i;

const TWO_LETTER_DEG_ONLY_RE = /(?<![\p{L}\p{N}])(?:bs|ms|ba|ma)\b(?:\s+(?:in|of)\s+[a-z]+|\s+[a-z]+)(?![\p{L}\p{N}])/giu;

function foldAcronyms(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/\bPh\.?\s*D\.?(?![A-Za-z])/gi, 'PhD')
    .replace(/\bD\.?\s*Phil\.?(?![A-Za-z])/gi, 'DPhil')
    .replace(/\bM\.?\s*Sc\.?(?![A-Za-z])/gi, 'MSc')
    .replace(/\bB\.?\s*Sc\.?(?![A-Za-z])/gi, 'BSc')
    .replace(/\bM\.?\s*Eng\.?(?![A-Za-z])/gi, 'MEng')
    .replace(/\bB\.?\s*Eng\.?(?![A-Za-z])/gi, 'BEng')
    .replace(/\b([A-Za-z])(?:\.([A-Za-z]))+\.?/g, m => m.replace(/\./g, ''));
}

function allCredentialMatchesIn(text, verifiedCredText) {
  const matches = [...String(text || '').matchAll(CREDENTIAL_TERM_GLOBAL_RE)];
  if (matches.length === 0) return true;
  const hay = String(verifiedCredText || '');
  return matches.every(m => {
    const phrase = m[0].replace(/\s+/g, ' ').trim().toLowerCase();
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}])`, 'iu');
    return re.test(hay);
  });
}

function verifyTailoredCvDocument(doc, dossier, options = {}) {
  const violations = [];
  if (!doc || typeof doc !== 'object') {
    return { passed: false, violations: [{ code: 'INVALID_DOCUMENT', message: 'TailoredCvDocument must be an object.' }], claimsUsed: [] };
  }
  const safeDossier = dossier && typeof dossier === 'object' ? dossier : { candidate: {}, claims: [] };
  const origHash = computeCvDocumentHash(doc);
  // Normalize raw aliases while preserving [CONFIRM] / unconfirmed items for fail-closed verification!
  doc = normalizeTailoredCvDocument(doc, safeDossier, {
    jobId: doc.jobId || options.jobId || null,
    preserveUnconfirmed: true
  });
  const vis = filterVisibleClaims(safeDossier, { allowAsk: options.allowAsk });
  const visibleMap = new Map();
  for (const c of (vis.visible || [])) {
    if (!c || !c.id) continue;
    const confirmed = isConfirmedRecord(c) && !claimHasConfirmMarker(c);
    if (confirmed) visibleMap.set(bareId(c.id), c);
  }
  const rawClaimMap = new Map();
  for (const c of (safeDossier.claims || [])) {
    if (c && c.id) rawClaimMap.set(bareId(c.id), c);
  }

  const confirmedEmployers = Array.isArray(safeDossier.employers)
    ? safeDossier.employers.filter(e => e && isConfirmedRecord(e) && !hasConfirmMarker(e))
    : [];
  const employerById = new Map();
  for (const e of confirmedEmployers) {
    if (e.id) employerById.set(String(e.id), e);
  }
  const verifiedClaimsText = [...visibleMap.values()].map(c => String(c.text || '')).join(' \n ');
  const verifiedClaimsLow = verifiedClaimsText.toLowerCase();

  // Verified skill set (single source of truth matching CareerDossier / DocGenerator / JSON Resume)
  const dCand = safeDossier.candidate || {};
  const sq = resolveSkillQuarantine(safeDossier);
  const docSq = resolveSkillQuarantine(doc);
  const isQuarantinedAny = (nm) => sq.isSkillExplicitlyQuarantined(nm) || docSq.isSkillExplicitlyQuarantined(nm);
  const dossierSkillItems = (sq.allBlocked || docSq.allBlocked)
    ? []
    : (Array.isArray(safeDossier.skills) ? safeDossier.skills : Object.values(safeDossier.skills || {}).flat());
  const verifiedSkillSet = new Set(
    dossierSkillItems
      .filter(s => sq.isSkillItemAllowed(s) && docSq.isSkillItemAllowed(s))
      .map(s => sq.getSkillName(s).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase())
      .filter(Boolean)
  );
  const isClaimMentionPositive = (termLow) => {
    const isLanguage = termLow === 'c' || termLow === 'go';
    const tokRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(termLow)}(?![\\p{L}\\p{N}+#])`, 'giu');
    return [...visibleMap.values()].some(clm => {
      const clauses = String(clm.text || '').replace(/[\u2018\u2019\u02BC]/g, "'").split(/\.(?=\s|$)|[;!?\n]+/); // keeps Node.js and .NET whole
      return clauses.some(clause => {
        if (isLanguage) return provesLanguageInClause(termLow, clause);
        let m;
        tokRe.lastIndex = 0;
        while ((m = tokRe.exec(clause)) !== null) {
          if (!isToolMentionNegated(clause, m.index, m[0].length)) return true;
        }
        return false;
      });
    });
  };

  // Candidate name & status check (blocks post-nominal credential injection, unconfirmed flags, and arbitrary names)
  const docCand = (doc.candidate && typeof doc.candidate === 'object') ? doc.candidate : {};
  const isCandStatusBad = (obj, ...keys) => Boolean(
    obj && typeof obj === 'object' && (
      obj.pendingConfirmation === true ||
      keys.some(k => obj[k] !== undefined && String(obj[k] === null ? '' : obj[k]).trim().toUpperCase() !== 'VERIFIED')
    )
  );
  const verifiedContact = buildContactFromDossier(safeDossier);
  const candName = String(docCand.name || '').trim();
  if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(candName)) {
    violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'candidate.name', message: 'Unresolved [CONFIRM] marker in candidate name' });
  } else if (candName) {
    if (isCandStatusBad(docCand, 'nameStatus') || isCandStatusBad(dCand, 'nameStatus')) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'candidate.name', message: 'Candidate name has unconfirmed status or pendingConfirmation flag' });
    } else if (!dCand.name || !String(dCand.name).trim() || normalizeNameForMatch(candName) !== normalizeNameForMatch(dCand.name)) {
      violations.push({
        code: 'UNVERIFIED_NAME',
        location: 'candidate.name',
        message: `Candidate name "${candName}" does not match verified dossier name "${String(dCand.name || '').trim()}"`
      });
    }
  }
  const rawDocHeadline = String(docCand.headline || '').trim();
  if (rawDocHeadline && isCandStatusBad(docCand, 'headlineStatus', 'titleStatus', 'currentTitleStatus', 'labelStatus')) {
    violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'candidate.headline', message: 'Candidate headline has unconfirmed status or pendingConfirmation flag' });
  }

  // Contact field grounding (blocks injected credentials/metrics & unconfirmed status flags in candidate.contact.*)
  const docContact = (docCand.contact && typeof docCand.contact === 'object') ? docCand.contact : {};
  for (const key of ['email', 'phone', 'location', 'linkedin', 'website']) {
    const rawVal = docContact[key];
    if (rawVal === undefined || rawVal === null) continue;
    const val = String(rawVal).trim();
    if (!val) continue;
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(val)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `candidate.contact.${key}`, message: `Unresolved [CONFIRM] marker in contact ${key}` });
      continue;
    }
    if (isCandStatusBad(docContact, `${key}Status`) || isCandStatusBad(docCand, `${key}Status`) || isCandStatusBad(dCand, `${key}Status`)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `candidate.contact.${key}`, message: `Contact ${key} has unconfirmed status or pendingConfirmation flag` });
      continue;
    }
    const verVal = String(verifiedContact[key] || '').trim();
    const normMatch = key === 'phone'
      ? (/^[\d\s+().-]+$/.test(normalizeDigits(val)) && normalizeDigits(val).replace(/\D/g, '') === normalizeDigits(verVal).replace(/\D/g, ''))
      : normalizeNameForMatch(val) === normalizeNameForMatch(verVal);
    if (!verVal || !normMatch) {
      violations.push({
        code: 'UNVERIFIED_CONTACT',
        location: `candidate.contact.${key}`,
        message: `Contact ${key} "${val}" does not match verified dossier contact`
      });
    }
  }

  // Confirmed credentials text built early so headline/category/skill credential checks never consult claim prose.
  const confirmedDegrees = Array.isArray(safeDossier.degrees)
    ? safeDossier.degrees.filter(d => d && isConfirmedRecord(d) && !hasConfirmMarker(d))
    : [];
  const confirmedCerts = Array.isArray(safeDossier.certifications)
    ? safeDossier.certifications.filter(c => c && !hasConfirmMarker(c) && (typeof c === 'string' || isConfirmedRecord(c)))
    : [];
  const confirmedCredRecords = [
    ...confirmedDegrees.map(d => ({
      main: foldAcronyms(String(d.degree || '')).replace(/\s+/g, ' ').trim().toLowerCase(),
      institution: foldAcronyms(String(d.institution || '')).replace(/\s+/g, ' ').trim().toLowerCase(),
      full: foldAcronyms(`${d.degree || ''} ${d.institution || ''}`).replace(/\s+/g, ' ').trim().toLowerCase()
    })),
    ...confirmedCerts.map(c => ({
      main: foldAcronyms(typeof c === 'string' ? c : String(c.name || '')).replace(/\s+/g, ' ').trim().toLowerCase(),
      institution: foldAcronyms(typeof c === 'string' ? '' : String(c.issuer || '')).replace(/\s+/g, ' ').trim().toLowerCase(),
      full: foldAcronyms(typeof c === 'string' ? c : `${c.name || ''} ${c.issuer || ''}`).replace(/\s+/g, ' ').trim().toLowerCase()
    }))
  ].filter(r => r.main || r.institution);
  const verifiedCredText = confirmedCredRecords.map(r => r.full).join(' ');

  const verifiedCurrentTitle = getVerifiedCurrentTitle(dCand);
  const verifiedTitleList = [
    verifiedCurrentTitle,
    ...confirmedEmployers.map(e => String(e.title || ''))
  ].map(s => foldAcronyms(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase()).filter(Boolean);
  const verifiedTitleSources = foldAcronyms([
    verifiedCurrentTitle,
    ...confirmedEmployers.map(e => String(e.title || ''))
  ].filter(Boolean).join(' ')).replace(/[\s\-_]+/g, ' ').toLowerCase();
  const verifiedTitleNorm = verifiedTitleSources.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  const CRED_QUALIFIER_RE = /(?<![\p{L}\p{N}])(?:bachelor|master|doctor|phd|dphil|doctorate|msc|bsc|meng|beng|mba|md|jd|ll\.?m|bs|ms|ba|ma|certified|chartered|licensed|clearance|top\s+secret|registered\s+nurse|medical\s+doctor|ts\/sci|بكالوريوس|ماجستير|دكتوراه|زمالة|معتمد(?:ة)?)(?![\p{L}\p{N}])/iu;
  const CRED_STOP_RE = /^(?:of|in|and|the|for|at|by|to|on|with|from)$/;
  const matchesSingleCredRecord = (textNorm, allowVerifiedTitleRemainder = false) => {
    const raw = String(textNorm || '').trim();
    if (!raw) return true;
    const rawLow = raw.toLowerCase();
    const mustStayInRecord = !allowVerifiedTitleRemainder || CRED_QUALIFIER_RE.test(raw);
    return confirmedCredRecords.some(rec => {
      // Only strip institution/issuer when it appears verbatim as a full phrase (prevents "MIT" from lending "Technology" to a degree major).
      let forMain = rawLow;
      if (rec.institution && rec.institution.length >= 2) {
        const instRe = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(rec.institution)}(?![\\p{L}\\p{N}])`, 'giu');
        forMain = forMain.replace(instRe, ' ');
      }
      const hasMainCred = CREDENTIAL_TERM_RE.test(forMain);
      if (hasMainCred) {
        if (!allCredentialMatchesIn(forMain, rec.main)) return false;
      } else if (!allCredentialMatchesIn(rawLow, rec.institution) && !allCredentialMatchesIn(rawLow, rec.main)) {
        return false;
      }
      const remainder = forMain.replace(CREDENTIAL_TERM_GLOBAL_RE, ' ');
      const remTokens = remainder.split(/[^\p{L}\p{N}+#]+/u).filter(t => (t.length >= 2 || /^[ivx1-9]$/i.test(t)) && !CRED_STOP_RE.test(t));
      return remTokens.every(t => {
        const tokRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(t)}(?![\\p{L}\\p{N}+#])`, 'iu');
        if (tokRe.test(rec.main)) return true;
        return !mustStayInRecord && tokRe.test(verifiedTitleNorm);
      });
    });
  };
  const matchesSolArchRecord = (textNorm) => {
    const raw = String(textNorm || '').trim().toLowerCase();
    const tokens = raw.split(/[^\p{L}\p{N}+#]+/u).filter(t => (t.length >= 2 || /^[ivx1-9]$/i.test(t)) && !CRED_STOP_RE.test(t));
    const pool = [...confirmedCredRecords.map(r => r.main), ...verifiedTitleList].filter(Boolean);
    return pool.some(rec => {
      if (!SOLUTIONS_ARCHITECT_RE.test(rec)) return false;
      return tokens.every(t => new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(t)}(?![\\p{L}\\p{N}+#])`, 'iu').test(rec));
    });
  };
  const isVerifiedTwoLetterSkill = (textNorm) => {
    const raw = String(textNorm || '').trim();
    const normLow = raw.toLowerCase();
    if (!normLow || !verifiedSkillSet.has(normLow)) return false;
    TWO_LETTER_DEG_ONLY_RE.lastIndex = 0;
    if (!TWO_LETTER_DEG_ONLY_RE.test(raw)) return false;
    const stripped = raw.replace(TWO_LETTER_DEG_ONLY_RE, ' ');
    return !CREDENTIAL_TERM_RE.test(stripped) && !CRED_QUALIFIER_RE.test(stripped);
  };
  const isExactVerifiedTitle = (s) => {
    const norm = foldAcronyms(String(s || '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
    return Boolean(norm) && verifiedTitleList.includes(norm);
  };

  // Headline [CONFIRM], dotted-acronym normalization, rank-bucket, generic Chief...Officer, credential & all-token grounding
  const headline = String((doc.candidate && doc.candidate.headline) || '').trim();
  if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(headline)) {
    violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'candidate.headline', message: 'Unresolved [CONFIRM] marker in headline' });
  } else if (headline) {
    const headlineNorm = foldAcronyms(headline);
    const headlineTokenSources = [
      verifiedTitleSources,
      verifiedCredText,
      ...confirmedEmployers.map(e => String(e.name || '')),
      verifiedClaimsText,
      ...verifiedSkillSet
    ].filter(Boolean).join(' ').toLowerCase();

    if (!headlineTokenSources.trim()) {
      violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" cannot be verified against empty dossier titles/claims` });
    } else {
      let rankEscalated = false;
      for (const bucket of HEADLINE_RANK_BUCKETS) {
        if (bucket.re.test(headlineNorm) && !bucket.allowed.some(re => re.test(verifiedTitleSources))) {
          violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" escalates rank ("${bucket.name}") beyond verified candidate titles` });
          rankEscalated = true;
          break;
        }
      }
      if (!rankEscalated) {
        // Strictly linear O(n) single-pass token scan per segment and per individual verified title
        // (prevents cross-title concatenation like Section Chief + Revenue Officer -> Chief Revenue Officer
        // and cross-delimiter pairing like Revenue Chief, Technology).
        const phraseInTitle = (p) => {
          const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(p)}(?![\\p{L}\\p{N}])`, 'iu');
          return verifiedTitleList.some(t => re.test(t));
        };
        const rawChiefSegs = headlineNorm.split(/[,|;•·—–\n]+/).map(s => s.trim()).filter(Boolean);
        const chiefSegs = [];
        for (let ci = 0; ci < rawChiefSegs.length; ci++) {
          let seg = rawChiefSegs[ci];
          while (ci + 1 < rawChiefSegs.length && (/^chief$/i.test(seg) || /\bchief\s+of$/i.test(seg))) {
            seg = `${seg} ${rawChiefSegs[ci + 1]}`;
            ci++;
          }
          chiefSegs.push(seg);
        }
        for (const cSeg of chiefSegs) {
          if (rankEscalated) break;
          const tokenMatches = [...cSeg.matchAll(/[\p{L}\p{N}]+/gu)];
          let lastChiefPos = -1;
          const checkPendingChief = (pos) => {
            let checkPhrase;
            if (pos + 1 < tokenMatches.length) {
              const nextWord = tokenMatches[pos + 1][0].toLowerCase();
              if (nextWord === 'of' && pos + 2 < tokenMatches.length) {
                checkPhrase = `chief of ${tokenMatches[pos + 2][0].toLowerCase()}`;
              } else {
                checkPhrase = `chief ${nextWord}`;
              }
            } else if (pos > 0) {
              checkPhrase = `${tokenMatches[pos - 1][0].toLowerCase()} chief`;
            } else {
              checkPhrase = 'chief';
            }
            if (!phraseInTitle(checkPhrase)) {
              violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" escalates C-suite title ("${checkPhrase}") beyond verified candidate titles` });
              rankEscalated = true;
            }
          };
          for (let idx = 0; idx < tokenMatches.length; idx++) {
            const w = tokenMatches[idx][0].toLowerCase();
            if (w === 'chief') {
              if (lastChiefPos >= 0) {
                checkPendingChief(lastChiefPos);
                if (rankEscalated) break;
              }
              lastChiefPos = idx;
            } else if (w === 'officer') {
              if (lastChiefPos >= 0) {
                const phrase = tokenMatches.slice(lastChiefPos, idx + 1).map(t => t[0].toLowerCase()).join(' ');
                if (!phraseInTitle(phrase)) {
                  violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" escalates C-suite title ("${phrase}") beyond verified candidate titles` });
                  rankEscalated = true;
                  break;
                }
                lastChiefPos = -1;
              } else if (idx > 0) {
                const offBigram = `${tokenMatches[idx - 1][0].toLowerCase()} officer`;
                if (!phraseInTitle(offBigram)) {
                  violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" escalates C-suite title ("${offBigram}") beyond verified candidate titles` });
                  rankEscalated = true;
                  break;
                }
              }
            }
          }
          if (!rankEscalated && lastChiefPos >= 0) {
            checkPendingChief(lastChiefPos);
          }
        }
      }
      if (!rankEscalated) {
        const rawSegs = headlineNorm.split(/[,|;•·—–\n]+/).map(s => s.trim()).filter(Boolean);
        const empNameNorms = new Set(confirmedEmployers.map(e => String(e.name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).filter(Boolean));
        const ROLE_TITLE_WORD_RE = /\b(?:engineer|developer|architect|manager|director|lead|officer|analyst|scientist|consultant|specialist|coordinator|administrator|executive|president|vp|head|staff|principal|founder|partner|nurse|accountant|electrician|attorney|lawyer|physician|surgeon|pharmacist|therapist|counselor|teacher|professor|instructor|researcher|designer|writer|editor|recruiter|advisor|banker|trader|broker|auditor|controller|technician|operator|planner|buyer)\b/i;
        const BARE_DEG_RE = /^(?:bachelor(?:'s|s)?|master(?:'s|s)?|doctor|phd|dphil|bsc|msc|bs|ms|ba|ma)(?:\s+(?:of|in)(?:\s+[a-z]+){1,3})?$/i;
        const isDistinctTitleSeg = (sNorm) => verifiedTitleList.includes(sNorm) && ROLE_TITLE_WORD_RE.test(sNorm);
        const mergedSegs = [];
        for (let si = 0; si < rawSegs.length; si++) {
          let seg = rawSegs[si];
          while (si + 1 < rawSegs.length) {
            const next = rawSegs[si + 1];
            const segNorm = seg.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
            const nextNorm = next.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
            const danglingPrep = /\b(?:of|in)$/i.test(seg);
            const bareCert = /(?:^|\s)certified$/i.test(seg);
            const isVerifiedRoleNext = isDistinctTitleSeg(nextNorm);
            const isVerifiedRoleCurr = isDistinctTitleSeg(segNorm);
            const bareDegLeft = BARE_DEG_RE.test(seg)
              && !isVerifiedRoleNext
              && !empNameNorms.has(nextNorm)
              && !(CREDENTIAL_TERM_RE.test(next) && matchesSingleCredRecord(next, false));
            const bareDegRight = BARE_DEG_RE.test(next)
              && !isVerifiedRoleCurr
              && !empNameNorms.has(segNorm)
              && !isVerifiedTwoLetterSkill(seg)
              && !TECH_CATALOG.some(t => techMatchesText(t, seg))
              && !(CREDENTIAL_TERM_RE.test(seg) && matchesSingleCredRecord(seg, false));
            if (bareDegRight) {
              seg = `${next} ${seg}`;
              si++;
            } else if (danglingPrep || bareCert || bareDegLeft) {
              seg = `${seg} ${next}`;
              si++;
            } else {
              break;
            }
          }
          mergedSegs.push(seg);
        }
        for (const seg of mergedSegs) {
          const isCredSeg = CREDENTIAL_TERM_RE.test(seg) || CRED_QUALIFIER_RE.test(seg);
          if (isCredSeg && !isExactVerifiedTitle(seg) && !isVerifiedTwoLetterSkill(seg) && !matchesSingleCredRecord(seg, true)) {
            violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" claims credential or discipline not verified in a single dossier degree/certification` });
            rankEscalated = true;
            break;
          }
          if (!isCredSeg && SOLUTIONS_ARCHITECT_RE.test(seg) && !matchesSolArchRecord(seg)) {
            violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" claims "Solutions Architect" without matching verified title or certification` });
            rankEscalated = true;
            break;
          }
        }
      }
      if (!rankEscalated) {
        const mergedAllBlockedHl = sq.allBlocked || docSq.allBlocked;
        const mergedHlKeys = new Set([...sq.explicitQuarantinedKeys, ...docSq.explicitQuarantinedKeys]);
        if (mergedAllBlockedHl) {
          const allDSkills = Array.isArray(safeDossier.skills) ? safeDossier.skills : Object.values(safeDossier.skills || {}).flat();
          for (const it of allDSkills) {
            const nm = sq.getSkillName(it).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
            if (nm) mergedHlKeys.add(nm);
          }
        }
        const hlNormKey = headlineNorm.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
        const hlHitsBulk = mergedAllBlockedHl && [...mergedHlKeys].some(k => {
          if (!k) return false;
          const re = k.length === 1
            ? new RegExp(`(?<![\\p{L}\\p{N}+#-])${escapeRegExp(k)}(?![\\p{L}\\p{N}+#-])`, 'iu')
            : new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(k)}(?![\\p{L}\\p{N}+#])`, 'iu');
          return re.test(hlNormKey);
        });
        if (sq.containsQuarantinedSkill(headlineNorm) || docSq.containsQuarantinedSkill(headlineNorm) || hlHitsBulk) {
          violations.push({
            code: 'UNVERIFIED_HEADLINE',
            location: 'candidate.headline',
            message: `Headline "${headline}" references a quarantined or unconfirmed skill`
          });
          rankEscalated = true;
        }
      }
      if (!rankEscalated) {
        const headlineNonClaimSources = [
          verifiedTitleSources,
          verifiedCredText,
          ...confirmedEmployers.map(e => String(e.name || '')),
          ...verifiedSkillSet
        ].filter(Boolean).join(' ').toLowerCase();
        // Strip verified credential spans before splitting so dotted abbreviations like LL.M. aren't split into ll/m.
        const headlineNonCred = headlineNorm.replace(CREDENTIAL_TERM_GLOBAL_RE, ' ');
        const hTokens = headlineNonCred.toLowerCase()
          .split(/[^\p{L}\p{N}+#-]+/u)
          .map(t => t.replace(/^-+|-+$/g, ''))
          .filter(t => t.length >= 1 && !/^(and|the|for|of|in|with|to|at|by|or|و|في|مع)$/.test(t));
        const isTokGrounded = (t) => {
          const tokRe = t.length === 1
            ? new RegExp(`(?<![\\p{L}\\p{N}+#-])${escapeRegExp(t)}(?![\\p{L}\\p{N}+#-])`, 'iu')
            : new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(t)}(?![\\p{L}\\p{N}+#])`, 'iu');
          if (t === 'chief' || t === 'officer') return tokRe.test(verifiedTitleNorm);
          if (CREDENTIAL_TERM_RE.test(t)) return tokRe.test(verifiedCredText);
          if (tokRe.test(headlineNonClaimSources)) return true;
          return isClaimMentionPositive(t);
        };
        const ungrounded = hTokens.filter(t => {
          if (isTokGrounded(t)) return false;
          if (t.includes('-') && !/^(?:objective-c|usb-c|c-suite)$/i.test(t)) {
            const subs = t.split('-').filter(Boolean);
            return subs.some(sub => !/^(and|the|for|of|in|with|to|at|by|or)$/.test(sub) && !isTokGrounded(sub));
          }
          return true;
        });
        if (hTokens.length > 0 && ungrounded.length > 0) {
          violations.push({ code: 'UNVERIFIED_HEADLINE', location: 'candidate.headline', message: `Headline "${headline}" contains ungrounded token(s): ${ungrounded.join(', ')}` });
        }
      }
    }
  }

  const checkEntryText = (label, rawText, citedIds, extraContext = {}) => {
    const text = String(rawText || '').trim();
    if (!text) return;
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(text)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: label, message: `Unresolved [CONFIRM] marker in ${label}` });
      return;
    }
    const ids = [...new Set([...(citedIds || []).map(bareId), ...extractInlineClaimIds(text)].filter(Boolean))];
    if (ids.length === 0) {
      violations.push({ code: 'MISSING_CLAIM_CITATION', location: label, message: `Statement lacks required [C-xx] claim citation: "${text.slice(0, 80)}"` });
      return;
    }
    const citedClaims = [];
    for (const id of ids) {
      if (!rawClaimMap.has(id)) {
        violations.push({ code: 'UNVERIFIED_TAG', location: label, claimId: id, message: `Unknown claim tag [${id}] in ${label}` });
      } else if (!visibleMap.has(id)) {
        violations.push({ code: 'CLAIM_NOT_PERMITTED', location: label, claimId: id, message: `Claim [${id}] is unconfirmed or restricted by visibility policy` });
      } else {
        citedClaims.push(visibleMap.get(id));
      }
    }
    if (citedClaims.length === 0) return;

    // Bind cited claim's employerId to the AST experience block's employer name
    if (extraContext.employer && confirmedEmployers.length > 0) {
      const targetEmpLow = String(extraContext.employer).toLowerCase().trim();
      for (const clm of citedClaims) {
        if (clm.employerId && employerById.has(String(clm.employerId))) {
          const clmEmp = employerById.get(String(clm.employerId));
          if (clmEmp.name && String(clmEmp.name).toLowerCase().trim() !== targetEmpLow) {
            violations.push({
              code: 'MISATTRIBUTED_CLAIM',
              location: label,
              claimId: bareId(clm.id),
              message: `Claim [${bareId(clm.id)}] belongs to "${clmEmp.name}", not "${extraContext.employer}"`
            });
          }
        }
      }
    }

    // Scope-verb inflation check against ONLY the cited claims
    const claimJoined = citedClaims.map(c => String(c.text || '')).join(' ');
    if (LOW_SCOPE_VERBS_RE.test(claimJoined) && HIGH_SCOPE_VERBS_RE.test(text) && !HIGH_SCOPE_VERBS_RE.test(claimJoined)) {
      violations.push({
        code: 'SCOPE_VERB_INFLATION',
        location: label,
        message: `Ownership verb inflated beyond cited claim(s) [${ids.join(', ')}]: "${text.slice(0, 80)}"`
      });
    }

    // Metric unit equality check (e.g. "20%" rewritten as "20 days" must fail)
    const draftPairs = extractNumberUnitPairs(text);
    const claimPairs = extractNumberUnitPairs(claimJoined);
    for (const [num, dUnits] of draftPairs.entries()) {
      const cUnits = claimPairs.get(num);
      if (cUnits && cUnits.size > 0) {
        for (const du of dUnits) {
          if (!cUnits.has(du)) {
            violations.push({
              code: 'UNIT_MISMATCH',
              location: label,
              message: `Metric unit mismatch for "${num}": draft uses "${du}", cited claim uses "${[...cUnits].join('/')}"`
            });
          }
        }
      }
    }

    // Run ClaimVerifier scoped strictly to the cited claims (plus merged dossier + doc skill quarantine without dropping explicit pending names)
    const mergedAllBlocked = sq.allBlocked || docSq.allBlocked;
    const mergedExplicit = new Set([...sq.explicitQuarantinedKeys, ...docSq.explicitQuarantinedKeys]);
    const mergedPending = mergedAllBlocked ? true : [...new Set([...sq.quarantinedSet, ...docSq.quarantinedSet])];
    const mergedStatus = {};
    for (const [k, v] of sq.statusMap.entries()) mergedStatus[k] = v;
    for (const [k, v] of docSq.statusMap.entries()) {
      if (!(k in mergedStatus) || v !== 'VERIFIED') mergedStatus[k] = v;
    }
    for (const k of mergedExplicit) {
      if (!(k in mergedStatus) || mergedStatus[k] === 'VERIFIED') mergedStatus[k] = 'CONFIRM';
    }
    const scopedDossier = {
      ...safeDossier,
      claims: citedClaims,
      ...(mergedAllBlocked || mergedPending.length > 0 ? { skillsPendingConfirmation: mergedPending } : {}),
      ...(Object.keys(mergedStatus).length > 0 ? { skillsStatus: mergedStatus } : {})
    };
    const taggedSentence = ids.every(id => new RegExp(`\\[${escapeRegExp(id)}\\]`, 'i').test(text))
      ? text
      : `${text} ${ids.map(id => `[${id}]`).join(' ')}`;
    const cvRes = ClaimVerifier.verifyDraft(scopedDossier, taggedSentence, {
      targetCompany: options.targetCompany || extraContext.employer || undefined,
      allowAsk: options.allowAsk
    });
    if (cvRes && Array.isArray(cvRes.violations)) {
      for (const v of cvRes.violations) {
        violations.push({ ...v, location: label });
      }
    }
  };

  const isEntryObjUnconfirmed = (obj) => Boolean(
    obj && typeof obj === 'object' && (
      obj.pendingConfirmation === true ||
      (obj.status !== undefined && String(obj.status === null ? '' : obj.status).trim().toUpperCase() !== 'VERIFIED')
    )
  );
  if (doc.summary && doc.summary.text) {
    if (isEntryObjUnconfirmed(doc.summary)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'summary', message: 'Summary has unconfirmed status or pendingConfirmation flag' });
    } else {
      checkEntryText('summary', doc.summary.text, doc.summary.claimIds);
    }
  }

  for (const exp of (doc.experience || [])) {
    if (isEntryObjUnconfirmed(exp)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `experience:${exp.employer || 'role'}`, message: 'Experience entry has unconfirmed status or pendingConfirmation flag' });
    }
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(`${exp.employer || ''} ${exp.title || ''} ${exp.location || ''} ${exp.startDate || ''} ${exp.endDate || ''}`)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `experience:${exp.employer || 'role'}`, message: 'Unresolved [CONFIRM] marker in experience header' });
    }
    const hasExpDetails = Boolean(exp.title || exp.location || exp.startDate || exp.endDate || (Array.isArray(exp.bullets) && exp.bullets.length > 0));
    if (!String(exp.employer || '').trim() && hasExpDetails) {
      violations.push({
        code: 'UNVERIFIED_EMPLOYER',
        location: 'experience:missing_employer',
        message: 'Experience entry omits employer name and cannot be verified against dossier employers'
      });
    }
    const matchingEmps = exp.employer
      ? confirmedEmployers.filter(e => String(e.name || '').toLowerCase().trim() === String(exp.employer).toLowerCase().trim())
      : [];
    if (exp.employer) {
      if (matchingEmps.length === 0) {
        violations.push({
          code: 'UNVERIFIED_EMPLOYER',
          location: `experience:${exp.employer}`,
          message: `Employer "${exp.employer}" not found as a verified dossier employer`
        });
      } else {
        // Title check against matched employer records (blank dossier title never approves AST title)
        const expTitle = String(exp.title || '').trim();
        let matchedByTitle = matchingEmps;
        if (expTitle) {
          const tMatch = matchingEmps.filter(e => e.title && String(e.title).toLowerCase().trim() === expTitle.toLowerCase());
          if (tMatch.length === 0) {
            violations.push({
              code: 'UNVERIFIED_TITLE',
              location: `experience:${exp.employer}`,
              message: `Title "${expTitle}" does not match verified title for "${exp.employer}"`
            });
          } else {
            matchedByTitle = tMatch;
          }
        }
        // Location check (allows Remote or exact/subset match of a verified employer/candidate location)
        const expLoc = String(exp.location || '').trim();
        if (expLoc && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(expLoc)) {
          const locNorm = normalizeNameForMatch(expLoc);
          const isRemote = /^(?:remote|hybrid|عن\s*بعد)$/iu.test(locNorm);
          const verLocs = [...matchedByTitle.map(e => e.location), verifiedContact.location]
            .map(l => normalizeNameForMatch(l))
            .filter(Boolean);
          const locTokens = locNorm.split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 2);
          const locOk = isRemote || verLocs.some(vl => {
            if (vl === locNorm) return true;
            if (locTokens.length === 0) return false;
            return locTokens.every(t => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(t)}(?![\\p{L}\\p{N}])`, 'iu').test(vl));
          });
          if (!locOk) {
            violations.push({
              code: 'UNVERIFIED_LOCATION',
              location: `experience:${exp.employer}`,
              message: `Location "${expLoc}" is not grounded in verified dossier location(s) for "${exp.employer}"`
            });
          }
        }
        // Strict total-consumption dates check (rejects unparsed/invalid/contradictory text)
        const sd = parseStrictDateField(exp.startDate, false);
        const ed = parseStrictDateField(exp.endDate, true);
        const claimsCurrent = exp.isCurrent === true || ed.isCurrent === true;
        if (!sd.ok || !ed.ok) {
          violations.push({
            code: 'UNVERIFIED_DATES',
            location: `experience:${exp.employer}`,
            message: `Dates "${exp.startDate || ''} - ${exp.endDate || ''}" contain unparseable or invalid date text for "${exp.employer}"`
          });
        } else if (!sd.empty || !ed.empty || exp.isCurrent === true) {
          const getEmpStartYear = e => e.startYear || (e.startDate ? extractYears(e.startDate)[0] : null);
          const getEmpEndYear = e => e.endYear || (e.endDate ? extractYears(e.endDate)[0] : null);
          const dateOk = matchedByTitle.some(e => {
            const eSY = getEmpStartYear(e);
            const eEY = getEmpEndYear(e);
            if (sd.year !== null && (!eSY || sd.year !== Number(eSY))) return false;
            if (claimsCurrent && e.isCurrent !== true) return false;
            if (ed.year !== null && (!eEY || e.isCurrent === true || ed.year !== Number(eEY))) return false;
            const eSM = e.startMonth || (e.startDate ? extractMonths(e.startDate)[0] : null);
            const eEM = e.endMonth || (e.endDate ? extractMonths(e.endDate)[0] : null);
            if (sd.month !== null && eSM && sd.month !== Number(eSM)) return false;
            if (ed.month !== null && eEM && ed.month !== Number(eEM)) return false;
            return true;
          });
          if (!dateOk) {
            violations.push({
              code: 'UNVERIFIED_DATES',
              location: `experience:${exp.employer}`,
              message: `Dates "${exp.startDate || ''} - ${exp.endDate || ''}" do not match verified dates for "${exp.employer}"`
            });
          }
        }
      }
    }
    for (let i = 0; i < (exp.bullets || []).length; i++) {
      const b = exp.bullets[i];
      if (isEntryObjUnconfirmed(b)) {
        violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `experience:${exp.employer || 'role'}[${i}]`, message: 'Bullet has unconfirmed status or pendingConfirmation flag' });
      } else {
        checkEntryText(`experience:${exp.employer || 'role'}[${i}]`, b.text, b.claimIds, { employer: exp.employer });
      }
    }
  }

  // Verified skill grounding (always enforced, whole-token matching, never claim-text fallback for credentials!)
  const verifiedCredNames = new Set([
    ...confirmedDegrees.map(d => normalizeNameForMatch(d.degree || '')),
    ...confirmedCerts.map(c => normalizeNameForMatch(typeof c === 'string' ? c : (c.name || '')))
  ].filter(Boolean));
  for (const grp of (doc.skillGroups || [])) {
    if (isEntryObjUnconfirmed(grp)) {
      violations.push({
        code: 'UNCONFIRMED_PLACEHOLDER',
        location: `skills:${grp.category || 'group'}`,
        message: `Skill group "${grp.category || 'group'}" has unconfirmed status or pendingConfirmation flag`
      });
      continue;
    }
    const cat = String(grp.category || '').trim();
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(cat)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `skills:${cat}`, message: `Unresolved [CONFIRM] marker in skill category "${cat}"` });
    } else if (cat) {
      const catNorm = foldAcronyms(normalizeDigits(cat));
      const catParts = [catNorm, ...catNorm.split(/(?:[,|/;•·&]+|\s+\+\s+|(?<=[A-Za-z0-9])\+(?=[A-Za-z0-9]))/)].map(p => p.trim()).filter(Boolean);
      const catQuarantined = sq.allBlocked || docSq.allBlocked || sq.containsQuarantinedSkill(cat) || docSq.containsQuarantinedSkill(cat) || catParts.some(p => isQuarantinedAny(p));
      const catHasCred = CREDENTIAL_TERM_RE.test(catNorm) || CRED_QUALIFIER_RE.test(catNorm);
      const catCredOk = !catHasCred || isExactVerifiedTitle(catNorm) || isVerifiedTwoLetterSkill(catNorm) || matchesSingleCredRecord(catNorm, false);
      const catSolArchOk = catHasCred || !SOLUTIONS_ARCHITECT_RE.test(catNorm) || matchesSolArchRecord(catNorm);
      const catIsVerifiedSkill = !catQuarantined && verifiedSkillSet.has(catNorm.toLowerCase());
      const catTechBad = catQuarantined ? ['quarantined'] : (catIsVerifiedSkill ? [] : TECH_CATALOG.filter(tech => {
        if (!techMatchesText(tech, catNorm)) return false;
        const tn = tech.name.toLowerCase();
        if (isQuarantinedAny(tn)) return true;
        if (verifiedSkillSet.has(tn) || verifiedCredNames.has(tn) || isClaimMentionPositive(tn)) return false;
        const tRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(tn)}(?![\\p{L}\\p{N}+#])`, 'iu');
        return !tRe.test(verifiedCredText);
      }));
      if (catQuarantined || !catCredOk || !catSolArchOk || catTechBad.length > 0) {
        violations.push({
          code: 'UNVERIFIED_CATEGORY',
          location: `skills:${cat}`,
          message: catQuarantined
            ? `Skill category "${cat}" references a quarantined or unconfirmed skill`
            : (catTechBad.length > 0
              ? `Skill category "${cat}" references unverified technology wording`
              : `Skill category "${cat}" contains unverified credential wording`)
        });
      } else if (!verifiedSkillSet.has(catNorm.toLowerCase()) && !verifiedCredNames.has(normalizeNameForMatch(cat))) {
        const hasMetric = /\d/.test(catNorm);
        const hasRank = HEADLINE_RANK_BUCKETS.some(b => b.re.test(catNorm));
        if (hasMetric || hasRank) {
          violations.push({
            code: 'UNVERIFIED_CATEGORY',
            location: `skills:${cat}`,
            message: `Skill category "${cat}" contains unverified metric or rank wording`
          });
        }
      }
    }
    for (const rawItem of (grp.items || [])) {
      const item = String(rawItem || '').trim();
      if (!item) continue;
      if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(item)) {
        violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: `skills:${grp.category || 'group'}`, message: `Unresolved [CONFIRM] marker in skill "${item}"` });
      } else {
        const itemKey = String(item).normalize('NFKC').replace(/\s+/g, ' ').trim();
        const low = normalizeDigits(itemKey).toLowerCase();
        const itemNorm = foldAcronyms(itemKey);
        const isCredItem = CREDENTIAL_TERM_RE.test(itemNorm) || /^(?:bachelor(?:'s|s)?|master(?:'s|s)?|doctor|bs|ms|ba|ma)$/i.test(itemNorm.trim());
        const isSolArch = SOLUTIONS_ARCHITECT_RE.test(itemNorm);
        const explicitlyQuarantined = sq.allBlocked || docSq.allBlocked || isQuarantinedAny(low) || sq.containsQuarantinedSkill(itemKey) || docSq.containsQuarantinedSkill(itemKey);
        let ok = true;
        if (explicitlyQuarantined) {
          ok = false;
        } else if (isVerifiedTwoLetterSkill(itemNorm)) {
          ok = true;
        } else if (isCredItem) {
          ok = matchesSingleCredRecord(itemNorm, false);
        } else if (isSolArch) {
          ok = matchesSolArchRecord(itemNorm);
        } else {
          ok = verifiedSkillSet.has(low) || isClaimMentionPositive(low);
        }
        if (!ok) {
          violations.push({ code: 'UNVERIFIED_SKILL', location: `skills:${grp.category || 'group'}`, message: `Skill "${item}" is not listed in verified dossier skills or claims` });
        }
      }
    }
  }

  // Verified education grounding (STRICT whole-record match against confirmedDegrees — preserves + and #!)
  for (const rawEdu of (doc.education || [])) {
    const edu = String(rawEdu || '').trim();
    if (!edu) continue;
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(edu)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'education', message: `Unresolved [CONFIRM] marker in education "${edu}"` });
    } else {
      const segments = edu.split(/[;\n]+/).map(s => s.trim()).filter(Boolean);
      for (const seg of segments) {
        const normSeg = normalizeDigits(seg).toLowerCase();
        const eYears = extractYears(seg);
        const degOk = confirmedDegrees.some(d => {
          const dName = normalizeDigits(d.degree || '').toLowerCase().trim();
          const dInst = normalizeDigits(d.institution || '').toLowerCase().trim();
          const dYear = d.year ? Number(d.year) : (d.date ? extractYears(d.date)[0] || null : null);
          if (!dName) return false;
          const nameRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(dName)}(?![\\p{L}\\p{N}+#])`, 'iu');
          if (!nameRe.test(normSeg)) return false;
          if (dInst) {
            const instRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(dInst)}(?![\\p{L}\\p{N}+#])`, 'iu');
            if (!instRe.test(normSeg)) return false;
          }
          if (eYears.length > 0 && (!dYear || eYears.some(y => y !== dYear))) return false;
          let remainder = normSeg.replace(nameRe, ' ');
          if (dInst) {
            const instRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(dInst)}(?![\\p{L}\\p{N}+#])`, 'iu');
            remainder = remainder.replace(instRe, ' ');
          }
          if (dYear) remainder = remainder.replace(new RegExp(`\\b${dYear}\\b`), ' ');
          remainder = remainder.replace(/[^\p{L}\p{N}+#]+/gu, '').trim();
          return remainder.length === 0;
        });
        if (!degOk) {
          violations.push({ code: 'UNVERIFIED_EDUCATION', location: 'education', message: `Education entry "${seg}" not found in verified dossier degrees` });
          break;
        }
      }
    }
  }

  // Verified certifications grounding (STRICT whole-record match against confirmedCerts — preserves + and #!)
  for (const rawCert of (doc.certifications || [])) {
    const cert = String(rawCert || '').trim();
    if (!cert) continue;
    if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(cert)) {
      violations.push({ code: 'UNCONFIRMED_PLACEHOLDER', location: 'certifications', message: `Unresolved [CONFIRM] marker in certification "${cert}"` });
    } else {
      const cLow = normalizeDigits(cert).toLowerCase();
      const cYears = extractYears(cert);
      const certOk = confirmedCerts.some(c => {
        const name = normalizeDigits(typeof c === 'string' ? c : (c.name || '')).toLowerCase().trim();
        const issuer = normalizeDigits(typeof c === 'object' && c.issuer ? c.issuer : '').toLowerCase().trim();
        const year = typeof c === 'object'
          ? (c.year ? Number(c.year) : (c.date ? extractYears(c.date)[0] || null : null))
          : (extractYears(c)[0] || null);
        if (!name) return false;
        const nameRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(name)}(?![\\p{L}\\p{N}+#])`, 'iu');
        if (!nameRe.test(cLow)) return false;
        if (cYears.length > 0 && (!year || cYears.some(y => y !== year))) return false;
        let remainder = cLow.replace(nameRe, ' ');
        if (issuer) {
          const issRe = new RegExp(`(?<![\\p{L}\\p{N}+#])${escapeRegExp(issuer)}(?![\\p{L}\\p{N}+#])`, 'iu');
          remainder = remainder.replace(issRe, ' ');
        }
        if (year) remainder = remainder.replace(new RegExp(`\\b${year}\\b`), ' ');
        remainder = remainder.replace(/[^\p{L}\p{N}+#]+/gu, '').trim();
        return remainder.length === 0;
      });
      if (!certOk) {
        violations.push({ code: 'UNVERIFIED_CERTIFICATION', location: 'certifications', message: `Certification "${cert}" not found in verified dossier certifications` });
      }
    }
  }

  return {
    passed: violations.length === 0,
    violationsCount: violations.length,
    violations,
    claimsUsed: collectDocumentClaimIds(doc),
    draftHash: origHash
  };
}

module.exports = {
  CV_DOC_SCHEMA_VERSION,
  computeCvDocumentHash,
  extractInlineClaimIds,
  stripTagsText,
  stripClaimTagsForRender,
  normalizeTailoredCvDocument,
  parseDraftTextToCvDocument,
  collectDocumentClaimIds,
  verifyTailoredCvDocument,
  normalizeSkillGroups
};
