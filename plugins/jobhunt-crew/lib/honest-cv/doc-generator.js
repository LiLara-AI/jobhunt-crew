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
const { letterBlocks } = require('./letter-format');
const { cvLanguage, cvLabels } = require('./cv-labels');
const { PROJECTS_RE } = require('./cv-format');
const { resolveSkillQuarantine, hasConfirmMarker, claimHasConfirmMarker, TITLE_STATUS_KEYS } = require('./dossier');

const RENDERER_VERSION = 'jhc-renderer-v9';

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
// 2a. SINGLE-COLUMN ATS-SAFE TEMPLATE REGISTRY (10 templates + 2 aliases)
// ============================================================================

const TEMPLATES_DIR = path.resolve(__dirname, '..', '..', 'templates');

const CV_TEMPLATES = Object.freeze({
  'harvard-classic': Object.freeze({
    id: 'harvard-classic',
    label: 'Harvard Classic',
    description: 'Quiet serif look with a centred header, for law, finance, public service and other formal fields.',
    direction: 'ltr',
    defaultPageSize: 'Letter',
    docxFont: 'Cambria',
    docxHeadingFont: 'Cambria',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 40,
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
    description: 'Compact technical layout: skills first, room for projects.',
    direction: 'ltr',
    defaultPageSize: 'Letter',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 19,
    docxTitleSize: 40,
    docxHeadingSize: 21,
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
    description: 'Clean sans-serif look with navy lines, for managers and any employer.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 46,
    docxHeadingSize: 22,
    docxHeadingBorderColor: '1F3A5F',
    docxHeadingBorderSz: 6,
    docxCenterHeader: false,
    docxSpacingAfter: 60,
    docxHeadingBefore: 240,
    docxHeadingAfter: 80,
    docxShadedSummary: false,
    cssFont: 'Calibri,Arial,sans-serif',
    cssHeadingFont: 'Calibri,Arial,sans-serif',
    cssBodySize: '10pt',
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
    description: 'Light look with hairlines, for specialists and professionals.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 44,
    docxHeadingSize: 21,
    docxHeadingBorderColor: 'C5CEDB',
    docxAccent: '2F4B6E',
    docxHeadingBorderSz: 4,
    docxCenterHeader: false,
    docxSpacingAfter: 60,
    docxHeadingBefore: 240,
    docxHeadingAfter: 80,
    docxShadedSummary: false,
    cssFont: '"Segoe UI",Arial,sans-serif',
    cssHeadingFont: '"Segoe UI",Arial,sans-serif',
    cssBodySize: '10pt',
    cssMargin: '17mm',
    cssAccent: '#2f4b6e',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '0.75px solid #c5cedb',
    cssLineHeight: '1.46',
    singleColumn: true,
    atsSafe: true
  }),
  'board-brief': Object.freeze({
    id: 'board-brief',
    label: 'Board Brief',
    description: 'Serif headings and a shaded summary, for executives and board level.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Georgia',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 48,
    docxHeadingSize: 23,
    docxHeadingBorderColor: '2B4C7E',
    docxHeadingBorderSz: 6,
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
    cssRuleStyle: '1px solid #2b4c7e',
    cssLineHeight: '1.42',
    singleColumn: true,
    atsSafe: true
  }),
  'long-career': Object.freeze({
    id: 'long-career',
    label: 'Long Career',
    description: 'Compact centred layout for many jobs: dates under each title, room for a line about the job, page numbers.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 38,
    docxHeadingSize: 23,
    docxHeadingBorderColor: '1F3864',
    docxHeadingBorderSz: 6,
    docxCenterHeader: true,
    docxSpacingAfter: 30,
    docxHeadingBefore: 160,
    docxHeadingAfter: 60,
    docxShadedSummary: false,
    cssFont: 'Calibri,Carlito,"Inter",Arial,sans-serif',
    cssHeadingFont: 'Calibri,Carlito,"Inter",Arial,sans-serif',
    cssBodySize: '10.5pt',
    cssMargin: '15mm',
    cssAccent: '#1f3864',
    cssHeaderAlign: 'center',
    cssSummaryBand: false,
    cssRuleStyle: '1px solid #1f3864',
    cssLineHeight: '1.22',
    // Dates under the title, results before skills, the title in colour, and a name with the page number below.
    longCareer: true,
    singleColumn: true,
    atsSafe: true
  }),
  'first-job': Object.freeze({
    id: 'first-job',
    label: 'First Job',
    description: 'Open, friendly one-page look for students, graduates and a first job: education and projects lead.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 22,
    docxTitleSize: 48,
    docxHeadingSize: 26,
    docxHeadingBorderColor: '0F6B63',
    docxHeadingBorderSz: 4,
    docxCenterHeader: false,
    docxSpacingAfter: 60,
    docxHeadingBefore: 220,
    docxHeadingAfter: 70,
    docxShadedSummary: false,
    cssFont: 'Calibri,Arial,sans-serif',
    cssHeadingFont: 'Calibri,Arial,sans-serif',
    cssBodySize: '10.2pt',
    cssMargin: '16mm',
    cssAccent: '#0f6b63',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '1px solid #9cc9c4',
    cssLineHeight: '1.45',
    plainHeadings: true,
    singleColumn: true,
    atsSafe: true
  }),
  'hands-on': Object.freeze({
    id: 'hands-on',
    label: 'Hands-on',
    description: 'Strong, easy to scan look for trades, shops, hospitality, nursing and care: licences and skills lead.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Calibri',
    docxHeadingFont: 'Calibri',
    docxCsFont: 'Arial',
    docxSize: 22,
    docxTitleSize: 48,
    docxHeadingSize: 24,
    docxHeadingBorderColor: '1B4D6B',
    docxHeadingBorderSz: 16,
    docxCenterHeader: false,
    docxSpacingAfter: 50,
    docxHeadingBefore: 200,
    docxHeadingAfter: 70,
    docxShadedSummary: false,
    cssFont: 'Calibri,Arial,sans-serif',
    cssHeadingFont: 'Calibri,Arial,sans-serif',
    cssBodySize: '10.4pt',
    cssMargin: '15mm',
    cssAccent: '#1b4d6b',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '2.5px solid #1b4d6b',
    cssLineHeight: '1.42',
    singleColumn: true,
    atsSafe: true
  }),
  'academic-medical': Object.freeze({
    id: 'academic-medical',
    label: 'Academic and Medical',
    description: 'Serif look for a full record: registration, degrees, posts, grants, publications and teaching, with page numbers.',
    direction: 'ltr',
    defaultPageSize: 'A4',
    docxFont: 'Cambria',
    docxHeadingFont: 'Cambria',
    docxCsFont: 'Arial',
    docxSize: 21,
    docxTitleSize: 42,
    docxHeadingSize: 24,
    docxHeadingBorderColor: '1D3557',
    docxHeadingBorderSz: 4,
    docxCenterHeader: false,
    docxSpacingAfter: 50,
    docxHeadingBefore: 220,
    docxHeadingAfter: 70,
    docxShadedSummary: false,
    cssFont: 'Cambria,Georgia,serif',
    cssHeadingFont: 'Cambria,Georgia,serif',
    cssBodySize: '10.4pt',
    cssMargin: '17mm',
    cssAccent: '#1d3557',
    cssHeaderAlign: 'start',
    cssSummaryBand: false,
    cssRuleStyle: '0.75px solid #1d3557',
    cssLineHeight: '1.38',
    serif: true,
    plainHeadings: true,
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
    docxTitleSize: 44,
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

const AR_HEADINGS = cvLabels('ar');
const EN_HEADINGS = cvLabels('en');
/** The language of the document itself decides; RTL always means Arabic. */
const langOf = (options = {}, data = null) => (isRtl(options) ? 'ar' : cvLanguage(options.language || options.lang || (data && typeof data === 'object' && data.language)));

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
 * Recommends the format for a profile or a finished CV: see chooseFormat() for the rules.
 * The document language decides the direction, never nationality.
 */
function recommendTemplate(dossierOrOpts = {}) {
  const obj = (dossierOrOpts && typeof dossierOrOpts === 'object') ? dossierOrOpts : {};
  const { chooseFormat } = require('./cv-format');
  const language = obj.rtl || obj.arabic ? 'ar' : obj.language || obj.lang;
  const format = chooseFormat(obj.dossier || obj, {
    title: obj.targetTitle || obj.roleTitle || obj.title, location: obj.jobLocation || obj.location, description: obj.jobDescription, company: obj.company
  }, { language, pageSize: obj.pageSize });
  return { ...format, rationale: format.reason };
}

const LOOK_KEYS = ['cssAccent', 'cssRuleStyle', 'cssSummaryBand', 'docxShadedSummary', 'docxHeadingBorderColor', 'docxHeadingBorderSz', 'docxAccent'];
/** The Arabic layout in the colours and lines of the look that fits the career. */
function withLook(spec, look) {
  const from = CV_TEMPLATES[look];
  if (spec.id !== 'arabic-rtl' || !from || from === spec || look === 'executive-modern') return spec;
  return { ...spec, ...Object.fromEntries(LOOK_KEYS.filter(k => from[k] !== undefined).map(k => [k, from[k]])) };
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
    return { kind: 'builtin', id: rec.template, spec: withLook(CV_TEMPLATES[rec.template], rec.look), recommendation: rec };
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

/** The parts of the contact line, each link once. */
function contactLine(parts) {
  const seen = new Set();
  return parts.map(v => String(v || '').trim()).filter(v => { const key = v.toLowerCase().replace(/^https?:\/\/(?:www\.)?|\/$/g, ''); return v && !seen.has(key) && seen.add(key); }).join(' | ');
}

/**
 * Structured CV content shared by the DOCX, HTML and fallback-PDF renderers, so
 * all three carry the same sections. Only facts present in the dossier are used.
 */
function buildCvModel(cvData, options = {}) {
  if (cvData && typeof cvData === 'object' && cvData.schemaVersion === '1.0' && Array.isArray(cvData.experience) && cvData.summary && typeof cvData.summary === 'object') {
    const isUnconfStr = v => /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(v || ''));
    const cObj = cvData.candidate || {};
    const contactObj = (cObj.contact && typeof cObj.contact === 'object') ? cObj.contact : {};
    const isAstFieldBlocked = (val, ...statusKeys) => {
      if (cObj.pendingConfirmation === true || contactObj.pendingConfirmation === true) return true;
      for (const k of statusKeys) {
        if (k && cObj[k] !== undefined && String(cObj[k] === null ? '' : cObj[k]).trim().toUpperCase() !== 'VERIFIED') return true;
        if (k && contactObj[k] !== undefined && String(contactObj[k] === null ? '' : contactObj[k]).trim().toUpperCase() !== 'VERIFIED') return true;
      }
      return isUnconfStr(val);
    };
    const safeAstName = isAstFieldBlocked(cObj.name, 'nameStatus') ? '' : String(cObj.name || '').trim();
    const safeAstHeadline = isAstFieldBlocked(cObj.headline, 'labelStatus', 'titleStatus', 'currentTitleStatus', 'headlineStatus') ? '' : String(cObj.headline || '').trim();
    const safeAstPhone = isAstFieldBlocked(contactObj.phone, 'phoneStatus') ? '' : String(contactObj.phone || '').trim();
    const safeAstEmail = isAstFieldBlocked(contactObj.email, 'emailStatus') ? '' : String(contactObj.email || '').trim();
    const safeAstLocation = isAstFieldBlocked(contactObj.location, 'locationStatus') ? '' : String(contactObj.location || '').trim();
    const safeAstLinkedin = isAstFieldBlocked(contactObj.linkedin, 'linkedinStatus') ? '' : String(contactObj.linkedin || '').trim();
    const safeAstWebsite = isAstFieldBlocked(contactObj.website, 'websiteStatus') ? '' : String(contactObj.website || '').trim();
    const contactStr = contactLine([safeAstPhone, safeAstEmail, safeAstLocation, safeAstLinkedin, contactObj.github, safeAstWebsite, ...(Array.isArray(contactObj.links) ? contactObj.links : [])].filter(v => !isUnconfStr(v)));
    const isObjUnconfirmed = (obj) => Boolean(obj && typeof obj === 'object' && (
      obj.pendingConfirmation === true ||
      (obj.status !== undefined && String(obj.status === null ? '' : obj.status).trim().toUpperCase() !== 'VERIFIED')
    ));
    const astSq = resolveSkillQuarantine(cvData);
    const skillGroups = (!astSq.allBlocked && Array.isArray(cvData.skillGroups))
      ? cvData.skillGroups
          .map(g => (g && !isObjUnconfirmed(g) && !isUnconfStr(g.category) && !astSq.containsQuarantinedSkill(g.category) && Array.isArray(g.items)
            ? {
                ...g,
                items: g.items
                  .filter(it => !isUnconfStr(it) && astSq.isSkillItemAllowed(it) && !astSq.containsQuarantinedSkill(astSq.getSkillName(it)))
                  .map(it => astSq.getSkillName(it))
                  .filter(Boolean)
              }
            : null))
          .filter(g => g && g.items.length > 0)
      : [];
    const expMapped = cvData.experience.filter(e => e && !isObjUnconfirmed(e)).map(e => {
      const dateRange = [e.startDate, e.endDate].map(v => String(v || '').trim()).filter(Boolean).join(' – ');
      const titleCompany = [e.title, e.employer].map(v => String(v || '').trim()).filter(Boolean).join(' | ');
      return {
        heading: isUnconfStr(titleCompany) ? '' : titleCompany,
        title: isUnconfStr(e.title) ? '' : String(e.title || '').trim(),
        company: isUnconfStr(e.employer) ? '' : String(e.employer || '').trim(),
        location: isUnconfStr(e.location) ? '' : String(e.location || '').trim(),
        dateRange: isUnconfStr(dateRange) ? '' : dateRange,
        meta: [e.location, dateRange].map(v => String(v || '').trim()).filter(v => v && !isUnconfStr(v)).join(' | '),
        intro: isUnconfStr(e.intro) ? '' : String(e.intro || '').trim(),
        bullets: (e.bullets || [])
          .filter(b => !isObjUnconfirmed(b))
          .map(b => String(typeof b === 'object' ? b.text : b || '').trim())
          .filter(t => t && !isUnconfStr(t))
      };
    });
    const rawSummary = isObjUnconfirmed(cvData.summary) ? '' : String(cvData.summary.text || '').trim();
    const formatAstCredItem = (v, kind) => {
      if (!v) return '';
      if (typeof v === 'string') {
        const s = v.trim();
        return (!s || isUnconfStr(s)) ? '' : s;
      }
      if (typeof v === 'object') {
        if (isObjUnconfirmed(v)) return '';
        const a = kind === 'edu' ? (v.degree || v.studyType || '') : (v.name || v.title || '');
        const b = kind === 'edu' ? (v.institution || '') : (v.issuer || '');
        const y = v.year || v.date || '';
        if (hasConfirmMarker(v)) return '';
        return [a, b, y].map(x => String(x || '').trim()).filter(Boolean).join(', ');
      }
      return '';
    };
    return {
      name: safeAstName,
      title: safeAstHeadline,
      contact: contactStr,
      contactLinks: {
        email: safeAstEmail,
        linkedin: safeAstLinkedin,
        website: safeAstWebsite
      },
      summary: isUnconfStr(rawSummary) ? '' : rawSummary,
      experience: expMapped,
      education: (cvData.education || []).map(v => formatAstCredItem(v, 'edu')).filter(Boolean),
      certifications: (cvData.certifications || []).map(v => formatAstCredItem(v, 'cert')).filter(Boolean),
      gaps: (Array.isArray(cvData.gaps) ? cvData.gaps : []).filter(g => g && !hasConfirmMarker(g)),
      sections: (Array.isArray(cvData.sections) ? cvData.sections : [])
        .map(x => ({ ...x, items: (x.items || []).map(i => (i && typeof i === 'object' ? { text: String(i.text || '').trim(), lead: i.lead } : { text: String(i || '').trim() })).filter(i => i.text && !isUnconfStr(i.text)) }))
        .filter(x => x.items.length),
      language: langOf(options, cvData),
      skillsFirst: cvData.skillsFirst === true,
      order: Array.isArray(cvData.order) ? cvData.order : null,
      headings: cvData.headings || null,
      skillGroups,
      skills: [...new Set(skillGroups.flatMap(g => g.items))],
      body: []
    };
  }
  const { filterVisibleClaims } = require('./dossier');
  const rawD = (cvData && typeof cvData === 'object') ? cvData : {};
  const d = Array.isArray(rawD.claims)
    ? filterVisibleClaims(rawD, { allowAsk: options.allowAsk }).filteredDossier
    : rawD;
  const c = d.candidate || {};
  const lang = langOf(options, rawD);
  const labels = cvLabels(lang);
  const str = v => (v === null || v === undefined ? '' : String(v).trim());
  const join = (parts, sep) => parts.map(str).filter(Boolean).join(sep);
  const list = v => (Array.isArray(v) ? v : []);
  const isUnconfirmedEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.pendingConfirmation === true) return true;
    if (entry.status === undefined) return false;
    return String(entry.status === null ? '' : entry.status).trim().toUpperCase() !== 'VERIFIED';
  };
  const isCandidateFieldBlocked = (fieldVal, ...statusKeys) => {
    if (c.pendingConfirmation === true) return true;
    for (const k of statusKeys) {
      if (k && c[k] !== undefined && String(c[k] === null ? '' : c[k]).trim().toUpperCase() !== 'VERIFIED') return true;
    }
    return /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(str(fieldVal));
  };
  // Unverified ([CONFIRM]) claims, employers, degrees, certs, skills, summary, contact & label never reach a rendered CV.
  const claims = list(d.claims).filter(cl => {
    if (!cl || !str(cl.text)) return false;
    if (cl.pendingConfirmation === true) return false;
    if (cl.status !== undefined && String(cl.status === null ? '' : cl.status).trim().toUpperCase() !== 'VERIFIED') return false;
    if (claimHasConfirmMarker(cl)) return false;
    return true;
  });
  const allEmployers = list(d.employers).filter(Boolean);
  const allEmployerIds = new Set(allEmployers.map(e => e.id).filter(Boolean));
  const endOf = e => ((e.isCurrent || !e.endYear) ? Infinity : Number(e.endYear));
  const byEndThenStart = (a, b) => {
    const ea = endOf(a), eb = endOf(b);
    return ea === eb ? (Number(b.startYear) || 0) - (Number(a.startYear) || 0) : (eb > ea ? 1 : -1);
  };
  const employers = allEmployers
    .filter(e => !isUnconfirmedEntry(e) && !/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(`${e.name || ''} ${e.title || ''}`))
    .slice()
    .sort(byEndThenStart);
  const experience = employers.map(e => {
    const { formatDatePart } = require('./cv-document');
    const safeStartYear = hasConfirmMarker([e.startDate, e.startYear]) ? '' : formatDatePart(e.startDate || e.startYear, lang);
    const safeEndYear = hasConfirmMarker([e.endDate, e.endYear]) ? '' : formatDatePart(e.endDate || e.endYear, lang);
    const dateRange = join([safeStartYear, e.isCurrent ? labels.present : safeEndYear], ' - ');
    const safeLoc = /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(str(e.location)) ? '' : str(e.location);
    return {
      heading: join([e.title, e.name], ' | '),
      title: str(e.title),
      company: str(e.name),
      location: safeLoc,
      dateRange,
      meta: join([safeLoc, dateRange], ' | '),
      bullets: claims.filter(cl => cl.employerId === e.id).map(cl => str(cl.text))
    };
  });
  const employerIds = new Set(employers.map(e => e.id));
  const loose = claims.filter(cl => !employerIds.has(cl.employerId) && !allEmployerIds.has(cl.employerId)).map(cl => str(cl.text));
  if (loose.length) experience.push({ heading: '', meta: '', bullets: loose });
  const dated = (a, b, year) => join([join([a, b], ', '), str(year) ? `(${str(year)})` : ''], ' ');
  const content = typeof cvData === 'string' ? cvData : str(d.content);
  const sq = resolveSkillQuarantine(d);
  const rawSkillItems = sq.allBlocked
    ? []
    : (Array.isArray(d.skills) ? d.skills : Object.values(d.skills || {}).flat());
  const verifiedSkills = rawSkillItems
    .filter(item => sq.isSkillItemAllowed(item))
    .map(item => sq.getSkillName(item))
    .filter(Boolean);
  const safeContactField = (val, statusKey) => {
    if (c.pendingConfirmation === true) return '';
    if (statusKey && c[statusKey] !== undefined && String(c[statusKey] === null ? '' : c[statusKey]).trim().toUpperCase() !== 'VERIFIED') return '';
    const s = str(val);
    return /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(s) ? '' : s;
  };
  const skillGroups = [];
  if (!sq.allBlocked && d.skills && typeof d.skills === 'object' && !Array.isArray(d.skills)) {
    for (const [cat, vals] of Object.entries(d.skills)) {
      if (!Array.isArray(vals)) continue;
      if (/\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(cat) || sq.containsQuarantinedSkill(cat)) continue;
      const items = vals
        .filter(item => sq.isSkillItemAllowed(item))
        .map(item => sq.getSkillName(item))
        .filter(Boolean);
      if (items.length > 0) {
        skillGroups.push({
          category: cat.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()),
          items: [...new Set(items)]
        });
      }
    }
  }
  const safeEmail = safeContactField(c.email, 'emailStatus');
  const safeLinkedin = safeContactField(c.linkedin || c.linkedIn || c.linkedinUrl, 'linkedinStatus');
  const safeWebsite = safeContactField(c.website || c.portfolio, 'websiteStatus');
  return {
    name: isCandidateFieldBlocked(c.name, 'nameStatus') ? '' : str(c.name),
    title: isCandidateFieldBlocked(c.currentTitle, ...TITLE_STATUS_KEYS) ? '' : str(c.currentTitle),
    contact: contactLine([
      safeContactField(c.phone, 'phoneStatus'),
      safeEmail,
      safeContactField(c.location, 'locationStatus'),
      safeLinkedin,
      safeContactField(c.github),
      safeWebsite,
      ...list(c.links).map(l => safeContactField(l && typeof l === 'object' ? l.url : l))
    ]),
    contactLinks: { email: safeEmail, linkedin: safeLinkedin, website: safeWebsite },
    summary: isCandidateFieldBlocked(c.summary, 'summaryStatus') ? '' : str(c.summary),
    experience,
    education: list(d.degrees).filter(g => g && !isUnconfirmedEntry(g) && !hasConfirmMarker(g)).map(g => join([dated(g.degree, g.institution, g.startYear && g.year ? `${g.startYear} – ${g.year}` : g.year), g.grade, g.thesis], ', ')).filter(Boolean),
    certifications: list(d.certifications).filter(g => g && !isUnconfirmedEntry(g) && !hasConfirmMarker(g)).map(g => dated(g.name, g.issuer, g.year)).filter(Boolean),
    gaps: list(d.gaps).filter(g => g && g.from && !hasConfirmMarker(g)),
    language: lang,
    order: Array.isArray(rawD.order) ? rawD.order : null,
    headings: rawD.headings || null,
    sections: [],
    skillGroups,
    skills: [...new Set(verifiedSkills)],
    body: content.split('\n').map(l => l.trim()).filter(Boolean)
  };
}

const OWN_BOSS_RE = /^(?:freelance|self[- ]employed|independent|contractor|freiberuflich|selbstständig|indépendant|autónomo|مستقل|عمل حر)$/iu;
const DEFAULT_ORDER = ['summary', 'results', 'experience', 'sections', 'education', 'certifications', 'skills'];

/** Flattens the CV model into ordered { kind, text } blocks (single column, standard ATS headings). */
/** "BSc Accounting, Cairo University, 2014": the degree and the year, which readers file in boxes of their own. */
function degreeParts(text) {
  const m = /^(.{2,90}?)[,،] .{2,}?(?:[,،] ((?:\p{L}+ )?(?:19|20)\d\d(?: ?[–-] ?(?:(?:19|20)\d\d|\p{L}{3,12}))?))?$/u.exec(text);
  return m ? { isDegree: true, lead: m[1], ...(m[2] ? { dates: m[2] } : {}) } : {};
}

function cvBlocks(model, options = {}) {
  const lang = langOf(options, model);
  const labels = { ...cvLabels(lang), ...(model.headings || {}) };
  const comma = lang === 'ar' ? '، ' : ', ';
  const colon = lang === 'fr' ? '\u00a0:' : ':'; // French sets a space before it
  const blocks = [];
  const add = (kind, text, extra = {}) => { if (text) blocks.push({ kind, text, ...extra }); };
  add('name', model.name);
  add('title', model.title);
  add('contact', model.contact, { links: model.contactLinks || null });

  const sections = model.sections || [];
  const isProject = x => PROJECTS_RE.test(x.heading);
  const addSections = those => those.forEach(x => {
    add('heading', x.heading);
    x.items.forEach(({ text: own, lead }, i) => {
      const text = lead && own.startsWith(`${lead}:`) ? `${lead}${colon}${own.slice(lead.length + 1)}` : own;
      // A list of one needs no bullet.
      add(x.items.length === 1 ? 'body' : 'bullet', text, { index: i, of: x.items.length, ...(lead && text.startsWith(lead) ? { lead } : {}) });
    });
  });
  const addExperience = () => {
    const jobs = model.experience;
    if (!jobs.length) return;
    add('heading', labels.experience);
    const { parseDate } = require('./fact-check');
    const { formatDatePart } = require('./cv-document');
    const month = v => { const p = parseDate(v); return p.year ? p.year * 12 + (p.month || 1) : 0; };
    const gaps = [...(model.gaps || [])].sort((x, y) => month(y.from) - month(x.from));
    const addGap = g => add('gap', `${[String(g.label || labels.gap).trim(), String(g.note || '').trim()].filter(Boolean).join(': ')} | ${[g.from, g.to].map(v => formatDatePart(v, lang)).filter(Boolean).join(' – ')}`);
    const isBare = job => !job.bullets.length && !job.intro;
    // Early jobs without any lines of their own stand in one line each.
    let short = jobs.length;
    while (short > 1 && isBare(jobs[short - 1])) short--;
    if (isBare(jobs[0])) short = jobs.length;
    jobs.forEach((job, n) => {
      const started = month(String(job.dateRange || '').split(/\s[–-]\s/)[0]);
      while (gaps.length && started && month(gaps[0].from) > started) addGap(gaps.shift());
      const title = job.title || job.company || job.heading;
      // "Freelance web developer, Freelance" says the same thing twice.
      const isRepeat = OWN_BOSS_RE.test(job.company || '') && String(job.title || '').toLowerCase().includes(job.company.toLowerCase());
      const place = [job.title && !isRepeat ? job.company : '', job.location].filter(Boolean);
      // Dates stand beside the employer and not at the far edge, where some readers take them for a column of their own.
      const withDates = text => [text, job.dateRange].filter(Boolean).join(' | ');
      if (n >= short) {
        add('jobline', withDates([title, ...place].join(comma)), { lead: title, dates: job.dateRange });
      } else if (options.longCareer) {
        add('job', job.heading, { lead: job.title });
        add('meta', [job.dateRange, job.location].filter(Boolean).join(' | '));
      } else if (title) {
        add('job', title);
        add('meta', withDates(place.join(comma)), { dates: job.dateRange, ...(job.title && job.company && !isRepeat ? { lead: job.company } : {}) });
      }
      add('intro', job.intro);
      job.bullets.forEach((t, i) => add('bullet', t, { index: i, of: job.bullets.length }));
    });
    gaps.forEach(addGap);
  };
  const order = model.order || (options.longCareer ? ['summary', 'results', 'experience'] : DEFAULT_ORDER);
  const parts = {
    summary: () => { if (model.summary) { add('heading', labels.summary); add('summary', model.summary); } },
    // Whatever the writer put before the experience.
    results: () => addSections(sections.filter(x => x.before === 'experience')),
    experience: addExperience,
    projects: () => addSections(sections.filter(x => x.before !== 'experience' && isProject(x))),
    sections: () => addSections(sections.filter(x => x.before !== 'experience' && !(order.includes('projects') && isProject(x)))),
    education: () => { if (model.education.length) { add('heading', labels.education); model.education.forEach(t => add('body', t, degreeParts(t))); } },
    certifications: () => { if (model.certifications.length) { add('heading', labels.certifications); model.certifications.forEach(t => add('body', t)); } },
    skills: () => {
      const groups = model.skillGroups || [];
      if (!groups.length && !model.skills.length) return;
      add('heading', labels.skills);
      if (!groups.length) add('body', model.skills.join(', '));
      else if (groups.length === 1 && (groups[0].category === labels.skills || /^(?:core skills|skills|المهارات(?: الأساسية)?)$/i.test(groups[0].category))) add('body', groups[0].items.join(comma));
      else for (const grp of groups) add('skillGroup', `${grp.category}${colon} ${grp.items.join(comma)}`, { category: grp.category, label: `${grp.category}${colon}`, items: grp.items });
    }
  };
  let keys = [...new Set([...order, ...DEFAULT_ORDER])].filter(k => parts[k] && (k !== 'projects' || order.includes(k)));
  if (model.skillsFirst && keys.indexOf('skills') > keys.indexOf('experience')) {
    keys = keys.filter(k => k !== 'skills');
    // The compact look keeps the results above the skills.
    keys.splice(keys.indexOf(options.longCareer || model.order ? 'experience' : 'results'), 0, 'skills');
  }
  keys.forEach(k => parts[k]());
  model.body.forEach(t => add('body', t));
  return blocks;
}

// ============================================================================
// 2b. BIDIRECTIONAL RUN SEGMENTATION (Arabic RTL vs Latin/Numeric/Tech LTR)
// ============================================================================

// The last choice takes a whole phrase ("Lean Six Sigma"): word by word it would be read from the right.
const MIXED_LTR_TOKEN_RE = /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|https?:\/\/[^\s<>]+|\+\d[\d\s().-]{6,}\d|(?:C\+\+|C#|F#|\.NET|CI\/CD)|(?:SAR|USD|AED|EUR|GBP)[ \t]*\d[\d,.]*|\d(?:[\d,.]*\d)?%?|[A-Za-z][A-Za-z0-9+.#/&'-]*(?:[ \t]+(?:[&–-][ \t]+)?[A-Za-z0-9][A-Za-z0-9+.#/&'-]*)*)/g;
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
    const token = m[0].length > 1 ? m[0].replace(/[.,/'-]+$/, '') : m[0]; // the full stop belongs to the Arabic sentence
    segs.push({ text: token, rtl: false });
    cursor = MIXED_LTR_TOKEN_RE.lastIndex = m.index + token.length;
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

/** Where the bold opening of a line ends; the label of a bullet keeps its colon. */
const labelEnd = ({ kind, text, lead }) => lead.length + (kind === 'bullet' || kind === 'body' ? (text.slice(lead.length).match(/^\s?:/) || [' '])[0].length : 0);

/** Where a part of the contact line leads, or '' for plain text. */
function contactLink(part) {
  if (/^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(part)) return `mailto:${part}`;
  if (/^https?:\/\/\S+$/i.test(part)) return part;
  return /^(?:www\.\S+|(?:[a-z\d-]+\.)+[a-z]{2,}(?:\/\S*)?)$/i.test(part) ? `https://${part}` : '';
}
const showLink = part => part.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '');

// Strict ECMA-376 <w:pPr> child order helper:
// pStyle -> keepNext -> keepLines -> pBdr -> shd -> tabs -> bidi -> spacing -> ind -> jc -> outlineLvl
function composePPr(parts) {
  const order = ['pStyle', 'keepNext', 'keepLines', 'widowControl', 'numPr', 'pBdr', 'shd', 'tabs', 'bidi', 'spacing', 'ind', 'jc', 'outlineLvl'];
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
  summary: { keepLines: true },
  job: { style: 'Heading2', keepNext: true, keepLines: true, bold: true },
  meta: { keepNext: true },
  jobline: { keepLines: true },
  intro: { keepNext: true, keepLines: true },
  gap: { keepLines: true },
  para: {},
  subject: { bold: true },
  skillGroup: {},
  bullet: { isBullet: true, style: 'ListBullet' }
};

function resolveDocxOptions(isArabicRtlOrOptions, dossier = null) {
  if (isArabicRtlOrOptions && typeof isArabicRtlOrOptions === 'object') {
    const opts = isArabicRtlOrOptions;
    const rtl = isRtl(opts);
    const language = langOf(opts, dossier);
    if (opts.spec && opts.spec.id) {
      return { rtl: rtl || opts.spec.direction === 'rtl', spec: opts.spec, pageNumbers: opts.pageNumbers, pageSize: opts.pageSize || opts.spec.defaultPageSize || 'A4', fit: opts.fit, language, footer: opts.footer };
    }
    const resolveInput = (dossier && typeof dossier === 'object' && !opts.dossier) ? { ...opts, dossier } : opts;
    const requestedTpl = opts.template || 'auto';
    const resolved = requestedTpl === 'auto'
      ? resolvePreferredCvTemplate(dossier || opts.dossier || {}, 'auto', resolveInput)
      : resolveTemplate(requestedTpl, resolveInput);
    const spec = resolved.kind === 'builtin' ? resolved.spec : CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
    const finalRtl = rtl || (resolved.kind === 'builtin' && spec.direction === 'rtl');
    return { rtl: finalRtl, spec, pageSize: opts.pageSize || spec.defaultPageSize || 'A4', fit: opts.fit, language };
  }
  const rtl = Boolean(isArabicRtlOrOptions);
  const spec = CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
  return { rtl, spec, pageSize: spec.defaultPageSize || 'A4', language: langOf({ rtl }, dossier) };
}

const scaledMargin = (spec, fit) => `${Math.round(parseFloat(spec.cssMargin) * ((fit && fit.margin) || 1) * 100) / 100}mm`;

/** Same density as the PDF: `font` and `space` are the factors fitCv() chose. */
function scaleDocxSpec(spec, fit) {
  if (!fit) return spec;
  const font = v => Math.round(v * fit.font);
  const space = v => Math.round(v * fit.space * (fit.space < 1 ? 0.8 : 1)); // Word sets looser lines, so a tight page needs tighter gaps there
  return { ...spec, cssMargin: scaledMargin(spec, fit), docxSize: font(spec.docxSize), docxTitleSize: font(spec.docxTitleSize), docxHeadingSize: font(spec.docxHeadingSize), docxSpacingAfter: space(spec.docxSpacingAfter), docxHeadingBefore: space(spec.docxHeadingBefore), docxHeadingAfter: space(spec.docxHeadingAfter) };
}

/**
 * Builds word/document.xml from plain text (one paragraph per line) or from
 * { kind, text } blocks produced by cvBlocks().
 */
function buildDocxXml(content, isArabicRtlOrOptions = false, hyperlinkSink = null) {
  const { rtl: isArabicRtl, spec: baseSpec, pageSize, fit, language, footer } = resolveDocxOptions(isArabicRtlOrOptions);
  const spec = scaleDocxSpec(baseSpec, fit);
  const blocks = Array.isArray(content) ? content.slice()
    : String(content).split('\n').map(line => line.trim()).filter(Boolean).map(text => ({ kind: 'body', text }));
  if (blocks.length === 0) blocks.push({ kind: 'body', text: '' });
  const langAttr = isArabicRtl ? 'xml:lang="ar-SA"' : `xml:lang="${language === 'en' ? 'en-US' : language}"`;
  const fonts = `<w:rFonts w:ascii="${spec.docxFont}" w:hAnsi="${spec.docxFont}" w:cs="${spec.docxCsFont}"/>`;
  const headingFonts = `<w:rFonts w:ascii="${spec.docxHeadingFont}" w:hAnsi="${spec.docxHeadingFont}" w:cs="${spec.docxCsFont}"/>`;
  const margin = Math.round(parseFloat(spec.cssMargin) * 56.7); // the PDF's millimetres, so both files break alike
  const pageDims = pageSize === 'Letter' ? { w: 12240, h: 15840, margin } : { w: 11906, h: 16838, margin };
  const edge = Math.min(567, Math.round(margin * 0.5)); // the page number stays inside the margin

  const registerHyperlink = (target) => {
    if (!hyperlinkSink || !target) return null;
    const raw = String(target).trim();
    if (!/^(?:https?:\/\/|mailto:)/i.test(raw)) return null;
    const rId = `rIdHl${hyperlinkSink.length + 1}`;
    hyperlinkSink.push({ id: rId, target: raw });
    return rId;
  };

  const renderTextRuns = (strVal, rPrInner, forceDir) => {
    const s = String(strVal || '');
    if (isArabicRtl || HAS_ARABIC_RE.test(s)) {
      return splitBidiSegments(s).map(seg => {
        const rtlTag = seg.rtl ? '<w:rtl/>' : '<w:rtl w:val="0"/>';
        const langTag = `<w:lang w:val="${language === 'en' || isArabicRtl ? 'en-US' : language}" w:bidi="ar-SA"/>`;
        const spaceAttr = /^\s|\s$/.test(seg.text) ? ' xml:space="preserve"' : '';
        return `<w:r><w:rPr>${rPrInner}${rtlTag}${langTag}</w:rPr><w:t${spaceAttr}>${escapeXml(seg.text)}</w:t></w:r>`;
      }).join('');
    }
    const dirTag = forceDir === 'rtl' ? '<w:rtl/>' : '';
    const spaceAttr = /^\s|\s$/.test(s) ? ' xml:space="preserve"' : '';
    return `<w:r><w:rPr>${rPrInner}${dirTag}</w:rPr><w:t${spaceAttr}>${escapeXml(s)}</w:t></w:r>`;
  };

  const accentColor = spec.docxAccent || spec.docxHeadingBorderColor;
  const xmlParagraphs = blocks.map((block, at) => {
    const { kind, text } = block;
    const isAfterHeading = at > 0 && blocks[at - 1].kind === 'heading';
    const k = DOCX_KINDS[kind] || {};
    const pParts = { widowControl: '<w:widowControl/>' };
    if (k.style) pParts.pStyle = `<w:pStyle w:val="${k.style}"/>`;
    // A job never leaves its first bullet, or its last one, alone on a page.
    if (k.keepNext || (kind === 'bullet' && block.of > 1 && (block.index === 0 || block.index === block.of - 2))) pParts.keepNext = '<w:keepNext/>';
    if (kind === 'para' || kind === 'subject') pParts.spacing = '<w:spacing w:after="160" w:line="276" w:lineRule="auto"/>';
    if (kind === 'job') pParts.spacing = `<w:spacing w:before="${isAfterHeading ? 0 : Math.round(spec.docxSpacingAfter * 2.2)}" w:after="10"/>`;
    if (kind === 'meta') pParts.spacing = '<w:spacing w:after="40"/>';
    if (kind === 'jobline') pParts.spacing = `<w:spacing w:before="${at > 0 && blocks[at - 1].kind === 'jobline' ? 0 : Math.round(spec.docxSpacingAfter * 1.8)}" w:after="40"/>`;
    if (kind === 'gap') pParts.spacing = `<w:spacing w:before="${isAfterHeading ? 0 : Math.round(spec.docxSpacingAfter * 2.2)}" w:after="${spec.docxSpacingAfter}"/>`;
    if (k.keepLines) pParts.keepLines = '<w:keepLines/>';
    if (kind === 'heading') {
      pParts.pBdr = `<w:pBdr><w:bottom w:val="single" w:sz="${spec.docxHeadingBorderSz}" w:space="1" w:color="${spec.docxHeadingBorderColor}"/></w:pBdr>`;
      pParts.spacing = `<w:spacing w:before="${spec.docxHeadingBefore}" w:after="${spec.docxHeadingAfter}"/>`;
      pParts.outlineLvl = '<w:outlineLvl w:val="0"/>';
    }
    if (kind === 'job') pParts.outlineLvl = '<w:outlineLvl w:val="1"/>';
    if (kind === 'summary' && spec.docxShadedSummary) {
      // Borders in the colour of the band are its padding; the bar stands where reading begins.
      const edgeOf = (side, bar) => `<w:${side} w:val="single" w:sz="${bar ? 18 : 4}" w:space="${side === 'left' || side === 'right' ? 6 : 4}" w:color="${bar ? accentColor : 'F2F4F7'}"/>`;
      pParts.pBdr = `<w:pBdr>${edgeOf('top')}${edgeOf('left', !isArabicRtl)}${edgeOf('bottom')}${edgeOf('right', isArabicRtl)}</w:pBdr>`;
      pParts.ind = '<w:ind w:left="140" w:right="140"/>';
      pParts.shd = '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>';
      pParts.spacing = `<w:spacing w:before="60" w:after="${spec.docxSpacingAfter + 40}"/>`;
    }
    if (isArabicRtl) pParts.bidi = '<w:bidi/>';
    if (k.isBullet) {
      pParts.numPr = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>';
      pParts.ind = isArabicRtl
        ? '<w:ind w:start="260" w:hanging="260"/>'
        : '<w:ind w:left="260" w:hanging="260"/>';
    }
    const centeredHeader = !isArabicRtl && spec.docxCenterHeader && (kind === 'name' || kind === 'title' || kind === 'contact');
    pParts.jc = centeredHeader
      ? '<w:jc w:val="center"/>'
      : (isArabicRtl ? '<w:jc w:val="start"/>' : '<w:jc w:val="left"/>');

    const baseSize = kind === 'name' ? spec.docxTitleSize
      : (kind === 'heading' ? spec.docxHeadingSize : Math.max(16, spec.docxSize + (k.sizeOffset || 0)));
    if (spec.longCareer) { // Word's own line height is looser than the PDF's and would push this look onto another page
      const line = `w:line="${Math.round(baseSize * 10 * parseFloat(spec.cssLineHeight))}" w:lineRule="exact"/>`;
      pParts.spacing = pParts.spacing ? pParts.spacing.replace('/>', ` ${line}`) : `<w:spacing ${line}`;
    }
    const pPr = composePPr(pParts);
    const szTag = `<w:sz w:val="${baseSize}"/><w:szCs w:val="${baseSize}"/>`;
    const runFont = kind === 'heading' || kind === 'name' ? headingFonts : fonts;
    const accent = kind === 'heading' || kind === 'name' ? `<w:color w:val="${accentColor}"/>` : (kind === 'title' ? '<w:color w:val="334155"/>' : ['meta', 'contact', 'gap'].includes(kind) ? '<w:color w:val="475569"/>' : '');
    const styleTags = (k.bold || kind === 'title' ? '<w:b/><w:bCs/>' : '') + (k.italic && !isArabicRtl ? '<w:i/><w:iCs/>' : '') + (kind === 'heading' && !isArabicRtl && !spec.plainHeadings ? '<w:caps/>' : '') + accent;
    const fullText = String(text || '');

    let runsXml;
    if (kind === 'skillGroup' && block.category && Array.isArray(block.items)) {
      runsXml = renderTextRuns(`${block.label || `${block.category}:`} `, `${runFont}<w:b/><w:bCs/><w:color w:val="${accentColor}"/>${szTag}`) +
        renderTextRuns(block.items.join(isArabicRtl ? '، ' : ', '), `${runFont}${szTag}`);
    } else if (block.lead && fullText.startsWith(block.lead)) {
      const cut = labelEnd(block);
      runsXml = renderTextRuns(fullText.slice(0, cut), `${runFont}<w:b/><w:bCs/>${kind === 'job' || kind === 'meta' ? `<w:color w:val="${accentColor}"/>` : ''}${szTag}`) +
        renderTextRuns(block.dates ? fullText.slice(cut, -block.dates.length) : fullText.slice(cut), `${runFont}${styleTags}${szTag}`) +
        (block.dates ? renderTextRuns(block.dates, `${runFont}<w:color w:val="1F2937"/>${szTag}`) : '');
    } else if (kind === 'contact' && hyperlinkSink) {
      const renderedParts = fullText.split(' | ').filter(Boolean).map(part => {
        const rId = registerHyperlink(contactLink(part));
        return rId
          ? `<w:hyperlink r:id="${rId}"><w:r><w:rPr>${runFont}${szTag}<w:color w:val="${accentColor}"/></w:rPr><w:t>${escapeXml(showLink(part))}</w:t></w:r></w:hyperlink>`
          : renderTextRuns(part, `${runFont}${styleTags}${szTag}`);
      });
      runsXml = renderedParts.join(isArabicRtl
        ? `<w:r><w:rPr>${runFont}${szTag}<w:rtl/></w:rPr><w:t xml:space="preserve"> | </w:t></w:r>` // keeps the parts in reading order
        : renderTextRuns(' | ', `${runFont}${styleTags}${szTag}`));
    } else {
      runsXml = renderTextRuns(fullText, `${runFont}${styleTags}${szTag}`);
    }
    return `    <w:p>${pPr}${runsXml}</w:p>`;
  }).join('\n');

  const rNs = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<w:document ${langAttr} xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ${rNs}>`,
    `  <w:body>`,
    xmlParagraphs,
    `    <w:sectPr>${footer ? '<w:footerReference w:type="default" r:id="rIdFooter"/>' : ''}<w:pgSz w:w="${pageDims.w}" w:h="${pageDims.h}"/><w:pgMar w:top="${pageDims.margin}" w:right="${pageDims.margin}" w:bottom="${pageDims.margin}" w:left="${pageDims.margin}" w:header="${edge}" w:footer="${edge}" w:gutter="0"/>${footer ? '<w:titlePg/>' : ''}</w:sectPr>`,
    `  </w:body>`,
    `</w:document>`
  ].join('\n');
}

/** The tag Word checks spelling by. */
const wordLanguage = language => ({ en: 'en-US', ar: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', it: 'it-IT', nl: 'nl-NL', pt: 'pt-PT', pl: 'pl-PL', sv: 'sv-SE', da: 'da-DK', no: 'nb-NO', fi: 'fi-FI', cs: 'cs-CZ', ro: 'ro-RO', hu: 'hu-HU', el: 'el-GR' }[language] || 'en-US');

class DocxGenerator {
  static createContentTypesXml(footer = '') {
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
      `  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
      `  <Default Extension="xml" ContentType="application/xml"/>`,
      `  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
      `  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`,
      `  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`,
      ...(footer ? ['  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'] : []),
      `  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`,
      `</Types>`
    ].join('\n');
  }

  static createRelsXml() {
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>`,
      `  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>`,
      `</Relationships>`
    ].join('\n');
  }

  /** Title, author and language, as Word and applicant systems show them. */
  static createCoreXml({ title = '', author = '', language = 'en' } = {}) {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      `<dc:title>${escapeXml(title)}</dc:title><dc:creator>${escapeXml(author)}</dc:creator><dc:language>${escapeXml(language)}</dc:language></cp:coreProperties>`;
  }

  static createFooterXml(name, spec, isArabicRtl = false) {
    const rPr = `<w:rPr><w:rFonts w:ascii="${spec.docxFont}" w:hAnsi="${spec.docxFont}" w:cs="${spec.docxCsFont}"/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr>`;
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr>${isArabicRtl ? '<w:bidi/><w:jc w:val="end"/>' : '<w:jc w:val="right"/>'}</w:pPr>` +
      `<w:r>${isArabicRtl ? rPr.replace('</w:rPr>', '<w:rtl/></w:rPr>') : rPr}<w:t xml:space="preserve">${escapeXml(name)} | </w:t></w:r><w:r>${rPr}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rPr}<w:instrText>PAGE</w:instrText></w:r><w:r>${rPr}<w:fldChar w:fldCharType="end"/></w:r></w:p></w:ftr>`;
  }

  static createDocumentRelsXml(hyperlinks = [], footer = '') {
    const hlXml = (Array.isArray(hyperlinks) ? hyperlinks : []).map(h =>
      `  <Relationship Id="${escapeXml(h.id)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(h.target)}" TargetMode="External"/>`
    );
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
      `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
      `  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>`,
      ...(footer ? ['  <Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'] : []),
      ...hlXml,
      `</Relationships>`
    ].join('\n');
  }

  static createNumberingXml(isArabicRtl = false) {
    const indXml = isArabicRtl
      ? `<w:ind w:start="260" w:hanging="260"/>`
      : `<w:ind w:left="260" w:hanging="260"/>`;
    return [
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
      `  <w:abstractNum w:abstractNumId="0">`,
      `    <w:lvl w:ilvl="0">`,
      `      <w:start w:val="1"/>`,
      `      <w:numFmt w:val="bullet"/>`,
      `      <w:lvlText w:val="\u2022"/>`,
      `      <w:lvlJc w:val="left"/>`,
      `      <w:pPr>${indXml}</w:pPr>`,
      `    </w:lvl>`,
      `  </w:abstractNum>`,
      `  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`,
      `</w:numbering>`
    ].join('\n');
  }

  static createStylesXml(spec = CV_TEMPLATES['executive-modern'], language = 'en') {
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
      `      <w:lang w:val="${wordLanguage(language)}" w:bidi="ar-SA"/>`,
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
      `  <w:style w:type="paragraph" w:styleId="Heading2">`,
      `    <w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>`,
      `    <w:pPr><w:keepNext/><w:outlineLvl w:val="1"/></w:pPr>`,
      `    <w:rPr><w:b/><w:bCs/></w:rPr>`,
      `  </w:style>`,
      `  <w:style w:type="paragraph" w:styleId="ListBullet">`,
      `    <w:name w:val="List Bullet"/><w:basedOn w:val="Normal"/>`,
      `    <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:spacing w:after="${Math.max(s.docxSpacingAfter < 30 ? 8 : 30, s.docxSpacingAfter - 10)}"/></w:pPr>`,
      `    <w:rPr><w:rFonts w:ascii="${s.docxFont}" w:hAnsi="${s.docxFont}" w:cs="${s.docxCsFont}"/><w:sz w:val="${s.docxSize}"/><w:szCs w:val="${s.docxSize}"/></w:rPr>`,
      `  </w:style>`,
      `</w:styles>`
    ].join('\n');
  }

  /**
   * Builds a complete .docx buffer from text or CV object.
   */
  static buildDocxBuffer(contentOrCv, isArabicRtlOrOptions = false) {
    const resolvedOpts = resolveDocxOptions(isArabicRtlOrOptions, contentOrCv);
    const model = buildCvModel(contentOrCv, { rtl: resolvedOpts.rtl, language: resolvedOpts.language, allowAsk: resolvedOpts.allowAsk });
    const { longCareer } = resolvedOpts.spec;
    return DocxGenerator.zipBlocks(cvBlocks(model, { rtl: resolvedOpts.rtl, longCareer }), { ...resolvedOpts, footer: longCareer || resolvedOpts.pageNumbers ? model.name : '' });
  }

  static zipBlocks(blocks, resolvedOpts) {
    const hyperlinks = [];
    const documentXml = buildDocxXml(blocks, resolvedOpts, hyperlinks);

    const zip = new MiniZipBuilder();
    zip.addFile('[Content_Types].xml', DocxGenerator.createContentTypesXml(resolvedOpts.footer));
    zip.addFile('_rels/.rels', DocxGenerator.createRelsXml());
    const author = (blocks.find(b => b.kind === 'name') || {}).text || '';
    zip.addFile('docProps/core.xml', DocxGenerator.createCoreXml({ title: resolvedOpts.docTitle || [author, (blocks.find(b => b.kind === 'title') || {}).text].filter(Boolean).join(' – '), author, language: resolvedOpts.language }));
    zip.addFile('word/_rels/document.xml.rels', DocxGenerator.createDocumentRelsXml(hyperlinks, resolvedOpts.footer));
    if (resolvedOpts.footer) zip.addFile('word/footer1.xml', DocxGenerator.createFooterXml(resolvedOpts.footer, resolvedOpts.spec, resolvedOpts.rtl));
    zip.addFile('word/styles.xml', DocxGenerator.createStylesXml(scaleDocxSpec(resolvedOpts.spec, resolvedOpts.fit), resolvedOpts.language));
    zip.addFile('word/numbering.xml', DocxGenerator.createNumberingXml(resolvedOpts.rtl));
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
    .replace(/[\u2022\u25CF\u25AA]/g, '-').replace(/\u2026/g, '...').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '').replace(/\s/g, ' ');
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
    const chromeArgs = [
      '--headless=new',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
      '--no-pdf-header-footer',
      `--print-to-pdf=${pdfPath}`
    ];
    if (process.env.CREW_CHROME_NO_SANDBOX === '1') {
      chromeArgs.push('--no-sandbox');
    }
    chromeArgs.push(pathToFileURL(htmlPath).href);
    execFileSync(browser, chromeArgs, { timeout: options.timeoutMs || 90000, stdio: ['ignore', 'ignore', 'pipe'] });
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

// Tight to loose. The floor keeps 9.5pt English and 10pt Arabic readable; only the first step touches the margins.
const FIT_STEPS = Object.freeze([
  { font: 0.94, space: 0.55, margin: 0.82 },
  { font: 0.94, space: 0.6 }, { font: 0.96, space: 0.75 }, { font: 0.98, space: 0.9 }, { font: 1, space: 1 },
  { font: 1.01, space: 1.2 }, { font: 1.03, space: 1.45 }, { font: 1.05, space: 1.75 }, { font: 1.06, space: 2.1 }
]);
const PAGE_MM = { A4: [210, 297], Letter: [215.9, 279.4] };

/** Height of the CV at every density, in pages, measured in one browser run. Null without a browser. */
function measureFit(html, spec, pageSize) {
  const browser = process.env.CREW_NO_BROWSER_PDF === '1' ? null : findBrowserExecutable();
  if (!browser) return null;
  const margin = parseFloat(spec.cssMargin);
  const [w, h] = PAGE_MM[pageSize] || PAGE_MM.A4;
  const script = `<script>document.fonts.ready.then(()=>{const r=document.documentElement,b=document.body;` +
    `const out=${JSON.stringify(FIT_STEPS)}.map(s=>{const m=2*${margin}*(s.margin||1);b.style.width=(${w}-m)+'mm';r.style.setProperty('--font',s.font);r.style.setProperty('--space',s.space);return b.getBoundingClientRect().height*25.4/96/(${h}-m)});` +
    `r.setAttribute('data-fit',JSON.stringify(out))})</script></body>`;
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fit-'));
    const file = path.join(dir, 'cv.html');
    fs.writeFileSync(file, html.replace('</body>', script), 'utf8');
    const args = ['--headless=new', `--user-data-dir=${path.join(dir, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost', '--virtual-time-budget=4000', ...(process.env.CREW_CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : []), '--dump-dom', pathToFileURL(file).href];
    const dom = execFileSync(browser, args, { timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 }).toString('utf8');
    const m = dom.match(/data-fit="(\[[\d.,e-]+\])"/);
    return m ? JSON.parse(m[1]) : null;
  } catch (_) {
    return null;
  } finally {
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (_) { /* temp folder */ } }
  }
}

const countPdfPages = buffer => (buffer.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) || []).length;

/**
 * Picks the density that uses the fewest pages and fills them evenly, then prints.
 * `minPages`: pages the career deserves, used when the text can fill them.
 * @returns {{ options: Object, pdf: Buffer|null, pages: number|null, lastPageFill: number|null }}
 */
function fitCv(cvData, options = {}) {
  const resolved = resolvePreferredCvTemplate(cvData, options.template || 'auto', { ...options, dossier: cvData });
  const isBuiltin = resolved.kind === 'builtin';
  const spec = isBuiltin ? withLook(resolved.spec, options.look) : CV_TEMPLATES['executive-modern'];
  const pageSize = options.pageSize || (resolved.recommendation && resolved.recommendation.pageSize) || spec.defaultPageSize || 'A4';
  const base = { ...options, ...(isBuiltin ? { template: spec.id, spec, templateSpec: spec } : {}), pageSize };
  const heights = measureFit(renderCvHtml(cvData, base), spec, pageSize);
  if (!heights) return { options: base, pdf: null, pages: null, lastPageFill: null };
  let pages = Math.max(1, Math.ceil(heights[0] - 0.005));
  // A long career squeezed onto one page looks worse than two that are well filled.
  if (options.minPages > pages && heights[heights.length - 1] >= options.minPages - 0.4) pages = options.minPages;
  for (; ; pages++) {
    // Page breaks between kept-together blocks cost a little room on every page but the last.
    const room = pages - 0.03 * (pages - 1);
    let step = FIT_STEPS.length - 1;
    while (step > 0 && heights[step] > room - 0.02) step--;
    for (; step >= 0; step--) {
      const fitted = { ...base, pages, pageNumbers: pages > 1, fit: FIT_STEPS[step] };
      const pdf = printHtmlToPdf(renderCvHtml(cvData, { ...fitted, title: options.title }), { quiet: true });
      if (!pdf) return { options: fitted, pdf: null, pages: null, lastPageFill: null };
      const printed = countPdfPages(pdf);
      if (printed <= pages) {
        return { options: fitted, pdf, pages: printed, lastPageFill: Math.round(Math.min(1, Math.max(0.02, heights[step] - (printed - 1))) * 100) / 100 };
      }
    }
    // Two lines too many at the tightest: one page more, well filled, and not a last page with two lines.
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
  out = out.replace(/\{\{\{([\w.]+)\}\}\}/g, (_, p) => {
    // Triple-brace is permitted strictly for pre-sanitized safe slots (`cv.html`)
    if (p === 'cv.html') return String(lookupPath(data, p));
    return esc(lookupPath(data, p));
  });
  return out.replace(/\{\{([\w.]+)\}\}/g, (_, p) => esc(lookupPath(data, p)));
}

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function loadBundledFontFaceCss(rtl) {
  const fontsDir = path.resolve(__dirname, '..', '..', 'assets', 'fonts');
  const entries = rtl
    ? [
        ['IBM Plex Sans Arabic', 400, 'IBMPlexSansArabic-Regular.woff2'],
        ['IBM Plex Sans Arabic', 600, 'IBMPlexSansArabic-SemiBold.woff2'],
        ['IBM Plex Sans Arabic', 700, 'IBMPlexSansArabic-Bold.woff2']
      ]
    : [
        ['Inter', 400, 'Inter-Regular.woff2'],
        ['Inter', 600, 'Inter-SemiBold.woff2'],
        ['Inter', 700, 'Inter-Bold.woff2'],
        ['Source Serif 4', 400, 'SourceSerif4-Regular.woff2'],
        ['Source Serif 4', 700, 'SourceSerif4-Bold.woff2']
      ];
  const rules = [];
  for (const [family, weight, fileName] of entries) {
    const filePath = path.join(fontsDir, fileName);
    if (fs.existsSync(filePath)) {
      const url = pathToFileURL(filePath).href;
      rules.push(`@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url("${url}") format("woff2")}`);
    }
  }
  return rules.join('');
}

const cssString = text => `"${String(text).replace(/["\\<\n\r]/g, ch => `\\${ch.charCodeAt(0).toString(16)} `)}"`;

function buildTemplateCss(spec, pageSize, rtl, fit, name = '') {
  const isSerif = spec.id === 'harvard-classic' || spec.serif;
  const pg = pageSize || spec.defaultPageSize || 'A4';
  const fontFaces = loadBundledFontFaceCss(rtl);
  const bodyFont = rtl
    ? '"IBM Plex Sans Arabic",Arial,Tahoma,"Segoe UI",sans-serif'
    : spec.longCareer ? spec.cssFont // the narrow font of the Word file keeps a long CV short
      : (isSerif ? '"Source Serif 4",Georgia,serif' : '"Inter",Calibri,Arial,sans-serif');
  const headingFont = rtl
    ? '"IBM Plex Sans Arabic",Arial,Tahoma,"Segoe UI",sans-serif'
    : spec.longCareer ? spec.cssHeadingFont : ((isSerif || spec.id === 'board-brief') ? '"Source Serif 4",Georgia,serif' : '"Inter",Calibri,Arial,sans-serif');
  const bodySize = rtl ? 10.5 : parseFloat(spec.cssBodySize);
  const lineHeight = rtl ? '1.60' : spec.cssLineHeight;
  const headingCase = rtl || spec.plainHeadings ? 'text-transform:none;letter-spacing:0;' : 'text-transform:uppercase;letter-spacing:.05em;';
  // Every size and gap follows --font and --space, so one pair of numbers balances the pages.
  const pt = v => `calc(${v}pt*var(--font))`;
  const gap = v => `calc(${v}px*var(--space))`;
  const summaryCss = spec.cssSummaryBand
    ? `.summary{background:#f2f4f7;border-inline-start:3px solid ${spec.cssAccent};padding:8px 12px;margin:${gap(4)} 0 ${gap(8)}}`
    : '';
  const t = `.tpl-${spec.id}`;
  const longCareerCss = spec.longCareer ? [
    `body{font-variant-ligatures:none}`, // joined letters come out wrong in some text readers
    `${t} h3{margin:${gap(7)} 0 0}`,`${t} h2+h3{margin-top:0}`, `${t} h3 .lead{color:${spec.cssAccent}}`, `${t} .meta{color:#1a1a1a;margin:0}`
  ].join('') : '';
  return [
    fontFaces,
    name ? `@page{@bottom-${rtl ? 'left' : 'right'}{content:${cssString(name)} " | " counter(page);font:8pt ${bodyFont};color:#334155}}@page:first{@bottom-${rtl ? 'left' : 'right'}{content:none}}` : '', // browsers write the margin first, and a reader would meet it before the name
    `:root{--font:${fit ? fit.font : 1};--space:${fit ? fit.space : 1}}`,
    `@page{size:${pg};margin:${scaledMargin(spec, fit)}}`,
    `*{box-sizing:border-box}`,
    `body.tpl-${spec.id}{font-family:${bodyFont};font-size:${pt(bodySize)};color:#1a1a1a;line-height:${lineHeight};margin:0;orphans:2;widows:2}`,
    `${t} h1{font-family:${headingFont};font-size:${pt(rtl ? 22 : 23)};line-height:1.2;font-weight:700;margin:0 0 ${gap(3)};text-align:${spec.cssHeaderAlign};color:${spec.cssAccent};letter-spacing:${rtl ? '0' : '-.01em'}}`,
    `${t} .title{font-size:${pt(bodySize + 1.2)};font-weight:600;color:#334155;text-align:${spec.cssHeaderAlign};margin:0 0 ${gap(3)}}`,
    `${t} .contact{font-size:${pt(9.2)};color:#475569;text-align:${spec.cssHeaderAlign};margin:0 0 ${gap(8)}}`,
    `${t} .contact a{color:${spec.cssAccent};text-decoration:none;white-space:nowrap}`,
    `${t} h2{font-family:${headingFont};font-size:${pt(bodySize + (spec.plainHeadings || rtl ? 2 : 0.8))};font-weight:700;${headingCase}color:${spec.cssAccent};border-bottom:${spec.cssRuleStyle};margin:${gap(14)} 0 ${gap(6)};padding-bottom:2px;break-after:avoid}`,
    `${t} .beside{margin-inline-start:.45em;padding-inline-start:.7em;border-inline-start:1px solid #94a3b8}`,
    `${t} .role-date{color:#1f2937;white-space:nowrap;font-variant-numeric:tabular-nums;unicode-bidi:isolate}`,
    `${t} .gap{color:#475569;margin:${gap(10)} 0 0}`, `${t} h2+.gap{margin-top:0}`,
    `${t} .jobline{margin:${gap(3)} 0 0;break-inside:avoid}`, `${t} :not(.jobline)+.jobline{margin-top:${gap(10)}}`,
    `${t} bdi{unicode-bidi:isolate}`,
    `${t} h3{font-size:${pt(bodySize + 0.6)};line-height:1.3;font-weight:700;color:#0f172a;margin:${gap(11)} 0 0;break-after:avoid}`, `${t} h2+h3{margin-top:0}`,
    `${t} p{margin:0 0 ${gap(4)}}`,
    `${t} .meta{font-size:${pt(9.4)};color:#475569;margin:0 0 ${gap(3)};break-after:avoid}`,
    `${t} .meta .lead{color:${spec.cssAccent};font-weight:600}`,
    `${t} .skill-row{margin:0 0 ${gap(3)};break-inside:avoid}`,
    `${t} .skill-row strong{color:${spec.cssAccent}}`,
    `${t} ul{margin:${gap(2)} 0 ${gap(6)};padding-inline-start:17px}`,
    `${t} li{margin:0 0 ${gap(2.5)};break-inside:auto;orphans:2;widows:2}`, // a line of four or more may run over the page, two lines staying together
    // A job never leaves its first bullet, or its last one, alone on a page.
    `${t} li:first-child:not(:last-child){break-after:avoid}`,
    `${t} li:last-child:not(:first-child){break-before:avoid}`,
    `${t} .intro{margin:0 0 ${gap(2)};break-inside:avoid;break-after:avoid}`,
    `[dir="rtl"]{letter-spacing:0;font-kerning:none}`, '.nb{white-space:nowrap}',
    longCareerCss,
    summaryCss
  ].filter(Boolean).join('');
}

const HTML_TAGS = { name: 'h1', heading: 'h2', job: 'h3', bullet: 'li' };

/** Renders cvBlocks() as semantic single-column HTML (linear DOM order, flex date rows, grouped skills). */
function blocksToHtml(blocks, options = {}) {
  const rtl = isRtl(options);
  // "88–95" stays on one line.
  const escText = txt => (rtl ? wrapBdiLtrHtml(txt) : escapeHtml(txt).replace(/\d{1,9}–\d{1,9}/g, '<span class="nb">$&</span>'));
  const out = [];
  let inList = false;
  for (const block of blocks) {
    const { kind, text } = block;
    if ((kind === 'bullet') !== inList) { out.push(inList ? '</ul>' : '<ul>'); inList = !inList; }
    if (kind === 'contact') {
      const plain = part => (rtl && !HAS_ARABIC_RE.test(part) ? `<bdi dir="ltr">${escapeHtml(part)}</bdi>` : escText(part));
      const parts = text.split(' | ').map(part => (contactLink(part) ? `<a href="${escapeHtml(contactLink(part))}">${plain(showLink(part))}</a>` : plain(part)));
      out.push(`<p class="contact">${parts.join(' | ')}</p>`);
      continue;
    }
    if (kind === 'skillGroup' && block.category && Array.isArray(block.items)) {
      out.push(`<p class="skill-row"><strong>${escText(block.label || `${block.category}:`)}</strong> ${escText(block.items.join(rtl ? '، ' : ', '))}</p>`);
      continue;
    }
    const cut = block.lead ? labelEnd(block) : 0;
    // The bar between employer and dates is drawn, not written: with a letter between them, and no real gap,
    // applicant systems take the two for one entry.
    const isEntry = ['job', 'meta', 'jobline', 'gap'].includes(kind);
    const [body, ...beside] = block.isDegree
      ? [block.lead, text.slice(block.lead.length, block.dates ? -block.dates.length : undefined).replace(/^[\s,،]+|[\s,،]+$/g, ''), block.dates].filter(Boolean)
      : isEntry ? text.split(' | ') : [text];
    const content = cut ? `<strong class="lead">${escText(body.slice(0, cut))}</strong>${escText(body.slice(cut))}` : escText(body);
    const tag = HTML_TAGS[kind];
    const rest = beside.map(part => ` <span class="beside${part === block.dates ? ' role-date' : ''}">${escText(part)}</span>`).join('');
    out.push(tag ? `<${tag}>${content}${rest}</${tag}>` : `<p class="${kind}">${content}${rest}</p>`);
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
  const model = buildCvModel(cvData, { rtl, language: options.language || options.lang, allowAsk: options.allowAsk });
  const spec = resolved.kind === 'builtin' ? resolved.spec : CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
  const css = buildTemplateCss(spec, options.pageSize || spec.defaultPageSize, rtl, options.fit, options.pages > 2 ? model.name : ''); // in a PDF a page line lands in the middle of a job's text
  return [
    '<!DOCTYPE html>', `<html lang="${model.language}" dir="${rtl ? 'rtl' : 'ltr'}">`, '<head><meta charset="utf-8">',
    `<title>${escapeHtml(options.title || model.name || 'Curriculum Vitae')}</title>`, `<style>${css}</style></head><body class="tpl-${spec.id}">`,
    blocksToHtml(cvBlocks(model, { rtl, longCareer: spec.longCareer }), { rtl }),
    '</body></html>'
  ].join('\n');
}

/** Blanks every string that carries a [CONFIRM] marker, dropping it entirely when it is an array item. */
function blankMarkedText(value) {
  if (typeof value === 'string') return hasConfirmMarker(value) ? '' : value;
  if (Array.isArray(value)) return value.filter(v => typeof v !== 'string' || !hasConfirmMarker(v)).map(blankMarkedText);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, blankMarkedText(v)]));
  }
  return value;
}

/** Template data: the raw dossier plus `cv` (escaped, pre-rendered sections) for {{cv.html}} shells. */
function cvTemplateData(cvData, options = {}) {
  const rtl = isRtl(options);
  const { filterVisibleClaims } = require('./dossier');
  const raw = (cvData && typeof cvData === 'object') ? cvData : { content: cvData };
  const isUnconfStr = v => /\[\s*CONFIRM\b[^\]\n]{0,80}\]/i.test(String(v || ''));
  const isObjUnconf = obj => Boolean(obj && typeof obj === 'object' && (
    obj.pendingConfirmation === true ||
    (obj.status !== undefined && String(obj.status === null ? '' : obj.status).trim().toUpperCase() !== 'VERIFIED')
  ));
  const unconfEmployerIds = new Set(
    Array.isArray(raw.employers)
      ? raw.employers
          .filter(e => e && (isObjUnconf(e) || isUnconfStr(`${e.name || ''} ${e.title || ''}`)))
          .map(e => e.id)
          .filter(Boolean)
      : []
  );
  const sq = resolveSkillQuarantine(raw);
  const safeClaims = Array.isArray(raw.claims)
    ? filterVisibleClaims(raw, { allowAsk: options.allowAsk }).visible.filter(c => (
        c &&
        (c.status === undefined || String(c.status === null ? '' : c.status).trim().toUpperCase() === 'VERIFIED') &&
        c.pendingConfirmation !== true &&
        !claimHasConfirmMarker(c) &&
        (!c.employerId || !unconfEmployerIds.has(c.employerId))
      )).map(c => {
        const out = { ...c };
        for (const k of ['tools', 'technologies', 'skills']) {
          if (Array.isArray(c[k])) out[k] = c[k].filter(t => sq.isSkillItemAllowed(t) && !sq.containsQuarantinedSkill(sq.getSkillName(t)));
        }
        return out;
      })
    : undefined;
  let safeSkills;
  if (Array.isArray(raw.skills)) {
    safeSkills = sq.allBlocked ? [] : raw.skills.filter(s => sq.isSkillItemAllowed(s) && !sq.containsQuarantinedSkill(sq.getSkillName(s))).map(s => sq.getSkillName(s)).filter(Boolean);
  } else if (raw.skills && typeof raw.skills === 'object') {
    safeSkills = {};
    for (const [k, vals] of Object.entries(raw.skills)) {
      if (!Array.isArray(vals)) continue;
      if (isUnconfStr(k) || sq.containsQuarantinedSkill(k)) continue;
      safeSkills[k] = sq.allBlocked ? [] : vals.filter(s => sq.isSkillItemAllowed(s) && !sq.containsQuarantinedSkill(sq.getSkillName(s))).map(s => sq.getSkillName(s)).filter(Boolean);
    }
  }
  const safeSummary = raw.summary !== undefined
    ? (typeof raw.summary === 'object' && raw.summary !== null
        ? ((isObjUnconf(raw.summary) || isUnconfStr(raw.summary.text)) ? { ...raw.summary, text: '' } : raw.summary)
        : (isUnconfStr(raw.summary) ? '' : raw.summary))
    : undefined;
  const safeExperience = Array.isArray(raw.experience)
    ? raw.experience
        .filter(e => e && !isObjUnconf(e) && !isUnconfStr(e.employer) && !isUnconfStr(e.title))
        .map(e => ({
          ...e,
          ...(e.location !== undefined && isUnconfStr(e.location) ? { location: '' } : {}),
          ...(e.startDate !== undefined && isUnconfStr(e.startDate) ? { startDate: '' } : {}),
          ...(e.endDate !== undefined && isUnconfStr(e.endDate) ? { endDate: '' } : {}),
          ...(Array.isArray(e.bullets)
            ? {
                bullets: e.bullets.filter(b => (
                  !isObjUnconf(b) &&
                  !isUnconfStr(typeof b === 'object' && b !== null ? b.text : b)
                ))
              }
            : {})
        }))
    : undefined;
  const safeEducation = Array.isArray(raw.education)
    ? raw.education.filter(ed => ed && !isObjUnconf(ed) && !hasConfirmMarker(ed))
    : undefined;
  const safeEmployers = Array.isArray(raw.employers)
    ? raw.employers
        .filter(e => e && !isObjUnconf(e) && !isUnconfStr(typeof e === 'string' ? e : `${e.name || ''} ${e.title || ''}`))
        .map(e => (typeof e === 'object' && e !== null
          ? {
              ...e,
              ...(e.location !== undefined && isUnconfStr(e.location) ? { location: '' } : {}),
              ...(hasConfirmMarker([e.startDate, e.startYear]) ? { startYear: '' } : {}),
              ...(hasConfirmMarker([e.endDate, e.endYear]) ? { endYear: '' } : {}),
              ...(hasConfirmMarker([e.startDate, e.startYear]) ? { startDate: '' } : {}),
              ...(hasConfirmMarker([e.endDate, e.endYear]) ? { endDate: '' } : {})
            }
          : e))
    : undefined;
  const safeDegrees = Array.isArray(raw.degrees)
    ? raw.degrees.filter(d => d && !isObjUnconf(d) && !hasConfirmMarker(d))
    : undefined;
  const safeCertifications = Array.isArray(raw.certifications)
    ? raw.certifications.filter(c => c && !isObjUnconf(c) && !hasConfirmMarker(c))
    : undefined;
  const isCandFieldBad = (obj, val, ...statusKeys) => (
    obj.pendingConfirmation === true ||
    statusKeys.some(k => obj[k] !== undefined && String(obj[k] === null ? '' : obj[k]).trim().toUpperCase() !== 'VERIFIED') ||
    isUnconfStr(val)
  );
  const safeCandidate = (raw.candidate && typeof raw.candidate === 'object')
    ? {
        ...raw.candidate,
        ...(raw.candidate.name !== undefined && isCandFieldBad(raw.candidate, raw.candidate.name, 'nameStatus') ? { name: '' } : {}),
        ...(raw.candidate.currentTitle !== undefined && isCandFieldBad(raw.candidate, raw.candidate.currentTitle, ...TITLE_STATUS_KEYS) ? { currentTitle: '' } : {}),
        ...(raw.candidate.headline !== undefined && isCandFieldBad(raw.candidate, raw.candidate.headline, ...TITLE_STATUS_KEYS) ? { headline: '' } : {}),
        ...(raw.candidate.summary !== undefined && isCandFieldBad(raw.candidate, raw.candidate.summary, 'summaryStatus') ? { summary: '' } : {}),
        ...(raw.candidate.email !== undefined && isCandFieldBad(raw.candidate, raw.candidate.email, 'emailStatus') ? { email: '' } : {}),
        ...(raw.candidate.phone !== undefined && isCandFieldBad(raw.candidate, raw.candidate.phone, 'phoneStatus') ? { phone: '' } : {}),
        ...(raw.candidate.location !== undefined && isCandFieldBad(raw.candidate, raw.candidate.location, 'locationStatus') ? { location: '' } : {}),
        ...(raw.candidate.linkedin !== undefined && isCandFieldBad(raw.candidate, raw.candidate.linkedin, 'linkedinStatus') ? { linkedin: '' } : {}),
        ...(raw.candidate.linkedIn !== undefined && isCandFieldBad(raw.candidate, raw.candidate.linkedIn, 'linkedinStatus') ? { linkedIn: '' } : {}),
        ...(raw.candidate.linkedinUrl !== undefined && isCandFieldBad(raw.candidate, raw.candidate.linkedinUrl, 'linkedinStatus') ? { linkedinUrl: '' } : {}),
        ...(raw.candidate.website !== undefined && isCandFieldBad(raw.candidate, raw.candidate.website, 'websiteStatus') ? { website: '' } : {}),
        ...(raw.candidate.portfolio !== undefined && isCandFieldBad(raw.candidate, raw.candidate.portfolio, 'websiteStatus') ? { portfolio: '' } : {}),
        ...(raw.candidate.contact && typeof raw.candidate.contact === 'object'
          ? {
              contact: {
                ...raw.candidate.contact,
                ...(raw.candidate.contact.email !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.email, 'emailStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.email, 'emailStatus')) ? { email: '' } : {}),
                ...(raw.candidate.contact.phone !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.phone, 'phoneStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.phone, 'phoneStatus')) ? { phone: '' } : {}),
                ...(raw.candidate.contact.location !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.location, 'locationStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.location, 'locationStatus')) ? { location: '' } : {}),
                ...(raw.candidate.contact.linkedin !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.linkedin, 'linkedinStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.linkedin, 'linkedinStatus')) ? { linkedin: '' } : {}),
                ...(raw.candidate.contact.linkedIn !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.linkedIn, 'linkedinStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.linkedIn, 'linkedinStatus')) ? { linkedIn: '' } : {}),
                ...(raw.candidate.contact.linkedinUrl !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.linkedinUrl, 'linkedinStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.linkedinUrl, 'linkedinStatus')) ? { linkedinUrl: '' } : {}),
                ...(raw.candidate.contact.website !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.website, 'websiteStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.website, 'websiteStatus')) ? { website: '' } : {}),
                ...(raw.candidate.contact.portfolio !== undefined && (isCandFieldBad(raw.candidate, raw.candidate.contact.portfolio, 'websiteStatus') || isCandFieldBad(raw.candidate.contact, raw.candidate.contact.portfolio, 'websiteStatus')) ? { portfolio: '' } : {})
              }
            }
          : {})
      }
    : undefined;
  const sanitizedForModel = {
    ...raw,
    ...(safeCandidate !== undefined ? { candidate: safeCandidate } : {}),
    ...(safeSummary !== undefined ? { summary: safeSummary } : {}),
    ...(safeExperience !== undefined ? { experience: safeExperience } : {}),
    ...(safeEducation !== undefined ? { education: safeEducation } : {}),
    ...(safeEmployers !== undefined ? { employers: safeEmployers } : {}),
    ...(safeDegrees !== undefined ? { degrees: safeDegrees } : {}),
    ...(safeCertifications !== undefined ? { certifications: safeCertifications } : {}),
    ...(safeClaims !== undefined ? { claims: safeClaims } : {}),
    ...(safeSkills !== undefined ? { skills: safeSkills } : {})
  };
  const model = buildCvModel(sanitizedForModel, { rtl, language: options.language || options.lang, allowAsk: options.allowAsk });
  // A custom template can reach any field, so whatever still carries a marker is blanked and pending facts are withheld.
  const { pendingFacts: _pendingFacts, content, ...exposed } = sanitizedForModel;
  return {
    ...blankMarkedText(exposed),
    ...(content !== undefined ? { content } : {}),
    ...(Array.isArray(raw.skillGroups) ? { skillGroups: model.skillGroups } : {}),
    cv: { html: blocksToHtml(cvBlocks(model, { rtl }), { rtl }), name: escapeHtml(model.name), lang: model.language, dir: rtl ? 'rtl' : 'ltr' }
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
    '<!DOCTYPE html>', `<html lang="${langOf(options)}" dir="${rtl ? 'rtl' : 'ltr'}">`,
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
  const model = buildCvModel(cvData, { rtl, language: options.language || options.lang, allowAsk: options.allowAsk });
  const blocks = cvBlocks(model, { rtl });
  const lines = [];
  for (const { kind, text } of blocks) {
    if (kind === 'heading') {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      lines.push(rtl ? text : text.toUpperCase());
    } else if (kind === 'bullet') {
      lines.push(`- ${text}`);
    } else if (kind === 'job') {
      if (lines.length > 0 && lines[lines.length - 1] !== '' && lines[lines.length - 1] !== (rtl ? AR_HEADINGS.experience : cvLabels(model.language).experience.toUpperCase())) {
        lines.push('');
      }
      lines.push(text.replace(/\t/g, ' | '));
    } else {
      lines.push(text.replace(/\t/g, ' | '));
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

/** Which letters table belongs to which font name: "F4" -> object 4 -> its /ToUnicode object. Two fonts number their letters differently. */
function pdfFontTables(latin, tablesByObject) {
  const tables = new Map();
  const tableOf = id => {
    const at = latin.search(new RegExp(`(?:^|[\\r\\n ])${id} 0 obj`));
    const m = at < 0 ? null : /\/ToUnicode (\d{1,9}) 0 R/.exec(latin.slice(at, at + 2000).split('endobj')[0]);
    return m ? tablesByObject.get(m[1]) : undefined;
  };
  for (const dict of latin.matchAll(/\/Font\s{0,4}<<([^>]{1,4000})>>/g)) {
    for (const [, name, id] of dict[1].matchAll(/\/([^\s/]{1,60}) (\d{1,9}) 0 R/g)) {
      if (!tables.has(name)) { const table = tableOf(id); if (table) tables.set(name, table); }
    }
  }
  return tables;
}

function extractTextFromPdfBuffer(buf) {
  const latin = buf.toString('latin1');
  if (!latin.startsWith('%PDF-')) return '';

  // Collect all streams linearly (decompress /FlateDecode where applicable)
  const streams = [];
  const mergedCMap = new Map();
  const tablesByObject = new Map();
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
      // The packed data may itself end in a line-break byte, which was cut above as if it were one.
      try { decoded = zlib.inflateSync(slice, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('latin1'); } catch (_) { decoded = ''; }
    } else {
      decoded = slice.toString('latin1');
    }

    if (decoded.includes('beginbfchar') || decoded.includes('beginbfrange')) {
      const table = parseToUnicodeCMap(decoded);
      for (const [k, v] of table.entries()) mergedCMap.set(k, v);
      const owner = /(\d{1,9}) 0 obj\s*$/.exec(latin.slice(Math.max(0, dictStart - 30), dictStart));
      if (owner) tablesByObject.set(owner[1], table);
    } else if (decoded.includes('BT') && (decoded.includes('Tj') || decoded.includes('TJ'))) {
      streams.push(decoded);
    }
    pos = eIdx + 9;
  }

  // Word cuts "Operations" into "Op" "er" "ations" to adjust the spacing. Only a wide gap, or a move to another spot, is a space.
  const fonts = pdfFontTables(latin, tablesByObject);
  // Chrome and Edge print every space as a letter of its own, and a word may change its font in the middle
  // ("sprzedaż"): there, only a real hole between two places on one line is a space.
  const isBrowser = latin.includes('Skia/PDF');
  const widthOf = piece => [...piece].reduce((sum, ch) => sum + (/[mwMW@%—]/.test(ch) ? 1.3 : 0.85), 0);
  let text = '';
  for (const st of streams) {
    let i = 0;
    let font = '';
    let fontSeen = 0;
    let last = -1;
    let before = '';
    let size = 12;
    let height = null;
    let x = 0;
    const add = (piece, start, end) => {
      const between = last < 0 ? 'T' : st.slice(last, start);
      const from = x;
      for (const m of st.slice(Math.max(0, last), start).matchAll(/(-?[\d.]{1,12})\s{1,4}-?[\d.]{1,12}\s{1,4}(Tm|T[dD])(?![A-Za-z])/g)) x = m[2] === 'Tm' ? Number(m[1]) : x + Number(m[1]);
      // Browsers step sideways after each letter ("6.1 0 Td") and write real spaces, so that step is none.
      size = Number((st.slice(Math.max(0, last), start).match(/([\d.]+)\s+Tf/g) || []).pop()?.split(/\s/)[0]) || size;
      const step = between.match(/^[>\])\s]*T[jJ]\s+([\d.]+)\s+0\s+Td[\s[]*$/);
      const sideways = Boolean(step) && Number(step[1]) <= size * (before.length > 1 ? [...before].reduce((sum, ch) => sum + (/[mwMW@%]/.test(ch) ? 1.05 : 0.7), 0) : 1.05);
      const wide = !sideways && /[A-Za-z*'"]/.test(between) || (between.match(/-?\d+(?:\.\d+)?/g) || []).some(n => Number(n) < -180);
      // A move up or down is the next line.
      const placed = [...between.matchAll(/(-?[\d.]{1,12})\s{1,4}Tm(?![A-Za-z])/g)].pop();
      const isLower = [...between.matchAll(/(-?[\d.]{1,12})\s{1,4}T[dD](?![A-Za-z])/g)].some(m => Math.abs(Number(m[1])) >= 3) || Boolean(placed && height !== null && Math.abs(Number(placed[1]) - height) >= 3);
      if (placed) height = Number(placed[1]);
      const isOneWord = isBrowser && last >= 0 && !isLower && x - from <= size * (widthOf(before) + 0.3);
      text += (text && wide && !isOneWord ? (isLower || last < 0 ? '\n' : ' ') : '') + piece;
      last = end;
      before = piece;
    };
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
        add(decodePdfLiteralString(st.slice(i + 1, j - 1)), i, j);
        i = j;
      } else if (ch === '<' && st[i + 1] !== '<') {
        const end = st.indexOf('>', i + 1);
        if (end === -1) break;
        const inner = st.slice(i + 1, end);
        if (/^[0-9A-Fa-f\s]+$/.test(inner) && inner.trim().length > 0) {
          const chosen = [...st.slice(fontSeen, i).matchAll(/\/([^\s/]{1,60})\s{1,4}[\d.]{1,12}\s{1,4}Tf/g)].pop();
          if (chosen) font = chosen[1];
          fontSeen = end;
          add(decodePdfHexWithCMap(inner, fonts.get(font) || mergedCMap), i, end + 1);
        }
        i = end + 1;
      } else {
        i++;
      }
    }
  }
  return text;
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
  const allowVisualFallback = options.allowVisualFallback === true;
  for (const term of terms) {
    const normTerm = normalizePdfTextLinear(term).toLowerCase();
    const compactTerm = normTerm.replace(/\s+/g, '');
    let matched = hayLower.includes(normTerm) || hayCompact.includes(compactTerm);
    if (!matched && allowVisualFallback && HAS_ARABIC_RE.test(normTerm)) {
      const reversedTerm = [...normTerm].reverse().join('');
      const reversedLigTerm = reverseArabicKeepingLigatures(normTerm);
      const compactReversed = [...compactTerm].reverse().join('');
      const compactReversedLig = reverseArabicKeepingLigatures(compactTerm);
      matched = (
        hayLower.includes(reversedTerm) ||
        hayCompact.includes(compactReversed) ||
        hayLower.includes(reversedLigTerm) ||
        hayCompact.includes(compactReversedLig)
      );
    }
    if (matched) {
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
    const model = buildCvModel(cvData, { rtl, language: options.language || options.lang, allowAsk: options.allowAsk });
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

  static fitCv(cvData, options = {}) {
    return fitCv(cvData, options);
  }

  /** Letter with the same header as the CV and one paragraph per block of text; `options.letter` says for which job and country. */
  static generateLetterDocx(text, candidate = {}, options = {}) {
    const blocks = letterBlocks(text, candidate, { language: isRtl(options) ? 'ar' : options.language, ...(options.letter || {}) });
    return DocxGenerator.zipBlocks(blocks, { ...resolveDocxOptions({ ...options, fit: undefined }, {}), docTitle: options.title });
  }

  /** The same letter as PDF. Null when no browser can print it and the text is beyond the built-in writer. */
  static generateLetterPdf(text, candidate = {}, options = {}) {
    const rtl = isRtl(options);
    const blocks = letterBlocks(text, candidate, { language: rtl ? 'ar' : options.language, ...(options.letter || {}) });
    const spec = options.spec && (options.spec.direction === 'rtl') === rtl ? options.spec : CV_TEMPLATES[rtl ? 'arabic-rtl' : 'executive-modern'];
    const title = options.title || candidate.name || 'Letter';
    const css = `${buildTemplateCss({ ...spec, longCareer: false }, options.pageSize || spec.defaultPageSize, rtl)}.tpl-${spec.id} .para{margin:0 0 10px;line-height:1.5}.tpl-${spec.id} .subject{margin:4px 0 12px;font-weight:700}.tpl-${spec.id} .contact{margin-bottom:22px}`;
    const html = ['<!DOCTYPE html>', `<html lang="${langOf(options)}" dir="${rtl ? 'rtl' : 'ltr'}">`, `<head><meta charset="utf-8"><title>${escapeHtml(title)}</title>`, `<style>${css}</style></head><body class="tpl-${spec.id}">`, blocksToHtml(blocks, { rtl }), '</body></html>'].join('\n');
    const printed = printHtmlToPdf(html, { ...options, quiet: true });
    if (printed) return printed;
    try { return PdfGenerator.generatePdf(title, blocks.flatMap(b => [{ text: b.text, bold: b.kind === 'subject' }, ''])); } catch (_) { return null; }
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

  // Detect quarantined [CONFIRM] content in raw dossier OR TailoredCvDocument AST
  const d = (cvData && typeof cvData === 'object') ? cvData : {};
  const isAstDoc = d.schemaVersion === '1.0' && Array.isArray(d.experience);
  const rawClaims = isAstDoc
    ? [
        ...(d.summary && d.summary.text ? [d.summary] : []),
        ...d.experience.flatMap(e => (e && Array.isArray(e.bullets) ? e.bullets : []).map(b => (typeof b === 'object' ? b : { text: b })))
      ]
    : (Array.isArray(d.claims) ? d.claims : []);
  const unconfirmedClaims = rawClaims.filter(c => c && (c.pendingConfirmation === true || (c.status !== undefined && String(c.status === null ? '' : c.status).trim().toUpperCase() !== 'VERIFIED') || claimHasConfirmMarker(c)));
  if (unconfirmedClaims.length > 0) {
    warnings.push(`${unconfirmedClaims.length} unconfirmed [CONFIRM] claim(s) excluded from ATS keyword credit.`);
  }
  const sq = resolveSkillQuarantine(d);
  const rawSkills = isAstDoc && Array.isArray(d.skillGroups)
    ? d.skillGroups.flatMap(g => (g && Array.isArray(g.items) ? g.items : []))
    : (Array.isArray(d.skills) ? d.skills : Object.values(d.skills || {}).flat());
  const unconfirmedSkills = rawSkills.filter(s => s && !sq.isSkillItemAllowed(s));
  if (unconfirmedSkills.length > 0 || sq.allBlocked) {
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
    // Separate unreadable text layer (-35) from readable-but-missing-terms (up to -10)
    if (!artifactAudit.readable) {
      deduct('UNREADABLE_TEXT_LAYER', 35, `Artifact text layer is unreadable (${artifactAudit.reason || 'EMPTY'}).`);
    } else if (artifactAudit.missingTerms.length > 0) {
      deduct('TEXT_LAYER_MISSING_TERMS', Math.min(10, artifactAudit.missingTerms.length * 2), `Artifact text layer missing terms: ${artifactAudit.missingTerms.join(', ')}.`);
    }
  }

  // 3. Weighted verified-only JD requirement coverage across the ENTIRE JD (max -25)
  const jdText = String(options.jdText || '').trim();
  const explicitKeywords = Array.isArray(options.keywords) && options.keywords.length > 0
    ? [...new Set(options.keywords.map(k => String(k || '').trim()).filter(Boolean))]
    : null;
  let keywordCoverage = { checked: false, matched: [], missing: [], gaps: [], unverifiedIgnored: [], stuffedTerms: [], ratio: 1, weightedRatio: 1 };
  const verifiedTextPool = [
    model.title,
    model.summary,
    ...model.experience.flatMap(e => [e.heading, ...e.bullets]),
    ...model.education,
    ...model.certifications,
    ...model.skills,
    ...model.body
  ].join(' ');

  const rawUnverifiedPool = [
    ...unconfirmedClaims.map(c => String(c.text || '')),
    ...unconfirmedSkills.map(s => String(typeof s === 'object' ? (s.name || '') : s))
  ].join(' ');

  if (jdText || explicitKeywords) {
    const { scoreRequirementCoverage } = require('./ats-audit');
    // With a file at hand, its own words count, not those of the profile.
    keywordCoverage = scoreRequirementCoverage(artifactAudit && artifactAudit.readable ? artifactAudit.text : verifiedTextPool, jdText, {
      explicitKeywords,
      unverifiedText: rawUnverifiedPool
    });
    if (keywordCoverage.unverifiedIgnored && keywordCoverage.unverifiedIgnored.length > 0) {
      warnings.push(`JD keyword(s) present only in unverified [CONFIRM] entries received 0 credit: ${keywordCoverage.unverifiedIgnored.join(', ')}.`);
    }
    if (keywordCoverage.stuffedTerms && keywordCoverage.stuffedTerms.length > 0) {
      warnings.push(`Potential keyword repetition detected (0 bonus credit): ${keywordCoverage.stuffedTerms.map(t => `${t.term} (${t.count}x)`).join(', ')}.`);
    }
    const effectiveRatio = typeof keywordCoverage.weightedRatio === 'number' ? keywordCoverage.weightedRatio : keywordCoverage.ratio;
    if (effectiveRatio < 0.7) {
      const pen = Math.min(25, Math.round((0.7 - effectiveRatio) * 35));
      if (pen > 0) deduct('LOW_VERIFIED_KEYWORD_COVERAGE', pen, `Verified JD requirement coverage is ${Math.round(effectiveRatio * 100)}% (${keywordCoverage.matched.length}/${keywordCoverage.matched.length + keywordCoverage.missing.length}).`);
    }
  }

  // 4. Bullet quantification & adaptive rendered-page length policy (ZERO word-count penalty!)
  const bullets = model.experience.flatMap(e => e.bullets);
  const quantifiedCount = bullets.filter(b => /\d/.test(b)).length;
  const quantificationRatio = bullets.length === 0 ? 0 : Number((quantifiedCount / bullets.length).toFixed(4));
  if (bullets.length > 0 && quantificationRatio < 0.4) {
    deduct('LOW_QUANTIFICATION', 8, `Only ${quantifiedCount}/${bullets.length} experience bullets contain numeric metrics.`);
  }
  const wordCount = verifiedTextPool.trim() ? verifiedTextPool.trim().split(/\s+/).length : 0;
  const { evaluatePageLength } = require('./page-length-policy');
  const lengthPolicyResult = evaluatePageLength({
    renderedPages: options.renderedPages || null,
    lastPageFill: options.lastPageFill !== undefined ? options.lastPageFill : null,
    weakBulletShare: options.weakBulletShare || 0,
    duplicateShingleRatio: options.duplicateShingleRatio || 0
  }, options.lengthPolicy || {
    market: options.market || (isAstDoc ? d.market : undefined),
    yearsExperience: options.yearsExperience,
    seniorityTier: options.seniorityTier,
    roleFamily: options.roleFamily || (isAstDoc ? d.roleFamily : undefined),
    destination: options.destination || (isAstDoc ? d.destination : undefined),
    statedPageLimit: options.statedPageLimit !== undefined ? options.statedPageLimit : (isAstDoc ? d.statedPageLimit : undefined),
    userPageLimit: options.userPageLimit
  });
  for (const dItem of lengthPolicyResult.deductions) {
    deduct(dItem.code, dItem.points, dItem.message);
  }
  for (const wItem of lengthPolicyResult.warnings) {
    warnings.push(wItem.message);
  }
  for (const bItem of lengthPolicyResult.blockers) {
    deduct(bItem.code, 10, bItem.message);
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
    passed: score >= 70 && lengthPolicyResult.passed && (!artifactAudit || artifactAudit.readable),
    language: rtl ? 'ar' : 'en',
    template: tplResolved.id,
    wordCount,
    lengthPolicy: lengthPolicyResult,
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
    // Left to itself, the export takes order and paper from the career too.
    const auto = resolvedTpl.recommendation;
    const source = auto && !dossier.order ? { ...dossier, order: auto.order, headings: auto.headings } : dossier;
    const docOpts = {
      template: docTemplateArg,
      ...(language ? { language } : {}),
      ...(pageSize || auto ? { pageSize: pageSize || auto.pageSize } : {}),
      quiet
    };

    const artifacts = {};
    for (const fmt of reqFormats) {
      let buf;
      if (fmt === 'docx') {
        buf = DocGenerator.generateCvDocx(source, docOpts);
      } else if (fmt === 'pdf') {
        buf = DocGenerator.generateCvPdf(source, docOpts);
      } else if (fmt === 'html') {
        buf = Buffer.from(DocGenerator.generateCvHtml(source, docOpts), 'utf8');
      } else if (fmt === 'tex') {
        buf = Buffer.from(DocGenerator.renderLatexCv(dossier, docOpts), 'utf8');
      } else {
        buf = Buffer.from(DocGenerator.generatePlainTextAts(source, docOpts), 'utf8');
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
  cvTemplateData,
  cvBlocks,
  isRtl,
  AR_HEADINGS,
  EN_HEADINGS,
  generateCvDocx: DocGenerator.generateCvDocx,
  generateCvPdf: DocGenerator.generateCvPdf,
  generateCoverLetterDocx: DocGenerator.generateCoverLetterDocx,
  generateCoverLetterPdf: DocGenerator.generateCoverLetterPdf
};
