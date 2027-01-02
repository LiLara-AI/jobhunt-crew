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
const { resolvePlace, countryName, countryCode } = require('../discovery/places');
const { cvLanguage, cvLabels, monthYear, sectionOfHeading } = require('./cv-labels');
const { filterVisibleClaims, resolveSkillQuarantine, hasConfirmMarker, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');

const CV_DOC_SCHEMA_VERSION = '1.0';
const CLAIM_TAG_RE = /\[((?:CLM|C|ALX|MV)-\d+)\]/gi;
// Never strip [CONFIRM] markers — unresolved placeholders must remain visible and block rendering/packaging.
const STRIP_TAGS_RE = /\s*\[(?:CLM|C|ALX|MV)-\d+\]/gi;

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
    // French writes a space before : ; ! and ?, so that space goes only where a tag stood.
    .replace(/(?:\s*\[(?:CLM|C|ALX|MV)-\d+\])+\s*(?=[;:!?])/gi, '')
    .replace(STRIP_TAGS_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,])/g, '$1')
    .trim();
}

function isValidCalendarYmd(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** @param {string} [lang] - language of the CV, "en" when not given */
function formatDatePart(val, lang = 'en') {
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
    return monthYear(y, mo, lang);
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

/** An item of an extra section. `lead` is its opening label ("Process efficiency"), part of the text and shown in bold. */
function sectionItem(item) {
  const own = item && typeof item === 'object' ? item : { text: item };
  const text = String(own.text || '');
  const lead = String(own.lead || '').trim().replace(/[:.]$/, '');
  return { text: lead && text.trim() && !text.startsWith(lead) ? `${lead}: ${text}` : text, claimIds: own.claimIds || [], ...(lead ? { lead } : {}) };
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
    website: safe(c.website || c.portfolio, 'websiteStatus'),
    ...(safe(c.github) ? { github: safe(c.github) } : {}),
    ...(Array.isArray(c.links) && c.links.length ? { links: c.links.map(l => safe(l && typeof l === 'object' ? l.url : l)).filter(Boolean) } : {})
  };
}

const THESIS = { en: 'Thesis', ar: 'مشروع التخرج', de: 'Abschlussarbeit', fr: 'Mémoire', es: 'Tesis', it: 'Tesi', nl: 'Scriptie', pt: 'Tese' };
/** A degree with everything the user gave: subject, years, grade, thesis. */
function degreeText(e, lang = 'en') {
  const t = v => String(v === null || v === undefined ? '' : v).trim();
  const year = t(e.year || e.endYear || e.date);
  const has = v => t(e.degree).toLowerCase().includes(t(v).toLowerCase());
  const thesis = t(e.thesis) ? `${THESIS[lang] || THESIS.en}: ${t(e.thesis)}` : '';
  return [t(e.degree), t(e.field) && !has(e.field) ? t(e.field) : '', t(e.institution), t(e.startYear) && year && t(e.startYear) !== year ? `${t(e.startYear)} – ${year}` : year, t(e.grade) && !has(e.grade) ? t(e.grade) : '', thesis, t(e.note)].filter(Boolean).join(lang === 'ar' ? '، ' : ', ');
}

function normalizeTailoredCvDocument(input, dossier = null, options = {}) {
  if (!input || typeof input !== 'object') return null;
  const isAr = options.language === 'ar' || input.language === 'ar' || input.template === 'arabic-rtl';
  const lang = isAr ? 'ar' : cvLanguage(input.language || options.language);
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
    ? { ...cand.contact }
    : { ...(dossier ? buildContactFromDossier(dossier) : {}), ...(cand.location ? { location: cand.location } : {}) };
  // An Arabic address does not belong at the top of a CV in another language.
  if (!isAr && /\p{Script=Arabic}/u.test(rawContact.location || '')) {
    const place = resolvePlace(rawContact.location);
    // Only when the user named the country: a guessed one at the top of a CV would be worse than Arabic.
    if (place.countries.length === 1 && countryCode(rawContact.location.split(/[,،]/).pop())) rawContact.location = [place.cities[0], countryName(place.countries[0])].filter(Boolean).join(', ');
  }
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
          startDate: formatDatePart(exp.startDate || exp.startYear || '', lang),
          endDate: (exp.endDate !== undefined && exp.endDate !== null && String(exp.endDate).trim() !== '')
            ? formatDatePart(exp.endDate, lang)
            : (exp.endYear ? formatDatePart(exp.endYear, lang) : (exp.isCurrent ? cvLabels(lang).present : '')),
          isCurrent: Boolean(exp.isCurrent),
          ...(String(exp.intro || '').trim() && (preserve || !hasConfirmMarker(exp.intro)) ? { intro: String(exp.intro).trim() } : {}),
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
        const txt = degreeText(e, lang);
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
        const txt = [e.name, e.issuer, e.year, e.note].filter(Boolean).join(isAr ? '، ' : ', ');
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
    // A break is shown when the user recorded one, unless the draft says `gaps: []`.
    gaps: (Array.isArray(input.gaps) ? input.gaps : ((dossier && Array.isArray(dossier.gaps)) ? dossier.gaps : []))
      .filter(g => g && g.from && !hasConfirmMarker(g))
      .map(g => ({ from: String(g.from), to: String(g.to || ''), note: stripTagsText(g.note), ...(g.label ? { label: stripTagsText(g.label) } : {}) })),
    sections: (Array.isArray(input.sections) ? input.sections : [])
      .filter(x => x && x.heading && Array.isArray(x.items))
      .map(x => ({ heading: stripTagsText(x.heading), before: x.before === 'experience' ? 'experience' : null, items: x.items.map(sectionItem).filter(i => i.text.trim()) })),
    ...(input.skillsFirst === true ? { skillsFirst: true } : {}),
    // The user's own wish for the format: see cv-format.js.
    ...(Array.isArray(input.order) && input.order.length ? { order: input.order.map(String) } : {}),
    ...(input.level ? { level: String(input.level) } : {}),
    ...(Number(input.pages) >= 1 ? { pages: Math.floor(Number(input.pages)) } : {}),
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
  const lang = isAr ? 'ar' : cvLanguage(options.language);
  const lines = raw.split('\n').map(l => l.trim());
  const dCand = (dossier && dossier.candidate) || {};

  const doc = {
    schemaVersion: CV_DOC_SCHEMA_VERSION,
    jobId: options.jobId || null,
    language: lang,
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
    return sectionOfHeading(clean);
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
          startDate = formatDatePart(matchedEmp.startDate || matchedEmp.startYear || '', lang);
          isCurrent = Boolean(matchedEmp.isCurrent);
          endDate = isCurrent ? cvLabels(lang).present : formatDatePart(matchedEmp.endDate || matchedEmp.endYear || '', lang);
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
          if (doc.skillGroups.length === 0) doc.skillGroups.push({ category: isAr ? 'المهارات الأساسية' : lang === 'en' ? 'Core Skills' : cvLabels(lang).skills, items });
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
      ...(exp.intro ? { intro: stripTagsText(exp.intro) } : {}),
      bullets: (exp.bullets || []).map(b => ({
        ...b,
        text: stripTagsText(b.text)
      }))
    })),
    skillGroups: (doc.skillGroups || []).map(g => ({
      category: stripTagsText(g.category),
      items: (g.items || []).map(stripTagsText).filter(Boolean)
    })).filter(g => g.items.length > 0),
    ...(Array.isArray(doc.sections) ? { sections: doc.sections.map(x => ({ ...x, items: x.items.map(i => ({ ...i, text: stripTagsText(i.text) })) })) } : {}),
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

const CODE_BY_KIND = Object.freeze({
  employer: 'UNVERIFIED_EMPLOYER', title: 'UNVERIFIED_TITLE', headline: 'UNVERIFIED_HEADLINE', date: 'UNVERIFIED_DATES', number: 'METRIC_INFLATION',
  tool: 'UNSUPPORTED_TOOL', certificate: 'UNVERIFIED_CERTIFICATION', contact: 'UNVERIFIED_CONTACT', name: 'UNVERIFIED_NAME', 'open question': 'UNCONFIRMED_PLACEHOLDER'
});

function codeOf(b) {
  const heldSkill = b.kind === 'open question' && /skill/.test(b.fix);
  if (b.kind === 'open question' && !heldSkill) return 'UNCONFIRMED_PLACEHOLDER';
  if (b.where === 'candidate.headline') return 'UNVERIFIED_HEADLINE';
  if (/\.category$/.test(b.where)) return 'UNVERIFIED_CATEGORY';
  if (/^skillGroups/.test(b.where)) return 'UNVERIFIED_SKILL';
  if (/^education/.test(b.where)) return 'UNVERIFIED_EDUCATION';
  if (/^certifications/.test(b.where)) return 'UNVERIFIED_CERTIFICATION';
  if (/belongs to/.test(b.fix)) return 'MISATTRIBUTED_CLAIM';
  if (/different unit/.test(b.fix)) return 'UNIT_MISMATCH';
  return CODE_BY_KIND[heldSkill ? 'tool' : b.kind];
}

/**
 * Fact check of a structured CV or of plain text (a letter, an email).
 * `violations` are facts the user never gave; `warnings` are advice and never fail a draft.
 */
function verifyDraftFacts(draft, dossier, options = {}) {
  const { checkFacts } = require('./fact-check');
  const isDoc = Boolean(draft && typeof draft === 'object');
  const checked = isDoc ? normalizeTailoredCvDocument(draft, dossier || {}, { jobId: draft.jobId || options.jobId || null, preserveUnconfirmed: true }) : String(draft || '');
  if (!isDoc && !checked.trim()) return { passed: false, violationsCount: 1, violations: [{ code: 'INVALID_DOCUMENT', message: 'The draft is empty.' }], warnings: [], claimsUsed: [], draftHash: null };
  const { blocks, warnings } = checkFacts({ dossier: dossier || {}, facts: options.facts, draft: checked, job: { company: options.targetCompany, ...(options.job || {}) } });
  const violations = blocks.map(b => ({ code: codeOf(b), location: b.where, message: `"${b.words}": ${b.fix}`, ...b }));
  return {
    passed: violations.length === 0,
    violationsCount: violations.length,
    violations,
    warnings,
    claimsUsed: isDoc ? collectDocumentClaimIds(checked) : extractInlineClaimIds(checked),
    draftHash: isDoc ? computeCvDocumentHash(draft) : null
  };
}

function verifyTailoredCvDocument(doc, dossier, options = {}) {
  if (!doc || typeof doc !== 'object') {
    return { passed: false, violationsCount: 1, violations: [{ code: 'INVALID_DOCUMENT', message: 'TailoredCvDocument must be an object.' }], warnings: [], claimsUsed: [] };
  }
  return verifyDraftFacts(doc, dossier, options);
}

/** A plain CV straight from the saved profile, newest job first. Used when no tailored draft exists yet. */
function documentFromDossier(dossier, options = {}) {
  const d = dossier || {};
  const c = d.candidate || {};
  const isAr = options.language === 'ar';
  const only = Array.isArray(options.claimsUsed) && options.claimsUsed.length ? new Set(options.claimsUsed.map(bareId)) : null;
  const claims = filterVisibleClaims({ claims: Array.isArray(d.claims) ? d.claims : [] }, {}).visible
    .filter(x => isConfirmedRecord(x) && !claimHasConfirmMarker(x) && (!only || only.has(bareId(x.id))));
  const employers = (Array.isArray(d.employers) ? d.employers : []).filter(e => e && isConfirmedRecord(e) && !hasConfirmMarker(e));
  const summaryHeld = c.pendingConfirmation === true || (c.summaryStatus !== undefined && String(c.summaryStatus).toUpperCase() !== 'VERIFIED');
  return normalizeTailoredCvDocument({
    language: isAr ? 'ar' : cvLanguage(options.language),
    template: options.template,
    pageSize: options.pageSize,
    summary: { text: summaryHeld || hasConfirmMarker(c.summary) ? '' : String(c.summary || ''), claimIds: [] },
    experience: employers.map(e => ({
      employerId: e.id, employer: e.name, title: e.title, location: e.location, startDate: e.startDate || e.startYear, endDate: e.isCurrent ? '' : (e.endDate || e.endYear), isCurrent: Boolean(e.isCurrent),
      bullets: claims.filter(x => x.employerId === e.id).map(x => ({ text: x.text, claimIds: [x.id] }))
    })).sort((x, y) => sortKey(y) - sortKey(x)),
    skillGroups: d.skills,
    education: d.degrees,
    certifications: d.certifications,
    sections: projectSection(d, isAr ? 'ar' : cvLanguage(options.language))
  }, d, options);
}

/** Projects of one's own stand in a section and need no employer. */
function projectSection(d, lang) {
  const items = (Array.isArray(d.projects) ? d.projects : []).filter(x => x && !hasConfirmMarker(x) && (typeof x === 'string' || isConfirmedRecord(x)))
    .map(x => (typeof x === 'string' ? x : { lead: x.name, text: [x.text || x.description, x.link || x.url].filter(Boolean).join(' ') })).filter(x => typeof x === 'string' || x.text);
  return items.length ? [{ heading: cvLabels(lang).projects, items }] : [];
}

const dateKey = v => { const m = String(v || '').match(/((?:19|20)\d\d)(?:-(\d\d))?/); return m ? Number(m[1]) * 12 + Number(m[2] || 6) : 0; };
const sortKey = e => (e.isCurrent ? 1e9 : 0) + dateKey(e.endDate) * 100 + dateKey(e.startDate) / 1000;

module.exports = {
  CV_DOC_SCHEMA_VERSION,
  computeCvDocumentHash,
  formatDatePart,
  extractInlineClaimIds,
  stripTagsText,
  stripClaimTagsForRender,
  degreeText,
  normalizeTailoredCvDocument,
  parseDraftTextToCvDocument,
  collectDocumentClaimIds,
  verifyTailoredCvDocument,
  verifyDraftFacts,
  documentFromDossier,
  normalizeSkillGroups
};
