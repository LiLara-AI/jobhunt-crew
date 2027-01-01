'use strict';

/**
 * JobHunt Crew — Honest ATS Round-Trip Parser, Requirement Matcher & Vendor Profiles
 *
 * Replaces fragile regex PDF inspection & first-20-token JD truncation with:
 * - Full-JD must-have vs preferred requirement phrase extraction (EN + AR)
 * - Verified-claim-only keyword credit (zero stuffing reward)
 * - Real PDF.js (Turbo) & OOXML DOCX round-trip extraction diffed vs AST
 * - 7 data-driven vendor profiles labeled honestly (never unverified pass-rate %)
 *
 * @module lib/honest-cv/ats-audit
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pathToFileURL } = require('url');
const { loadTurboModule } = require('../turbo/loader');
const { matchesBilingualTerm } = require('./bilingual-concepts');
const { cvLabels } = require('./cv-labels');

let ATS_PROFILES_CACHE = null;

function loadAtsProfiles() {
  if (!ATS_PROFILES_CACHE) {
    const file = path.join(__dirname, 'data', 'ats-profiles.json');
    ATS_PROFILES_CACHE = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return ATS_PROFILES_CACHE;
}

function getAtsProfile(vendorId) {
  const table = loadAtsProfiles();
  const id = String(vendorId || '').trim().toLowerCase().replace(/\s+/g, '-');
  return (table.profiles || []).find(p => p.id === id) || null;
}

const KEEP_SHORT_TECH = new Set([
  'aws', 'gcp', 'sql', 'llm', 'rag', 'sre', 'go', 'c#', 'c++', '.net', 'ai', 'ml',
  'qa', 'ui', 'ux', 'k8s', 'ci', 'cd', 'api', 'iam', 'sso', 'tls', 'dns', 'sap', 'erp',
  'pmo', 'kpi', 'okr', 'p&l', 'roi', 'ifrs', 'gaap', 'sox', 'ehr', 'emr', 'jci'
]);

const JD_BOILERPLATE_STOP = new Set([
  'with', 'that', 'this', 'from', 'have', 'will', 'your', 'about', 'into', 'over',
  'more', 'than', 'team', 'role', 'work', 'must', 'been', 'were', 'they', 'them',
  'also', 'such', 'both', 'good', 'high', 'plus', 'years', 'experience', 'strong',
  'skills', 'required', 'preferred', 'ability', 'happy', 'customers', 'company',
  'founded', 'leading', 'global', 'world', 'mission', 'vision', 'benefits', 'equal',
  'opportunity', 'employer', 'join', 'looking', 'seeking', 'ideal', 'candidate',
  'who', 'are', 'our', 'you', 'the', 'and', 'for', 'not', 'but', 'all', 'can', 'has',
  'سنوات', 'خبرة', 'العمل', 'وظيفة', 'مطلوب', 'القدرة', 'فريق', 'شركة', 'ضمن', 'على', 'من', 'في', 'إلى', 'مع'
]);

const MUST_HEADER_RE = /(?:^|[\s.,;:!?()\-*•])(?:requirements|required|must[- ]?have|minimum\s+qualifications|essential|what\s+you(?:'ll|\s+will)\s+bring|متطلبات|المتطلبات|يشترط|إلزامي)(?=$|[\s.,;:!?()\-*•])/i;
const PREF_HEADER_RE = /(?:^|[\s.,;:!?()\-*•])(?:preferred|nice[- ]?to[- ]?have|bonus|plus|desired|يفضل|ميزة\s+إضافية)(?=$|[\s.,;:!?()\-*•])/i;
const ABOUT_HEADER_RE = /(?:^|[\s.,;:!?()\-*•])(?:about\s+us|who\s+we\s+are|our\s+company|benefits|equal\s+opportunity|نبذة\s+عن|المزايا)(?=$|[\s.,;:!?()\-*•])/i;

/**
 * Extracts weighted requirement terms and multi-word phrases across the ENTIRE JD
 * (never truncating to the first 20 tokens!). Prioritizes requirement sections over
 * company blurbs and distinguishes mustHave (weight 2) vs preferred (weight 1).
 */
function extractJdRequirements(jdText = '') {
  const raw = String(jdText || '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  let section = 'general';
  const reqMap = new Map();

  const addTerm = (term, priority) => {
    const clean = String(term || '').trim().replace(/^[.,;:!?()[\]{}]+|[.,;:!?()[\]{}]+$/g, '');
    if (!clean) return;
    const low = clean.toLowerCase();
    if (JD_BOILERPLATE_STOP.has(low)) return;
    if (!KEEP_SHORT_TECH.has(low) && !/[\u0600-\u06FF]/.test(low) && low.length < 3) return;
    if (/[\u0600-\u06FF]/.test(low) && low.length < 3) return;
    const existing = reqMap.get(low);
    const weight = priority === 'must' ? 2 : (priority === 'preferred' ? 1 : 1.2);
    if (!existing || weight > existing.weight) {
      reqMap.set(low, { term: clean, key: low, priority, weight });
    }
  };

  for (const line of lines) {
    const words = line.split(/\s+/).filter(Boolean).length;
    const strippedLine = line.replace(/[:.\-–—•*]+/g, ' ').trim();
    const onlyHeaderWord = strippedLine.split(/\s+/).filter(Boolean).every(w => /^(?:requirements|required|must|have|minimum|qualifications|essential|preferred|nice|to|bonus|plus|desired|about|us|who|we|are|our|company|benefits|equal|opportunity|متطلبات|المتطلبات|يشترط|إلزامي|يفضل|ميزة|إضافية|نبذة|عن|المزايا)$/i.test(w));
    const isBareHeader = line.length < 64 && words <= 4 && onlyHeaderWord && !/[.,;]\s*\S/.test(line) && !/:\s*\S/.test(line);
    if (isBareHeader) {
      if (ABOUT_HEADER_RE.test(line)) { section = 'about'; continue; }
      if (PREF_HEADER_RE.test(line)) { section = 'preferred'; continue; }
      if (MUST_HEADER_RE.test(line)) { section = 'must'; continue; }
    }
    if (section === 'about') continue;
    const priority = section === 'preferred' || PREF_HEADER_RE.test(line)
      ? 'preferred'
      : (section === 'must' || MUST_HEADER_RE.test(line) ? 'must' : 'general');

    // Keep well-known multi-word technical/executive phrases intact
    for (const phraseMatch of line.matchAll(/\b(?:distributed\s+systems|machine\s+learning|supply\s+chain|product\s+management|project\s+management|financial\s+modeling|vision\s+2030|cloud\s+architecture|ci\/cd|power\s+bi|six\s+sigma|p&l\s+ownership|stakeholder\s+management|change\s+management|software\s+architecture)\b/gi)) {
      addTerm(phraseMatch[0], priority);
    }
    // Extract individual terms including Arabic, acronyms, and tech tokens
    for (const tok of line.split(/[^a-zA-Z0-9\u0600-\u06FF+#./&-]+/)) {
      const clean = tok.replace(/^[.,;:!?()[\]{}]+|[.,;:!?()[\]{}]+$/g, '');
      const low = clean.toLowerCase();
      if (KEEP_SHORT_TECH.has(low) || /[A-Z]{2,}/.test(clean) || (low.length >= 4 && !JD_BOILERPLATE_STOP.has(low))) {
        addTerm(clean, priority);
      }
    }
  }

  // Sort must-have first, then general, then preferred (keep up to 60 meaningful requirements)
  return [...reqMap.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 60);
}

/**
 * Computes weighted verified-only keyword coverage with anti-stuffing detection.
 * Each requirement earns credit at most ONCE regardless of repetition count.
 */
function scoreRequirementCoverage(verifiedText, jdText, options = {}) {
  const pool = String(verifiedText || '');
  const unverifiedPool = String(options.unverifiedText || '');
  const reqs = Array.isArray(options.explicitKeywords) && options.explicitKeywords.length > 0
    ? [...new Set(options.explicitKeywords.map(k => String(k || '').trim()).filter(Boolean))]
        .map(k => ({ term: k, key: k.toLowerCase(), priority: 'must', weight: 2 }))
    : extractJdRequirements(jdText);

  if (reqs.length === 0) {
    return { checked: false, matched: [], missing: [], gaps: [], unverifiedIgnored: [], stuffedTerms: [], ratio: 1, weightedRatio: 1 };
  }

  const matched = [];
  const missing = [];
  const gaps = [];
  const unverifiedIgnored = [];
  const stuffedTerms = [];
  let earnedWeight = 0;
  let totalWeight = 0;
  const maxMentions = Number(options.stuffingThreshold || 6);

  const countOccurrences = (text, term) => {
    const esc = String(term || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!esc) return 0;
    const re = new RegExp(`(?:^|[^a-z0-9\\u0600-\\u06FF+#.])${esc}(?=$|[^a-z0-9\\u0600-\\u06FF+#.]|\\.(?=$|[^a-z0-9]))`, 'gi');
    return (text.match(re) || []).length;
  };

  for (const r of reqs) {
    totalWeight += r.weight;
    const occ = countOccurrences(pool, r.term);
    const hit = occ > 0 || matchesBilingualTerm(pool, r.term);
    if (hit) {
      matched.push(r.term);
      earnedWeight += r.weight; // Credit ONCE per requirement (zero bonus for repetition)
      if (occ > maxMentions) {
        stuffedTerms.push({ term: r.term, count: occ });
      }
    } else {
      missing.push(r.term);
      gaps.push({ term: r.term, priority: r.priority });
      if (unverifiedPool && (countOccurrences(unverifiedPool, r.term) > 0 || matchesBilingualTerm(unverifiedPool, r.term))) {
        unverifiedIgnored.push(r.term);
      }
    }
  }

  return {
    checked: true,
    matched,
    missing,
    gaps,
    unverifiedIgnored,
    stuffedTerms,
    ratio: Number((matched.length / reqs.length).toFixed(4)),
    weightedRatio: totalWeight > 0 ? Number((earnedWeight / totalWeight).toFixed(4)) : 1
  };
}

/**
 * Extracts text & line geometry using Turbo `pdfjs-dist` (logical order, sorted by page/Y/X).
 * Returns null if Turbo `pdfjs-dist` is unavailable so caller can explicitly label fallback.
 */
async function extractPdfWithPdfjs(bufOrPath, options = {}) {
  const turboDirOpt = options.dir || options.turboDir;
  const loadOpts = turboDirOpt ? { ...options, dir: turboDirOpt, turboDir: turboDirOpt } : options;
  const loaded = loadTurboModule('pdfjs-dist/legacy/build/pdf.mjs', loadOpts);
  let pdfjs = loaded.available ? loaded.mod : null;
  if (!pdfjs) {
    const baseLoaded = loadTurboModule('pdfjs-dist', loadOpts);
    if (baseLoaded.available) pdfjs = baseLoaded.mod;
  }
  if (!pdfjs) {
    // Support dynamic ESM import for pdfjs-dist v4+
    const dir = turboDirOpt || require('../turbo/loader').getTurboDir();
    const mjsPath = path.join(dir, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs');
    if (fs.existsSync(mjsPath)) {
      try {
        pdfjs = await import(pathToFileURL(mjsPath).href);
      } catch (_) {
        return null;
      }
    } else {
      return null;
    }
  }
  if (!pdfjs || typeof pdfjs.getDocument !== 'function') return null;

  const data = Buffer.isBuffer(bufOrPath)
    ? new Uint8Array(bufOrPath)
    : new Uint8Array(fs.readFileSync(String(bufOrPath)));

  const doc = await pdfjs.getDocument({ data, verbosity: 0, isEvalSupported: false, useSystemFonts: false }).promise;
  const pages = [];
  const allLines = [];

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent({ disableCombineTextItems: false });
    const items = (tc.items || []).filter(it => it && typeof it.str === 'string' && it.str.length > 0).map(it => ({
      str: it.str,
      x: it.transform[4],
      y: it.transform[5],
      w: it.width || 0,
      h: Math.abs(it.height || it.transform[3] || 10)
    }));

    // Group items into visual lines by Y coordinate (top to bottom)
    const ARABIC_GLYPH_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
    items.sort((a, b) => (Math.abs(b.y - a.y) > 3 ? b.y - a.y : a.x - b.x));
    const lines = [];
    for (const it of items) {
      let line = lines.find(l => Math.abs(l.y - it.y) <= 3.5);
      if (!line) {
        line = { y: it.y, items: [] };
        lines.push(line);
      }
      line.items.push(it);
    }

    let minY = Infinity;
    let maxY = -Infinity;
    let minX = Infinity;
    let maxX = -Infinity;
    const pageLines = [];
    for (const line of lines) {
      const joinedRaw = line.items.map(i => i.str).join('');
      const arCount = (joinedRaw.match(/[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/g) || []).length;
      const latCount = (joinedRaw.match(/[A-Za-z]/g) || []).length;
      const isRtlLine = arCount > 0 && arCount >= latCount;
      // Order RTL lines right-to-left visually; keep embedded LTR runs left-to-right
      let orderedItems;
      let text;
      if (isRtlLine) {
        const rtlSorted = line.items.slice().sort((a, b) => b.x - a.x);
        const avgH = rtlSorted.reduce((s, it) => s + (it.h || 10), 0) / Math.max(1, rtlSorted.length);
        // Group consecutive non-Arabic ASCII runs and reverse them to logical LTR order
        const grouped = [];
        for (const it of rtlSorted) {
          const isLtrTok = !ARABIC_GLYPH_RE.test(it.str) && /[A-Za-z0-9@+]/.test(it.str);
          const prev = grouped[grouped.length - 1];
          if (isLtrTok && prev && prev.isLtr) {
            prev.items.push(it);
          } else {
            grouped.push({ isLtr: isLtrTok, items: [it] });
          }
        }
        orderedItems = [];
        const parts = [];
        for (const g of grouped) {
          if (g.isLtr) {
            const ltrItems = g.items.slice().sort((a, b) => a.x - b.x);
            orderedItems.push(...ltrItems);
            parts.push(ltrItems.map(i => i.str).join(''));
          } else {
            let runStr = '';
            for (let k = 0; k < g.items.length; k++) {
              const cur = g.items[k];
              const next = g.items[k + 1];
              orderedItems.push(cur);
              runStr += cur.str;
              if (next) {
                const gap = cur.x - (next.x + (next.w || 0));
                if (gap > avgH * 0.25) runStr += ' ';
              }
            }
            parts.push(runStr);
          }
        }
        text = parts.join(' ').replace(/\s+/g, ' ').trim();
      } else {
        orderedItems = line.items.slice().sort((a, b) => a.x - b.x);
        text = orderedItems.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim();
      }
      if (!text) continue;
      const lineTop = Math.max(...line.items.map(i => i.y + i.h));
      const lineBottom = Math.min(...line.items.map(i => i.y));
      const lineLeft = Math.min(...line.items.map(i => i.x));
      const lineRight = Math.max(...line.items.map(i => i.x + i.w));
      minY = Math.min(minY, lineBottom);
      maxY = Math.max(maxY, lineTop);
      minX = Math.min(minX, lineLeft);
      maxX = Math.max(maxX, lineRight);
      pageLines.push({ text, top: lineTop, bottom: lineBottom, left: lineLeft, right: lineRight, y: line.y });
      allLines.push(text);
    }

    // Printable area heuristic: exclude default 36pt outer page margins
    const printableHeight = Math.max(100, vp.height - 72);
    const bodySpan = pageLines.length > 0 ? Math.max(0, maxY - minY) : 0;
    const fillRatio = Number(Math.min(1, bodySpan / printableHeight).toFixed(4));

    pages.push({
      pageNumber: p,
      width: vp.width,
      height: vp.height,
      fillRatio,
      bounds: pageLines.length > 0 ? { minX, maxX, minY, maxY } : null,
      lines: pageLines
    });
  }

  return {
    extraction: 'pdfjs',
    pageCount: doc.numPages,
    lastPageFill: pages.length > 0 ? pages[pages.length - 1].fillRatio : 0,
    pages,
    text: allLines.join('\n')
  };
}

const XML_ENTITY_MAP = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'"
});

function extractDocxOoxmlText(buf) {
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const start = off + 30 + nameLen + extraLen;
    const end = start + compSize;
    if (name === 'word/document.xml') {
      const payload = buf.subarray(start, end);
      const xml = (method === 8 ? zlib.inflateRawSync(payload) : payload).toString('utf8');
      const paras = xml.split(/<\/w:p>/);
      const out = [];
      for (const p of paras) {
        const parts = [];
        for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)) {
          parts.push(m[1].replace(/&(?:amp|lt|gt|quot|apos);/g, ent => XML_ENTITY_MAP[ent] || ent));
        }
        const joined = parts.join('').trim();
        if (joined) out.push(joined);
      }
      return out.join('\n');
    }
    off = end;
  }
  return '';
}

function normalizeForRecall(str) {
  return String(str || '')
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u0640\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\u06CC/g, '\u064A')
    .replace(/\u06A9/g, '\u0643')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function checkFieldRecall(haystackRaw, expectedList) {
  const expected = (expectedList || []).map(v => String(v || '').trim()).filter(Boolean);
  if (expected.length === 0) return { recall: 1, matched: [], missing: [] };
  const hay = normalizeForRecall(haystackRaw);
  const hayCompact = hay.replace(/\s+/g, '');
  const matched = [];
  const missing = [];
  for (const val of expected) {
    const norm = normalizeForRecall(val);
    const compact = norm.replace(/\s+/g, '');
    if (hay.includes(norm) || (compact.length >= 2 && hayCompact.includes(compact))) {
      matched.push(val);
    } else {
      missing.push(val);
    }
  }
  return {
    recall: Number((matched.length / expected.length).toFixed(4)),
    matched,
    missing
  };
}

const HTML_ENTITY_TABLE = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', semi: ';', tab: '\t', newline: '\n'
});

function decodeHtmlEntities(str) {
  return String(str || '').replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex, dec, name) => {
    if (hex) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : '';
    }
    if (dec) {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : '';
    }
    const key = String(name || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(HTML_ENTITY_TABLE, key) ? HTML_ENTITY_TABLE[key] : m;
  });
}

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const NON_VISIBLE_HTML_TAGS = new Set(['head', 'style', 'script', 'noscript', 'template']);
const BLOCK_HTML_TAGS = new Set([
  'p', 'div', 'tr', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'article', 'header', 'footer', 'ul', 'ol', 'table', 'thead', 'tbody', 'td', 'th'
]);

function isTagHiddenByAttr(attrStr) {
  let i = 0;
  const s = String(attrStr || '');
  const len = s.length;
  while (i < len) {
    const iterStart = i;
    while (i < len && /[\s/>]/.test(s[i])) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(s[i])) i++;
    const attrName = s.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(s[i])) i++;
    let attrVal = '';
    if (i < len && s[i] === '=') {
      i++;
      while (i < len && /\s/.test(s[i])) i++;
      if (i < len && (s[i] === '"' || s[i] === "'")) {
        const quote = s[i++];
        const valStart = i;
        while (i < len && s[i] !== quote) i++;
        attrVal = s.slice(valStart, i);
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(s[i])) i++;
        attrVal = s.slice(valStart, i);
      }
    }
    if (attrName === 'hidden') return true;
    if (attrName === 'style') {
      const styleNorm = decodeHtmlEntities(attrVal).replace(/\/\*[\s\S]*?\*\//g, '');
      if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(styleNorm)) {
        return true;
      }
    }
    if (i === iterStart) i++;
  }
  return false;
}

function readHtmlTagEnd(html, startIdx) {
  const len = html.length;
  if (startIdx + 1 >= len || !/[a-zA-Z/!?]/.test(html[startIdx + 1])) return -1;
  let i = startIdx + 1;
  let quote = '';
  let expectAttrVal = false;
  while (i < len) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (expectAttrVal && (ch === '"' || ch === "'")) {
      quote = ch;
      expectAttrVal = false;
    } else if (ch === '=') {
      expectAttrVal = true;
    } else if (/\s/.test(ch)) {
      // Keep expectAttrVal across whitespace after '='
    } else if (ch === '>') {
      return i;
    } else {
      expectAttrVal = false;
    }
    i++;
  }
  // Unclosed quote fallback: never swallow the rest of the document
  return html.indexOf('>', startIdx + 1);
}

function extractHtmlVisibleText(rawHtml) {
  const src = String(rawHtml || '');
  const len = src.length;
  let out = '';
  let i = 0;
  let skipTag = '';
  let skipDepth = 0;
  let inLiDepth = 0;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      if (skipDepth === 0) out += src.slice(i);
      break;
    }
    if (skipDepth === 0) out += src.slice(i, lt);
    if (src.startsWith('<!--', lt)) {
      const endComment = src.indexOf('-->', lt + 4);
      if (endComment === -1) break;
      if (skipDepth === 0) out += ' ';
      i = endComment + 3;
      continue;
    }
    const gt = readHtmlTagEnd(src, lt);
    if (gt === -1) {
      if (skipDepth === 0) out += '<';
      i = lt + 1;
      continue;
    }
    const trimmed = src.slice(lt + 1, gt).trim();
    const isClosing = trimmed.startsWith('/');
    const m = isClosing
      ? trimmed.match(/^\/\s*([a-z][a-z0-9-]*)/i)
      : trimmed.match(/^([a-z][a-z0-9-]*)/i);
    if (!m) {
      if (!trimmed.startsWith('!') && !trimmed.startsWith('?') && skipDepth === 0) {
        out += src.slice(lt, gt + 1);
      }
      i = gt + 1;
      continue;
    }
    const tagName = m[1].toLowerCase();
    // Raw-text elements: jump directly to matching closing tag so '<' or '</div>' inside JS/CSS/textarea/title cannot break nesting.
    if (!isClosing && (tagName === 'script' || tagName === 'style' || tagName === 'textarea' || tagName === 'title')) {
      const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'gi');
      closeRe.lastIndex = gt + 1;
      const cm = closeRe.exec(src);
      if (skipDepth === 0 && (tagName === 'script' || tagName === 'style')) out += ' ';
      i = cm ? cm.index + cm[0].length : len;
      continue;
    }
    // HTML5 void-element rule ONLY: <div/> or <div hidden/> is NOT self-closing.
    const isVoid = VOID_HTML_TAGS.has(tagName);

    if (skipDepth > 0) {
      if (tagName === skipTag) {
        if (isClosing) {
          skipDepth--;
          if (skipDepth === 0) {
            skipTag = '';
            out += ' ';
          }
        } else if (!isVoid) {
          skipDepth++;
        }
      }
      i = gt + 1;
      continue;
    }

    if (!isClosing) {
      const attrPart = trimmed.slice(m[0].length);
      if (NON_VISIBLE_HTML_TAGS.has(tagName) || isTagHiddenByAttr(attrPart)) {
        if (isVoid) {
          out += ' ';
        } else {
          skipTag = tagName;
          skipDepth = 1;
        }
        i = gt + 1;
        continue;
      }
    }

    if (tagName === 'li') {
      if (!isClosing) {
        inLiDepth++;
        out += '\n• ';
      } else {
        inLiDepth = Math.max(0, inLiDepth - 1);
        out += '\n';
      }
    } else if (BLOCK_HTML_TAGS.has(tagName)) {
      out += inLiDepth > 0 ? ' ' : '\n';
    }
    i = gt + 1;
  }

  return decodeHtmlEntities(out)
    .split(/\r?\n/)
    .map(l => l.replace(/[ \t\u00A0]+/g, ' ').trim())
    .filter(l => l && l !== '•')
    .join('\n');
}

/**
 * Full ATS round-trip extractor & structured diff against a TailoredCvDocument or dossier.
 * NO reversed-Arabic masking: logical-order failures surface honestly.
 */
async function runAtsRoundTrip(filePathOrBuffer, expectedDoc, options = {}) {
  const buf = Buffer.isBuffer(filePathOrBuffer) ? filePathOrBuffer : fs.readFileSync(String(filePathOrBuffer));
  let fmt = options.format ? String(options.format).toLowerCase().replace(/^\./, '') : '';
  if (!fmt) {
    if (buf.subarray(0, 5).toString('latin1') === '%PDF-') fmt = 'pdf';
    else if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) fmt = 'docx';
    else if (/^\s*</.test(buf.subarray(0, 64).toString('utf8'))) fmt = 'html';
    else fmt = 'txt';
  }

  let extraction = 'text';
  let extractedText = '';
  let pageCount = null;
  let lastPageFill = null;
  let pages = null;

  if (fmt === 'pdf') {
    const pdfjsRes = await extractPdfWithPdfjs(buf, options);
    if (pdfjsRes) {
      extraction = 'pdfjs';
      extractedText = pdfjsRes.text;
      pageCount = pdfjsRes.pageCount;
      lastPageFill = pdfjsRes.lastPageFill;
      pages = pdfjsRes.pages;
    } else {
      // Explicit basic fallback label when Turbo pdfjs-dist is not installed
      extraction = 'basic';
      const { inspectAtsTextLayer } = require('./doc-generator');
      const basic = inspectAtsTextLayer(buf, [], { format: 'pdf' });
      extractedText = basic.normalizedText || basic.text || '';
    }
  } else if (fmt === 'docx') {
    extraction = 'ooxml';
    extractedText = extractDocxOoxmlText(buf);
  } else {
    extraction = fmt;
    const rawText = buf.toString('utf8');
    extractedText = fmt === 'html' ? extractHtmlVisibleText(rawText) : rawText;
  }

  const cand = (expectedDoc && expectedDoc.candidate) || {};
  const contactObj = (cand.contact && typeof cand.contact === 'object') ? cand.contact : {};
  const expectedContacts = [
    contactObj.email || cand.email,
    contactObj.phone || cand.phone,
    contactObj.location || cand.location
  ].filter(Boolean);
  const expectedEmployers = (expectedDoc && Array.isArray(expectedDoc.experience))
    ? expectedDoc.experience.map(e => e.employer || e.name).filter(Boolean)
    : ((expectedDoc && Array.isArray(expectedDoc.employers)) ? expectedDoc.employers.map(e => e.name).filter(Boolean) : []);
  const expectedTitles = (expectedDoc && Array.isArray(expectedDoc.experience))
    ? expectedDoc.experience.map(e => e.title).filter(Boolean)
    : ((expectedDoc && Array.isArray(expectedDoc.employers)) ? expectedDoc.employers.map(e => e.title).filter(Boolean) : []);
  const expectedDates = (expectedDoc && Array.isArray(expectedDoc.experience))
    ? expectedDoc.experience.flatMap(e => [e.startDate, e.endDate]).filter(Boolean)
    : ((expectedDoc && Array.isArray(expectedDoc.employers))
        ? expectedDoc.employers.flatMap(e => [
            e.startYear !== null && e.startYear !== undefined ? String(e.startYear) : null,
            e.isCurrent ? cvLabels(expectedDoc.language).present : (e.endYear !== null && e.endYear !== undefined ? String(e.endYear) : null)
          ]).filter(Boolean)
        : []);

  const nameRecall = checkFieldRecall(extractedText, cand.name ? [cand.name] : []);
  const contactRecall = checkFieldRecall(extractedText, expectedContacts);
  const employerRecall = checkFieldRecall(extractedText, expectedEmployers);
  const titleRecall = checkFieldRecall(extractedText, expectedTitles);
  const dateRecall = checkFieldRecall(extractedText, expectedDates);

  const totalExpectedFields = (cand.name ? 1 : 0) + expectedContacts.length + expectedEmployers.length + expectedTitles.length + expectedDates.length;

  // Reading order & association check: verify each employer's title and dates stay bound to its own segment
  let readingOrderOk = true;
  if (expectedEmployers.length >= 1) {
    const expList = (expectedDoc && Array.isArray(expectedDoc.experience))
      ? expectedDoc.experience
      : ((expectedDoc && Array.isArray(expectedDoc.employers)) ? expectedDoc.employers.map(e => ({ employer: e.name, title: e.title, startDate: e.startYear ? String(e.startYear) : '', endDate: e.isCurrent ? cvLabels(expectedDoc.language).present : (e.endYear ? String(e.endYear) : '') })) : []);
    const normLines = extractedText
      .split(/\r?\n/)
      .map(l => normalizeForRecall(l))
      .filter(Boolean);

    if (normLines.length > 1) {
      const isBulletLike = (line) => /^(?:[-*•▪●◦‣–—]\s|\d+[.)]\s)/.test(line) || line.length > 140 || (/[.。]$/.test(line) && line.split(/\s+/).length >= 6);
      const empLines = [];
      let lineCursor = 0;
      for (const exp of expList) {
        const empNorm = exp.employer ? normalizeForRecall(exp.employer) : '';
        if (!empNorm) { empLines.push(-1); continue; }
        let found = -1;
        for (let li = lineCursor; li < normLines.length; li++) {
          if (!isBulletLike(normLines[li]) && normLines[li].includes(empNorm)) { found = li; break; }
        }
        if (found === -1) { readingOrderOk = false; break; }
        empLines.push(found);
        lineCursor = found + 1;
      }
      if (readingOrderOk) {
        const claimedHeaderLines = new Set();
        for (let i = 0; i < expList.length; i++) {
          const exp = expList[i];
          const li = empLines[i];
          if (li === -1) continue;
          const prevLi = empLines.slice(0, i).reverse().find(p => p >= 0);
          const nextLi = empLines.slice(i + 1).find(p => p > li);
          const endLineExcl = nextLi !== undefined ? nextLi : normLines.length;
          const empLine = normLines[li];
          const empNorm = exp.employer ? normalizeForRecall(exp.employer) : '';
          const empPos = empNorm ? empLine.indexOf(empNorm) : -1;
          const hasPrefixOnLine = empPos > 2 && /[|\-–—:,•]/.test(empLine.slice(0, empPos));
          const hasYearOnLine = /\b(?:19|20)\d{2}\b|present|حتى الآن/i.test(empLine);

          // Bind title & dates strictly to header line(s) — never scan bullets or claimed prior headers.
          const headerIndices = [li];
          if (!hasPrefixOnLine && li > 0 && (prevLi === undefined || li - 1 > prevLi) && !claimedHeaderLines.has(li - 1) && !isBulletLike(normLines[li - 1])) {
            headerIndices.unshift(li - 1);
          }
          if ((!hasPrefixOnLine || !hasYearOnLine) && li + 1 < endLineExcl && !claimedHeaderLines.has(li + 1) && !isBulletLike(normLines[li + 1])) {
            headerIndices.push(li + 1);
          }
          for (const hi of headerIndices) claimedHeaderLines.add(hi);
          const headerHay = headerIndices.map(hi => normLines[hi]).join(' ');

          const titleNorm = exp.title ? normalizeForRecall(exp.title) : '';
          if (titleNorm && !headerHay.includes(titleNorm)) {
            readingOrderOk = false;
            break;
          }
          const startNorm = exp.startDate ? normalizeForRecall(exp.startDate) : '';
          const endNorm = exp.endDate ? normalizeForRecall(exp.endDate) : '';
          if (startNorm && !headerHay.includes(startNorm)) { readingOrderOk = false; break; }
          if (endNorm && !headerHay.includes(endNorm)) { readingOrderOk = false; break; }
          if (startNorm && endNorm && startNorm !== endNorm) {
            const sIdx = headerHay.indexOf(startNorm);
            const eIdx = sIdx >= 0 ? headerHay.indexOf(endNorm, sIdx + startNorm.length) : -1;
            if (eIdx === -1) { readingOrderOk = false; break; }
          }
        }
      }
    } else {
      const normHay = normalizeForRecall(extractedText);
      const isSingleLineBullet = /^(?:[-*•▪●◦‣–—]\s|\d+[.)]\s)/.test(normHay);
      if (isSingleLineBullet) {
        readingOrderOk = false;
      } else {
        const positions = [];
        let cursor = 0;
        for (const exp of expList) {
          const empNorm = exp.employer ? normalizeForRecall(exp.employer) : '';
          if (!empNorm) { positions.push(-1); continue; }
          const empIdx = normHay.indexOf(empNorm, cursor);
          if (empIdx === -1) { readingOrderOk = false; break; }
          positions.push(empIdx);
          cursor = empIdx + empNorm.length;
        }
        if (readingOrderOk) {
          let prevBoundary = 0;
          const BULLET_MARKER_RE = /[•▪●◦‣]/;
          const INLINE_ASCII_BULLET_RE = /(?:^|\s)(?:(?:\*|\d+[.)])\s+\S|-\s+\S+\s+\S)/;
          for (let i = 0; i < expList.length; i++) {
            const exp = expList[i];
            const empIdx = positions[i];
            if (empIdx === -1) continue;
            const empNorm = exp.employer ? normalizeForRecall(exp.employer) : '';
            const prevSlice = normHay.slice(prevBoundary, empIdx);
            if (BULLET_MARKER_RE.test(prevSlice) || INLINE_ASCII_BULLET_RE.test(prevSlice)) {
              readingOrderOk = false;
              break;
            }
            const headerStart = prevBoundary;
            const nextIdx = positions.slice(i + 1).find(p => p > empIdx);
            const segEnd = nextIdx !== undefined ? nextIdx : normHay.length;
            const afterEmp = normHay.slice(empIdx + empNorm.length, segEnd);
            let minBulletOff = -1;
            const nonHyphenOff = afterEmp.search(/[•▪●◦‣]|(?:^|\s)(?:\*|\d+[.)])\s+\S/);
            if (nonHyphenOff >= 0) minBulletOff = nonHyphenOff;
            const titleNorm = exp.title ? normalizeForRecall(exp.title) : '';
            const startNorm = exp.startDate ? normalizeForRecall(exp.startDate) : '';
            const endNorm = exp.endDate ? normalizeForRecall(exp.endDate) : '';
            const headerContToks = [titleNorm, startNorm, endNorm].filter(Boolean);
            const DATE_TOK = '(?:(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\s+)?(?:19|20)\\d{2}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\\d|3[01]))?)?|present|current)';
            const completedDateRangeRe = new RegExp(`(?:^|[\\s,;|])${DATE_TOK}\\s*[\\-\\u2010-\\u2015\\u2212]\\s*${DATE_TOK}(?=$|[\\s,;|])`, 'i');
            const singleDateRe = new RegExp(`(?:^|[\\s,;|])${DATE_TOK}(?=$|[\\s,;|])`, 'i');
            const dateContRe = new RegExp(`^${DATE_TOK}(?=$|[\\s,;|])`, 'i');
            const dashRe = /(?:^|\s)[\-\u2010-\u2015\u2212]\s+(?![\-\u2010-\u2015\u2212](?:\s|$))\S+/gu;
            let dm;
            while ((dm = dashRe.exec(afterEmp)) !== null) {
              const beforeDash = afterEmp.slice(0, dm.index).trim();
              const hasCompletedDateRangeBefore = completedDateRangeRe.test(beforeDash);
              const hasDateBefore = singleDateRe.test(beforeDash);
              const afterDash = afterEmp.slice(dm.index).replace(/^\s*[\-\u2010-\u2015\u2212]\s+/, '');
              const isDateCont = !hasCompletedDateRangeBefore && dateContRe.test(afterDash);
              const allowedToks = hasCompletedDateRangeBefore
                ? []
                : (hasDateBefore ? [startNorm, endNorm].filter(Boolean) : headerContToks);
              const isHeaderCont = isDateCont || allowedToks.some(tok => (
                afterDash === tok ||
                (afterDash.startsWith(tok) && /[\s,;|]/.test(afterDash[tok.length] || ''))
              ));
              if (!isHeaderCont) {
                if (minBulletOff === -1 || dm.index < minBulletOff) minBulletOff = dm.index;
                break;
              }
            }
            const headerEnd = minBulletOff >= 0 ? empIdx + empNorm.length + minBulletOff : segEnd;
            const segment = normHay.slice(headerStart, headerEnd);
            const dateSegStart = Math.max(headerStart, i === 0 ? headerStart : empIdx);
            const dateSeg = normHay.slice(dateSegStart, headerEnd);
            const titleRel = titleNorm ? segment.indexOf(titleNorm) : -1;
            if (titleNorm && titleRel === -1) {
              readingOrderOk = false;
              break;
            }
            const sIdx = startNorm ? dateSeg.indexOf(startNorm) : -1;
            const eIdx = endNorm
              ? (startNorm && startNorm !== endNorm
                ? (sIdx >= 0 ? dateSeg.indexOf(endNorm, sIdx + startNorm.length) : -1)
                : dateSeg.indexOf(endNorm))
              : -1;
            if (startNorm && sIdx === -1) { readingOrderOk = false; break; }
            if (endNorm && eIdx === -1) { readingOrderOk = false; break; }
            prevBoundary = Math.max(
              prevBoundary,
              empIdx + empNorm.length,
              titleRel >= 0 ? headerStart + titleRel + titleNorm.length : 0,
              startNorm && sIdx >= 0 ? dateSegStart + sIdx + startNorm.length : 0,
              endNorm && eIdx >= 0 ? dateSegStart + eIdx + endNorm.length : 0
            );
          }
        }
      }
    }
  }

  const readable = normalizeForRecall(extractedText).length > 0;
  const allCriticalRecalled = (
    readable &&
    totalExpectedFields > 0 &&
    nameRecall.recall === 1 &&
    contactRecall.recall === 1 &&
    employerRecall.recall === 1 &&
    titleRecall.recall === 1 &&
    dateRecall.recall === 1 &&
    readingOrderOk
  );
  const advisory = (
    fmt === 'pdf' &&
    extraction === 'pdfjs' &&
    !allCriticalRecalled &&
    /[\uFB50-\uFDFF\uFE70-\uFEFF]/.test(extractedText)
  )
    ? 'Chrome/Skia PDF exports Arabic glyphs in visual LTR Presentation Forms; prefer DOCX for Arabic ATS submissions where logical reading order is 100% preserved.'
    : null;

  return {
    format: fmt,
    extraction,
    readable: normalizeForRecall(extractedText).length > 0,
    pageCount,
    lastPageFill,
    pages,
    charCount: extractedText.length,
    extractedText,
    fields: {
      name: nameRecall,
      contact: contactRecall,
      employers: employerRecall,
      titles: titleRecall,
      dates: dateRecall
    },
    readingOrderOk,
    allCriticalRecalled,
    advisory
  };
}

module.exports = {
  loadAtsProfiles,
  getAtsProfile,
  extractJdRequirements,
  scoreRequirementCoverage,
  extractPdfWithPdfjs,
  extractDocxOoxmlText,
  runAtsRoundTrip
};
