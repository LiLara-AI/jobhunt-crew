'use strict';

/**
 * JobHunt Crew — Multi-Format Document Generator
 *
 * Implements:
 * 1. MiniZipBuilder: Pure Node.js in-memory PKZIP 2.0 archiver using zlib.deflateRawSync and zlib.crc32.
 * 2. DocxGenerator: OpenXML WordprocessingML document assembler with single-column ATS layout
 *    and opt-in RTL Arabic (<w:bidi/> paragraphs, <w:rtl/> runs).
 * 3. PdfGenerator: Headless-browser print-to-PDF driver (system Chrome/Chromium/Edge)
 *    with a multi-page binary PDF 1.4 writer as graceful fallback.
 * 4. TemplateRenderer: {{path}} / {{#each}} HTML & markdown template rendering.
 * 5. DocGenerator: Public API facade.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const { writeFileAtomicWithRetry, withSyncFileLock } = require('../utils/workspace-settings');

const RENDERER_VERSION = 'jhc-renderer-v5';

// ============================================================================
// 1. IN-MEMORY PKZIP 2.0 ARCHIVER (MiniZipBuilder)
// ============================================================================

class MiniZipBuilder {
  constructor() {
    this.entries = [];
  }

  /**
   * Adds a file entry to the in-memory archive.
   * @param {string} filename Relative path inside the zip archive
   * @param {Buffer|string} content Buffer or string content
   */
  addFile(filename, content) {
    const rawBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = typeof zlib.crc32 === 'function' ? zlib.crc32(rawBuffer) : this._calculateCrc32(rawBuffer);

    // Compress using raw DEFLATE
    let compressed = zlib.deflateRawSync(rawBuffer);
    let method = 8; // DEFLATE

    // If compressed size is larger, store uncompressed
    if (compressed.length >= rawBuffer.length) {
      compressed = rawBuffer;
      method = 0; // STORED
    }

    this.entries.push({
      filename: filename.replace(/\\/g, '/'),
      uncompressedSize: rawBuffer.length,
      compressedSize: compressed.length,
      crc,
      method,
      data: compressed
    });
  }

  /**
   * Compiles and returns the complete binary ZIP buffer.
   * @returns {Buffer}
   */
  build() {
    const localChunks = [];
    const centralChunks = [];
    let currentOffset = 0;

    for (const entry of this.entries) {
      const nameBuf = Buffer.from(entry.filename, 'utf8');

      // 1. Local File Header (30 bytes + name + data)
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0); // signature
      localHeader.writeUInt16LE(20, 4);         // version needed (2.0)
      localHeader.writeUInt16LE(0, 6);          // flags
      localHeader.writeUInt16LE(entry.method, 8);// compression method
      localHeader.writeUInt16LE(0, 10);         // mod time
      localHeader.writeUInt16LE(0, 12);         // mod date
      localHeader.writeUInt32LE(entry.crc, 14); // crc-32
      localHeader.writeUInt32LE(entry.compressedSize, 18);
      localHeader.writeUInt32LE(entry.uncompressedSize, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);         // extra len

      localChunks.push(localHeader, nameBuf, entry.data);

      // 2. Central Directory File Header (46 bytes + name)
      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0); // signature
      centralHeader.writeUInt16LE(20, 4);          // version made by
      centralHeader.writeUInt16LE(20, 6);          // version needed
      centralHeader.writeUInt16LE(0, 8);           // flags
      centralHeader.writeUInt16LE(entry.method, 10);
      centralHeader.writeUInt16LE(0, 12);          // mod time
      centralHeader.writeUInt16LE(0, 14);          // mod date
      centralHeader.writeUInt32LE(entry.crc, 16);
      centralHeader.writeUInt32LE(entry.compressedSize, 20);
      centralHeader.writeUInt32LE(entry.uncompressedSize, 24);
      centralHeader.writeUInt16LE(nameBuf.length, 28);
      centralHeader.writeUInt16LE(0, 30);          // extra len
      centralHeader.writeUInt16LE(0, 32);          // comment len
      centralHeader.writeUInt16LE(0, 34);          // disk start
      centralHeader.writeUInt16LE(0, 36);          // int attr
      centralHeader.writeUInt32LE(0, 38);          // ext attr
      centralHeader.writeUInt32LE(currentOffset, 42); // relative offset

      centralChunks.push(centralHeader, nameBuf);

      currentOffset += 30 + nameBuf.length + entry.data.length;
    }

    const centralDirectoryOffset = currentOffset;
    let centralDirectorySize = 0;
    for (const chunk of centralChunks) {
      centralDirectorySize += chunk.length;
    }

    // 3. End of Central Directory Record (22 bytes)
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // signature
    eocd.writeUInt16LE(0, 4);          // disk number
    eocd.writeUInt16LE(0, 6);          // start disk
    eocd.writeUInt16LE(this.entries.length, 8);  // entries on disk
    eocd.writeUInt16LE(this.entries.length, 10); // total entries
    eocd.writeUInt32LE(centralDirectorySize, 12);
    eocd.writeUInt32LE(centralDirectoryOffset, 16);
    eocd.writeUInt16LE(0, 20);         // comment len

    return Buffer.concat([...localChunks, ...centralChunks, eocd]);
  }

  _calculateCrc32(buf) {
    let crc = ~0;
    for (let i = 0; i < buf.length; i++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ buf[i]) & 0xff];
    }
    return (crc ^ ~0) >>> 0;
  }
}

// Fallback CRC-32 Lookup Table
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c;
}

// ============================================================================
// 2. OPENXML DOCX GENERATOR (DocxGenerator)
// ============================================================================

function escapeXml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '') // control chars are illegal in XML 1.0; Word refuses the file
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** RTL is opt-in (language === 'ar', rtl/arabic flag, or explicit 'arabic-rtl' template); stray Arabic never flips an LTR document. */
function isRtl(options = {}) {
  const tpl = typeof options.template === 'string' ? options.template.trim().toLowerCase() : '';
  return Boolean(
    options.rtl ||
    options.arabic ||
    options.language === 'ar' ||
    options.lang === 'ar' ||
    tpl === 'arabic-rtl' ||
    (options.templateSpec && options.templateSpec.direction === 'rtl') ||
    (options.spec && options.spec.direction === 'rtl')
  );
}

// ============================================================================
// 2a. SINGLE-COLUMN ATS-SAFE TEMPLATE REGISTRY (6 templates + 2 aliases)
// ============================================================================

const TEMPLATES_DIR = path.resolve(__dirname, '..', '..', 'templates');

const CV_TEMPLATES = Object.freeze({
  'harvard-classic': Object.freeze({
    id: 'harvard-classic',
    label: 'Harvard Classic',
    description: 'Traditional serif typography with centered header and crisp thin rules.',
    direction: 'ltr',
    defaultPageSize: 'Letter',
    docxFont: 'Georgia',
    docxHeadingFont: 'Georgia',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 34,
    docxHeadingSize: 22,
    docxHeadingBorderColor: '111111',
    docxHeadingBorderSz: 6,
    docxCenterHeader: true,
    docxSpacingAfter: 50,
    docxHeadingBefore: 220,
    docxHeadingAfter: 70,
    docxShadedSummary: false,
    cssFont: 'Georgia,"Times New Roman",serif',
    cssHeadingFont: 'Georgia,"Times New Roman",serif',
    cssBodySize: '10pt',
    cssMargin: '16mm',
    cssAccent: '#111111',
    cssHeaderAlign: 'center',
    cssSummaryBand: false,
    cssRuleStyle: '1px solid #111',
    cssLineHeight: '1.38',
    singleColumn: true,
    atsSafe: true
  }),
  'jake-engineering': Object.freeze({
    id: 'jake-engineering',
    label: 'Jake Engineering',
    description: 'Dense single-column technical layout maximizing content per page.',
    direction: 'ltr',
    defaultPageSize: 'Letter',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 19,
    docxTitleSize: 32,
    docxHeadingSize: 22,
    docxHeadingBorderColor: '333333',
    docxHeadingBorderSz: 8,
    docxCenterHeader: true,
    docxSpacingAfter: 30,
    docxHeadingBefore: 160,
    docxHeadingAfter: 45,
    docxShadedSummary: false,
    cssFont: 'Calibri,"Segoe UI",Arial,sans-serif',
    cssHeadingFont: 'Calibri,"Segoe UI",Arial,sans-serif',
    cssBodySize: '9.5pt',
    cssMargin: '11mm',
    cssAccent: '#222222',
    cssHeaderAlign: 'center',
    cssSummaryBand: false,
    cssRuleStyle: '1.2px solid #333',
    cssLineHeight: '1.28',
    singleColumn: true,
    atsSafe: true
  }),
  'executive-modern': Object.freeze({
    id: 'executive-modern',
    label: 'Executive Modern',
    description: 'Clean sans-serif hierarchy with subtle navy accent dividers.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 36,
    docxHeadingSize: 24,
    docxHeadingBorderColor: '1F3A5F',
    docxHeadingBorderSz: 6,
    docxCenterHeader: false,
    docxSpacingAfter: 60,
    docxHeadingBefore: 240,
    docxHeadingAfter: 80,
    docxShadedSummary: false,
    cssFont: 'Calibri,Arial,sans-serif',
    cssHeadingFont: 'Calibri,Arial,sans-serif',
    cssBodySize: '10.5pt',
    cssMargin: '15mm',
    cssAccent: '#1f3a5f',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '1.5px solid #1f3a5f',
    cssLineHeight: '1.45',
    singleColumn: true,
    atsSafe: true
  }),
  'minimal-clean': Object.freeze({
    id: 'minimal-clean',
    label: 'Minimal Clean',
    description: 'Generous whitespace with ultra-light hairline section dividers.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Arial',
    docxHeadingFont: 'Arial',
    docxCsFont: 'Arial',
    docxSize: 20,
    docxTitleSize: 34,
    docxHeadingSize: 22,
    docxHeadingBorderColor: 'D0D5DD',
    docxHeadingBorderSz: 4,
    docxCenterHeader: false,
    docxSpacingAfter: 85,
    docxHeadingBefore: 280,
    docxHeadingAfter: 100,
    docxShadedSummary: false,
    cssFont: '"Segoe UI",Arial,sans-serif',
    cssHeadingFont: '"Segoe UI",Arial,sans-serif',
    cssBodySize: '10pt',
    cssMargin: '19mm',
    cssAccent: '#344054',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '0.75px solid #d0d5dd',
    cssLineHeight: '1.52',
    singleColumn: true,
    atsSafe: true
  }),
  'board-brief': Object.freeze({
    id: 'board-brief',
    label: 'Board Brief',
    description: 'Executive serif/sans pairing with a shaded summary band (no tables).',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Georgia',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 38,
    docxHeadingSize: 23,
    docxHeadingBorderColor: '2B4C7E',
    docxHeadingBorderSz: 10,
    docxCenterHeader: false,
    docxSpacingAfter: 65,
    docxHeadingBefore: 240,
    docxHeadingAfter: 80,
    docxShadedSummary: true,
    cssFont: 'Calibri,Arial,sans-serif',
    cssHeadingFont: 'Georgia,"Times New Roman",serif',
    cssBodySize: '10.2pt',
    cssMargin: '15mm',
    cssAccent: '#2b4c7e',
    cssHeaderAlign: 'start',
    cssSummaryBand: true,
    cssRuleStyle: '2px solid #2b4c7e',
    cssLineHeight: '1.42',
    singleColumn: true,
    atsSafe: true
  }),
  'arabic-rtl': Object.freeze({
    id: 'arabic-rtl',
    label: 'Arabic RTL',
    description: 'Native right-to-left layout with Arabic-friendly fonts and localized headings.',
    direction: 'rtl',
    defaultPageSize: 'A4',
    docxFont: 'Arial',
    docxHeadingFont: 'Tahoma',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 36,
    docxHeadingSize: 24,
    docxHeadingBorderColor: '1F4E5F',
    docxHeadingBorderSz: 6,
    docxCenterHeader: false,
    docxSpacingAfter: 70,
    docxHeadingBefore: 240,
    docxHeadingAfter: 85,
    docxShadedSummary: false,
    cssFont: 'Arial,Tahoma,"Segoe UI",sans-serif',
    cssHeadingFont: 'Tahoma,Arial,"Segoe UI",sans-serif',
    cssBodySize: '10.5pt',
    cssMargin: '15mm',
    cssAccent: '#1f4e5f',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '1.5px solid #1f4e5f',
    cssLineHeight: '1.55',
    singleColumn: true,
    atsSafe: true
  })
});

const TEMPLATE_ALIASES = Object.freeze({
  compact: 'jake-engineering',
  standard: 'executive-modern'
});

const EXECUTIVE_TITLE_RE = /\b(?:cto|ceo|cfo|coo|cio|ciso|cpo|vp|vice\s+president|chief|managing\s+director|board)\b/i;
const ENGINEERING_TITLE_RE = /\b(?:engineer|developer|sre|devops|architect|data\s+scientist)\b/i;
const NORTH_AMERICA_LOC_RE = /\b(?:united\s+states|usa|u\.s\.a?\.?|canada|new\s+york|san\s+francisco|seattle|austin|boston|chicago|toronto|vancouver)\b/i;

const AR_HEADINGS = Object.freeze({
  summary: 'الملخص المهني',
  experience: 'الخبرات المهنية',
  education: 'التعليم',
  certifications: 'الشهادات',
  skills: 'المهارات',
  present: 'حتى الآن'
});

const EN_HEADINGS = Object.freeze({
  summary: 'Professional Summary',
  experience: 'Experience',
  education: 'Education',
  certifications: 'Certifications',
  skills: 'Skills',
  present: 'Present'
});

function listCvTemplates() {
  return Object.values(CV_TEMPLATES).map(spec => ({
    id: spec.id,
    label: spec.label,
    description: spec.description,
    direction: spec.direction,
    defaultPageSize: spec.defaultPageSize,
    aliases: Object.entries(TEMPLATE_ALIASES).filter(([, target]) => target === spec.id).map(([alias]) => alias),
    singleColumn: spec.singleColumn,
    atsSafe: spec.atsSafe
  }));
}

/**
 * Recommends a template deterministically based on document language (NEVER nationality)
 * and candidate role title.
 */
function recommendTemplate(dossierOrOpts = {}) {
  const obj = (dossierOrOpts && typeof dossierOrOpts === 'object') ? dossierOrOpts : {};
  const candidate = obj.candidate || (obj.dossier && obj.dossier.candidate) || {};
  const docLang = obj.language || obj.lang;
  const rtl = Boolean(obj.rtl || obj.arabic || docLang === 'ar');
  const titleText = String(obj.targetTitle || obj.roleTitle || candidate.currentTitle || obj.title || '').trim();
  const locationText = String(candidate.location || obj.location || '').trim();
  const pageSize = obj.pageSize || (NORTH_AMERICA_LOC_RE.test(locationText) ? 'Letter' : 'A4');

  if (rtl) {
    return {
      template: 'arabic-rtl',
      pageSize: obj.pageSize || 'A4',
      rationale: 'Document language is Arabic/RTL; selected native arabic-rtl template.'
    };
  }
  if (EXECUTIVE_TITLE_RE.test(titleText)) {
    return {
      template: 'board-brief',
      pageSize,
      rationale: `Executive role ("${titleText}"); selected board-brief template with summary band.`
    };
  }
  if (ENGINEERING_TITLE_RE.test(titleText)) {
    return {
      template: 'jake-engineering',
      pageSize,
      rationale: `Technical/engineering role ("${titleText}"); selected compact jake-engineering template.`
    };
  }
  return {
    template: 'executive-modern',
    pageSize,
    rationale: 'Default general-purpose single-column ATS template.'
  };
}

/**
 * Resolves a template argument: ID, alias, 'auto', raw HTML starting with '<',
 * or a safe file path contained inside the repo's templates/ directory.
 * Throws a descriptive error for unknown IDs or unsafe paths.
 */
function resolveTemplate(nameOrRaw, options = {}) {
  const defaultId = isRtl(options) ? 'arabic-rtl' : 'executive-modern';
  if (nameOrRaw === undefined || nameOrRaw === null || String(nameOrRaw).trim() === '') {
    return { kind: 'builtin', id: defaultId, spec: CV_TEMPLATES[defaultId] };
  }

  const raw = String(nameOrRaw);
  const trimmed = raw.trim();
  if (trimmed.startsWith('<')) {
    return { kind: 'raw', id: 'custom-inline', html: raw };
  }

  const key = trimmed.toLowerCase();
  if (key === 'auto') {
    const rec = recommendTemplate({
      language: options.language || options.lang,
      rtl: options.rtl,
      arabic: options.arabic,
      dossier: options.dossier,
      candidate: options.candidate,
      title: options.title,
      targetTitle: options.targetTitle || options.roleTitle,
      pageSize: options.pageSize
    });
    return { kind: 'builtin', id: rec.template, spec: CV_TEMPLATES[rec.template], recommendation: rec };
  }

  const resolvedId = TEMPLATE_ALIASES[key] || (CV_TEMPLATES[key] ? key : null);
  if (resolvedId) {
    return { kind: 'builtin', id: resolvedId, spec: CV_TEMPLATES[resolvedId] };
  }

  // Safe file path strictly contained inside templates/
  if (/\.(?:html?|tmpl)$/i.test(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const candidatePath = path.resolve(TEMPLATES_DIR, trimmed);
    const rel = path.relative(TEMPLATES_DIR, candidatePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Template path escapes allowed templates directory: "${trimmed}"`);
    }
    if (!fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) {
      throw new Error(`Template file not found in templates/: "${trimmed}"`);
    }
    return { kind: 'raw', id: path.basename(candidatePath), path: candidatePath, html: fs.readFileSync(candidatePath, 'utf8') };
  }

  const validList = [...Object.keys(CV_TEMPLATES), ...Object.keys(TEMPLATE_ALIASES), 'auto'].join(', ');
  throw new Error(`Unknown CV template "${trimmed}". Valid templates: ${validList}`);
}

/**
 * Structured CV content shared by the DOCX, HTML and fallback-PDF renderers, so
 * all three carry the same sections. Only facts present in the dossier are used.
 */
function buildCvModel(cvData, options = {}) {
  const { filterVisibleClaims } = require('./dossier');
  const rawD = (cvData && typeof cvData === 'object') ? cvData : {};
  const d = Array.isArray(rawD.claims)
    ? filterVisibleClaims(rawD, { allowAsk: options.allowAsk }).filteredDossier
    : rawD;
  const c = d.candidate || {};
  const labels = isRtl(options) ? AR_HEADINGS : EN_HEADINGS;
  const str = v => (v === null || v === undefined ? '' : String(v).trim());
  const join = (parts, sep) => parts.map(str).filter(Boolean).join(sep);
  const list = v => (Array.isArray(v) ? v : []);
  const isUnconfirmedEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.pendingConfirmation === true) return true;
    if (entry.status === undefined || entry.status === null) return false;
    return String(entry.status).trim().toUpperCase() !== 'VERIFIED';
  };
  const isCandidateFieldBlocked = (fieldVal, statusKey, extraKey) => {
    if (c.pendingConfirmation === true) return true;
    if (c[statusKey] !== undefined && String(c[statusKey]).trim().toUpperCase() !== 'VERIFIED') return true;
    if (extraKey && c[extraKey] !== undefined && String(c[extraKey]).trim().toUpperCase() !== 'VERIFIED') return true;
    return /\[CONFIRM\]/i.test(str(fieldVal));
  };
  // Unverified ([CONFIRM]) claims, employers, degrees, certs, skills, summary, contact & label never reach a rendered CV.
  const claims = list(d.claims).filter(cl => {
    if (!cl || !str(cl.text)) return false;
    if (cl.pendingConfirmation === true) return false;
    if (cl.status && String(cl.status).trim().toUpperCase() !== 'VERIFIED') return false;
    if (/\[CONFIRM\]/i.test(str(cl.text))) return false;
    return true;
  });
  const allEmployers = list(d.employers).filter(Boolean);
  const allEmployerIds = new Set(allEmployers.map(e => e.id).filter(Boolean));
  const endOf = e => ((e.isCurrent || !e.endYear) ? Infinity : Number(e.endYear));
  const byEndThenStart = (a, b) => {
    const ea = endOf(a), eb = endOf(b);
    return ea === eb ? (Number(b.startYear) || 0) - (Number(a.startYear) || 0) : (eb > ea ? 1 : -1);
  };
  const employers = allEmployers.filter(e => !isUnconfirmedEntry(e)).slice().sort(byEndThenStart);
  const experience = employers.map(e => ({
    heading: join([e.title, e.name], ' | '),
    meta: join([e.location, join([e.startYear, e.isCurrent ? labels.present : e.endYear], ' - ')], ' | '),
    bullets: claims.filter(cl => cl.employerId === e.id).map(cl => str(cl.text))
  }));
  const employerIds = new Set(employers.map(e => e.id));
  const loose = claims.filter(cl => !employerIds.has(cl.employerId) && !allEmployerIds.has(cl.employerId)).map(cl => str(cl.text));
  if (loose.length) experience.push({ heading: '', meta: '', bullets: loose });
  const dated = (a, b, year) => join([join([a, b], ', '), str(year) ? `(${str(year)})` : ''], ' ');
  const content = typeof cvData === 'string' ? cvData : str(d.content);
  const skillsBlocked = (
    d.skillsPendingConfirmation === true ||
    (d.skillsStatus !== undefined && String(d.skillsStatus).trim().toUpperCase() !== 'VERIFIED')
  );
  const rawSkillItems = skillsBlocked
    ? []
    : (Array.isArray(d.skills) ? d.skills : Object.values(d.skills || {}).flat());
  const verifiedSkills = rawSkillItems
    .filter(item => {
      if (item === null || item === undefined) return false;
      if (typeof item === 'object') return !isUnconfirmedEntry(item) && Boolean(item.name) && !/\[CONFIRM\]/i.test(str(item.name));
      return !/\[CONFIRM\]/i.test(str(item));
    })
    .map(item => str(typeof item === 'object' ? item.name : item))
    .filter(Boolean);
  const safeContactField = (val, statusKey) => {
    if (c.pendingConfirmation === true) return '';
    if (statusKey && c[statusKey] !== undefined && String(c[statusKey]).trim().toUpperCase() !== 'VERIFIED') return '';
    const s = str(val);
    return /\[CONFIRM\]/i.test(s) ? '' : s;
  };
  return {
    name: str(c.name),
    title: isCandidateFieldBlocked(c.currentTitle, 'labelStatus', 'titleStatus') ? '' : str(c.currentTitle),
    contact: join([
      safeContactField(c.phone, 'phoneStatus'),
      safeContactField(c.email, 'emailStatus'),
      safeContactField(c.location, 'locationStatus'),
      safeContactField(c.linkedin || c.linkedIn || c.linkedinUrl, 'linkedinStatus')
    ], ' | '),
    summary: isCandidateFieldBlocked(c.summary, 'summaryStatus') ? '' : str(c.summary),
    experience,
    education: list(d.degrees).filter(g => g && !isUnconfirmedEntry(g) && !/\[CONFIRM\]/i.test(str(g.degree))).map(g => dated(g.degree, g.institution, g.year)).filter(Boolean),
    certifications: list(d.certifications).filter(g => g && !isUnconfirmedEntry(g) && !/\[CONFIRM\]/i.test(str(g.name))).map(g => dated(g.name, g.issuer, g.year)).filter(Boolean),
    skills: [...new Set(verifiedSkills)],
    body: content.split('\n').map(l => l.trim()).filter(Boolean)
  };
}

/** Flattens the CV model into ordered { kind, text } blocks (single column, standard ATS headings). */
function cvBlocks(model, options = {}) {
  const labels = isRtl(options) ? AR_HEADINGS : EN_HEADINGS;
  const blocks = [];
  const add = (kind, text) => { if (text) blocks.push({ kind, text }); };
  add('name', model.name);
  add('title', model.title);
  add('contact', model.contact);
  if (model.summary) { add('heading', labels.summary); add('summary', model.summary); }
  if (model.experience.length) {
    add('heading', labels.experience);
    for (const job of model.experience) {
      add('job', job.heading);
      add('meta', job.meta);
      job.bullets.forEach(t => add('bullet', t));
    }
  }
  if (model.education.length) { add('heading', labels.education); model.education.forEach(t => add('body', t)); }
  if (model.certifications.length) { add('heading', labels.certifications); model.certifications.forEach(t => add('body', t)); }
  if (model.skills.length) { add('heading', labels.skills); add('body', model.skills.join(', ')); }
  model.body.forEach(t => add('body', t));
  return blocks;
}

// ============================================================================
// 2b. BIDIRECTIONAL RUN SEGMENTATION (Arabic RTL vs Latin/Numeric/Tech LTR)
// ============================================================================

const MIXED_LTR_TOKEN_RE = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/[^\s<>]+|\+\d[\d\s().-]{6,}\d|(?:C\+\+|C#|F#|\.NET|CI\/CD)|(?:SAR|USD|AED|EUR|GBP)[ \t]*\d[\d,.]*|\d{4}[ \t]*[-–—][ \t]*(?:\d{4}|حتى الآن|Present)|\d[\d,.]*%?|[A-Za-z][A-Za-z0-9+.#/'-]*)/g;
const HAS_ARABIC_RE = /[\u0600-\u06FF]/;

function splitBidiSegments(text) {
  const src = String(text || '');
  if (!HAS_ARABIC_RE.test(src)) {
    return [{ text: src, rtl: false }];
  }
  const segs = [];
  let cursor = 0;
  MIXED_LTR_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MIXED_LTR_TOKEN_RE.exec(src)) !== null) {
    if (m.index > cursor) {
      const arChunk = src.slice(cursor, m.index);
      segs.push({ text: arChunk, rtl: HAS_ARABIC_RE.test(arChunk) || true });
    }
    const token = m[0];
    // Preserve Arabic tail inside mixed date range "2020 - حتى الآن"
    if (/حتى الآن$/.test(token)) {
      const numPart = token.slice(0, token.length - 'حتى الآن'.length);
      if (numPart) segs.push({ text: numPart, rtl: false });
      segs.push({ text: 'حتى الآن', rtl: true });
    } else {
      segs.push({ text: token, rtl: false });
    }
    cursor = m.index + token.length;
  }
  if (cursor < src.length) {
    segs.push({ text: src.slice(cursor), rtl: true });
  }
  return segs.length > 0 ? segs : [{ text: src, rtl: true }];
}

function wrapBdiLtrHtml(text) {
  const src = String(text || '');
  if (!HAS_ARABIC_RE.test(src)) return escapeHtml(src);
  return splitBidiSegments(src).map(seg => {
    const escaped = escapeHtml(seg.text);
    if (!seg.rtl && /[A-Za-z0-9+@#./%-]/.test(seg.text)) {
      return `<bdi dir="ltr">${escaped}</bdi>`;
    }
    return escaped;
  }).join('');
}

// Strict ECMA-376 <w:pPr> child order helper:
// pStyle -> keepNext -> keepLines -> pBdr -> shd -> tabs -> bidi -> spacing -> ind -> jc -> outlineLvl
function composePPr(parts) {
  const order = ['pStyle', 'keepNext', 'keepLines', 'pBdr', 'shd', 'tabs', 'bidi', 'spacing', 'ind', 'jc', 'outlineLvl'];
  let inner = '';
  for (const key of order) {
    if (parts[key]) inner += parts[key];
  }
  return `<w:pPr>${inner}</w:pPr>`;
}

// Paragraph formatting per block kind. Real text only (no tables, no text boxes) so ATS parsers read it.
const DOCX_KINDS = {
  name: { style: 'Title', keepNext: true },
  title: { keepNext: true, sizeOffset: 2 },
  contact: { sizeOffset: -2 },
  heading: { style: 'Heading1', keepNext: true },
  summary: {},
  job: { keepNext: true, bold: true },
  meta: { keepNext: true, italic: true },
  bullet: { isBullet: true, prefix: '\u2022 ' }
};

function resolveDocxOptions(isArabicRtlOrOptions, dossier = null) {
  if (isArabicRtlOrOptions && typeof isArabicRtlOrOptions === 'object') {
    const opts = isArabicRtlOrOptions;
    const rtl = isRtl(opts);
    if (opts.spec && opts.spec.id) {
      return { rtl: rtl || opts.spec.direction === 'rtl', spec: opts.spec, pageSize: opts.pageSize || opts.spec.defaultPageSize || 'A4' };
    }
    const resolveInput = (dossier && typeof dossier === 'object' && !opts.dossier) ? { ...opts, dossier } : opts;
    const requestedTpl = opts.template || 'auto';
    const resolved = requestedTpl === 'auto'
      ? resolvePreferredCvTemplate(dossier || opts.dossier || {}, 'auto', resolveInput)
      : resolveTemplate(requestedTpl, resolveInput);
    const spec = resolved.kind === 'builtin' ? resolved.spec : CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
    const finalRtl = rtl || (resolved.kind === 'builtin' && spec.direction === 'rtl');
    return { rtl: finalRtl, spec, pageSize: opts.pageSize || spec.defaultPageSize || 'A4' };
  }
  const rtl = Boolean(isArabicRtlOrOptions);
  const spec = CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
  return { rtl, spec, pageSize: spec.defaultPageSize || 'A4' };
}

/**
 * Builds word/document.xml from plain text (one paragraph per line) or from
 * { kind, text } blocks produced by cvBlocks().
 */
function buildDocxXml(content, isArabicRtlOrOptions = false) {
  const { rtl: isArabicRtl, spec, pageSize } = resolveDocxOptions(isArabicRtlOrOptions);
  const blocks = Array.isArray(content) ? content.slice()
    : String(content).split('\n').map(line => line.trim()).filter(Boolean).map(text => ({ kind: 'body', text }));
  if (blocks.length === 0) blocks.push({ kind: 'body', text: '' });
  const langAttr = isArabicRtl ? 'xml:lang="ar-SA"' : 'xml:lang="en-US"';
  const fonts = `<w:rFonts w:ascii="${spec.docxFont}" w:hAnsi="${spec.docxFont}" w:cs="${spec.docxCsFont}"/>`;
  const headingFonts = `<w:rFonts w:ascii="${spec.docxHeadingFont}" w:hAnsi="${spec.docxHeadingFont}" w:cs="${spec.docxCsFont}"/>`;
  const pageDims = pageSize === 'Letter' ? { w: 12240, h: 15840, margin: 1008 } : { w: 11906, h: 16838, margin: 1134 };

  const xmlParagraphs = blocks.map(({ kind, text }) => {
    const k = DOCX_KINDS[kind] || {};
    const pParts = {};
    if (k.style) pParts.pStyle = `<w:pStyle w:val="${k.style}"/>`;
    if (k.keepNext) pParts.keepNext = '<w:keepNext/>';
    if (kind === 'heading') {
      pParts.pBdr = `<w:pBdr><w:bottom w:val="single" w:sz="${spec.docxHeadingBorderSz}" w:space="1" w:color="${spec.docxHeadingBorderColor}"/></w:pBdr>`;
      pParts.spacing = `<w:spacing w:before="${spec.docxHeadingBefore}" w:after="${spec.docxHeadingAfter}"/>`;
      pParts.outlineLvl = '<w:outlineLvl w:val="0"/>';
    }
    if (kind === 'summary' && spec.docxShadedSummary) {
      pParts.shd = '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>';
      pParts.spacing = `<w:spacing w:before="60" w:after="${spec.docxSpacingAfter + 40}"/>`;
    }
    if (isArabicRtl && (kind === 'job' || kind === 'meta') && String(text).includes('\t')) {
      pParts.tabs = `<w:tabs><w:tab w:val="end" w:pos="${pageDims.w - pageDims.margin * 2}"/></w:tabs>`;
    }
    if (isArabicRtl) pParts.bidi = '<w:bidi/>';
    if (k.isBullet) {
      // RTL bullets indent from start (right edge); LTR keeps w:left.
      pParts.ind = isArabicRtl
        ? '<w:ind w:start="360" w:hanging="180"/>'
        : '<w:ind w:left="360" w:hanging="180"/>';
    }
    // NEVER emit <w:jc w:val="right"/> on bidi paragraphs; use start.
    const centeredHeader = !isArabicRtl && spec.docxCenterHeader && (kind === 'name' || kind === 'title' || kind === 'contact');
    pParts.jc = centeredHeader
      ? '<w:jc w:val="center"/>'
      : (isArabicRtl ? '<w:jc w:val="start"/>' : '<w:jc w:val="left"/>');

    const pPr = composePPr(pParts);
    const baseSize = kind === 'name' ? spec.docxTitleSize
      : (kind === 'heading' ? spec.docxHeadingSize : Math.max(16, spec.docxSize + (k.sizeOffset || 0)));
    const szTag = `<w:sz w:val="${baseSize}"/><w:szCs w:val="${baseSize}"/>`;
    const runFont = kind === 'heading' || kind === 'name' ? headingFonts : fonts;
    const styleTags = (k.bold ? '<w:b/><w:bCs/>' : '') + (k.italic ? '<w:i/><w:iCs/>' : '');
    const fullText = (k.prefix || '') + String(text);

    let runsXml;
    if (isArabicRtl || HAS_ARABIC_RE.test(fullText)) {
      const segs = splitBidiSegments(fullText);
      runsXml = segs.map(seg => {
        const rtlTag = seg.rtl ? '<w:rtl/>' : '<w:rtl w:val="0"/>';
        const langTag = '<w:lang w:val="en-US" w:bidi="ar-SA"/>';
        const rPr = `<w:rPr>${runFont}${styleTags}${szTag}${rtlTag}${langTag}</w:rPr>`;
        const spaceAttr = /^\s|\s$/.test(seg.text) ? ' xml:space="preserve"' : '';
        return `<w:r>${rPr}<w:t${spaceAttr}>${escapeXml(seg.text)}</w:t></w:r>`;
      }).join('');
    } else {
      const rPr = `<w:rPr>${runFont}${styleTags}${szTag}</w:rPr>`;
      runsXml = `<w:r>${rPr}<w:t>${escapeXml(fullText)}</w:t></w:r>`;
    }
    return `    <w:p>${pPr}${runsXml}</w:p>`;
  }).join('\n');

  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<w:document ${langAttr} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
    `  <w:body>`,
    xmlParagraphs,
    `    <w:sectPr><w:pgSz w:w="${pageDims.w}" w:h="${pageDims.h}"/><w:pgMar w:top="${pageDims.margin}" w:right="${pageDims.margin}" w:bottom="${pageDims.margin}" w:left="${pageDims.margin}" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>`,
    `  </w:body>`,
    `</w:document>`
  ].join('\n');
}

class DocxGenerator {
  static createContentTypesXml() {
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
      `  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
      `  <Default Extension="xml" ContentType="application/xml"/>`,
      `  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
      `  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`,
      `</Types>`
    ].join('\n');
  }

  static createRelsXml() {
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>`,
      `</Relationships>`
    ].join('\n');
  }

  static createDocumentRelsXml() {
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
      `</Relationships>`
    ].join('\n');
  }

  static createStylesXml(spec = CV_TEMPLATES['executive-modern']) {
    const s = spec || CV_TEMPLATES['executive-modern'];
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
      `  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">`,
      `    <w:name w:val="Normal"/>`,
      `    <w:pPr><w:spacing w:after="${s.docxSpacingAfter}"/></w:pPr>`,
      `    <w:rPr>`,
      `      <w:rFonts w:ascii="${s.docxFont}" w:hAnsi="${s.docxFont}" w:cs="${s.docxCsFont}"/>`,
      `      <w:sz w:val="${s.docxSize}"/><w:szCs w:val="${s.docxSize}"/>`,
      `    </w:rPr>`,
      `  </w:style>`,
      `  <w:style w:type="paragraph" w:styleId="Title">`,
      `    <w:name w:val="Title"/><w:basedOn w:val="Normal"/>`,
      `    <w:pPr><w:spacing w:after="40"/></w:pPr>`,
      `    <w:rPr><w:rFonts w:ascii="${s.docxHeadingFont}" w:hAnsi="${s.docxHeadingFont}" w:cs="${s.docxCsFont}"/><w:b/><w:bCs/><w:sz w:val="${s.docxTitleSize}"/><w:szCs w:val="${s.docxTitleSize}"/></w:rPr>`,
      `  </w:style>`,
      `  <w:style w:type="paragraph" w:styleId="Heading1">`,
      `    <w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>`,
      `    <w:pPr><w:keepNext/><w:pBdr><w:bottom w:val="single" w:sz="${s.docxHeadingBorderSz}" w:space="1" w:color="${s.docxHeadingBorderColor}"/></w:pBdr><w:spacing w:before="${s.docxHeadingBefore}" w:after="${s.docxHeadingAfter}"/><w:outlineLvl w:val="0"/></w:pPr>`,
      `    <w:rPr><w:rFonts w:ascii="${s.docxHeadingFont}" w:hAnsi="${s.docxHeadingFont}" w:cs="${s.docxCsFont}"/><w:b/><w:bCs/><w:sz w:val="${s.docxHeadingSize}"/><w:szCs w:val="${s.docxHeadingSize}"/></w:rPr>`,
      `  </w:style>`,
      `</w:styles>`
    ].join('\n');
  }

  /**
   * Builds a complete .docx buffer from text or CV object.
   */
  static buildDocxBuffer(contentOrCv, isArabicRtlOrOptions = false) {
    const resolvedOpts = resolveDocxOptions(isArabicRtlOrOptions, contentOrCv);
    const model = buildCvModel(contentOrCv, { rtl: resolvedOpts.rtl, allowAsk: resolvedOpts.allowAsk });
    const documentXml = buildDocxXml(cvBlocks(model, { rtl: resolvedOpts.rtl }), resolvedOpts);

    const zip = new MiniZipBuilder();
    zip.addFile('[Content_Types].xml', DocxGenerator.createContentTypesXml());
    zip.addFile('_rels/.rels', DocxGenerator.createRelsXml());
    zip.addFile('word/_rels/document.xml.rels', DocxGenerator.createDocumentRelsXml());
    zip.addFile('word/styles.xml', DocxGenerator.createStylesXml(resolvedOpts.spec));
    zip.addFile('word/document.xml', documentXml);

    return zip.build();
  }
}

// ============================================================================
// 3. BINARY PDF 1.4 STRUCTURED WRITER (PdfGenerator)
// ============================================================================

const FONT_PAGE = { width: 595, height: 842, margin: 42, lineHeight: 14, titleSize: 16, bodySize: 10, linesPerPage: 48 };

const PDF_NON_LATIN_MESSAGE = 'PDF_UNAVAILABLE: this document contains Arabic or other non-Latin text, which the built-in PDF writer cannot render, and headless Chrome/Edge printing is not available. Use the DOCX or HTML output instead, or install Chrome/Edge (or set CHROME_PATH) and retry.';

/** Maps text to what the WinAnsi-encoded fallback fonts can show. Throws rather than writing mojibake. */
function toPdfText(value) {
  const text = String(value === null || value === undefined ? '' : value)
    .replace(/[\u2013\u2014\u2212]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2022\u25CF\u25AA]/g, '-').replace(/\u2026/g, '...').replace(/\u00A0/g, ' ');
  if (/(?![\u0000-\u00FF])\p{L}/u.test(text)) throw new Error(PDF_NON_LATIN_MESSAGE);
  return text.replace(/[^\x20-\x7E\xA1-\xFF]/g, '?');
}

function wrapWords(text, width) {
  const lines = [];
  let cur = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + word.length > width) { lines.push(cur); cur = word; } else cur = cur ? `${cur} ${word}` : word;
    while (cur.length > width) { lines.push(cur.slice(0, width)); cur = cur.slice(width); }
  }
  if (cur) lines.push(cur);
  return lines;
}

class PdfGenerator {
  /**
   * Generates a valid multi-page binary PDF 1.4 buffer (fallback writer).
   * Starts with %PDF- and ends with %%EOF. Content is word-wrapped and paginated,
   * never truncated. `content` is text, or an array of lines / { text, bold }
   * entries ('' = blank spacer). Latin text only: throws PDF_UNAVAILABLE on Arabic etc.
   */
  static generatePdf(title, content) {
    const esc = s => s.replace(/[()\\]/g, '\\$&');
    const safeTitle = esc(toPdfText(title || 'Document'));
    const wrapped = [];
    for (const entry of (Array.isArray(content) ? content : String(content || '').split('\n'))) {
      const bold = Boolean(entry && entry.bold);
      const line = toPdfText(entry && typeof entry === 'object' ? entry.text : entry).trim();
      if (!line) {
        if (wrapped.length && wrapped[wrapped.length - 1].text) wrapped.push({ text: '' });
        continue;
      }
      for (const part of wrapWords(line, 90)) wrapped.push({ text: esc(part), bold });
    }
    const pages = [];
    for (let i = 0; i < Math.max(wrapped.length, 1); i += FONT_PAGE.linesPerPage) {
      pages.push(wrapped.slice(i, i + FONT_PAGE.linesPerPage));
    }

    const objects = [];
    objects.push({ id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' });
    const fontBoldId = 3 + pages.length * 2;
    const fontId = fontBoldId + 1;
    const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ');
    objects.push({ id: 2, body: `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>` });

    pages.forEach((pageLines, p) => {
      const contentId = 4 + p * 2;
      const streamOps = ['BT'];
      if (p === 0) {
        streamOps.push(`/F1 ${FONT_PAGE.titleSize} Tf`, `${FONT_PAGE.margin} 780 Td`, `(${safeTitle}) Tj`, '0 -24 Td');
      } else {
        streamOps.push(`${FONT_PAGE.margin} 790 Td`);
      }
      for (const line of pageLines) {
        if (line.text) streamOps.push(`/${line.bold ? 'F1' : 'F2'} ${FONT_PAGE.bodySize} Tf`, `(${line.text}) Tj`);
        streamOps.push(`0 -${FONT_PAGE.lineHeight} Td`);
      }
      streamOps.push('ET');
      const streamContent = streamOps.join('\n');
      objects.push({
        id: 3 + p * 2,
        body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${FONT_PAGE.width} ${FONT_PAGE.height}] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontBoldId} 0 R /F2 ${fontId} 0 R >> >> >>`
      });
      // The file is written as latin1 below, so the stream length is counted the same way.
      objects.push({ id: contentId, body: `<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}\nendstream` });
    });

    objects.push({ id: fontBoldId, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>' });
    objects.push({ id: fontId, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' });
    objects.sort((a, b) => a.id - b.id);

    // Assemble binary output with cross-reference table
    let output = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
    const xrefOffsets = [0]; // Entry 0 is free

    for (const obj of objects) {
      xrefOffsets[obj.id] = Buffer.byteLength(output, 'binary');
      output += `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
    }

    const startXref = Buffer.byteLength(output, 'binary');

    output += `xref\n0 ${objects.length + 1}\n`;
    output += '0000000000 65535 f \n';
    for (let i = 1; i <= objects.length; i++) {
      const offsetStr = String(xrefOffsets[i]).padStart(10, '0');
      output += `${offsetStr} 00000 n \n`;
    }

    output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
    output += `startxref\n${startXref}\n%%EOF\n`;

    return Buffer.from(output, 'binary');
  }
}

// ============================================================================
// 3b. HEADLESS BROWSER PRINT DRIVER + TEMPLATE RENDERER
// ============================================================================

const BROWSER_CANDIDATES = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Chromium\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ],
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable']
};

/** Finds a system Chrome/Chromium/Edge executable, or null. */
function findBrowserExecutable(options = {}) {
  const override = options.chromePath || process.env.CHROME_PATH || process.env.CREW_CHROME_PATH;
  if (override) return fs.existsSync(override) ? override : null;
  if (process.env.CREW_NO_BROWSER_PDF === '1') return null;
  const platform = process.platform;
  const candidates = [...(BROWSER_CANDIDATES[platform] || BROWSER_CANDIDATES.linux)];
  if (platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  }
  for (const cand of candidates) {
    if (path.isAbsolute(cand)) {
      if (fs.existsSync(cand)) return cand;
    } else {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (dir && fs.existsSync(path.join(dir, cand))) return path.join(dir, cand);
      }
    }
  }
  return null;
}

/**
 * Prints HTML to PDF via headless browser using an isolated temporary profile
 * so running Chrome/Edge windows on Windows never cause singleton-IPC hangs.
 * Returns Buffer or null (never throws).
 */
function printHtmlToPdf(html, browserOrOptions = {}, maybeOptions = null) {
  const options = typeof browserOrOptions === 'string'
    ? { ...(maybeOptions || {}), browserPath: browserOrOptions }
    : (browserOrOptions || {});
  if (process.env.CREW_NO_BROWSER_PDF === '1') return null;
  const browser = options.browser === false ? null : (options.browserPath || findBrowserExecutable(options));
  if (!browser) return null;
  const baseTmp = options.tmpDir || os.tmpdir();
  let workDir = null;
  let profileDir = null;
  const stamp = `crew-pdf-${process.pid}-${Date.now()}`;
  let pdfPath = options.outPath ? path.resolve(options.outPath) : null;
  try {
    workDir = fs.mkdtempSync(path.join(baseTmp, 'crew-pdf-'));
    profileDir = path.join(workDir, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const htmlPath = path.join(workDir, `${stamp}.html`);
    if (!pdfPath) pdfPath = path.join(workDir, `${stamp}.pdf`);
    fs.writeFileSync(htmlPath, html, 'utf8');
    execFileSync(browser, [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-gpu',
      '--no-sandbox',
      '--no-pdf-header-footer',
      `--print-to-pdf=${pdfPath}`,
      pathToFileURL(htmlPath).href
    ], { timeout: options.timeoutMs || 30000, stdio: ['ignore', 'ignore', 'pipe'] });
    const buf = fs.readFileSync(pdfPath);
    return buf.length > 0 ? buf : null;
  } catch (err) {
    if (!options.quiet) console.warn(`[DocGenerator] Headless-browser PDF failed (${err.message}); falling back to built-in PDF writer.`);
    return null;
  } finally {
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (_) {}
    }
  }
}

function lookupPath(obj, dotted) {
  let cur = obj;
  for (const key of String(dotted).split('.')) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return '';
    if (cur === null || cur === undefined || !Object.prototype.hasOwnProperty.call(cur, key)) return '';
    cur = cur[key];
  }
  if (Array.isArray(cur)) return cur.join(', ');
  return cur === null || cur === undefined ? '' : String(cur);
}

/** Renders {{dotted.path}} and {{#each list}}...{{/each}} blocks with HTML escaping and safe function replacers. */
function renderTemplate(template, data = {}, options = {}) {
  const esc = options.escape === false ? (v => String(v)) : escapeHtml;
  let out = String(template || '');
  out = out.replace(/\{\{#each\s+([\w.]+)\}\}([\s\S]*?)\{\{\/each\}\}/g, (_, listPath, block) => {
    let list = data;
    for (const key of listPath.split('.')) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return '';
      list = (list && Object.prototype.hasOwnProperty.call(list, key)) ? list[key] : undefined;
    }
    if (!Array.isArray(list)) return '';
    return list.map(item => block
      .replace(/\{\{this\}\}/g, () => esc(item))
      .replace(/\{\{([\w.]+)\}\}/g, (m, p) => {
        const v = lookupPath(item, p);
        return esc(v !== '' ? v : lookupPath(data, p));
      })).join('');
  });
  return out.replace(/\{\{([\w.]+)\}\}/g, (_, p) => esc(lookupPath(data, p)));
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildTemplateCss(spec, pageSize, rtl) {
  const pg = pageSize || spec.defaultPageSize || 'A4';
  const headingCase = rtl ? 'text-transform:none;letter-spacing:0;' : 'text-transform:uppercase;letter-spacing:.05em;';
  const summaryCss = spec.cssSummaryBand
    ? '.summary{background:#f2f4f7;border-inline-start:3px solid ' + spec.cssAccent + ';padding:8px 12px;margin:4px 0 10px}'
    : '';
  return [
    `@page{size:${pg};margin:${spec.cssMargin}}`,
    `body.tpl-${spec.id}{font-family:${spec.cssFont};font-size:${spec.cssBodySize};color:#1a1a1a;line-height:${spec.cssLineHeight};margin:0}`,
    `.tpl-${spec.id} h1{font-family:${spec.cssHeadingFont};font-size:20pt;margin:0 0 2px;text-align:${spec.cssHeaderAlign};color:${spec.cssAccent}}`,
    `.tpl-${spec.id} .title,.tpl-${spec.id} .contact{text-align:${spec.cssHeaderAlign}}`,
    `.tpl-${spec.id} h2{font-family:${spec.cssHeadingFont};font-size:11.5pt;${headingCase}color:${spec.cssAccent};border-bottom:${spec.cssRuleStyle};margin:14px 0 6px;padding-bottom:2px}`,
    `.tpl-${spec.id} h3{font-size:10.5pt;margin:8px 0 0}`,
    `.tpl-${spec.id} p{margin:0 0 4px}`,
    `.tpl-${spec.id} .meta{color:#555;font-style:italic}`,
    `.tpl-${spec.id} ul{margin:2px 0 6px;padding-inline-start:18px}`,
    `.tpl-${spec.id} h2,.tpl-${spec.id} h3,.tpl-${spec.id} .meta{break-after:avoid}`,
    `.tpl-${spec.id} li{break-inside:avoid}`,
    summaryCss
  ].filter(Boolean).join('');
}

const HTML_TAGS = { name: 'h1', heading: 'h2', job: 'h3', bullet: 'li' };

/** Renders cvBlocks() as semantic single-column HTML (h1/h2/h3/p/ul only, no layout tables). */
function blocksToHtml(blocks, options = {}) {
  const rtl = isRtl(options);
  const out = [];
  let inList = false;
  for (const { kind, text } of blocks) {
    if ((kind === 'bullet') !== inList) { out.push(inList ? '</ul>' : '<ul>'); inList = !inList; }
    const content = rtl ? wrapBdiLtrHtml(text) : escapeHtml(text);
    const tag = HTML_TAGS[kind];
    out.push(tag ? `<${tag}>${content}</${tag}>` : `<p class="${kind}">${content}</p>`);
  }
  if (inList) out.push('</ul>');
  return out.join('\n');
}

/** Builds a complete print-ready CV HTML document. RTL when requested (language === 'ar' or template === 'arabic-rtl'). */
function renderCvHtml(cvData, options = {}) {
  const resolved = options.templateSpec
    ? { kind: 'builtin', id: options.templateSpec.id, spec: options.templateSpec }
    : resolvePreferredCvTemplate(cvData, options.template || 'auto', { ...options, dossier: cvData });
  if (resolved.kind === 'raw') {
    return renderTemplate(resolved.html, cvTemplateData(cvData, options));
  }
  const rtl = isRtl(options) || (resolved.kind === 'builtin' && resolved.spec.direction === 'rtl');
  const model = buildCvModel(cvData, { rtl, allowAsk: options.allowAsk });
  const spec = resolved.kind === 'builtin' ? resolved.spec : CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
  const css = buildTemplateCss(spec, options.pageSize || spec.defaultPageSize, rtl);
  return [
    '<!DOCTYPE html>', `<html lang="${rtl ? 'ar' : (options.lang || 'en')}" dir="${rtl ? 'rtl' : 'ltr'}">`, '<head><meta charset="utf-8">',
    `<title>${escapeHtml(options.title || model.name || 'Curriculum Vitae')}</title>`, `<style>${css}</style></head><body class="tpl-${spec.id}">`,
    blocksToHtml(cvBlocks(model, { rtl }), { rtl }),
    '</body></html>'
  ].join('\n');
}

/** Template data: the raw dossier plus `cv` (escaped, pre-rendered sections) for {{cv.html}} shells. */
function cvTemplateData(cvData, options = {}) {
  const rtl = isRtl(options);
  const { filterVisibleClaims } = require('./dossier');
  const raw = (cvData && typeof cvData === 'object') ? cvData : { content: cvData };
  const safeClaims = Array.isArray(raw.claims)
    ? filterVisibleClaims(raw, { allowAsk: options.allowAsk }).visible.filter(c => c && (c.status === 'VERIFIED' || !c.status) && c.pendingConfirmation !== true)
    : undefined;
  const model = buildCvModel(raw, { rtl, allowAsk: options.allowAsk });
  return {
    ...raw,
    ...(safeClaims !== undefined ? { claims: safeClaims } : {}),
    cv: { html: blocksToHtml(cvBlocks(model, { rtl }), { rtl }), name: escapeHtml(model.name), lang: rtl ? 'ar' : (options.lang || 'en'), dir: rtl ? 'rtl' : 'ltr' }
  };
}

/** Builds a complete print-ready cover-letter HTML document. */
function renderCoverLetterHtml(clData, options = {}) {
  const d = (clData && typeof clData === 'object') ? clData : {};
  const content = typeof clData === 'string' ? clData : (d.content || '');
  const rtl = isRtl(options);
  const paras = String(content).split(/\n+/).map(p => p.trim()).filter(Boolean)
    .map(p => `<p dir="auto">${rtl ? wrapBdiLtrHtml(p) : escapeHtml(p)}</p>`).join('\n');
  const spec = CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
  const css = buildTemplateCss(spec, options.pageSize || spec.defaultPageSize, rtl);
  return [
    '<!DOCTYPE html>', `<html lang="${rtl ? 'ar' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}">`,
    '<head><meta charset="utf-8">', `<title>${escapeHtml(options.title || 'Cover Letter')}</title>`,
    `<style>${css}</style></head><body class="tpl-${spec.id}">`, paras, '</body></html>'
  ].join('\n');
}

/** Lines for the fallback PDF writer: same sections as the DOCX; keeps candidate name when title differs (e.g. "Resume"). */
function cvPdfLines(model, title) {
  const lines = [];
  for (const { kind, text } of cvBlocks(model)) {
    if (kind === 'name') {
      if (title && title !== text) lines.push({ text, bold: true });
      continue;
    }
    if (kind === 'heading') lines.push('', { text: text.toUpperCase(), bold: true });
    else lines.push({ text: (kind === 'bullet' ? '- ' : '') + text, bold: kind === 'job' });
  }
  return lines;
}

// ============================================================================
// 3c. PLAIN-TEXT ATS SIMULATOR & O(N) TEXT-LAYER VERIFIER
// ============================================================================

/**
 * Renders a single-column UTF-8 / LF plain-text ATS simulation of the CV.
 * Uses hyphen bullets, logical order, localized Arabic headings when RTL,
 * and omits unverified [CONFIRM] claims (handled by buildCvModel).
 */
function renderPlainTextAts(cvData, options = {}) {
  const rtl = isRtl(options);
  const model = buildCvModel(cvData, { rtl, allowAsk: options.allowAsk });
  const blocks = cvBlocks(model, { rtl });
  const lines = [];
  for (const { kind, text } of blocks) {
    if (kind === 'heading') {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      lines.push(rtl ? text : text.toUpperCase());
    } else if (kind === 'bullet') {
      lines.push(`- ${text}`);
    } else if (kind === 'job') {
      if (lines.length > 0 && lines[lines.length - 1] !== '' && lines[lines.length - 1] !== (rtl ? AR_HEADINGS.experience : EN_HEADINGS.experience.toUpperCase())) {
        lines.push('');
      }
      lines.push(text);
    } else {
      lines.push(text);
    }
  }
  return lines.join('\n') + '\n';
}

const ENTITY_MAP = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—'
});

function decodeEntitiesSinglePass(str) {
  return String(str || '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, code) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const cp = parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (code.startsWith('#')) {
      const cp = parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITY_MAP[code] !== undefined ? ENTITY_MAP[code] : m;
  });
}

function unzipEntryText(zipBuf, targetName) {
  let off = 0;
  while (off + 30 <= zipBuf.length && zipBuf.readUInt32LE(off) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(off + 8);
    const compSize = zipBuf.readUInt32LE(off + 18);
    const nameLen = zipBuf.readUInt16LE(off + 26);
    const extraLen = zipBuf.readUInt16LE(off + 28);
    const name = zipBuf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (name === targetName) {
      const payload = zipBuf.subarray(dataStart, dataEnd);
      return (method === 8 ? zlib.inflateRawSync(payload) : payload).toString('utf8');
    }
    off = dataEnd;
  }
  return '';
}

function extractTextFromDocxBuffer(buf) {
  const xml = unzipEntryText(buf, 'word/document.xml');
  if (!xml) return '';
  const paras = xml.split(/<\/w:p>/);
  const out = [];
  for (const p of paras) {
    const parts = [];
    for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
      parts.push(decodeEntitiesSinglePass(m[1]));
    }
    if (parts.length > 0) out.push(parts.join(''));
  }
  return out.join('\n');
}

/**
 * Linear O(N) removal of `<script>...</script>` or `<style>...</style>` blocks.
 * Unclosed opening tags discard to end-of-string (HTML5 raw-text semantics) without backtracking.
 */
function stripRawTextElementLinear(html, tagName) {
  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  const len = html.length;
  let out = '';
  let pos = 0;

  while (pos < len) {
    const openIdx = lower.indexOf(openToken, pos);
    if (openIdx === -1) {
      out += html.slice(pos);
      break;
    }
    const nextChar = lower[openIdx + openToken.length] || '';
    const isTagBoundary = nextChar === '>' || nextChar === '/' || nextChar === ' ' || nextChar === '\t' || nextChar === '\n' || nextChar === '\r' || nextChar === '\f';
    if (!isTagBoundary) {
      out += html.slice(pos, openIdx + openToken.length);
      pos = openIdx + openToken.length;
      continue;
    }
    out += html.slice(pos, openIdx);
    out += ' ';
    const openEnd = lower.indexOf('>', openIdx + openToken.length);
    if (openEnd === -1) {
      break; // Unclosed opening tag consumes remaining input linearly
    }
    const closeIdx = lower.indexOf(closeToken, openEnd + 1);
    if (closeIdx === -1) {
      break; // Unclosed <script>/<style> consumes to EOF linearly
    }
    const closeEnd = lower.indexOf('>', closeIdx + closeToken.length);
    if (closeEnd === -1) {
      break;
    }
    pos = closeEnd + 1;
  }
  return out;
}

function extractTextFromHtmlBuffer(buf) {
  const html = buf.toString('utf8');
  const noScript = stripRawTextElementLinear(html, 'script');
  const noStyle = stripRawTextElementLinear(noScript, 'style');
  const stripped = noStyle
    .replace(/<\/?(?:p|div|li|h[1-6]|br|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntitiesSinglePass(stripped);
}

/**
 * Pure O(N) linear normalizer for extracted PDF text (handles Arabic Presentation Forms
 * via ICU NFKC, strips tashkeel/tatweel/BiDi format controls in one pass, collapses spaces).
 */
function normalizePdfTextLinear(raw) {
  if (!raw) return '';
  const nfkc = String(raw).normalize('NFKC');
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < nfkc.length; i++) {
    const code = nfkc.charCodeAt(i);
    // Skip tashkeel (064B-065F, 0670), tatweel (0640), ALM (061C), ZW/BiDi (200B-200F, 202A-202E, 2060-206F, FEFF, 00AD)
    if (code === 0x0640 || code === 0x0670 || code === 0x061C || code === 0xFEFF || code === 0x00AD ||
        (code >= 0x064B && code <= 0x065F) ||
        (code >= 0x200B && code <= 0x200F) ||
        (code >= 0x202A && code <= 0x202E) ||
        (code >= 0x2060 && code <= 0x206F)) {
      continue;
    }
    if (code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D || code === 0xA0) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else if (code === 0x06CC) {
      // Chrome/Skia PDF font subsetting can emit Farsi Yeh (U+06CC) for Arabic Yeh (U+064A).
      out += '\u064A';
      prevSpace = false;
    } else if (code === 0x06A9) {
      // Likewise map Keheh (U+06A9) to Arabic Kaf (U+0643) for comparison.
      out += '\u0643';
      prevSpace = false;
    } else {
      out += nfkc[i];
      prevSpace = false;
    }
  }
  return out.trim();
}

function parseToUnicodeCMap(cmapText) {
  const map = new Map();
  const hexToStr = (hex) => {
    const clean = hex.replace(/\s+/g, '');
    if (clean.length % 4 === 0 && clean.length >= 4) {
      let s = '';
      for (let i = 0; i < clean.length; i += 4) {
        s += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
      }
      return s;
    }
    if (clean.length % 2 === 0 && clean.length >= 2) {
      let s = '';
      for (let i = 0; i < clean.length; i += 2) {
        s += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
      }
      return s;
    }
    return '';
  };

  for (const sec of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of sec[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(pair[1].toUpperCase(), hexToStr(pair[2]));
    }
  }
  for (const sec of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const line of sec[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const start = parseInt(line[1], 16);
      const end = parseInt(line[2], 16);
      const dstStart = parseInt(line[3], 16);
      const keyWidth = line[1].length;
      if (end - start <= 1024) {
        for (let code = start; code <= end; code++) {
          const key = code.toString(16).toUpperCase().padStart(keyWidth, '0');
          const cp = dstStart + (code - start);
          if (cp >= 0 && cp <= 0x10ffff) map.set(key, String.fromCodePoint(cp));
        }
      }
    }
  }
  return map;
}

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const nxt = raw[++i];
      if (nxt === 'n') out += '\n';
      else if (nxt === 'r') out += '\r';
      else if (nxt === 't') out += '\t';
      else if (nxt === 'b') out += '\b';
      else if (nxt === 'f') out += '\f';
      else if (nxt === '(' || nxt === ')' || nxt === '\\') out += nxt;
      else if (nxt >= '0' && nxt <= '7') {
        let oct = nxt;
        while (oct.length < 3 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') {
          oct += raw[++i];
        }
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += nxt;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function decodePdfHexWithCMap(hex, cmap) {
  const clean = hex.replace(/\s+/g, '').toUpperCase();
  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) lookup first, then 2-hex-digit
    if (clean.length % 4 === 0) {
      let s = '';
      let hit = false;
      for (let i = 0; i < clean.length; i += 4) {
        const key = clean.slice(i, i + 4);
        if (cmap.has(key)) { s += cmap.get(key); hit = true; }
      }
      if (hit) return s;
    }
    if (clean.length % 2 === 0) {
      let s = '';
      for (let i = 0; i < clean.length; i += 2) {
        const key = clean.slice(i, i + 2);
        s += cmap.has(key) ? cmap.get(key) : String.fromCharCode(parseInt(key, 16));
      }
      return s;
    }
  }
  if (clean.length % 4 === 0 && clean.startsWith('FEFF')) {
    let s = '';
    for (let i = 4; i < clean.length; i += 4) s += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    return s;
  }
  if (clean.length % 2 === 0) {
    let s = '';
    for (let i = 0; i < clean.length; i += 2) s += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
    return s;
  }
  return '';
}

function extractTextFromPdfBuffer(buf) {
  const latin = buf.toString('latin1');
  if (!latin.startsWith('%PDF-')) return '';

  // Collect all streams linearly (decompress /FlateDecode where applicable)
  const streams = [];
  const mergedCMap = new Map();
  let pos = 0;
  while (pos < latin.length) {
    const sIdx = latin.indexOf('stream', pos);
    if (sIdx === -1) break;
    const dictStart = Math.max(0, latin.lastIndexOf('<<', sIdx));
    const dict = latin.slice(dictStart, sIdx);
    let dataStart = sIdx + 6;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
    else if (latin[dataStart] === '\n' || latin[dataStart] === '\r') dataStart += 1;
    const eIdx = latin.indexOf('endstream', dataStart);
    if (eIdx === -1) break;
    let dataEnd = eIdx;
    while (dataEnd > dataStart && (latin[dataEnd - 1] === '\n' || latin[dataEnd - 1] === '\r')) dataEnd--;

    let decoded = '';
    const slice = buf.subarray(dataStart, dataEnd);
    if (/\/FlateDecode/.test(dict)) {
      try { decoded = zlib.inflateSync(slice).toString('latin1'); } catch (_) { decoded = ''; }
    } else {
      decoded = slice.toString('latin1');
    }

    if (decoded.includes('beginbfchar') || decoded.includes('beginbfrange')) {
      for (const [k, v] of parseToUnicodeCMap(decoded).entries()) mergedCMap.set(k, v);
    } else if (decoded.includes('BT') && (decoded.includes('Tj') || decoded.includes('TJ'))) {
      streams.push(decoded);
    }
    pos = eIdx + 9;
  }

  const pieces = [];
  for (const st of streams) {
    let i = 0;
    while (i < st.length) {
      const ch = st[i];
      if (ch === '(') {
        let depth = 1;
        let j = i + 1;
        while (j < st.length && depth > 0) {
          if (st[j] === '\\') { j += 2; continue; }
          if (st[j] === '(') depth++;
          else if (st[j] === ')') depth--;
          j++;
        }
        pieces.push(decodePdfLiteralString(st.slice(i + 1, j - 1)));
        i = j;
      } else if (ch === '<' && st[i + 1] !== '<') {
        const end = st.indexOf('>', i + 1);
        if (end === -1) break;
        const inner = st.slice(i + 1, end);
        if (/^[0-9A-Fa-f\s]+$/.test(inner) && inner.trim().length > 0) {
          pieces.push(decodePdfHexWithCMap(inner, mergedCMap));
        }
        i = end + 1;
      } else {
        i++;
      }
    }
  }
  return pieces.join(' ');
}

/**
 * Reverses an Arabic string into visual glyph order while keeping lam-alef
 * ligature digraphs (لا, لأ, لإ, لآ) atomic — matching Chrome/Skia PDF streams.
 * Pure O(N) linear pass.
 */
function reverseArabicKeepingLigatures(str) {
  const units = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const nxt = str[i + 1];
    if (ch === '\u0644' && (nxt === '\u0627' || nxt === '\u0623' || nxt === '\u0625' || nxt === '\u0622')) {
      units.push(ch + nxt);
      i++;
    } else {
      units.push(ch);
    }
  }
  return units.reverse().join('');
}

/**
 * Inspects the ATS-readable text layer of a .docx, .html, .txt, or .pdf file/buffer.
 * Runs in linear O(N) time even on very large Arabic Presentation Form streams.
 */
function inspectAtsTextLayer(filePathOrBuffer, expectedTerms = [], options = {}) {
  const startMs = Date.now();
  let buf;
  let fmt = options.format ? String(options.format).toLowerCase().replace(/^\./, '') : '';
  if (Buffer.isBuffer(filePathOrBuffer)) {
    buf = filePathOrBuffer;
    if (!fmt) {
      if (buf.subarray(0, 5).toString('latin1') === '%PDF-') fmt = 'pdf';
      else if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) fmt = 'docx';
      else if (/^\s*</.test(buf.subarray(0, 64).toString('utf8'))) fmt = 'html';
      else fmt = 'txt';
    }
  } else {
    const filePath = String(filePathOrBuffer || '');
    buf = fs.readFileSync(filePath);
    if (!fmt) fmt = path.extname(filePath).toLowerCase().replace(/^\./, '') || 'txt';
  }

  let rawText = '';
  if (fmt === 'docx') rawText = extractTextFromDocxBuffer(buf);
  else if (fmt === 'html' || fmt === 'htm') rawText = extractTextFromHtmlBuffer(buf);
  else if (fmt === 'pdf') rawText = extractTextFromPdfBuffer(buf);
  else rawText = buf.toString('utf8');

  const normalizedText = normalizePdfTextLinear(rawText);
  const terms = Array.isArray(expectedTerms) ? expectedTerms.filter(t => typeof t === 'string' && t.trim()) : [];
  if (!normalizedText) {
    return {
      ok: false,
      format: fmt,
      readable: false,
      reason: fmt === 'pdf' ? 'NO_TEXT_LAYER' : 'EMPTY_TEXT',
      charCount: 0,
      text: rawText,
      normalizedText: '',
      foundTerms: [],
      missingTerms: terms,
      matchRatio: 0,
      elapsedMs: Date.now() - startMs
    };
  }

  const hayLower = normalizedText.toLowerCase();
  const hayCompact = hayLower.replace(/\s+/g, '');
  const foundTerms = [];
  const missingTerms = [];
  for (const term of terms) {
    const normTerm = normalizePdfTextLinear(term).toLowerCase();
    const reversedTerm = [...normTerm].reverse().join('');
    const reversedLigTerm = reverseArabicKeepingLigatures(normTerm);
    const compactTerm = normTerm.replace(/\s+/g, '');
    const compactReversed = [...compactTerm].reverse().join('');
    const compactReversedLig = reverseArabicKeepingLigatures(compactTerm);
    if (hayLower.includes(normTerm) || hayCompact.includes(compactTerm) ||
        (HAS_ARABIC_RE.test(normTerm) && (
          hayLower.includes(reversedTerm) ||
          hayCompact.includes(compactReversed) ||
          hayLower.includes(reversedLigTerm) ||
          hayCompact.includes(compactReversedLig)
        ))) {
      foundTerms.push(term);
    } else {
      missingTerms.push(term);
    }
  }

  return {
    ok: missingTerms.length === 0,
    format: fmt,
    readable: true,
    charCount: normalizedText.length,
    text: rawText,
    normalizedText,
    foundTerms,
    missingTerms,
    matchRatio: terms.length === 0 ? 1 : Number((foundTerms.length / terms.length).toFixed(4)),
    elapsedMs: Date.now() - startMs
  };
}

// ============================================================================
// 4. PUBLIC FACADE (DocGenerator)
// ============================================================================

class DocGenerator {
  static generateCvDocx(cvData, options = {}) {
    const rtl = isRtl(options);
    return DocxGenerator.buildDocxBuffer(cvData, { ...options, rtl });
  }

  /**
   * Print-quality PDF via headless Chrome/Edge, with the built-in Latin-only writer as fallback.
   * Throws PDF_UNAVAILABLE when the text is Arabic/non-Latin and no browser could print it.
   */
  static generateCvPdf(cvData, options = {}) {
    const rtl = isRtl(options);
    const model = buildCvModel(cvData, { rtl, allowAsk: options.allowAsk });
    const title = options.title || model.name || 'Curriculum Vitae';
    const browserPdf = printHtmlToPdf(DocGenerator.generateCvHtml(cvData, { ...options, title }), options);
    if (browserPdf) return browserPdf;
    if (!options.quiet && options.browser !== false) {
      console.warn('[DocGenerator] No headless browser available; using built-in multi-page PDF writer (install Chrome/Chromium/Edge or set CHROME_PATH for print-quality output).');
    }
    return PdfGenerator.generatePdf(title, cvPdfLines(model, title));
  }

  static generateCvHtml(cvData, options = {}) {
    const resolved = resolvePreferredCvTemplate(cvData, options.template || 'auto', { ...options, dossier: cvData });
    if (resolved.kind === 'raw') {
      return renderTemplate(resolved.html, cvTemplateData(cvData, options));
    }
    return renderCvHtml(cvData, { ...options, templateSpec: resolved.spec });
  }

  static generatePlainTextAts(cvData, options = {}) {
    return renderPlainTextAts(cvData, options);
  }

  static listCvTemplates() {
    return listCvTemplates();
  }

  static resolveTemplate(nameOrRaw, options = {}) {
    return resolveTemplate(nameOrRaw, options);
  }

  static recommendTemplate(dossierOrOpts = {}) {
    return recommendTemplate(dossierOrOpts);
  }

  static inspectAtsTextLayer(filePathOrBuffer, expectedTerms = [], options = {}) {
    return inspectAtsTextLayer(filePathOrBuffer, expectedTerms, options);
  }

  static renderTemplate(template, data) {
    return renderTemplate(template, data);
  }

  static findBrowserExecutable(options = {}) {
    return findBrowserExecutable(options);
  }

  static generateCoverLetterDocx(clData, options = {}) {
    return DocxGenerator.buildDocxBuffer(clData, isRtl(options));
  }

  static generateCoverLetterPdf(clData, options = {}) {
    const title = options.title || 'Cover Letter';
    const html = options.template
      ? renderTemplate(options.template, (clData && typeof clData === 'object') ? clData : { content: clData })
      : renderCoverLetterHtml(clData, { ...options, title });
    const browserPdf = printHtmlToPdf(html, options);
    if (browserPdf) return browserPdf;
    const content = typeof clData === 'string' ? clData : (clData ? clData.content || '' : '');
    // Blank line between paragraphs; the fallback writer throws PDF_UNAVAILABLE on Arabic text.
    return PdfGenerator.generatePdf(title, String(content).replace(/\n+/g, '\n\n'));
  }

  static generateCoverLetterHtml(clData, options = {}) {
    return options.template
      ? renderTemplate(options.template, (clData && typeof clData === 'object') ? clData : { content: clData })
      : renderCoverLetterHtml(clData, options);
  }

  static buildDocxXml(content, isArabicRtl = false) {
    return buildDocxXml(content, isArabicRtl);
  }

  static resolvePreferredCvTemplate(profile, requested = 'auto', options = {}) {
    return resolvePreferredCvTemplate(profile, requested, options);
  }

  static allocateImmutablePath(filePath) {
    return allocateImmutablePath(filePath);
  }

  static computeFileSha256(filePath) {
    return computeFileSha256(filePath);
  }

  static computeExportDigest(payload) {
    return computeExportDigest(payload);
  }

  static exportDocumentsWithCache(options) {
    return exportDocumentsWithCache(options);
  }

  static renderLatexCv(cvData, options = {}) {
    const { renderLatexCv } = require('./latex-renderer');
    return renderLatexCv(cvData, options);
  }

  static auditCvAtsReadability(cvData, options = {}) {
    return auditCvAtsReadability(cvData, options);
  }
}

DocGenerator.RENDERER_VERSION = RENDERER_VERSION;

/**
 * Deterministic, truthfulness-gated ATS readability audit (0-100).
 * Only verified dossier claims and skills count toward JD keyword coverage;
 * unverified/[CONFIRM] items earn zero credit and emit explicit warnings.
 */
function auditCvAtsReadability(cvData, options = {}) {
  const rtl = isRtl(options);
  const model = buildCvModel(cvData, { ...options, rtl });
  const deductions = [];
  const warnings = [];
  let score = 100;

  const deduct = (code, points, message) => {
    score = Math.max(0, score - points);
    deductions.push({ code, points, message });
  };

  // 1. Essential sections check (max -35)
  if (!model.contact) deduct('MISSING_CONTACT', 10, 'Contact information line is missing.');
  if (!model.summary) deduct('MISSING_SUMMARY', 5, 'Professional summary section is missing (or quarantined).');
  if (model.experience.length === 0) deduct('MISSING_EXPERIENCE', 10, 'No verified experience entries present.');
  if (model.skills.length === 0) deduct('MISSING_SKILLS', 5, 'No verified skills present.');
  if (model.education.length === 0) deduct('MISSING_EDUCATION', 5, 'No verified education entries present.');

  // Detect quarantined [CONFIRM] content in raw dossier and warn without giving credit
  const d = (cvData && typeof cvData === 'object') ? cvData : {};
  const rawClaims = Array.isArray(d.claims) ? d.claims : [];
  const unconfirmedClaims = rawClaims.filter(c => c && (c.pendingConfirmation === true || (c.status && String(c.status).toUpperCase() !== 'VERIFIED') || /\[CONFIRM\]/i.test(String(c.text || ''))));
  if (unconfirmedClaims.length > 0) {
    warnings.push(`${unconfirmedClaims.length} unconfirmed [CONFIRM] claim(s) excluded from ATS keyword credit.`);
  }
  const rawSkills = Array.isArray(d.skills) ? d.skills : Object.values(d.skills || {}).flat();
  const unconfirmedSkills = rawSkills.filter(s => s && ((typeof s === 'object' && (s.pendingConfirmation === true || (s.status && String(s.status).toUpperCase() !== 'VERIFIED'))) || (typeof s === 'string' && /\[CONFIRM\]/i.test(s))));
  if (unconfirmedSkills.length > 0 || d.skillsPendingConfirmation === true) {
    warnings.push('Unconfirmed [CONFIRM] skill(s) excluded from ATS keyword credit.');
  }

  // 2. Single-column ATS structure & optional artifact round-trip check (max -20)
  let artifactAudit = null;
  const tplResolved = resolvePreferredCvTemplate(cvData, options.template || 'auto', { ...options, dossier: cvData });
  if (tplResolved.kind === 'raw') {
    const rawHtml = String(tplResolved.html || '');
    if (/<table\b/i.test(rawHtml)) {
      deduct('MULTI_COLUMN_TABLE', 12, 'Custom HTML template uses <table> layout which may break ATS parsing.');
    }
  }
  const artifactInput = options.artifactBuffer || options.artifactPath || null;
  if (artifactInput) {
    const probeTerms = [model.name, ...model.skills.slice(0, 5)].filter(Boolean);
    artifactAudit = inspectAtsTextLayer(artifactInput, probeTerms, { format: options.artifactFormat });
    if (!artifactAudit.readable || artifactAudit.ok === false) {
      deduct('UNREADABLE_TEXT_LAYER', 35, `Artifact text layer is unreadable (${artifactAudit.reason || 'EMPTY'}).`);
    } else if (artifactAudit.missingTerms.length > 0) {
      deduct('TEXT_LAYER_MISSING_TERMS', Math.min(10, artifactAudit.missingTerms.length * 2), `Artifact text layer missing terms: ${artifactAudit.missingTerms.join(', ')}.`);
    }
  }

  // 3. Verified-only JD keyword coverage (max -25) — honors explicit options.keywords even without jdText
  const jdText = String(options.jdText || '').trim();
  const explicitKeywords = Array.isArray(options.keywords) && options.keywords.length > 0
    ? [...new Set(options.keywords.map(k => String(k || '').trim()).filter(Boolean))]
    : null;
  let keywordCoverage = { checked: false, matched: [], missing: [], unverifiedIgnored: [], ratio: 1 };
  const verifiedTextPool = [
    model.title,
    model.summary,
    ...model.experience.flatMap(e => [e.heading, ...e.bullets]),
    ...model.education,
    ...model.certifications,
    ...model.skills,
    ...model.body
  ].join(' ').toLowerCase();

  const rawUnverifiedPool = [
    ...unconfirmedClaims.map(c => String(c.text || '')),
    ...unconfirmedSkills.map(s => String(typeof s === 'object' ? (s.name || '') : s))
  ].join(' ').toLowerCase();

  const hasBoundaryTokenMatch = (pool, term) => {
    const esc = String(term || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!esc) return false;
    return new RegExp(`(?:^|[^a-z0-9\\u0600-\\u06FF+#.])${esc}(?:\\.(?=$|[^a-z0-9\\u0600-\\u06FF+#])|$|[^a-z0-9\\u0600-\\u06FF+#.])`, 'i').test(pool);
  };

  if (jdText || explicitKeywords) {
    const KEEP_SHORT_TECH = new Set(['aws', 'gcp', 'sql', 'llm', 'rag', 'sre', 'go', 'c#', 'c++', '.net', 'ai', 'ml', 'qa', 'ui', 'ux', 'k8s', 'ci', 'cd', 'api', 'iam', 'sso', 'tls', 'dns']);
    const ATS_STOPWORDS = new Set(['with', 'that', 'this', 'from', 'have', 'will', 'your', 'about', 'into', 'over', 'more', 'than', 'team', 'role', 'work', 'must', 'been', 'were', 'they', 'them', 'also', 'such', 'both', 'good', 'high', 'plus', 'years', 'experience', 'strong', 'skills', 'required', 'preferred', 'ability']);
    const candidateTerms = explicitKeywords || [...new Set(
      jdText
        .toLowerCase()
        .split(/[^a-z0-9\u0600-\u06FF+#.]+/)
        .map(tok => tok.replace(/^[.,;:!?()[\]{}]+|[.,;:!?()[\]{}]+$/g, ''))
        .filter(tok => tok && (KEEP_SHORT_TECH.has(tok) || (tok.length >= 4 && !ATS_STOPWORDS.has(tok))))
    )].slice(0, 20);

    const matched = [];
    const missing = [];
    const unverifiedIgnored = [];
    for (const kw of candidateTerms) {
      const low = kw.toLowerCase();
      if (hasBoundaryTokenMatch(verifiedTextPool, low)) {
        matched.push(kw);
      } else {
        missing.push(kw);
        if (rawUnverifiedPool && hasBoundaryTokenMatch(rawUnverifiedPool, low)) {
          unverifiedIgnored.push(kw);
        }
      }
    }
    const ratio = candidateTerms.length === 0 ? 1 : Number((matched.length / candidateTerms.length).toFixed(4));
    keywordCoverage = { checked: true, matched, missing, unverifiedIgnored, ratio };
    if (unverifiedIgnored.length > 0) {
      warnings.push(`JD keyword(s) present only in unverified [CONFIRM] entries received 0 credit: ${unverifiedIgnored.join(', ')}.`);
    }
    if (ratio < 0.7) {
      const pen = Math.min(25, Math.round((0.7 - ratio) * 35));
      if (pen > 0) deduct('LOW_VERIFIED_KEYWORD_COVERAGE', pen, `Verified JD keyword coverage is ${Math.round(ratio * 100)}% (${matched.length}/${candidateTerms.length}).`);
    }
  }

  // 4. Bullet quantification & word-count budget (max -15)
  const bullets = model.experience.flatMap(e => e.bullets);
  const quantifiedCount = bullets.filter(b => /\d/.test(b)).length;
  const quantificationRatio = bullets.length === 0 ? 0 : Number((quantifiedCount / bullets.length).toFixed(4));
  if (bullets.length > 0 && quantificationRatio < 0.4) {
    deduct('LOW_QUANTIFICATION', 8, `Only ${quantifiedCount}/${bullets.length} experience bullets contain numeric metrics.`);
  }
  const wordCount = verifiedTextPool.trim() ? verifiedTextPool.trim().split(/\s+/).length : 0;
  if (wordCount > 1200) {
    deduct('WORD_BUDGET_OVER', 7, `CV word count (${wordCount}) exceeds recommended 2-page budget (<=1200 words).`);
  } else if (bullets.length > 0 && wordCount < 80) {
    deduct('WORD_BUDGET_UNDER', 5, `CV word count (${wordCount}) is very sparse (<80 words).`);
  }

  // 5. VoiceHumanizer cleanliness (max -10)
  let voiceReport = { clean: true, totalFindings: 0 };
  try {
    const { VoiceHumanizer } = require('./voice-humanizer');
    const prose = [model.summary, ...bullets].filter(Boolean).join('\n');
    if (prose) {
      const analyzed = VoiceHumanizer.detectVoiceIssues(prose, { lang: rtl ? 'ar' : 'en' });
      const totalFindings = Number((analyzed.summary && analyzed.summary.totalIssues) || (Array.isArray(analyzed.issues) ? analyzed.issues.length : 0));
      voiceReport = { clean: totalFindings === 0, totalFindings };
      if (totalFindings > 0) {
        deduct('VOICE_AI_CLICHES', Math.min(10, totalFindings * 2), `VoiceHumanizer flagged ${totalFindings} synthetic phrasing pattern(s).`);
      }
    }
  } catch (_) {
    // Keep non-fatal if voice-humanizer unavailable
  }

  // 6. Arabic RTL integrity check (when rtl / language === 'ar')
  let rtlCheck = { applicable: rtl, ok: true, issues: [] };
  if (rtl) {
    const hasArabic = HAS_ARABIC_RE.test(verifiedTextPool);
    const tplId = tplResolved.kind === 'builtin' ? tplResolved.id : 'custom';
    if (!hasArabic) {
      rtlCheck.ok = false;
      rtlCheck.issues.push('Arabic/RTL mode requested but no Arabic characters detected in verified CV model.');
      deduct('RTL_NO_ARABIC_CONTENT', 5, 'RTL mode requested without Arabic text content.');
    }
    if (tplResolved.kind === 'builtin' && tplResolved.spec.direction !== 'rtl') {
      rtlCheck.ok = false;
      rtlCheck.issues.push(`Template "${tplId}" is LTR; use "arabic-rtl" for Arabic ATS output.`);
      deduct('RTL_LTR_TEMPLATE_MISMATCH', 5, `RTL document paired with LTR template "${tplId}".`);
    }
  }

  return {
    score,
    passed: score >= 70 && (!artifactAudit || (artifactAudit.readable && artifactAudit.ok !== false)),
    language: rtl ? 'ar' : 'en',
    template: tplResolved.id,
    wordCount,
    quantificationRatio,
    keywordCoverage,
    voiceReport,
    rtlCheck,
    artifactAudit,
    deductions,
    warnings
  };
}

/**
 * Resolves the effective CV template honoring explicit non-auto requests,
 * then `profile.preferredCvTemplate` (if valid), then `resolveTemplate('auto')`.
 */
function resolvePreferredCvTemplate(profile = {}, requested = 'auto', options = {}) {
  const reqStr = requested === undefined || requested === null ? '' : String(requested).trim();
  const reqLow = reqStr.toLowerCase();
  if (reqStr && reqLow !== 'auto') {
    return resolveTemplate(reqStr, { ...options, dossier: profile });
  }
  const preferred = profile && typeof profile === 'object'
    ? (profile.preferredCvTemplate || (profile.candidate && profile.candidate.preferredCvTemplate) || '')
    : '';
  if (preferred && String(preferred).trim() && String(preferred).trim().toLowerCase() !== 'auto') {
    try {
      return resolveTemplate(String(preferred).trim(), { ...options, dossier: profile });
    } catch (_) {
      // Fall through cleanly to auto if profile preference is unrecognized
    }
  }
  return resolveTemplate('auto', { ...options, dossier: profile });
}

/**
 * Allocates an immutable output path. If `filePath` already exists, increments
 * an exact `-v<N>` suffix (`base-v2.ext`, `base-v3.ext`, ...) without overwriting.
 */
function allocateImmutablePath(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) return resolved;
  const dir = path.dirname(resolved);
  const ext = path.extname(resolved);
  const stem = path.basename(resolved, ext);
  const m = stem.match(/^(.*)-v(\d+)$/);
  const base = m ? m[1] : stem;
  let version = m ? parseInt(m[2], 10) + 1 : 2;
  let candidate;
  do {
    candidate = path.join(dir, `${base}-v${version}${ext}`);
    version++;
  } while (fs.existsSync(candidate));
  return candidate;
}

function computeFileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9\u00B9\u00B2\u00B3]|LPT[1-9\u00B9\u00B2\u00B3])(?:\s*(?:\..*)?)$/i;

function sanitizeBaseName(baseName) {
  if (typeof baseName !== 'string' || !baseName.trim()) {
    throw new Error('INVALID_BASENAME: baseName must be a non-empty filename segment.');
  }
  const trimmed = baseName.trim();
  if (
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    WINDOWS_RESERVED_NAME_RE.test(trimmed)
  ) {
    throw new Error(`INVALID_BASENAME: Unsafe baseName "${baseName}".`);
  }
  if (path.basename(trimmed) !== trimmed) {
    throw new Error(`INVALID_BASENAME: baseName must not contain path separators ("${baseName}").`);
  }
  return trimmed;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return value === undefined ? 'null' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => (item === undefined ? 'null' : stableStringify(item))).join(',') + ']';
  }
  const keys = Object.keys(value)
    .filter(k => value[k] !== undefined)
    .sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function computeExportDigest(payload = {}) {
  const normalized = {
    rendererVersion: RENDERER_VERSION,
    ...payload
  };
  return crypto.createHash('sha256').update(stableStringify(normalized), 'utf8').digest('hex');
}

function isContainedWithExt(rootDir, targetPath, expectedExt) {
  const realRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  if (!fs.existsSync(targetPath)) return false;
  const realTarget = fs.realpathSync(targetPath);
  const rel = process.platform === 'win32'
    ? path.relative(realRoot.toLowerCase(), realTarget.toLowerCase())
    : path.relative(realRoot, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return path.extname(realTarget).toLowerCase() === `.${expectedExt.toLowerCase()}`;
}

function writeImmutableExclusive(baseFilePath, buffer) {
  const resolved = path.resolve(baseFilePath);
  const dir = path.dirname(resolved);
  const ext = path.extname(resolved);
  const stem = path.basename(resolved, ext);
  const m = stem.match(/^(.*)-v(\d+)$/);
  const base = m ? m[1] : stem;
  let version = m ? parseInt(m[2], 10) : 1;

  for (let attempt = 0; attempt < 500; attempt++) {
    const candidate = version === 1 && !m
      ? path.join(dir, `${base}${ext}`)
      : path.join(dir, `${base}-v${version}${ext}`);
    try {
      fs.writeFileSync(candidate, buffer, { flag: 'wx' });
      return candidate;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        version = (version === 1 && !m) ? 2 : version + 1;
        continue;
      }
      throw err;
    }
  }
  throw new Error(`EXPORT_ALLOCATION_FAILED: Unable to allocate immutable path for "${baseFilePath}".`);
}

/**
 * Exports requested CV formats with content-hashed manifest caching, immutable
 * versioned file allocation (`-v2`, `-v3`, ...), and per-artifact SHA-256 hashes.
 * Returns only the matched requested artifacts for the current digest.
 */
function exportDocumentsWithCache(options = {}) {
  const {
    dossier = {},
    outDir,
    baseName = 'CV',
    formats = ['docx', 'html', 'txt'],
    template = 'auto',
    language = undefined,
    pageSize = undefined,
    quiet = true
  } = options;

  if (!outDir) throw new Error('outDir is required for exportDocumentsWithCache');
  const safeBaseName = sanitizeBaseName(baseName);
  fs.mkdirSync(outDir, { recursive: true });

  const resolvedTpl = resolvePreferredCvTemplate(dossier, template, { language, pageSize });
  const effectiveTemplate = resolvedTpl.id;
  const templateContentHash = resolvedTpl.kind === 'raw'
    ? crypto.createHash('sha256').update(String(resolvedTpl.html || ''), 'utf8').digest('hex')
    : null;
  const reqFormats = [...new Set((Array.isArray(formats) ? formats : [formats]).map(f => String(f || '').toLowerCase().replace(/^\./, '')).filter(Boolean))];
  const supportedFormats = new Set(['docx', 'pdf', 'html', 'txt', 'tex']);
  for (const fmt of reqFormats) {
    if (!supportedFormats.has(fmt)) {
      throw new Error(`Unsupported export format "${fmt}"`);
    }
  }

  const manifestPath = path.join(outDir, '.export-cache.json');
  const lockPath = path.join(outDir, '.export-cache.lock');
  const digest = computeExportDigest({
    dossier,
    baseName: safeBaseName,
    template: effectiveTemplate,
    ...(templateContentHash ? { templateContentHash } : {}),
    language: language || null,
    pageSize: pageSize || null,
    formats: reqFormats.slice().sort()
  });

  return withSyncFileLock(lockPath, () => {
    let manifest = { rendererVersion: RENDERER_VERSION, entries: {} };
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (parsed && parsed.rendererVersion === RENDERER_VERSION && parsed.entries && typeof parsed.entries === 'object') {
          manifest = parsed;
        }
      } catch (_) {}
    }

    const cachedEntry = manifest.entries[digest];
    if (cachedEntry && cachedEntry.artifacts) {
      let allPresent = true;
      const verifiedArtifacts = {};
      for (const fmt of reqFormats) {
        const info = cachedEntry.artifacts[fmt];
        if (!info || !info.path || !isContainedWithExt(outDir, info.path, fmt)) {
          allPresent = false;
          break;
        }
        const actualHash = computeFileSha256(info.path);
        if (actualHash !== info.sha256) {
          allPresent = false;
          break;
        }
        verifiedArtifacts[fmt] = { ...info, cacheHit: true };
      }
      if (allPresent) {
        return {
          rendererVersion: RENDERER_VERSION,
          digest,
          template: effectiveTemplate,
          cacheHit: true,
          artifacts: verifiedArtifacts
        };
      }
    }

    const docTemplateArg = resolvedTpl.kind === 'raw' ? resolvedTpl.html : effectiveTemplate;
    const docOpts = {
      template: docTemplateArg,
      ...(language ? { language } : {}),
      ...(pageSize ? { pageSize } : {}),
      quiet
    };

    const artifacts = {};
    for (const fmt of reqFormats) {
      let buf;
      if (fmt === 'docx') {
        buf = DocGenerator.generateCvDocx(dossier, docOpts);
      } else if (fmt === 'pdf') {
        buf = DocGenerator.generateCvPdf(dossier, docOpts);
      } else if (fmt === 'html') {
        buf = Buffer.from(DocGenerator.generateCvHtml(dossier, docOpts), 'utf8');
      } else if (fmt === 'tex') {
        buf = Buffer.from(DocGenerator.renderLatexCv(dossier, docOpts), 'utf8');
      } else {
        buf = Buffer.from(DocGenerator.generatePlainTextAts(dossier, docOpts), 'utf8');
      }
      const targetPath = writeImmutableExclusive(path.join(outDir, `${safeBaseName}.${fmt}`), buf);
      artifacts[fmt] = {
        path: targetPath,
        fileName: path.basename(targetPath),
        bytes: buf.length,
        sha256: computeFileSha256(targetPath),
        cacheHit: false
      };
    }

    manifest.rendererVersion = RENDERER_VERSION;
    manifest.entries[digest] = {
      createdAt: new Date().toISOString(),
      baseName: safeBaseName,
      template: effectiveTemplate,
      artifacts: Object.fromEntries(Object.entries(artifacts).map(([k, v]) => [k, {
        path: v.path,
        fileName: v.fileName,
        bytes: v.bytes,
        sha256: v.sha256
      }]))
    };
    writeFileAtomicWithRetry(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    return {
      rendererVersion: RENDERER_VERSION,
      digest,
      template: effectiveTemplate,
      cacheHit: false,
      artifacts
    };
  });
}

module.exports = {
  DocGenerator,
  MiniZipBuilder,
  DocxGenerator,
  PdfGenerator,
  RENDERER_VERSION,
  CV_TEMPLATES,
  TEMPLATE_ALIASES,
  listCvTemplates,
  resolveTemplate,
  resolvePreferredCvTemplate,
  recommendTemplate,
  allocateImmutablePath,
  computeFileSha256,
  computeExportDigest,
  exportDocumentsWithCache,
  renderPlainTextAts,
  inspectAtsTextLayer,
  normalizePdfTextLinear,
  buildDocxXml,
  findBrowserExecutable,
  printHtmlToPdf,
  renderTemplate,
  renderCvHtml,
  renderCoverLetterHtml,
  renderLatexCv: DocGenerator.renderLatexCv,
  auditCvAtsReadability,
  buildCvModel,
  cvBlocks,
  isRtl,
  AR_HEADINGS,
  EN_HEADINGS,
  generateCvDocx: DocGenerator.generateCvDocx,
  generateCvPdf: DocGenerator.generateCvPdf,
  generateCoverLetterDocx: DocGenerator.generateCoverLetterDocx,
  generateCoverLetterPdf: DocGenerator.generateCoverLetterPdf
};
