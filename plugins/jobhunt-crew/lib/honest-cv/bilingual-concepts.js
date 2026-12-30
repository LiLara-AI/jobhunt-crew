'use strict';

/**
 * JobHunt Crew — Bilingual Multiword AR <-> EN Semantic Concepts
 *
 * Provides clean-room, linear-time normalization and bidirectional concept
 * matching for Arabic and English career terminology. Every shared concept ID
 * holds strictly genuine translations or exact synonyms (never broad groupings
 * such as frontend+backend or ML+deep learning).
 *
 * Zero external dependencies. Uses Node.js standard runtime.
 *
 * @module lib/honest-cv/bilingual-concepts
 */

const UNICODE_LETTER_RE = /\p{L}/u;
const UNICODE_DIGIT_RE = /\p{N}/u;
const ASCII_LETTER_RE = /[A-Za-z]/;
const ARABIC_PROCLITIC_MULTI = ['وال', 'بال', 'كال', 'فال', 'لال'];
const ARABIC_PROCLITIC_SINGLE = ['و', 'ب', 'ل', 'ف', 'ك'];
const ARABIC_PUNCT_CODES = new Set([0x060C, 0x061B, 0x061F, 0x066A, 0x066B, 0x066C, 0x06D4]);

/**
 * Normalizes Arabic and English text in linear O(N) time for concept matching:
 * - removes Arabic diacritics (tashkeel), tatweel, and invisible BiDi marks
 * - unifies Alef variants (أ/إ/آ/ٱ -> ا), ta marbuta (ة -> ه), Alef maqsura (ى -> ي)
 * - keeps Unicode letters/digits (`\p{L}`, `\p{N}`) and technical tokens (`.NET`, `C++`, `C#`, `Node.js`)
 * - treats Arabic punctuation (`،`, `؛`, `؟`, `٪`, `۔`) and apostrophes (`'`, `’`) as word separators
 *
 * @param {string} input
 * @returns {string}
 */
function normalizeConceptText(input) {
  if (input === null || input === undefined) return '';
  const src = String(input);
  let out = '';
  let prevSpace = true;

  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i);
    // Strip tashkeel, superscript alef, tatweel, zero-width & BiDi format chars
    if (
      code === 0x0640 ||
      code === 0x0670 ||
      code === 0x061C ||
      code === 0x034F ||
      code === 0x180E ||
      code === 0xFEFF ||
      code === 0x00AD ||
      (code >= 0x064B && code <= 0x065F) ||
      (code >= 0x200B && code <= 0x200F) ||
      (code >= 0x202A && code <= 0x202E) ||
      (code >= 0x2060 && code <= 0x206F) ||
      (code >= 0xFE00 && code <= 0xFE0F)
    ) {
      continue;
    }

    // Explicitly treat Arabic punctuation and apostrophes as word separators
    if (ARABIC_PUNCT_CODES.has(code) || code === 0x27 || code === 0x2019 || code === 0x2018) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
      continue;
    }

    let ch;
    if (code === 0x0622 || code === 0x0623 || code === 0x0625 || code === 0x0671) {
      ch = '\u0627'; // ا
    } else if (code === 0x0629) {
      ch = '\u0647'; // ه
    } else if (code === 0x0649) {
      ch = '\u064A'; // ي
    } else if (code >= 0x41 && code <= 0x5A) {
      ch = String.fromCharCode(code + 32);
    } else {
      ch = src[i].toLowerCase();
    }

    // Preserve technical dots (".NET", "Node.js") while splitting sentence dots
    const isTechDot = ch === '.' && i + 1 < src.length && ASCII_LETTER_RE.test(src[i + 1]);
    const isWordChar = (
      (ch >= 'a' && ch <= 'z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '+' ||
      ch === '#' ||
      isTechDot ||
      (UNICODE_LETTER_RE.test(ch) || UNICODE_DIGIT_RE.test(ch))
    );

    if (isWordChar) {
      out += ch;
      prevSpace = false;
    } else if (!prevSpace) {
      out += ' ';
      prevSpace = true;
    }
  }

  return out.trim();
}

// Strict synonym/translation-only catalog (non-synonyms intentionally split).
const RAW_CONCEPTS = [
  { id: 'ai', en: ['artificial intelligence', 'ai'], ar: ['الذكاء الاصطناعي', 'ذكاء اصطناعي'] },
  { id: 'genai', en: ['generative ai', 'genai'], ar: ['الذكاء الاصطناعي التوليدي', 'ذكاء اصطناعي توليدي'] },
  { id: 'machine_learning', en: ['machine learning', 'ml'], ar: ['تعلم الآلة', 'التعلم الآلي', 'تعلم الي'] },
  { id: 'deep_learning', en: ['deep learning'], ar: ['التعلم العميق', 'تعلم عميق'] },
  { id: 'cybersecurity', en: ['cybersecurity', 'cyber security'], ar: ['الأمن السيبراني', 'امن سيبراني'] },
  { id: 'infosec', en: ['information security', 'infosec'], ar: ['أمن المعلومات', 'امن المعلومات'] },
  { id: 'project_mgmt', en: ['project management'], ar: ['إدارة المشاريع', 'اداره المشروعات'] },
  { id: 'pmo', en: ['project management office', 'pmo'], ar: ['مكتب إدارة المشاريع', 'مكتب ادارة المشاريع'] },
  { id: 'program_mgmt', en: ['program management', 'programme management'], ar: ['إدارة البرامج', 'ادارة البرامج'] },
  { id: 'portfolio_mgmt', en: ['portfolio management'], ar: ['إدارة المحافظ', 'ادارة المحافظ'] },
  { id: 'data_analytics', en: ['data analytics', 'data analysis'], ar: ['تحليل البيانات', 'تحليلات البيانات'] },
  { id: 'data_engineering', en: ['data engineering'], ar: ['هندسة البيانات'] },
  { id: 'data_science', en: ['data science'], ar: ['علم البيانات', 'علوم البيانات'] },
  { id: 'cloud_computing', en: ['cloud computing'], ar: ['الحوسبة السحابية', 'حوسبة سحابية'] },
  { id: 'cloud_infra', en: ['cloud infrastructure'], ar: ['البنية السحابية', 'البنية التحتية السحابية'] },
  { id: 'software_eng', en: ['software engineering'], ar: ['هندسة البرمجيات'] },
  { id: 'software_dev', en: ['software development'], ar: ['تطوير البرمجيات'] },
  { id: 'web_dev', en: ['web development'], ar: ['تطوير الويب', 'تطوير مواقع'] },
  { id: 'frontend_dev', en: ['frontend', 'front end', 'frontend development'], ar: ['تطوير الواجهات الامامية', 'الواجهات الامامية'] },
  { id: 'backend_dev', en: ['backend', 'back end', 'backend development'], ar: ['تطوير الواجهات الخلفية', 'الواجهات الخلفية'] },
  { id: 'mobile_dev', en: ['mobile development', 'mobile app development'], ar: ['تطوير التطبيقات', 'تطوير تطبيقات الجوال'] },
  { id: 'ux', en: ['user experience', 'ux'], ar: ['تجربة المستخدم', 'تصميم تجربة المستخدم'] },
  { id: 'supply_chain', en: ['supply chain'], ar: ['سلسلة الإمداد', 'سلاسل الإمداد'] },
  { id: 'logistics', en: ['logistics'], ar: ['اللوجستيات', 'الخدمات اللوجستية'] },
  { id: 'procurement', en: ['procurement', 'sourcing'], ar: ['المشتريات', 'التوريد'] },
  { id: 'vendor_mgmt', en: ['vendor management'], ar: ['إدارة الموردين', 'ادارة الموردين'] },
  { id: 'human_resources', en: ['human resources', 'hr'], ar: ['الموارد البشرية'] },
  { id: 'talent_acquisition', en: ['talent acquisition'], ar: ['استقطاب المواهب'] },
  { id: 'digital_transformation', en: ['digital transformation'], ar: ['التحول الرقمي', 'التحول الالكتروني'] },
  { id: 'strategy', en: ['strategy', 'strategic planning'], ar: ['الاستراتيجية', 'التخطيط الاستراتيجي'] },
  { id: 'risk_mgmt', en: ['risk management', 'enterprise risk'], ar: ['إدارة المخاطر', 'ادارة المخاطر'] },
  { id: 'internal_audit', en: ['internal audit', 'internal auditing'], ar: ['التدقيق الداخلي', 'المراجعة الداخلية'] },
  { id: 'biz_dev', en: ['business development'], ar: ['تطوير الأعمال'] },
  { id: 'partnerships', en: ['strategic partnerships', 'partnerships'], ar: ['الشراكات الاستراتيجية', 'الشراكات'] },
  { id: 'product_mgmt', en: ['product management'], ar: ['إدارة المنتجات', 'ادارة المنتج'] },
  { id: 'big_data', en: ['big data'], ar: ['البيانات الضخمة'] },
  { id: 'bi', en: ['business intelligence', 'bi'], ar: ['ذكاء الأعمال'] },
  { id: 'exec_leadership', en: ['executive leadership', 'senior leadership'], ar: ['القيادة التنفيذية', 'الإدارة العليا'] },
  { id: 'financial_mgmt', en: ['financial management', 'finance'], ar: ['الإدارة المالية', 'الشؤون المالية'] },
  { id: 'compliance', en: ['regulatory compliance', 'compliance'], ar: ['الامتثال التنظيمي', 'الامتثال', 'الالتزام'] },
  { id: 'governance', en: ['governance', 'grc'], ar: ['الحوكمة'] },
  { id: 'enterprise_arch', en: ['enterprise architecture'], ar: ['البنية المؤسسية'] },
  { id: 'solution_arch', en: ['solution architecture'], ar: ['معمارية الحلول'] },
  { id: 'change_mgmt', en: ['change management'], ar: ['إدارة التغيير', 'ادارة التغيير التنظيمي'] },
  { id: 'innovation', en: ['innovation'], ar: ['الابتكار'] },
  { id: 'rnd', en: ['r&d', 'research and development'], ar: ['البحث والتطوير'] },
  { id: 'operations_mgmt', en: ['operations management'], ar: ['إدارة العمليات'] },
  { id: 'operational_excellence', en: ['operational excellence'], ar: ['التميز التشغيلي'] },
  { id: 'digital_marketing', en: ['digital marketing'], ar: ['التسويق الرقمي', 'التسويق الالكتروني'] },
  { id: 'crm', en: ['crm', 'customer relationship management'], ar: ['إدارة علاقات العملاء', 'علاقات العملاء'] },
  { id: 'erp', en: ['erp', 'enterprise resource planning'], ar: ['تخطيط موارد المؤسسة', 'تخطيط موارد المؤسسات'] },
  { id: 'qa', en: ['quality assurance', 'qa'], ar: ['ضمان الجودة'] },
  { id: 'test_automation', en: ['test automation'], ar: ['أتمتة الاختبارات', 'اتمته الاختبار'] },
  { id: 'perf_mgmt', en: ['performance management'], ar: ['إدارة الأداء'] },
  { id: 'kpi', en: ['key performance indicators', 'kpi'], ar: ['مؤشرات الأداء', 'مؤشرات الاداء الرئيسية'] },
  { id: 'embedded', en: ['embedded systems'], ar: ['الأنظمة المدمجة'] },
  { id: 'iot', en: ['internet of things', 'iot'], ar: ['انترنت الاشياء', 'إنترنت الأشياء'] },
  { id: 'customer_exp', en: ['customer experience', 'cx'], ar: ['تجربة العميل'] },
  { id: 'sustainability', en: ['sustainability', 'esg'], ar: ['الاستدامة', 'الحوكمة البيئية والاجتماعية'] }
];

const BILINGUAL_CONCEPTS = Object.freeze(RAW_CONCEPTS.map(entry => {
  const normEn = entry.en.map(normalizeConceptText).filter(Boolean);
  const normAr = entry.ar.map(normalizeConceptText).filter(Boolean);
  return Object.freeze({
    id: entry.id,
    en: Object.freeze([...entry.en]),
    ar: Object.freeze([...entry.ar]),
    normalizedTerms: Object.freeze([...new Set([...normEn, ...normAr])])
  });
}));

const IS_ARABIC_TOKEN_RE = /[\u0600-\u06FF]/;
const SHORT_ASCII_ACRONYM_RE = /^[a-z]{1,2}$/;

/**
 * Produces normalized candidate variants for a single Arabic word by stripping
 * common proclitic prefixes (`و`, `ب`, `ل`, `ف`, `ك`, `ال`, `وال`, `بال`, `كال`, `فال`, `لال`).
 */
function arabicTokenVariants(token) {
  const variants = new Set([token]);
  if (!IS_ARABIC_TOKEN_RE.test(token)) return variants;

  for (const pref of ARABIC_PROCLITIC_MULTI) {
    if (token.startsWith(pref) && token.length - pref.length >= 2) {
      const bare = token.slice(pref.length);
      variants.add(bare);
      variants.add('ال' + bare);
      break;
    }
  }
  if (token.startsWith('ال') && token.length >= 4) {
    variants.add(token.slice(2));
  }
  for (const pref of ARABIC_PROCLITIC_SINGLE) {
    if (token.startsWith(pref) && token.length >= 3) {
      const rest = token.slice(1);
      variants.add(rest);
      if (rest.startsWith('ال') && rest.length >= 4) {
        variants.add(rest.slice(2));
      }
      break;
    }
  }
  return variants;
}

// Quick lookup from normalized phrase -> array of concept entries
const TERM_TO_CONCEPTS = new Map();
for (const concept of BILINGUAL_CONCEPTS) {
  for (const term of concept.normalizedTerms) {
    if (!TERM_TO_CONCEPTS.has(term)) TERM_TO_CONCEPTS.set(term, []);
    TERM_TO_CONCEPTS.get(term).push(concept);
  }
}

function lookupConceptsForTerm(normTerm) {
  if (!normTerm) return [];
  const direct = TERM_TO_CONCEPTS.get(normTerm);
  if (direct && direct.length > 0) return direct;

  const tokens = normTerm.split(' ').filter(Boolean);
  if (tokens.length === 0 || !IS_ARABIC_TOKEN_RE.test(tokens[0])) return [];
  const tail = tokens.length > 1 ? ' ' + tokens.slice(1).join(' ') : '';
  const found = [];
  const seenIds = new Set();
  for (const variant of arabicTokenVariants(tokens[0])) {
    const hits = TERM_TO_CONCEPTS.get(variant + tail);
    if (!hits) continue;
    for (const c of hits) {
      if (!seenIds.has(c.id)) {
        seenIds.add(c.id);
        found.push(c);
      }
    }
  }
  return found;
}

function shortAcronymMatchesRaw(rawText, acronym) {
  const escaped = acronym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Avoid matching contractions ("j'ai"), hyphenated words ("bi-weekly"), or numeric units ("5 ml").
  const re = new RegExp(`(?<![\\p{L}\\p{N}+#'’-]|\\d\\s*)${escaped}(?![\\p{L}\\p{N}+#'’-])`, 'iu');
  const m = re.exec(String(rawText || ''));
  if (!m) return false;
  // Require uppercase or title-case form in mixed text? For 2-letter acronyms (ai, ml, bi, hr, qa, ux, cx):
  // block lowercase "ml"/"ai"/"bi" after digits or in prose unless uppercase when ambiguous.
  const matched = m[0];
  if (matched === matched.toLowerCase() && /^(?:ai|ml|bi|cx|hr|qa|ux)$/.test(acronym)) {
    // Reject obvious French/unit/prose noise when all-lowercase
    const before = String(rawText || '').slice(Math.max(0, m.index - 2), m.index);
    if (/['’-]|\d\s*$/.test(before)) return false;
  }
  return true;
}

function phraseMatchesTokens(hayTokens, hayVariantSets, term, rawText) {
  if (!term) return false;
  const termTokens = term.split(' ').filter(Boolean);
  if (termTokens.length === 0) return false;

  if (termTokens.length === 1 && SHORT_ASCII_ACRONYM_RE.test(termTokens[0])) {
    return shortAcronymMatchesRaw(rawText, termTokens[0]);
  }

  const maxStart = hayTokens.length - termTokens.length;
  if (maxStart < 0) return false;
  for (let i = 0; i <= maxStart; i++) {
    let ok = true;
    for (let j = 0; j < termTokens.length; j++) {
      const want = termTokens[j];
      const idx = i + j;
      if (j === 0 && IS_ARABIC_TOKEN_RE.test(want)) {
        if (!hayVariantSets[idx].has(want)) { ok = false; break; }
      } else if (hayTokens[idx] !== want && !hayVariantSets[idx].has(want)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function tokenizeWithVariants(rawText) {
  const hay = normalizeConceptText(rawText);
  if (!hay) return { hay: '', tokens: [], variantSets: [] };
  const tokens = hay.split(' ').filter(Boolean);
  const variantSets = tokens.map(t => arabicTokenVariants(t));
  return { hay, tokens, variantSets };
}

/**
 * Returns true if `term` belongs to the canonical bilingual concept catalog.
 */
function isCatalogedConceptTerm(term) {
  const normTerm = normalizeConceptText(term);
  return lookupConceptsForTerm(normTerm).length > 0;
}

/**
 * Returns all bilingual concepts whose EN or AR terms appear in `text`.
 * Linear-time token matching with Arabic proclitic awareness and strict short-acronym boundaries.
 *
 * @param {string} text
 * @returns {Array<object>}
 */
function findBilingualConcepts(text) {
  const { tokens, variantSets } = tokenizeWithVariants(text);
  if (tokens.length === 0) return [];
  const raw = String(text || '');
  const matched = [];
  for (const concept of BILINGUAL_CONCEPTS) {
    if (concept.normalizedTerms.some(term => phraseMatchesTokens(tokens, variantSets, term, raw))) {
      matched.push(concept);
    }
  }
  return matched;
}

/**
 * Returns the set of concept IDs present in `text`.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
function extractConceptIds(text) {
  return new Set(findBilingualConcepts(text).map(c => c.id));
}

/**
 * Returns true ONLY if `term` maps to a cataloged bilingual concept AND
 * one of that concept's exact AR/EN synonyms appears in `targetText`.
 * Non-catalog terms always return false (use literal matching separately).
 *
 * @param {string} targetText
 * @param {string} term
 * @returns {boolean}
 */
function matchesBilingualTerm(targetText, term) {
  const normTerm = normalizeConceptText(term);
  if (!normTerm) return false;
  const concepts = lookupConceptsForTerm(normTerm);
  if (concepts.length === 0) return false;

  const { tokens, variantSets } = tokenizeWithVariants(targetText);
  if (tokens.length === 0) return false;
  const raw = String(targetText || '');

  for (const concept of concepts) {
    if (concept.normalizedTerms.some(alt => phraseMatchesTokens(tokens, variantSets, alt, raw))) {
      return true;
    }
  }
  return false;
}

/**
 * Expands two texts into normalized concept IDs and returns shared IDs.
 *
 * @param {string} textA
 * @param {string} textB
 * @returns {Array<string>} Matched shared concept IDs
 */
function sharedBilingualConceptIds(textA, textB) {
  const a = extractConceptIds(textA);
  if (a.size === 0) return [];
  const b = extractConceptIds(textB);
  const shared = [];
  for (const id of a) {
    if (b.has(id)) shared.push(id);
  }
  return shared;
}

module.exports = {
  BILINGUAL_CONCEPTS,
  normalizeConceptText,
  isCatalogedConceptTerm,
  findBilingualConcepts,
  extractConceptIds,
  matchesBilingualTerm,
  sharedBilingualConceptIds
};
