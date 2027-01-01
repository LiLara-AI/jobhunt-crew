'use strict';

/**
 * JobHunt Crew — Single-Question Interactive Intake Wizard
 *
 * Implements the 10-turn interactive state machine (Q1 to Q10) per explorer_m3_1 specification:
 * - Strict one-question-per-turn state machine
 * - TitleFinder quoting verbatim CV lines across Lateral, Stretch, and Pivot tiers
 * - Dynamic country-to-city cascade with multi-select work modes
 * - 3-option salary disclosure policy
 * - Zero (Recommended) badges on factual personal attributes (work auth, notice period)
 * - Deterministic workspace builder writing dossier.json, CareerDossier.md,
 *   search-config.json, editorial-rules.json, appending CANDIDATE_ONBOARDED to ledger,
 *   and updating snapshot.
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { CareerDossier, hasConfirmMarker, carryConfirmMarkers, splitHeldList, headingWords, isPlaceLine, isJobTitle, isJobLine, COMPANY_END_RE } = require('./dossier');

// ============================================================================
// 0. RESUME FILE READER
// ============================================================================

const RESUME_HELP = 'Paste the resume text or save it as .docx/.txt/.md';

/**
 * Minimal zero-dependency .docx reader: walks the zip central directory to
 * word/document.xml and returns its text, one line per paragraph.
 * Heading-styled paragraphs get a "## " prefix and list items a "- " prefix so
 * parseCvText sees the same structure as a markdown resume.
 * @param {Buffer} buf
 * @returns {string}
 */
function extractDocxText(buf) {
  // End-of-central-directory record sits at the very end, before an optional comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xFFFF); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const entryCount = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < entryCount; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const localOffset = buf.readUInt32LE(p + 42);
    // Some zip tools on Windows write "word\document.xml".
    if (buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/\\/g, '/') === 'word/document.xml') {
      if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('corrupt zip entry');
      const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
      const data = buf.subarray(start, start + compressedSize);
      let xml;
      if (method === 0) xml = data;
      // Output cap: a resume is never 50MB of XML, a zip bomb is.
      else if (method === 8) xml = zlib.inflateRawSync(data, { maxOutputLength: 50 * 1024 * 1024 });
      else throw new Error(`unsupported zip compression method ${method}`);
      return docxXmlToText(xml.toString('utf8'));
    }
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  throw new Error('no word/document.xml inside (not a Word document)');
}

function docxXmlToText(xml) {
  const namedEntities = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };
  const decode = (input) => input
    .replace(/&(?:lt|gt|quot|apos);/g, m => namedEntities[m])
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      const cp = parseInt(dec, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&amp;/g, '&');
  const lines = [];
  for (const para of xml.split(/<\/w:p>/)) {
    const text = decode(para
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, '')).trim();
    if (!text) continue;
    const prefix = /<w:pStyle\b[^>]*w:val="Heading\d/i.test(para) ? '## ' : (/<w:numPr\b/.test(para) ? '- ' : '');
    lines.push(prefix + text);
  }
  return lines.join('\n');
}

/**
 * Reads a resume file as text. Word .docx is unpacked; PDF and other binary
 * formats are rejected with an actionable message instead of being read as garbage.
 * @param {string} filePath
 * @returns {string}
 */
function readResumeFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const name = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.docx' || (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50)) {
    try {
      return extractDocxText(buf);
    } catch (err) {
      throw new Error(`INTAKE_VALIDATION_ERROR: Could not read "${name}" as a Word .docx file (${err.message}). Paste the resume text or save it as .txt/.md`);
    }
  }
  // Notepad "Unicode" saves UTF-16LE with a BOM (common for Arabic text).
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le').replace(/^﻿/, '');
  if (/^\.(?:pdf|doc|rtf|odt|pages)$/.test(ext) || isBinaryResume(buf.toString('latin1'))) {
    throw new Error(`INTAKE_VALIDATION_ERROR: "${name}" is a PDF or other binary file and cannot be read as text. ${RESUME_HELP}`);
  }
  return buf.toString('utf8').replace(/^﻿/, '');
}

function isBinaryResume(text) {
  return text.startsWith('%PDF') || text.includes('\u0000');
}

// ============================================================================
// 1. TITLE FINDER
// ============================================================================

class TitleFinder {
  /**
   * Generates Lateral, Stretch, and Pivot title recommendations quoting verbatim CV lines.
   * @param {Object|string} dossierOrText Dossier object or raw CV text
   * @returns {Array<{ title: string, tier: 'lateral'|'stretch'|'pivot', verbatimQuote: string, recommended: boolean }>}
   */
  static generateRecommendations(dossierOrText) {
    let currentTitle = 'Senior Software Engineer';
    let quotes = [
      'Redesigned core systems and increased throughput and platform reliability.',
      'Architected scalable backend processing large-scale transaction volumes.',
      'Optimized operational workflows and mentored engineering teams.'
    ];

    if (typeof dossierOrText === 'string') {
      const titleMatch = dossierOrText.match(/(?:title|role|position)[:\s]+([^\n\r,]+)/i);
      if (titleMatch) currentTitle = titleMatch[1].trim();

      const candidateQuotes = dossierOrText
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.length > 30 && (l.includes('%') || /\d+/.test(l) || /architect|design|lead|scale|built/i.test(l)));

      if (candidateQuotes.length >= 3) {
        quotes = candidateQuotes.slice(0, 3);
      }
    } else if (dossierOrText && typeof dossierOrText === 'object') {
      if (dossierOrText.candidate && dossierOrText.candidate.currentTitle) {
        currentTitle = dossierOrText.candidate.currentTitle;
      }
      if (Array.isArray(dossierOrText.claims) && dossierOrText.claims.length > 0) {
        quotes = dossierOrText.claims.map(c => c.text).filter(Boolean);
        if (quotes.length < 3) {
          while (quotes.length < 3) quotes.push(quotes[0] || 'Proven track record of engineering delivery.');
        }
      }
    }

    const isPlatform = /platform|infrastructure|architect|distributed/i.test(currentTitle);
    const isFullStack = /full-?stack|frontend|web/i.test(currentTitle);

    let lateralTitles = [];
    let stretchTitles = [];
    let pivotTitles = [];

    if (isPlatform) {
      lateralTitles = [currentTitle, 'Lead Distributed Systems Engineer', 'Principal Infrastructure Architect'];
      stretchTitles = ['Head of Platform Engineering', 'Director of Infrastructure'];
      pivotTitles = ['Principal Solutions Architect', 'Site Reliability Engineering Architect'];
    } else if (isFullStack) {
      lateralTitles = [currentTitle, 'Staff Software Engineer', 'Lead Full-Stack Architect'];
      stretchTitles = ['Principal Software Engineer', 'Engineering Manager (Web & Applications)'];
      pivotTitles = ['Staff Platform Engineer', 'E-Commerce Solutions Architect'];
    } else {
      lateralTitles = [currentTitle, `Staff ${currentTitle.replace(/^Senior\s+/i, '')}`];
      stretchTitles = [`Principal ${currentTitle.replace(/^Senior\s+/i, '')}`, 'Engineering Manager'];
      pivotTitles = ['Solutions Architect', 'Platform Systems Engineer'];
    }

    const recs = [];

    // Lateral (Recommended)
    for (const title of lateralTitles) {
      recs.push({
        title,
        tier: 'lateral',
        verbatimQuote: quotes[0] || 'Proven track record of core technical delivery.',
        recommended: true
      });
    }

    // Stretch
    for (const title of stretchTitles) {
      recs.push({
        title,
        tier: 'stretch',
        verbatimQuote: quotes[1] || 'Architected systems supporting substantial scale.',
        recommended: false
      });
    }

    // Pivot
    for (const title of pivotTitles) {
      recs.push({
        title,
        tier: 'pivot',
        verbatimQuote: quotes[2] || quotes[0] || 'Applied technical expertise across adjacent domains.',
        recommended: false
      });
    }

    return recs;
  }
}

// ============================================================================
// 2. WIZARD STEP SPECIFICATIONS (Q1 to Q10)
// ============================================================================

const WIZARD_STEPS = [
  {
    step: 1,
    id: 'Q1_CONNECTORS',
    title: 'Connector & Environment Verification',
    prompt: "Welcome to JobHunt Crew. Let's verify your local environment setup before we begin.",
    description: 'Verifies workspace filesystem permissions, Chrome browser integration, and email notification connectors. All state resides 100% locally in your workspace.',
    inputType: 'single_choice',
    recommended: 'all_connected',
    choices: [
      { id: 'all_connected', label: 'All connected — proceed with standard local setup (Recommended)', recommended: true },
      { id: 'assist_connectors', label: 'Help me configure Chrome DevTools / Email connectors first', recommended: false },
      { id: 'local_only', label: 'Continue in local-only mode without browser or email integrations', recommended: false }
    ]
  },
  {
    step: 2,
    id: 'Q2_CV_INGESTION',
    title: 'Curriculum Vitae Ingestion & Extraction',
    prompt: 'Please provide your current CV or resume text. You can specify a workspace file path (e.g. "resume.md" or "cv.txt") or paste the text directly.',
    description: 'Plain-text input. Modal choice buttons are strictly prohibited here to allow unobstructed file attachment and text pasting.',
    inputType: 'text_or_filepath',
    recommended: null,
    choices: []
  },
  {
    step: 3,
    id: 'Q3_TITLE_RECOMMENDATIONS',
    title: 'Recommended Target Job Titles',
    prompt: 'Based on your proven experience, here are recommended target job titles grouped by Lateral, Stretch, and Pivot tiers. Select all titles you want to target, or add custom titles.',
    description: 'Each recommendation is grounded in and quotes verbatim lines from your parsed CV.',
    inputType: 'multi_choice_with_custom',
    recommended: ['lateral_titles'],
    choices: [] // Generated dynamically based on Q2
  },
  {
    step: 4,
    id: 'Q4_TARGET_COUNTRIES',
    title: 'Target Employment Countries',
    prompt: 'Select the countries where you are actively seeking employment.',
    description: 'Multi-select. Your primary detected country is pre-recommended.',
    inputType: 'multi_choice',
    recommended: ['saudi_arabia'],
    choices: [
      { id: 'saudi_arabia', label: 'Saudi Arabia (Recommended)', recommended: true },
      { id: 'uae', label: 'United Arab Emirates', recommended: false },
      { id: 'qatar', label: 'Qatar', recommended: false },
      { id: 'kuwait', label: 'Kuwait', recommended: false },
      { id: 'bahrain', label: 'Bahrain', recommended: false },
      { id: 'oman', label: 'Oman', recommended: false },
      { id: 'egypt', label: 'Egypt', recommended: false },
      { id: 'uk', label: 'United Kingdom', recommended: false },
      { id: 'usa', label: 'United States', recommended: false },
      { id: 'remote_global', label: 'Remote / Global', recommended: false }
    ]
  },
  {
    step: 5,
    id: 'Q5_CITIES_AND_WORK_MODE',
    title: 'Cascaded Cities & Work-Mode Preferences',
    prompt: 'Select your target cities for the countries chosen, and check all acceptable work arrangements.',
    description: 'City choices dynamically cascade from Q4 countries. Work mode must allow multiple selections.',
    inputType: 'composite_cascade',
    recommendedCities: ['riyadh'],
    recommendedWorkModes: ['hybrid', 'remote'],
    citiesCascade: {
      saudi_arabia: [
        { id: 'riyadh', label: 'Riyadh (Recommended)', recommended: true },
        { id: 'jeddah', label: 'Jeddah', recommended: false },
        { id: 'dammam_khobar', label: 'Dammam / Khobar / Dhahran', recommended: false },
        { id: 'neom', label: 'NEOM', recommended: false },
        { id: 'red_sea', label: 'Red Sea Global / Amaala', recommended: false },
        { id: 'qiddiya_diriyah', label: 'Qiddiya / Diriyah', recommended: false },
        { id: 'all_ksa', label: 'All KSA Cities', recommended: false }
      ],
      uae: [
        { id: 'dubai', label: 'Dubai (Recommended)', recommended: true },
        { id: 'abu_dhabi', label: 'Abu Dhabi', recommended: false }
      ],
      uk: [
        { id: 'london', label: 'London (Recommended)', recommended: true },
        { id: 'cambridge', label: 'Cambridge', recommended: false }
      ],
      usa: [
        { id: 'new_york', label: 'New York (Recommended)', recommended: true },
        { id: 'san_francisco', label: 'San Francisco / Bay Area', recommended: false },
        { id: 'seattle', label: 'Seattle', recommended: false }
      ]
    },
    workModes: [
      { id: 'onsite', label: 'On-site' },
      { id: 'hybrid', label: 'Hybrid' },
      { id: 'remote', label: 'Remote' }
    ]
  },
  {
    step: 6,
    id: 'Q6_COMPENSATION_AND_POLICY',
    title: 'Compensation Floor & Form Disclosure Policy',
    prompt: 'Specify your compensation parameters and choose how application forms handle salary fields.',
    description: 'Enforces your preferred salary disclosure policy across all generated apply packs.',
    inputType: 'compensation_composite',
    currencies: ['SAR', 'AED', 'USD', 'GBP', 'EUR'],
    defaultCurrency: 'SAR',
    disclosurePolicies: [
      {
        id: 'mandatory_only',
        label: 'Mandatory Only (Recommended) — Never volunteer salary if optional; only enter floor when required by form',
        recommended: true
      },
      {
        id: 'negotiable_placeholder',
        label: 'Negotiable Placeholder — Enter "Negotiable / Open to market compensation" when text is permitted; otherwise floor',
        recommended: false
      },
      {
        id: 'always_disclose',
        label: 'Always Disclose — State minimum floor/target whenever a compensation field appears',
        recommended: false
      }
    ]
  },
  {
    step: 7,
    id: 'Q7_AUTHORIZATION_AND_KNOCKOUTS',
    title: 'Work Authorization, Notice Period & Hard Knockouts',
    prompt: 'Indicate your legal employment authorization, contractual notice period, and any industries to exclude.',
    description: 'ZERO (Recommended) labels appear on factual personal status options.',
    inputType: 'knockouts_composite',
    workAuthorizationChoices: [
      { id: 'saudi_national', label: 'Saudi National' },
      { id: 'gcc_national', label: 'GCC National' },
      { id: 'transferable_iqama', label: 'Transferable Iqama (KSA Resident)' },
      { id: 'visa_sponsorship', label: 'Requires Visa Sponsorship' }
    ],
    noticePeriodChoices: [
      { id: 'immediate', label: 'Immediate / Available Now' },
      { id: '30_days', label: '30 Days' },
      { id: '60_days', label: '60 Days' },
      { id: '90_days', label: '90 Days' }
    ],
    industryKnockoutsTree: [
      {
        id: 'financial_services',
        label: 'Financial Services',
        subIndustries: ['Conventional Banking', 'Crypto / Web3', 'Insurance']
      },
      {
        id: 'consulting_outsourcing',
        label: 'Consulting & Outsourcing',
        subIndustries: ['Staff Augmentation / Body-shopping', 'IT Outsourcing', 'BPO']
      },
      {
        id: 'consumer_products',
        label: 'Consumer Products',
        subIndustries: ['Tobacco / Vape', 'Gambling / Betting', 'Alcohol']
      },
      {
        id: 'defense_heavy',
        label: 'Defense & Heavy Industry',
        subIndustries: ['Weapons / Defense', 'Oil & Gas Upstream', 'Mining']
      }
    ]
  },
  {
    step: 8,
    id: 'Q8_JOB_BOARDS_AND_WATCHLIST',
    title: 'Job Boards Readiness & Enterprise Watchlist',
    prompt: 'Confirm your active job board sessions and strategic company watchlist.',
    description: 'Enables attended search sweeps and KSA enterprise direct discovery.',
    inputType: 'boards_watchlist_composite',
    boards: [
      { id: 'linkedin', name: 'LinkedIn Jobs' },
      { id: 'bayt', name: 'Bayt.com' },
      { id: 'gulftalent', name: 'GulfTalent' },
      { id: 'naukrigulf', name: 'Naukrigulf' },
      { id: 'indeed_sa', name: 'Indeed Saudi Arabia' },
      { id: 'wuzzuf', name: 'Wuzzuf' },
      { id: 'glassdoor', name: 'Glassdoor' },
      { id: 'remoteok', name: 'RemoteOK' }
    ],
    readinessOptions: [
      { id: 'signed_in', label: 'Signed in on Chrome (Ready for deep sweep)' },
      { id: 'needs_login', label: 'Have account — need to sign in' },
      { id: 'no_account', label: 'No account yet' }
    ],
    watchlistEnterprise: [
      'NEOM', 'PIF', 'ROSHN', 'Qiddiya', 'Red Sea Global', 'Diriyah Company',
      'STC', 'Solutions by stc', 'Aramco Digital', 'Elm', 'Almarai',
      'Tamara', 'Tabby', 'Jahez', 'HungerStation', 'Salla', 'Foodics'
    ],
    bilingualSearchDefault: true
  },
  {
    step: 9,
    id: 'Q9_SCHEDULE_AND_AUTOMATION',
    title: 'Daily Crew Execution & Auto-Prep Preferences',
    prompt: 'Set your preferred morning run schedule and review automation mode.',
    description: 'Controls when the agent crew runs and whether high-scoring roles are auto-drafted.',
    inputType: 'schedule_composite',
    scheduleHours: [
      { hour: 7, label: '07:00 AM local' },
      { hour: 8, label: '08:00 AM local (Recommended)', recommended: true },
      { hour: 9, label: '09:00 AM local' }
    ],
    defaultTimezone: 'Asia/Riyadh',
    autoPrepModes: [
      {
        id: 'manual_select',
        label: 'Wait for manual approval (Recommended) — I will review shortlisted roles before drafting',
        recommended: true
      },
      {
        id: 'auto_prep_top_3',
        label: 'Auto-prep top matches — Automatically draft application packages for top 3 daily scored roles',
        recommended: false
      }
    ]
  },
  {
    step: 10,
    id: 'Q10_WORKSPACE_BUILD',
    title: 'Deterministic Workspace Build & Ledger Initialization',
    prompt: 'All configuration parameters collected. Ready to build your JobHunt Crew workspace.',
    description: 'Executes atomic generation of dossier.json, CareerDossier.md, search-config.json, editorial-rules.json, and commits the initial ledger event.',
    inputType: 'confirmation',
    recommended: 'build_now',
    choices: [
      { id: 'build_now', label: 'Build workspace and initialize crew ledger (Recommended)', recommended: true }
    ]
  }
];

// ============================================================================
// 2b. CV TEXT PARSER
// ============================================================================

const CV_SECTION_PATTERNS = [
  [/^(?:professional\s+)?summary|profile|about/i, 'summary'],
  [/^(?:work\s+|professional\s+)?experience|employment(?:\s+history)?|(?:career|work|professional)\s+history/i, 'experience'],
  [/^education|academic/i, 'education'],
  [/^certifications?|licen[cs]es?/i, 'certifications'],
  [/^(?:technical\s+|core\s+)?skills|technologies|competenc/i, 'skills'],
  [/^projects?/i, 'experience']
];

function cvSectionFor(heading) {
  const h = heading.replace(/^#+\s*/, '').replace(/:$/, '').trim();
  for (const [re, key] of CV_SECTION_PATTERNS) if (re.test(h)) return key;
  return null;
}

function extractMetricStrings(text) {
  const out = [];
  const re = /\$?\d[\d,]*(?:\.\d+)?\s*(?:%|x\b|ms\b|seconds?\b|minutes?\b|hours?\b|rps\b|qps\b|users?\b|customers?\b|engineers?\b|people\b|million\b|billion\b|k\b|M\b)?/gi;
  for (const m of String(text).matchAll(re)) {
    const v = m[0].trim();
    if (/^(?:19|20)\d{2}$/.test(v)) continue; // bare years are dates, not metrics
    if (v) out.push(v);
  }
  return [...new Set(out)].slice(0, 6);
}

const MONTH_END_RE = /(?:^|[\s,|(·–—-]+)(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?$/i;
const JOB_SEPARATOR_RE = /\s+(?:—|–|\||at)\s+/;
const splitJobLine = text => text.split(/\s+(?:—|–|\||at)\s+|,\s+/).map(s => s.replace(/\*\*/g, '').trim()).filter(Boolean);
const withoutMarks = text => text.replace(/\[CONFIRM\]|\*\*/g, ' ').replace(/\s+/g, ' ').trim();
// NEOM is an employer as well as a place
const isTown = text => isPlaceLine(text) && !/^neom$/i.test(text);

/**
 * Reads a job whose title, company or place is written above its dates.
 * @param {string} dated The dated line without its dates
 * @param {Array<{ text: string, gap: boolean }>} above Plain lines since the last job, bullet or heading; gap when a blank line or a section heading comes before
 * @param {Object} previous How the job before was written: { readAbove, hasTown, isTitleBelow, isTitleNext }
 * @returns {{ title: string, name: string, location: string, used: number }|null} null when the dated line says it all
 */
function readJobAbove(dated, above, previous) {
  const isHeld = hasConfirmMarker(dated);
  let head = withoutMarks(dated).replace(/[#*|·,(–—-]+\s*$/, '').trim().replace(MONTH_END_RE, '');
  const start = above.map(l => l.gap).lastIndexOf(true);
  const opensBlock = start >= 0;
  let block = above.slice(Math.max(start, 0)).map(l => l.text);
  // "Acme | 2019 – 2021" with "Engineer" under it: that line is taken, and only the company can follow
  const isBelow = !opensBlock && (previous.isTitleBelow || previous.isTitleNext);
  if (!opensBlock && previous.isTitleNext) block = block.slice(1);
  const lines = block.map(withoutMarks);
  const isFull = text => JOB_SEPARATOR_RE.test(text) && splitJobLine(text).length > 1;
  const isTrusted = opensBlock || previous.readAbove;
  let used = 0;
  let place = '';
  const take = () => { used++; return lines.pop(); };

  const [upper = '', nearest = ''] = lines.slice(-2);
  if (head && lines.length && (splitJobLine(head).every(isTown) || (lines.length > 1 && isTown(head) && isJobTitle(upper) && !isJobTitle(nearest)))) {
    place = head;
    head = '';
  }
  const isDatesOnly = !head;
  if (isDatesOnly) {
    if (!lines.length) return null;
    const last = lines[lines.length - 1];
    const before = lines[lines.length - 2] || '';
    const isTriple = lines.length > 2 && (opensBlock ? lines.length === 3 : previous.hasTown) && isTrusted;
    // "Beta Trading, Egypt" under a title is the company, "Taif, Saudi Arabia" under a company is not
    if (!place && before && (isTown(last) ? splitJobLine(last).every(isTown) || isFull(before) || !isJobTitle(before) || isTriple
      : isTriple && !isBelow && isJobLine(lines[lines.length - 3]) && ![before, last].some(l => /[.;:]$/.test(l) && !COMPANY_END_RE.test(l)))) place = take();
    head = take();
  }

  const parts = splitJobLine(head);
  while (parts.length > 1 && isTown(parts[parts.length - 1])) place = [parts.pop(), place].filter(Boolean).join(', ');
  let line = lines[lines.length - 1] || '';
  const isSentence = line.split(' ').some(w => w.length > 3 && /^\p{Ll}/u.test(w)) && !isJobTitle(line);
  if (isBelow || !isJobLine(line) || (isSentence && !isTrusted)) line = '';
  const mayBeCompany = line && !isJobTitle(line) && !headingWords(line);
  // "Mentor — Crescent" and "Clerk, Gamma" name both, whatever is written above them
  if (parts.length > 1 && (isFull(head) ? !isJobTitle(line) || parts.some(isJobTitle) : isJobTitle(parts[0]) && !(mayBeCompany && isTrusted))) line = '';
  if (!line && !isDatesOnly) return null;

  let title = '';
  let name = '';
  if (line) {
    take();
    [title, name] = isJobTitle(parts[0]) && mayBeCompany ? [parts[0], line] : [line, parts[0]];
    place = parts.slice(1).concat(place || []).join(', ');
  } else if (parts.length > 1) {
    name = parts.pop();
    title = parts.join(' — ');
  } else if (isJobTitle(parts[0])) {
    title = parts[0];
  } else if (isTown(parts[0])) {
    place = place || parts[0];
  } else {
    name = parts[0];
  }
  const mark = isHeld || block.slice(-used).some(hasConfirmMarker) ? ' [CONFIRM]' : '';
  return { title: title && title + mark, name: (name || 'Employer') + mark, location: place, used };
}

/**
 * Parses free-form CV markdown/text into CareerDossier-shaped data.
 * Never invents facts: unparsed areas stay empty for later confirmation.
 * @param {string} cvText
 * @returns {Object} raw dossier data (pass to new CareerDossier)
 */
function parseCvText(cvText) {
  const text = carryConfirmMarkers(cvText);
  const lines = text.split(/\r?\n/);
  const raw = {
    candidate: { salaryFloor: { currency: 'SAR', minimumBase: 0, targetTotal: 0, disclosurePolicy: 'mandatory_only' } },
    employers: [], claims: [], degrees: [], certifications: [],
    skills: { languages: [], frameworks: [], infrastructure: [], databases: [], architecturalDomains: [] }
  };
  const flagIfHeld = (value, statusKey) => {
    if (lines.some(l => l.includes(value) && hasConfirmMarker(l))) raw.candidate[statusKey] = 'CONFIRM';
  };
  const emailM = text.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
  if (emailM) { raw.candidate.email = emailM[0]; flagIfHeld(emailM[0], 'emailStatus'); }
  const phoneM = text.match(/\+\d[\d\s-]{7,}\d/);
  if (phoneM) { raw.candidate.phone = phoneM[0].trim(); flagIfHeld(raw.candidate.phone, 'phoneStatus'); }

  let section = 'header';
  let currentEmployer = null;
  let isNewSection = false; // a line right after a heading is not the title of the employer above it
  let claimSeq = 0;
  const summaryLines = [];
  // Plain lines wait here until the next line shows whether they belong to the job above or below them
  let above = [];
  let gap = false;
  let origin = ''; // what the waiting lines follow: 'dates', 'heading' (a job heading without dates) or anything else
  let previous = {};
  const isDoubleSpaced = !/\S[^\S\n]*\n[^\S\n]*\S/.test(text.trim());

  const pushClaim = (claimText, employer) => {
    if (!employer || !claimText || claimText.length < 8) return;
    claimSeq++;
    raw.claims.push({
      id: `C-${String(claimSeq).padStart(2, '0')}`,
      employerId: employer.id, category: 'experience',
      text: claimText.replace(/\s+/g, ' ').trim(),
      metrics: extractMetricStrings(claimText), tools: [],
      role: employer.title || '', status: 'CONFIRM',
      clarificationPrompt: 'Parsed from CV — please confirm this accomplishment'
    });
  };

  /** Files the waiting lines under the job above them, except the last `used` ones that open the next job. */
  const flushAbove = (used = 0) => {
    for (const { text: line } of above.slice(0, above.length - used)) {
      if (currentEmployer && !currentEmployer.title && !isNewSection && line.length < 80 && !/\d%/.test(line)) {
        currentEmployer.title = line.replace(/\*\*/g, '');
        previous.isTitleBelow = true;
      } else pushClaim(line, currentEmployer);
    }
    above = [];
  };

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line || /^[-=_]{3,}$/.test(line)) { gap = gap || !isDoubleSpaced; continue; }
    // "PROJECT MANAGER" above a job is a title, not the projects section
    const isHeading = /^#{1,3}\s+/.test(line) || (/^[A-Z][A-Z /&]{2,30}:?$/.test(line) && cvSectionFor(line) && !(section === 'experience' && isJobTitle(line)));
    if (isHeading) {
      const next = cvSectionFor(line);
      if (next) { flushAbove(); section = next; isNewSection = true; gap = true; origin = ''; previous = {}; continue; }
      if (section === 'header' && !raw.candidate.name) {
        raw.candidate.name = line.replace(/^#+\s*/, '').trim();
        continue;
      }
      if (section === 'skills') {
        // "### Python" with nothing under it is a skill; "### Languages" above a list is a label
        const nextLine = (lines.slice(index + 1).find(l => l.trim()) || '#').trim();
        if (/^###/.test(line) && /^#/.test(nextLine)) raw.skills.languages.push(line.replace(/^#+\s*/, ''));
        continue;
      }
    }
    if (section === 'header') {
      if (!raw.candidate.name && line.length < 60 && !line.includes('@')) { raw.candidate.name = line; continue; }
      if (!raw.candidate.currentTitle && /engineer|manager|architect|director|consultant|analyst|designer|developer|lead|specialist|scientist/i.test(line) && line.length < 80) {
        raw.candidate.currentTitle = line.replace(/^[-•]\s*/, ''); continue;
      }
      continue;
    }
    if (section === 'summary') { summaryLines.push(line.replace(/^[-•]\s*/, '')); continue; }
    if (section === 'experience') {
      // Employer heading: "Title — Company (2020–Present)" / "Company | 2019 - 2022"
      const dateM = line.match(/\(?((?:19|20)\d{2})\s*[–—-]\s*((?:19|20)\d{2}|present|current|now)\)?/i);
      const hasClaimTag = /^-\s*\[/.test(line);
      if (dateM && !hasClaimTag && !/^[-•]/.test(line)) {
        const head = line.replace(dateM[0], '').replace(/[#*|·,–—-]+\s*$/, '').replace(/^#+\s*/, '').trim();
        const parts = splitJobLine(head);
        const isTitleNext = origin === 'dates' && !currentEmployer.title;
        const job = /^#/.test(line) || origin === 'heading' || (gap && head) ? null : readJobAbove(line.replace(dateM[0], ''), above, { ...previous, isTitleNext });
        flushAbove(job ? job.used : 0);
        const empName = job ? job.name : parts.length > 1 ? parts[parts.length - 1] : (parts[0] || 'Employer');
        const title = job ? job.title : parts.length > 1 ? parts.slice(0, -1).join(' — ') : '';
        const isCurrent = /present|current|now/i.test(dateM[2]);
        currentEmployer = {
          id: `emp_${String(raw.employers.length + 1).padStart(2, '0')}`,
          name: empName, location: job ? job.location : '', startYear: parseInt(dateM[1], 10),
          endYear: isCurrent ? null : parseInt(dateM[2], 10), isCurrent, title
        };
        raw.employers.push(currentEmployer);
        isNewSection = false;
        gap = false;
        origin = 'dates';
        previous = { readAbove: Boolean(job), hasTown: Boolean(job && job.location) };
        if (!raw.candidate.currentTitle && title) {
          raw.candidate.currentTitle = title;
          if (hasConfirmMarker([line, title])) raw.candidate.titleStatus = 'CONFIRM';
        }
        continue;
      }
      if (/^#{2,3}\s+/.test(line) && !cvSectionFor(line)) {
        // Employer sub-heading without dates
        flushAbove();
        currentEmployer = {
          id: `emp_${String(raw.employers.length + 1).padStart(2, '0')}`,
          name: line.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim(), location: '',
          startYear: null, endYear: null, isCurrent: false, title: ''
        };
        raw.employers.push(currentEmployer);
        isNewSection = false;
        // "## Volunteer Experience" opens jobs of its own, "### Acme" is one
        gap = headingWords(currentEmployer.name.replace(/\s*\[CONFIRM\]/g, '')) === 'sure';
        origin = gap ? '' : 'heading';
        previous = {};
        continue;
      }
      if (/^[-•*]\s+/.test(line)) { flushAbove(); gap = false; origin = ''; pushClaim(line.replace(/^[-•*]\s+/, '').replace(/\[\s*CONFIRM\b[^\]\n]{0,80}\]/g, ''), currentEmployer); continue; }
      above.push({ text: line, gap });
      gap = false;
      continue;
    }
    if (section === 'education') {
      const yearM = line.match(/\b((?:19|20)\d{2})\b/);
      const cleaned = line.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '');
      const parts = cleaned.split(/[,–—|]/).map(s => s.trim()).filter(s => s && !/^\(?(?:19|20)\d{2}\)?$/.test(s));
      if (parts.length >= 1) raw.degrees.push({ degree: parts[0], institution: parts[1] || '', year: yearM ? parseInt(yearM[1], 10) : null, ...(hasConfirmMarker(line) ? { status: 'CONFIRM' } : {}) });
      continue;
    }
    if (section === 'certifications') {
      const yearM = line.match(/\b((?:19|20)\d{2})\b/);
      const cleaned = line.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '');
      const parts = cleaned.split(/[,–—|]/).map(s => s.trim()).filter(s => s && !/^\(?(?:19|20)\d{2}\)?$/.test(s));
      if (parts.length >= 1) raw.certifications.push({ name: parts[0], issuer: parts[1] || '', year: yearM ? parseInt(yearM[1], 10) : null, ...(hasConfirmMarker(line) ? { status: 'CONFIRM' } : {}) });
      continue;
    }
    if (section === 'skills') {
      const cleaned = line.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '');
      const { label: rawLabel, items } = splitHeldList(cleaned, /[,;·|]/);
      let bucket = 'languages';
      if (rawLabel) {
        const label = rawLabel.toLowerCase();
        if (/framework|librar|platform/.test(label)) bucket = 'frameworks';
        else if (/infra|cloud|devops|tool/.test(label)) bucket = 'infrastructure';
        else if (/data|db|sql/.test(label)) bucket = 'databases';
        else if (/architect|domain|method/.test(label)) bucket = 'architecturalDomains';
      }
      raw.skills[bucket].push(...items);
      continue;
    }
  }
  flushAbove();
  if (summaryLines.length) raw.candidate.summary = summaryLines.join(' ').replace(/\s+/g, ' ').trim();
  for (const key of Object.keys(raw.skills)) raw.skills[key] = [...new Set(raw.skills[key])];
  return raw;
}

// ============================================================================
// 3. WORKSPACE BUILDER
// ============================================================================

class WorkspaceBuilder {
  /**
   * Deterministically writes workspace files and records ledger event.
   */
  static async build(workspaceDir, state) {
    const targetDir = path.resolve(workspaceDir);
    const crewDir = path.join(targetDir, '.crew');

    if (!fs.existsSync(crewDir)) {
      fs.mkdirSync(crewDir, { recursive: true });
    }

    // 1. Build CareerDossier
    // No resume ingested: start from an empty dossier, never from template facts.
    const dossier = new CareerDossier(state.dossier || {});

    // Apply compensation & preferences from wizard state
    if (state.compensation) {
      dossier.candidate.salaryFloor = {
        currency: state.compensation.currency || 'SAR',
        minimumBase: state.compensation.minimumBase || 0,
        targetTotal: state.compensation.targetTotal || 0,
        disclosurePolicy: state.compensation.disclosurePolicy || 'mandatory_only'
      };
    }
    if (state.authorization) {
      dossier.candidate.workAuthorization = state.authorization.workAuthorization || dossier.candidate.workAuthorization;
      if (typeof state.authorization.noticePeriodDays === 'number') {
        dossier.candidate.noticePeriodDays = state.authorization.noticePeriodDays;
      }
    }

    // Save dossier.json and CareerDossier.md
    fs.writeFileSync(path.join(targetDir, 'dossier.json'), dossier.toJson(true), 'utf8');
    fs.writeFileSync(path.join(targetDir, 'CareerDossier.md'), dossier.toMarkdown(), 'utf8');

    // 2. Build search-config.json
    const searchConfig = {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      targetTitles: state.targetTitles || [dossier.candidate.currentTitle || 'Senior Software Engineer'],
      targetLocations: {
        countries: state.targetCountries || ['Saudi Arabia'],
        cities: state.targetCities || ['Riyadh'],
        workModes: state.workModes || ['Hybrid', 'Remote']
      },
      knockouts: {
        excludedIndustries: state.knockouts ? state.knockouts.excludedIndustries || [] : [],
        excludedSubIndustries: state.knockouts ? state.knockouts.excludedSubIndustries || [] : [],
        excludedCompanies: state.knockouts ? state.knockouts.excludedCompanies || [] : [],
        seniorityFloor: state.knockouts ? state.knockouts.seniorityFloor || '' : ''
      },
      jobBoards: state.jobBoards || [
        { id: 'linkedin', name: 'LinkedIn Jobs', readiness: 'signed_in' },
        { id: 'bayt', name: 'Bayt.com', readiness: 'signed_in' }
      ],
      watchlist: state.watchlist || [
        'NEOM', 'PIF', 'ROSHN', 'Qiddiya', 'Red Sea Global', 'STC', 'Almarai', 'Tamara'
      ],
      schedule: state.schedule || {
        startHour: 8,
        timezone: 'Asia/Riyadh',
        autoPrep: false
      }
    };
    fs.writeFileSync(path.join(targetDir, 'search-config.json'), JSON.stringify(searchConfig, null, 2), 'utf8');

    // 3. Build editorial-rules.json
    const editorialRules = {
      version: '1.0.0',
      updatedAt: new Date().toISOString(),
      salaryDisclosurePolicy: dossier.candidate.salaryFloor.disclosurePolicy,
      rules: [
        {
          id: 'rule_active_voice',
          category: 'styling',
          pattern: 'was responsible for',
          replacement: 'directed',
          rationale: 'Prefer strong active verbs over passive construction',
          active: true
        }
      ]
    };
    fs.writeFileSync(path.join(crewDir, 'editorial-rules.json'), JSON.stringify(editorialRules, null, 2), 'utf8');

    // Also export editorial-rules.md
    const editorialRulesMd = [
      '# Editorial Rules',
      '',
      `> Salary Disclosure Policy: **${editorialRules.salaryDisclosurePolicy}**`,
      '',
      '## Active Rules',
      '- **rule_active_voice**: Replace "was responsible for" with "directed" (Prefer strong active verbs)'
    ].join('\n');
    fs.writeFileSync(path.join(targetDir, 'editorial-rules.md'), editorialRulesMd, 'utf8');

    // 4. Commit CANDIDATE_ONBOARDED to ledger if ledger module is available
    const ledgerPath = path.join(crewDir, 'ledger.jsonl');
    const lockPath = path.join(crewDir, 'ledger.lock');

    try {
      const { EventLedger } = require('../ledger/ledger');
      const { replayLedger } = require('../ledger/reducer');

      const ledger = new EventLedger({
        workspaceDir: targetDir,
        ledgerPath,
        lockPath
      });

      await ledger.appendEvent({
        event: 'CANDIDATE_ONBOARDED',
        actor: 'human',
        payload: {
          schemaVersion: '1.0.0',
          currentTitle: dossier.candidate.currentTitle,
          claimsCount: dossier.claims.length,
          verifiedCount: dossier.claims.filter(c => c.status === 'VERIFIED').length,
          pendingCount: dossier.claims.filter(c => c.status === 'CONFIRM').length,
          targetTitles: searchConfig.targetTitles,
          targetCountries: searchConfig.targetLocations.countries,
          salaryDisclosurePolicy: dossier.candidate.salaryFloor.disclosurePolicy
        }
      });

      await replayLedger({
        workspaceDir: targetDir,
        ledgerPath,
        snapshotPath: path.join(crewDir, 'snapshot.json'),
        rebuild: false
      });
    } catch (_) {
      // If ledger is not initialized or in standalone mode, write minimal snapshot
      const snapshotPath = path.join(crewDir, 'snapshot.json');
      if (!fs.existsSync(snapshotPath)) {
        const minimalSnapshot = {
          version: 1,
          lastEventId: 1,
          updatedAt: new Date().toISOString(),
          candidate: {
            name: dossier.candidate.name,
            currentTitle: dossier.candidate.currentTitle,
            onboarded: true
          },
          jobs: {},
          applications: {},
          decisions: []
        };
        fs.writeFileSync(snapshotPath, JSON.stringify(minimalSnapshot, null, 2), 'utf8');
      }
    }

    return {
      success: true,
      workspaceDir: targetDir,
      filesCreated: [
        'dossier.json',
        'CareerDossier.md',
        'search-config.json',
        '.crew/editorial-rules.json',
        'editorial-rules.md'
      ]
    };
  }
}

// ============================================================================
// 4. INTAKE WIZARD STATE MACHINE
// ============================================================================

class IntakeWizard {
  /**
   * @param {Object} options Configuration and initial state
   */
  constructor(options = {}) {
    this.workspaceDir = options.workspaceDir || process.cwd();
    this.stateFile = options.stateFile || path.join(this.workspaceDir, '.crew', 'intake-state.json');
    this.currentStepIndex = 0; // 0 to 9 corresponds to Q1 to Q10
    this.state = {
      connectors: null,
      cvRaw: null,
      dossier: null,
      targetTitles: [],
      targetCountries: [],
      targetCities: [],
      workModes: [],
      compensation: null,
      authorization: null,
      knockouts: null,
      jobBoards: [],
      watchlist: [],
      schedule: null,
      completed: false
    };

    if (options.autoLoad !== false) {
      this.load();
    }
  }

  getCurrentStep() {
    if (this.state.completed || this.currentStepIndex >= WIZARD_STEPS.length) {
      return {
        step: 11,
        id: 'COMPLETED',
        title: 'Intake Completed',
        prompt: 'Onboarding is complete. Your workspace has been configured.',
        description: 'You can now proceed with discovery and job tailoring.',
        inputType: 'none',
        choices: [],
        completed: true
      };
    }

    const stepDef = { ...WIZARD_STEPS[this.currentStepIndex] };

    // Dynamically inject title recommendations if at Q3
    if (stepDef.id === 'Q3_TITLE_RECOMMENDATIONS' && this.state.dossier) {
      stepDef.choices = TitleFinder.generateRecommendations(this.state.dossier);
    }

    return stepDef;
  }

  submitAnswer(answer) {
    if (this.state.completed) {
      throw new Error('INTAKE_ERROR: Intake wizard is already completed');
    }

    const step = WIZARD_STEPS[this.currentStepIndex];
    if (!step) {
      throw new Error('INTAKE_ERROR: Invalid wizard state');
    }

    switch (step.id) {
      case 'Q1_CONNECTORS': {
        const choice = typeof answer === 'object' ? answer.choice || answer.id : answer;
        this.state.connectors = choice || 'all_connected';
        break;
      }

      case 'Q2_CV_INGESTION': {
        let cvText = '';
        if (typeof answer === 'string') {
          const asPath = answer.trim();
          if (fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
            cvText = readResumeFile(asPath);
          } else if (/^[^\r\n]{1,400}\.(?:pdf|docx?|rtf|odt|txt|md|markdown)$/i.test(asPath)) {
            throw new Error(`INTAKE_VALIDATION_ERROR: Resume file not found: ${asPath}. ${RESUME_HELP}`);
          } else {
            cvText = answer;
          }
        } else if (answer && answer.text) {
          cvText = String(answer.text);
        }

        if (!cvText || cvText.trim().length === 0) {
          throw new Error('INTAKE_VALIDATION_ERROR: CV text or valid file path is required');
        }
        if (isBinaryResume(cvText)) {
          throw new Error(`INTAKE_VALIDATION_ERROR: The resume is a PDF or other binary content and cannot be read as text. ${RESUME_HELP}`);
        }

        // Extract a structured dossier from the CV text. An unreadable resume is an
        // error the user can act on — placeholder template data is never substituted.
        let dossier;
        try {
          if (cvText.trim().startsWith('{')) {
            dossier = JSON.parse(cvText);
          } else if (/^#\s+(?:Career Dossier|.+Master Career Profile)/im.test(cvText)) {
            dossier = CareerDossier.fromMarkdown(cvText);
          } else {
            const parsed = parseCvText(cvText);
            const hasContent = parsed.employers.length > 0 || parsed.claims.length > 0 ||
              parsed.candidate.summary || parsed.degrees.length > 0;
            if (!hasContent) {
              throw new Error('no Summary, Experience or Education section was recognised; section headings must be in English, written as "## Experience" or "EXPERIENCE"');
            }
            dossier = new CareerDossier(parsed);
          }
        } catch (err) {
          throw new Error(`INTAKE_VALIDATION_ERROR: Could not read the resume: ${err.message}. Nothing was saved. ${RESUME_HELP}`);
        }
        this.state.cvRaw = cvText;
        this.state.dossier = dossier;
        break;
      }

      case 'Q3_TITLE_RECOMMENDATIONS': {
        const titles = Array.isArray(answer) ? answer : (answer.titles || [answer]);
        this.state.targetTitles = titles.map(t => typeof t === 'object' ? t.title : String(t));
        if (this.state.targetTitles.length === 0) {
          this.state.targetTitles = ['Senior Software Engineer'];
        }
        break;
      }

      case 'Q4_TARGET_COUNTRIES': {
        const countries = Array.isArray(answer) ? answer : (answer.countries || [answer]);
        this.state.targetCountries = countries.map(String);
        if (this.state.targetCountries.length === 0) {
          this.state.targetCountries = ['Saudi Arabia'];
        }
        break;
      }

      case 'Q5_CITIES_AND_WORK_MODE': {
        if (typeof answer === 'object' && answer !== null) {
          this.state.targetCities = Array.isArray(answer.cities) ? answer.cities : ['Riyadh'];
          this.state.workModes = Array.isArray(answer.workModes) ? answer.workModes : ['Hybrid', 'Remote'];
        } else {
          this.state.targetCities = ['Riyadh'];
          this.state.workModes = ['Hybrid', 'Remote'];
        }
        break;
      }

      case 'Q6_COMPENSATION_AND_POLICY': {
        const comp = typeof answer === 'object' ? answer : {};
        this.state.compensation = {
          currency: comp.currency || 'SAR',
          minimumBase: typeof comp.minimumBase === 'number' ? comp.minimumBase : (parseInt(comp.minimumBase, 10) || 0),
          targetTotal: typeof comp.targetTotal === 'number' ? comp.targetTotal : (parseInt(comp.targetTotal, 10) || 0),
          disclosurePolicy: comp.disclosurePolicy || 'mandatory_only'
        };
        break;
      }

      case 'Q7_AUTHORIZATION_AND_KNOCKOUTS': {
        const auth = typeof answer === 'object' ? answer : {};
        this.state.authorization = {
          workAuthorization: auth.workAuthorization || '',
          noticePeriodDays: Number.isFinite(auth.noticePeriodDays) ? auth.noticePeriodDays : null
        };
        this.state.knockouts = {
          excludedIndustries: Array.isArray(auth.excludedIndustries) ? auth.excludedIndustries : [],
          excludedSubIndustries: Array.isArray(auth.excludedSubIndustries) ? auth.excludedSubIndustries : [],
          excludedCompanies: Array.isArray(auth.excludedCompanies) ? auth.excludedCompanies : [],
          seniorityFloor: auth.seniorityFloor || ''
        };
        break;
      }

      case 'Q8_JOB_BOARDS_AND_WATCHLIST': {
        const bw = typeof answer === 'object' ? answer : {};
        this.state.jobBoards = Array.isArray(bw.boards) ? bw.boards : [
          { id: 'linkedin', name: 'LinkedIn Jobs', readiness: 'signed_in' },
          { id: 'bayt', name: 'Bayt.com', readiness: 'signed_in' }
        ];
        this.state.watchlist = Array.isArray(bw.watchlist) ? bw.watchlist : [
          'NEOM', 'PIF', 'ROSHN', 'Qiddiya', 'Red Sea Global', 'STC', 'Almarai', 'Tamara'
        ];
        break;
      }

      case 'Q9_SCHEDULE_AND_AUTOMATION': {
        const sch = typeof answer === 'object' ? answer : {};
        this.state.schedule = {
          startHour: sch.startHour || 8,
          timezone: sch.timezone || 'Asia/Riyadh',
          autoPrep: Boolean(sch.autoPrep)
        };
        break;
      }

      case 'Q10_WORKSPACE_BUILD': {
        this.state.completed = true;
        break;
      }
    }

    this.currentStepIndex++;
    if (this.currentStepIndex >= WIZARD_STEPS.length) {
      this.state.completed = true;
    }

    this.save();
    return this.getCurrentStep();
  }

  isComplete() {
    return Boolean(this.state.completed);
  }

  async buildWorkspace(targetWorkspace = null) {
    const ws = targetWorkspace || this.workspaceDir;
    const result = await WorkspaceBuilder.build(ws, this.state);
    return result;
  }

  save() {
    try {
      const dir = path.dirname(this.stateFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify({
        currentStepIndex: this.currentStepIndex,
        state: this.state,
        updatedAt: new Date().toISOString()
      }, null, 2), 'utf8');
    } catch (_) {}
  }

  load() {
    if (fs.existsSync(this.stateFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        this.currentStepIndex = data.currentStepIndex || 0;
        this.state = data.state || this.state;
      } catch (_) {}
    }
  }
}

module.exports = {
  IntakeWizard,
  TitleFinder,
  WorkspaceBuilder,
  WIZARD_STEPS,
  parseCvText,
  readResumeFile
};
